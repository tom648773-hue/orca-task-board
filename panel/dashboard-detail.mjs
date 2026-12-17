import { announce, button, byId, errors, externalLink, node, request, tapd, statusText } from './view.mjs'
import { assigneeField } from './assignee.mjs'
import { statusField } from './task-edits.mjs'
import { loadAttachments, resetMedia } from './media.mjs'
import { richText } from './rich-text.mjs'
import { openLaunch } from './dashboard-launch.mjs'
import { repairLabels, chatNote } from './workspaces.mjs'

// TAPD 的历史关联以账号隔离。外部连接的项目标识已经包含账号信息，沿用侧栏的作用域。
export function reference(row) {
  return { projectId: row.project.id, id: row.id, kind: row.kind,
    ...(row.source === 'tapd' ? { expectedOwner: row.owner } : {}) }
}

/** 详情弹窗只保留本窗口内的草稿。并行派发按工单锁定，不阻挡继续浏览其他缺陷。 */
export function createDetail({ changed, describe, edited, editCustom }) {
  const summary = byId('summary')
  const description = byId('item-description')
  const actions = byId('task-actions')
  const pending = new Set()
  const drafts = new Map()
  const messages = new Map()
  let selected
  let generation = 0
  let loaded
  let queued
  let checking = false
  let revision = 0
  const dialog = byId('task-dialog')
  const pane = byId('detail')

  /** 退出详情弹窗时停止媒体播放，使旧详情、关联检查和异步结果不能抢回当前焦点。 */
  function clear() {
    generation++
    revision++
    checking = false
    loaded = queued = null
    selected = null
    if (byId('launch-dialog').open) byId('launch-dialog').close()
    byId('dispatch').replaceChildren()
    resetMedia()
    summary.replaceChildren()
    description.replaceChildren()
    actions.replaceChildren()
  }

  /** 只展示固定错误文案，派发没有回执时不提供直接重试。 */
  function failure(error) {
    return Object.values(errors).includes(error?.message) ? error.message : '读取失败，请刷新 task board。'
  }

  /** 详情只展示任务与操作入口。已有回执时优先显示关联，禁止直接重复发送。 */
  async function renderLaunch(row, task, version) {
    const ref = reference(row)
    const current = () => generation === version && dialog.open
    actions.replaceChildren(node('small', '正在检查工作区…'))
    if (pending.has(row.key)) {
      actions.replaceChildren(node('p', '正在后台派发给 Codex…'))
      return
    }
    // 关联查询失败也允许编辑本机任务，不将失败当成可新建的空记录。
    const snapshot = await request('workspaces', { ...ref, includeAttempt: true })
      .catch(() => ({ links: [], code: 'workspace-read' }))
    if (!current()) return
    const { links, attempt, code } = snapshot
    actions.replaceChildren()
    if (row.source === 'custom') actions.append(button('编辑任务', () => editCustom(selected), 'edit-custom'))
    // 合并状态独立于聊天送达提示，重新打开详情时读取后台队列的真实结果。
    if (repairLabels[snapshot.repairStatus]) actions.append(node('p', repairLabels[snapshot.repairStatus], 'feedback'))
    const message = messages.get(row.key)
    if (message) actions.append(node('p', message, 'feedback'))
    // 只有确认未启动的重试才可以沿用原区发送，删除后的重建也必须明确确认。
    if (code || links.length || attempt) {
      if (code) actions.append(node('p', errors[code] ?? errors['workspace-read']))
      if (attempt && !message) actions.append(node('p', chatNote(attempt), 'muted'))
      for (const link of links) {
        const open = button('打开工作区 · ' + link.name, async () => {
          open.disabled = true
          try { await tapd('open-workspace', { ...ref, workspaceId: link.id }) }
          catch (error) { if (current()) announce(failure(error), 'error') }
          finally { open.disabled = false }
        }, 'open-link')
        actions.append(open)
        // 只有已确认的合并才标注，查询失败不影响打开已有工作区。
        void request('workspace-merges', { links: [{ ...ref, workspaceId: link.id }] })
          .then(([merged]) => { if (current() && merged) open.append(' · 已合并') }).catch(() => {})
      }
      if (code && code !== 'workspace-missing') return
      if (!code && attempt?.stage !== 'retry') return
      if (attempt && ['creating', 'launching', 'unknown', 'chat', 'terminal'].includes(attempt.stage)) return
    }
    const retry = !code && attempt?.stage === 'retry' ? attempt : null
    const trigger = button(retry ? '重试发送' : code ? '重新创建工作区' : '创建工作区', () => {
      // 弹窗关闭后保留本次参考草稿，自定义任务编辑后则重新载入已保存的文件列表。
      if (!current()) return
      row = selected
      task = loaded
      let draft = drafts.get(row.key)
      if (!draft || (row.source === 'custom' && draft.version !== row.version)) {
        draft = { version: row.version, items: new Map((row.source === 'custom' ? row.attachments ?? [] : []).map(item => [item.id, item])) }
        drafts.set(row.key, draft)
      }
      void openLaunch({ row, task, retry, draft, submit }).catch(() => {
        if (current()) byId('dispatch').replaceChildren(node('p', '无法读取工作区设置，请关闭后重试。'))
      })
    }, 'primary')
    trigger.setAttribute('aria-haspopup', 'dialog')
    trigger.setAttribute('aria-controls', 'launch-dialog')
    actions.append(trigger)

    /** 后台回执只更新对应任务，沿用共享的创建锁、持久化检查点和未知送达保护。 */
    async function submit(name, input) {
      if (!current() || pending.has(row.key)) return
      pending.add(row.key)
      messages.delete(row.key)
      // 设置窗已通过校验并关闭。锁定当前任务后立即返回列表或看板，后台回执不阻挡下一张任务。
      byId('task-dialog').close()
      changed()
      try {
        const result = await tapd(name, {
          ...ref, ...input, ...(!retry ? { previousAttempt: attempt?.id ?? null, recreate: !!code } : {})
        })
        const warning = !result.saved || !result.linkSaved ? ' 操作记录不完整，请先核实，暂勿重发。' : ''
        messages.set(row.key, chatNote(result.attempt) + warning)
        if (result.attempt.stage === 'sent') drafts.delete(row.key)
        if (result.attempt.progress === 'updated') changed(true)
      } catch (error) {
        messages.set(row.key, failure(error))
      } finally {
        pending.delete(row.key)
        changed()
        // 只查询关联状态，不自动再次发送。用户切走后不会被导航回旧工单。
        if (dialog.open && selected?.key === row.key && loaded) void renderLaunch(selected, loaded, generation)
      }
    }
  }

  // 后台只更新发生变化的详情。编辑、选取文字、媒体预览和派发期间暂存最新版本，避免打断当前操作。
  function occupied() {
    const selection = window.getSelection()
    return byId('launch-dialog').open || byId('custom-dialog').open || byId('media-viewer').open ||
      summary.querySelector('.assignee-picker:not([hidden]), select[aria-label="选择目标状态"], :scope > .bar > button:disabled') ||
      (selection && !selection.isCollapsed && pane.contains(selection.anchorNode))
  }

  function update(row, force = false) {
    if (!dialog.open || selected?.key !== row.key) return
    if (force && loaded) {
      summary.querySelectorAll(':scope > .bar, :scope > small').forEach(item => item.remove())
      editors(row, loaded, summary.querySelector('a'))
    }
    if (!force && (queued ?? selected).version === row.version) return
    revision++
    queued = row
    void flush()
  }

  async function flush() {
    if (!dialog.open || !loaded || !queued || checking || occupied()) return
    const row = queued
    const requestId = revision
    const version = generation
    checking = true
    try {
      const task = await read(row)
      if (version !== generation || requestId !== revision || !dialog.open || occupied()) return
      queued = null
      const scroll = pane.scrollTop
      const before = loaded
      loaded = task
      selected = row
      const heading = summary.querySelector('h2')
      if (heading.textContent !== (task.title || row.number)) heading.textContent = task.title || row.number
      const info = [row.project.name, task.modified].filter(Boolean).join('  ·  ')
      if (heading.nextElementSibling.textContent !== info) heading.nextElementSibling.textContent = info
      if ((statusText(row.kind, row) || '') !== summary.firstElementChild.querySelector('.pill')?.textContent) {
        summary.firstElementChild.replaceWith(describe(row))
      }
      if (row.source === 'custom') summary.querySelector('small').textContent = '优先级 · ' + row.priority
      else if (['status', 'assignee', 'modified', 'editVersion', 'canEdit'].some(key => before[key] !== task[key]) ||
          JSON.stringify(before.assigneeIds) !== JSON.stringify(task.assigneeIds)) {
        const focus = summary.contains(document.activeElement) ? document.activeElement : null
        const toggle = focus?.classList.contains('assignee-toggle')
        const status = focus?.textContent === '改状态'
        summary.querySelectorAll(':scope > .bar, :scope > small').forEach(item => item.remove())
        editors(row, task, summary.querySelector('a'))
        if (toggle || status) summary.querySelector(toggle ? '.assignee-toggle' : ':scope > .bar:last-of-type button')?.focus({ preventScroll: true })
      }
      if (task.description !== before.description || (row.source === 'custom' &&
          JSON.stringify(row.attachments) !== JSON.stringify(before.attachments))) {
        if (row.source === 'tapd') resetMedia()
        description.replaceChildren()
        body(row, task)
      }
      pane.scrollTop = scroll
    } catch {
      if (version === generation && requestId === revision && dialog.open) {
        queued = null
        announce('详情更新失败，仍显示原内容。请重新打开核对。', 'error')
      }
    } finally {
      if (version === generation) {
        checking = false
        if (requestId !== revision) void flush()
      }
    }
  }
  const resume = () => { if (queued) queueMicrotask(flush) }
  document.addEventListener('selectionchange', resume)
  dialog.addEventListener('click', resume)
  for (const name of ['launch-dialog', 'custom-dialog', 'media-viewer']) byId(name).addEventListener('close', resume)

  async function read(row) {
    const task = row.source === 'custom' ? row : row.source === 'tapd' ? await tapd('item', reference(row))
      : await tapd('source-item', { provider: row.source, projectId: row.project.id, id: row.id })
    if (!task || task.id !== row.id) throw new Error(errors['not-found'])
    return task
  }

  function editors(row, task, link = null) {
    const ref = reference(row)
    const saved = value => edited(row, value)
    const owner = node('div', '', 'bar')
    owner.append(node('small', '负责人'), assigneeField(ref, task, saved, action => action()))
    summary.insertBefore(owner, link)
    if (row.source === 'tapd' || task.canEdit) summary.insertBefore(statusField(ref, task, saved), link)
    else if (row.source === 'github') summary.insertBefore(node('small', '匿名访问仅供浏览，编辑需添加具有 Issues 写入权限的令牌。'), link)
  }

  function body(row, task) {
    description.append(node('h3', '描述'))
    if (row.source === 'tapd') {
      const ref = reference(row)
      description.append(richText(task.description, task.url, ref))
      void loadAttachments(ref)
    } else description.append(node('p', task.description || '暂无描述。', 'text-block'))
    if (row.source === 'custom' && row.attachments?.length) {
      const list = node('div', '', 'stack separator')
      list.append(node('h3', '附件'))
      for (const item of row.attachments) list.append(node('span', (item.kind === 'folder' ? '文件夹 · ' : '文件 · ') + item.name))
      description.append(list)
    }
  }

  /** 切换任务后丢弃旧请求结果。源站文本使用安全渲染，外部代码片段不按 HTML 解析。 */
  async function show(row) {
    clear()
    selected = row
    const version = generation
    byId('detail').scrollTop = 0
    summary.append(describe(row), node('h2', row.title || row.number), node('p', '正在读取详情…', 'muted'))
    try {
      const task = await read(row)
      if (version !== generation || !dialog.open) return
      loaded = task
      const link = task.url && externalLink(task.url)
      if (link) link.textContent = '查看原工单 ↗'
      summary.replaceChildren(describe(row), node('h2', task.title || row.number),
        node('p', [row.project.name, task.modified].filter(Boolean).join('  ·  '), 'muted'))
      if (row.source === 'custom') {
        summary.append(node('small', '优先级 · ' + row.priority))
      } else {
        editors(row, task)
      }
      if (link) summary.append(link)
      body(row, task)
      resume()
      await renderLaunch(row, task, version)
    } catch (error) {
      if (version !== generation) return
      if (!description.childNodes.length) summary.lastElementChild.remove()
      actions.replaceChildren(node('p', failure(error)), button('重新检查', () => void show(row)))
    }
  }
  return { show, update, clear, pending, messages, selected: () => selected }
}
