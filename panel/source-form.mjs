import { byId, field, openExternal } from './view.mjs'

// 仅允许从固定入口获取令牌。站点、工单或接口返回的内容不能替换认证页面。
const tokens = {
  github: 'https://github.com/settings/personal-access-tokens/new',
  classic: 'https://github.com/settings/tokens/new',
  jira: 'https://id.atlassian.com/manage-profile/security/api-tokens'
}

/** 两个入口使用完全相同的静态表单。模板只含插件文案，连接和工单数据均不得拼入 HTML。 */
export function mountSourceForm() {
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
  return form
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
