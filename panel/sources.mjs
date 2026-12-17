import { announce, byId, errors, kinds, on, sourceOrder, tapd, view } from './view.mjs'
import { projectPicker } from './project-picker.mjs'
import { assigneeFilter, statusFilter } from './status-filter.mjs'
import { renderCards } from './cards.mjs'

import { cancelJira, mountSourceForm, configureSource, sourceInput } from './source-form.mjs'

/** 一个来源一次只展示一个项目。切换时丢弃凭据输入和上一页的卡片，迟到的回执不能覆盖新来源。 */
export function createSources(actions, switchSource) {
  const tabBar = byId('source-tabs')
  const tabs = [...tabBar.querySelectorAll('button')]
  const disconnected = new Set()
  const checks = new Map()

  /** 移动原标签，保留选中的来源和键盘焦点。晚到的连接检查不能覆盖已保存的结果。 */
  function connected(source, ok) {
    checks.delete(source)
    if (ok) disconnected.delete(source)
    else disconnected.add(source)
    const order = sourceOrder(disconnected)
    if (order.every((id, index) => tabs[index].dataset.source === id)) return
    const focus = document.activeElement
    tabs.sort((a, b) => order.indexOf(a.dataset.source) - order.indexOf(b.dataset.source))
    tabBar.replaceChildren(...tabs)
    if (tabs.includes(focus)) focus.focus({ preventScroll: true })
  }

  /** 仅项目编辑器查询各来源的配置摘要，无需请求工单或等待远程接口。 */
  function orderTabs(hasTapd) {
    connected('tapd', hasTapd)
    for (const source of ['github', 'jira']) {
      const check = tapd('source-config', { provider: source })
      checks.set(source, check)
      void check.then(saved => {
        if (checks.get(source) === check) connected(source, Boolean(saved))
      }).catch(() => {})
    }
  }
  const form = mountSourceForm(result => {
    if (active !== 'jira') return
    revision++
    connected('jira', true)
    project = result.project
    items = []
    resetFilters()
    settings(false)
    accept(result)
    announce('')
  })
  const owners = assigneeFilter(byId('source-assignee'), render)
  const filter = statusFilter(byId('source-filter'), () => void refresh(), {
    exclusive: 'unfinished',
    load: () => tapd('source-statuses', { provider: active, projectId: project.id })
  })
  const picker = projectPicker(byId('source-projects'), result => {
    revision++
    project = result.project
    items = []
    resetFilters()
    settings(false)
    accept(result)
  })
  on('source-switch', () => void picker.open('jira', project))
  /** 保留原来的未完成首屏，清空选择后才查看全部状态。 */
  function resetFilters() {
    owners.reset()
    filter.reset([active === 'github' ? 'open' : 'unfinished'])
    filter.options(active === 'github' ? [{ id: 'open', label: '开放' }, { id: 'closed', label: '已关闭' }]
      : [{ id: 'unfinished', label: '未完成（所有非完成状态）' }])
    search.value = ''
  }
  const search = byId('source-search')
  const results = byId('source-results')
  const more = byId('source-more')
  const summary = byId('source-summary')
  const writes = new Map()
  let active = 'tapd'
  let revision = 0
  let project = null
  let items = []
  let cursor = null

  /** 配置失败时原连接仍有效。输入框只回填项目定位信息，不复用令牌或邮箱。 */
  function settings(open) {
    picker.close()
    byId('source-switch').hidden = open || active !== 'jira'
    form.reset()
    form.inert = false
    form.hidden = !open
    byId('source-tasks').hidden = open
    byId('source-settings').hidden = open
    byId('source-cancel').hidden = !project
    byId('source-disconnect').hidden = !project
    byId('source-disconnect').textContent = '断开连接'
    byId('source-title').textContent = open ? '连接 ' + kinds[active] : project.name
    byId('source-title').title = project?.site ?? project?.name ?? ''
    configureSource(active, open ? project : null)
  }

  /** 在已加载的任务上筛选，分页后按编号去重，复用原列表的后台建区和打开入口。 */
  function render() {
    const query = search.value.trim().toLowerCase()
    // 仅筛选已加载的工单。继续加载后追加新候选人，并自动应用原有勾选。
    owners.options(items)
    const matches = items.filter(row => owners.matches(row) &&
      [row.key, row.title, row.assignee].join(' ').toLowerCase().includes(query))
    renderCards(results, matches, actions)
    summary.textContent = query || owners.selected.size ? '匹配 ' + matches.length + ' / ' + items.length + ' 条'
      : items.length ? '已加载 ' + items.length + ' 条任务' : cursor ? '本页没有任务，可继续加载。' : '暂无符合条件的任务。'
    more.hidden = !cursor
  }

  /** 列表请求不占用 TAPD 操作锁，用户可立即切换 Tab。不同查询的分页游标不能混用。 */
  async function refresh(append = false) {
    const version = ++revision
    announce('')
    if (!append) {
      items = []
      cursor = null
      results.replaceChildren()
      more.hidden = true
    }
    summary.textContent = '正在读取任务…'
    more.disabled = true
    try {
      const statuses = [...filter.selected].filter(id => id !== 'unfinished')
      const page = await tapd('source-items', {
        provider: active, projectId: project.id, all: !filter.selected.size, ...(statuses.length ? { statuses } : {}), ...(append ? { cursor } : {})
      })
      if (revision !== version) return
      accept(page)
    } catch (error) {
      if (revision !== version) return
      summary.textContent = '加载失败，请刷新或检查连接设置。'
      announce(errorsFor(error), 'error')
    } finally {
      if (revision === version) more.disabled = false
    }
  }

  /** 后端返回的任务只与这次连接绑定。首屏和后续页共享去重逻辑。 */
  function accept(page) {
    const combined = [...items, ...page.items.map(item => ({ ...item, project }))]
    items = [...new Map(combined.map(item => [item.id, item])).values()]
    cursor = page.cursor
    more.disabled = false
    render()
  }

  /** 面板桥异常不透传输入和原始错误。 */
  function errorsFor(error) {
    return Object.values(errors).includes(error?.message) ? error.message : errors['source-offline']
  }

  /** 保存期间切回同一来源时等待写入落定，避免读到刚被替换的旧连接。 */
  async function open() {
    const version = ++revision
    const source = active
    project = null
    items = []
    cursor = null
    picker.close()
    resetFilters()
    results.replaceChildren()
    form.hidden = byId('source-tasks').hidden = byId('source-settings').hidden = true
    byId('source-title').textContent = '正在读取连接…'
    view('source-list')
    try {
      if (writes.has(source)) await writes.get(source).catch(() => {})
      if (revision !== version) return
      const saved = await tapd('source-config', { provider: source })
      if (revision !== version) return
      connected(source, Boolean(saved))
      project = saved
      settings(!project)
      if (project) await refresh()
    } catch (error) {
      if (revision !== version) return
      settings(true)
      announce(errorsFor(error), 'error')
    }
  }

  /** 激活来源前让主面板保护编辑草稿和处理聚焦事件。TAPD 的列表与待办继续使用原页面。 */
  function select(source) {
    if (active === source || byId('panel').inert || !switchSource(source, active)) return
    revision++
    picker.close()
    cancelJira()
    active = source
    form.inert = false
    form.reset()
    results.replaceChildren()
    items = []
    announce('')
    for (const tab of tabs) {
      const selected = tab.dataset.source === active
      tab.tabIndex = selected ? 0 : -1
      tab.setAttribute('aria-selected', String(selected))
      if (selected) byId('panel').setAttribute('aria-labelledby', tab.id)
    }
    if (active !== 'tapd') void open()
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab.dataset.source))
    // 方向键在来源间循环，Tab 键直接前往当前内容。
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab)
      const next = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 }[event.key]
      if (next === undefined) return
      event.preventDefault()
      select(tabs[next].dataset.source)
      tabs.find(button => button.dataset.source === active).focus()
    })
  }

  /** 验证和删除都按来源串行。只在原页面应用回执，用户切走后不跳回、不复显凭据。 */
  async function change(name, data) {
    const source = active
    if (writes.has(source)) return
    const version = ++revision
    const action = tapd(name, { provider: source, ...data })
    writes.set(source, action)
    form.inert = true
    announce(name === 'source-connect' ? '正在验证项目读取权限…' : '正在断开连接…', 'loading')
    try {
      const result = await action
      connected(source, name !== 'source-disconnect')
      if (revision !== version) return
      if (name === 'source-disconnect') {
        await open()
      } else {
        project = result.project
        items = []
        resetFilters()
        settings(false)
        accept(result)
      }
      if (active === source) announce('')
    } catch (error) {
      if (revision === version) announce(errorsFor(error), 'error')
    } finally {
      writes.delete(source)
      if (active === source) form.inert = false
    }
  }

  on('source-form', event => {
    event.preventDefault()
    if (byId('source-save').hidden) return
    const data = sourceInput(active)
    void change('source-connect', data)
  }, 'submit')
  on('source-settings', () => { revision++; announce(''); settings(true) })
  on('source-cancel', () => { announce(''); settings(false); void refresh() })
  on('source-disconnect', () => {
    // 第一次点击不删除连接，用户可返回继续使用。
    const control = byId('source-disconnect')
    if (control.textContent === '断开连接') control.textContent = '确认断开 ' + kinds[active]
    else void change('source-disconnect', { projectId: project.id })
  })
  on('source-refresh', () => void refresh())
  on('source-more', () => void refresh(true))
  on('source-search', render, 'input')
  return { current: () => active, orderTabs, async restore() {
    if (active !== 'jira' || !project || !form.hidden || writes.has(active)) return
    const version = revision
    const saved = await tapd('source-config', { provider: active }).catch(() => undefined)
    if (version === revision && saved !== undefined && saved?.id !== project.id && !byId('source-list').hidden) void open()
  }, updated(task, id) {
    if (project?.id !== id || task.kind !== active) return
    items = items.map(row => row.id === task.id ? { ...task, project } : row)
    render()
    void refresh()
  } }
}
