/* global orca */

import {
  announce,
  button,
  byId,
  errors,
  externalLink,
  field,
  kinds,
  node,
  on,
  openExternal,
  plainText,
  request,
  row,
  run,
  submit,
  tapd,
  view,
  whenIdle,
  pageRevision
} from './view.mjs'
import { canMergeRepair, repairPreference, repairLabels, chatNote, chooseProject, makePrompt, promptPreview, skipSetup } from './workspaces.mjs'
import { badges, renderCards, trackMerge, updateWorkspaceCards, workspaceRow } from './cards.mjs'
import { richText } from './rich-text.mjs'
import { loadAttachments, resetMedia, syncAttachments } from './media.mjs'
import { statusFilter } from './status-filter.mjs'
import { statusMenuFor, changeStatus } from './task-edits.mjs'
import { assigneeField } from './assignee.mjs'
import { createSources } from './sources.mjs'
import { createTodoView } from './todos.mjs'

let account = null
let projects = []
let project = null
let kind = 'story'
let items = []
let itemPage = 0
let remainingStatuses = []
let appliedFilters
const statusChoices = statusFilter(byId('item-status'), () => {}, {
  custom: true,
  load: async () => {
    const typeIds = kind === 'story' ? [...new Set(items.map(row => row.workItemTypeId).filter(Boolean))] : []
    const target = { projectId: project.id, kind }
    const ids = typeIds.length ? typeIds : [null]
    const menus = []
    for (let index = 0; index < ids.length; index += 3) {
      const results = await Promise.allSettled(ids.slice(index, index + 3).map(typeId =>
        tapd('filter-statuses', { ...target, ...(typeId ? { typeId } : {}) })))
      for (const result of results) if (result.status === 'fulfilled') menus.push(...result.value)
    }
    if (!menus.length) throw new Error(errors.unavailable)
    return menus
  }
})
let task = null
let detailContext = null
let todosDirty = false
let commentPage = 0
let statusMenu = null
let initialFields = null
let destinations = []
// 仅在当前表单解析一次富文本，输入代码时无需反复创建 DOM。确认未启动的任务按尝试编号暂存原消息。
let workspaceDescription = ''
const retryPrompts = new Map()
let previousAttempt = null
let recreate = false
let workspaceRevision = 0
let commentRevision = 0
// 面板可能先收到当前工作区，再完成登录。账号和项目就绪后才可以反查关联。
let focusedId = null
let readyAccount = null
let ticketRevision = 0
const ticketButton = byId('workspace-ticket')
// 同一套详情控件服务两个入口。侧栏只接收聚焦事件，完整来源浏览器由「项目与待办」编辑器承载。
let workspaceOnly = true
let initialized = false
const drafts = new Map()
// 每张工单独立提交。账号、项目和种类都要参与区分，不能只按工单号去重。
const pendingWorkspaces = new Set()
// 外部项目标识已绑定连接账号，不依赖 TAPD 的登录和退出。
const externalKind = kind => kind === 'jira' || kind === 'github'
const workspaceOwner = kind => externalKind(kind) ? kind : account?.id
const pendingKey = ({ projectId, kind, id }) => `${workspaceOwner(kind)}/${projectId}/${kind}/${id}`
const pending = input => pendingWorkspaces.has(pendingKey(input))
const latestDestination = new Map()

const selectionKey = () => `selected-project:${account.id}`
const ref = () => ({ projectId: detailContext.project.id, kind: detailContext.kind, id: task.id })

/** 卡片开始先读取完整描述与最新关联。另一窗口已经创建时停在详情，不再弹出确认。 */
function cardActions(source) {
  const show = (item, start) => {
    // 在加载提示改变页面布局前记录位置。返回时不重新拉取整页工单。
    const scrollTop = window.scrollY
    void run(async () => {
      const opened = await openDetail(item.id, {
        project: item.project, kind: item.kind, typeLabel: item.typeLabel, source, scrollTop
      })
      if (opened && start && !byId('start').disabled && !byId('start').hidden && !recreate) await openStart()
    })
  }
  return { detail: item => show(item, false), start: item => show(item, true), pending }
}
const todoView = createTodoView(cardActions('todos'))
let tapdPage = 'list'
// 来源切换不会销毁待办筛选。编辑或准备创建时必须先结束当前表单，避免把内容送往其他来源。
const sources = createSources(cardActions('source-list'), (next, previous) => {
  if ((!byId('connection').hidden && byId('connection-token').value) ||
      (byId('connection').hidden && editingTicket())) {
    announce('请先完成或取消当前编辑，再切换来源。')
    return false
  }
  if (previous === 'tapd') {
    tapdPage = !byId('todos').hidden || (!byId('detail').hidden && detailContext?.source === 'todos') ? 'todos' : 'list'
    todoView.pause()
  }
  // 取消旧工单的后台定位和评论响应，已提交的后台建区任务仍可更新其原卡片。
  ticketRevision++
  commentRevision++
  workspaceRevision++
  resetMedia()
  ticketButton.hidden = true
  byId('settings-button').hidden = next !== 'tapd' || !account
  if (next === 'tapd') {
    if (!account) connectionView()
    else if (tapdPage === 'todos') showTodos()
    else {
      view('list')
      if (project) renderItems()
      if (!projects.length) void run(loadProjects)
    }
  }
  return true
})

/** 项目列表中每张卡片绑定加载时的项目与类型，避免后续切换筛选改变其打开目标。 */
function renderItems() {
  renderCards(byId('item-results'), items.map(item => ({ ...item, project, kind })), cardActions('list'))
}

function showTodos() {
  todoView.show(projects, project?.id, todosDirty)
  todosDirty = false
}

function connectionView() {
  const connected = Boolean(account)
  const status = byId('connection-status')
  status.textContent = connected ? '已连接' : '未连接'
  status.dataset.connected = String(connected)
  const accountLabel = byId('account')
  accountLabel.textContent = account ? `当前账号 ${account.name}` : ''
  accountLabel.hidden = !connected
  byId('connection-token').placeholder = connected ? '粘贴新的个人访问令牌' : '粘贴个人访问令牌'
  byId('disconnect').hidden = !connected
  byId('connection-back').hidden = !connected
  view('connection')
}

function renderProjects() {
  const search = byId('project-search').value.trim().toLocaleLowerCase()
  const matches = projects.filter(
    ({ name, id }) => name.toLocaleLowerCase().includes(search) || id.includes(search)
  )
  byId('project-results').replaceChildren(
    ...matches.map(({ id, name }) =>
      row(
        name,
        node('small', id),
        () =>
          void run(async () => {
            await selectProject(id)
          })
      )
    )
  )
  if (!matches.length) {
    byId('project-results').append(node('p', '没有匹配的 TAPD 项目。', 'muted'))
  }
}

function showProjectPicker(show) {
  byId('project-picker').hidden = !show
  if (show) {
    byId('project-search').value = ''
    renderProjects()
    if (byId('panel').inert) {
      byId('project-search').dataset.focusNext = ''
    } else {
      byId('project-search').focus()
    }
  }
}

/** 首次载入传入已保存的选择，后续切换使用内存值，避免为通知 task board 额外读一次存储。 */
async function selectProject(id, previous = project?.id) {
  const selected = projects.find((candidate) => candidate.id === id)
  if (selected?.id !== project?.id) {
    byId('filters').reset()
    statusChoices.reset()
    byId('item-results').replaceChildren()
    byId('item-empty').hidden = true
    byId('more-items').hidden = true
    items = []
    itemPage = 0
  }
  project = selected ?? null
  byId('project-name').textContent = project?.name ?? '选择 TAPD 项目'
  byId('project-name').title = project?.name ?? ''
  byId('issue-list').hidden = !project
  view('list')
  showProjectPicker(!project)
  if (project) {
    // 只有项目实际改变时才通知 task board。更新状态栏不阻塞侧栏加载，也不等待其他来源。
    if (previous !== project.id) {
      await orca.storage.set(selectionKey(), project.id)
      void request('center-project').catch(() => {})
    }
    await loadItems(true)
  }
}

/** 两个列表独立记忆选择，待办偏好和项目列表的选择可同时读取。 */
async function loadProjects() {
  projects = await tapd('projects')
  const [previous] = await Promise.all([orca.storage.get(selectionKey()), todoView.restore(account.id, projects)])
  if (readyAccount !== account) {
    readyAccount = account
    void followWorkspace()
  }
  await selectProject(previous ?? (projects.length === 1 ? projects[0].id : null), previous ?? null)
}

/** 首次加载和筛选会重置列表，翻页时按工单号去重并保留前页顺序。 */
async function loadItems(reset) {
  if (!project) {
    return
  }
  const form = byId('filters')
  const filters = Object.fromEntries(
    ['search', 'assignee', 'priority', 'label', 'sort'].flatMap((name) => {
      const value = field(form, name).value.trim()
      return value ? [[name, value]] : []
    })
  )
  const page = reset ? 1 : itemPage + 1
  // TAPD 单次查询只传一个状态。每种状态独立翻页，限制并发，旧查询未应用前不混入下一页。
  const query = reset ? { ...filters, assignedToMe: field(form, 'assignedToMe').checked } : appliedFilters
  const statuses = reset ? (statusChoices.selected.size ? [...statusChoices.selected] : ['']) : remainingStatuses
  const pages = []
  for (let index = 0; index < statuses.length; index += 3) {
    pages.push(...await Promise.all(statuses.slice(index, index + 3).map(status =>
      tapd('items', { projectId: project.id, kind, page, ...query, ...(status ? { status } : {}) }))))
  }
  const rows = [...(reset ? [] : items), ...pages.flatMap(result => result.items)]
  items = [...new Map(rows.map(item => [item.id, item])).values()]
  if (statuses.length > 1 || (!reset && statusChoices.selected.size)) {
    items.sort((a, b) => (query.sort === 'updated' ? (b.modified || '').localeCompare(a.modified || '') : 0) ||
      b.id.localeCompare(a.id, 'en', { numeric: true }))
  }
  appliedFilters = query
  remainingStatuses = statuses.filter((_, index) => pages[index].hasMore)
  itemPage = page
  statusChoices.options(items.map(item => ({ id: item.status, label: item.statusLabel || item.status })))
  renderItems()
  byId('item-empty').hidden = items.length > 0
  byId('more-items').hidden = !remainingStatuses.length
}

/** 使用详情页实际展示的操作标识校验下一次确认，旧表单不能覆盖较新的结果。 */
async function loadWorkspaces() {
  const start = byId('start')
  // 当前工作区本身已是关联目标，侧栏不提供新建、另建或跳转到其他工作区的入口。
  if (workspaceOnly) {
    byId('workspace-actions').hidden = true
    return
  }
  const linked = byId('linked-workspaces')
  start.disabled = true
  start.hidden = true
  const revision = ++workspaceRevision
  const context = detailContext
  if (pending(ref())) {
    linked.replaceChildren(node('p', '正在后台处理工作区…', 'muted'))
    return
  }
  const snapshot = await request('workspaces', { ...ref(), includeAttempt: true })
    .catch(() => ({ links: [], code: 'workspace-read' }))
  // 旧任务完成时用户可能已经打开下一张工单，禁止覆盖其关联和创建标识。
  if (revision !== workspaceRevision || context !== detailContext) return
  const { links, attempt, code, canRecover } = snapshot
  previousAttempt = attempt?.id ?? null
  recreate = code === 'workspace-missing' || attempt?.stage === 'creating'
  linked.replaceChildren()
  if (code) {
    const warning = node('p', errors[code], 'warning')
    linked.append(warning)
    // 已删除的工作区仍可显示此前核实过的合并记录，不影响重新检查和另建入口。
    if (code === 'workspace-missing') trackMerge(warning, ref())
    linked.append(button('重新检查工作区', () => void run(loadWorkspaces)))
    // 目录读取失败时仍可能存在有效关联，不能提供新建入口。
    if (code !== 'workspace-missing') return
  }
  start.hidden = links.length > 0
  start.disabled = false
  start.textContent = recreate ? '核实后再建工作区' : '开始'
  const current = links.some(link => link.id === attempt?.workspace?.id)
  // 多条历史关联都可导航，按钮只绑定各自的 ID。已删除工作区的送达信息不套用到旧区。
  for (const { id, name } of links) {
    if (links.length > 1) linked.append(node('small', name))
    linked.append(workspaceRow(ref(), id, loadWorkspaces, name))
  }
  if (current || attempt?.stage === 'creating') {
    if (repairLabels[snapshot.repairStatus]) linked.append(node('p', repairLabels[snapshot.repairStatus], 'warning'))
    const note = canRecover ? '旧版工作区标识解析失败，原工作区没有 Agent，可在此启动 Codex Chat。'
      : chatNote(attempt)
    linked.append(node('p', note, 'muted'))
    if (attempt.nameWarning) linked.append(node('p', 'Orca 未确认使用完整标题，工作区仍可打开。', 'warning'))
  }
  // 恢复发送始终是单独的显式操作，与打开工作区互不触发。
  if (current && (attempt.stage === 'retry' || canRecover)) {
    linked.append(button('在原工作区重试 Codex Chat 并发送工单', () => {
      // 只复用本次面板会话中同一次创建失败的消息，不能从另一个工单的表单取值。
      const prompt = retryPrompts.get(attempt.id) ?? taskPrompt()
      submitWorkspace('retry-chat', { ...ref(), includeTapdFiles: !externalKind(ref().kind), attemptId: attempt.id, prompt })
    }))
  }
}

/** 详情与卡片使用同一组业务状态和优先级标记。 */
function renderTask() {
  const details = task.details ?? {}
  const { project: itemProject, kind: itemKind, typeLabel } = detailContext
  const label = typeLabel && !['STORY', 'BUG', 'TASK', 'ITEM'].includes(typeLabel)
    ? typeLabel
    : kinds[typeLabel === 'TASK' ? 'task' : itemKind]
  const external = externalKind(itemKind)
  byId('external').textContent = '在 ' + (external ? kinds[itemKind] : 'TAPD') + ' 打开 ↗'
  byId('item-reference').textContent = `${itemProject.name} · ${label} ${task.key ?? '#' + task.id}`
  byId('item-title').textContent = task.title?.trim() ? task.title : '（无标题）'
  byId('item-badges').replaceChildren(badges({ ...task, kind: itemKind }))
  // 仅 TAPD 使用其专属媒体代理和富文本处理器。其他来源的描述与代码按纯文本展示。
  const description = byId('item-description')
  description.classList.toggle('source-text', external)
  if (external) description.textContent = task.description || '暂无描述。'
  else {
    description.replaceChildren(richText(task.description, task.url, ref()))
    syncAttachments()
  }
  const relatedStory = details.relatedStoryId
    ? externalLink(`/tapd_fe/${itemProject.id}/story/detail/${details.relatedStoryId}`, task.url)
    : null
  if (relatedStory) {
    relatedStory.textContent = `#${details.relatedStoryId}`
  }
  const properties = [
    ['负责人', assigneeField(ref(), task, saved => {
      // 转交后工单可能不再属于我的待办。只合并负责人和版本，保留详情中已加载的其他字段。
      task = external ? saved : { ...task, assignee: saved.assignee, modified: saved.modified }
      if (external) sources.updated(task, itemProject.id)
      todosDirty = true
      renderTask()
      byId('item-metadata').querySelector('.assignee-toggle').dataset.focusNext = ''
      announce('负责人已更新。')
    })],
    ['创建人', task.creator],
    ['开发人员', details.developer],
    ['所属模块', details.module],
    [itemKind === 'story' ? '父需求' : '关联需求', relatedStory],
    ['迭代 ID', details.iterationId],
    ['进度', details.progress == null ? null : `${details.progress}%`],
    ['预计开始', details.begin],
    ['预计结束', details.due],
    ['完成时间', details.completed],
    ['创建时间', details.created],
    ['最近更新', task.modified],
    ['预估工时', details.effort],
    ['完成工时', details.completedEffort],
    ['剩余工时', details.remainingEffort]
  ]
  byId('item-metadata').replaceChildren(
    ...properties
      .filter(([, value]) => value != null && value !== '')
      .map(([label, value]) => {
        const group = node('div')
        const valueNode = node('dd')
        valueNode.append(value instanceof HTMLElement ? value : String(value))
        group.append(node('dt', label), valueNode)
        return group
      })
  )
  const labels = byId('item-labels')
  labels.hidden = !task.labels?.length
  labels.replaceChildren(
    node('span', '标签', 'muted'),
    ...(task.labels ?? []).map((label) => node('span', label, 'pill'))
  )
  byId('status-form').hidden = true
}

/** 评论不参与创建。晚到的评论不能覆盖下一张工单或刚发布后的刷新结果。 */
async function loadComments(reset) {
  const revision = ++commentRevision
  const page = reset ? 1 : commentPage + 1
  const result = await tapd('comments', { ...ref(), page }).catch(error => {
    if (revision === commentRevision) throw error
  })
  if (revision !== commentRevision) return
  const comments = result.items.map(({ author, created, body }) => {
    const article = node('article', '', 'comment stack compact')
    const content = node('div', '', 'detail-content')
    content.append(richText(body, task.url, ref(), '暂无评论内容。'))
    article.append(node('small', `${author} · ${created}`), content)
    return article
  })
  if (reset) {
    byId('comments').replaceChildren(...comments)
    if (!comments.length) {
      byId('comments').append(node('p', '暂无评论', 'muted'))
    }
  } else {
    byId('comments').append(...comments)
  }
  // 评论和附件并发读取，后到的一方补全关联。
  syncAttachments()
  commentPage = page
  byId('more-comments').hidden = !result.hasMore
}

/** 加载详情并同步该工单的关联状态，避免在跨项目切换时沿用旧链接。 */
async function openDetail(id, context = { project, kind, source: 'list' }, stillCurrent = () => true) {
  const payload = { projectId: context.project.id, id }
  const board = context.kind === 'board'
  // Jira 和 GitHub 各自使用独立接口，不能借工单编号触发 TAPD 的读写请求。
  const external = externalKind(context.kind)
  const loaded = external ? await tapd('source-item', { ...payload, provider: context.kind })
    : board ? await tapd('todo-board-item', payload)
      : await tapd('item', { ...payload, kind: context.kind })
  // 聚焦触发的请求不锁面板。返回时用户可能已切换工作区、打开其他工单或开始编辑。
  if (!stillCurrent()) return false
  if (!loaded || loaded.id !== id) {
    announce('工单不存在或已被移动。', 'error')
    return
  }
  // 关闭上一张工单的播放器，再显示新工单。附件独立加载，不占用工作区操作。
  resetMedia()
  detailContext = context
  task = loaded
  renderTask()
  byId('comment-form').reset()
  byId('comments').replaceChildren()
  byId('linked-workspaces').replaceChildren()
  byId('more-comments').hidden = true
  byId('comments-section').hidden = board || external
  byId('edit').hidden = board || external
  byId('load-status').hidden = board || (external && !task.canEdit)
  byId('detail-back').textContent = context.source === 'todos' ? '← 我的待办' : '← 工单列表'
  byId('detail-back').hidden = workspaceOnly
  if (context.source === 'todos') todoView.pause()
  // 关联还未加载时禁止新建，避免复用上一张工单的操作标识。
  byId('start').textContent = '开始'
  byId('start').disabled = true
  previousAttempt = null
  view('detail')
  if (!context.workspaceId) byId('detail-back').dataset.focusNext = ''
  // 切换到看板也要取消旧评论响应。普通工单的评论单独加载，不让慢请求挡住确认表单。
  commentRevision++
  if (!board && !external) {
    void loadAttachments(ref())
    byId('comments').replaceChildren(node('p', '正在加载评论…', 'muted'))
    void loadComments(true).catch(() => {
      if (detailContext === context) byId('comments').replaceChildren(node('p', '无法加载评论，可返回列表后重试。', 'muted'))
    })
  }
  await loadWorkspaces()
  return true
}

/** 保护正在填写的内容。待办筛选与项目选择仍由各自的列表保存。 */
function editingTicket() {
  return !byId('connection').hidden || !byId('editor').hidden || !byId('workspace').hidden ||
    (!byId('detail').hidden && Boolean(field(byId('comment-form'), 'body').value ||
      !byId('status-form').hidden || byId('item-metadata').querySelector('.assignee-picker:not([hidden])')))
}

/** 自动打开的详情失去关联后恢复原列表。手工浏览的工单和未提交的内容保持原样。 */
function leaveLinkedDetail() {
  if (byId('detail').hidden || !detailContext?.workspaceId || editingTicket()) return
  if (detailContext.source === 'todos' && todosDirty) {
    // 修改负责人后，原工单可能已移出待办，需要刷新归属。
    showTodos()
    return
  }
  view(detailContext.source, detailContext.scrollTop)
  if (detailContext.source === 'todos') todoView.resume()
}

/** 仅跟随最新一次工作区选择。异步查询期间允许继续浏览，只有页面未改变时才自动打开。 */
async function followWorkspace() {
  const revision = ++ticketRevision
  const workspaceId = focusedId
  ticketButton.hidden = true
  // 用户主动选择其他任务源后，TAPD 工作区聚焦通知不能再抢走当前页面。
  if (sources.current() !== 'tapd' || !readyAccount || readyAccount !== account) return
  await whenIdle()
  if (revision !== ticketRevision) return
  const page = pageRevision
  const canNavigate = () => revision === ticketRevision && page === pageRevision &&
    !byId('panel').inert && !editingTicket()
  try {
    const linked = workspaceId && await request('workspace-ticket', { workspaceId })
    if (revision !== ticketRevision) return
    const target = linked && linked.kind !== 'custom' && projects.find(candidate => candidate.id === linked.projectId)
    if (!target) {
      if (canNavigate()) leaveLinkedDetail()
      return
    }
    // 显式入口在返回列表或有草稿时仍可用。不会修改上次选中的项目，也不会创建工作区。
    ticketButton.textContent = `当前工作区 · ${kinds[linked.kind]} #${linked.id}`
    ticketButton.title = `查看 ${target.name} 的关联工单`
    ticketButton.hidden = false
    if (!canNavigate()) return
    const inDetail = !byId('detail').hidden
    if (inDetail && pendingKey(ref()) === pendingKey(linked)) {
      detailContext.workspaceId = workspaceId
      return
    }
    const source = inDetail ? detailContext.source : byId('todos').hidden ? 'list' : 'todos'
    const scrollTop = inDetail ? detailContext.scrollTop : window.scrollY
    const opened = await openDetail(linked.id, {
      project: target, kind: linked.kind, source, scrollTop, workspaceId
    }, canNavigate)
    if (!opened && canNavigate()) leaveLinkedDetail()
  } catch {
    if (!canNavigate()) return
    leaveLinkedDetail()
    announce('无法加载当前工作区的关联工单，请重试。', 'error')
    ticketButton.textContent = '重新查看当前工作区工单'
    ticketButton.title = ''
    ticketButton.hidden = false
  }
}

/** 切换工作区立即撤下旧任务，等已提交的操作结束后再加载下一张，防止旧结果落到新工单上。 */
async function showCurrentTicket() {
  const serial = ++ticketRevision
  const workspaceId = focusedId
  const current = () => serial === ticketRevision && workspaceId === focusedId
  const panel = byId('panel')
  const message = byId('workspace-message')
  panel.hidden = true
  resetMedia()
  await whenIdle()
  if (!current()) return
  // 草稿只留在内存，按账号与任务隔离。离开接受人、状态等选择器不会自动提交。
  if (task && detailContext) {
    const key = pendingKey(ref())
    const comment = field(byId('comment-form'), 'body').value
    const edit = byId('editor').hidden ? null : Object.fromEntries(new FormData(byId('edit-form')))
    if (comment || edit) drafts.set(key, { comment, edit })
    else drafts.delete(key)
  }
  commentRevision++
  detailContext = null
  task = null
  byId('comment-form').reset()
  byId('status-form').hidden = true
  byId('comments').replaceChildren()
  panel.hidden = false
  panel.setAttribute('aria-busy', 'false')
  announce('')
  view('workspace-empty')
  message.textContent = workspaceId ? '正在查找关联任务…' : '请先选择一个工作区。'
  if (!workspaceId) return
  try {
    // 先查唯一关联，无关联时不请求项目、待办或任何其他工单列表。
    const linked = await request('workspace-ticket', { workspaceId })
    if (!current()) return
    if (!linked) {
      message.textContent = '当前工作区没有关联的任务。'
      return
    }
    // 本机任务无需登录，侧栏仅显示当前关联的那一条，不渲染远端编辑或评论控件。
    if (linked.kind === 'custom') {
      const data = await request('custom-tasks', { action: 'list' })
      if (!current()) return
      if (!data.ok) throw new Error()
      const row = data.rows.find(item => item.id === linked.id)
      if (!row) { message.textContent = '关联的自定义任务已删除。'; return }
      message.replaceChildren(node('small', '自定义任务 · ' + row.status + ' · ' + row.priority),
        node('strong', row.title), node('span', row.description || '暂无描述。', 'text-block'),
        ...row.attachments.map(item => node('span', (item.kind === 'file' ? '文件 · ' : '文件夹 · ') + item.name)))
      return
    }
    const external = externalKind(linked.kind)
    let target
    if (external) {
      target = await tapd('source-config', { provider: linked.kind, projectId: linked.projectId })
    } else {
      const connection = await request('connection')
      if (!current()) return
      account = connection.account
      if (!account) throw new Error(errors.credentials)
      target = (await tapd('projects')).find(item => item.id === linked.projectId)
    }
    if (!current()) return
    if (target?.id !== linked.projectId) throw new Error(errors['source-stale'])
    const opened = await openDetail(linked.id, {
      project: target, kind: linked.kind, source: 'workspace-empty', workspaceId
    }, current)
    if (!current()) return
    if (!opened) {
      message.textContent = '未找到关联任务，请检查来源。'
      return
    }
    const draft = drafts.get(pendingKey(ref()))
    if (draft?.comment) field(byId('comment-form'), 'body').value = draft.comment
    if (draft?.edit) announce('已保留本次会话的编辑草稿，点击「编辑」继续。')
  } catch (error) {
    if (current()) message.textContent = Object.values(errors).includes(error?.message)
      ? error.message : '无法读取关联任务，请刷新重试。'
  }
}

// 终端变动也会发布同一上下文，不能因此把正在浏览的列表重新切回详情。
orca.on?.('workspace.changed', ({ context }) => {
  const id = context?.workspaceId ?? null
  if (focusedId === id) return
  focusedId = id
  if (initialized) void (workspaceOnly ? showCurrentTicket() : followWorkspace())
})
// 从 task board 回到项目列表时同步其他窗口改过的项目，不打断详情、草稿和配置表单。
document.addEventListener('visibilitychange', async () => {
  if (!initialized || workspaceOnly || document.hidden || byId('panel').inert) return
  sources.orderTabs(Boolean(account))
  if (!byId('source-list').hidden) return sources.restore()
  if (!account || byId('list').hidden) return
  const current = account
  const saved = await orca.storage.get(selectionKey()).catch(() => null)
  if (account === current && !byId('list').hidden && saved && project?.id !== saved) void run(loadProjects)
})
on('reload-ticket', () => void showCurrentTicket())
on('open-center', async () => {
  const result = await request('center-open').catch(() => ({ message: '请从左下角状态栏打开 task board。' }))
  announce(result.message)
})
on('workspace-ticket', () => {
  if (editingTicket()) {
    announce('请先完成或取消当前操作，再查看关联工单。')
    return
  }
  announce('')
  void followWorkspace()
})

async function openEditor(editing) {
  const form = byId('edit-form')
  form.reset()
  initialFields = editing
    ? {
        title: task.title,
        description: plainText(task.description),
        assignee: task.assignee,
        priority: task.priority ?? '',
        labels: (task.labels ?? []).join('|')
      }
    : null
  for (const [name, value] of Object.entries(initialFields ?? {})) {
    // 只恢复当前工单上次未保存的内容，原始值仍用于比较实际改动。
    field(form, name).value = workspaceOnly && editing ? drafts.get(pendingKey(ref()))?.edit?.[name] ?? value : value
  }
  const scope = editing ? detailContext : { project, kind }
  byId('editor-title').textContent = `${editing ? '编辑' : '新建'}${kinds[scope.kind]}`
  byId('members').replaceChildren()
  view('editor')
  try {
    const members = await tapd('members', { projectId: scope.project.id })
    byId('members').replaceChildren(
      ...members.map(({ nick, name }) => new Option(name || nick, nick))
    )
  } catch {
    announce('无法加载成员，可填写 TAPD 账号名。', 'error')
  }
}

/** 普通工单和跨项目待办都以详情页为准，避免错用列表当前项目。 */
function taskPrompt() {
  return makePrompt({ ...task, kind: detailContext.kind }, taskDescription())
}

/** 外部接口已提供纯文本，不能再按 HTML 解析，避免丢失泛型、比较符号等代码。 */
function taskDescription() {
  return externalKind(detailContext.kind) ? task.description ?? '' : plainText(task.description)
}

/** 刷新本机聊天预览和发送限制。切换到远程项目时保留未提交的输入，但交给后台的消息不含参考。 */
function updatePrompt() {
  const form = byId('start-form')
  const target = destinations[field(form, 'destination').value]
  const local = target?.hostId === 'local'
  const reference = field(form, 'reference')
  const notes = local ? reference.value : ''
  const result = promptPreview({ ...task, kind: detailContext.kind }, workspaceDescription, notes)
  field(form, 'prompt').value = result.prompt
  byId('confirm-start').disabled = !target || result.overflow
  reference.setAttribute('aria-invalid', String(result.overflow))
  const hint = byId('reference-hint')
  hint.className = result.overflow ? 'warning' : 'muted'
  hint.textContent = result.overflow
    ? `参考超出 ${notes.trimEnd().length - result.limit} 个字符，请精简后再创建。`
    : `仅发送给 Codex，不写入 TAPD。${notes.trimEnd().length}/${result.limit}` +
      (result.shortened ? ' · 工单描述已截短，请查看预览。' : '') +
      (externalKind(detailContext.kind) ? '' : ' · 包含 TAPD 附件和正文媒体') + ' · 新建后尝试转为进行中'
  byId('prompt-preview').hidden = !local || result.overflow
}

/** 离开表单后立即清空两处文本，输出已由本次请求单独持有。 */
function clearPrompt() {
  const form = byId('start-form')
  field(form, 'reference').value = ''
  field(form, 'prompt').value = ''
  workspaceDescription = ''
}

/** 切换项目时重新应用该项目的初始化策略，并明确告知是否会发送工单。 */
function updateDestination() {
  const form = byId('start-form')
  const target = destinations[field(form, 'destination').value]
  const local = target?.hostId === 'local'
  field(form, 'skipSetup').checked = skipSetup(target)
  byId('auto-merge-field').hidden = !canMergeRepair(target, detailContext.kind, task.isBug)
  byId('reference-field').hidden = !local
  updatePrompt()
  byId('launch-hint').textContent = !target
    ? '无法确定目标，请选择对应的 Orca Git 项目。'
    : local
      ? `确认后将返回列表，在后台创建工作区并向 Codex Chat 发送标题、链接和描述，立即开始${detailContext.kind === 'bug' || task.isBug ? '修复 Bug' : '处理工单'}。`
      : '远程项目只在后台创建工作区，不会发送工单。'
}

/** 默认分支留空，由 Orca 根据目标项目设置解析，用户仍可覆盖。 */
async function openStart() {
  const { project: itemProject, kind: itemKind } = detailContext
  const form = byId('start-form')
  form.reset()
  const [catalog, mergeSaved, saved] = await Promise.all([
    request('orca-projects'), orca.storage.get(repairPreference).catch(() => false), orca.storage.get(`destination:${workspaceOwner(itemKind)}:${itemProject.id}`)
  ])
  // 项目与待办和 task board 共享选择，不在切换目标时重置用户刚刚修改的选项。
  field(form, 'autoMerge').checked = mergeSaved !== false
  field(form, 'autoMerge').onchange = event => {
    void orca.storage.set(repairPreference, event.target.checked).catch(() => announce('无法保存自动合并偏好。', 'error'))
  }
  destinations = catalog.destinations
  const repoName = itemKind === 'github' ? itemProject.name.split('/').at(-1) : itemProject.name
  // 外部来源不可借用 TAPD 特定的项目别名，避免把陌生同名仓库默认路由到特定项目。
  const preferred = chooseProject(destinations, repoName, saved, catalog.truncated, !externalKind(itemKind))
  // 重名项目需要标明项目标识，先统计名称避免对大型项目列表反复扫描。
  const counts = new Map()
  for (const row of destinations) counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
  const select = field(form, 'destination')
  select.replaceChildren(new Option('请选择 Git 项目', ''), ...destinations.map(
    ({ name, hostId, id }, index) => {
      const label = hostId === 'local' ? name : `${name} · ${hostId}`
      const duplicate = counts.get(name) > 1
      return new Option(duplicate ? `${label} · ${id}` : label, String(index))
    }
  ))
  select.value = preferred ? String(destinations.indexOf(preferred)) : ''
  // Git 使用稳定标识。显示名和提示词各自取原题，超长提示词的截断不影响显示名。
  const name = externalKind(itemKind) ? `${itemKind}-${itemProject.id}-${task.id}`
    : `tapd-${itemProject.id}-${itemKind}-${task.id}`
  byId('workspace-title').textContent = task.title?.trim() ? task.title : name
  byId('workspace-branch').textContent = `分支和目录标识 · ${name}`
  workspaceDescription = taskDescription()
  byId('reference-label').textContent = itemKind === 'bug' || task.isBug ? '修复参考（选填）' : '处理参考（选填）'
  byId('prompt-preview').open = false
  updateDestination()
  delete byId('detail-back').dataset.focusNext
  select.dataset.focusNext = ''
  view('workspace')
  if (!destinations.length) announce('请先在 Orca 添加一个 Git 项目。', 'error')
}

on('settings-button', () => {
  announce('')
  todoView.pause()
  connectionView()
})
on('get-token', async (event) => {
  event.preventDefault()
  await openExternal(
    event.currentTarget.href,
    '无法打开 TAPD。请在浏览器进入「我的设置 → 个人访问令牌」。'
  )
})
on('connection-back', () => void run(loadProjects))
on(
  'disconnect',
  () =>
    void run(async () => {
      await request('disconnect')
      // 参考可能包含内部代码，断开或更换账号后不再保留原会话的重试消息。
      retryPrompts.clear()
      clearPrompt()
      resetMedia()
      todoView.reset()
      todosDirty = false
      account = null
      sources.orderTabs(false)
      readyAccount = null
      void followWorkspace()
      projects = []
      project = null
      task = null
      detailContext = null
      byId('settings-button').hidden = true
      connectionView()
      announce('已断开 TAPD 连接。')
    })
)
submit(
  'connect-form',
  async (form) => {
    const token = field(form, 'token').value
    field(form, 'token').value = ''
    account = await tapd('connect', { token })
    sources.orderTabs(true)
    retryPrompts.clear()
    clearPrompt()
    resetMedia()
    // 换账号立即撤下旧入口，项目读取失败时也不允许沿用上个账号的关联。
    readyAccount = null
    void followWorkspace()
    todoView.reset()
    todosDirty = false
    byId('settings-button').hidden = false
    try {
      await loadProjects()
    } catch {
      connectionView()
      announce('令牌已保存，目前无法获取项目。', 'error')
    }
  },
  '正在验证 TAPD 连接…'
)
on('show-project-items', () => {
  if (byId('list').hidden) {
    announce('')
    todoView.pause()
    view('list')
    // 在待办中创建后切回原列表，也要更新同一工单的工作区状态。
    if (project) renderItems()
  }
})
on('show-todos', () => {
  if (byId('todos').hidden) {
    announce('')
    showTodos()
  }
})
on('refresh-todos', () => void run(async () => {
  projects = await tapd('projects')
  if (!byId('project-picker').hidden) renderProjects()
  todoView.refresh(projects, project?.id)
  todosDirty = false
}))
on('choose-project', () => showProjectPicker(byId('project-picker').hidden))
on('project-search', renderProjects, 'input')
on('refresh', () => void run(() => (project ? loadItems(true) : loadProjects())))
on('kinds', (event) => {
  const next = event.target.closest('button[data-kind]')?.dataset.kind
  if (!next || next === kind) {
    return
  }
  void run(async () => {
    const previous = kind
    kind = next
    const previousStatuses = [...statusChoices.selected]
    statusChoices.reset()
    try {
      await loadItems(true)
    } catch (error) {
      kind = previous
      statusChoices.reset(previousStatuses)
      throw error
    }
    for (const control of byId('kinds').querySelectorAll('button[data-kind]')) {
      control.setAttribute('aria-pressed', String(control.dataset.kind === kind))
    }
  })
})
submit('filters', () => loadItems(true))
on('more-items', () => void run(() => loadItems(false)))
on(
  'detail-back',
  () =>
    void run(async () => {
      // 外部任务列表已经保留分页和本地搜索，返回时无需重读项目。
      if (detailContext.source === 'source-list') {
        view('source-list', detailContext.scrollTop)
        return
      }
      if (detailContext.source === 'todos') {
        showTodos()
        return
      }
      view('list')
      await loadItems(true)
    })
)
on('external', () => void openExternal(task.url, '无法打开工单链接。'))
on(
  'load-status',
  () =>
    void run(async () => {
      statusMenu = await statusMenuFor(ref(), task)
      if (!statusMenu.options.length) {
        announce('当前工单没有可用的状态流转。')
        return
      }
      const select = byId('status-options')
      select.replaceChildren(new Option('选择目标状态', ''))
      for (const { id, label, requiresFields } of statusMenu.options) {
        const option = new Option(requiresFields ? `${label}（需要额外字段）` : label, id)
        option.disabled = requiresFields
        select.append(option)
      }
      byId('status-hint').hidden = !statusMenu.options.some(({ requiresFields }) => requiresFields)
      byId('status-form').hidden = false
    })
)
on('status-cancel', () => {
  byId('status-form').hidden = true
})
submit('status-form', async () => {
  const status = byId('status-options').value
  try {
    task = await changeStatus(ref(), statusMenu.current, status)
  } catch (error) {
    if ([errors['source-unconfirmed'], errors['status-unconfirmed']].includes(error.message)) {
      byId('load-status').hidden = byId('status-form').hidden = true
    }
    throw error
  }
  if (externalKind(detailContext.kind)) sources.updated(task, detailContext.project.id)
  todosDirty = true
  renderTask()
  announce('状态已更新。')
})
on('more-comments', () => void run(() => loadComments(false)))
submit(
  'comment-form',
  async (form) => {
    await tapd('comment', { ...ref(), body: field(form, 'body').value })
    form.reset()
    announce('评论已发布。')
    await loadComments(true).catch(() => announce('评论已发布，列表暂时无法刷新。', 'error'))
  },
  '正在发布评论…'
)
on('new-item', () => void run(() => openEditor(false)))
on('edit', () => void run(() => openEditor(true)))
on('edit-cancel', () => {
  if (workspaceOnly) drafts.delete(pendingKey(ref()))
  announce('')
  view(initialFields ? 'detail' : 'list')
})
submit(
  'edit-form',
  async (form) => {
    const changed = Object.fromEntries(
      ['title', 'description', 'assignee', 'priority', 'labels'].flatMap((name) => {
        const value = field(form, name).value.trim()
        if (initialFields?.[name] === value || (!initialFields && !value)) {
          return []
        }
        return [
          [
            name,
            name === 'labels'
              ? value
                  .split('|')
                  .map((label) => label.trim())
                  .filter(Boolean)
              : value
          ]
        ]
      })
    )
    if (initialFields && !Object.keys(changed).length) {
      view('detail')
      return
    }
    const saved = initialFields
      ? await tapd('edit', { ...ref(), expectedModified: task.modified, fields: changed })
      : await tapd('create', { projectId: project.id, kind, fields: changed })
    todosDirty = true
    if (initialFields) {
      if (workspaceOnly) drafts.delete(pendingKey(ref()))
      task = saved
      renderTask()
      view('detail')
    } else {
      try {
        await openDetail(saved.id)
      } catch {
        view('list')
        announce('工单已创建，详情暂时无法加载。', 'error')
        return
      }
    }
    announce('工单已保存。')
  },
  '正在保存工单…'
)
on('start', () => void run(openStart))
on('start-cancel', () => {
  clearPrompt()
  announce('')
  view('detail')
})
// 输入只更新文本和校验状态，不重置用户自行调整的初始化选择。
on('repair-reference', updatePrompt, 'input')
on('start-form', event => {
  if (event.target.name === 'destination') updateDestination()
}, 'change')

/**
 * 提交时固定账号和工单，不让创建、重命名或 Chat 回执占用全局交互锁。
 * 返回原列表后只更新对应卡片。用户主动进入同一工单时才同步详情。
 */
function submitWorkspace(action, input) {
  const key = pendingKey(input)
  if (pendingWorkspaces.has(key)) return
  pendingWorkspaces.add(key)
  const owner = account
  const mapping = `destination:${workspaceOwner(input.kind)}:${input.projectId}`
  const creating = action === 'start-workspace'
  const hasReference = creating && input.hostId === 'local' && !!byId('repair-reference').value.trim()
  if (creating) {
    // 同项目两个任务可能逆序完成，晚到的旧回执不能覆盖最近确认的目标。
    latestDestination.set(mapping, key)
    clearPrompt()
    byId('confirm-start').disabled = true
  }
  const request = tapd(action, input)
  updateWorkspaceCards(input, { pending: true })
  announce('')
  if (creating) {
    view(detailContext.source, detailContext.scrollTop)
    if (detailContext.source === 'todos') todoView.resume()
  } else {
    // 重试留在当前详情，不切换 Orca 工作区。
    void loadWorkspaces()
  }

  // 创建失败或超时后只给出核实入口。任务回调绝不调用 view、滚动或覆盖其他页面的通知。
  void request.then(({ attempt, saved, linkSaved }) => {
    // 仅在确定未启动且可以显式重试时保留参考。成功、未知或跨账号回执不能产生新的重试入口。
    if (account === owner && attempt.id) {
      if (hasReference && attempt.stage === 'retry') retryPrompts.set(attempt.id, input.prompt)
      if (attempt.stage !== 'retry') retryPrompts.delete(attempt.id)
    }
    if (creating && latestDestination.get(mapping) === key) {
      void orca.storage.set(mapping, { id: input.destination, hostId: input.hostId }).catch(() => {})
    }
    return {
      workspaceId: attempt.workspace.id,
      attention: !saved || !linkSaved || attempt.nameWarning || !['sent', 'unsupported'].includes(attempt.stage)
    }
  }).catch(error => ({
    message: Object.values(errors).includes(error?.message) ? error.message : errors['workspace-unknown']
  })).then(state => {
    pendingWorkspaces.delete(key)
    if (creating && latestDestination.get(mapping) === key) latestDestination.delete(mapping)
    if (account !== owner) return
    updateWorkspaceCards(input, state)
    if (!byId('detail').hidden && pendingKey(ref()) === key) void loadWorkspaces()
  })
}

// 表单只负责校验和交接。后台请求由工单锁保护，不能通过 run 锁住整个面板。
on('start-form', event => {
  event.preventDefault()
  const form = event.currentTarget
  const destination = destinations[field(form, 'destination').value]
  if (!destination || byId('workspace').hidden || byId('confirm-start').disabled) return
  // 从实际表单值重新组装，防止输入法最后一次变更尚未触发预览，或把远程目标的隐藏输入送出。
  updatePrompt()
  if (byId('confirm-start').disabled) return
  const baseBranch = field(form, 'baseBranch').value.trim()
  submitWorkspace('start-workspace', {
    ...ref(), previousAttempt, includeTapdFiles: !externalKind(ref().kind), sourceStatus: task.status, ...(task.editVersion ? { sourceVersion: task.editVersion } : {}),
    destination: destination.id,
    hostId: destination.hostId,
    title: task.title,
    recreate,
    ...(baseBranch ? { baseBranch } : {}),
    prompt: field(form, 'prompt').value,
    autoMerge: !byId('auto-merge-field').hidden && field(form, 'autoMerge').checked,
    skipSetup: field(form, 'skipSetup').checked
  })
}, 'submit')

/** 编辑器只读取文档完成握手，不使用文件内容；普通侧栏不启动列表和来源配置表单。 */
async function initialize() {
  if (await request('task-board-catalog')) {
    await orca.document.get()
    workspaceOnly = false
  }
  initialized = true
  if (workspaceOnly) {
    byId('panel').setAttribute('aria-labelledby', 'panel-title')
    byId('reload-ticket').hidden = false
    await showCurrentTicket()
    return
  }
  byId('panel-title').textContent = '项目与待办'
  byId('source-tabs').hidden = false
  connectionView()
  await run(async () => {
    account = (await request('connection')).account
    sources.orderTabs(Boolean(account))
    byId('settings-button').hidden = !account
    if (account) {
      connectionView()
      await loadProjects()
    }
  })
}
void initialize().catch(() => announce('无法初始化任务面板。', 'error'))
