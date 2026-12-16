import { searchMembers } from './member-search.mjs'
import { button, node } from './view.mjs'

/** 保持展开以便连续勾选。可选项按来源标识去重，空集合表示不限状态。 */
export function statusFilter(root, change, { label = '全部状态', load, exclusive, custom = false } = {}) {
  const menu = node('details', '', 'status-filter')
  const title = node('summary')
  const popup = node('div', '', 'status-popup')
  const list = node('div')
  const hint = node('small')
  const selected = new Set()
  const labels = new Map()
  let generation = 0
  let ready = false

  /** 刷新标题和选中项，不重建刚被点击的控件，保留键盘焦点。 */
  function update() {
    title.textContent = !selected.size ? label : selected.size === 1 ? labels.get([...selected][0]) || [...selected][0]
      : label.replace('全部', '') + ' · ' + selected.size
    menu.dataset.filtered = String(Boolean(selected.size))
    title.title = [...selected].map(id => labels.get(id) || id).join('、') || label
    for (const input of list.querySelectorAll('input')) input.checked = selected.has(input.value)
  }
  function toggle(id) {
    if (selected.has(id)) selected.delete(id)
    else {
      if (exclusive === id) selected.clear()
      else selected.delete(exclusive)
      selected.add(id)
    }
    update()
    change()
  }
  /** 服务端状态表可能延迟返回，保留用户已选的状态和当前页中出现的自定义状态。 */
  function options(rows, replace = false) {
    if (replace) labels.clear()
    for (const { id, label } of rows) if (id) labels.set(id, label || id)
    for (const id of selected) if (!labels.has(id)) labels.set(id, id)
    list.replaceChildren()
    for (const [id, name] of labels) {
      const item = node('label')
      const input = node('input')
      input.type = 'checkbox'
      input.value = id
      input.onchange = () => toggle(id)
      item.append(input, node('span', name))
      list.append(item)
    }
    update()
  }
  function reset(values = []) {
    generation++
    ready = false
    selected.clear()
    for (const id of values) selected.add(id)
    menu.open = false
    hint.textContent = ''
    options([], true)
  }
  const clear = button(label, () => { selected.clear(); update(); change() }, 'quiet')
  popup.append(clear, list, hint)
  // 自定义工作流或缺少读取状态表权限时，仍可按原有状态名称查询。
  if (custom) {
    const text = node('input')
    text.placeholder = '添加状态名称或标识'
    text.maxLength = 200
    const add = () => {
      const id = text.value.trim()
      if (!id) return
      text.value = ''
      if (!selected.has(id)) { options([{ id, label: id }]); toggle(id) }
    }
    text.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); add() } }
    popup.append(text, button('添加', add))
  }
  menu.addEventListener('toggle', async () => {
    if (!menu.open || !load || ready) return
    const version = ++generation
    hint.textContent = '正在读取状态…'
    try {
      const rows = await load()
      if (version !== generation) return
      ready = true
      options(rows)
      hint.textContent = ''
    } catch {
      if (version === generation) hint.textContent = '未能获取完整状态，请重新展开重试。'
    }
  })
  document.addEventListener('pointerdown', event => { if (!menu.contains(event.target)) menu.open = false })
  menu.onkeydown = event => { if (event.key === 'Escape') { menu.open = false; title.focus() } }
  menu.append(title, popup)
  root.replaceChildren(menu)
  update()
  return { selected, options, toggle, reset, matches: id => !selected.size || selected.has(id), menu, popup, list }
}

/** TAPD 和 GitHub 的多人展示值以逗号分隔，Jira 单个成员的姓名可能自带逗号。 */
function taskOwners(row) {
  const source = row.source ?? row.kind
  const multiple = source === 'github' || source === 'tapd'
  const ids = row.assigneeIds?.length ? row.assigneeIds : multiple
    ? (row.assignee || '').split(',').map(value => value.trim()).filter(Boolean)
    : row.assignee ? [row.assignee] : []
  return ids.map((nick, index) => ({ id: 'member:' + (row.assigneeKeys?.[index] || nick),
    name: multiple ? nick : row.assignee || nick, nick }))
}

/**
 * 在当前项目已加载的成员中搜索并取并集。搜索只缩小候选范围，不改变勾选，
 * 切换项目时由调用方恢复选择，task board 只保留成员摘要。
 */
export function assigneeFilter(root, change) {
  const filter = statusFilter(root, change, { label: '全部负责人' })
  const search = node('input')
  search.type = 'search'
  search.placeholder = '姓名、账号或拼音'
  search.setAttribute('aria-label', '搜索负责人')
  const empty = node('small', '没有匹配的负责人')
  empty.hidden = true
  filter.popup.prepend(search)
  filter.popup.append(empty)
  let members = new Map()
  let previous

  /** 复用转交负责人的拼音匹配逻辑，同名成员仍按来源账号分别勾选。 */
  function narrow() {
    const hits = new Set(searchMembers([...members.values()], search.value).map(row => row.id))
    for (const item of filter.list.children) item.hidden = !hits.has(item.firstElementChild.value)
    empty.hidden = hits.size !== 0
  }
  search.oninput = narrow
  filter.menu.addEventListener('toggle', () => {
    if (!filter.menu.open) { search.value = ''; narrow() }
  })

  /** 从未按负责人过滤的任务集合提取候选，避免选中一人后其他选项消失。 */
  function options(rows) {
    const next = new Map([['unassigned', { id: 'unassigned', name: '未分配', nick: '' }]])
    for (const row of rows) for (const member of taskOwners(row)) next.set(member.id, member)
    // 刷新或翻页后若已选成员暂时没有任务，保留原名供用户取消。
    for (const id of filter.selected) {
      if (!next.has(id)) next.set(id, members.get(id) || { id, name: '近期无任务的成员', nick: '' })
    }
    const signature = JSON.stringify([...next])
    if (signature === previous) return
    previous = signature
    members = next
    const counts = new Map()
    for (const { name } of next.values()) counts.set(name, (counts.get(name) || 0) + 1)
    filter.options([...next.values()].map(({ id, name, nick }) => ({
      id, label: counts.get(name) > 1 && nick ? name + ' · ' + nick : name
    })), true)
    narrow()
  }

  /** 无选择时显示所有任务；多人任务命中任意一位即可，空集合只匹配未分配。 */
  function matches(row) {
    if (!filter.selected.size) return true
    const owners = taskOwners(row)
    return owners.length ? owners.some(member => filter.selected.has(member.id)) : filter.selected.has('unassigned')
  }
  return { selected: filter.selected, matches, options, reset(values = []) {
    previous = undefined
    search.value = ''
    members.clear()
    filter.reset(values)
  } }
}
