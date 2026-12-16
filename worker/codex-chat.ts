import processes from 'node:child_process'
import files from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute } from 'node:path'
import * as z from 'zod'

/** 只持久化枚举值，不保存命令、路径、工单、会话标识或 CLI 原始错误。 */
export const chatDiagnostic = z.enum([
  'cli_unavailable', 'spawn_failed', 'selector_not_found', 'cli_timeout', 'cli_error',
  'invalid_receipt', 'terminal', 'prompt_unconfirmed', 'journaled'
])
type ChatResult = {
  stage: 'retry' | 'sent' | 'terminal' | 'chat' | 'unknown'
  diagnostic: z.infer<typeof chatDiagnostic>
}

/** 优先使用正在运行的 Orca 应用包。独立 Node worker 只信任系统应用目录下的正式安装。 */
async function installedCli(): Promise<string> {
  const bundle = process.execPath.match(/^(.+?\/Orca\.app)\/Contents\//)?.[1] ?? '/Applications/Orca.app'
  const expected = bundle + '/Contents/Resources/bin/orca'
  const candidate = process.env.ORCA_CLI_COMMAND || expected
  // 环境变量可指向官方入口的符号链接，但不能借它执行项目脚本或另一个版本。
  if (!isAbsolute(candidate) || (await files.realpath(candidate)) !== expected) {
    throw new Error('无法验证本机 Orca CLI')
  }
  await files.access(expected, constants.X_OK)
  return expected
}

const receipt = z.object({
  outcome: z.object({ kind: z.string() }),
  prompt: z.object({ outcome: z.string() }).nullish()
})

/** 仅解析 CLI 的 JSON 信封，非零退出时 stdout 仍可能包含可识别的拒绝原因。 */
const envelope = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) })
])
type Response = z.infer<typeof envelope> | 'spawn_failed' | 'cli_timeout' | 'invalid_receipt' | 'cli_error'

/** 共用隔离环境。只读查询最多等待 8 秒，实际启动允许 60 秒，禁止把原始错误抛给面板。 */
function invoke(cli: string, args: string[], timeout = 8_000): Promise<Response> {
  const { HOME, USER, TMPDIR, LANG, ORCA_USER_DATA_PATH } = process.env
  // 官方入口需要系统工具。固定 PATH 和工作目录，避免解析仓库里的同名文件。
  const options = {
    cwd: '/',
    env: { HOME, USER, TMPDIR, LANG, ORCA_USER_DATA_PATH, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    shell: false as const,
    timeout,
    maxBuffer: 256 * 1024,
    encoding: 'utf8' as const
  }
  return new Promise(resolve => {
    try {
      processes.execFile(cli, args, options, (error, stdout) => {
        // 只有本机未创建进程才可直接重试。被终止的子进程可能已完成提交。
        if (error?.code === 'ENOENT' || error?.code === 'EACCES') return resolve('spawn_failed')
        if (error?.killed) return resolve('cli_timeout')
        try {
          resolve(envelope.parse(JSON.parse(stdout)))
        } catch {
          resolve(error ? 'cli_error' : 'invalid_receipt')
        }
      })
    } catch {
      // 参数校验等同步错误发生在子进程启动前。
      resolve('spawn_failed')
    }
  })
}

/** 自动合并只查询目标工作区或其唯一的 Codex 会话，复用已核验的本机 CLI 与隔离环境。 */
export async function repairChat(query: 'list' | 'read', target: string) {
  // 只取最后一条，避免之前工具的大段输出超出缓冲区。尾条不是助手回执时停止合并。
  const args = query === 'list' ? ['list', '--worktree', target] : ['read', target, '--limit', '1']
  const reply = await invoke(await installedCli(), ['agent', ...args, '--environment', 'local', '--json'])
  if (typeof reply === 'string' || !reply.ok) throw new Error('无法核对修复会话')
  return reply.result
}

/** 终端可能已收到输入。只有明确的目标解析失败或无法启动进程，才可安全重试。 */
function delivery(response: Response): ChatResult {
  if (typeof response === 'string') {
    return { stage: response === 'spawn_failed' ? 'retry' : 'unknown', diagnostic: response }
  }
  if (!response.ok) {
    return response.error.code === 'selector_not_found'
      ? { stage: 'retry', diagnostic: 'selector_not_found' }
      : { stage: 'unknown', diagnostic: 'cli_error' }
  }
  // 兼容直接返回和嵌在 launch 字段中的启动回执，两个字段必须来自同一份回执。
  const result = z.union([receipt, z.object({ launch: receipt })]).safeParse(response.result)
  if (result.success) {
    const { outcome, prompt } = 'launch' in result.data ? result.data.launch : result.data
    if (outcome.kind === 'terminal') return { stage: 'terminal', diagnostic: 'terminal' }
    if (outcome.kind === 'structured') {
      return prompt?.outcome === 'journaled'
        ? { stage: 'sent', diagnostic: 'journaled' }
        : { stage: 'chat', diagnostic: 'prompt_unconfirmed' }
    }
  }
  return { stage: 'unknown', diagnostic: 'invalid_receipt' }
}

/**
 * 只检查旧版误加 id: 的本机工作区。旧选择器必须明确无法解析，正确选择器必须指向
 * 原项目和原实例，且完整的本机 Agent 列表为空。任何查询失败均禁止恢复。
 */
export async function canRecoverLegacyChat(workspaceId: string, projectId: string): Promise<boolean> {
  if (!workspaceId.startsWith('identity:wt2:local:')) return false
  const cli = await installedCli().catch(() => null)
  if (!cli) return false
  const target = ['--environment', 'local', '--worktree', workspaceId, '--json']
  const rejected = await invoke(cli, [
    'worktree', 'show', '--environment', 'local', '--worktree', 'id:' + workspaceId, '--json'
  ])
  if (typeof rejected === 'string' || rejected.ok || rejected.error.code !== 'selector_not_found') {
    return false
  }
  // 不使用工作区名称推测目标，同名、跨主机或重新创建的工作区不能接收原工单。
  const resolved = await invoke(cli, ['worktree', 'show', ...target])
  if (typeof resolved === 'string' || !resolved.ok || !z.object({
    worktree: z.object({
      hostId: z.literal('local'), repoId: z.literal(projectId),
      address: z.object({ worktree: z.literal(workspaceId) })
    })
  }).safeParse(resolved.result).success) return false
  // 只接受完整列表，避免把截断、远端或无效响应当成空工作区。
  const listed = await invoke(cli, ['agent', 'list', ...target])
  return typeof listed !== 'string' && listed.ok && z.object({
    agents: z.array(z.unknown()).length(0), truncated: z.literal(false),
    hostScope: z.object({ hostIds: z.tuple([z.literal('local')]), omittedHostIds: z.array(z.unknown()).length(0) })
  }).safeParse(listed.result).success
}

// 仅透出当前 Codex 提供的标识、显示名和可用强度。额外字段及原始错误均留在进程内。
export const optionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
const catalog = z.object({
  agent: z.literal('codex'),
  models: z.array(z.object({
    id: optionId, label: z.string(), isDefault: z.boolean().optional(),
    efforts: z.array(z.object({ value: optionId, label: z.string() })).default([]),
    defaultEffort: optionId.nullish()
  }))
})

/** 打开表单和明确指定模型派发时分别核实，避免使用已从本机撤销的选项。空列表仍允许跟随 Orca。 */
export async function codexModels() {
  try {
    const response = await invoke(await installedCli(), ['agent', 'models', '--environment', 'local', '--agent', 'codex', '--json'])
    if (typeof response !== 'string' && response.ok) return catalog.parse(response.result).models
  } catch {
    // 安装不可用时沿用启动流程的诊断，不把外部数据当作命令参数。
  }
  return []
}

/** 只接受 Host 创建回执或已验证的原关联。省略 --focus 让 Codex 在后台接收工单，不切换当前工作区。 */
export async function launchChat(workspaceId: string, prompt: string, options: { model?: string; effort?: string }): Promise<ChatResult> {
  const cli = await installedCli().catch(() => null)
  if (!cli) return { stage: 'retry', diagnostic: 'cli_unavailable' }
  // 新版 Host 返回完整的 identity: 选择器，旧版使用仓库标识与路径组成的裸工作区 ID。
  const selector = /^(identity|id):/.test(workspaceId) ? workspaceId : 'id:' + workspaceId
  const args = [
    'agent', 'launch', '--environment', 'local', '--agent', 'codex', '--surface', 'chat',
    ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['--effort', options.effort] : []),
    '--worktree', selector, '--prompt', prompt, '--json'
  ]
  return delivery(await invoke(cli, args, 60_000))
}
