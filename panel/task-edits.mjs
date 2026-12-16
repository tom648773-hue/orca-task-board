import { button, errors, node, tapd } from './view.mjs'

/** 外部来源使用 worker 校验过的项目与工单号，TAPD 继续使用原有账号校验。 */
export function externalRef(ref) {
  return ['github', 'jira'].includes(ref.kind) ? { provider: ref.kind, projectId: ref.projectId, id: ref.id } : null
}

/** 加载当前可选操作，排除不能改变状态的流转。 */
export async function statusMenuFor(ref, task) {
  const target = externalRef(ref)
  if (!target) return tapd('status-options', ref)
  const options = await tapd('source-status-options', target)
  return { current: task.editVersion, options: options.filter(option => option.target !== task.statusId) }
}

/** 表单只传操作编号，提交前由 worker 再次读取工单和当前权限。 */
export function changeStatus(ref, current, status) {
  const target = externalRef(ref)
  return target ? tapd('source-update', { ...target, expected: current, field: 'status', value: status })
    : tapd('status-change', { ...ref, expectedStatus: current, status })
}

/** task board 不占用侧栏的全局操作锁。只有明确确认后才修改平台状态。 */
export function statusField(ref, task, onSaved) {
  const box = node('div', '', 'bar')
  const hint = node('small')
  const select = node('select')
  select.setAttribute('aria-label', '选择目标状态')
  let menu
  const open = button('改状态', async () => {
    open.disabled = true
    hint.textContent = '正在读取可用状态…'
    try {
      menu = await statusMenuFor(ref, task)
      select.replaceChildren(new Option('选择目标状态', ''))
      for (const { id, label, requiresFields } of menu.options) {
        const option = new Option(label + (requiresFields ? '（需补填）' : ''), id)
        option.disabled = requiresFields
        select.append(option)
      }
      hint.textContent = !menu.options.length ? '当前没有可用的状态流转。'
        : menu.options.some(row => row.requiresFields) ? '需要补填字段的流转请在原工单完成。' : ''
      if (menu.options.length) box.replaceChildren(select, save, cancel, hint)
    } catch (error) {
      hint.textContent = Object.values(errors).includes(error.message) ? error.message : '未能读取可用状态。'
    } finally { open.disabled = false }
  })
  const cancel = button('取消', () => { hint.textContent = ''; box.replaceChildren(open, hint) })
  const save = button('确认修改', async () => {
    if (!select.value || save.disabled) return
    save.disabled = cancel.disabled = select.disabled = true
    hint.textContent = '正在更新…'
    try {
      const saved = await changeStatus(ref, menu.current, select.value)
      onSaved(saved)
    } catch (error) {
      hint.textContent = Object.values(errors).includes(error.message) ? error.message : errors['source-unconfirmed']
      cancel.disabled = false
      open.disabled = [errors['source-unconfirmed'], errors['status-unconfirmed']].includes(error.message)
    }
  }, 'primary')
  save.disabled = true
  select.onchange = () => { save.disabled = !select.value }
  box.append(open, hint)
  return box
}
