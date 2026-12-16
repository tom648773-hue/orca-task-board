/* global orca */
import { announce, button, byId, node, request } from './view.mjs'

/** 创建草稿时分配固定编号，重复点击或回执丢失也不能生成第二条任务。 */
function draftId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, '0')).join('')
}

/** 本机任务单独读写，保存不会自动派发。 */
export function customTasks(changed) {
  const dialog = byId('custom-dialog')
  const form = byId('custom-form')
  const title = byId('custom-title')
  const description = byId('custom-description')
  const status = byId('custom-status')
  const priority = byId('custom-priority')
  const message = byId('custom-message')
  const remove = byId('delete-custom')
  const save = byId('save-custom')
  const attachments = byId('custom-attachments')
  const hint = byId('attachment-hint')
  const defaultHint = hint.textContent
  const selected = new Map()
  let picking = false
  let generation = 0
  let draft
  let saving = false
  let confirming = false

  /** 固定本机项目作用域供工作区查询使用，描述只以纯文本显示。 */
  function update(rows, target) {
    changed(rows.map(row => ({
      ...row, source: 'custom', key: 'custom:' + row.id, number: 'L-' + row.id.slice(0, 6).toUpperCase(),
      typeLabel: '本机任务', assignee: '', kind: 'custom', owner: 'custom', project: { id: '1', name: '本机' }
    })), target)
  }

  /** 其他窗口也可能新增或修改任务，旧读取不能覆盖新保存结果。 */
  async function load() {
    const version = ++generation
    try {
      const result = await request('custom-tasks', { action: 'list' })
      if (version !== generation) return
      if (!result.ok) throw new Error()
      update(result.rows)
    } catch {
      if (version === generation) announce('无法读取自定义任务，请刷新重试。', 'error')
    }
  }

  /** 新建只需标题，编辑沿用打开时的版本，后台同步不会覆盖正在输入的内容。 */
  function open(row) {
    if (dialog.open || saving) return
    draft = row ? { id: row.id, version: row.version } : { id: draftId(), version: 0 }
    title.value = row?.title ?? ''
    description.value = row?.description ?? ''
    priority.value = row?.priority ?? '普通'
    status.value = row?.status ?? '待处理'
    byId('custom-heading').textContent = row ? '编辑自定义任务' : '添加自定义任务'
    save.textContent = row ? '保存修改' : '添加任务'
    remove.hidden = !row
    // 编辑时复制引用到本次草稿，取消或关闭不改变原任务。
    selected.clear()
    for (const item of row?.attachments ?? []) selected.set(item.id, item)
    renderAttachments()
    resetConfirmation()
    dialog.showModal()
    title.focus()
  }

  /** 名称一律按纯文本展示。移除只修改草稿，原始文件不受影响。 */
  function renderAttachments() {
    hint.textContent = defaultHint
    hint.dataset.error = 'false'
    attachments.replaceChildren(...[...selected.values()].map(item => {
      const row = node('div', '', 'custom-attachment')
      const name = node('span', item.name)
      name.title = item.name
      const locate = button('定位', () => void attachmentAction({ action: 'reveal', attachmentId: item.id }), 'quiet locate')
      locate.title = '在 Finder 中显示'
      locate.setAttribute('aria-label', '在 Finder 中显示 ' + item.name)
      const unlink = button('移除', () => {
        selected.delete(item.id)
        resetConfirmation()
        renderAttachments()
      }, 'quiet')
      unlink.setAttribute('aria-label', '移除关联 ' + item.name)
      row.append(node('small', item.kind === 'folder' ? '文件夹' : '文件'), name, locate, unlink)
      return row
    }))
  }

  /** 原生选择可能长时间等待。等待期间锁住当前表单，避免半份附件列表被提前保存。 */
  async function attachmentAction(input) {
    if (picking || saving || !dialog.open) return
    resetConfirmation()
    picking = form.inert = byId('close-custom').disabled = true
    hint.dataset.error = 'false'
    hint.textContent = input.action === 'pick' ? '请在系统窗口中选择…' : '正在定位…'
    try {
      const result = await request('custom-attachments', { taskId: draft.id, ...input })
      if (!result.ok) {
        const reasons = {
          missing: '未能定位原件，请检查是否已移动或删除。',
          platform: '本机附件选择目前支持 macOS。',
          busy: '请先完成已打开的选择窗口。',
          limit: '一次最多选择 512 项。'
        }
        hint.dataset.error = 'true'
        hint.textContent = reasons[result.code] || '无法完成选择，请重试。'
        return
      }
      // 同一路径返回相同标识，取消时不改变已选内容。
      for (const item of result.items ?? []) selected.set(item.id, item)
      renderAttachments()
    } catch {
      hint.dataset.error = 'true'
      hint.textContent = '操作未完成，原有附件已保留。'
    } finally {
      picking = form.inert = byId('close-custom').disabled = false
    }
  }

  /** 编辑内容后撤回删除确认，避免误删刚刚改过的草稿。 */
  function resetConfirmation() {
    confirming = false
    remove.textContent = '删除任务'
    message.textContent = ''
  }

  /** 持久化成功才关闭弹窗；冲突或超时保留草稿，不自动覆盖其他窗口的更改。 */
  async function submit(action) {
    if (saving || picking || !dialog.open) return
    if (action === 'save' && !title.value.trim()) {
      message.textContent = '请填写任务标题。'
      title.focus()
      return
    }
    saving = true
    form.inert = byId('close-custom').disabled = true
    const payload = action === 'delete' ? { action, ...draft } : { action, ...draft, title: title.value,
      description: description.value, priority: priority.value, status: status.value, attachmentIds: [...selected.keys()] }
    try {
      const result = await request('custom-tasks', payload)
      if (!result.ok) {
        message.textContent = result.code === 'conflict' ? '任务已被修改或删除，请先保留草稿并重新打开核对。'
          : result.code === 'attachment' ? '附件引用已过期，请重新选择附件再保存。'
          : '未能保存，请检查输入和插件存储。'
        return
      }
      generation++
      dialog.close()
      update(result.rows, action === 'save' ? 'custom:' + draft.id : undefined)
    } catch {
      message.textContent = '未能确认保存结果，请先刷新核对。'
    } finally {
      saving = false
      form.inert = byId('close-custom').disabled = false
    }
  }

  byId('attach-file').onclick = () => void attachmentAction({ action: 'pick', kind: 'file' })
  byId('attach-folder').onclick = () => void attachmentAction({ action: 'pick', kind: 'folder' })
  byId('add-task').onclick = () => open()
  byId('cancel-custom').onclick = byId('close-custom').onclick = () => { if (!saving && !picking) dialog.close() }
  dialog.oncancel = event => { if (saving || picking) event.preventDefault() }
  form.oninput = resetConfirmation
  form.onsubmit = event => { event.preventDefault(); void submit('save') }
  remove.onclick = () => {
    if (confirming) return void submit('delete')
    confirming = true
    remove.textContent = '确认删除'
    message.textContent = '删除后无法恢复，请再次点击确认删除。'
  }
  orca.storage.onDidChange?.(({ key }) => {
    if (key === 'task-board:custom' && !saving) void load()
  })
  return { open, load }
}
