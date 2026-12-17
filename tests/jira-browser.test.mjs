import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import activate from '../worker.mjs'
import { setup } from './panel-fixture.mjs'

const auth = 'https://auth.atlassian.com'
const resource = 'https://mcp.atlassian.com/v2/mcp'
const issuer = auth + '/example'
const scopes = ['read:me', 'read:account', 'offline_access', 'read:jira:agent-interface',
  'search:jira:agent-interface', 'write:jira:agent-interface']
const slot = 'task-source-jira'
const legacy = { provider: 'jira', site: 'example.atlassian.net', email: 'sample@example.invalid', project: 'APP',
  projectId: '12', token: 'example-legacy', scoped: false }

// 完整 worker 使用内存密钥槽。外网 fetch 全部替换，只有回调使用真实的本机回环端口。
function fixture(t) {
  const handlers = new Map()
  const secrets = new Map()
  const state = { sites: [{ id: randomUUID(), url: 'https://example.atlassian.net' }],
    projects: [{ id: '1', key: 'APP', name: '示例' }], writes: [], refresh: 0, starts: 0, events: [], errors: [] }
  const statuses = [{ id: '1', name: '待办' }, { id: '2', name: '完成' }]
  const issue = { key: 'APP-24', fields: { summary: '示例', status: statuses[0], issuetype: { name: 'Bug' }, updated: 'v1' } }
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    try {
      const url = new URL(target)
      assert.equal(options.redirect, 'error')
      state.events.push(url.pathname)
      if (url.href === 'https://mcp.atlassian.com/.well-known/oauth-protected-resource/v2/mcp') {
        state.starts++
        return Response.json({ resource, authorization_servers: [issuer], scopes_supported: scopes })
      }
      if (url.href === auth + '/.well-known/oauth-authorization-server/example') return Response.json({
        issuer, authorization_endpoint: auth + '/authorize', token_endpoint: auth + '/oauth/token',
        registration_endpoint: issuer + '/dcr/register', token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256']
      })
      if (url.href === issuer + '/dcr/register') {
        const data = JSON.parse(options.body)
        assert.equal(data.token_endpoint_auth_method, 'none')
        assert.equal(data.redirect_uris.length, 1)
        return Response.json({ client_id: 'fixture', redirect_uris: data.redirect_uris })
      }
      if (url.href === auth + '/oauth/token') {
        const params = options.body
        // 用可控闸门模拟浏览器回调后切后台，任何路径都不能重复消费授权码。
        if (params.get('grant_type') === 'authorization_code') {
          state.exchanges = (state.exchanges ?? 0) + 1
          await state.exchangeGate?.promise
          if (state.tokenStatus) return new Response(null, { status: state.tokenStatus })
        }
        assert.equal(params.has('client_secret'), false)
        assert.equal(params.get('resource'), resource)
        if (params.get('grant_type') === 'refresh_token') {
          state.refresh++
          await state.gate?.promise
          if (state.expired) return new Response(null, { status: 403 })
        } else {
          assert.equal(params.get('code'), 'example-code')
          assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), state.challenge)
        }
        return Response.json({ token_type: 'Bearer', access_token: 'example-access-' + state.refresh,
          refresh_token: state.noRefresh ? undefined : 'example-renew-' + state.refresh, expires_in: 3600, scope: state.granted ?? (state.readOnly ? scopes.slice(0, -1).join(' ') : scopes.join(' ')) })
      }
      assert.equal(url.href, resource + '?tools=all')
      assert.match(options.headers.Authorization, /^Bearer example-access-/)
      const { method, params, id } = JSON.parse(options.body)
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'initialize') {
        assert.equal(options.headers['Mcp-Session-Id'], undefined)
        state.sessions = (state.sessions ?? 0) + 1
        return Response.json({ id, jsonrpc: '2.0', result: { protocolVersion: params.protocolVersion } },
          { headers: { 'Mcp-Session-Id': 'example' + state.sessions } })
      }
      assert.match(options.headers['Mcp-Session-Id'], /^example[1-9]\d*$/)
      state.calls ??= []
      state.calls.push(params.name)
      const reply = state.override?.(params.name, id, params.arguments)
      if (reply) return reply
      const args = params.arguments
      let data
      switch (params.name) {
        case 'getAccessibleAtlassianResources': data = state.sites; break
        case 'listJiraProjects': data = { isLast: true, values: state.projects }; break
        case 'getJiraCurrentUser': data = { accountId: 'fixture' }; break
        case 'searchJiraIssuesUsingJql':
          if (state.denied) return new Response(null, { status: 403 })
          state.jql = args.jql
          data = { issues: [issue], isLast: true }
          break
        case 'listJiraStatuses': data = statuses; break
        case 'getJiraIssue': data = issue; break
        case 'listJiraIssueTransitions': data = { transitions: [{ id: '32', name: '完成', to: statuses[1], fields: {} }] }; break
        case 'transitionJiraIssue':
          state.writes.push(args.transition.id)
          issue.fields.status = statuses[1]
          data = {}
          break
        default: throw Error('非预期工具')
      }
      const result = { content: [{ type: 'text', text: JSON.stringify(data) }] }
      return new Response('data: ' + JSON.stringify({ id, jsonrpc: '2.0', result }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    } catch (error) { state.errors.push(error); throw error }
  })
  const reopen = () => activate({ panels: { handle: (key, fn) => handlers.set(key, fn) }, storage: { get: async () => null, set: async () => assert.fail() },
    secrets: { get: async key => secrets.get(key), set: async (key, value) => {
      if (state.saveError) throw Error('private-fixture')
      if (!state.dropSave) secrets.set(key, value)
    }, delete: async key => secrets.delete(key) },
    host: { call: async () => assert.fail() } })
  reopen()
  const call = (name, data) => handlers.get(name)(data)
  async function begin(projectId = null) {
    const id = randomUUID()
    const start = await call('jira-start', { id, projectId })
    assert.equal(start.ok, true)
    const url = new URL(start.value.url)
    assert.equal(url.origin, auth)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    state.challenge = url.searchParams.get('code_challenge')
    const callback = new URL(url.searchParams.get('redirect_uri'))
    assert.equal(callback.hostname, '127.0.0.1')
    const nonce = url.searchParams.get('state')
    const send = (query = 'state=' + nonce + '&code=example-code', headers = {}) => new Promise((resolve, reject) => {
      const req = request(callback.href + '?' + query, { headers, agent: false }, response => {
        response.setEncoding('utf8')
        response.on('data', part => { state.receipt = part })
        response.on('end', () => resolve(response.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    t.after(() => call('jira-cancel', { id }))
    return { send, nonce, cancel: () => call('jira-cancel', { id }),
      next: (choice, watch, select) => call('jira-next', { id, choice, watch, select }) }
  }
  t.after(() => assert.deepEqual(state.errors, []))
  return { secrets, state, call, begin, reopen }
}

// 只模拟固定的本人工具与完整的搜索响应，空列表和解析失败必须有不同结果。
test('选择项目后兼容本人及首屏封装，保存回读后重开仍同步同一项目', async t => {
  const { begin, state, secrets, call, reopen } = fixture(t)
  state.projects.push({ id: '2', key: 'WEB', name: '示例网页' })
  const row = { key: 'WEB-2', fields: { summary: '示例', status: { name: '完成' }, issuetype: { name: 'Bug' },
    updated: 'v1', assignee: { accountId: 'other', displayName: null } } }
  const asText = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const self = { accountId: 'fixture' }
  const identity = [
    { structuredContent: { data: self } },
    asText({ result: [{ account_id: 'fixture', email: null }] }),
    { structuredContent: { currentUser: self }, ...asText(self) },
    { structuredContent: { result: JSON.stringify(self) } },
    { content: [{ type: 'text', text: 'private-fixture' }] }
  ]
  let stable
  for (const [i, viewer] of identity.entries()) {
    const rows = i % 2 === 0 ? [row] : []
    const sessions = state.sessions ?? 0
    state.override = (name, id, args) => {
      const reply = result => Response.json({ id, jsonrpc: '2.0', result })
      if (name === 'getJiraCurrentUser') {
        assert.deepEqual(args, { cloudId: state.sites[0].id })
        return reply(viewer)
      }
      if (name === 'atlassianUserInfo') {
        assert.deepEqual(args, {})
        return reply(asText({ account_id: 'fixture' }))
      }
      if (name === 'searchJiraIssuesUsingJql') {
        assert.equal(args.cloudId, state.sites[0].id)
        assert.match(args.jql, /^project = "WEB"/)
        const page = { issues: rows, isLast: true }
        return reply(state.sessions === sessions + 1 ? asText({ data: page }) : { structuredContent: { result: page, meta: {} } })
      }
    }
    const flow = await begin()
    await flow.send()
    assert.equal((await flow.next()).value.select, 'project')
    assert.equal(secrets.size, 0)
    const saved = await flow.next('WEB', false, 'project')
    assert.equal(saved.ok, true)
    assert.equal(saved.value.items.length, rows.length)
    stable ??= saved.value.project.id
    assert.equal(saved.value.project.id, stable)
    assert.equal(JSON.parse(secrets.get(slot)).projectId, stable)
    assert.equal(state.sessions, sessions + 1)
    reopen()
    const center = await call('center-list', { refresh: true })
    const synced = center.sources.find(entry => entry.source === 'jira')
    assert.equal(synced.state, 'ready')
    assert.equal(synced.projectId, stable)
    assert.equal(center.rows.length, rows.length)
    secrets.clear()
  }
  assert.equal(state.calls.filter(name => name === 'atlassianUserInfo').length, 1)
  assert.equal(state.exchanges, identity.length)
})

test('本人错误、授权拒绝、歧义和首屏异常均阻止覆盖原连接，诊断只包含结构枚举和布尔值', async t => {
  const { begin, state, secrets } = fixture(t)
  const original = JSON.stringify(legacy)
  secrets.set(slot, original)
  const logs = []
  t.mock.method(console, 'info', (...parts) => logs.push(parts))
  const self = { accountId: 'fixture' }
  const other = { accountId: 'other' }
  const structured = structuredContent => ({ structuredContent })
  const text = value => ({ type: 'text', text: JSON.stringify(value) })
  const cases = [
    [403, 'source-denied'],
    [{ isError: true, ...structured(self) }, 'jira-tool-error'],
    [structured({ data: { error: 'private-fixture', ...self } }), 'jira-tool-error'],
    [structured({ active: false, ...self }), 'jira-viewer-inactive'],
    [structured({ account_status: 'inactive', ...self }), 'jira-viewer-inactive'],
    [structured({ account_status: 'private-fixture', ...self }), 'jira-format'],
    [structured({ data: { statusCode: 403, ...self } }), 'source-denied'],
    [{ content: [] }, 'jira-viewer-empty'],
    [structured({ data: null }), 'jira-viewer-empty'],
    [structured({ accountId: '' }), 'jira-viewer-empty'],
    [structured({ accountId: 'unknown' }), 'jira-format'],
    [structured({ accountId: 'private fixture' }), 'jira-format'],
    [structured({ data: self, result: other }), 'jira-viewer-ambiguous'],
    [structured({ ...self, account_id: 'other' }), 'jira-viewer-ambiguous'],
    [structured([self, other]), 'jira-viewer-ambiguous'],
    [{ ...structured(self), content: [text(other)] }, 'jira-viewer-ambiguous'],
    [{ content: [text(self), text(other)] }, 'jira-viewer-ambiguous'],
    [{ content: [{ type: 'text', text: 'private-fixture' }, text(self), text(other)] }, 'jira-viewer-ambiguous'],
    [{ ...structured({ privateKey: 1 }), content: [text(self)] }, 'jira-viewer-ambiguous'],
    [{ content: [{ type: 'text', text: 'private-fixture' }, text({ error: 'private-fixture' })] }, 'jira-tool-error'],
    [structured({ assignee: other }), 'jira-format', structured({ user: other })],
    [structured({ privateKey: 'private-fixture' }), 'source-denied', 403],
    [{ content: [{ type: 'text', text: 'private-fixture ' + JSON.stringify(other) }] },
      'jira-format', { content: [text({ id: 'private-fixture' })] }],
    [structured(self), 'jira-format', null, structured({ data: [] })],
    [structured(self), 'jira-format', null, structured({ issues: [], isLast: false })],
    [structured(self), 'jira-format', null, structured({ data: { issues: [{ key: 'WEB-1' }] } })],
    [structured(self), 'jira-tool-error', null, structured({ error: 'private-fixture', issues: [] })]
  ]
  for (const [viewer, code, account, search] of cases) {
    state.calls = []
    state.override = (name, id) => {
      const result = { getJiraCurrentUser: viewer, atlassianUserInfo: account, searchJiraIssuesUsingJql: search }[name]
      if (result === 403) return new Response(null, { status: 403 })
      if (result) return Response.json({ id, jsonrpc: '2.0', result })
    }
    const flow = await begin('12')
    await flow.send()
    assert.deepEqual(await flow.next(), { ok: false, stage: search ? 'read' : 'viewer', code })
    assert.equal(state.calls.includes('atlassianUserInfo'), Boolean(account))
    assert.equal(state.calls.includes('searchJiraIssuesUsingJql'), Boolean(search))
    assert.equal(secrets.get(slot), original)
  }
  for (const [tag, stage, shape, ...flags] of logs) {
    if (tag === 'jira-connect') continue
    assert.equal(tag, 'jira-shape')
    assert.match(stage, /^(viewer|account|read)$/)
    assert.match(shape, /^(array|object|empty|scalar|issue)$/)
    assert.ok(flags.every(flag => typeof flag === 'boolean'))
  }
  assert.doesNotMatch(JSON.stringify(logs), /private|fixture|example|other|atlassian.net|https:/)
})

test('已连接后切换项目仍核对本人和首屏，保存回读失败不发布新项目', async t => {
  const { begin, state, call, secrets, reopen } = fixture(t)
  const flow = await begin()
  await flow.send()
  const original = (await flow.next()).value.project.id
  const prior = secrets.get(slot)
  state.projects.push({ id: '2', key: 'WEB', name: '示例网页' })
  const select = () => call('source-select', { provider: 'jira', projectId: original, project: 'WEB' })
  const current = async () => (await call('center-list', { refresh: true })).sources.find(entry => entry.source === 'jira')
  state.override = (name, id) => {
    const reply = data => Response.json({ id, jsonrpc: '2.0', result: { structuredContent: { data } } })
    if (name === 'getJiraCurrentUser') return reply({ account_id: 'fixture', account_status: 'active' })
    if (name === 'searchJiraIssuesUsingJql') return reply({ issues: [] })
  }
  state.dropSave = true
  assert.deepEqual(await select(), { ok: false, code: 'jira-save' })
  assert.equal(secrets.get(slot), prior)
  assert.equal((await current()).projectId, original)
  state.dropSave = false
  const result = await select()
  assert.equal(result.ok, true)
  assert.notEqual(result.value.project.id, original)
  reopen()
  assert.equal((await current()).projectId, result.value.project.id)
  assert.equal(state.exchanges, 1)
})

test('手动授权、严格回调、唯一项目自动选择、状态筛选与验证写入', async t => {
  const { begin, call, state, secrets } = fixture(t)
  assert.equal(state.events.length, 0)
  const flow = await begin()
  assert.equal(await flow.send('state=bad&code=example-code'), 400)
  assert.equal(await flow.send('state=' + flow.nonce + '&code=a&code=b'), 400)
  assert.equal(await flow.send(undefined, { Host: 'example.invalid' }), 400)
  assert.equal((await flow.next()).value.wait, true)
  assert.equal(await flow.send(), 200)
  const result = await flow.next()
  assert.equal(result.value.project.name, 'APP')
  assert.doesNotMatch(JSON.stringify(result), /example-access|example-renew/)
  assert.equal((await flow.next()).code, 'jira-cancelled')
  const ref = { provider: 'jira', projectId: result.value.project.id, id: '24' }
  assert.equal((await call('source-items', { ...ref, all: true, statuses: ['1'] })).ok, true)
  assert.match(state.jql, /status IN \(1\)/)
  assert.equal((await call('source-statuses', ref)).value.length, 2)
  const task = (await call('source-item', ref)).value
  assert.equal((await call('source-update', { ...ref, field: 'status', value: '32', expected: task.editVersion })).value.status, '完成')
  assert.deepEqual(state.writes, ['32'])
  assert.equal(secrets.size, 1)
})

test('取消、拒绝、越权选择和首屏失败保留原 Token，多站点多项目由用户选择', async t => {
  const { begin, state, secrets } = fixture(t)
  const old = JSON.stringify(legacy)
  secrets.set(slot, old)
  const cancelled = await begin('12')
  await cancelled.cancel()
  assert.equal((await cancelled.next()).code, 'jira-cancelled')
  const denied = await begin('12')
  await denied.send('state=' + denied.nonce + '&error=access_denied')
  assert.equal((await denied.next()).code, 'jira-cancelled')
  state.sites.push({ id: randomUUID(), url: 'https://other.atlassian.net' }, { id: randomUUID(), url: 'https://other.atlassian.net.invalid' })
  state.projects.push({ key: 'WEB', id: '2', name: '网页' })
  const wrong = await begin('12')
  await wrong.send()
  assert.equal((await wrong.next()).value.choices.length, 2)
  assert.equal((await wrong.next(randomUUID())).code, 'source-invalid')
  for (const denied of [true, false]) {
    state.denied = denied
    const login = await begin('12')
    await login.send()
    const sites = (await login.next()).value
    assert.equal(sites.select, 'site')
    const projects = (await login.next(sites.choices[0].id)).value
    assert.equal(projects.select, 'project')
    assert.equal(projects.choices.length, 2)
    assert.equal(secrets.get(slot), old)
    const result = await login.next('APP')
    if (denied) assert.equal(result.code, 'source-denied')
    else assert.equal(result.value.project.browser, true)
  }
})

test('并发静默轮换、只读权限、失效不弹窗、断开后不复活', async t => {
  const { begin, call, state, secrets } = fixture(t)
  state.readOnly = true
  const login = await begin()
  await login.send()
  const ref = { provider: 'jira', projectId: (await login.next()).value.project.id, id: '24', all: true }
  const expire = () => {
    const saved = JSON.parse(secrets.get(slot))
    saved.oauth.expires = 1
    secrets.set(slot, JSON.stringify(saved))
  }
  expire()
  const list = () => call('source-items', ref)
  assert.ok((await Promise.all([list(), list(), list()])).every(result => result.ok))
  assert.equal(state.refresh, 1)
  assert.equal(JSON.parse(secrets.get(slot)).oauth.refresh, 'example-renew-1')
  assert.equal((await call('source-update', { ...ref, field: 'status', value: '32', expected: '1' })).code, 'source-readonly')
  assert.deepEqual(state.writes, [])
  expire()
  state.expired = true
  assert.equal((await list()).code, 'jira-reconnect')
  assert.equal((await list()).code, 'jira-reconnect')
  assert.equal(state.refresh, 2)
  assert.equal(state.starts, 1)
  assert.equal((await call('source-disconnect', ref)).ok, true)
  assert.equal(secrets.size, 0)
})

test('断开连接等待在途轮换，旧回执不会重新写回密钥', async t => {
  const { begin, call, state, secrets } = fixture(t)
  const login = await begin()
  await login.send()
  const ref = { provider: 'jira', projectId: (await login.next()).value.project.id }
  const saved = JSON.parse(secrets.get(slot))
  saved.oauth.expires = 1
  secrets.set(slot, JSON.stringify(saved))
  state.gate = Promise.withResolvers()
  const read = call('source-items', { ...ref, all: true })
  await setImmediate()
  const remove = call('source-disconnect', ref)
  state.gate.resolve()
  await read
  assert.equal((await remove).ok, true)
  assert.equal(secrets.size, 0)
})

test('编辑器必须点击连接才打开官方授权页，切换页签取消未完成的授权', async t => {
  const { get, window, requests } = await setup({ handlers: {
    connection: () => ({ account: null }), 'source-config': () => ({ ok: true, value: null }),
    'jira-start': () => ({ ok: true, value: { url: auth + '/authorize?example' } }),
    'jira-next': () => ({ ok: true, value: { select: 'project', choices: [{ name: '示例', id: 'APP' }] } }),
    'jira-cancel': () => ({ ok: true, value: true })
  } })
  t.after(() => window.happyDOM.close())
  let count = 0
  globalThis.orca.shell = { openExternal: async url => { assert.equal(url, auth + '/authorize?example'); count++ } }
  get('#tab-jira').click()
  await setImmediate()
  assert.equal(count, 0)
  get('#jira-connect').click()
  await setImmediate()
  assert.equal(count, 1)
  assert.equal(get('#jira-choice').hidden, false)
  get('#tab-github').click()
  await setImmediate()
  assert.equal(requests.filter(row => row.name === 'jira-cancel').length, 1)
})

/** 让回环回执和内存网络队列跑完，整个过程中不触发面板轮询。 */
test('浏览器回调直接推进验证，失焦不丢失结果，单次授权只初始化一次', async t => {
  const { begin, state, secrets } = fixture(t)
  const flow = await begin()
  assert.equal(await flow.send(), 200)
  await setImmediate()
  assert.equal(state.exchanges, 1)
  assert.match(state.receipt, /尚未连接|待验证/)
  assert.equal(secrets.has(slot), true)
  assert.equal(state.sessions, 1)
  assert.deepEqual(state.calls, ['getAccessibleAtlassianResources', 'listJiraProjects', 'getJiraCurrentUser', 'searchJiraIssuesUsingJql'])
  assert.equal((await flow.next()).ok, true)
})

test('重复轮询共享换码，取消后迟到的令牌不再触发站点发现', async t => {
  const { begin, state, secrets } = fixture(t)
  state.exchangeGate = Promise.withResolvers()
  const flow = await begin()
  await flow.send()
  const first = flow.next()
  const second = flow.next()
  const progress = await flow.next(undefined, true)
  await flow.cancel()
  state.exchangeGate.resolve()
  assert.equal(progress.value?.stage, 'exchange')
  assert.equal(state.exchanges, 1)
  for (const result of await Promise.all([first, second])) assert.equal(result.code, 'jira-cancelled')
  assert.equal(state.sessions, undefined)
  assert.equal(secrets.size, 0)
})

/** 模拟结构化对象、单条文本和混合的流式传输，不假定真实租户使用特定包装。 */
test('站点和项目兼容单条、数组、结构化集合，空工单仍验证成功', async t => {
  const { begin, state, secrets } = fixture(t)
  for (const shape of ['single', 'wrapped', 'values']) {
    state.override = (name, id) => {
      const site = { cloudId: state.sites[0].id, url: state.sites[0].url }
      const project = { ...state.projects[0], id: 1 }
      const text = row => ({ content: [{ type: 'text', text: JSON.stringify(row) }] })
      const data = (key, row) => shape === 'single' ? text(row) :
        { structuredContent: { [shape === 'wrapped' ? key : 'values']: [row] } }
      const result = name === 'getAccessibleAtlassianResources' ? data('resources', site)
        : name === 'listJiraProjects' ? data('projects', project)
        : name === 'getJiraCurrentUser' ? { structuredContent: { accountId: 'fixture' } }
        : { structuredContent: { issues: [], isLast: true } }
      return Response.json({ id, jsonrpc: '2.0', result })
    }
    const flow = await begin()
    await flow.send()
    const result = await flow.next()
    assert.deepEqual(result.value.items, [])
    assert.equal(result.value.project.browser, true)
    secrets.clear()
  }
})

test('站点与项目选择在重读和重复提交后保持，回执可恢复且不会再次换码', async t => {
  const { begin, state, secrets } = fixture(t)
  state.sites.push({ id: randomUUID(), url: 'https://other.atlassian.net' })
  state.projects.push({ id: '2', key: 'WEB', name: '示例网页' })
  const flow = await begin()
  await flow.send()
  const sites = await flow.next()
  assert.equal(sites.value.select, 'site')
  assert.deepEqual(await flow.next(undefined, true), sites)
  const projects = await flow.next(state.sites[0].id, false, 'site')
  assert.equal(projects.value.select, 'project')
  assert.deepEqual(await flow.next(state.sites[0].id, true, 'site'), projects)
  assert.equal(secrets.size, 0)
  // 模拟切换到第二个项目，保持首屏工单与实际选择一致。
  state.override = (name, id) => name === 'searchJiraIssuesUsingJql'
    ? Response.json({ id, jsonrpc: '2.0', result: { structuredContent: { issues: [], isLast: true } } }) : undefined
  await flow.next('WEB', true, 'project')
  await setImmediate()
  const saved = await flow.next(undefined, true)
  assert.equal(saved.value.project.name, 'WEB')
  assert.deepEqual(await flow.next('WEB', true, 'project'), saved)
  assert.equal(state.exchanges, 1)
  assert.equal(state.sessions, 1)
  assert.equal(state.calls.length, 4)
})

test('会话 404 重新发现一次，读请求恢复且写请求绝不重放', async t => {
  const { begin, state, call } = fixture(t)
  const missing = () => new Response(null, { status: 404 })
  state.override = name => name === 'listJiraProjects' && state.sessions === 1 ? missing() : undefined
  const flow = await begin()
  await flow.send()
  const saved = await flow.next()
  assert.equal(state.sessions, 2)
  assert.equal(state.exchanges, 1)
  assert.deepEqual(state.calls.slice(0, 4), ['getAccessibleAtlassianResources', 'listJiraProjects',
    'getAccessibleAtlassianResources', 'listJiraProjects'])
  const ref = { provider: 'jira', projectId: saved.value.project.id, id: '24' }
  const item = (await call('source-item', ref)).value
  state.override = name => name === 'transitionJiraIssue' ? missing() : undefined
  const edited = await call('source-update', { ...ref, field: 'status', value: '32', expected: item.editVersion })
  assert.equal(edited.code, 'source-unconfirmed')
  assert.equal(state.calls.filter(name => name === 'transitionJiraIssue').length, 1)
})

test('换码、授权范围、发现、协议、身份、读取和密钥错误返回固定阶段，保留旧令牌', async t => {
  const { begin, state, secrets } = fixture(t)
  const original = JSON.stringify(legacy)
  secrets.set(slot, original)
  const logs = []
  t.mock.method(console, 'info', (...parts) => logs.push(parts))
  const empty = id => Response.json({ id, jsonrpc: '2.0', result: { content: [{ type: 'text', text: '[]' }] } })
  const malformed = id => Response.json({ id, jsonrpc: '2.0', result: { content: [{ type: 'text', text: 'private-fixture' }] } })
  const invalid = id => Response.json({ id, jsonrpc: '2.0', error: { code: -32602, message: 'private-fixture' } })
  const failure = (tool, response) => ({ override: (name, id) => name === tool ? response(id) : undefined })
  const cases = [
    [{ tokenStatus: 400 }, 'exchange', 'jira-token'],
    [{ noRefresh: true }, 'exchange', 'jira-format'],
    [{ granted: 'read:jira:agent-interface' }, 'exchange', 'jira-scope'],
    [failure('getAccessibleAtlassianResources', empty), 'sites', 'jira-no-sites'],
    [failure('getAccessibleAtlassianResources', () => new Response(null, { status: 403 })), 'sites', 'source-denied'],
    [failure('listJiraProjects', empty), 'projects', 'jira-no-projects'],
    [failure('listJiraProjects', invalid), 'projects', 'jira-tool-error'],
    [failure('listJiraProjects', () => new Response(null, { status: 404 })), 'projects', 'jira-session'],
    [{ override: (name, id) => ['getJiraCurrentUser', 'atlassianUserInfo'].includes(name) ? malformed(id) : undefined }, 'viewer', 'jira-format'],
    [failure('searchJiraIssuesUsingJql', () => new Response(null, { status: 429 })), 'read', 'source-limit'],
    [{ denied: true }, 'read', 'source-denied'],
    [{ saveError: true }, 'save', 'jira-save'],
    [{ dropSave: true }, 'save', 'jira-save']
  ]
  for (const [settings, stage, code] of cases) {
    Object.assign(state, settings)
    const flow = await begin('12')
    await flow.send()
    assert.deepEqual(await flow.next(), { ok: false, stage, code })
    assert.equal(secrets.get(slot), original)
    for (const key of Object.keys(settings)) delete state[key]
  }
  assert.deepEqual(logs.filter(([tag]) => tag === 'jira-connect'), cases.map(([, stage, code]) => ['jira-connect', stage, code]))
  assert.deepEqual(logs.filter(([tag]) => tag === 'jira-shape').map(parts => parts.slice(0, 3)),
    [['jira-shape', 'viewer', 'empty'], ['jira-shape', 'account', 'empty']])
  assert.doesNotMatch(JSON.stringify(logs), /private-fixture|example|atlassian.net|https:/)
})

test('授权超时释放回调与登录锁，延迟选择不能提交', async t => {
  const { begin, state, secrets } = fixture(t)
  // 只捕获业务超时，网络和回环端口仍使用真实事件队列。
  const schedule = globalThis.setTimeout
  let expire
  t.mock.method(globalThis, 'setTimeout', (handler, delay, ...rest) => {
    if (delay === 300000) expire = handler
    return schedule(handler, delay, ...rest)
  })
  const first = await begin()
  expire()
  assert.deepEqual(await first.next(), { ok: false, stage: 'callback', code: 'jira-timeout' })
  state.projects.push({ id: '2', key: 'WEB', name: '示例网页' })
  const second = await begin()
  await second.send()
  assert.equal((await second.next()).value.select, 'project')
  expire()
  assert.deepEqual(await second.next('WEB'), { ok: false, stage: 'project', code: 'jira-timeout' })
  assert.equal(secrets.size, 0)
})

test('连接回读成功后才发布快照，刷新失败保留已保存的连接和准确原因', async t => {
  const { begin, call, state, secrets } = fixture(t)
  const snapshot = async () => (await call('center-list', { refresh: true })).sources.find(row => row.source === 'jira')
  assert.equal((await snapshot()).state, 'disconnected')
  const flow = await begin()
  await flow.send()
  assert.equal((await flow.next()).ok, true)
  const ready = await snapshot()
  assert.equal(ready.state, 'ready')
  state.denied = true
  const blocked = await snapshot()
  assert.equal(blocked.state, 'offline')
  assert.equal(blocked.authError, 'source-denied')
  assert.equal(blocked.projectId, ready.projectId)
  assert.equal(blocked.project, ready.project)
  assert.equal(secrets.has(slot), true)
  state.override = name => name === 'searchJiraIssuesUsingJql' ? new Response(null, { status: 401 }) : undefined
  assert.equal((await snapshot()).authError, 'jira-reconnect')
  assert.equal((await call('source-disconnect', { provider: 'jira', projectId: ready.projectId })).ok, true)
  assert.equal((await snapshot()).state, 'disconnected')
  assert.equal(secrets.has(slot), false)
})

/** 只模拟工具结果外层和具备 Jira 权限的虚构资源。不能用返回的项目名或标识推断授权。 */
test('站点发现能读取完整 JSON 文本及结构化集合，排除非 Jira 资源，逐页选择项目', async t => {
  const { begin, state, secrets } = fixture(t)
  const resource = { cloudId: state.sites[0].id, url: state.sites[0].url, products: [{ id: 'jira', access: 'read-write' }] }
  const resources = [resource, { cloudId: randomUUID(), url: 'https://other.atlassian.net', products: [{ id: 'confluence' }] }]
  for (const result of [
    { structuredContent: { resources } },
    { structuredContent: {}, content: [{ type: 'text', text: JSON.stringify({ resources }) }] },
    { content: [{ type: 'text', text: JSON.stringify(JSON.stringify({ resources })) }] },
    { content: [{ type: 'text', text: '\u0060\u0060\u0060json\n' + JSON.stringify({ resources }) + '\n\u0060\u0060\u0060' }] },
    { content: [{ type: 'text', text: JSON.stringify({ data: { resources } }) }, { type: 'resource_link' }] }
  ]) {
    const offsets = []
    state.override = (name, id, args) => {
      if (name === 'getAccessibleAtlassianResources') return Response.json({ jsonrpc: '2.0', id, result })
      if (name !== 'listJiraProjects') return
      assert.equal(args.cloudId, resource.cloudId)
      assert.equal(args.maxResults, 50)
      offsets.push(args.startAt)
      const values = args.startAt ? [{ id: 2, key: 'WEB', name: '示例网页' }] : state.projects
      return Response.json({ jsonrpc: '2.0', id, result: { structuredContent: { data: { startAt: args.startAt, total: 2, values } } } })
    }
    const flow = await begin()
    await flow.send()
    const options = (await flow.next()).value
    assert.equal(options.select, 'project')
    assert.equal(options.choices.length, 2)
    assert.deepEqual(offsets, [0, 1])
    assert.equal(secrets.size, 0)
    await flow.cancel()
  }
})

test('站点返回格式无法识别时原授权仍可指定云站点，所有工具仅使用校验过的绑定', async t => {
  const { begin, state, secrets, call } = fixture(t)
  const logs = []
  t.mock.method(console, 'info', (...parts) => logs.push(parts))
  state.override = (name, id, args) => {
    if (name === 'getAccessibleAtlassianResources') return Response.json({ jsonrpc: '2.0', id,
      result: { content: [{ type: 'text', text: 'private-fixture' }] } })
    assert.equal(args.cloudId, 'https://example.atlassian.net')
  }
  const flow = await begin()
  await flow.send()
  assert.deepEqual((await flow.next()).value, { select: 'domain' })
  assert.equal(secrets.size, 0)
  for (const url of ['https://example.atlassian.net.invalid', 'http://example.atlassian.net', 'https://example.atlassian.net/?q=x']) {
    assert.equal((await flow.next(url, false, 'domain')).value.invalid, true)
  }
  assert.equal(state.calls.length, 1)
  const result = await flow.next('https://example.atlassian.net/', false, 'domain')
  assert.equal(result.value.project.browser, true)
  assert.equal(state.exchanges, 1)
  const saved = JSON.parse(secrets.get(slot))
  const input = { provider: 'jira', projectId: saved.projectId }
  assert.equal((await call('source-projects', input)).value.length, 1)
  assert.equal((await call('center-list', { refresh: true })).sources.find(row => row.source === 'jira').state, 'ready')
  assert.equal(state.calls.filter(name => name === 'getAccessibleAtlassianResources').length, 1)
  assert.doesNotMatch(JSON.stringify(logs), /private-fixture|example|atlassian.net|https:/)
  // 篡改站点名不能让已保存的授权改绑到其他地址。
  const count = state.calls.length
  secrets.set(slot, JSON.stringify({ ...saved, site: 'other.atlassian.net' }))
  assert.equal((await call('source-projects', input)).ok, false)
  assert.equal(state.calls.length, count)
})

test('明确无 Jira 访问权限、站点编号冲突和空项目不能通过填写站点继续', async t => {
  const { begin, state, secrets } = fixture(t)
  const original = state.sites[0]
  for (const [sites, code] of [
    [[{ ...original, products: [{ id: 'jira', access: 'none' }] }], 'jira-no-sites'],
    [[{ ...original, cloudId: randomUUID() }], 'jira-format'],
    [[original], 'jira-no-projects']
  ]) {
    state.sites = sites
    state.projects = []
    const flow = await begin()
    await flow.send()
    assert.equal((await flow.next()).code, code)
    assert.equal((await flow.next('example.atlassian.net', false, 'domain')).ok, false)
    assert.equal(secrets.size, 0)
  }
})

test('已保存的站点编号若改绑新域名则停止，恢复后能复用同一连接', async t => {
  const { begin, state, call } = fixture(t)
  const flow = await begin()
  await flow.send()
  const saved = await flow.next()
  const input = { provider: 'jira', projectId: saved.value.project.id }
  state.sites[0].url = 'https://other.atlassian.net'
  assert.equal((await call('source-projects', input)).code, 'source-stale')
  assert.equal(state.calls.at(-1), 'getAccessibleAtlassianResources')
  state.sites[0].url = 'https://example.atlassian.net'
  assert.equal((await call('source-projects', input)).value.length, 1)
  assert.equal(state.exchanges, 1)
})

test('已知域名仍由 MCP 核验权限，拒绝读取或无项目不会覆盖原配置', async t => {
  const { begin, state, secrets } = fixture(t)
  const original = JSON.stringify(legacy)
  secrets.set(slot, original)
  for (const rejected of [true, false]) {
    state.override = (name, id) => {
      if (name === 'getAccessibleAtlassianResources') return Response.json({ jsonrpc: '2.0', id, result: {
        structuredContent: { resources: [{ unexpected: true }] } } })
      if (name === 'listJiraProjects' && rejected) return new Response(null, { status: 403 })
    }
    state.projects = []
    const flow = await begin('12')
    await flow.send()
    assert.equal((await flow.next()).value.select, 'domain')
    const result = await flow.next('example.atlassian.net', false, 'domain')
    assert.equal(result.stage, 'projects')
    assert.equal(result.code, rejected ? 'source-denied' : 'jira-no-projects')
    assert.equal(secrets.get(slot), original)
  }
})
