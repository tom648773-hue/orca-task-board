import { externalRef } from './task-edits.mjs'
import { searchMembers } from './member-search.mjs'
import { button, errors, node, run, tapd } from './view.mjs'

/**
 * 负责人入口只绑定当前详情的项目、工单和版本。看板卡片没有编辑接口，沿用只读显示。
 * 成员名称用于搜索，保存时只提交来源认可的账号标识。
 */
export function assigneeField(ref, task, onSaved, execute = run) {
  const target = externalRef(ref)
  const current = task.assignee || '未分配'
  if (ref.kind === 'board' || (target && !task.canEdit)) return current
  const field = node('div', '', 'assignee')
  const toggle = button(current, () => picker.hidden ? open() : close(), 'assignee-toggle')
  toggle.title = '更换负责人'
  toggle.setAttribute('aria-label', `更换负责人，当前为${current}`)
  toggle.setAttribute('aria-expanded', 'false')
  const picker = node('div', '', 'assignee-picker stack compact')
  picker.hidden = true
  const search = node('input')
  search.type = 'search'
  search.placeholder = '姓名、账号、拼音或首字母'
  search.setAttribute('aria-label', '搜索项目成员')
  const choices = node('select')
  choices.size = 5
  choices.setAttribute('aria-label', '选择新负责人')
  const hint = node('p', '', 'muted')
  hint.setAttribute('role', 'status')
  const actions = node('div', '', 'bar')
  const confirm = button('确认更换', save, 'primary')
  const cancel = button('取消', close, 'quiet')
  actions.append(confirm, cancel)
  const replace = node('select')
  replace.setAttribute('aria-label', '选择要转交的原负责人')
  replace.hidden = ref.kind !== 'github' || task.assigneeIds?.length <= 1
  if (!replace.hidden) {
    replace.append(new Option('选择要转交的原负责人', ''))
    for (const id of task.assigneeIds) replace.append(new Option(id, id))
  }
  let page = 1
  const more = button('更多成员', () => void load(page + 1, revision))
  more.hidden = true
  if (!replace.hidden) picker.append(replace)
  picker.append(search, choices, more, hint, actions)
  field.append(toggle, picker)
  let members = []
  let revision = 0

  /** 过滤只更新当前列表。查询词改变时撤销选择，避免误提交已隐藏的成员。 */
  function filter() {
    const hits = searchMembers(members, search.value)
    choices.replaceChildren(...hits.map(({ name, nick }) => {
      const option = new Option(name && name !== nick ? `${name} · ${nick}` : nick, nick)
      option.disabled = target ? task.assigneeIds.includes(nick) : nick === task.assignee
      return option
    }))
    choices.selectedIndex = -1
    choices.hidden = !hits.length
    confirm.disabled = true
    hint.textContent = !members.length ? '项目暂无可选成员。' : hits.length ? '' : '未找到匹配的成员。'
  }

  /** 点击后才加载成员，不阻塞详情浏览。取消、重开或切换工单后忽略迟到的响应。 */
  async function open() {
    const loading = ++revision
    picker.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    // 转交结果未确认时，保留核实说明直到用户重新打开工单。
    if (choices.disabled) {
      cancel.focus()
      return
    }
    search.value = ''
    search.disabled = false
    choices.hidden = true
    confirm.disabled = true
    hint.textContent = '正在加载项目成员…'
    search.focus()
    more.hidden = true
    replace.value = ''
    await load(1, loading)
  }

  /** 翻页只追加当前工单的可分配成员，搜索仍在本地进行。 */
  async function load(next, loading) {
    more.disabled = true
    try {
      const result = target ? await tapd('source-members', { ...target, page: next })
        : { items: await tapd('members', { projectId: ref.projectId, ...(ref.expectedOwner ? { expectedOwner: ref.expectedOwner } : {}) }) }
      if (!field.isConnected || loading !== revision) return
      page = next
      more.disabled = false
      more.hidden = !result.more
      members = [...new Map([...(next > 1 ? members : []), ...result.items].map(row => [row.nick, row])).values()]
      filter()
    } catch {
      if (!field.isConnected || loading !== revision) return
      search.disabled = true
      hint.replaceChildren('无法加载项目成员。', button('重试', open, 'quiet'))
    }
  }

  /** 收起时释放成员列表，下次重新获取，避免长期使用过期的成员信息。 */
  function close() {
    revision++
    members = []
    choices.replaceChildren()
    picker.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    toggle.focus({ preventScroll: true })
  }

  /** 选中后仍需明确确认。版本冲突或权限不足时保留原值，不在本地预先改名。 */
  function save() {
    const assignee = choices.value
    if (choices.disabled || confirm.disabled || picker.hidden || !field.isConnected || assignee === task.assignee ||
        !members.some(member => member.nick === assignee)) return
    if (!replace.hidden && !replace.value) return
    void execute(async () => {
      picker.inert = toggle.disabled = true
      try {
        const saved = target ? await tapd('source-update', { ...target, field: 'assignee', value: assignee,
          expected: task.editVersion, ...(replace.hidden ? {} : { replace: replace.value }) }) : await tapd('edit', { ...ref, expectedModified: task.modified, fields: { assignee } })
        if (field.isConnected || target || ref.expectedOwner) onSaved(saved)
      } catch (error) {
        // 结果不确定时须重新打开详情核对，避免重复发出通知。
        if (![errors.conflict, errors.permission, errors.credentials, errors['rate-limit']].includes(error?.message)) {
          search.disabled = true
          choices.disabled = true
          confirm.disabled = true
        }
        hint.textContent = Object.values(errors).includes(error?.message)
          ? error.message : '保存结果待确认，请重新打开工单核实。'
      } finally {
        picker.inert = toggle.disabled = false
      }
    }, '正在更换负责人…')
  }

  // 成员尚未返回时保留加载提示，返回后按已经输入的关键词过滤。
  search.addEventListener('input', () => {
    if (members.length) filter()
  })
  choices.onchange = replace.onchange = () => {
    confirm.disabled = choices.disabled || !choices.value || (!replace.hidden && !replace.value) ||
      (target ? task.assigneeIds.includes(choices.value) : choices.value === task.assignee)
  }
  picker.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  })
  return field
}
