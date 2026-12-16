/* global orca */
import { button, byId, node, plainText, request } from './view.mjs'
import { attachmentNames } from './media.mjs'
import { canMergeRepair, repairPreference, chooseProject, promptPreview, skipSetup } from './workspaces.mjs'

const preference = 'task-board:codex'
const efforts = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大', ultra: '极高', persistent: '持续' }
let writes = Promise.resolve()

/** 统一使用有标签的原生选择器，键盘和读屏用户都能区分项目、工作区与模型。 */
function field(title, control) {
  const label = node('label', title)
  label.append(control)
  return label
}

/** 弹窗只在主动点击时读取目录。关闭或切走后，旧请求和原生选择器均不能覆盖后打开的任务。 */
export async function openLaunch({ row, task, retry, draft, submit }) {
  const dialog = byId('launch-dialog')
  if (dialog.open) return
  const panel = byId('dispatch')
  const loading = node('small', '正在读取本机项目与 Codex 模型…')
  panel.replaceChildren(loading)
  byId('launch-heading').textContent = retry ? '在原工作区重试' : '创建或关联工作区'
  dialog.showModal()
  const mapping = 'destination:' + row.owner + ':' + row.project.id
  const [catalog, saved, workspaces, models, last, mergeSaved] = await Promise.all([
    request('orca-projects').catch(() => null), orca.storage.get(mapping).catch(() => null),
    request('local-workspaces').catch(() => null), request('codex-models').catch(() => []),
    writes.then(() => orca.storage.get(preference)).catch(() => null),
    writes.then(() => orca.storage.get(repairPreference)).catch(() => false)
  ])
  if (!dialog.open || panel.firstChild !== loading) return
  const projects = catalog?.destinations.filter(item => item.hostId === 'local') ?? []
  if (!projects.length) {
    loading.textContent = catalog ? '请先在 Orca 添加本地 Git 项目。' : '无法读取项目，请关闭后重新打开。'
    return
  }
  // 自定义任务没有来源项目。仅使用上次明确选择的项目，绝不猜测当前聚焦项目。
  const name = row.source === 'custom' ? '' : row.source === 'github' ? row.project.name.split('/').at(-1) : row.project.name
  const preferred = chooseProject(projects, name, saved, catalog.truncated || row.project.complete === false, row.source === 'tapd')
  const target = node('select')
  target.id = 'launch-project'
  target.append(new Option('请选择 Git 项目', ''))
  for (const project of projects) {
    const duplicate = projects.some(other => other !== project && other.name === project.name)
    target.append(new Option(duplicate ? project.name + ' · ' + project.id : project.name, project.id))
  }
  target.value = retry?.destination ?? draft.project ?? preferred?.id ?? ''
  target.disabled = !!retry
  const workspace = node('select')
  workspace.id = 'launch-workspace'
  workspace.disabled = !!retry

  /** 项目切换后清除旧关联；同项目内只允许精确选择，出现重名时提供分支信息。 */
  function destinations() {
    workspace.replaceChildren(new Option('新建工作区 · 默认分支', ''))
    if (retry) {
      workspace.replaceChildren(new Option(retry.workspace.name, retry.workspace.id))
      workspace.value = retry.workspace.id
      return
    }
    const options = node('optgroup')
    options.label = '关联已有工作区'
    for (const item of workspaces ?? []) {
      if (item.projectId !== target.value) continue
      options.append(new Option([item.name, item.branch].filter(Boolean).join(' · '), item.id))
    }
    if (options.childElementCount) workspace.append(options)
    workspace.disabled = !target.value
    workspace.value = draft.existing ?? ''
  }
  destinations()

  const model = node('select')
  model.id = 'launch-model'
  model.append(new Option('跟随 Orca 默认设置', ''))
  for (const item of models) model.append(new Option(item.label, item.id))
  const previous = retry?.model ? retry : last
  model.value = previous?.model ?? models.find(item => item.isDefault)?.id ?? ''
  const effort = node('select')
  effort.id = 'launch-effort'
  const warning = node('small', '', 'launch-warning')
  warning.setAttribute('role', 'status')
  // 目录变化后不能静默替换已选模型或强度。保留禁用的旧选项，要求用户重新确认。
  function unavailable(control, value) {
    const option = new Option(value + '（不可用）', value)
    option.disabled = true
    control.append(option)
    control.value = value
  }
  if (previous?.model && !models.some(item => item.id === previous.model)) unavailable(model, previous.model)
  /** 强度列表随模型变化，切换模型时选用该模型的默认值，不沿用另一个模型独有的选项。 */
  function strengths(value) {
    const selected = models.find(item => item.id === model.value)
    effort.replaceChildren(new Option('按模型默认', ''))
    for (const item of selected?.efforts ?? []) effort.append(new Option(efforts[item.value] || item.label, item.value))
    effort.disabled = !selected?.efforts.length
    if (selected && value && !selected.efforts.some(item => item.value === value)) unavailable(effort, value)
    else effort.value = value ?? selected?.defaultEffort ?? ''
  }
  strengths(previous?.effort)
  /** 顺序保存选择，快速切换或直接关闭弹窗也能在下次使用最后一次偏好。 */
  function remember() {
    const choice = { model: model.value, effort: effort.value }
    writes = writes.then(() => orca.storage.set(preference, choice))
      .catch(() => { warning.textContent = '无法保存模型偏好，本次选择仍有效。' })
    update()
  }
  const pair = node('div', '', 'custom-fields')
  pair.append(field('Codex 模型', model), field('推理强度', effort))
  const location = node('div', '', 'custom-fields')
  location.append(field('关联项目', target), field('工作区', workspace))
  // 合并默认开启。读取偏好失败时保守关闭，防止覆盖已经关闭的选择。
  const merge = node('input')
  merge.id = 'launch-auto-merge'
  merge.type = 'checkbox'
  merge.checked = mergeSaved !== false
  const option = node('label', '', 'repair-option')
  option.append(merge, node('span', '修复并验证通过后自动提交并合并到本地基线，保留工作区，不推送'))
  merge.onchange = () => {
    const checked = merge.checked
    writes = writes.then(() => orca.storage.set(repairPreference, checked))
      .catch(() => { warning.textContent = '无法保存自动合并偏好，本次选择仍有效。' })
    update()
  }
  const notes = node('textarea')
  notes.rows = 3
  notes.placeholder = 'Figma 链接、iOS 代码或处理思路'
  notes.value = draft.notes ?? ''
  const label = field((row.kind === 'bug' || task.isBug ? '修复参考' : '处理参考') + '（选填）', notes)
  const files = node('div', '', 'launch-files')
  const controls = node('div', '', 'bar')
  const folder = button('添加文件夹', () => void pick('folder'))
  const file = button('添加文件', () => void pick('file'))
  controls.append(file, folder)
  const hint = node('small')
  const preview = node('details')
  const content = node('pre')
  preview.append(node('summary', '预览首条消息'), content)
  const text = row.source === 'tapd' ? plainText(task.description) : task.description ?? ''
  const start = button('', confirmLaunch, 'primary')
  const footer = node('div', '', 'bar')
  footer.append(button('取消', () => dialog.close()), start)
  let picking = false

  /** 参考列表仅改变本次派发，不影响自定义任务原来保存的附件。 */
  function renderFiles() {
    files.replaceChildren(...[...draft.items.values()].map(item => {
      const line = node('div', '', 'custom-attachment')
      const name = node('span', item.name)
      name.title = item.name
      const remove = button('移除', () => {
        draft.items.delete(item.id)
        renderFiles()
      }, 'quiet')
      remove.setAttribute('aria-label', '本次不发送 ' + item.name)
      line.append(node('small', item.kind === 'folder' ? '文件夹' : '文件'), name, remove)
      return line
    }))
    update()
  }

  /** 原生窗口只接收引用范围和类型，取消时保留原列表，不能以手输路径绕过选择。 */
  async function pick(kind) {
    if (picking) return
    picking = file.disabled = folder.disabled = true
    warning.textContent = '请在系统窗口中选择…'
    update()
    try {
      const result = await request('custom-attachments', { action: 'pick', kind, taskId: row.source === 'custom' ? row.id : row.key })
      if (!dialog.open || !panel.contains(files)) return
      if (!result.ok) throw new Error()
      for (const item of result.items) draft.items.set(item.id, item)
      warning.textContent = ''
      renderFiles()
    } catch {
      warning.textContent = '无法添加，请检查本机选择窗口或重新选择。'
    } finally {
      picking = file.disabled = folder.disabled = false
      update()
    }
  }

  /** 预览只显示文件名，路径由 worker 在发送前检查并补入。选项失效时禁止悄悄改成新建。 */
  function update() {
    const project = projects.find(item => item.id === target.value)
    option.hidden = !!retry || !!workspace.value || !canMergeRepair(project, row.kind, task.isBug)
    const prompt = promptPreview({ ...task, kind: row.kind }, text, notes.value)
    const selected = models.find(item => item.id === model.value)
    const invalidModel = (model.value && !selected) || (effort.value && !selected?.efforts.some(item => item.value === effort.value))
    const missing = draft.existing && workspace.value !== draft.existing
    const reason = !project ? '请选择本地 Git 项目。' : invalidModel ? '请重新选择可用的模型和强度。'
      : missing ? '原工作区已不可用，请重新选择。' : draft.items.size > 512 ? '最多可添加 512 项参考。'
        : prompt.overflow ? '请将参考缩短至 ' + prompt.limit + ' 个字符以内。' : ''
    start.disabled = !!reason || picking || !dialog.open || !panel.contains(start)
    start.textContent = retry ? '重试发送' : workspace.value ? '确认关联并发送' : '确认创建并发送'
    const names = [...draft.items.values()].map(item => item.name)
    content.textContent = prompt.prompt + (names.length ? '\n\n本机参考（发送时附完整路径）\n' + names.join('\n') : '')
    hint.textContent = reason || [
      workspace.value ? '沿用现有分支' : skipSetup(project) ? '跳过初始化' : '默认分支',
      '后台发送给 Codex', !workspace.value && (row.source === 'github' ? '仅本机标记进行中' : '新建后尝试转为进行中'), prompt.shortened && '描述已截短',
      !models.length && '无法读取模型列表', !workspaces && '无法读取已有工作区'
    ].filter(Boolean).join(' · ')
    return { project, prompt }
  }

  /** 在按钮事件内同步锁定并关闭设置窗。只提交引用编号，不在面板保存首条消息。 */
  function confirmLaunch() {
    const { project, prompt } = update()
    if (start.disabled) return
    start.disabled = true
    dialog.close()
    const options = {
      ...(model.value ? { model: model.value } : {}), ...(effort.value ? { effort: effort.value } : {}),
      ...(row.source === 'custom' ? { customVersion: row.version } : {}),
      ...(row.source === 'tapd' ? { includeTapdFiles: true } : {}),
      referenceIds: [...draft.items.keys()], prompt: prompt.prompt
    }
    void submit(retry ? 'retry-chat' : 'start-workspace', retry ? { ...options, attemptId: retry.id } : {
      ...options, ...(!option.hidden ? { autoMerge: merge.checked } : {}), sourceStatus: task.status, ...(task.editVersion ? { sourceVersion: task.editVersion } : {}),
      destination: project.id, hostId: project.hostId, title: task.title,
      ...(workspace.value ? { existingWorkspaceId: workspace.value } : { skipSetup: skipSetup(project) })
    })
    void orca.storage.set(mapping, { id: project.id, hostId: project.hostId }).catch(() => {})
  }
  // 不跨项目或跨任务记忆已有工作区，防止把下一张任务自动发送到同一个工作区。
  target.onchange = () => { draft.project = target.value; delete draft.existing; destinations(); update() }
  workspace.onchange = () => { draft.existing = workspace.value; update() }
  model.onchange = () => { strengths(); remember() }
  effort.onchange = remember
  notes.oninput = () => { draft.notes = notes.value; update() }
  panel.replaceChildren(node('strong', task.title), location, pair, option, label, controls, files,
    node('small', '所选文件和文件夹的本机路径将随任务发给 Codex，供其在现有权限内只读参考。'),
    warning, preview, hint, footer)
  // 历史下载地址不进入面板，文件名按纯文本展示，正文媒体由派发时重新核实的描述补充。
  if (row.source === 'tapd') {
    const names = attachmentNames(row.project.id, row.id)
    if (names.length) {
      const files = node('details')
      files.append(node('summary', 'TAPD 附件 · ' + names.length), node('pre', names.join('\n')))
      preview.before(files)
    }
    preview.before(node('small', '自动附上本工单的 TAPD 附件和正文媒体，未下载的项目会在清单中标明。'))
  }
  renderFiles()
}
