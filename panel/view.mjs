/* global orca */

export const byId = (id) => document.getElementById(id)
export const field = (form, name) => form.elements.namedItem(name)
export const kinds = { story: '需求', bug: '缺陷', task: '任务', board: '看板卡片', jira: 'Jira', github: 'GitHub' }
// 只把明确未连接的来源移到末尾。已配置但离线、无权限或暂无工单都保留原顺序。
export function sourceOrder(disconnected) {
  return ['tapd', 'jira', 'github'].sort((a, b) => Number(disconnected.has(a)) - Number(disconnected.has(b)))
}

const statusLabels = {
  task: { open: '未开始', progressing: '进行中', done: '已完成' },
  board: { open: '未完成', done: '已完成' }
}
const panel = byId('panel')

/** 通知区域只展示面板定义的文案和经过筛选的错误。 */
export function announce(message, tone = 'normal') {
  // 弹窗打开时背景不可交互，保存结果和错误必须在弹窗里可见。
  const notice = byId('task-dialog')?.open ? byId('detail-notice') : byId('notice')
  notice.textContent = message
  notice.dataset.tone = tone
  // 长列表底部的操作失败时，顶部通知可能已滚出视口。让错误在当前窗口中可见。
  if (tone === 'error' && notice.getBoundingClientRect().top < 0) window.scrollTo(0, 0)
}

// 每次导航都使旧页面发起的自动定位失效，即使用户已经返回原页面。
export let pageRevision = 0

/** 切换页面默认回到顶部，从创建表单返回时直接恢复来源列表的滚动位置。 */
export function view(id, scrollTop = 0) {
  pageRevision++
  for (const section of panel.children) {
    section.hidden = section.id !== id
  }
  byId('list-navigation').hidden = id !== 'list' && id !== 'todos'
  byId('show-project-items').setAttribute('aria-pressed', String(id === 'list'))
  byId('show-todos').setAttribute('aria-pressed', String(id === 'todos'))
  window.scrollTo(0, scrollTop)
}

export function statusText(kind, item) {
  return item.statusLabel || statusLabels[kind]?.[item.status] || item.status
}

/** 工单和工作区共用脱敏错误文本，工作区接口拒绝时不引导用户重连 TAPD。 */
export const errors = {
  'source-unconfirmed': '修改结果未确认，请先刷新原工单核实，暂勿重复提交。',
  'status-unconfirmed': '状态修改结果未确认，请先刷新原工单核实。',
  'source-write-denied': '修改被拒绝，请检查项目权限、令牌写入范围和必填字段。',
  'source-readonly': '当前连接仅供浏览。修改前请先获取写入权限。',
  'source-invalid': '请检查站点、项目 Key 或仓库格式，以及令牌类型。',
  'jira-reconnect': 'Jira 授权已失效，请手动点击“连接 Jira”重新授权。',
  'jira-cancelled': '授权已取消或失效，请重新连接。',
  'jira-timeout': '五分钟内未完成连接，请重新连接并在原窗口完成选择。',
  'jira-prepare': '授权服务拒绝了连接准备请求，请核对组织的 MCP 设置并稍后重试。',
  'jira-token': '换取令牌被拒绝，请重新连接并完成浏览器授权。',
  'jira-scope': '授权缺少 Jira 读取或搜索范围，请核对同意页及组织授权策略。',
  'jira-protocol': '无法识别 MCP 会话响应，请稍后重试并反馈当前步骤。',
  'jira-format': '返回格式无法识别，请检查插件版本并反馈当前步骤。',
  'jira-viewer-empty': '未返回当前账号标识，请核对所选站点和登录账号后重试。',
  'jira-viewer-ambiguous': '返回了多份不一致的身份信息，已停止连接。请核对登录账号后重试。',
  'jira-viewer-inactive': '当前账号已停用，请联系站点管理员。',
  'jira-tool-error': 'Atlassian 工具调用失败，请核对组织开放的工具并稍后重试。',
  'jira-no-sites': '没有找到可用的 Jira Cloud 站点，请核对授权站点和组织的 MCP 设置。',
  'jira-no-projects': '所选站点未返回可见项目，请核对站点和项目浏览权限。',
  'jira-session': 'MCP 会话失效，请稍后重新连接。',
  'jira-save': '无法确认连接已保存，请检查 Orca 密钥存储并刷新核实。',
  'jira-bridge': '未收到 task board 回执，请刷新核对连接状态。',
  'source-auth': '认证失败，请检查邮箱、令牌和令牌范围。',
  'source-denied': '读取权限不足或请求受限，请检查项目访问权限和令牌范围。',
  'source-missing': '找不到项目或任务，请确认地址和访问权限。',
  'source-github-anonymous': '匿名访问无法读取该仓库。请核对地址，私有仓库请选择本机 GitHub CLI 登录或填写个人令牌。',
  'source-cli-missing': '未找到本机 GitHub CLI。请安装 gh 并运行 gh auth login，或改用个人令牌。',
  'source-cli-login': '无法使用本机 GitHub CLI 登录。请运行 gh auth status 检查账号，必要时运行 gh auth login 后重试。',
  'source-cli-changed': 'GitHub CLI 账号已切换。请切回原账号，或在连接设置中重新验证仓库。',
  'source-cli-access': '当前 GitHub CLI 账号无法读取该仓库或 Issues。请核对仓库地址、账号和访问权限。',
  'source-github-access': '无法访问该仓库。请核对地址和令牌的仓库授权。如果你是协作者，请查看表单中的令牌说明。',
  'source-github-issues': '无法读取 Issues。请确认仓库已启用 Issues，且令牌具有 Issues 读取权限。',
  'source-github-limit': 'GitHub 请求配额已用完，请稍后重试。匿名访问可在连接设置中添加个人令牌。',
  'source-limit': '请求次数受限，请稍后重试。',
  'source-offline': '无法读取任务来源，请检查网络、站点和本机密钥存储。',
  'source-stale': '连接已变更，请重新打开这个来源。',
  'source-busy': '此来源正在保存，请稍后再试。',
  credentials: 'TAPD 令牌缺失或已失效，请在连接设置中重新验证。',
  permission: '当前 TAPD 账号没有这项操作的权限。',
  'assignee-unconfirmed': '尚未确认负责人是否已更换，请重新打开工单核实。',
  conflict: '该工单已变更或当前状态无法流转，请返回列表刷新后重试。',
  'not-found': '工单不存在或已被移动。',
  'rate-limit': 'TAPD 请求过于频繁，请稍后再试。',
  unavailable: '暂时无法连接 TAPD，请重试。',
  invalid: 'TAPD 返回的数据或表单内容无效。',
  busy: '该工单的工作区操作正在进行中。',
  'workspace-denied': '无权访问工作区，请检查 Orca 插件权限后重试。',
  'workspace-read': '无法读取关联工作区，请刷新重试。',
  'workspace-open': 'Orca 未确认打开工作区，请检查工作区和主机连接后重试。',
  'workspace-missing': '原工作区已不在 Orca 列表中，请核实后再创建。',
  'workspace-model': '所选模型或推理强度已不可用，请重新选择。',
  'custom-stale': '自定义任务已变更，请刷新后再试。',
  'workspace-reference': '参考文件或文件夹不可用，请移除或重新选择后再试。',
  'workspace-reference-limit': '参考路径总长度超限，请减少文件数量或改选文件夹。',
  'workspace-project': '所选 Orca Git 项目已不可用，请重新选择。',
  'workspace-create': '未确认创建结果，请先检查 Orca 工作区列表、基准分支和初始化设置。',
  'workspace-storage': '无法保存操作记录，尚未创建工作区。请检查插件存储。',
  'workspace-unknown': '请求结果待确认，请核实工作区与聊天记录，暂勿重发。',
  'workspace-stale': '工单的工作区状态已变化，请核实最新关联和消息。'
}

export function request(name, input = {}) {
  return orca.plugin.request(name, input, { timeoutMs: 120_000 })
}

/** 有副作用的工作区请求可能在面板超时后才完成，不能建议用户直接重试。 */
export async function tapd(name, input) {
  const result = await request(name, input).catch(error => {
    if (name === 'start-workspace' || name === 'retry-chat') throw new Error(errors['workspace-unknown'])
    if (['source-update', 'status-change', 'edit'].includes(name)) throw new Error(errors['source-unconfirmed'])
    throw error
  })
  if (!result.ok) {
    throw new Error(errors[result.code] ?? '操作失败，请重试。')
  }
  return result.value
}

// 焦点事件可能由「打开工作区」触发。等当前控件完成操作后再定位工单，避免导航互相覆盖。
let idle = Promise.resolve()
export const whenIdle = () => idle

/** 串行执行面板操作，恢复可见页面的键盘焦点，避免重复提交。 */
export async function run(action, loading = '加载中…') {
  if (panel.inert) {
    return
  }
  // inert 会清除键盘焦点。操作完成后优先聚焦新页面指定的控件，否则回到原按钮。
  const ready = Promise.withResolvers()
  idle = ready.promise
  const previous = document.activeElement
  panel.inert = true
  panel.setAttribute('aria-busy', 'true')
  const settings = byId('settings-button')
  const navigation = byId('list-navigation')
  settings.disabled = true
  navigation.inert = true
  announce(loading, 'loading')
  try {
    await action()
    if (notice.dataset.tone === 'loading') {
      announce('')
    }
  } catch (error) {
    const messages = Object.values(errors)
    announce(
      messages.includes(error?.message) ? error.message : '操作失败，请重试。',
      'error'
    )
  } finally {
    panel.inert = false
    panel.setAttribute('aria-busy', 'false')
    settings.disabled = false
    navigation.inert = false
    ready.resolve()
    const search = document.querySelector('[data-focus-next]')
    if (search) {
      delete search.dataset.focusNext
      search.focus()
    } else if (previous?.isConnected && !previous.closest('[hidden]')) {
      previous.focus({ preventScroll: true })
    }
  }
}

export function node(tag, content, className) {
  const element = document.createElement(tag)
  if (content) {
    element.textContent = content
  }
  if (className) {
    element.className = className
  }
  return element
}

export function button(label, onClick, className) {
  const element = node('button', label, className)
  element.type = 'button'
  element.addEventListener('click', onClick)
  return element
}

export function plainText(content) {
  const text = (content ?? '').replace(/<br\b[^>]*>|<\/(?:div|li|p|h[1-6])\s*>/gi, '\n')
  const parsed = new DOMParser().parseFromString(text, 'text/html')
  for (const element of parsed.querySelectorAll('script, style, template')) {
    element.remove()
  }
  return parsed.body.textContent.trim()
}

export async function openExternal(url, message = '无法打开链接。') {
  try {
    await orca.shell.openExternal(url)
  } catch {
    announce(message, 'error')
  }
}

export function externalLink(url, baseUrl) {
  if (!url?.trim()) {
    return null
  }
  try {
    const target = new URL(url, baseUrl)
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      return null
    }
    const link = document.createElement('a')
    link.href = target.href
    link.addEventListener('click', (event) => {
      event.preventDefault()
      void openExternal(target.href)
    })
    return link
  } catch {
    return null
  }
}

export function row(title, metadata, onClick) {
  const element = button('', onClick, 'row')
  element.append(node('strong', title), metadata)
  return element
}

export function on(id, callback, event = 'click') {
  byId(id).addEventListener(event, callback)
}

export function submit(id, callback, loading) {
  on(
    id,
    (event) => {
      event.preventDefault()
      const form = event.currentTarget
      void run(() => callback(form), loading)
    },
    'submit'
  )
}
