import { createHash, randomUUID } from 'node:crypto'
import * as z from 'zod'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'
import type { registerTaskSources } from './task-sources'
import { listTapdProjects, listTapdTasks } from './tapd/tapd-task-source'
import { filterStatuses } from './tapd/tapd-task-status'
import { daySchema, tapdDay, type DailyFlags } from './task-days'
import { dashboardCommand } from './dashboard-entry'

type Session = { id: string; author: string; token: string }
type Sources = ReturnType<typeof registerTaskSources>
type Source = 'tapd' | 'jira' | 'github'
// 只传列表所需的短字段，详情、链接和派发内容始终从单条接口重新读取。
type Item = {
  id: string; key?: string; title: string; assignee: string; assigneeIds?: string[]; modified: string
  status: string; statusLabel?: string; priority?: string; typeLabel?: string
}
type Project = { id: string; name: string }
type Result = {
  source: Source; state: 'ready' | 'offline' | 'choose' | 'partial' | 'disconnected'
  rows: ReturnType<typeof compact>[]; project?: string; projectId?: string; more?: boolean
  filterKey?: string
  incomplete?: boolean
  failures?: { kind: string; code: string }[]
  cliError?: string
  authError?: string
  site?: string
}
const hash = (fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
const interval = 10 * 60_000

/** 同号任务按账号、项目、类型隔离。某些 TAPD 项目不提供时间戳，补用列表内容检测变更。 */
function compact(source: Source, owner: string, project: Project, kind: string, row: Item) {
  // 选择器持久化隔离到账号和项目的摘要，避免将姓名和账号原文写入本地偏好。
  const assignees = row.assigneeIds ?? (source === 'jira' ? [row.assignee] : row.assignee.split(',').map(value => value.trim()))
  const assigneeKeys = assignees.filter(Boolean).map(id => hash([source, owner, project.id, id]))
  return {
    assigneeKeys,
    // 超长项目名不参与自动路由，防止截断后刚好匹配另一个本地仓库。
    source, kind, owner, project: { id: project.id, name: project.name.slice(0, 240), complete: project.name.length <= 240 },
    key: hash([source, owner, project.id, kind, row.id]),
    // 负责人标识只随快照传递，不持久化。即使展示名相同，换人后也要刷新详情。
    ...(row.assigneeIds ? { assigneeIds: row.assigneeIds } : {}),
    version: hash([row.modified, row.title, row.status, row.statusLabel ?? '', row.assignee, row.priority ?? '', ...(row.assigneeIds ?? [])]),
    id: row.id, number: row.key ?? '#' + row.id, title: row.title.slice(0, 300),
    status: row.status.slice(0, 200), statusLabel: row.statusLabel ?? '', priority: row.priority?.slice(0, 80) ?? '',
    assignee: row.assignee.slice(0, 100), modified: row.modified.slice(0, 100), typeLabel: row.typeLabel?.slice(0, 60) ?? ''
  }
}

/** 跟随侧栏已选项目。多项目时不能用第一个项目猜测用户偏好；某类失败不吞掉其余类别。 */
async function projectTasks(orca: PluginWorkerOrcaApi, session: Session | null,
  current: () => boolean, publish: (result: Result) => void): Promise<Result> {
  const source = 'tapd'
  if (!session) return { source, state: 'disconnected', rows: [] }
  const [saved, projects] = await Promise.all([
    orca.storage.get('selected-project:' + session.id), listTapdProjects(session.author, session.token)
  ])
  if (!projects.ok) return { source, state: 'offline', rows: [] }
  const project = projects.value.find(row => row.id === saved) ?? (projects.value.length === 1 ? projects.value[0] : null)
  if (!project) return { source, state: 'choose', rows: [] }
  const account = session
  const selected = project
  const kinds = ['bug', 'story', 'task'] as const
  type Kind = typeof kinds[number]
  const records = new Map<string, ReturnType<typeof compact>>()
  const failures = new Map<Kind, string>()
  let incomplete = false
  const labels = new Map<string, string>()
  // 缺陷接口通常只有英文标识。同一轮同步只读一次当前项目的工作流，不改变编辑时使用的真实状态。
  const workflow = filterStatuses(project.id, 'bug', session.token).then(result => {
    if (result.ok) for (const item of result.value) labels.set(item.id, item.label)
  }).catch(() => {})

  /** 页号按模块单独推进。编号逆序不因状态编辑改变顺序，跨页重复时保留首次读到的记录。 */
  async function read(kind: Kind, page: number) {
    if (!current()) return false
    const result = await listTapdTasks({ connectionId: account.id, projectId: selected.id,
      kind, page, sort: 'newest' }, account.token, account.author, 200)
    if (!current()) return false
    if (!result.ok) {
      failures.set(kind, result.code)
      if (page > 1 || result.code !== 'permission') incomplete = true
      return false
    }
    const before = records.size
    for (const item of result.value.items) {
      const key = kind + ':' + item.id
      if (records.has(key)) continue
      records.set(key, compact(source, account.id, selected, kind, item))
    }
    // 如果来源忽略页码重复返回整页，停止该模块并提示重试，不无限请求也不冒充已读完。
    if (result.value.hasMore && records.size === before) {
      failures.set(kind, 'invalid')
      incomplete = true
      return false
    }
    return result.value.hasMore
  }

  /** 首屏和完成快照互相独立。状态表不可用时保留原始状态，不能因此丢弃已加载的缺陷。 */
  function snapshot(more: boolean): Result {
    const rows = [...records.values()].map(row => {
      const label = row.kind === 'bug' && labels.get(row.status)
      return label ? { ...row, statusLabel: label, version: hash([row.version, label]) } : row
    })
    return {
      source, project: selected.name, projectId: selected.id, filterKey: hash([source, account.id, selected.id]),
      more, ...(incomplete ? { incomplete: true } : {}),
      failures: [...failures].map(([kind, code]) => ({ kind, code })),
      state: !failures.size ? 'ready' : rows.length || failures.size < kinds.length ? 'partial' : 'offline',
      rows
    }
  }

  // 首次展示只等待每种类型的第一页。之后三个模块可以并行，每个模块内部始终串行，切换项目立即停止翻页。
  const first = await Promise.all(kinds.map(kind => read(kind, 1)))
  if (first.some(Boolean) && current()) publish(snapshot(true))
  await Promise.all(kinds.map(async (kind, index) => {
    if (!first[index]) return
    for (let page = 2; current(); page++) {
      if (!await read(kind, page)) break
    }
  }))
  await workflow
  return snapshot(false)
}

/** task board 合并完整 TAPD 项目和其他来源的近期快照。每个来源独立失败，所有窗口共用一次刷新。 */
export function registerDashboard(orca: PluginWorkerOrcaApi, session: () => Promise<Session | null>, sources: Sources, request: Parameters<typeof dashboardCommand>[0]) {
  let results: Result[] = []
  let generation = 0
  let revision = ''
  let refreshed = 0
  let loading: Promise<void> | undefined
  let fetching = false
  let publishing = Promise.resolve()
  let notify: ReturnType<typeof dashboardCommand>['notify'] | undefined
  let wake!: () => void
  let changed = new Promise<void>(resolve => { wake = resolve })

  // 每次快照变动只唤醒正在等待的读取者，避免面板用定时器反复查询慢来源。
  function advance() {
    wake()
    changed = new Promise<void>(resolve => { wake = resolve })
  }

  // 每个连接已由来源模块按项目和账号生成隔离 ID，不把连接配置带到界面。
  async function load(source: Source, epoch: number, publish: (result: Result) => void): Promise<Result> {
    try {
      if (source === 'tapd') return await projectTasks(orca, await session(), () => epoch === generation, publish)
      const data = await sources.recent(source)
      if (!data) return { source, state: 'disconnected', rows: [] }
      return { source, state: 'ready', project: data.project.name, projectId: data.project.id, more: data.more,
        filterKey: hash([source, data.project.id]),
        rows: data.items.map(row => compact(source, source, data.project, source, row)) }
    } catch (error) {
      // 工单同步失败不应隐藏已经保存的项目入口。只有凭据确实失效时才引导重新授权。
      if (source === 'jira' && error instanceof Error) {
        const saved = await sources.jiraSummary().catch(() => null)
        const code = error instanceof z.ZodError || error instanceof SyntaxError || error.message === 'jira-site-content'
          ? 'jira-format' : error.message
        const authError = ['jira-scope', 'jira-no-sites', 'jira-session', 'jira-tool-error', 'jira-format', 'jira-protocol',
          'source-limit', 'source-denied', 'source-offline', 'jira-reconnect'].includes(code) ? code : 'source-offline'
        if (saved) return { source, state: 'offline', rows: [], authError, projectId: saved.id,
          project: saved.name, site: saved.site, filterKey: hash([source, saved.id]) }
        if (authError !== 'jira-reconnect') return { source, state: 'offline', rows: [], authError }
      }
      // 同步失败只能回传固定诊断码，避免将 CLI 输出或账号信息带入 task board。
      if (source === 'github' && error instanceof Error &&
        ['source-cli-login', 'source-cli-missing', 'source-cli-changed', 'source-cli-access'].includes(error.message)) {
        return { source, state: 'offline', rows: [], cliError: error.message }
      }
      return { source, state: 'offline', rows: [] }
    }
  }

  // 分页边界或来源异常可能返回重复任务。按完整来源键去重，保留跨项目同号任务。
  let cachedRows: { revision: string; items: Result['rows'] } | undefined
  function rows() {
    if (cachedRows?.revision === revision) return cachedRows.items
    const unique = new Map(results.flatMap(result => result.rows).map(row => [row.key, row]))
    cachedRows = { revision, items: [...unique.values()] }
    return cachedRows.items
  }

  /** 刷新只维护内存快照和同步提示。切换账号时丢弃迟到的结果，不写入阅读记录。 */
  async function refresh(epoch: number) {
    fetching = true
    const order = ['tapd', 'jira', 'github'] as const
    const initial = !revision
    // 冷启动先放出 TAPD 首批和已经完成的其他来源。普通刷新保留现有完整快照，避免短暂缩成第一页。
    function publish(result: Result) {
      if (!initial || epoch !== generation) return
      results = results.filter(item => item.source !== result.source)
      results.push(result)
      results.sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source))
      if (result.rows.length && (results.length < order.length || results.some(item => item.source === 'tapd' && item.more))) {
        revision = randomUUID()
        refreshed = Date.now()
        advance()
      }
    }
    const next = await Promise.all(order.map(async source => {
      const result = await load(source, epoch, publish)
      publish(result)
      return result
    }))
    if (epoch !== generation) return
    fetching = false
    results = next
    refreshed = Date.now()
    revision = randomUUID()
    advance()
    notify?.('updated')
    // 入口名称保持固定，同步问题通过悬停提示说明，宿主不可用时不影响列表。
    publishing = publishing.then(async () => {
      const partial = results.some(row => ['offline', 'partial'].includes(row.state))
      await orca.host.call('statusBar.update', {
        id: 'tasks', text: 'task board', tooltip: partial ? '部分来源未同步' : '打开 task board',
        tone: partial ? 'warning' : 'accent'
      })
    }).catch(() => {})
    await publishing
  }

  /** 重复点击刷新和定时器共用同一个请求，网络超时由各来源原有的超时控制。 */
  function sync() {
    const epoch = generation
    return loading ??= refresh(epoch).finally(() => { if (epoch === generation) loading = undefined })
  }
  /** 宿主消息有大小限制。每块只携带同一个版本的任务，后续分块用偏移量取回，不能混入另一项目。 */
  function slice(offset: number) {
    const items = rows()
    let bytes = 0
    let end = offset
    while (end < items.length) {
      bytes += Buffer.byteLength(JSON.stringify(items[end])) + 1
      if (bytes > 640 * 1024 && end > offset) break
      end++
    }
    return { rows: items.slice(offset, end), ...(end < items.length ? { next: end } : {}) }
  }
  orca.panels.handle('center-slice', raw => {
    const input = z.object({ revision: z.uuid(), offset: z.number().int().positive() }).parse(raw)
    if (input.revision !== revision) return { superseded: true }
    return slice(input.offset)
  })
  orca.panels.handle('center-list', async raw => {
    const input = z.object({ refresh: z.boolean().optional(), revision: z.string().optional(), progressive: z.boolean().optional() }).parse(raw)
    const epoch = generation
    if (loading || input.refresh || !revision || Date.now() - refreshed >= interval) {
      const complete = sync()
      // 独立窗口先取已有快照。相同版本只等待下一批或全部结束，其他调用者仍获取完整结果。
      if (!input.progressive) await complete
      else if (!revision || input.revision === revision) await Promise.race([changed, complete])
    }
    if (epoch !== generation && input.progressive) return { superseded: true }
    if (!revision || epoch !== generation) throw new Error('连接已变更')
    if (input.revision === revision) return { unchanged: true }
    return { revision, refreshed, ...slice(0), sources: results.map(({ rows, ...meta }) => meta),
      ...(input.progressive && fetching ? { pending: true } : {}) }
  })

  // 日期查询只认当前快照中已核验的项目，切换账号、项目或刷新后废弃迟到的返回值。
  orca.panels.handle('center-daily', async raw => {
    const { day, source, revision: expected } = z.object({
      day: daySchema, source: z.enum(['tapd', 'github', 'jira']), revision: z.uuid()
    }).parse(raw)
    const selected = results.find(row => row.source === source)
    if (expected !== revision || !selected?.projectId || !selected.project) return null
    const project = { id: selected.projectId }
    // 日期卡片按整个项目计数，不带列表的搜索条件与负责人筛选。只向面板传递数字。
    const entries = new Map<string, DailyFlags & { by?: string }>()
    function add(kind: string, item: DailyFlags & { task: { id: string }; by?: string }) {
      const key = kind + ':' + item.task.id
      const previous = entries.get(key)
      entries.set(key, { added: item.added || !!previous?.added, changed: item.changed || !!previous?.changed,
        by: item.by ?? previous?.by })
    }
    let historyMissing = false
    let anonymous = false
    let incomplete = false
    let latestOnly = false
    if (source === 'tapd') {
      const login = await session()
      if (!login || selected.filterKey !== hash([source, login.id, project.id])) return null
      const modules = (['bug', 'story', 'task'] as const).filter(kind =>
        !selected.failures?.some(item => item.kind === kind && item.code === 'permission'))
      const reports = await Promise.all(modules.map(kind => tapdDay(kind, project.id, login.token, day, login.author)))
      if (!reports.some(item => item.available)) return null
      incomplete = modules.length !== 3 || reports.some(item => item.incomplete)
      latestOnly = reports.some(item => item.latestOnly)
      historyMissing = reports.some(item => item.historyMissing)
      for (const report of reports) for (const item of report.items) add(report.kind, item)
    } else {
      const report = await sources.daily(source, project.id, day)
      incomplete = report.incomplete
      latestOnly = report.latestOnly
      historyMissing = report.historyMissing
      anonymous = report.anonymous
      for (const item of report.items) add(source, item)
    }
    if (expected !== revision) return null
    const rows = [...entries.values()]
    const count = (by: string) => rows.filter(row => row.by === by).length
    return { added: rows.filter(row => row.added).length, changed: rows.filter(row => row.changed).length,
      mine: count('mine'), others: count('others'), unknown: count('unknown'), incomplete, latestOnly, historyMissing, anonymous }
  })

  if (orca.commands) {
    // 两个入口只唤起同一个独立窗口，不读取或切换侧栏，保留用户当前的工作区布局。
    const dashboard = dashboardCommand(request)
    // 只给宿主面板开放媒体窗口，task board 页面不能向自身注入任意窗口请求。
    orca.panels.handle('media-window', dashboard.preview)
    const open = dashboard.open
    notify = dashboard.notify
    orca.commands.register('task-board.open', open)
    orca.panels.handle('center-open', async () => ({ message: await open() ?? '' }))
    // 后台只同步数据，不启动原生进程或创建页面。
    const poll = () => { void sync().catch(() => {}) }
    // 安装或重载本身不访问业务服务。首次打开时按需取数，随后保留原有后台同步周期。
    setInterval(() => { if (revision) poll() }, interval).unref()
  }

  // 换账号时立即废弃内存中的旧数据，等新连接的读取结束后才提供下一帧。
  function invalidate(reset = true) {
    generation++
    revision = ''
    results = []
    cachedRows = undefined
    loading = undefined
    advance()
    if (reset) notify?.('reset')
    if (orca.commands) void sync().catch(() => {})
  }
  // 不接受面板指定的项目，重新从已保存的选择与当前账号可见项目中取得范围。
  orca.panels.handle('center-project', () => {
    invalidate()
    return { ok: true }
  })
  return invalidate
}
