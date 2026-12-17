import { byId, errors, field, openExternal, request, tapd } from './view.mjs'

// 仅允许从固定入口获取令牌。站点、工单或接口返回的内容不能替换认证页面。
const tokens = {
  github: 'https://github.com/settings/personal-access-tokens/new',
  classic: 'https://github.com/settings/tokens/new',
  jira: 'https://id.atlassian.com/manage-profile/security/api-tokens'
}

/** 两个入口使用完全相同的静态表单。模板只含插件文案，连接和工单数据均不得拼入 HTML。 */
export function mountSourceForm(connected) {
  byId('source-connection').innerHTML = `<form id="source-form" class="stack connection-card" hidden>
          <fieldset id="github-fields" class="stack" disabled hidden>
            <label>GitHub 仓库
              <input name="repository" maxlength="240" required placeholder="组织名/仓库名 或 GitHub 仓库链接" spellcheck="false" />
            </label>
            <label class="check"><input type="checkbox" id="github-cli" /> 使用本机 GitHub CLI 登录</label>
            <small id="github-cli-hint" hidden>使用 gh 当前登录的 GitHub.com 账号同步和编辑 Issues。插件不保存 CLI 令牌。若还未登录，请在终端运行 gh auth login。</small>
            <p id="github-token-hint" class="muted">公开仓库可匿名读取。私有仓库可使用本机 GitHub CLI，或提供有 Issues 读取权限的个人令牌。</p>
            <details id="github-collaborator">
              <summary>作为协作者，选不到私有仓库？</summary>
              <p>如果仓库属于其他个人账号，可使用经典令牌并勾选 repo。该权限允许读写多个仓库，范围不限于 Issues，建议设置较短有效期。</p>
              <button id="github-classic-link" type="button" class="quiet">创建经典令牌 ↗</button>
            </details>
          </fieldset>
          <div id="jira-access" class="stack compact" hidden>
            <button type="button" class="primary" id="jira-connect">连接 Jira</button>
            <small id="jira-message" role="status"></small>
            <div class="stack compact" id="jira-domain-step" hidden>
              <label>已授权的 Jira Cloud 站点
                <input id="jira-domain" maxlength="120" placeholder="example.atlassian.net" autocomplete="off" spellcheck="false" disabled />
              </label>
              <button type="button" class="primary" id="jira-discover">查找项目</button>
            </div>
            <select id="jira-choice" aria-label="选择 Jira 站点或项目" hidden></select>
            <button type="button" id="jira-stop" class="quiet" hidden>取消授权</button>
            <button type="button" id="jira-token" class="quiet">使用 API Token</button>
          </div>
          <fieldset id="jira-fields" class="stack" disabled hidden>
            <label>Jira Cloud 站点
              <input name="site" required maxlength="120" placeholder="example.atlassian.net" spellcheck="false" />
            </label>
            <label>项目 Key
              <input name="project" required maxlength="50" placeholder="例如 APP" spellcheck="false" />
            </label>
            <label>Atlassian 登录邮箱
              <input type="email" name="email" required autocomplete="off" maxlength="254" />
            </label>
            <label class="check"><input name="scoped" type="checkbox" /> 使用带范围的 API 令牌</label>
          </fieldset>
          <div id="source-token-fields" class="stack compact">
            <div class="bar spread">
              <label id="source-token-label" for="source-token">访问令牌</label>
              <button id="source-token-link" type="button" class="quiet">获取令牌 ↗</button>
            </div>
            <input id="source-token" name="token" type="password" autocomplete="off" maxlength="4096" spellcheck="false" />
            <small>修改状态和负责人需相应项目和令牌的写入权限。连接验证通过后由 Orca 加密保存，修改配置时请重新填写凭据。</small>
          </div>
          <div class="bar">
            <button class="primary" id="source-save" type="submit">验证并保存</button>
            <button id="source-cancel" class="quiet" type="button">取消</button>
          </div>
          <button id="source-disconnect" type="button" class="quiet">断开连接</button>
        </form>`
  const form = byId('source-form')
  byId('source-token-link').onclick = () => void openExternal(tokens[form.dataset.provider])
  // 经典令牌权限较广，仅在协作者主动展开说明后提供独立入口，不预选权限。
  byId('github-classic-link').onclick = () => void openExternal(tokens.classic)
  byId('github-cli').onchange = updateAuthorization
  byId('jira-token').onclick = () => tokenMode(byId('jira-fields').hidden)
  byId('jira-stop').onclick = cancelJira
  byId('jira-connect').onclick = () => void connectJira(connected)
  window.addEventListener('pagehide', cancelJira)
  // WebKit 可能挂起后台定时器。回到原窗口时主动查询同一次授权，不重新打开浏览器。
  for (const event of ['focus', 'center-shown']) window.addEventListener(event, () => flow?.resume?.())
  document.addEventListener('visibilitychange', () => { if (!document.hidden) flow?.resume?.() })
  return form
}

let flow
let currentProject = null

function tokenMode(enabled) {
  const group = byId('jira-fields')
  group.disabled = group.hidden = !enabled
  for (const control of group.querySelectorAll('input')) control.disabled = !enabled
  byId('source-token-fields').hidden = byId('source-token').disabled = byId('source-save').hidden = !enabled
  byId('source-token').value = ''
  byId('jira-token').textContent = enabled ? '收起 API Token' : '使用 API Token'
  byId('jira-connect').className = enabled ? 'quiet' : 'primary'
}

function waiting(active) {
  // 离开授权流程就清空站点输入，避免跨账户或切换到 API Token 时误用。
  byId('jira-domain-step').hidden = byId('jira-domain').disabled = true
  byId('jira-domain').value = ''
  byId('jira-domain').onkeydown = byId('jira-discover').onclick = null
  byId('jira-stop').disabled = false
  byId('jira-stop').hidden = !active
  for (const key of ['jira-token', 'jira-connect', 'source-disconnect']) byId(key).disabled = active
  byId('jira-choice').hidden = true
  byId('jira-choice').replaceChildren()
  byId('jira-choice').onchange = null
}

/** 窗口刷新快照时保留正在等待授权或用户选择的原表单。 */
export function connectingJira() { return Boolean(flow) }

// 阶段和错误只允许映射到本地固定提示，第三方文本不进入 DOM。
const stages = { prepare: '准备授权', callback: '等待浏览器回调', exchange: '换取令牌', sites: '查找站点',
  domain: '核对站点', site: '选择站点', projects: '查找项目', project: '选择项目', viewer: '核对本人身份', read: '验证项目读取权限', save: '安全保存连接' }

/** 用户主动取消、关窗和切换来源都停止查询，写入已开始时不能保证撤销。 */
export function cancelJira() {
  if (!flow) return
  const { id, timer } = flow
  clearTimeout(timer)
  clearTimeout(flow.poll)
  flow = undefined
  waiting(false)
  byId('jira-message').textContent = '已停止等待，如已进入保存阶段请刷新核实。'
  void tapd('jira-cancel', { id }).catch(() => {})
}

// 只有连接按钮可以启动授权。取消、切换来源或关闭页面都会使旧会话的回执失效。
async function connectJira(connected) {
  if (flow || byId('source-form').dataset.provider !== 'jira') return
  // 内联 WebKit 页面可能没有安全上下文专用的 randomUUID。
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const id = [...bytes].map((value, index) => ([4, 6, 8, 10].includes(index) ? '-' : '') + value.toString(16).padStart(2, '0')).join('')
  const message = byId('jira-message')
  const picker = byId('jira-choice')
  const current = flow = { id, revision: 0, failures: 0 }
  const active = () => flow === current
  tokenMode(false)
  waiting(true)
  message.textContent = '正在准备 Atlassian 授权…'

  /** 只展示白名单文案。写入回执不确定时提醒刷新，不能保证旧配置未变。 */
  function failed(code, stage) {
    if (!active()) return
    cancelJira()
    const title = Object.hasOwn(stages, stage) ? stages[stage] + '失败。' : ''
    message.textContent = title + (Object.hasOwn(errors, code) ? errors[code] : errors['jira-bridge'])
  }
  /** 查询只重试当前阶段。选择附带步骤，桥丢失回执时重复提交也不能误选下一级。 */
  async function advance(selection = {}) {
    if (!active()) return
    clearTimeout(current.poll)
    const revision = ++current.revision
    const latest = () => active() && current.revision === revision
    const resume = () => void advance(selection)
    current.resume = resume
    // 原生管道没有请求超时，迟到的回执用版本号丢弃。换码和保存都只由 worker 执行。
    function retry() {
      if (!latest()) return
      clearTimeout(current.poll)
      if (++current.failures > 3) return failed('jira-bridge')
      message.textContent = '正在恢复与 task board 的连接…'
      current.poll = setTimeout(resume, 900)
    }
    current.poll = setTimeout(retry, 5000)
    let reply
    try {
      reply = await request('jira-next', { id, watch: true, ...selection })
    } catch { return retry() }
    if (!latest()) return
    clearTimeout(current.poll)
    current.failures = 0
    if (!reply?.ok) return failed(reply?.code, reply?.stage)
    const result = reply.value
    if (result?.wait) {
      current.resume = () => void advance()
      byId('jira-stop').disabled = result.stage === 'save'
      message.textContent = result.stage === 'callback' ? '请在浏览器完成授权，再回到此窗口。'
        : '正在' + (Object.hasOwn(stages, result.stage) ? stages[result.stage] : '验证 Jira 连接') + '…'
      current.poll = setTimeout(current.resume, 900)
      return
    }
    if (result?.select === 'domain') {
      // 仅允许原窗口在本次授权内补填站点根域名，凭据和授权参数不经过此输入框。
      current.resume = undefined
      const domain = byId('jira-domain')
      const submit = byId('jira-discover')
      const invalid = '请只填写站点域名，例如 example.atlassian.net，不要粘贴授权链接。'
      message.textContent = result.invalid ? invalid : '无法解析站点列表。请填写本次授权的 Jira 站点，继续验证。'
      byId('jira-domain-step').hidden = domain.disabled = false
      submit.onclick = () => {
        if (!latest()) return
        const choice = domain.value.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '')
        if (!/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/.test(choice)) {
          message.textContent = invalid
          return
        }
        byId('jira-domain-step').hidden = domain.disabled = true
        domain.value = ''
        message.textContent = '正在查找项目…'
        void advance({ select: 'domain', choice })
      }
      domain.onkeydown = event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit.click() }
      }
      return
    }
    if (result?.select) {
      current.resume = undefined
      const prompt = result.select === 'site' ? '选择 Jira 站点' : '选择 Jira 项目'
      message.textContent = prompt
      picker.replaceChildren(new Option(prompt, ''), ...result.choices.map(item => new Option(item.name, item.id)))
      picker.hidden = false
      picker.onchange = () => {
        if (!picker.value || !latest()) return
        picker.onchange = null
        picker.hidden = true
        message.textContent = '正在验证选择…'
        void advance({ select: result.select, choice: picker.value })
      }
      return
    }
    if (!result?.project?.browser) return failed('jira-bridge')
    clearTimeout(current.timer)
    flow = undefined
    waiting(false)
    message.textContent = 'Jira 已连接，已验证读取权限并安全保存。'
    connected(result)
  }
  // 原生管道在准备阶段中断时也能退出等待，迟到的启动响应不会打开浏览器。
  current.timer = setTimeout(() => failed('jira-bridge', 'prepare'), 60_000)
  try {
    // 注册与换码都不能靠客户端重复请求恢复，只有状态查询允许重试。
    const reply = await request('jira-start', { id, projectId: currentProject })
    if (!active()) return
    if (!reply?.ok) return failed(reply?.code, reply?.stage)
    const { url } = reply.value
    if (!url.startsWith('https://auth.atlassian.com/authorize?')) throw new Error()
    if (await globalThis.orca.shell.openExternal(url) === false) return failed('jira-cancelled', 'callback')
    if (!active()) return
    message.textContent = '请在浏览器完成授权，再回到此窗口。'
    // 截止时间由 worker 裁决，后台页面恢复时优先查询已完成的结果。
    clearTimeout(current.timer)
    current.timer = setTimeout(() => void advance(), 300000)
    await advance()
  } catch { failed('jira-bridge', 'prepare') }
}

/** 两种授权互斥。切换到 CLI 时立即清空个人令牌，切回 Jira 时恢复必填输入。 */
function updateAuthorization() {
  const cli = byId('source-form').dataset.provider === 'github' && byId('github-cli').checked
  byId('github-cli-hint').hidden = !cli
  byId('github-token-hint').hidden = byId('github-collaborator').hidden = cli
  byId('source-token-fields').hidden = byId('source-token').disabled = cli
  if (cli) byId('source-token').value = ''
}

/** 切换提供方时清空敏感输入并禁用隐藏字段，原连接只回填公开的站点和项目。 */
export function configureSource(active, project = null) {
  cancelJira()
  const form = byId('source-form')
  form.reset()
  form.dataset.provider = active
  for (const source of ['github', 'jira']) {
    const group = byId(source + '-fields')
    group.disabled = group.hidden = active !== source
    // 部分面板宿主仍逐项校验隐藏字段，显式排除另一来源的必填项。
    for (const control of group.querySelectorAll('input')) control.disabled = group.disabled
  }
  const jira = active === 'jira'
  // 只有已验证的连接才回填 CLI 选项，首次连接保留匿名访问。
  byId('github-cli').checked = !jira && Boolean(project?.cli)
  updateAuthorization()
  byId('github-collaborator').open = false
  byId('source-token-link').textContent = jira ? '获取令牌 ↗' : '创建细粒度令牌 ↗'
  byId('source-token-label').textContent = jira ? 'API 令牌' : '个人访问令牌（私有仓库必填）'
  byId('source-token').required = jira
  currentProject = project?.id ?? null
  byId('jira-access').hidden = !jira
  byId('source-save').hidden = false
  if (jira) {
    tokenMode(false)
    waiting(false)
    byId('jira-message').textContent = project ? '当前连接在新授权验证成功前保持有效。' : '使用 Atlassian 官方页面授权。'
  }
  if (project) {
    field(form, jira ? 'project' : 'repository').value = project.name
    if (jira) {
      field(form, 'site').value = project.site
      field(form, 'scoped').checked = project.scoped
    }
  }
}

/** 读取本次提交的连接参数后立即清空令牌，既不写插件通用存储也不进入错误文本。 */
export function sourceInput(active) {
  const form = byId('source-form')
  const value = name => field(form, name).value.trim()
  const token = value('token')
  byId('source-token').value = ''
  // 面板只传授权方式，不接触本机 CLI 返回的凭据。
  if (active === 'github' && byId('github-cli').checked) return { repository: value('repository'), cli: true, token: '' }
  return active === 'github' ? { repository: value('repository'), token } : {
    site: value('site'), project: value('project'), email: value('email'), scoped: field(form, 'scoped').checked, token
  }
}
