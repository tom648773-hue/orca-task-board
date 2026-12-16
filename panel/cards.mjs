import { button, errors, kinds, node, request, run, statusText, tapd } from './view.mjs'

/** 展示层使用中文类型，保留 TAPD 自定义待办类别。关联键始终使用原始 kind。 */
function typeLabel(item) {
  return item.typeLabel && !['STORY', 'BUG', 'TASK', 'ITEM'].includes(item.typeLabel)
    ? item.typeLabel : kinds[item.kind]
}

/** 优先级文字原样展示。常见紧急程度增加颜色提示，自定义值使用宿主中性色。 */
export function badges(item) {
  const group = node('span', '', 'badges')
  const status = node('span', statusText(item.kind, item) || '未标状态', 'business-status')
  const priority = node('span', item.priority || '未设优先级', 'priority')
  priority.title = '优先级'
  if (/^(急|紧急|最高|严重|致命|urgent|critical|p0)$/i.test(item.priority)) priority.dataset.level = 'urgent'
  else if (/^(高|较高|high|p1)$/i.test(item.priority)) priority.dataset.level = 'high'
  group.append(status, priority)
  return group
}

// 仅在行仍属于当前页面时更新。工单引用不写入 DOM，翻页后随旧行一起释放。
const mergeLinks = new WeakMap()
const queued = new Set()

/** 一次渲染的关联合成一批。查询不阻塞打开按钮，回执未知或失败时保留原来的工作区状态。 */
async function checkMerges() {
  const rows = [...queued].filter(row => row.isConnected)
  queued.clear()
  for (let offset = 0; offset < rows.length; offset += 50) {
    const batch = rows.slice(offset, offset + 50)
    const links = batch.map(row => mergeLinks.get(row))
    const results = await request('workspace-merges', { links }).catch(() => null)
    for (const [index, row] of batch.entries()) {
      if (results?.[index] !== true || !row.isConnected || !mergeLinks.has(row)) continue
      mergeLinks.delete(row)
      const badge = node('span', '已合并过', 'linked merged')
      badge.title = '这个工作区的提交曾合入其他分支，之后可能还有新提交。'
      // 常态行复用原标签位置。创建回执异常或原区已删除时，保留原来的警告。
      if (row.firstElementChild?.classList.contains('linked')) row.firstElementChild.replaceWith(badge)
      else row.prepend(badge)
    }
  }
}

/** 首次展示与手动切回面板共用队列。同一轮渲染中的多张卡片只触发一次批量请求。 */
export function trackMerge(row, ref, workspaceId) {
  mergeLinks.set(row, { projectId: ref.projectId, kind: ref.kind, id: ref.id, workspaceId })
  if (!queued.size) queueMicrotask(checkMerges)
  queued.add(row)
}

/** 后台列表可能仍保留在 DOM 中，只复查当前可见页面的关联。 */
function refreshMerges() {
  if (document.hidden) return
  for (const row of document.querySelectorAll('.workspace-row')) {
    const link = mergeLinks.get(row)
    if (link?.workspaceId && !row.closest('[hidden]')) trackMerge(row, link, link.workspaceId)
  }
}

// 列表可能长时间隐藏在详情后，返回时也要能继续检查。空页面只查询 DOM，不调用 worker。
document.addEventListener('visibilitychange', refreshMerges)
window.setInterval(refreshMerges, 60_000)

/** 详情和列表复用同一行。关联存在时此按钮只能导航，永远不走创建或聊天路径。 */
export function workspaceRow(ref, workspaceId, refresh, name = '') {
  const row = node('div', '', 'workspace-row')
  const state = node('span', '已创建工作区', 'linked')
  const open = button('打开工作区', event => {
    event.stopPropagation()
    void run(async () => {
      try {
        await tapd('open-workspace', { ...ref, workspaceId })
      } catch (error) {
        // 原区可能刚被删除。保留打开失败的原因，同时重新读取当前关联供用户恢复。
        await refresh().catch(() => {})
        throw error
      }
    }, '正在打开工作区…')
  }, 'workspace-button')
  open.title = name || `打开 #${ref.id} 的工作区`
  row.append(state, open)
  trackMerge(row, ref, workspaceId)
  return row
}

/** DOM 分离详情和主操作，避免按钮嵌套导致键盘或鼠标触发两次。 */
function card(item, showProject, showDetail) {
  const article = node('article', '', 'ticket')
  const detail = button('', () => showDetail(item), 'ticket-body')
  const header = node('span', '', 'ticket-header')
  // Jira 显示完整项目编号，GitHub 和 TAPD 保留各自的数字编号格式。
  const reference = node('span', `${typeLabel(item)}  ${item.key ?? '#' + item.id}`, 'reference')
  header.append(reference, badges(item))
  const title = node('strong', item.title?.trim() ? item.title : '（无标题）', 'ticket-title')
  title.title = title.textContent
  const meta = node('span', '', 'ticket-meta')
  const owner = node('span', item.assignee || '未分配', 'owner')
  owner.title = '负责人'
  meta.append(owner)
  if (showProject) meta.append(node('span', item.project.name, 'project-label'))
  if (item.due) meta.append(node('span', `${item.due} 截止`, 'due'))
  else if (!showProject && item.modified) meta.append(node('span', `${item.modified.slice(0, 10)} 更新`, 'due'))
  detail.append(header, title, meta)
  article.append(detail, node('div', '正在核对工作区…', 'workspace-row muted'))
  article.dataset.key = `${item.project.id}/${item.kind}/${item.id}`
  return article
}

// 卡片被筛选或分页替换时，旧行可随 DOM 一起回收，无需持有整个历史列表。
const cardRows = new WeakMap()

/** 在原卡片内替换工作区操作。后台请求不能跳转页面、替换其他工单或重置滚动。 */
function renderState(row, state) {
  const { actions, ref, article, item } = row
  const refresh = () => loadStates([row], actions)
  const footer = article.lastElementChild
  const focused = footer.contains(document.activeElement)
  let next
  if (state.pending) {
    next = node('div', '正在后台创建工作区…', 'workspace-row muted')
  } else if (state.workspaceId) {
    next = workspaceRow(ref, state.workspaceId, refresh)
    if (state.attention) {
      next.firstElementChild.textContent = '已创建，详情待核实'
      next.firstElementChild.className = 'warning'
    }
  } else if (state.message) {
    // 创建失败或回执未知时保留核实入口，不允许卡片直接再发一次。
    next = node('div', '', 'workspace-row')
    const label = node('span', '创建结果待核实', 'warning')
    label.title = state.message
    next.append(label, button('查看详情', () => actions.detail(item), 'workspace-button'))
  } else {
    next = node('div', '', 'workspace-row')
    const missing = state.code === 'workspace-missing'
    const pending = state.code === 'workspace-create'
    const retry = state.code && !missing && !pending
    const text = missing ? '原工作区已失效' : pending ? '创建结果待核实'
      : retry ? (state.code === 'workspace-denied' ? '无权读取工作区' : '工作区读取失败') : '未创建工作区'
    const label = node('span', text, state.code ? 'warning' : 'muted')
    if (state.code) label.title = errors[state.code]
    // 异常或未决状态必须先核实，不能把查询失败当成从未创建。
    const action = button(retry ? '重试' : state.code ? '查看详情' : '开始', event => {
      event.stopPropagation()
      if (retry) void run(refresh, '正在核对工作区…')
      else if (state.code) actions.detail(item)
      else actions.start(item)
    }, state.code ? 'workspace-button' : 'workspace-button primary')
    next.append(label, action)
    if (missing) trackMerge(next, ref)
  }
  footer.replaceWith(next)
  // 异步到达前用户可能已经移到别处，不抢回焦点。
  if (focused || (article.dataset.restore === 'action' && document.activeElement === article.firstElementChild)) {
    next.querySelector('button')?.focus({ preventScroll: true })
  }
  delete article.dataset.restore
}

/** 只更新仍属于这张工单的卡片。项目列表与待办有可能同时保留它。 */
export function updateWorkspaceCards(ref, state) {
  const key = `${ref.projectId}/${ref.kind}/${ref.id}`
  for (const article of document.querySelectorAll('.ticket')) {
    const row = cardRows.get(article)
    if (row && article.dataset.key === key) renderState(row, state)
  }
}

/** 请求期间若卡片已收到后台进度或结果，迟到的目录快照不得覆盖更新的按钮。 */
async function loadStates(rows, actions) {
  const footers = rows.map(row => row.article.lastElementChild)
  const states = await request('workspace-states', { refs: rows.map(row => row.ref) }).catch(() => null)
  for (const [index, row] of rows.entries()) {
    if (!row.article.isConnected || row.article.lastElementChild !== footers[index]) continue
    renderState(row, actions.pending(row.ref) ? { pending: true } : states?.[index] ?? { code: 'workspace-read' })
  }
}

/** 两个列表共用卡片。批量上限与项目工单分页一致，工作区加载不阻塞详情入口。 */
export function renderCards(container, items, actions, showProject = false) {
  const focus = document.activeElement
  const active = container.contains(focus) ? focus.closest('.ticket') : null
  const rows = items.map(item => ({
    item, actions, article: card(item, showProject, actions.detail),
    ref: { projectId: item.project.id, kind: item.kind, id: item.id }
  }))
  for (const row of rows) cardRows.set(row.article, row)
  container.replaceChildren(...rows.map(row => row.article))
  // 待办在后台轮询，保留焦点所在的工单以及按钮类型。
  const current = rows.find(row => row.article.dataset.key === active?.dataset.key)
  if (current) {
    if (focus.closest('.workspace-row')) current.article.dataset.restore = 'action'
    current.article.firstElementChild.focus({ preventScroll: true })
  }
  for (let index = 0; index < rows.length; index += 50) {
    void loadStates(rows.slice(index, index + 50), actions)
  }
}
