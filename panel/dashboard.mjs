/* global orca */
import { announce, button, byId, errors, kinds, node, request, sourceOrder, statusText, tapd } from './view.mjs'
import { cancelJira, connectingJira, mountSourceForm, configureSource, sourceInput } from './source-form.mjs'
import { createDetail, reference } from './dashboard-detail.mjs'
import { projectPicker } from './project-picker.mjs'
import { assigneeFilter, statusFilter } from './status-filter.mjs'
import { customTasks } from './custom-tasks.mjs'
import { repairLabels } from './workspaces.mjs'
import { createDailyStats } from './dashboard-days.mjs'
import { appendCards, createBoard } from './dashboard-board.mjs'

const sources = { tapd: 'TAPD', jira: 'Jira', github: 'GitHub', custom: '自定义' }
const localSource = { source: 'custom', state: 'ready', filterKey: 'custom' }
let localRows = []
const phases = ['待处理', '进行中', '待验证', '已完成']
const connections = { disconnected: '未连接', choose: '请先选择项目', offline: '读取失败', partial: '部分数据不可用' }
const failures = { credentials: '需验证连接', permission: '无权限', 'not-found': '不可用', 'rate-limit': '请求限流',
  unavailable: '暂不可用', invalid: '数据异常' }
const activities = { working: '工作区运行中', permission: '等待授权', done: 'Agent 已结束', active: '工作区活跃' }
const viewKey = 'task-board:view'
const tabs = [...document.querySelectorAll('[data-view]')]
const taskDialog = byId('task-dialog')
let originKey
let view = 'overview'
let snapshot
let filter = ''
let byTime = false
let syncing = false
let refreshPending = false
let stateGeneration = 0
let sourceGeneration = 0
const groupsFilter = statusFilter(byId('phase'), rememberFilters, { label: '全部分组' })
const actualFilter = statusFilter(byId('actual-status'), rememberFilters)
const owners = assigneeFilter(byId('assignee-filter'), rememberFilters)
const picker = projectPicker(byId('project-options'), () => {
  detail.clear()
  void sync(true)
})
const displayKey = 'task-board:display'
const preferences = new Map()
let filterScope
let filterSource
let writes = Promise.resolve()

/** 连续勾选时按顺序落盘，写入失败不阻塞本次筛选。 */
function persist(key, value) {
  writes = writes.then(() => orca.storage.set(key, value))
    .catch(() => announce('暂时无法保存选择，当前窗口仍可继续使用。', 'error'))
}

/** 只记住明确选择的来源和排序。搜索框的自由输入不进入偏好。 */
function selectSource(source) {
  filter = source
  persist(displayKey, { source, byTime })
  render()
}

/** 只在用户更改勾选时写入，切换到全部、临时断连和刷新不会清掉原项目的选择。 */
function rememberFilters() {
  if (filterScope) {
    const value = { groups: [...groupsFilter.selected], statuses: [...actualFilter.selected],
      owners: [...owners.selected].filter(id => id === 'unassigned' || /^member:[a-f0-9]{32}$/.test(id)) }
    preferences.set(filterScope, value)
    persist('task-board:filters:' + filterScope, value)
  }
  render()
}

/** 在展示新快照前预读各项目偏好，切换标签可同步恢复，避免异步回读覆盖刚刚勾选的条件。 */
async function loadFilters(data) {
  await Promise.all(data.sources.map(async ({ filterKey }) => {
    if (!filterKey || preferences.has(filterKey)) return
    const saved = await orca.storage.get('task-board:filters:' + filterKey).catch(() => null)
    const values = key => Array.isArray(saved?.[key]) ? saved[key].filter(item =>
      typeof item === 'string' && item.length > 0 && item.length <= 200) : []
    preferences.set(filterKey, {
      groups: values('groups').filter(id => /^[0-3]$/.test(id)), statuses: values('statuses'),
      owners: values('owners').filter(id => id === 'unassigned' || /^member:[a-f0-9]{32}$/.test(id))
    })
  }))
}

/** 按来源和项目恢复上次选择。全部页只清空当前控件，不改变各来源的偏好。 */
function controls() {
  const source = snapshot.sources.find(row => row.source === filter)
  const project = ['tapd', 'jira'].includes(filter) && (source?.project || source?.state === 'choose') ? source : null
  const scope = source?.filterKey
  if (scope !== filterScope || filterSource !== filter) {
    const saved = preferences.get(scope)
    byId('search').value = ''
    groupsFilter.reset(saved?.groups)
    groupsFilter.options(phases.map((label, index) => ({ id: String(index), label })))
    actualFilter.reset(saved?.statuses)
    owners.reset(saved?.owners)
    picker.close()
    filterScope = scope
    filterSource = filter
  }
  const switches = byId('project-switches')
  switches.hidden = !project
  if (project) {
    // 同步工作区状态时保留原按钮，避免菜单失去锚点或第二次点击被当成外部点击。
    let trigger = switches.firstElementChild
    if (!trigger) {
      trigger = button('', () => {
        const row = snapshot.sources.find(item => item.source === filter)
        if (row) void picker.open(row.source, { id: row.projectId, name: row.project }, trigger)
      }, 'project-trigger')
      trigger.setAttribute('aria-controls', 'project-options')
      trigger.setAttribute('aria-expanded', 'false')
      switches.append(trigger)
    }
    const label = sources[project.source] + ' · ' + (project.project || '选择项目')
    trigger.title = label
    trigger.textContent = label
  } else {
    picker.close()
    switches.replaceChildren()
  }
  byId('assignee-filter').hidden = !filter || filter === 'custom'
  if (!filter) return
  const tasks = snapshot.rows.filter(row => row.source === filter)
  owners.options(tasks)
  // 旧版保存的是缺陷状态标识。仅当项目明确提供映射时才更新筛选展示，不丢弃其他勾选。
  if (filter === 'tapd') {
    const labels = new Map(tasks.filter(row => row.kind === 'bug' && row.statusLabel).map(row => [row.status, row.statusLabel]))
    const selected = [...actualFilter.selected]
    if (selected.some(id => labels.has(id) && labels.get(id) !== id)) {
      actualFilter.reset(selected.map(id => labels.get(id) ?? id))
    }
  }
  const choices = tasks.map(row => statusText(row.kind, row))
  if (filter === 'custom') choices.push(...phases)
  if (filter === 'github') choices.push('开放', '已关闭')
  actualFilter.options(choices.map(id => ({ id, label: id })), true)
}
const states = new Map()
const detail = createDetail({ describe, editCustom: row => local.open(row), edited(row, saved) {
  // 先反映已确认的修改，再同步来源列表。来源刷新中也不能吞掉更新。
  const latest = snapshot?.rows.find(item => item.key === row.key)
  if (latest) {
    row = latest
    // 转交后的成员摘要由新快照生成，不能把旧成员的筛选标识套在新人身上。
    if (saved.assignee !== row.assignee || (saved.assigneeIds &&
        JSON.stringify(saved.assigneeIds) !== JSON.stringify(row.assigneeIds))) delete row.assigneeKeys
    if (saved.assigneeIds) row.assigneeIds = saved.assigneeIds
    for (const key of ['status', 'statusLabel', 'assignee', 'modified']) row[key] = saved[key] ?? ''
    // 转交后可能已不符合筛选，关闭详情并更新列表。
    if (detail.selected()?.key === row.key) {
      if (visible().includes(row)) detail.update(row, true)
      else taskDialog.close()
    }
    render()
  }
  announce('修改已保存。')
  void sync(true)
}, changed: refresh => { render(); if (refresh) void sync(true); else void loadStates() } })
// 拖动仅影响看板列，其他视图始终按来源的实际状态统计。
const board = createBoard({ phase, phases, card, rows: () => snapshot?.rows.slice().sort(compare) ?? [], render })
// 本机数据与远端快照分别更新。切换项目或远端刷新时保留自定义任务。
const local = customTasks((rows, target) => {
  // 唤起时常见情况是版本未变，保留首帧中用户已经准备点击的节点。
  if (!target && (rows.length || filter !== 'custom') && rows.length === localRows.length &&
      rows.every((row, index) => row.key === localRows[index].key && row.version === localRows[index].version)) return
  localRows = rows
  if (!snapshot) {
    byId('loading').hidden = true
    snapshot = { rows: [], sources: [localSource], revision: '' }
  }
  snapshot.rows = [...snapshot.rows.filter(row => row.source !== 'custom'), ...rows]
  board.reconcile()
  if (filter === 'custom' && !rows.length) selectSource('')
  else render()
  // 编辑完成后刷新原详情，删除时退回列表。后台同步版本相同则不干扰已打开的派发表单。
  const current = detail.selected()
  if (current?.source === 'custom') {
    const latest = rows.find(row => row.key === current.key)
    if (!latest) taskDialog.close()
    else detail.update(latest)
  }
  if (target && !taskDialog.open) {
    const tile = [...byId(view).querySelectorAll('.task')].find(item => item.dataset.key === target)
    if (tile) {
      tile.focus({ preventScroll: true })
      tile.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    } else announce('任务已保存，当前筛选条件下不可见。')
  }
})
const groupOf = row => view === 'board' ? board.laneOf(row) : phase(row)
const sourceForm = mountSourceForm(() => { void sync(true) })
let setupSource = ''
let connecting = false

// 图标仅来自固定路径，不拼接工单文本或远程图片。
const paths = {
  calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M7 3v4 M17 3v4 M3 10h18 M8 14h2 M14 14h2 M8 17h2',
  add: 'M12 5v14 M5 12h14',
  file: 'M6 3h8l5 5v13H5V3z M14 3v5h5 M9 12h6 M9 16h6',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
  layers: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  board: 'M3 4h18v16H3z M9 4v16 M15 4v16',
  refresh: 'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  todo: 'M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h4',
  running: 'M12 3a9 9 0 1 1-9 9 M12 7v5l3 2 M4 7l1-1 M8 4l1-.5',
  verify: 'M9 4H4v17h16V4h-5 M9 2h6v4H9z M8 13l3 3 5-6',
  done: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9 M8 12l3 3 5-6'
}

/** 所有按钮都有文字标签，图标不额外参与读屏。 */
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

/** 来源自定义状态只做本地分组，始终保留原始标签，不通过看板写回状态。 */
function phase(row) {
  const value = (statusText(row.kind, row) || '').trim().toLowerCase()
  // 项目自定义的“接受/处理”与标准进行中使用同一列，保留网页原名供用户精确筛选。
  if (row.kind === 'bug' && /^接受\s*[\/／]\s*处理$/.test(value)) return 1
  if (/^(done|closed|completed|finished|verified|已关闭|已验证|已完成|完成|关闭|已解决并关闭|已发布|已上线|已验收|已取消|已拒绝|已归档)$/.test(value)) return 3
  if (/^(resolved|fixed|testing|review|in review|in test|qa|ready for qa|待测试|测试中|已修复|已解决|待验收|待验证|待回归|回归中|验证中|待审核|审核中|待提测)$/.test(value)) return 2
  if (/^(in progress|in_progress|progressing|processing|developing|working|implementing|进行中|修复中|解决中|处理中|开发中|实现中|执行中|已接受|已接收)$/.test(value)) return 1
  // 标签由项目自定义时，仍能按原始状态标识识别内置阶段。
  if (row.kind === 'bug' && row.statusLabel && row.statusLabel !== row.status) return phase({ ...row, statusLabel: '' })
  if (row.source === 'github' && states.get(row.key)?.progress === 'local') return 1
  return 0
}

/** 无优先级不冒充紧急任务。同等优先级下按更新时间排序，已完成项排在未完成后。 */
function rank(row) {
  const priority = row.priority.trim()
  if (/^(p0|critical|blocker|highest|紧急|最高|立即|致命|严重)$/i.test(priority)) return 0
  if (/^(p1|high|高|重要|较高)$/i.test(priority)) return 1
  if (/^(p2|middle|medium|中|普通|一般)$/i.test(priority)) return 2
  return 3
}

/** TAPD 使用本地日期，云服务带时区，统一换算后再比较。无时间戳放在末尾。 */
function timestamp(row) {
  return Date.parse(row.modified.replace(/^(\d{4}-\d\d-\d\d) /, '$1T')) || 0
}

/** 看板插入点要沿用与可见列表一致的基准顺序，不能因来源返回顺序不同而挪动其他卡片。 */
function compare(a, b) {
  return (byTime ? 0 : Number(phase(a) === 3) - Number(phase(b) === 3) || rank(a) - rank(b)) ||
    timestamp(b) - timestamp(a)
}

/** 总览和看板共用同一个结果集，状态、负责人、搜索词同时生效。 */
function matching(candidates) {
  // 汇总页的统计和卡片始终使用全部来源，不依赖隐藏控件的值。
  if (!filter) return candidates
  const search = byId('search').value.toLowerCase().trim()
  return candidates.filter(row => row.source === filter && owners.matches(row) &&
    groupsFilter.matches(String(groupOf(row))) && actualFilter.matches(statusText(row.kind, row)) && (!search || [row.title, row.number, row.assignee,
      row.project.name, sources[row.source]].join(' ').toLowerCase().includes(search)))
}

// 列表与看板共用排序副本，保留原始快照顺序。
function visible() {
  return matching(snapshot.rows).slice().sort(compare)
}

// 日期统计单独请求，不改变下方任务列表、排序或看板分组。
const daily = createDailyStats({ sources, icon })

/** 统一呈现来源、编号与状态。长 TAPD 编号在列表中缩写，悬停仍可读完整编号。 */
function describe(row) {
  const line = node('div', '', 'meta')
  const number = node('span', row.number.length > 14 ? '#' + row.id.slice(-8) : row.number, 'number')
  number.title = row.number
  line.append(node('span', sources[row.source], 'origin ' + row.source), number,
    node('span', statusText(row.kind, row) || phases[phase(row)], 'pill p' + phase(row)))
  return line
}

/** 任务卡片仅显示已核实的工作区状态；来源状态与工作区状态分开，防止误报修复完成。 */
function card(row, layout) {
  const control = button('', () => openDetail(row), 'task ' + layout)
  control.dataset.key = row.key
  control.setAttribute('aria-haspopup', 'dialog')
  control.setAttribute('aria-controls', 'task-dialog')
  const title = node('span', '', 'subject')
  title.append(node('strong', row.title || row.number))
  const state = states.get(row.key)
  const activity = detail.pending.has(row.key) ? '正在派发…' : state?.attention || state?.code ? '工作区待核实'
    : detail.messages.has(row.key) && !state?.workspaceId ? '查看派发结果'
    : state?.workspaceId ? activities[state.activity] || '已关联工作区' : ''
  const footer = node('div', '', 'meta sub')
  if (row.priority) footer.append(node('span', row.priority, 'priority r' + rank(row)))
  footer.append(node('span', row.typeLabel || kinds[row.kind]))
  if (row.source !== 'custom') footer.append(node('span', row.assignee || '未指派', 'ellipsis'))
  if (timestamp(row)) {
    const date = new Date(timestamp(row))
    footer.append(node('time', (date.getMonth() + 1) + '/' + date.getDate()))
  }
  // 卡片只显示附件数量，文件名和定位操作留在本机任务弹窗。
  if (row.source === 'custom' && row.attachments?.length) footer.append(node('span', row.attachments.length + ' 个附件'))
  // GitHub 仍显示来源的开放状态，本机进度单独标注，不把本地分组冒充平台写回。
  if (state?.progress === 'local' && phase(row) === 1) footer.append(node('span', '本机进行中', 'activity'))
  if (['unknown', 'blocked'].includes(state?.progress)) footer.append(node('span', '状态待核实', 'activity'))
  if (repairLabels[state?.repairStatus]) footer.append(node('span', repairLabels[state.repairStatus], 'activity'))
  if (state?.attachmentWarning) footer.append(node('span', '附件待核实', 'activity'))
  if (activity) footer.append(node('span', activity, 'activity'))
  control.append(describe(row), title, footer)
  control.title = row.title
  return control
}

/** 点击统计项可下钻到对应状态。环形图按筛选后的任务数计算，零任务不展示伪造占比。 */
function overview(rows, groups) {
  byId('metrics').replaceChildren(...groups.map((items, index) => {
    // 汇总视图的统计卡只展示数量，避免通过卡片绕过隐藏的筛选器。
    const style = 'metric sheet p' + index
    const box = filter ? button('', () => groupsFilter.toggle(String(index)), style) : node('div', '', style)
    if (filter) box.setAttribute('aria-pressed', String(groupsFilter.selected.has(String(index))))
    const tag = node('span', '', 'metric-icon')
    tag.append(icon(['todo', 'running', 'verify', 'done'][index]))
    box.append(tag, node('span', phases[index]), node('strong', String(items.length)))
    return box
  }))
  const tasks = byId('priority-list')
  const offset = tasks.scrollTop
  const previous = offset ? tasks.childElementCount : 0
  tasks.replaceChildren()
  appendCards(tasks, rows, row => card(row, 'line'), previous)
  tasks.scrollTop = offset
  if (!rows.length && byId('jira-sync-state').hidden) tasks.append(node('p', '暂无匹配任务', 'empty'))
  const distribution = byId('distribution')
  const ring = node('div', '', 'ring')
  ring.append(node('strong', String(rows.length)), node('small', '项任务'))
  const legend = node('div', '', 'stack legend')
  const arcs = []
  let total = 0
  for (const [source, label] of Object.entries(sources)) {
    if (source === 'custom' && !localRows.length) continue
    const count = rows.filter(row => row.source === source).length
    const start = total
    total += count * 100 / (rows.length || 1)
    arcs.push('var(--' + source + ') ' + start + '% ' + total + '%')
    const item = button('', () => selectSource(filter === source ? '' : source), 'quiet ' + source)
    item.append(node('i'), node('span', label), node('b', String(count)))
    legend.append(item)
  }
  if (rows.length) ring.style.background = 'conic-gradient(' + arcs.join(',') + ')'
  distribution.replaceChildren(ring, legend)
  const percent = rows.length ? Math.round(100 * groups[3].length / rows.length) : 0
  const progress = byId('progress')
  const bar = node('div', '', 'track')
  for (const index of [3, 2, 1, 0]) {
    const part = node('div', '', 'p' + index)
    part.style.width = groups[index].length * 100 / (rows.length || 1) + '%'
    bar.append(part)
  }
  progress.replaceChildren(node('strong', percent + '%'), bar,
    node('small', '已完成 ' + groups[3].length + ' 项，共 ' + rows.length + ' 项'))
}

/** 未连接与已连接但无任务分开处理。保持同一表单不受工作区轮询影响，跨来源立即清空。 */
function setupGuide() {
  // 后台重建快照会短暂缺少来源，保存成功的 reset 也可能早于回执。仅主动切换才撤销本窗口的登录。
  if (filter === 'jira' && setupSource === 'jira' && connectingJira()) return true
  const selected = snapshot.sources.find(item => item.source === filter)
  const reconnect = selected?.authError === 'jira-reconnect'
  const next = (selected?.state === 'disconnected' || reconnect) && ['jira', 'github'].includes(filter) ? filter : ''
  if (setupSource === next) return Boolean(next)
  cancelJira()
  setupSource = next
  sourceForm.reset()
  sourceForm.hidden = true
  byId('setup-source').hidden = !next
  byId('setup-message').textContent = ''
  if (!next) return false
  byId('setup-title').textContent = '连接 ' + sources[next]
  byId('setup-hint').textContent = next === 'jira'
    ? reconnect ? errors['jira-reconnect'] : '在浏览器中授权，自动查找可访问的站点和项目。'
    : '公开仓库可匿名查看 Issues。私有仓库可使用本机 GitHub CLI 登录或个人访问令牌。'
  const start = byId('setup-start')
  start.textContent = '配置 ' + sources[next]
  start.hidden = next === 'jira'
  byId('source-cancel').hidden = next === 'jira'
  if (next === 'jira') {
    configureSource(next, reconnect ? { id: selected.projectId, name: selected.project, site: selected.site } : null)
    sourceForm.hidden = false
    byId('source-disconnect').hidden = true
    return true
  }
  start.onclick = () => {
    configureSource(next)
    sourceForm.hidden = false
    start.hidden = true
    byId('source-disconnect').hidden = true
    sourceForm.querySelector('[name=repository]').focus()
  }
  return true
}

/** 配置操作仅发生在用户提交时。跨来源的迟到回执只同步数据，不能覆盖新页面或保存失败的令牌。 */
sourceForm.onsubmit = async event => {
  event.preventDefault()
  if (connecting || !setupSource || sourceForm.hidden || byId('source-save').hidden) return
  const provider = setupSource
  const message = byId('setup-message')
  connecting = true
  sourceForm.inert = true
  message.textContent = '正在验证项目读取权限…'
  try {
    const prior = snapshot.sources.find(item => item.source === provider && item.authError === 'jira-reconnect')
    await tapd('source-connect', { provider, ...sourceInput(provider),
      ...(prior ? { replaceProject: prior.projectId } : { onlyIfMissing: true }) })
    if (setupSource === provider) {
      sourceForm.reset()
      message.textContent = '连接已保存，正在同步。'
    }
    await sync(true)
  } catch (error) {
    if (setupSource === provider) message.textContent = Object.values(errors).includes(error?.message)
      ? error.message : '无法保存连接，请检查配置后重试。'
  } finally {
    connecting = false
    sourceForm.inert = false
  }
}
byId('source-cancel').onclick = () => {
  cancelJira()
  if (setupSource === 'jira') {
    const selected = snapshot.sources.find(item => item.source === 'jira')
    configureSource('jira', selected?.authError ? { id: selected.projectId, name: selected.project, site: selected.site } : null)
    return
  }
  sourceForm.reset()
  sourceForm.hidden = true
  byId('setup-start').hidden = false
  byId('setup-message').textContent = ''
}

/** 刷新列表不替换详情节点，防止打断输入参考或播放视频。 */
function render() {
  // 弹窗打开期间保持背景位置，关闭后一次性更新筛选和任务卡片。
  if (!snapshot || taskDialog.open) return
  controls()
  const rows = visible()
  const groups = phases.map((_, index) => rows.filter(row => groupOf(row) === index))
  const disconnected = new Set(snapshot.sources.filter(row => row.state === 'disconnected').map(row => row.source))
  const order = sourceOrder(disconnected)
  if (localRows.length || filter === 'custom') order.splice(order.length - disconnected.size, 0, 'custom')
  byId('add-task').hidden = Boolean(filter && filter !== 'custom')
  byId('sources').replaceChildren(...['', ...order].map(id => {
    const label = sources[id] || '全部'
    const item = button('', () => selectSource(id), 'source ' + id)
    item.setAttribute('aria-pressed', String(id === filter))
    if (id) item.append(node('i'))
    // 有权限缺口或同步错误时只在对应标签上提供详情，不重复占用任务列表上方的空间。
    const source = snapshot.sources.find(row => row.source === id)
    if (source && source.state !== 'ready') {
      const reason = errors[source.authError ?? source.cliError] || source.failures?.map(({ kind, code }) =>
        kinds[kind] + (failures[code] || '读取失败')).join('、') || connections[source.state]
      item.title = label + ' · ' + reason
      item.setAttribute('aria-description', reason)
    }
    const missing = disconnected.has(id)
    // 当前来源同时显示匹配数和总数，避免筛选后标签数字与列表看起来不一致。
    const total = snapshot.rows.filter(row => !id || row.source === id).length
    const count = id && id === filter && rows.length !== total ? rows.length + '/' + total : String(total)
    const waiting = id && !source && snapshot.pending
    item.append(label, node('small', waiting ? '同步中' : missing ? '未连接' : count))
    return item
  }))
  const setup = setupGuide()
  // 已保存但列表读取失败时保留项目切换入口。空工单和筛选结果为空都不是项目发现失败。
  const jira = !setup && filter === 'jira' && snapshot.sources.find(item => item.source === 'jira')
  const hint = byId('jira-sync-state')
  hint.hidden = !jira || rows.length > 0 || !['offline', 'ready'].includes(jira.state)
  if (!hint.hidden) {
    hint.textContent = jira.state === 'offline'
      ? 'Jira 工单同步失败。' + (errors[jira.authError] ?? '请稍后刷新。')
      : snapshot.rows.some(row => row.source === 'jira') ? '当前筛选没有匹配的 Jira 工单，请检查搜索词和筛选条件。'
      : '当前 Jira 项目没有可显示的工单，可点击项目名切换。'
  }
  // 统计只属于单一远程项目，切换总览和看板时共用，列表过滤不改变全员数字。
  daily.update(snapshot, filter)
  document.querySelector('.filters').hidden = setup || !filter
  for (const tab of tabs) {
    tab.setAttribute('aria-pressed', String(view === tab.dataset.view))
    byId(tab.dataset.view).hidden = setup || view !== tab.dataset.view
  }
  byId('board-toolbar').hidden = setup || view !== 'board'
  if (setup) return
  if (view === 'overview') overview(rows, groups)
  if (view === 'board') board.draw(groups, filter)
}

/** 只从任务卡片进入详情，保持来源和视图偏好不变。 */
function openDetail(row) {
  if (taskDialog.open) return
  originKey = row.key
  byId('detail-notice').textContent = ''
  taskDialog.showModal()
  void detail.show(row)
}

/** 关闭时停止媒体并撤销未完成的详情加载。后台派发和已输入的修复参考仍由详情模块持有。 */
function leaveDetail() {
  if (taskDialog.open) return
  detail.clear()
  render()
  const origin = originKey && [...byId(view).querySelectorAll('.task')].find(item => item.dataset.key === originKey)
  const target = origin || tabs.find(tab => tab.dataset.view === view)
  target.focus({ preventScroll: true })
  originKey = undefined
}

/** 仅持久化背景视图，旧版保存的无效偏好按默认总览打开。 */
function switchView(next) {
  if (!snapshot || next === view) return
  view = next
  persist(viewKey, view)
  render()
}

/** 关联按来源分批，避免逐项枚举宿主。慢回执不能覆盖后一轮同步的运行状态。 */
async function loadStates() {
  const epoch = ++stateGeneration
  const next = new Map()
  await Promise.all(Object.keys(sources).map(async source => {
    const rows = snapshot.rows.filter(row => row.source === source)
    for (let offset = 0; offset < rows.length; offset += 50) {
      // 完整项目可能有很多批。切换项目时不继续为失效快照查询工作区。
      if (epoch !== stateGeneration) return
      const page = rows.slice(offset, offset + 50)
      const values = await request('workspace-states', { refs: page.map(reference), includeStatus: true }).catch(() => [])
      page.forEach((row, index) => next.set(row.key, values[index]))
    }
  }))
  if (epoch !== stateGeneration) return
  // 工作区状态一致时避免重建整张看板，保留滚动位置和正在进行的交互。
  if (states.size === next.size && [...next].every(([key, value]) =>
    states.has(key) && JSON.stringify(states.get(key)) === JSON.stringify(value))) return
  states.clear()
  next.forEach((value, key) => states.set(key, value))
  board.reconcile()
  render()
}

/** 本机任务与外部来源并行读取。连续的强制同步合并为下一轮，期间不闪烁或提前解锁。 */
async function sync(refresh = false) {
  if (syncing) { refreshPending ||= refresh; return }
  const control = byId('refresh')
  syncing = control.disabled = true
  control.setAttribute('aria-busy', 'true')
  control.setAttribute('aria-label', '正在刷新任务')
  try {
    do {
      refreshPending = false
      await Promise.all([local.load(), loadSources(refresh)])
      refresh = refreshPending
    } while (refreshPending)
  } finally {
    // 即使读取失败也允许人工重试，按钮状态和旋转图标同时复原。
    syncing = control.disabled = false
    control.setAttribute('aria-busy', 'false')
    control.removeAttribute('aria-label')
  }
}

/** 先显示已返回的任务，后续沿用同一个同步请求。旧连接的慢响应不能覆盖新列表。 */
async function loadSources(refresh) {
  const generation = sourceGeneration
  let force = refresh
  try {
    while (generation === sourceGeneration) {
      const data = await request('center-list', { refresh: force, revision: snapshot?.revision ?? '', progressive: true })
      force = false
      if (generation !== sourceGeneration) return
      if (data.superseded) continue
      if (data.unchanged) break
      // 大项目按同一版本分块读取；同步途中若已切换账号或快照，丢弃整批重新取，不能拼接两个版本。
      let offset = data.next
      let stale = false
      while (offset !== undefined) {
        if (offset !== data.rows.length) throw new Error('无效的任务分页')
        const part = await request('center-slice', { revision: data.revision, offset })
        if (generation !== sourceGeneration) return
        if (part.superseded) { stale = true; break }
        if (!part.rows?.length) throw new Error('任务分页缺失')
        for (const row of part.rows) data.rows.push(row)
        offset = part.next
      }
      if (stale) continue
      const sources = [...data.sources, localSource]
      await loadFilters(data)
      if (generation !== sourceGeneration) return
      snapshot = { ...data, sources, rows: localRows.length ? [...data.rows, ...localRows] : data.rows }
      board.reconcile()
      const current = detail.selected()
      // 只在当前来源返回后判断工单是否离开筛选范围，慢来源不能导致已打开的详情误关。
      if (current && sources.some(item => item.source === current.source)) {
        const latest = visible().find(row => row.key === current.key)
        const source = sources.find(item => item.source === current.source)
        if (latest) detail.update(latest)
        else if (!data.pending && !source.incomplete && !['offline', 'partial'].includes(source.state)) taskDialog.close()
      }
      const project = sources.find(row => row.source === 'tapd')
      byId('synced').textContent = data.pending ? '正在同步…' : project?.incomplete ? 'TAPD 未同步完整，请刷新' :
        new Date(data.refreshed).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 同步'
      byId('loading').hidden = true
      render()
      if (!data.pending) break
    }
    if (generation === sourceGeneration && snapshot) void loadStates()
  } catch {
    if (generation !== sourceGeneration) return
    byId('loading').hidden = true
    if (!snapshot) {
      snapshot = { rows: localRows, sources: [localSource], revision: '' }
      render()
    }
    announce('无法同步任务，请检查插件连接后刷新。', 'error')
  }
}

/**
 * 原生窗口直接关闭，独立预览保留展开入口。已经交给 worker 的任务不依赖窗口存活。
 * 外部点击要求起点与终点均在遮罩，拖动卡片、拖选文本、操作原生选择窗不会误关父层。
 */
function setupDismissal() {
  const center = byId('center')
  const rest = byId('center-rest')
  const reopen = byId('reopen-center')
  const close = byId('close-center')
  const launch = byId('launch-dialog')
  let scroll = 0
  function hide() {
    if (center.hidden || document.querySelector('dialog[open]')) return
    for (const menu of center.querySelectorAll('details[open]')) menu.open = false
    if (orca.dismiss) {
      // 窗口复用时不能保留未提交的连接凭据或展开的项目选项。
      picker.close()
      if (!sourceForm.hidden) byId('source-cancel').click()
      void orca.dismiss()
      return
    }
    scroll = window.scrollY
    center.hidden = true
    rest.hidden = false
    reopen.focus()
  }
  function show() {
    if (!center.hidden) return
    rest.hidden = true
    center.hidden = false
    close.focus({ preventScroll: true })
    window.scrollTo(0, scroll)
    void sync()
  }
  close.onclick = hide
  reopen.onclick = show
  // 避免把筛选器、输入法、系统弹窗已处理的 Esc 再用于关闭 task board。
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
        !event.target.isConnected || event.target.closest?.('details,dialog,#project-options') || document.querySelector('dialog[open],.drag-ghost')) return
    const menu = [...center.querySelectorAll('details[open]')].find(item => !item.closest('[hidden],dialog'))
    if (menu) { menu.open = false; return }
    hide()
  })
  let outside = false
  const backdrop = event => event.target === document.body || event.target === document.documentElement
  document.addEventListener('pointerdown', event => { outside = backdrop(event) })
  document.addEventListener('click', event => {
    if (outside && backdrop(event)) hide()
    outside = false
  })
  byId('close-launch').onclick = () => launch.close()
  launch.addEventListener('close', () => {
    if (!launch.open) byId('dispatch').replaceChildren()
  })
  // 使用原有关闭按钮，复用保存中和选文件时的锁。Esc 由原生 dialog 的取消事件处理。
  for (const [dialog, control] of [[taskDialog, 'close-detail'], [launch, 'close-launch'], [byId('custom-dialog'), 'close-custom'], [byId('days-dialog'), 'close-days']]) {
    let armed = false
    const onShade = event => {
      const rect = dialog.getBoundingClientRect()
      return event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom)
    }
    dialog.onpointerdown = event => { armed = onShade(event) }
    dialog.onclick = event => {
      if (armed && onShade(event)) byId(control).click()
      armed = false
    }
  }
}

/** 独立窗口无需文档。兼容可提供文档的离线预览环境。 */
async function start() {
  await orca.document?.get()
  const [saved, display] = await Promise.all([viewKey, displayKey].map(key => orca.storage.get(key).catch(() => null)))
  if (Object.hasOwn(sources, display?.source)) filter = display.source
  byTime = display?.byTime === true
  byId('sort').textContent = byTime ? '按更新时间 ↓' : '按优先级 ↓'
  if (tabs.some(tab => tab.dataset.view === saved)) view = saved
  for (const tab of tabs) {
    tab.prepend(icon(tab.dataset.view))
    tab.onclick = () => switchView(tab.dataset.view)
  }
  byId('layers').append(icon('layers'))
  byId('add-task').prepend(icon('add'))
  byId('attach-file').prepend(icon('file'))
  byId('attach-folder').prepend(icon('folder'))
  byId('close-detail').onclick = () => taskDialog.close()
  taskDialog.addEventListener('close', leaveDetail)
  setupDismissal()
  byId('refresh').prepend(icon('refresh'))
  byId('refresh').onclick = () => { announce(''); void sync(true) }
  byId('search').oninput = render
  byId('sort').onclick = () => {
    byTime = !byTime
    persist(displayKey, { source: filter, byTime })
    byId('sort').textContent = byTime ? '按更新时间 ↓' : '按优先级 ↓'
    render()
  }
  await loadFilters({ sources: [localSource] })
  // 系统关闭按钮可跳过页面内的关闭逻辑，复用窗口前也要清理未提交的来源表单。
  window.addEventListener('center-closed', () => {
    picker.close()
    if (!sourceForm.hidden) byId('source-cancel').click()
  })
  // 复用窗口时异步核对快照与工作区状态，不清空现有列表。
  window.addEventListener('center-shown', () => { daily.rollover(); void sync() })
  window.addEventListener('center-updated', () => { void sync() })
  window.addEventListener('center-reset', () => {
    // 换项目、退出或更换账号时立即撤掉旧数据，即使窗口当前不可见。
    daily.clear()
    sourceGeneration++
    stateGeneration++
    states.clear()
    snapshot = { rows: localRows, sources: [localSource], revision: '', pending: true }
    if (detail.selected()?.source !== 'custom') {
      detail.clear()
      taskDialog.close()
    }
    byId('synced').textContent = ''
    render()
    void sync(true)
  })
  await Promise.all([board.load(), sync()])
  // 预览页以可见性变化触发同步，原生窗口由显示事件触发，避免重复读取。
  const update = () => { if (!document.hidden && !byId('center').hidden) { daily.rollover(); void sync() } }
  if (!orca.dismiss) document.addEventListener('visibilitychange', update)
  window.setInterval(update, 60_000)
}
void start().catch(() => announce('task board 初始化失败，请重新打开。', 'error'))
