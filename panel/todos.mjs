/* global orca */

import { byId, on, tapd, view } from './view.mjs'
import { statusFilter } from './status-filter.mjs'
import { renderCards } from './cards.mjs'

const typeNames = new Map([
  ['STORY', '需求'],
  ['BUG', '缺陷'],
  ['TASK', '任务'],
  ['ITEM', '看板卡片']
])

/** 待办保留独立的项目和类型，卡片动作始终使用工单自身的上下文。 */
export function createTodoView(actions) {
  const projectFilter = byId('todo-project')
  const statuses = statusFilter(byId('todo-status'), remember)
  const typeFilter = byId('todo-type')
  const sort = byId('todo-sort')
  const summary = byId('todo-summary')
  const results = byId('todo-results')
  const more = byId('more-todos')
  const refreshButton = byId('refresh-todos')
  let snapshot = null
  let items = []
  let page = 1
  let filterKey
  let writes = Promise.resolve()
  let preferredProjectId
  let revision = 0
  let poll

  /** 每次登录只恢复一次。首批请求前补齐自定义类型，避免空下拉框吞掉上次选择。 */
  async function restore(accountId, projects) {
    const key = `todo-filters:${accountId}`
    if (key === filterKey) return
    filterKey = key
    const stored = await orca.storage.get(key).catch(() => null)
    if (filterKey !== key) return
    setProjects(projects)
    statuses.reset(Array.isArray(stored?.statuses) ? stored.statuses.filter(value => typeof value === 'string' && value.length <= 200) : [])
    const type = typeof stored?.type === 'string' ? stored.type.trim() : ''
    if (type && type.length <= 200) {
      typeFilter.add(new Option(typeNames.get(type) ?? type, type))
      typeFilter.value = type
    }
    // 失效的项目不应让待办列表看似为空。排序值也只接受现有选项。
    projectFilter.value = projects.some(row => row.id === stored?.projectId) ? stored.projectId : ''
    sort.value = stored?.order === 'updated' ? 'updated' : 'due'
  }

  /** 筛选立即生效。独立串行写入防止连续切换后旧值覆盖新值，也避免写到下一个账号。 */
  function remember() {
    const key = filterKey
    const filters = { projectId: projectFilter.value, type: typeFilter.value, order: sort.value }
    if (statuses.selected.size) filters.statuses = [...statuses.selected]
    if (key) writes = writes.then(() => orca.storage.set(key, filters)).catch(() => {})
    void load()
  }

  /** 同步筛选选项与轮询进度；工作区状态在卡片层按当前页批量核实。 */
  function render() {
    const { types, progress, count, failures, hasMore } = snapshot
    statuses.options((snapshot.statuses ?? []).map(id => ({ id, label: id })), true)
    const selected = typeFilter.value
    const categories = new Set(['', ...typeNames.keys(), ...types, selected])
    if (categories.size !== typeFilter.options.length ||
        [...typeFilter.options].some((option) => !categories.has(option.value))) {
      typeFilter.replaceChildren(new Option('全部类型', ''), ...[...categories]
        .filter(Boolean)
        .map((type) => new Option(typeNames.get(type) ?? type, type)))
      typeFilter.value = selected
    }
    let message = `共 ${count} 条待办`
    if (progress.loading) {
      message = progress.total == null ? '正在获取项目…'
        : `已找到 ${count} 条 · 已检查 ${progress.finished} / ${progress.total} 个项目`
    } else if (failures) {
      message = `已加载 ${count} 条待办`
    }
    summary.textContent = failures
      ? `${message} · ${failures} 个项目有待办未能加载，可刷新重试`
      : message
    byId('todo-empty').hidden = progress.loading || failures > 0 || count !== 0
    more.hidden = progress.loading || !hasMore
    more.disabled = false
    refreshButton.disabled = progress.loading
    renderCards(results, items, actions, true)
  }

  function pause() {
    clearTimeout(poll)
    revision++
  }

  async function load({ refresh = false, append = false } = {}) {
    pause()
    const requestRevision = revision
    const next = append ? page + 1 : 1
    refreshButton.disabled = true
    more.disabled = true
    if (refresh || !snapshot) summary.textContent = '正在加载待办…'
    try {
      const response = await tapd('todo-list', {
        ...(preferredProjectId ? { preferredProjectId } : {}),
        ...(projectFilter.value ? { projectId: projectFilter.value } : {}),
        ...(typeFilter.value ? { type: typeFilter.value } : {}),
        ...(statuses.selected.size ? { statuses: [...statuses.selected] } : {}),
        order: sort.value, page: next, refresh
      })
      if (requestRevision !== revision) return
      snapshot = response
      page = next
      items = append ? [...items, ...response.items] : response.items
      render()
      if (response.progress.loading && !byId('todos').hidden) {
        poll = setTimeout(() => void load(), 800)
      }
    } catch (error) {
      if (requestRevision !== revision) return
      summary.textContent = `无法加载待办。 ${error.message}`
      byId('todo-empty').hidden = true
      refreshButton.disabled = false
      more.disabled = false
    }
  }

  function setProjects(projects, preferredId) {
    preferredProjectId = preferredId
    const selected = projectFilter.value
    const sorted = [...projects].sort((a, b) => a.name.localeCompare(b.name))
    projectFilter.replaceChildren(new Option('全部项目', ''), ...sorted.map(({ id, name }) => new Option(name, id)))
    projectFilter.value = projects.some(({ id }) => id === selected) ? selected : ''
  }

  for (const control of [projectFilter, typeFilter, sort]) {
    control.addEventListener('change', () => {
      if (control !== sort) statuses.reset()
      remember()
    })
  }
  on('more-todos', () => void load({ append: true }))

  return {
    pause,
    restore,
    // 提交后保留列表 DOM 和滚动位置，仅恢复之前未完成的待办扫描。
    resume() {
      // 聚焦事件也可能在首批或筛选请求完成前暂停列表，此时还没有可继续轮询的新快照。
      if (!snapshot || refreshButton.disabled || snapshot.progress.loading) void load()
    },
    /** 切换账号时清掉上个账号的自定义类型，已保存的偏好留待下次登录恢复。 */
    reset() {
      filterKey = undefined
      statuses.reset()
      pause()
      snapshot = null
      items = []
      page = 1
      projectFilter.value = ''
      typeFilter.replaceChildren(new Option('全部类型', ''))
      sort.value = 'due'
      summary.textContent = ''
      results.replaceChildren()
      more.hidden = true
      byId('todo-empty').hidden = true
    },
    refresh(projects, preferredId) {
      setProjects(projects, preferredId)
      void load({ refresh: true })
    },
    // 返回列表时复用待办数据，重新获取工作区关联，避免显示创建前的入口。
    show(projects, preferredId, refresh = false) {
      view('todos')
      setProjects(projects, preferredId)
      if (refresh || !snapshot || snapshot.progress.loading) void load({ refresh })
      else render()
    }
  }
}
