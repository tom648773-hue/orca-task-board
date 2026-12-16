import { dailyFlags, taskDay, resolutions, resolved } from './task-days'
import { createHash } from 'node:crypto'
import processes from 'node:child_process'
import { promisify } from 'node:util'
import * as z from 'zod'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'

// 两个连接各占一个密钥槽。只支持固定的云服务域名，绝不把认证头转交给用户粘贴的任意 URL。
const provider = z.enum(['github', 'jira'])
type Provider = z.infer<typeof provider>
const token = z.string().trim().regex(/^[!-~]{1,4096}$/)
const repository = z.string().trim().overwrite(value => value.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '')
  .replace(/\.git$/i, '')).regex(/^[a-zA-Z0-9][\w-]{0,99}\/(?!\.{1,2}$)[\w.-]{1,100}$/)
const site = z.string().trim().toLowerCase().overwrite(value => value.replace(/^https:\/\//, '').replace(/\/$/, ''))
  .regex(/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/)
// 旧连接没有 cli 字段，继续按原有的匿名或个人令牌方式访问。
const github = z.object({ provider: z.literal('github'), repository, token: token.or(z.literal('')), cli: z.boolean().optional() })
const jira = z.object({
  provider: z.literal('jira'), site, project: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,49}$/),
  email: z.email().max(254), token, scoped: z.boolean()
})
const setup = z.discriminatedUnion('provider', [github, jira])
const projectId = z.string().regex(/^[1-9]\d{0,29}$/)
const connection = z.discriminatedUnion('provider', [
  github.extend({ projectId, cliAccount: projectId.optional() }), jira.extend({ projectId, history: z.array(z.object({
    project: jira.shape.project, projectId
  })).optional(), cloudId: z.uuid().optional() })
])
type Connection = z.infer<typeof connection>
const input = z.object({ provider })
const list = input.extend({ projectId, all: z.boolean(), statuses: z.array(z.union([projectId, z.enum(['open', 'closed'])])).max(100).optional(), cursor: z.string().min(1).max(8192).optional() })
const detail = input.extend({ projectId, id: projectId })
const invalid = { ok: false, code: 'source-invalid' }
const named = z.object({ name: z.string() })
const issue = z.object({
  number: z.number().int().positive(), title: z.string(), state: z.string(), updated_at: z.string(),
  assignees: z.array(z.object({ login: z.string() })).optional(),
  assignee: z.object({ login: z.string() }).nullish(), body: z.string().nullish(), pull_request: z.unknown().optional(),
  labels: z.array(z.union([named, z.string()])).optional()
})
const ticket = z.object({
  key: z.string(), fields: z.object({
    summary: z.string(), status: named.extend({ id: projectId.optional() }), issuetype: named, priority: named.nullish(), updated: z.string(),
    assignee: z.object({ accountId: z.string().optional(), displayName: z.string() }).nullish(), description: z.unknown().optional()
  })
})
const fields = 'summary,status,assignee,priority,issuetype,updated'

/** 错误仅暴露固定类别。请求不跟随跳转，服务器返回的路径、正文及凭据不能进入诊断。 */
class SourceError extends Error {}

/** 只调用本机标准安装目录中的 gh。固定主机并隔离工作目录和环境变量，
 * 避免项目脚本、GH_TOKEN 或 GITHUB_TOKEN 替换用户在 CLI 中选择的账号。
 * 凭据仅用于本次操作，不把子进程输出、系统路径或原始异常传回面板。
 */
async function githubCliToken() {
  const { HOME, USER, TMPDIR } = process.env
  for (const file of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    try {
      const { stdout } = await promisify(processes.execFile)(file, ['auth', 'token', '--hostname', 'github.com'], {
        cwd: '/', shell: false, timeout: 8_000, maxBuffer: 8192, encoding: 'utf8',
        env: { HOME, USER, TMPDIR, PATH: '/usr/bin:/bin', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
      })
      return token.parse(stdout)
    } catch (error) {
      // 只有可执行文件不存在时才尝试下一处安装，未登录时不能改用其他凭据。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SourceError('source-cli-login')
    }
  }
  throw new SourceError('source-cli-missing')
}

type Change = { method: 'POST' | 'PATCH' | 'PUT'; body: Record<string, unknown> }
async function read(url: URL, authorization = '', change?: Change) {
  const response = await fetch(url, {
    method: change?.method ?? 'GET', ...(change ? { body: JSON.stringify(change.body) } : {}), redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { ...(change ? { 'Content-Type': 'application/json' } : {}), Accept: 'application/json', ...(authorization ? { Authorization: authorization } : {}) }
  })
  if (!response.ok) {
    if (change && [400, 403, 422].includes(response.status)) throw new SourceError('source-write-denied')
    // GitHub 匿名配额耗尽也返回 403，不能把限流误报为仓库授权失败。
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
      throw new SourceError('source-github-limit')
    }
    const codes: Record<number, string> = {
      400: 'source-invalid', 401: 'source-auth', 403: 'source-denied', 404: 'source-missing',
      409: 'conflict', 422: 'source-invalid', 429: 'source-limit'
    }
    throw new SourceError(codes[response.status] ?? (change ? 'source-unconfirmed' : 'source-offline'))
  }
  return { body: response.status === 204 ? null : await response.json() as unknown, more: /rel="next"/.test(response.headers.get('link') ?? '') }
}

/** 路径由固定接口和已校验的项目、数字编号组成。分页仅使用页号或服务端游标，忽略响应中的 URL。 */
function api(config: Connection, path: string, params: Record<string, string> = {}, change?: Change) {
  const isGitHub = config.provider === 'github'
  const base = isGitHub ? 'https://api.github.com' : config.cloudId
    ? 'https://api.atlassian.com/ex/jira/' + config.cloudId : 'https://' + config.site
  const authorization = isGitHub ? (config.token ? 'Bearer ' + config.token : '')
    : 'Basic ' + Buffer.from(config.email + ':' + config.token).toString('base64')
  const url = new URL(base + path)
  url.search = new URLSearchParams(params).toString()
  // GitHub 会用 404 隐藏无权访问的私有仓库。只细分仓库和列表的读取错误，
  // 单条任务、写入、账号校验和限流仍使用原错误，避免把任务不存在误报成仓库权限问题。
  return read(url, authorization, change).catch(error => {
    // CLI 连接需要修复本机登录或访问权，不能引导用户在隐藏的输入框填写令牌。
    if (isGitHub && config.cli && error instanceof SourceError && error.message === 'source-auth') {
      throw new SourceError('source-cli-login')
    }
    if (isGitHub && !change && error instanceof SourceError &&
      (error.message === 'source-missing' || error.message === 'source-denied')) {
      const repo = '/repos/' + config.repository
      if (config.cli && (path === repo || path === repo + '/issues')) throw new SourceError('source-cli-access')
      if (path === repo) throw new SourceError(config.token ? 'source-github-access' : 'source-github-anonymous')
      if (path === repo + '/issues') throw new SourceError('source-github-issues')
    }
    throw error
  })
}

/** 沿用工作区关联要求的纯数字项目标识。只对来源、服务端项目与账号标识取摘要，换令牌不改变关联。 */
function scope(...parts: string[]) {
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return BigInt('0x' + hash.slice(0, 24)).toString()
}

/** 配置页只接收公开项目定位信息。已有令牌、登录邮箱均不回填，也不在另一个站点上试用。 */
function describe(config: Connection) {
  const name = config.provider === 'github' ? config.repository : config.project
  return { id: config.projectId, name, ...(config.provider === 'jira' ? { site: config.site, scoped: config.scoped }
    : config.cli ? { cli: true } : {}) }
}

/** 通过即将用于请求的凭据确认 GitHub 账号，保持同一账号更换授权方式后的项目关联。 */
async function githubOwner(config: Connection & { provider: 'github' }) {
  return String(z.object({ id: z.number().int() }).parse((await api(config, '/user')).body).id)
}

/** 只在远程操作前解析本机登录。预检、写入和回读使用同一份临时凭据，
 * 防止 gh 切换账号后沿用原账号的工单关联。退出登录后仍能打开设置和断开连接。
 */
async function authorized(config: Connection): Promise<Connection> {
  if (config.provider !== 'github' || !config.cli) return config
  const active = { ...config, token: await githubCliToken() }
  if (scope('github', await githubOwner(active)) !== config.cliAccount) throw new SourceError('source-cli-changed')
  return active
}

/** 验证实际项目和账号后再替换旧连接。带范围的 Jira 令牌通过云站点标识访问官方网关。 */
async function verify(data: z.infer<typeof setup>): Promise<Connection> {
  if (data.provider === 'github') {
    // 不接受同时提交两种授权，避免用户误以为实际使用的是另一种身份。
    if (data.cli && data.token) throw new SourceError('source-invalid')
    const config = { ...data, token: data.cli ? await githubCliToken() : data.token, projectId: '1' }
    const repo = z.object({ id: z.number().int(), full_name: z.string() })
      .parse((await api(config, '/repos/' + data.repository)).body)
    if (repo.full_name.toLowerCase() !== data.repository.toLowerCase()) throw new SourceError('source-missing')
    const owner = config.token ? await githubOwner(config) : 'public'
    return { ...config, projectId: scope('github', String(repo.id), owner),
      ...(data.cli ? { cliAccount: scope('github', owner) } : {}) }
  }
  const cloudId = data.scoped ? z.object({ cloudId: z.uuid() })
    .parse((await read(new URL('https://' + data.site + '/_edge/tenant_info'))).body).cloudId : undefined
  const config = { ...data, cloudId, projectId: '1' }
  const user = z.object({ accountId: z.string().min(1) }).parse((await api(config, '/rest/api/3/myself')).body)
  const project = z.object({ id: z.string(), key: z.string() })
    .parse((await api(config, '/rest/api/3/project/' + data.project)).body)
  if (project.key !== data.project) throw new SourceError('source-missing')
  return { ...config, projectId: scope('jira', data.site, project.id, user.accountId) }
}

/** Jira 富文本只提取可读文本和换行，避免在插件中执行远端 HTML 或加载远程附件。 */
function jiraText(value: unknown, depth = 0): string {
  if (!value || typeof value !== 'object' || depth > 30) return ''
  const node = value as Record<string, unknown>
  if (node.type === 'hardBreak') return '\n'
  // Jira 常把链接保存为卡片或文字标记。仅保留可读地址，不主动访问链接。
  if (node.type === 'inlineCard' || node.type === 'blockCard') {
    const url = (node.attrs as { url?: unknown } | undefined)?.url
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : ''
  }
  if (typeof node.text === 'string') {
    const href = Array.isArray(node.marks) && node.marks.find(mark => mark?.type === 'link')?.attrs?.href
    return typeof href === 'string' && /^https?:\/\//i.test(href) && href !== node.text
      ? node.text + ' (' + href + ')' : node.text
  }
  if (!Array.isArray(node.content)) return ''
  const body = node.content.map(child => jiraText(child, depth + 1)).join('')
  return ['paragraph', 'heading', 'codeBlock'].includes(String(node.type)) ? body + '\n' : body
}

/** 列表不传描述。打开详情或准备派发时才读取该条正文，避免超过面板传输上限。 */
function githubItem(config: z.infer<typeof github>, row: z.infer<typeof issue>, full = false) {
  if (row.pull_request) throw new SourceError('source-missing')
  const assigneeIds = row.assignees?.map(member => member.login) ?? (row.assignee ? [row.assignee.login] : [])
  const labels = (row.labels ?? []).map(label => typeof label === 'string' ? label : label.name)
  return {
    kind: 'github', id: String(row.number), key: '#' + row.number, title: row.title.slice(0, 4000),
    // 保留完整成员数组供列表逐人匹配，不能从截短的展示文本还原多人负责人。
    status: row.state === 'open' ? '开放' : '已关闭', assigneeIds, assignee: assigneeIds.join(', '), modified: row.updated_at,
    url: 'https://github.com/' + config.repository + '/issues/' + row.number,
    isBug: labels.some(label => /^(bug|缺陷)$/i.test(label)), typeLabel: 'Issue',
    ...(full ? { canEdit: Boolean(config.token), statusId: row.state,
      description: (row.body ?? '').slice(0, 100000), labels: labels.slice(0, 20) } : {})
  }
}

/** 不接受跨项目迁移后指向其他项目的工单。编号用于关联，完整 Jira Key 用于展示与提示。 */
function jiraItem(config: z.infer<typeof jira>, row: z.infer<typeof ticket>, full = false) {
  const id = row.key.slice(config.project.length + 1)
  if (!row.key.startsWith(config.project + '-') || !projectId.safeParse(id).success) throw new SourceError('source-stale')
  const data = row.fields
  return {
    kind: 'jira', id, key: row.key, title: data.summary.slice(0, 4000), status: data.status.name,
    typeLabel: data.issuetype.name, isBug: /^(bug|缺陷|故障)$/i.test(data.issuetype.name),
    // Jira 同名成员通过账号标识区分，显示名中的逗号属于姓名的一部分。
    assigneeIds: data.assignee?.accountId ? [data.assignee.accountId] : [],
    assignee: data.assignee?.displayName ?? '', priority: data.priority?.name ?? '', modified: data.updated,
    url: 'https://' + config.site + '/browse/' + row.key,
    ...(full ? { canEdit: true, statusId: data.status.id ?? '',
      description: jiraText(data.description).trim().slice(0, 100000) } : {})
  }
}

// 独立查询统计，不依赖最近 30 条。保留原始时间偏移，按北京时间归日后才计数。
const datedIssue = issue.extend({ created_at: z.string(), closed_at: z.string().nullish(), state_reason: z.string().nullish() })
const datedTicket = ticket.extend({
  fields: ticket.shape.fields.extend({ created: z.string(), resolutiondate: z.string().nullish(), resolution: named.nullish() }),
  changelog: z.object({ total: z.number(), histories: z.array(z.object({ created: z.string(),
    author: z.object({ accountId: z.string().nullish() }).nullish(),
    items: z.array(z.object({ field: z.string(), fromString: z.string().nullish(), toString: z.string().nullish() })).optional()
  })) }).optional()
})

/** 使用当前连接核实本人身份。匿名访问和账号读取受限时保留项目数字，不能把所有人都算成其他人。 */
async function viewerId(config: Connection) {
  if (config.provider === 'github') {
    if (!config.token) return
    return String(z.object({ id: z.number().int() }).parse((await api(config, '/user')).body).id)
  }
  return z.object({ accountId: z.string().min(1) }).parse((await api(config, '/rest/api/3/myself')).body).accountId
}

/** GitHub 关闭事件才有实际操作人。仅查看当前仓库，排除 PR、重复和不计划处理的关闭。 */
async function githubClosures(config: Connection & { provider: 'github' }, day: string, solved: ReturnType<typeof resolutions>) {
  const schema = z.array(z.object({ event: z.string(), created_at: z.string(), state_reason: z.string().nullish(),
    actor: z.object({ id: z.number().int() }).nullish(),
    issue: z.object({ number: z.number().int(), pull_request: z.unknown().optional(), closed_at: z.string().nullish(),
      state_reason: z.string().nullish() }).nullish() }))
  for (let page = 1; page <= 12; page++) {
    const result = await api(config, '/repos/' + config.repository + '/issues/events', { page: String(page), per_page: '100' })
    const events = schema.parse(result.body)
    for (const event of events) {
      const row = event.issue
      if (!row || row.pull_request || event.event !== 'closed' || taskDay(event.created_at) !== day) continue
      const reason = event.state_reason ?? (row.closed_at === event.created_at ? row.state_reason : null)
      if (reason && reason !== 'completed') continue
      solved.add(String(row.number), event.created_at, event.actor?.id ? String(event.actor.id) : undefined)
    }
    // 仓库事件从新到旧分页。达到查询上限时标明可能缺失历史。
    if (!result.more || (events.length && events.every(row => taskDay(row.created_at) < day))) return false
  }
  return true
}

/** 查询所选日期仍可能有活动的工单。列表截断和历史权限不足都保留提示，不能冒充完整统计。 */
async function cloudDay(config: Connection, day: string) {
  const start = Date.parse(day + 'T00:00:00+08:00')
  const historical = day !== taskDay()
  const viewer = await viewerId(config).catch(() => undefined)
  const solved = resolutions(viewer)
  let historyMissing = config.provider === 'github' && await githubClosures(config, day, solved).catch(() => true)
  const items = []
  let cursor = ''
  let incomplete = false
  let latestOnly = false
  for (let page = 1; page <= 12; page++) {
    if (config.provider === 'github') {
      // GitHub 的更新时间仅反映最后一次活动。按日期起点分页，同时检查创建时间，排除混入工单页的拉取请求。
      const path = '/repos/' + config.repository + '/issues'
      const result = await api(config, path, { state: 'all', sort: 'updated', direction: 'asc', page: String(page),
        per_page: '100', since: new Date(start - 1000).toISOString() })
      for (const row of z.array(datedIssue).parse(result.body)) {
        if (row.pull_request) continue
        // 关闭事件不可见但存在明确关闭时间时只能统计总数，不能按最后一位负责人归属。
        const key = String(row.number)
        if (row.closed_at && taskDay(row.closed_at) === day && (!row.state_reason || row.state_reason === 'completed') &&
            !solved.records.has(key)) solved.add(key, row.closed_at)
        const flags = dailyFlags(day, row.created_at, row.updated_at, solved.records.has(key))
        if (flags.added || flags.changed) items.push({ task: githubItem(config, row), ...flags })
        if (historical && taskDay(row.updated_at) > day && taskDay(row.created_at) <= day) latestOnly = true
      }
      if (!result.more) break
    } else {
      // JQL 以账号时区解释日期，多取一天覆盖时区差，再按实际时间戳判断。历史查询还要检查字段变更日志。
      const since = new Date(start).toISOString().slice(0, 10)
      const result = await api(config, '/rest/api/3/search/jql', {
        jql: 'project = "' + config.project + '" AND updated >= "' + since + '" ORDER BY updated DESC',
        fields: fields + ',created,resolutiondate,resolution', maxResults: '100', expand: 'changelog',
        ...(cursor ? { nextPageToken: cursor } : {})
      })
      const data = z.object({ issues: z.array(datedTicket), isLast: z.boolean().optional(), nextPageToken: z.string().nullish() }).parse(result.body)
      for (const row of data.issues) {
        const history = row.changelog
        // 完成类别的实际流转或明确设置解决结果才记为解决。排除关闭重复项和取消。
        const key = row.key
        if (!history || history.total > history.histories.length) historyMissing = true
        for (const event of history?.histories ?? []) {
          if (taskDay(event.created) !== day) continue
          const changes = event.items ?? []
          const resolution = changes.find(item => item.field === 'resolution')
          const done = resolution ? resolved(null, resolution.toString) : changes.some(item =>
            item.field === 'status' && resolved(item.fromString, item.toString))
          if (done) solved.add(key, event.created, event.author?.accountId ?? undefined)
        }
        const date = row.fields.resolutiondate
        if (date && taskDay(date) === day && resolved(null, row.fields.resolution?.name) && !solved.records.has(key)) {
          solved.add(key, date)
        }
        const flags = dailyFlags(day, row.fields.created, row.fields.updated, solved.records.has(key) ||
          history?.histories.some(entry => taskDay(entry.created) === day))
        if (flags.added || flags.changed) items.push({ task: jiraItem(config, row), ...flags })
        if (historical && taskDay(row.fields.updated) > day && taskDay(row.fields.created) <= day &&
            (!history || history.total > history.histories.length)) latestOnly = true
      }
      if (data.isLast || !data.nextPageToken) {
        if (data.isLast === false) incomplete = true
        break
      }
      cursor = data.nextPageToken
    }
    if (page === 12) incomplete = true
  }
  // 出口只返回归属分类，操作者账号和变更明细不离开本次查询。
  return { items: items.map(item => ({ ...item, by: solved.records.get(config.provider === 'jira' ? item.task.key : item.task.id)?.by })),
    incomplete, latestOnly, historyMissing, anonymous: !viewer }
}

/** 每次只读一页。GitHub 的 Issues 接口同时返回 PR，过滤后即使为空仍保留下一页入口。 */
async function page(config: Connection, all: boolean, cursor?: string, statuses: string[] = []) {
  // Jira 只允许数字状态标识进入 JQL，GitHub 只接受固定枚举。
  const selected = [...new Set(statuses)]
  if (selected.some(id => config.provider === 'github' ? !['open', 'closed'].includes(id) : !projectId.safeParse(id).success)) {
    throw new SourceError('source-invalid')
  }
  if (config.provider === 'github') {
    const current = z.string().regex(/^[1-9]\d{0,5}$/).parse(cursor ?? '1')
    const result = await api(config, '/repos/' + config.repository + '/issues', {
      state: selected.length === 1 ? selected[0] : all || selected.length ? 'all' : 'open', sort: 'updated', direction: 'desc', per_page: '30', page: current
    })
    const items = z.array(issue).max(30).parse(result.body).filter(row => !row.pull_request)
      .map(row => githubItem(config, row))
    return { items, cursor: result.more ? String(Number(current) + 1) : null }
  }
  const jql = 'project = "' + config.project + '"' + (selected.length ? ' AND status IN (' + selected.join(',') + ')' : all ? '' : ' AND statusCategory != Done') + ' ORDER BY updated DESC'
  const result = await api(config, '/rest/api/3/search/jql', {
    jql, fields, maxResults: '30', ...(cursor ? { nextPageToken: cursor } : {})
  })
  const data = z.object({ issues: z.array(ticket).max(30), nextPageToken: z.string().nullish(), isLast: z.boolean().optional() })
    .parse(result.body)
  return { items: data.issues.map(row => jiraItem(config, row)), cursor: data.isLast ? null : data.nextPageToken ?? null }
}

const memberId = z.string().trim().min(1).max(256)
const update = detail.extend({
  expected: projectId, field: z.enum(['status', 'assignee']), value: memberId, replace: memberId.optional()
})
const issuePath = (config: Connection, id: string) => config.provider === 'github'
  ? '/repos/' + config.repository + '/issues/' + id : '/rest/api/3/issue/' + config.project + '-' + id

/** 版本包含当前状态与全体负责人，降低多个窗口同时编辑时覆盖他人修改的风险。 */
async function fetchItem(config: Connection, id: string) {
  const path = issuePath(config, id)
  const row = config.provider === 'github'
    ? githubItem(config, issue.parse((await api(config, path)).body), true)
    : jiraItem(config, ticket.parse((await api(config, path, { fields: fields + ',description' })).body), true)
  if (row.id !== id) throw new SourceError('source-stale')
  const assigneeIds = row.assigneeIds ?? []
  return { ...row, assigneeIds, editVersion: scope(config.projectId, id, row.modified, row.statusId || row.status, ...assigneeIds) }
}

/** 筛选读取整个项目的状态，流转则只允许当前工单可用的操作。 */
async function projectStatuses(config: Connection) {
  if (config.provider === 'github') return [{ id: 'open', label: '开放' }, { id: 'closed', label: '已关闭' }]
  const path = '/rest/api/3/project/' + config.project + '/statuses'
  const rows = z.array(z.object({ statuses: z.array(named.extend({ id: projectId })) })).parse((await api(config, path)).body)
  return [...new Map(rows.flatMap(row => row.statuses).map(({ id, name }) => [id, { id, label: name }])).values()]
}

/** Jira 提交的是流转编号而非目标状态编号，有必填字段的操作留给站点表单。 */
async function transitions(config: Connection, id: string) {
  if (config.provider === 'github') return (await projectStatuses(config)).map(row => ({
    ...row, target: row.id, requiresFields: false
  }))
  const response = await api(config, issuePath(config, id) + '/transitions', { expand: 'transitions.fields' })
  const transition = named.extend({
    id: projectId, to: named.extend({ id: projectId }),
    fields: z.record(z.string(), z.object({ required: z.boolean().optional(), hasDefaultValue: z.boolean().optional() })).optional()
  })
  return z.object({ transitions: z.array(transition) }).parse(response.body).transitions.map(row => ({
    id: row.id, target: row.to.id, label: row.name === row.to.name ? row.name : row.name + ' → ' + row.to.name,
    requiresFields: Object.values(row.fields ?? {}).some(field => field.required && !field.hasDefaultValue)
  }))
}

/** 成员按页加载，Jira 以可分配范围为准，重名成员用账号标识区分。 */
async function members(config: Connection, id: string, page: number, accountId?: string) {
  if (config.provider === 'github') {
    const result = await api(config, '/repos/' + config.repository + '/assignees', { per_page: '100', page: String(page) })
    const rows = z.array(z.object({ login: memberId })).parse(result.body)
    return { more: result.more, items: rows.map(row => ({ nick: row.login, name: row.login })) }
  }
  const result = await api(config, '/rest/api/3/user/assignable/search', {
    issueKey: config.project + '-' + id, startAt: String((page - 1) * 100), maxResults: '100', ...(accountId ? { accountId } : {})
  })
  const rows = z.array(z.object({ displayName: z.string(), accountId: memberId, active: z.boolean().optional() })).parse(result.body)
  return { more: rows.length === 100, items: rows.filter(row => row.active !== false)
    .map(row => ({ nick: row.accountId, name: row.displayName })) }
}

/** 只发送单字段修改。预检失败不提交，写入时断网或回读不符不自动重试。 */
async function editItem(config: Connection, data: z.infer<typeof update>) {
  if (!config.token) throw new SourceError('source-readonly')
  const { id, value, replace } = data
  const github = config.provider === 'github'
  const path = issuePath(config, id)
  let endpoint = path
  let change: Change
  let expectedOwners: string[] = []
  let target = ''
  const current = await fetchItem(config, id)
  if (current.editVersion !== data.expected) throw new SourceError('conflict')
  if (data.field === 'status') {
    const option = (await transitions(config, id)).find(row => row.id === value && !row.requiresFields)
    if (!option || option.target === current.statusId) throw new SourceError('conflict')
    target = option.target
    if (!github) endpoint += '/transitions'
    change = github ? { method: 'PATCH', body: { state: target } }
      : { method: 'POST', body: { transition: { id: value } } }
  } else {
    const owners = current.assigneeIds
    if (owners.includes(value)) throw new SourceError('conflict')
    if (github) {
      // GitHub 会替换整个列表，必须明确要转交的成员并保留其余人。
      if (!/^[a-zA-Z0-9][\w-]{0,99}$/.test(value) || (owners.length > 1 && !replace) ||
          (replace && !owners.includes(replace))) throw new SourceError('source-invalid')
      await api(config, path + '/assignees/' + value)
      expectedOwners = [...owners.filter(owner => owner !== (replace ?? owners[0])), value]
      change = { method: 'PATCH', body: { assignees: expectedOwners } }
    } else {
      if (!(await members(config, id, 1, value)).items.some(row => row.nick === value)) throw new SourceError('source-write-denied')
      expectedOwners = [value]
      endpoint += '/assignee'
      change = { method: 'PUT', body: { accountId: value } }
    }
  }
  try {
    await api(config, endpoint, {}, change)
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError('source-unconfirmed')
  }
  const saved = await fetchItem(config, id).catch(() => null)
  if (!saved || (target ? saved.statusId !== target : saved.assigneeIds.length !== expectedOwners.length ||
      expectedOwners.some(owner => !saved.assigneeIds.includes(owner)))) throw new SourceError('source-unconfirmed')
  return saved
}

/** 读写按来源分离，连接验证失败不覆盖原密钥。面板仅能读取自己当前连接下的工单。 */
export function registerTaskSources(orca: PluginWorkerOrcaApi, changed: (reset?: boolean) => void) {
  const key = (source: Provider) => 'task-source-' + source
  const saving = new Set<Provider>()
  // 密钥只在 worker 内解包；每次重新核对项目，防止换连接后旧卡片仍能操作新项目。
  async function current(source: Provider, id?: string) {
    const raw = await orca.secrets.get(key(source))
    if (!raw) return null
    const config = connection.parse(JSON.parse(raw))
    if (config.provider !== source) throw new SourceError('source-stale')
    // 切换项目后，已关联的工作区仍按本次登录验证过的原项目读取。
    if (id && id !== config.projectId) {
      const previous = config.provider === 'jira' && config.history?.find(item => item.projectId === id)
      if (!previous || config.provider !== 'jira') throw new SourceError('source-stale')
      return { ...config, ...previous }
    }
    return config
  }
  // 面板桥只返回固定错误码，不把 fetch、校验或凭据存储的原始异常送回界面。
  function handle<S extends z.ZodType>(name: string, schema: S, run: (data: z.output<S>) => Promise<unknown>) {
    orca.panels.handle(name, async raw => {
      try {
        const parsed = schema.safeParse(raw)
        if (!parsed.success) return invalid
        return { ok: true, value: await run(parsed.data) }
      } catch (error) {
        return { ok: false, code: error instanceof SourceError ? error.message : 'source-offline' }
      }
    })
  }
  handle('source-config', input.extend({ projectId: projectId.optional() }), async ({ provider, projectId }) => {
    const config = await current(provider, projectId)
    return config ? describe(config) : null
  })
  handle('source-connect', setup.and(z.object({ onlyIfMissing: z.boolean().optional() })), async ({ onlyIfMissing, ...data }) => {
    if (saving.has(data.provider)) throw new SourceError('source-busy')
    saving.add(data.provider)
    try {
      // task board 只引导首次配置。若另一窗口已经连接，旧引导表单不能覆盖新凭据。
      if (onlyIfMissing && await current(data.provider)) throw new SourceError('source-stale')
      const config = await verify(data)
      // 先验证首屏读取权限，防止只有元数据权限的令牌替换可用连接。
      const first = await page(config, false)
      // CLI 管理自己的凭据。只保存连接定位信息、授权方式和用于核对身份的摘要。
      const saved = config.provider === 'github' && config.cli ? { ...config, token: '' } : config
      await orca.secrets.set(key(data.provider), JSON.stringify(saved))
      // 保存成功才让 task board 撤下旧来源，验证失败时仍可使用原连接。
      changed()
      return { project: describe(config), ...first }
    } finally {
      saving.delete(data.provider)
    }
  })
  handle('source-disconnect', input.extend({ projectId }), async data => {
    if (saving.has(data.provider)) throw new SourceError('source-busy')
    // 删除与验证使用同一把锁，旧窗口的断开请求不能删除刚在其他窗口验证的连接。
    saving.add(data.provider)
    try {
      if ((await current(data.provider))?.projectId !== data.projectId) throw new SourceError('source-stale')
      await orca.secrets.delete(key(data.provider))
      changed()
      return true
    } finally {
      saving.delete(data.provider)
    }
  })
  handle('source-items', list, async data => {
    const config = await current(data.provider)
    if (!config || config.projectId !== data.projectId) throw new SourceError('source-stale')
    return page(await authorized(config), data.all, data.cursor, data.statuses)
  })
  // 详情请求允许已验证的历史项目，项目选择和翻页仅接受当前项目。
  async function target(data: z.infer<typeof detail> | { provider: Provider; projectId: string }) {
    const config = await current(data.provider, data.projectId)
    if (!config) throw new SourceError('source-stale')
    return authorized(config)
  }
  handle('source-item', detail, async data => fetchItem(await target(data), data.id))
  handle('source-statuses', input.extend({ projectId }), async data => projectStatuses(await target(data)))
  handle('source-status-options', detail, async data => transitions(await target(data), data.id))
  handle('source-members', detail.extend({ page: z.number().int().min(1).max(1000).default(1) }),
    async data => members(await target(data), data.id, data.page))
  handle('source-update', update, async data => {
    if (saving.has(data.provider)) throw new SourceError('source-busy')
    saving.add(data.provider)
    try {
      const result = await editItem(await target(data), data)
      changed(false)
      return result
    } finally {
      saving.delete(data.provider)
    }
  })
  handle('source-projects', z.object({ provider: z.literal('jira'), projectId }), async data => {
    const config = await current('jira')
    if (config?.provider !== 'jira' || config.projectId !== data.projectId) throw new SourceError('source-stale')
    const choices = []
    // 使用偏移量分页，忽略响应中的下一页 URL。
    for (let startAt = 0; startAt < 5000;) {
      const page = z.object({ values: z.array(z.object({ key: z.string(), name: z.string() })),
        isLast: z.boolean().optional(), total: z.number().optional() }).parse(
        (await api(config, '/rest/api/3/project/search', { startAt: String(startAt), maxResults: '50' })).body)
      for (const row of page.values) {
        if (jira.shape.project.safeParse(row.key).success) choices.push({ id: row.key, name: row.key + ' · ' + row.name })
      }
      startAt += page.values.length
      if (page.isLast || !page.values.length || startAt >= (page.total ?? (page.isLast === false ? Infinity : 0))) break
    }
    return choices
  })
  handle('source-select', z.object({ provider: z.literal('jira'), projectId, project: jira.shape.project }), async data => {
    if (saving.has('jira')) throw new SourceError('source-busy')
    saving.add('jira')
    try {
      const old = await current('jira')
      if (old?.provider !== 'jira' || old.projectId !== data.projectId) throw new SourceError('source-stale')
      const next = await verify(jira.parse({ ...old, project: data.project }))
      const first = await page(next, false)
      const history = [...(old.history ?? []), { project: old.project, projectId: old.projectId }]
        .filter(row => row.projectId !== next.projectId)
      await orca.secrets.set(key('jira'), JSON.stringify({ ...next, history }))
      changed()
      return { project: describe(next), ...first }
    } finally {
      saving.delete('jira')
    }
  })
  return {
    // 工作区只需要来源标识，不接触令牌或账号详情。
    account: async (source: Provider, id: string) => (await current(source, id).catch(() => null))?.projectId === id ? source : null,
    // 统计只能读取当前选中的连接，不接受窗口指定其他项目或复用历史凭据。
    async daily(source: Provider, project: string, day: string) {
      const config = await current(source)
      if (config?.projectId !== project) throw new SourceError('source-stale')
      return cloudDay(await authorized(config), day)
    },
    // 总览与侧栏共用项目校验及分页，最近更新需要包含已关闭项。凭据只保留在本模块。
    async recent(source: Provider) {
      const config = await current(source)
      if (!config) return null
      const { items, cursor } = await page(await authorized(config), true)
      return { project: describe(config), items, more: Boolean(cursor) }
    }
  }
}
