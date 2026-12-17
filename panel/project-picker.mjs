/* global orca */
import { announce, button, errors, node, request, tapd } from './view.mjs'

/** 两个编辑器共享项目选择。切换失败时保留原项目，旧窗口不得覆盖新的连接。 */
export function projectPicker(root, changed) {
  let revision = 0
  let saving = false
  let anchor

  /** 同时撤销未完成的读取，防止收起后迟到的项目列表再次展开。 */
  function close(restore = false) {
    revision++
    root.hidden = true
    root.onkeydown = null
    root.replaceChildren()
    anchor?.setAttribute('aria-expanded', 'false')
    if (restore === true) anchor?.focus({ preventScroll: true })
    anchor = undefined
  }

  /** 入口本身交给点击事件切换。保存中只等待结果，不能把收起误当成撤销写入。 */
  function dismiss(event) {
    if (anchor && !saving && !anchor.contains(event.target) && !root.contains(event.target)) close()
  }
  document.addEventListener('pointerdown', dismiss)
  document.addEventListener('focusin', dismiss)
  document.addEventListener('keydown', event => {
    if (anchor && !saving && !event.isComposing && event.key === 'Escape') {
      event.preventDefault()
      close(true)
    }
  })

  /** task board 使用可搜索的浮层，侧栏沿用原有表单。项目和登录检查由两个入口共用。 */
  async function open(provider, current, trigger) {
    if (saving) return
    if (trigger && trigger === anchor) return close(true)
    anchor = trigger
    anchor?.setAttribute('aria-expanded', 'true')
    const version = ++revision
    root.hidden = false
    root.replaceChildren(node('small', '正在读取可选项目…'))
    try {
      const jira = provider === 'jira'
      const account = jira ? null : (await request('connection')).account
      if (version !== revision) return
      if (!jira && !account) throw new Error(errors.credentials)
      const projects = jira ? await tapd('source-projects', { provider, projectId: current.id }) : await tapd('projects')
      if (version !== revision) return
      // 已连接但没有可选项目与搜索无匹配含义不同，避免给出清空搜索的错误指引。
      if (jira && !projects.length) throw new Error(errors['jira-no-projects'])
      const search = node('input')
      search.type = 'search'
      search.placeholder = '搜索项目名称或编号'
      search.setAttribute('aria-label', search.placeholder)
      const active = jira ? current.name : current.id
      const hint = node('small')
      hint.setAttribute('role', 'status')
      const list = trigger ? node('div', '', 'project-list') : node('select', '', 'grow')
      const cancel = button('取消', () => close(), 'quiet')
      list.setAttribute('aria-label', jira ? '选择 Jira 项目' : '选择 TAPD 项目')

      /** 仅在用户明确选择后保存，匹配到唯一项目也不自动切换。 */
      async function choose(value) {
        if (!value || saving || version !== revision) return
        if (value === active) return close(true)
        saving = true
        list.inert = search.disabled = cancel.disabled = true
        hint.textContent = '正在切换…'
        try {
          let result
          if (jira) result = await tapd('source-select', { provider, projectId: current.id, project: value })
          else {
            const key = 'selected-project:' + account.id
            if ((await request('connection')).account?.id !== account.id ||
                (current.id && ((await orca.storage.get(key)) || current.id) !== current.id)) throw new Error(errors['source-stale'])
            await orca.storage.set(key, value)
            await request('center-project')
          }
          if (version !== revision) return
          close(true)
          changed(result)
        } catch (error) {
          if (version !== revision) return
          if (!trigger) list.value = active || ''
          hint.textContent = Object.values(errors).includes(error.message) ? error.message : '无法确认切换结果，请刷新。'
        } finally {
          saving = false
          list.inert = search.disabled = cancel.disabled = false
        }
      }

      /** 项目名称和编号均按纯文本展示，重名时仍可辨认。键盘可以从搜索框进入结果。 */
      function filter() {
        const query = search.value.trim().toLowerCase()
        const matches = projects.filter(row => (row.name + ' ' + row.id).toLowerCase().includes(query))
        if (!trigger) {
          list.replaceChildren(new Option(matches.length ? '选择项目' : '暂无匹配的项目', ''),
            ...matches.map(row => new Option(row.name, row.id)))
          if (matches.some(row => row.id === active)) list.value = active
          return
        }
        list.replaceChildren(...matches.map(row => {
          const item = button('', () => void choose(row.id), 'project-option')
          item.append(node('span', row.name))
          if (!jira && row.name !== row.id) item.append(node('small', row.id))
          if (row.id === active) item.setAttribute('aria-current', 'true')
          return item
        }))
        list.scrollTop = 0
        hint.textContent = matches.length ? '' : '暂无匹配的项目'
      }
      search.oninput = filter
      if (trigger) {
        // 保留原生按钮的 Enter 和空格键行为，搜索框内按回车不会误切项目。
        root.onkeydown = event => {
          if (event.isComposing || saving || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
          event.preventDefault()
          const next = event.key === 'ArrowDown' ? event.target === search ? list.firstElementChild
            : event.target.nextElementSibling : event.target.previousElementSibling
          if (next) next.focus()
          else if (event.key === 'ArrowUp') search.focus()
        }
        root.replaceChildren(search, list, hint)
      } else {
        list.onchange = () => void choose(list.value)
        root.replaceChildren(search, list, cancel, hint)
      }
      filter()
      search.focus({ preventScroll: true })
    } catch (error) {
      if (version !== revision) return
      close()
      announce(Object.values(errors).includes(error.message) ? error.message : '无法加载项目。', 'error')
    }
  }
  return { open, close }
}
