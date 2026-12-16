import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { Window } from 'happy-dom'

// 在真实表单和事件处理器上模拟 Host，所有工单和账号均为虚构数据。
export const project = { id: '123', name: '示例项目' }
export const items = ['456', '457'].map(id => ({
  id, title: '示例缺陷' + id, kind: 'bug', typeLabel: 'BUG', project,
  url: 'https://www.tapd.cn/tapd_fe/123/bug/detail/' + id
}))

/** 只等待事件处理器和本地异步操作，不依赖机器速度，也不接触实际账号或工作区。 */
export async function setup({ focused, handlers = {}, sidebar = false } = {}) {
  const window = new Window({ settings: {
    disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true, disableCSSFileLoading: true
  } })
  window.document.write(await readFile(new URL('../panel/index.html', import.meta.url), 'utf8'))
  for (const key of ['window', 'document', 'HTMLElement', 'DOMParser', 'Option', 'Node']) globalThis[key] = window[key]
  // 测试 DOM 未提供浏览器的 Option 快捷构造器，用标准元素模拟其文本和值。
  globalThis.Option = function Option(text, value) {
    const option = document.createElement('option')
    option.text = text
    option.value = value
    return option
  }
  window.scrollTo = (_, y) => { Object.defineProperty(window, 'scrollY', { value: y, configurable: true }) }
  globalThis.IntersectionObserver = window.IntersectionObserver
  const storage = new Map([
    ['todo-filters:1', { projectId: project.id, type: 'CUSTOM', order: 'updated' }],
    ['todo-filters:2', { projectId: '987', type: 'STORY', order: 'due' }]
  ])
  const requests = []
  const starts = []
  const get = selector => document.querySelector(selector)
  // 手动控制每个后台任务的完成顺序，以验证迟到的结果不会抢走另一个工单的焦点。
  let listener
  // 与面板协议一致，首次订阅立即返回当前上下文，之后由测试主动切换工作区。
  const focus = workspaceId => listener({ context: workspaceId ? { workspaceId } : null })
  globalThis.orca = {
    // 项目与待办编辑器保留完整列表。右侧面板没有文档桥，只展示当前工作区。
    ...(sidebar ? {} : { document: { get: async () => ({}) } }),
    on(name, callback) {
      assert.equal(name, 'workspace.changed')
      listener = callback
      focus(focused)
    },
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
    plugin: { async request(name, data) {
      if (name === 'task-board-catalog') return !sidebar
      requests.push({ name, data })
      if (handlers[name]) return handlers[name](data)
      if (name === 'connection') return { account: { id: '1', name: '示例' } }
      // 模拟评论接口未响应，不能因为等待评论而挡住创建表单。
      if (name === 'comments') return new Promise(() => {})
      // 未指定媒体的用例模拟空附件列表，避免测试发出额外的网络请求。
      if (name === 'media-list') return { ok: true, value: [] }
      if (name === 'workspaces') return { links: [], attempt: null }
      // 默认没有可确认的合并历史，专门的合并用例再按关联返回结果。
      if (name === 'workspace-merges') return data.links.map(() => false)
      if (name === 'workspace-states') return data.refs.map(() => ({}))
      if (name === 'orca-projects') return { destinations: [{ ...project, hostId: 'local' }] }
      if (name === 'start-workspace') {
        const deferred = Promise.withResolvers()
        starts.push({ ...deferred, data })
        return deferred.promise
      }
      const values = {
        projects: [project], items: { items, hasMore: false },
        item: items.find(item => item.id === data.id),
        'todo-list': { items, count: items.length, progress: { loading: false }, types: ['BUG', 'CUSTOM'] }
      }
      assert.ok(name in values)
      return { ok: true, value: values[name] }
    } }
  }
  // 直接执行发行脚本，确认共用入口在宿主环境只激活侧栏或编辑器。
  await import('../panel/task-board.mjs')
  await setImmediate()
  return { window, storage, requests, starts, get, focus }
}
