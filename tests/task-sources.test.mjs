import assert from 'node:assert/strict'
import processes from 'node:child_process'
import { test } from 'node:test'
import { z } from 'zod'
import activate from '../worker.mjs'

// 只用虚构响应和内存凭据运行完整 worker，禁止访问外部项目、真实认证或真实工作区。
function fixture(t, respond) {
  const handlers = new Map()
  const secrets = new Map()
  const storage = new Map()
  const requests = []
  const created = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options })
    return respond(url, options)
  })
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    secrets: { get: async key => secrets.get(key), set: async (key, value) => secrets.set(key, value),
      delete: async key => secrets.delete(key) },
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
    host: { async call(method, payload) {
      // 模拟当前工作区反查，空 TAPD 连接不得屏蔽独立的 GitHub 记录。
      if (method === 'storage.keys') return { keys: [...storage.keys()] }
      if (method === 'project.list') return { projects: [{ id: 'repo', kind: 'git', name: 'sample', hostId: 'ssh:example' }] }
      if (method === 'workspace.create') {
        created.push(payload)
        return { workspaceId: 'created' }
      }
      if (method === 'workspace.list') return { workspaces: [{ id: 'created', name: 'example' }], truncated: false }
      throw new Error('非预期的宿主操作')
    } }
  })
  const call = async (name, data) => z.json().parse(await handlers.get(name)(data))
  return { call, secrets, storage, requests, created }
}

const github = { provider: 'github', repository: 'https://github.com/example/mobile/', token: '' }
const jira = { provider: 'jira', site: 'https://example.atlassian.net/', project: 'app',
  email: 'sample@example.invalid', scoped: true, token: 'fixture-value' }
const issue = { number: 24, title: '示例缺陷', state: 'open', updated_at: '2026-01-01', labels: [{ name: 'bug' }], body: '示例正文' }
const repo = { id: 42, full_name: 'example/mobile' }

// 直接替换函数及其自定义 promisify 实现，确保测试绝不启动真实 gh 或读取本机凭据。
function mockGithubCli(t) {
  const original = processes.execFile
  const cli = { calls: 0, failure: '', value: 'fixture-first' }
  t.after(() => { processes.execFile = original })
  processes.execFile = (file, args, options, done) => {
    cli.calls++
    assert.ok(['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].includes(file))
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
    assert.equal(options.shell, false)
    assert.equal(options.cwd, '/')
    assert.ok(!('GH_TOKEN' in options.env || 'GITHUB_TOKEN' in options.env))
    if (cli.failure) return done(Object.assign(new Error(cli.value), { code: cli.failure }))
    done(null, { stdout: cli.value + '\n' })
  }
  return cli
}

// 同账号允许更新凭据；其他账号不能借旧工单的版本号发起写入。
test('GitHub CLI 复用当前登录，刷新凭据不落盘，切换账号后拦截修改', async t => {
  const cli = mockGithubCli(t)
  let owner = 42
  const { call, requests, secrets, storage } = fixture(t, url => {
    if (url.pathname === '/user') return Response.json({ id: owner })
    if (url.pathname === '/repos/example/mobile') return Response.json(repo)
    return Response.json(url.pathname.endsWith('/issues') ? [issue] : issue)
  })
  const saved = await call('source-connect', { ...github, cli: true })
  assert.equal(saved.ok, true)
  assert.equal(cli.calls, 1)
  assert.ok(requests.every(row => row.options.headers.Authorization === 'Bearer ' + cli.value))
  const ref = { provider: 'github', projectId: saved.value.project.id, id: '24' }
  const config = await call('source-config', ref)
  assert.deepEqual(config.value, { id: ref.projectId, name: repo.full_name, cli: true })
  assert.equal(JSON.parse(secrets.get('task-source-github')).token, '')
  assert.ok(!JSON.stringify([saved, config, ...secrets, ...storage]).includes(cli.value))
  cli.value = 'fixture-refreshed'
  const detail = await call('source-item', ref)
  assert.equal(detail.value.canEdit, true)
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer ' + cli.value)
  owner++
  const change = { ...ref, field: 'status', expected: detail.value.editVersion, value: 'closed' }
  assert.equal((await call('source-update', change)).code, 'source-cli-changed')
  assert.equal(requests.at(-1).url.pathname, '/user')
  assert.ok(requests.every(row => row.options.method === 'GET'))
  // 退出后不能匿名重试，仍允许用户从设置断开连接。
  cli.failure = 'EACCES'
  const count = requests.length
  assert.deepEqual(await call('source-items', { ...ref, all: true }), { ok: false, code: 'source-cli-login' })
  assert.equal(requests.length, count)
  assert.equal((await call('source-disconnect', ref)).ok, true)
})

// 输入冲突与命令缺失均应在发出网络请求前失败，保留现有配置。
test('GitHub CLI 未安装或混用令牌时不发请求', async t => {
  const cli = mockGithubCli(t)
  const { call, requests, secrets } = fixture(t, () => Response.json({}))
  cli.failure = 'ENOENT'
  assert.equal((await call('source-connect', { ...github, cli: true, token: 'fixture' })).code, 'source-invalid')
  assert.equal(cli.calls, 0)
  assert.equal((await call('source-connect', { ...github, cli: true })).code, 'source-cli-missing')
  assert.equal(cli.calls, 3)
  assert.equal(requests.length, 0)
  assert.equal(secrets.size, 0)
})

test('GitHub 公开仓库无需凭据，列表排除 PR，分页不向响应里的外站发送请求', async t => {
  const { call, requests } = fixture(t, url => {
    if (url.pathname === '/repos/example/mobile') return Response.json(repo)
    if (url.pathname.endsWith('/24')) return Response.json(issue)
    return Response.json([issue, { ...issue, number: 25, pull_request: {} }], {
      headers: { Link: '<https://other.invalid/issues?page=2>; rel="next"' }
    })
  })
  const connection = await call('source-connect', github)
  assert.equal(connection.ok, true)
  const { project, items, cursor } = connection.value
  assert.equal(project.name, 'example/mobile')
  assert.equal(items.length, 1)
  assert.ok(items[0].isBug && !items[0].description)
  assert.equal(cursor, '2')
  const current = { provider: 'github', projectId: project.id }
  await call('source-items', { ...current, all: true, cursor })
  const detail = await call('source-item', { ...current, id: '24' })
  assert.equal(detail.value.description, issue.body)
  assert.equal(detail.value.url, 'https://github.com/example/mobile/issues/24')
  assert.equal(requests[2].url.searchParams.get('page'), '2')
  assert.equal(requests[2].url.searchParams.get('state'), 'all')
  assert.ok(requests.every(({ url, options }) => url.origin === 'https://api.github.com' &&
    !options.headers.Authorization && options.method === 'GET' && options.redirect === 'error'))
})

test('Jira 独立验证云站点和凭据，按项目加载，保留 Key 和正文，错误连接不能覆盖已保存配置', async t => {
  const cloud = '00000000-0000-4000-8000-000000000001'
  const item = { key: 'APP-24', fields: { summary: '示例', issuetype: { name: 'Bug' }, status: { name: '待办' },
    updated: '2026-01-01', description: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: '步骤一' }, { type: 'hardBreak' }, { type: 'text', text: '步骤二' }
    ] }] } } }
  let denied = false
  const { call, requests, secrets } = fixture(t, url => {
    if (url.pathname === '/_edge/tenant_info') return Response.json({ cloudId: cloud })
    if (denied) return new Response('敏感回执', { status: 401 })
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'example-account' })
    if (url.pathname.endsWith('/project/APP')) return Response.json({ id: '11', key: 'APP' })
    if (url.pathname.endsWith('/issue/APP-24')) return Response.json(item)
    return Response.json({ issues: [item], nextPageToken: 'next-example' })
  })
  const connection = await call('source-connect', jira)
  assert.equal(connection.ok, true)
  const { project, cursor, items } = connection.value
  assert.equal(items[0].key, 'APP-24')
  const current = { provider: 'jira', projectId: project.id }
  const result = await call('source-item', { ...current, id: '24' })
  assert.equal(result.value.description, '步骤一\n步骤二')
  assert.equal(result.value.url, 'https://example.atlassian.net/browse/APP-24')
  await call('source-items', { ...current, all: true, cursor })
  assert.equal(requests[0].options.headers.Authorization, undefined)
  assert.ok(requests.slice(1).every(({ url, options }) => url.href.startsWith('https://api.atlassian.com/ex/jira/' + cloud + '/') &&
    options.headers.Authorization.startsWith('Basic ') && options.redirect === 'error'))
  assert.match(requests[3].url.searchParams.get('jql'), /statusCategory != Done/)
  assert.equal(requests.at(-1).url.searchParams.get('nextPageToken'), cursor)
  const stored = [...secrets]
  denied = true
  assert.deepEqual(await call('source-connect', { ...jira, token: 'changed' }), { ok: false, code: 'source-auth' })
  assert.deepEqual([...secrets], stored)
  const loaded = await call('source-config', current)
  assert.deepEqual(loaded.value, project)
  assert.ok(!JSON.stringify(loaded).includes(jira.token) && !JSON.stringify(loaded).includes(jira.email))
})

test('拒绝任意外站、路径逃逸和无效项目标识，不发请求、不写密钥', async t => {
  const { call, requests, secrets } = fixture(t, () => Response.json({}))
  for (const data of [{ ...github, repository: 'example/..' }, { ...github, repository: 'https://other.invalid/sample' },
    { ...jira, site: 'example.atlassian.net.other.invalid' }, { ...jira, site: 'example.atlassian.net@other.invalid' },
    { ...jira, project: 'APP" OR true' }]) {
    assert.equal((await call('source-connect', data)).code, 'source-invalid')
  }
  assert.equal(requests.length, 0)
  assert.equal(secrets.size, 0)
})

test('未连接 TAPD 时可独立建区并找回关联，断开 GitHub 后旧卡片不能重复创建', async t => {
  const { call, created, storage, requests } = fixture(t, url => Response.json(
    url.pathname === '/user' ? { id: 7 } : url.pathname.endsWith('/issues') ? [issue] : repo
  ))
  const result = await call('source-connect', { ...github, token: 'example-access' })
  const projectId = result.value.project.id
  assert.equal((await call('source-connect', { ...github, onlyIfMissing: true })).code, 'source-stale')
  assert.ok(requests.every(({ options }) => options.headers.Authorization === 'Bearer example-access'))
  const ref = { kind: 'github', id: '24', projectId }
  const start = { ...ref, hostId: 'ssh:example', destination: 'repo', prompt: '示例任务', previousAttempt: null }
  const first = await call('start-workspace', start)
  assert.equal(first.value.attempt.stage, 'unsupported')
  assert.equal((await call('start-workspace', start)).code, 'workspace-stale')
  assert.equal(created[0].name, 'github-' + projectId + '-24')
  assert.equal((await call('workspaces', ref))[0].id, 'created')
  assert.deepEqual(await call('workspace-ticket', { workspaceId: 'created' }), ref)
  assert.deepEqual(await call('workspaces', { ...ref, kind: 'jira' }), [])
  assert.ok(!JSON.stringify([...storage]).includes('example-access'))
  assert.ok((await call('source-disconnect', { provider: 'github', projectId })).ok)
  assert.equal(await call('workspace-ticket', { workspaceId: 'created' }), null)
  assert.equal((await call('start-workspace', start)).ok, false)
  assert.equal(created.length, 1)
})

// 同一个 404 在仓库验证、首屏和单条任务上有不同含义，失败不能覆盖已验证的连接。
test('GitHub 按登录状态和读取阶段提示权限问题，单条任务仍可报告不存在', async t => {
  let denied = ''
  const { call, secrets } = fixture(t, url => {
    if (url.pathname === denied) return new Response(null, { status: denied.endsWith('/issues') ? 403 : 404 })
    if (url.pathname === '/user') return Response.json({ id: 42 })
    if (url.pathname.endsWith('/issues')) return Response.json([])
    return Response.json(repo)
  })
  const authenticated = { ...github, token: 'example-access' }
  const saved = await call('source-connect', authenticated)
  const before = [...secrets]
  denied = '/repos/example/mobile'
  assert.deepEqual(await call('source-connect', github), { ok: false, code: 'source-github-anonymous' })
  assert.deepEqual(await call('source-connect', authenticated), { ok: false, code: 'source-github-access' })
  denied += '/issues'
  assert.deepEqual(await call('source-connect', authenticated), { ok: false, code: 'source-github-issues' })
  assert.deepEqual([...secrets], before)
  denied += '/24'
  const ref = { provider: 'github', projectId: saved.value.project.id, id: '24' }
  assert.deepEqual(await call('source-item', ref), { ok: false, code: 'source-missing' })
})

test('GitHub 的匿名限流与无权限分开提示，不存入未验证配置', async t => {
  // 两类错误均为 403，只有剩余配额明确为零时提示限流。
  const { call, secrets } = fixture(t, () => new Response('', {
    status: 403, headers: { 'x-ratelimit-remaining': '0' }
  }))
  assert.deepEqual(await call('source-connect', github), { ok: false, code: 'source-github-limit' })
  assert.equal(secrets.size, 0)
})

test('GitHub 多选状态和单字段更新保留其余负责人，过期或未确认的操作不会自动再发', async t => {
  let item = { ...issue, assignees: [{ login: 'sample-a' }, { login: 'sample-b' }] }
  const writes = []
  const { call, requests } = fixture(t, (url, options) => {
    if (url.pathname === '/repos/example/mobile') return Response.json(repo)
    if (url.pathname === '/user') return Response.json({ id: 42 })
    if (url.pathname.endsWith('/issues')) return Response.json([item])
    if (url.pathname.endsWith('/assignees/sample-c')) return new Response(null, { status: 204 })
    if (url.pathname.endsWith('/assignees')) return Response.json([{ login: 'sample-c' }])
    if (options.method === 'PATCH') {
      const payload = JSON.parse(options.body)
      writes.push(payload)
      if (payload.assignees) item = { ...item, assignees: payload.assignees.map(login => ({ login })) }
      if (payload.state === 'closed') item = { ...item, state: 'closed' }
    }
    return Response.json(item)
  })
  const connected = await call('source-connect', { ...github, token: 'example' })
  const ref = { provider: 'github', projectId: connected.value.project.id, id: '24' }
  await call('source-items', { ...ref, all: false, statuses: ['open', 'closed'] })
  assert.equal(requests.at(-1).url.searchParams.get('state'), 'all')
  await call('source-items', { ...ref, all: false, statuses: ['closed'] })
  assert.equal(requests.at(-1).url.searchParams.get('state'), 'closed')
  assert.equal((await call('source-members', ref)).value.items[0].nick, 'sample-c')
  const expected = (await call('source-item', ref)).value.editVersion
  const assign = { ...ref, expected, field: 'assignee', value: 'sample-c' }
  assert.equal((await call('source-update', assign)).code, 'source-invalid')
  const saved = await call('source-update', { ...assign, replace: 'sample-b' })
  assert.equal(saved.value.assignee, 'sample-a, sample-c')
  assert.equal((await call('source-update', assign)).code, 'conflict')
  const change = { ...ref, expected: saved.value.editVersion, field: 'status', value: 'closed' }
  const closed = await call('source-update', change)
  assert.equal(closed.value.status, '已关闭')
  const unknown = await call('source-update', { ...change, expected: closed.value.editVersion, value: 'open' })
  assert.equal(unknown.code, 'source-unconfirmed')
  assert.deepEqual(writes, [{ assignees: ['sample-a', 'sample-c'] }, { state: 'closed' }, { state: 'open' }])
})

test('Jira 项目切换保留原工作区，数字状态多选与流转编号分离，转交只用可分配成员', async t => {
  const writes = []
  const statuses = [{ id: '11', name: '待办' }, { id: '12', name: '完成' }]
  const fields = { summary: '示例', issuetype: { name: 'Bug' }, status: statuses[0], updated: 'v1' }
  const member = { accountId: 'sample-account', displayName: '示例成员' }
  const { call, requests } = fixture(t, (url, options) => {
    const path = url.pathname
    if (path.endsWith('/myself')) return Response.json({ accountId: 'sample' })
    if (path.endsWith('/project/search')) return Response.json({ isLast: true, values: [{ key: 'WEB', name: '网页' }] })
    if (path.endsWith('/project/APP')) return Response.json({ id: '1', key: 'APP' })
    if (path.endsWith('/project/WEB')) return Response.json({ id: '2', key: 'WEB' })
    if (path.endsWith('/project/BAD')) return new Response(null, { status: 403 })
    if (path.endsWith('/search/jql')) return Response.json({ issues: [] })
    if (path.endsWith('/statuses')) return Response.json([{ statuses }, { statuses }])
    if (path.endsWith('/assignable/search')) return Response.json([member])
    if (options.method !== 'GET') {
      const body = JSON.parse(options.body)
      writes.push([options.method, body])
      if (body.transition) fields.status = statuses[1]
      else fields.assignee = member
      return new Response(null, { status: 204 })
    }
    if (path.endsWith('/transitions')) return Response.json({ transitions: [
      { id: '32', name: '关闭', to: statuses[1], fields: { note: { required: true } } },
      { id: '33', name: '确认', to: statuses[1], fields: {} }
    ] })
    return Response.json({ key: path.split('/').at(-1), fields })
  })
  const old = (await call('source-connect', { ...jira, scoped: false })).value.project
  const previous = { provider: 'jira', projectId: old.id }
  assert.equal((await call('source-projects', previous)).value[0].id, 'WEB')
  assert.equal((await call('source-select', { ...previous, project: 'BAD' })).code, 'source-denied')
  assert.deepEqual((await call('source-config', { provider: 'jira' })).value, old)
  const next = (await call('source-select', { ...previous, project: 'WEB' })).value.project
  assert.equal(next.name, 'WEB')
  assert.deepEqual((await call('source-config', { provider: 'jira' })).value, next)
  assert.deepEqual((await call('source-config', previous)).value, old)
  assert.equal((await call('source-item', { ...previous, id: '24' })).value.key, 'APP-24')
  assert.equal((await call('source-select', { ...previous, project: 'APP' })).code, 'source-stale')
  const ref = { provider: 'jira', projectId: next.id, id: '24' }
  assert.equal((await call('source-statuses', ref)).value.length, 2)
  await call('source-items', { ...ref, all: false, statuses: ['11', '12'] })
  assert.equal(requests.at(-1).url.searchParams.get('jql'), 'project = "WEB" AND status IN (11,12) ORDER BY updated DESC')
  assert.equal((await call('source-items', { ...ref, all: true, statuses: ['11) OR true'] })).code, 'source-invalid')
  const expected = (await call('source-item', ref)).value.editVersion
  assert.equal((await call('source-update', { ...ref, expected, field: 'status', value: '32' })).code, 'conflict')
  const result = await call('source-update', { ...ref, expected, field: 'status', value: '33' })
  assert.equal(result.value.status, '完成')
  const saved = await call('source-update', { ...ref, expected: result.value.editVersion, field: 'assignee', value: member.accountId })
  assert.equal(saved.value.assignee, member.displayName)
  assert.deepEqual(writes, [['POST', { transition: { id: '33' } }], ['PUT', { accountId: member.accountId }]])
})

test('TAPD 项目筛选列出所有状态，流转需匹配账号和当前状态，回读不符不会报成功', async t => {
  const bug = { id: '24', workspace_id: '123', title: '示例', status: 'new' }
  let writes = 0
  const { call, secrets } = fixture(t, (url, options) => {
    const reply = data => Response.json({ status: 1, data })
    if (url.pathname.endsWith('/status_map')) return reply({ new: '新建', fixed: '已修复', closed: '关闭' })
    if (url.pathname.endsWith('/all_transitions')) return reply([{ StepPrevious: 'new', StepNext: 'fixed' }])
    if (options.method === 'POST') {
      writes++
      assert.equal(options.body.get('status'), 'fixed')
      if (writes === 2) bug.status = 'fixed'
      return reply({ Bug: bug })
    }
    return reply([{ Bug: bug }])
  })
  secrets.set('tapd-connection', JSON.stringify({ id: '19', author: 'sample', token: 'example' }))
  const ref = { kind: 'bug', projectId: '123', id: '24', expectedOwner: '19' }
  assert.equal((await call('filter-statuses', ref)).value.length, 3)
  assert.equal((await call('status-options', ref)).value.options.length, 1)
  const input = { ...ref, expectedStatus: 'new', status: 'fixed' }
  assert.equal((await call('status-change', { ...input, expectedOwner: '20' })).code, 'source-stale')
  assert.equal((await call('status-change', { ...input, status: 'closed' })).code, 'conflict')
  assert.equal(writes, 0)
  assert.equal((await call('status-change', input)).code, 'status-unconfirmed')
  assert.equal(writes, 1)
  assert.equal((await call('status-change', input)).value.statusLabel, '已修复')
  assert.equal(writes, 2)
})
