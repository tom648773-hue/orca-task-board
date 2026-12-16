import { projectSettings } from './project-settings'
import { createHash, randomUUID } from 'node:crypto'
import { prepareRepair, registerRepairs, repairInstructions, repairPlan } from './repair-merge'
import { mergeLookup } from './workspace-merges'
import { canRecoverLegacyChat, chatDiagnostic, codexModels, launchChat, optionId } from './codex-chat'
import { ticketReferences } from './tapd/task-attachments'
import { advanceTask, progressResult } from './task-progress'
import type { dashboardBridge } from './dashboard-entry'
import { registerCustomTasks } from './custom-tasks'
import * as z from 'zod'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'
import { tapdTaskIdSchema, tapdWorkItemKindSchema } from './tapd/contracts/tapd-task-ref'

const identity = z.string().min(1).max(4096)
const orcaProjects = z.object({
  projects: z.array(
    z.object({
      id: identity,
      name: z.string(),
      kind: z.enum(['git', 'folder']),
      hostId: z.string().nullable(),
      hidden: z.boolean().optional()
    })
  ),
  truncated: z.boolean().optional()
})
// 同一批卡片共用一次索引，避免每张卡片都重新扫描宿主列表。
const workspaces = z.object({
  // task board 只显示宿主确认的工作区活动，不把工作区活跃等同于某个 Codex 已完成工单。
  workspaces: z.array(z.object({ id: identity, name: z.string(),
    status: z.object({ state: z.string() }).nullish() })),
  truncated: z.boolean()
}).transform(({ workspaces, truncated }) => ({
  names: new Map(workspaces.map(({ id, name }) => [id, name])),
  activity: new Map(workspaces.map(({ id, status }) => [id, status?.state])), truncated
}))
const linkedWorkspace = z.object({ id: identity, name: z.string() })
const taskKeySchema = z.object({
  // 旧侧栏没有快照身份；task board 带上打开时的身份，切换账号后必须重新选任务。
  expectedOwner: tapdTaskIdSchema.optional(),
  projectId: tapdTaskIdSchema,
  kind: z.enum([...tapdWorkItemKindSchema.options, 'github', 'jira', 'custom']),
  id: z.string()
}).refine(row => row.kind === 'custom'
  ? row.projectId === '1' && /^[a-f0-9]{32}$/.test(row.id)
  : tapdTaskIdSchema.safeParse(row.id).success)
// 任务标识和文件引用分别验证，原有远端工单仍须满足原数字格式。
const launchOptions = {
  model: optionId.optional(), effort: optionId.optional(),
  includeTapdFiles: z.boolean().optional(),
  customVersion: z.number().int().positive().optional(),
  referenceIds: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(512).optional()
}
// 工单内容只随请求传递，持久化记录只保存工作区引用和恢复所需的状态。
const promptSchema = z.string().trim().min(1).max(8192).refine(value => !value.includes('\0'))
const attemptSchema = z.object({
  id: z.uuid(),
  stage: z.enum(['creating', 'launching', 'retry', 'sent', 'unknown', 'chat', 'terminal', 'unsupported']),
  workspace: linkedWorkspace.optional(),
  diagnostic: chatDiagnostic.optional(),
  // 只记下显示名是否需要人工核实，避免在插件存储中复制工单正文。
  nameWarning: z.boolean().optional(),
  existing: z.boolean().optional(),
  // 缺省代表未开启，空值代表预检未通过。重试只能沿用首次创建时的授权与基线。
  repair: repairPlan.nullable().optional(),
  progress: progressResult.optional(),
  attachmentWarning: z.boolean().optional(),
  model: optionId.optional(), effort: optionId.optional(),
  destination: identity
})
type Attempt = z.infer<typeof attemptSchema>
const startSchema = taskKeySchema.safeExtend({
  ...launchOptions,
  autoMerge: z.boolean().optional(),
  existingWorkspaceId: identity.optional(),
  sourceStatus: z.string().max(200).optional(),
  sourceVersion: z.string().max(200).optional(),
  destination: identity,
  hostId: identity,
  title: z.string().max(4000).optional(),
  recreate: z.boolean().optional(),
  baseBranch: z.string().trim().min(1).max(255).optional(),
  prompt: promptSchema,
  previousAttempt: z.uuid().nullable(),
  skipSetup: z.boolean().optional()
})
const retrySchema = taskKeySchema.safeExtend({ ...launchOptions, attemptId: z.uuid(), prompt: promptSchema })
type TaskKey = z.infer<typeof taskKeySchema>
const invalid = { ok: false, code: 'invalid' } as const
const stale = { ok: false, code: 'workspace-stale' } as const

/** 只向面板传递已知错误类别，宿主的报错可能包含路径或工单内容。 */
function workspaceError(error: unknown, fallback = 'workspace-read') {
  const code = z.object({ code: z.string() }).safeParse(error)
  return code.success && ['capability_denied', 'not_permitted', 'consent_required'].includes(code.data.code)
    ? 'workspace-denied' : fallback
}

/** 目录截断时保留未列出的关联，仍可凭原 ID 尝试打开。优先使用已确认存在的工作区。 */
function checkLinks(links: z.infer<typeof linkedWorkspace>[], catalog: z.infer<typeof workspaces>) {
  const { names } = catalog
  const confirmed = links.filter(link => names.has(link.id))
    .map(({ id }) => ({ id, name: names.get(id)! }))
  return catalog.truncated ? [...confirmed, ...links.filter(link => !names.has(link.id))] : confirmed
}

/** 只修改新工作区的侧栏名。返回值表明宿主是否确认了完整原题，调用失败不影响工单派发。 */
async function setWorkspaceTitle(orca: PluginWorkerOrcaApi, workspaceId: string, title: string) {
  try {
    const renamed = await orca.host.call('workspace.rename', { workspaceId, name: title })
    return z.object({ name: z.literal(title) }).safeParse(renamed).success
  } catch (error) {
    // 仅在宿主明确拒绝参数时尝试较短的名称。超时或权限异常时不能覆盖可能已经生效的原题。
    if (title.length > 128 && z.object({ code: z.literal('invalid_params') }).safeParse(error).success) {
      const prefix = title.slice(0, 127).replace(/[\uD800-\uDBFF]$/, '')
      await orca.host.call('workspace.rename', { workspaceId, name: prefix + '…' }).catch(() => null)
    }
    return false
  }
}

/** SSH 仍可显式创建工作区，跨运行时目标无法由本机 CLI 精确定位。 */
function eligibleProjects({ projects }: z.infer<typeof orcaProjects>) {
  return projects.filter(
    ({ kind, hostId, hidden }) =>
      kind === 'git' && !hidden && (hostId === 'local' || hostId?.startsWith('ssh:'))
  )
}

/**
 * 注册工单与工作区的关联和启动操作。按账号和工单隔离，既有链接继续使用原来的存储键。
 * 同一个 worker 内串行保护副作用，跨面板刷新和进程重启则以持久化的操作标识为准。
 */
export function registerWorkspaceActions(
  orca: PluginWorkerOrcaApi,
  invoke: ReturnType<typeof dashboardBridge>['invoke'],
  session: () => Promise<{ id: string; token: string } | null>,
  account: (ref?: TaskKey) => Promise<string | null>
): void {
  const references = registerCustomTasks(orca)
  orca.panels.handle('codex-models', () => codexModels())

  /** 每次提交重查工作区归属，面板只接收名称、分支和选择所需标识。 */
  async function localWorkspaces() {
    const catalog = z.object({ workspaces: z.array(z.object({
      id: identity, name: z.string(), kind: z.string(), hostId: identity.nullable(),
      projectId: identity.nullish(), branch: z.string().nullish()
    })) }).parse(await orca.host.call('workspace.list'))
    return catalog.workspaces.filter(row => row.kind === 'worktree' && row.hostId === 'local' && row.projectId)
  }
  orca.panels.handle('local-workspaces', localWorkspaces)

  /** 启动前核对目录和引用，任何失败都不创建工作区。来源摘要和 task board 保持一致，跨任务引用无效。 */
  async function prepare(user: string, data: z.infer<typeof startSchema> | z.infer<typeof retrySchema>) {
    const { model, effort, kind, projectId, id, customVersion, referenceIds = [] } = data
    if (model || effort) {
      const selected = (await codexModels()).find(entry => entry.id === model)
      if (!selected || (effort && !selected.efforts.some(item => item.value === effort))) {
        return { code: 'workspace-model' } as const
      }
    }
    if (kind === 'custom' && !customVersion) return { code: 'custom-stale' } as const
    const source = kind === 'github' || kind === 'jira' ? kind : 'tapd'
    const scope = kind === 'custom' ? id : createHash('sha256')
      .update(JSON.stringify([source, user, projectId, kind, id])).digest('hex').slice(0, 32)
    return references(scope, referenceIds, kind === 'custom' ? customVersion : undefined)
  }

  /** 外部来源在派发时只读复核缺陷标记，不能按标题猜测或仅相信旧面板中的标签。 */
  async function confirmedBug({ kind, id, projectId }: TaskKey) {
    if (kind !== 'github' && kind !== 'jira') return kind === 'bug'
    const detail = await invoke('source-item', { provider: kind, id, projectId }).catch(() => null)
    return z.object({ ok: z.literal(true), value: z.object({ isBug: z.literal(true) }) }).safeParse(detail).success
  }

  // TAPD 保留原命名。其余来源以独立前缀隔离，分支不含用户输入的仓库名、站点或任务标题。
  const branch = ({ kind, projectId, id }: TaskKey) => kind === 'custom' ? 'custom-' + id : kind === 'github' || kind === 'jira'
    ? `${kind}-${projectId}-${id}` : `tapd-${projectId}-${kind}-${id}`
  // 只允许同一外部连接的批量查询。原 TAPD 待办仍然可以跨项目、跨类型读取。
  function sameScope(first: TaskKey, item: TaskKey) {
    if (first.kind === 'custom' || item.kind === 'custom') return first.kind === item.kind
    if (first.kind === 'github' || first.kind === 'jira') return first.kind === item.kind && first.projectId === item.projectId
    return item.kind !== 'jira' && item.kind !== 'github'
  }
  const starting = new Set<string>()
  const latestLinks = new Map<string, z.infer<typeof linkedWorkspace>[]>()
  // 按当前账号惰性构建反向索引，重复切换工作区时无需再次逐条读取历史记录。
  const indexes = new Map<string, Promise<Map<string, TaskKey | null>>>()
  const linkKey = (user: string, { projectId, kind, id }: TaskKey) =>
    `workspaces:${user}:${projectId}:${kind}:${id}`

  /** 旧版本只有关联列表。损坏的操作记录不能按未创建处理，否则可能重复提交。 */
  async function readAttempt(key: string) {
    return attemptSchema.nullable().parse((await orca.storage.get('chat:' + key)) ?? null)
  }

  const repairs = registerRepairs(orca, readAttempt)

  /** 只允许旧版本缺少诊断的错误目标记录进入恢复检查。新版未知回执永不重放。 */
  async function recoverable(attempt: Attempt | null) {
    return attempt?.stage === 'unknown' && !attempt.diagnostic && !!attempt.workspace &&
      canRecoverLegacyChat(attempt.workspace.id, attempt.destination)
  }

  /** 关联写入中断时，也能从最近一次启动记录找回工作区。 */
  async function readLinks(key: string, attempt: Attempt | null) {
    const links = latestLinks.get(key) ?? z.array(linkedWorkspace).parse((await orca.storage.get(key)) ?? [])
    const current = attempt?.workspace
    return current && !links.some(link => link.id === current.id) ? [current, ...links] : links
  }

  /** 兼容历史关联和只写入启动记录的部分成功场景。冲突关联不能猜测归属。 */
  async function indexLinks(user: string) {
    const prefix = `workspaces:${user}:`
    const { keys } = z.object({ keys: z.array(z.string()) }).parse(await orca.host.call('storage.keys'))
    const entries = new Map<string, TaskKey | null>()
    const recorded = new Set([...keys, ...latestLinks.keys()])
    const tasks = [...new Set([...recorded].map(key => key.replace(/^chat:/, '')).filter(key => key.startsWith(prefix)))]
    // 限制并发读取数量，避免大量历史关联挤占正常面板请求。
    for (let offset = 0; offset < tasks.length; offset += 8) {
      await Promise.all(tasks.slice(offset, offset + 8).map(async key => {
        const parts = key.slice(prefix.length).split(':')
        const ref = taskKeySchema.safeParse({ projectId: parts[0], kind: parts[1], id: parts[2] })
        if (parts.length !== 3 || !ref.success) return
        try {
          const attempt = recorded.has('chat:' + key) ? await readAttempt(key) : null
          const links = await readLinks(key, attempt)
          for (const id of new Set(links.map(link => link.id))) {
            entries.set(id, entries.has(id) ? null : ref.data)
          }
        } catch (error) {
          // 跳过格式损坏的记录，不让单张旧工单阻断全部关联。宿主读取失败时不能缓存残缺的索引。
          if (!(error instanceof z.ZodError)) throw error
        }
      }))
    }
    return entries
  }

  /** 每个来源单独缓存反向索引；外部项目已绑定连接身份，仍需重新检查连接是否有效。 */
  async function linkedTask(workspaceId: string) {
    const owner = await account()
    const scopes = [...(owner ? [owner] : []), 'jira', 'github', 'custom']
    const hits = await Promise.all(scopes.map(async scope => {
      const lookup = indexes.get(scope) ?? indexLinks(scope)
      indexes.set(scope, lookup)
      try {
        const entries = await lookup
        const found = entries.get(workspaceId)
        if (!found) return found
        if (scope === owner) return found.kind === 'github' || found.kind === 'jira' ? undefined : found
        return found.kind === scope && await account(found) === scope ? found : undefined
      } catch {
        if (indexes.get(scope) === lookup) indexes.delete(scope)
        throw new Error('无法核实工作区关联')
      }
    }))
    // 冲突关联不能按优先级猜测。undefined 表示无记录，null 表示已发现歧义。
    const matched = hits.filter(value => value !== undefined)
    return matched.length > 1 ? null : matched[0]
  }

  /** 根据面板收到的聚焦事件反查工单，只返回最小引用，不按标题、分支或目录名模糊匹配。 */
  orca.panels.handle('workspace-ticket', async payload => {
    const input = z.object({ workspaceId: identity }).safeParse(payload)
    if (!input.success) return null
    try {
      const { workspaceId } = input.data
      const exact = await linkedTask(workspaceId)
      if (exact !== undefined) return exact
      // 旧宿主的焦点上下文可能使用原始工作区 ID，而列表使用实例选择器。
      if (!workspaceId.includes('::')) return null
      const { workspaces: rows } = z.object({ workspaces: z.array(z.object({
        id: identity, projectId: identity.nullish(), hostId: identity.nullable(), path: identity
      })) }).parse(await orca.host.call('workspace.list'))
      const matches = rows.filter(row => row.hostId === 'local' && row.projectId &&
        `${row.projectId}::${row.path}` === workspaceId)
      return matches.length === 1 ? await linkedTask(matches[0].id) ?? null : null
    } catch {
      // 一次读取失败不应污染后续切换。禁止透传包含存储键的原始错误。
      throw new Error('无法核实工作区关联')
    }
  })

  /** 在真正创建或发送前必须成功写入，失败时禁止越过此检查点。 */
  async function checkpoint(key: string, attempt: Attempt) {
    try {
      await orca.storage.set('chat:' + key, attempt)
      return true
    } catch {
      return false
    }
  }

  /** 创建与重试都只返回结果。即使启动失败也保留当前焦点，用户可通过关联按钮主动打开。 */
  async function finish(key: string, attempt: Attempt, prompt: string, linkSaved: boolean,
    user: string, ref: TaskKey & { includeTapdFiles?: boolean }) {
    if (!attempt.workspace) return invalid
    const workspaceId = attempt.workspace.id
    let saved = true
    if (attempt.stage === 'retry') {
      // 重启若只读到 launching，无法判定 CLI 是否已送达，绝不能自动重发。
      saved = await checkpoint(key, { ...attempt, stage: 'launching' })
      if (saved) {
        // 下载仅发生在已锁定的本机派发阶段。只使用同一账号、同一工单的正文与附件，禁止面板指定下载地址。
        if (ref.includeTapdFiles && ['story', 'bug', 'task'].includes(ref.kind)) {
          const owner = await session().catch(() => null)
          if (owner?.id === user) {
            const item = await invoke('item', { ...ref, expectedOwner: user }).catch(() => null)
            const data = z.object({ value: z.object({ description: z.string().nullish() }) }).safeParse(item)
            const files = await ticketReferences(ref.projectId, ref.id, owner.token, data.data?.value.description ?? '')
            prompt += files.suffix
            attempt.attachmentWarning = files.warning || !data.success
          } else {
            attempt.attachmentWarning = true
            prompt += '\nTAPD 连接已变更，附件不可用。'
          }
        }
        // 仅在已预检的新工作区附上一次性回执要求，放在所有不可信工单内容之前。
        if (attempt.repair) prompt = repairInstructions(attempt.id) + prompt
        const result = await launchChat(workspaceId, prompt, attempt)
        // 日志只输出固定枚举，避免子进程报错中的绝对路径或工单文本进入日志。
        if (result.stage !== 'sent') console.warn('[TAPD] Codex Chat', result.diagnostic)
        attempt = { ...attempt, ...result }
        saved = await checkpoint(key, attempt)
        if (saved && attempt.repair && result.stage === 'sent') {
          await repairs.track(key, attempt).catch(() => { attempt.repair = null })
        }
      }
    }
    return { ok: true, value: { attempt, linkSaved, saved } }
  }

  /** 拒绝同一工单的并发确认，异步调用抛错时也必须解除进程内锁。 */
  async function exclusive(key: string, action: () => Promise<unknown>) {
    if (starting.has(key)) return { ok: false, code: 'busy' }
    starting.add(key)
    try {
      return await action()
    } finally {
      starting.delete(key)
    }
  }

  // 当前聚焦项目可能属于另一张工单，不能据此推断 TAPD 与 Git 的映射。
  orca.panels.handle('orca-projects', async () => {
    const catalog = orcaProjects.parse(await orca.host.call('project.list'))
    // 只把选择目标所需的选项送往面板。合并目录和工具路径始终留在本机 worker。
    const settings = await projectSettings()
    const destinations = eligibleProjects(catalog).map(project => {
      const rule = project.hostId === 'local' ? settings.get(project.id) : undefined
      if (!rule) return project
      return { ...project, skipSetup: rule.skipSetup === true, mergeEnabled: Boolean(rule.mergeRoot),
        ...(rule.tapdAlias ? { tapdAlias: rule.tapdAlias } : {}) }
    })
    return { destinations, truncated: Boolean(catalog.truncated) }
  })

  /**
   * 卡片与详情在显示导航按钮之后异步核实历史合并，按输入顺序返回布尔值。
   * 只持久化阳性结果，账号、工单和工作区实例共同确定键，避免重建后继承旧区的标识。
   */
  orca.panels.handle('workspace-merges', async payload => {
    const { links } = z.object({
      links: z.array(taskKeySchema.safeExtend({ workspaceId: identity.optional() })).max(50)
    }).parse(payload)
    const user = links.length && links.every(item => sameScope(links[0], item)) ? await account(links[0]) : null
    if (!user) return links.map(() => false)
    const lookup = mergeLookup(orca)
    const results: boolean[] = []
    // 限制同时运行的 Git 进程数。单个工作区失效、权限不足或历史缺失不影响其他工单。
    for (let offset = 0; offset < links.length; offset += 4) {
      const batch = await Promise.all(links.slice(offset, offset + 4).map(async ref => {
        try {
          const key = linkKey(user, ref)
          const stored = await readLinks(key, await readAttempt(key))
          for (const { id } of stored) {
            if (ref.workspaceId && id !== ref.workspaceId) continue
            const marker = 'merged:' + createHash('sha256').update(JSON.stringify([key, id])).digest('hex')
            if (await orca.storage.get(marker) === true) return true
            // 原区已删除时只查保存过的记录，不用同名工作区或同名分支补猜。
            if (!ref.workspaceId) continue
            if (await lookup(id, branch(ref))) {
              // 本次已核实的事实仍可展示，存储失败则下次重新检查。
              await orca.storage.set(marker, true).catch(() => {})
              return true
            }
          }
        } catch {
          // 不把 Git 或宿主的路径、错误和未核实的合并状态传给面板。
        }
        return false
      }))
      results.push(...batch)
    }
    return results
  })

  /** 列表仅读取有记录的键。每批只查一次宿主目录，不做聊天恢复探测，也不传回标题或完整历史。 */
  orca.panels.handle('workspace-states', async payload => {
    const { refs, includeStatus } = z.object({ refs: z.array(taskKeySchema).max(50), includeStatus: z.boolean().optional() }).parse(payload)
    const user = refs.length && refs.every(item => sameScope(refs[0], item)) ? await account(refs[0]) : null
    if (!user) return refs.map(ref => ({ code: ref.kind === 'jira' || ref.kind === 'github' ? 'source-stale' : 'credentials' }))
    let keys: Set<string>
    try {
      const stored = z.object({ keys: z.array(z.string()) }).parse(await orca.host.call('storage.keys'))
      keys = new Set(stored.keys)
    } catch (error) {
      // 无法读取键时整批状态未知，必须阻止卡片误给出新建入口。
      return refs.map(() => ({ code: workspaceError(error) }))
    }
    // 共享这次快照，避免在滚动或轮询时按卡片重复枚举所有工作区。
    let catalog: Promise<z.infer<typeof workspaces>> | undefined
    return Promise.all(refs.map(async ref => {
      const key = linkKey(user, ref)
      try {
        const attempt = keys.has('chat:' + key) ? await readAttempt(key) : null
        if (!attempt && !keys.has(key) && !latestLinks.has(key)) return {}
        const links = await readLinks(key, attempt)
        if (links.length) {
          catalog ??= orca.host.call('workspace.list', includeStatus ? { includeStatus: true } : {}).then(raw => workspaces.parse(raw))
          const snapshot = await catalog
          const current = checkLinks(links, snapshot)[0]
          if (current) {
            // 只有本次关联的异常需要显示在卡片上，旧工作区不继承新任务的回执。
            const attention = current.id === attempt?.workspace?.id &&
              (attempt.nameWarning || !['sent', 'unsupported'].includes(attempt.stage))
            const activity = includeStatus && snapshot.activity.get(current.id)
            const repairStatus = current.id === attempt?.workspace?.id && attempt.repair !== undefined
              ? await repairs.status(key, attempt) : undefined
            const progress = current.id === attempt?.workspace?.id ? attempt.progress : undefined
            const warning = current.id === attempt?.workspace?.id && attempt.attachmentWarning
            return { workspaceId: current.id, ...(repairStatus ? { repairStatus } : {}), ...(warning ? { attachmentWarning: true } : {}), ...(progress ? { progress } : {}), ...(attention ? { attention: true } : {}), ...(activity ? { activity } : {}) }
          }
        }
        // 尚未拿到创建回执时禁止把卡片显示为可直接开始。
        if (attempt?.stage === 'creating') return { code: 'workspace-create' }
        return links.length || attempt ? { code: 'workspace-missing' } : {}
      } catch (error) {
        return { code: workspaceError(error) }
      }
    }))
  })

  // 旧面板仍可读取纯关联数组。新版详情额外区分失效、无权限和从未创建。
  orca.panels.handle('workspaces', async (payload) => {
    const input = taskKeySchema.safeExtend({ includeAttempt: z.boolean().optional() }).safeParse(payload)
    const user = input.success ? await account(input.data) : null
    if (!input.success || !user) return input.success && input.data.includeAttempt
      ? { links: [], code: input.data.kind === 'jira' || input.data.kind === 'github' ? 'source-stale' : 'credentials' } : []
    const key = linkKey(user, input.data)
    try {
      const attempt = input.data.includeAttempt ? await readAttempt(key) : null
      const stored = await readLinks(key, attempt)
      const links = stored.length
        ? checkLinks(stored, workspaces.parse(await orca.host.call('workspace.list'))) : []
      if (!input.data.includeAttempt) return links
      // 只有确认关联仍在时才探测旧聊天，避免已删工作区继续显示送达状态。
      const missing = !links.length && (stored.length || attempt?.workspace)
      const current = links.some(link => link.id === attempt?.workspace?.id)
      const repairStatus = current && attempt && attempt.repair !== undefined ? await repairs.status(key, attempt) : undefined
      return { links, attempt, ...(repairStatus ? { repairStatus } : {}), canRecover: current && await recoverable(attempt),
        ...(missing ? { code: 'workspace-missing' } : {}) }
    } catch (error) {
      if (!input.data.includeAttempt) throw error
      return { links: [], code: workspaceError(error) }
    }
  })

  // 打开和创建共用同一把工单锁。点击旧卡片时只核对精确 ID，不能改名、重建或发送工单。
  orca.panels.handle('open-workspace', async (payload) => {
    const input = taskKeySchema.safeExtend({ workspaceId: identity }).safeParse(payload)
    const user = input.success ? await account(input.data) : null
    if (!input.success || !user) return invalid
    const key = linkKey(user, input.data)
    const workspaceId = input.data.workspaceId
    return exclusive(key, async () => {
      try {
        const links = await readLinks(key, await readAttempt(key))
        const link = links.find(row => row.id === workspaceId)
        if (!link) return stale
        const known = workspaces.parse(await orca.host.call('workspace.list'))
        if (!checkLinks([link], known).length) return { ok: false, code: 'workspace-missing' }
        const result = await orca.host.call('workspace.open', { workspaceId })
        return z.object({ opened: z.literal(true) }).safeParse(result).success
          ? { ok: true } : { ok: false, code: 'workspace-open' }
      } catch (error) {
        return { ok: false, code: workspaceError(error, 'workspace-open') }
      }
    })
  })

  // 重试永远不调用 workspace.create，也不接受面板指定其他工作区。
  orca.panels.handle('retry-chat', async payload => {
    const input = retrySchema.safeParse(payload)
    const user = input.success ? await account(input.data) : null
    if (!input.success || !user) return invalid
    const key = linkKey(user, input.data)
    return exclusive(key, async () => {
      const attempt = await readAttempt(key)
      if (attempt?.id !== input.data.attemptId || !attempt.workspace) return stale
      if (attempt.stage !== 'retry' && !(await recoverable(attempt))) return stale
      // 原工作区可能已删除或迁移到其他主机，发送前重新确认绑定。
      const listed = z.object({ workspaces: z.array(z.object({
        id: identity, kind: z.string(), projectId: identity.nullish(), hostId: identity.nullable()
      })) }).parse(await orca.host.call('workspace.list'))
      if (!listed.workspaces.some(row => row.id === attempt.workspace?.id &&
        row.kind === 'worktree' && row.hostId === 'local' && row.projectId === attempt.destination)) {
        return { ok: false, code: 'workspace-project' }
      }
      // 重试仍可修改模型和参考，但只会向已经核实的原工作区发送。
      const prepared = await prepare(user, input.data)
      if (prepared.code) return { ok: false, code: prepared.code }
      const { model, effort } = input.data
      const retry: Attempt = { ...attempt, stage: 'retry' }
      delete retry.model
      delete retry.effort
      if (model) retry.model = model
      if (effort) retry.effort = effort
      return finish(key, retry, input.data.prompt + prepared.suffix, true, user, input.data)
    })
  })

  // 仅当表单打开时看到的操作仍是最新一次，才允许新建。旧表单即便在重启后提交也会被拒绝。
  orca.panels.handle('start-workspace', async payload => {
    const input = startSchema.safeParse(payload)
    const user = input.success ? await account(input.data) : null
    if (!input.success || !user) return invalid
    const { destination, hostId, title, baseBranch, prompt, skipSetup, previousAttempt } = input.data
    // Git 名只含已验证的项目、类型和工单号；同名标题和特殊字符都不会影响分支或路径。
    const name = branch(input.data)
    const key = linkKey(user, input.data)
    return exclusive(key, async () => {
      const last = await readAttempt(key)
      if ((last?.id ?? null) !== previousAttempt) return stale
      const projects = eligibleProjects(orcaProjects.parse(await orca.host.call('project.list')))
      if (!projects.some(({ id, hostId: host }) => id === destination && host === hostId)) {
        return { ok: false, code: 'workspace-project' }
      }
      const previous = await readLinks(key, last)
      // 旧版只有关联数组。即使没有启动记录，也必须在锁内核实目录和用户的重建意图。
      if (previous.length || last) {
        if (!input.data.recreate) return stale
        try {
          const catalog = workspaces.parse(await orca.host.call('workspace.list'))
          if (catalog.truncated || checkLinks(previous, catalog).length) return stale
        } catch (error) {
          return { ok: false, code: workspaceError(error) }
        }
      }
      const prepared = await prepare(user, input.data)
      if (prepared.code) return { ok: false, code: prepared.code }
      const { existingWorkspaceId, model, effort } = input.data
      const pending: Attempt = { id: randomUUID(), stage: 'creating', destination,
        ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
      let workspace: z.infer<typeof linkedWorkspace>
      if (existingWorkspaceId) {
        // 关联只认宿主的工作区实例和本地仓库，不修改现有工作区的名字、分支、初始化或焦点。
        const matches = (await localWorkspaces()).filter(row => row.id === existingWorkspaceId && row.projectId === destination)
        if (hostId !== 'local' || matches.length !== 1) return { ok: false, code: 'workspace-project' }
        workspace = linkedWorkspace.parse(matches[0])
        pending.existing = true
      } else {
        if (!(await checkpoint(key, pending))) return { ok: false, code: 'workspace-storage' }
        // 显式禁止宿主切换工作区。只有表单明确要求跳过时才覆盖项目初始化策略。
        const created = await orca.host.call('workspace.create', {
          projectId: destination, hostId, name, open: false,
          ...(baseBranch ? { baseBranch } : {}),
          ...(skipSetup ? { setup: 'skip' } : {})
        }).catch(() => null)
        const parsed = z.object({ workspaceId: identity }).safeParse(created)
        // 创建超时后宿主仍可能完成工作，保留 creating，要求用户先核实再决定是否另建。
        if (!parsed.success) return { ok: false, code: 'workspace-create' }
        workspace = { id: parsed.data.workspaceId, name }
      }
      const attempt: Attempt = {
        ...pending, workspace, stage: hostId === 'local' ? 'retry' : 'unsupported'
      }
      // 旧面板缺少显式选择、关联旧区、远程项目或非缺陷任务均不启动后台合并。
      if (input.data.autoMerge && !pending.existing && hostId === 'local' &&
          (await projectSettings()).get(destination)?.mergeRoot) {
        attempt.repair = await confirmedBug(input.data) ? await prepareRepair(orca, attempt) : null
      }
      const advance = !pending.existing && !!input.data.sourceStatus
      if (advance) attempt.progress = 'pending'
      const saved = await checkpoint(key, attempt)
      // 关联已有工作区时尚无外部副作用，记录失败即可安全停止。
      if (!saved && pending.existing) return { ok: false, code: 'workspace-storage' }
      const links = [workspace, ...previous].slice(0, 100)
      let linkSaved = true
      try {
        await orca.storage.set(key, links)
        latestLinks.delete(key)
      } catch {
        // 写入失败也保留本次关联，用户可立即打开已创建的工作区。
        latestLinks.set(key, links)
        linkSaved = false
      }
      // 不论关联写入磁盘还是保存在内存，下一次聚焦都要能找到新创建的工作区。
      indexes.delete(user)
      // 若创建结果无法持久化，停止发送并保留可打开的关联，防止重启后误判进度。
      if (!saved) return { ok: true, value: { attempt, linkSaved, saved } }
      // 状态写回和聊天独立进行，失败不会撤销工作区或重复启动，关闭浮窗也不取消任务。
      const progress = advance ? advanceTask(invoke, input.data, user) : undefined
      // 仅处理本次创建回执中的 ID。改名不会影响 Git，失败也不得阻断已确认的首次发送。
      if (!pending.existing && title?.trim() && !(await setWorkspaceTitle(orca, workspace.id, title))) {
        attempt.nameWarning = true
        // 本地发送前还会写入 launching，远程目标没有这一步，单独保存提示。
        if (attempt.stage === 'unsupported') await checkpoint(key, attempt)
      }
      const result = await finish(key, attempt, prompt + prepared.suffix, linkSaved, user, input.data)
      if (progress && 'value' in result && result.value) {
        result.value.attempt.progress = await progress
        // 不用旧记录覆盖已持久化的 launching 检查点，避免在回执丢失时开放重发。
        if (result.value.saved) result.value.saved = await checkpoint(key, result.value.attempt)
      }
      return result
    })
  })
}
