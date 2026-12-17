import assert from 'node:assert/strict'
import processes from 'node:child_process'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import activate from '../worker.mjs'

// 全程使用内存连接和本地临时目录。禁止读取实际插件存储、请求远程服务或启动真实工作区。
function fixture(t, paging) {
  const handlers = new Map()
  const commands = new Map()
  const storage = new Map([['selected-project:1', '123']])
  const updates = []
  const opens = []
  const actions = []
  const windows = []
  // 以真实的双向管道模拟系统子进程，单元测试不触碰任何桌面窗口。
  t.mock.method(processes, 'spawn', (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const responses = []
    child.stdin.on('data', data => responses.push(JSON.parse(data)))
    windows.push({ file, args, options, child, responses })
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: 1, name: 'ready', input: null }) + '\n'))
    return child
  })
  const config = { id: '1', version: 'v1', offline: false, hostId: 'local', path: '', focus: 'sample' }
  const secrets = {
    'task-source-github': { provider: 'github', repository: 'sample/mobile', token: '', projectId: '123' },
    'task-source-jira': { provider: 'jira', site: 'sample.atlassian.net', project: 'APP', scoped: false,
      email: 'sample@example.invalid', token: 'example', projectId: '123' }
  }
  // 各来源编号相同，只有 TAPD 的版本发生变化。仅允许白名单的列表读取。
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(options.method, 'GET')
    const url = new URL(input)
    if (config.daily) return config.daily(url)
    if (url.hostname === 'api.github.com') {
      if (config.githubGate) await config.githubGate.promise
      if (config.offline) throw new Error('模拟离线')
      return Response.json([{ number: 24, title: '示例问题', state: 'open', updated_at: 'v1',
        assignees: [{ login: 'sample-a' }, { login: 'sample-b' }] }])
    }
    if (url.hostname === 'sample.atlassian.net') return Response.json({ issues: [
      { key: 'APP-24', fields: { summary: '示例功能', assignee: { accountId: 'example-id', displayName: '示例成员' },
        status: { name: '进行中' }, issuetype: { name: '需求' }, updated: 'v1' } }
    ] })
    assert.equal(url.hostname, 'api.tapd.cn')
    if (url.pathname === '/workflows/status_map') return Response.json({ status: 1, data: { new: '新建', in_progress: '接受/处理' } })
    if (paging && ['/bugs', '/stories', '/tasks'].includes(url.pathname)) return paging(url)
    // 单独模块的 422 可能表示权限，也可能是参数校验错误，其他分类应继续提供数据。
    if (url.pathname === '/tasks' && config.rejection) {
      return Response.json({ info: config.rejection }, { status: 422 })
    }
    const data = {
      '/workspaces/user_participant_projects': [{ Workspace: { id: 123, name: '示例项目' } }, { Workspace: { id: 456, name: '其他项目' } }],
      '/bugs': [{ Bug: { id: '24', workspace_id: 123, title: '示例缺陷', modified: config.version, status: 'new' } }],
      '/stories': [], '/tasks': []
    }
    assert.ok(url.pathname in data)
    return Response.json({ status: 1, data: data[url.pathname] })
  })
  // 重新激活只共用持久化存储，检查是否依赖了上次 worker 的内存状态。
  function restart() {
    activate({
      commands: { register: (id, handler) => commands.set(id, handler) },
      panels: { handle: (id, handler) => handlers.set(id, handler) },
      storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
      secrets: { get: async key => JSON.stringify(key === 'tapd-connection'
        ? { id: config.id, author: 'fixture', token: 'fixture' } : secrets[key]) },
      host: { call: async (method, data) => {
        if (method === 'statusBar.update') return updates.push(data.text)
        if (method === 'workspace.readContext') return { workspaceId: config.focus }
        if (method === 'workspace.list') return { workspaces: [{ id: 'sample', hostId: config.hostId, path: config.path }] }
        if (method === 'commands.run') { actions.push(data.action); return { ran: true } }
        if (method === 'editor.open') { opens.push(data); return { opened: true } }
        throw new Error('非预期操作')
      } }
    })
  }
  restart()
  const call = async (name, input = {}) => z.json().parse(await handlers.get(name)(input))
  const open = () => commands.get('task-board.open')()
  return { call, config, open, windows, storage, updates, opens, restart, actions, handlers, secrets }
}

test('快照保留独立负责人和任务版本，状态栏不计数，既有阅读记录不再读写', async t => {
  const { call, config, updates, storage, handlers, restart } = fixture(t)
  // 只允许读取项目选择，避免即使没有打开详情也访问旧的阅读记录。
  const get = storage.get.bind(storage)
  const keys = []
  storage.get = key => { keys.push(key); return get(key) }
  const { rows, revision, sources } = await call('center-list')
  // 各来源的同号项目使用不同偏好，持久化用的成员键不含展示名或账号。
  assert.equal(new Set(sources.map(source => source.filterKey)).size, 3)
  assert.ok(sources.every(source => /^[a-f0-9]{32}$/.test(source.filterKey)))
  const members = rows.find(row => row.source === 'github').assigneeKeys
  assert.equal(new Set(members).size, 2)
  assert.ok(members.every(key => /^[a-f0-9]{32}$/.test(key)))
  assert.equal(new Set(rows.map(row => row.key)).size, 3)
  assert.deepEqual(rows.find(row => row.source === 'github').assigneeIds, ['sample-a', 'sample-b'])
  assert.deepEqual(rows.find(row => row.source === 'jira').assigneeIds, ['example-id'])
  assert.equal(handlers.has('center-read'), false)
  assert.ok(rows.every(row => !('unread' in row)))
  assert.equal(updates.at(-1), 'task board')
  assert.deepEqual(await call('center-list', { revision }), { unchanged: true })
  restart()
  await call('center-list')
  config.version = 'v2'
  config.offline = true
  const updated = await call('center-list', { refresh: true })
  assert.equal(updated.sources[2].state, 'offline')
  assert.notEqual(updated.rows[0].version, rows[0].version)
  assert.equal(updates.at(-1), 'task board')
  assert.ok(!keys.includes('task-board:read'))
  assert.deepEqual([...storage.keys()], ['selected-project:1'])
})

test('TAPD 多项目不猜测，旧账号的详情和创建请求不能跨账号执行', async t => {
  const { call, config } = fixture(t)
  const [task] = (await call('center-list')).rows
  config.id = '2'
  const fresh = await call('center-list', { refresh: true })
  assert.equal(fresh.sources[0].state, 'choose')
  assert.equal(fresh.rows.length, 2)
  const ref = { kind: task.kind, projectId: task.project.id, id: task.id, expectedOwner: task.owner }
  assert.equal((await call('item', ref)).code, 'source-stale')
  assert.equal((await call('start-workspace', { ...ref, previousAttempt: null, destination: 'repo',
    hostId: 'local', prompt: '处理示例问题' })).ok, false)
})

test('任务模块拒绝访问时保留缺陷，区分参数与权限并隔离错误原文', async t => {
  const { call, config } = fixture(t)
  config.rejection = '示例模块没有权限'
  const data = await call('center-list')
  assert.equal(data.sources[0].state, 'partial')
  assert.deepEqual(data.sources[0].failures, [{ kind: 'task', code: 'permission' }])
  assert.equal(data.rows[0].kind, 'bug')
  assert.equal(JSON.stringify(data).includes(config.rejection), false)
  config.rejection = '请求参数不合法'
  const updated = await call('center-list', { refresh: true })
  assert.deepEqual(updated.sources[0].failures, [{ kind: 'task', code: 'invalid' }])
})

test('浮窗先展示已就绪来源，后台更新可取上次快照，切换项目撤回旧批次', async t => {
  const { config, call, windows } = fixture(t)
  const gate = config.githubGate = Promise.withResolvers()
  const initial = call('center-list')
  // 等待本轮其他来源完成，GitHub 由测试主动放行，无需依赖网络计时。
  await setImmediate()
  const partial = await call('center-list', { progressive: true })
  assert.equal(partial.pending, true)
  assert.deepEqual(partial.rows.map(row => row.source), ['tapd', 'jira'])
  const next = call('center-list', { progressive: true, revision: partial.revision })
  gate.resolve()
  const full = await next
  await initial
  assert.equal(full.rows.length, 3)
  assert.equal(full.pending, undefined)
  await call('center-list')
  config.githubGate = Promise.withResolvers()
  const waiting = call('center-list', { progressive: true, refresh: true, revision: full.revision })
  const cached = await call('center-list', { progressive: true })
  assert.equal(cached.revision, full.revision)
  assert.equal(cached.pending, true)
  await call('center-project')
  assert.deepEqual(await waiting, { superseded: true })
  if (windows.length) assert.ok(windows[0].responses.some(row => row.change === 'reset'))
  config.githubGate.resolve()
  assert.notEqual((await call('center-list')).revision, cached.revision)
})

test('启动时无原生进程，点击才显示，连续点击复用同一窗口', { skip: process.platform !== 'darwin' }, async t => {
  const { open, windows, actions } = fixture(t)
  await setImmediate()
  assert.equal(windows.length, 0)
  const shows = () => windows[0].responses.filter(row => row.show).length
  assert.deepEqual(actions, [])
  await Promise.all([open(), open()])
  assert.equal(shows(), 1)
  await open()
  assert.equal(shows(), 2)
  assert.equal(windows.length, 1)
})

test('状态栏和侧栏共享原生窗口，拒绝任意宿主调用、密钥读取和回执篡改', { skip: process.platform !== 'darwin' }, async t => {
  const { open, windows, call, opens, storage } = fixture(t)
  await Promise.all([open(), open(), call('center-open')])
  assert.deepEqual(opens, [])
  assert.equal(windows.length, 1)
  const { child, file, args, options, responses } = windows[0]
  assert.equal(file, '/usr/bin/swift')
  assert.equal(args.length, 1)
  assert.ok(args[0].endsWith('/task-board.swift'))
  assert.equal(options.shell, false)
  const request = (id, name, input) => child.stdout.write(JSON.stringify({ id, name, input }) + '\n')
  request(2, 'preference-read', { key: 'task-board:custom' })
  request(3, 'preference-write', { key: 'chat:example', value: 'sent' })
  request(4, 'secrets.get', {})
  request(5, 'preference-write', { key: 'task-board:view', value: 'board' })
  request(6, 'custom-tasks', { action: 'list' })
  await setImmediate()
  for (const id of [2, 3, 4]) assert.equal(responses.find(row => row.id === id).ok, false)
  assert.equal(storage.get('task-board:view'), 'board')
  assert.equal(storage.has('chat:example'), false)
  assert.equal(responses.find(row => row.id === 6).value.ok, true)
  child.emit('exit')
  await open()
  assert.equal(windows.length, 2)
  assert.deepEqual(opens, [])
})

// 即使旧面板仍在运行，也不能通过旧的可见性回执改变宿主布局。
test('从状态栏或侧栏打开 task board 均保留侧栏状态', { skip: process.platform !== 'darwin' }, async t => {
  const { open, call, windows, actions, handlers } = fixture(t)
  assert.equal(handlers.has('center-watch'), false)
  assert.equal(handlers.has('center-collapse'), false)
  await open()
  assert.deepEqual(await call('center-open'), { message: '' })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].responses.filter(row => row.show).length, 2)
  assert.deepEqual(actions, [])
})

// 两个窗口同时保存时按版本仲裁，插件重启和外部来源失败不影响本机任务。
test('自定义任务可独立增改删除，拒绝旧版本和重复创建，存储损坏时不覆盖', async t => {
  const { call, restart, storage } = fixture(t)
  const custom = input => call('custom-tasks', input)
  const create = { action: 'save', id: 'a'.repeat(32), version: 0, title: '  检查交互  ', description: '',
    status: '待处理', priority: '普通' }
  assert.equal((await custom({ ...create, title: '  ' })).ok, false)
  const [first, duplicate] = await Promise.all([custom(create), custom(create)])
  assert.equal(first.rows.length, 1)
  assert.equal(first.rows[0].title, '检查交互')
  assert.equal(duplicate.code, 'conflict')
  restart()
  assert.deepEqual((await custom({ action: 'list' })).rows, first.rows)
  const update = { ...create, version: 1, status: '进行中' }
  const [edited, other] = await Promise.all([custom(update), custom({ ...create, id: 'b'.repeat(32) })])
  assert.equal(edited.rows[0].version, 2)
  assert.equal(first.rows[0].created, first.rows[0].modified)
  assert.equal(edited.rows[0].created, first.rows[0].created)
  assert.equal(edited.rows[0].changedDays.length, 1)
  assert.equal(other.rows.length, 2)
  assert.equal((await custom(update)).code, 'conflict')
  const deletion = { action: 'delete', id: create.id, version: 1 }
  assert.equal((await custom(deletion)).code, 'conflict')
  assert.equal((await custom({ ...deletion, version: 2 })).rows.length, 1)
  storage.set('task-board:custom', 'invalid')
  assert.equal((await custom(create)).code, 'storage')
  assert.equal(storage.get('task-board:custom'), 'invalid')
})

// 拦截系统进程，验证多选、取消、任务隔离以及重启后的定位，不弹真实对话框或读取文件。
test('自定义附件只保存选择器引用，移除不删除原件', { skip: process.platform !== 'darwin' }, async t => {
  const { call, restart, storage } = fixture(t)
  const native = []
  const file = '/tmp/example folder/示例 $(demo).txt'
  const folder = '/tmp/example folder'
  let cancel = false
  t.mock.method(processes, 'execFile', (program, args, options, done) => {
    native.push({ program, args, shell: options.shell })
    const paths = args.at(-1) === 'file' ? [file, file] : [folder]
    done(null, JSON.stringify(cancel ? [] : paths))
  })
  const draft = { action: 'save', id: 'c'.repeat(32), title: '测试附件', description: '', status: '待处理', priority: '普通', version: 0 }
  const pick = kind => call('custom-attachments', { action: 'pick', taskId: draft.id, kind })
  const save = data => call('custom-tasks', data)
  const files = await pick('file')
  const folders = await pick('folder')
  assert.equal(files.items.length, 1)
  assert.equal(files.items[0].kind, 'file')
  assert.equal(folders.items[0].kind, 'folder')
  assert.equal(native[0].program, '/usr/bin/osascript')
  assert.equal(native[0].args[3], native[1].args[3])
  assert.equal(native[0].shell, false)
  cancel = true
  assert.deepEqual((await pick('folder')).items, [])
  assert.equal((await pick('other')).ok, false)
  assert.equal(native.length, 3)
  const attachmentIds = [files.items[0].id, folders.items[0].id]
  assert.equal((await save({ ...draft, id: 'a'.repeat(32), attachmentIds })).code, 'attachment')
  assert.equal(storage.has('task-board:custom'), false)
  const created = await save({ ...draft, attachmentIds })
  assert.equal(created.rows[0].attachments.length, 2)
  assert.equal(JSON.stringify(created).includes('/tmp/'), false)
  restart()
  assert.deepEqual((await save({ action: 'list' })).rows, created.rows)
  const reveal = () => call('custom-attachments', { action: 'reveal', taskId: draft.id, attachmentId: attachmentIds[0] })
  assert.equal((await reveal()).ok, true)
  assert.deepEqual(native.at(-1), { program: '/usr/bin/open', args: ['-R', file], shell: false })
  // 旧面板编辑不丢引用，显式清空后不能继续定位。
  assert.equal((await save({ ...draft, version: 1 })).rows[0].attachments.length, 2)
  assert.deepEqual((await save({ ...draft, version: 2, attachmentIds: [] })).rows[0].attachments, [])
  assert.equal((await reveal()).code, 'missing')
  assert.equal(native.length, 4)
})

// 单日变更与最近任务完全分离。创建后再编辑计入两项，历史日后来又编辑的记录不丢失。
test('按日统计分页读取缺陷和变更，跨类型同号分开，重复变更只计一次', async t => {
  const { call, config } = fixture(t)
  const { revision } = await call('center-list')
  const day = '2024-02-29'
  const queries = []
  const created = day + ' 00:00:00'
  config.daily = url => {
    const params = url.searchParams
    queries.push(url.pathname)
    assert.equal(params.get('workspace_id'), '123')
    let data = []
    if (url.pathname === '/bugs') {
      if (params.has('id')) {
        assert.equal(params.get('id'), '102')
        data = [{ Bug: { id: '102', workspace_id: 123, created: '2024-01-01 08:00:00', modified: '2024-03-02 12:00:00' } }]
      } else {
        assert.equal(params.get('created'), day + ' 00:00:00~' + day + ' 23:59:59')
        data = Array.from({ length: params.get('page') === '1' ? 100 : 1 }, (_, index) => ({
          Bug: { id: String((Number(params.get('page')) - 1) * 100 + index + 1), workspace_id: '123', created, modified: created }
        }))
      }
    }
    if (url.pathname === '/bug_changes') {
      assert.equal(params.get('created'), day)
      // 缺陷历史可能没有项目字段。解决后再关闭时仍归原解决者。
      data = ['1', '1', '102'].map((bug_id, index) => ({ BugChange: { created, bug_id, field: 'status',
        author: index ? 'sample' : 'fixture', old_value: index === 1 ? 'resolved' : 'new', new_value: index === 1 ? 'closed' : 'resolved' } }))
    }
    if (url.pathname === '/stories') data = [{ Story: { id: '1', workspace_id: '123', created, modified: created } }]
    if (url.pathname === '/story_changes') data = [{ WorkitemChange: { story_id: '1', workspace_id: '123', created,
      changes: JSON.stringify([{ field: 'status', value_before: 'open', value_after: 'done' }]) } }]
    return Response.json({ status: 1, data })
  }
  const result = await call('center-daily', { day, source: 'tapd', revision })
  assert.equal(result.added, 102)
  assert.equal(result.changed, 3)
  assert.deepEqual([result.mine, result.others, result.unknown], [1, 1, 1])
  assert.equal('rows' in result, false)
  assert.equal(result.incomplete, false)
  assert.equal(queries.filter(path => path === '/bugs').length, 3)
  await assert.rejects(call('center-daily', { day: '2024-02-30', source: 'tapd', revision }))
  assert.equal(await call('center-daily', { day, source: 'tapd', revision: '00000000-0000-4000-8000-000000000001' }), null)
})

test('云端日统计使用北京时间，排除拉取请求，保留后来又被编辑的 Jira 字段变更', async t => {
  const { call, config } = fixture(t)
  const { revision } = await call('center-list')
  const day = '2024-02-29'
  const created = '2024-02-28T16:00:00Z'
  const updated = '2024-03-01T16:00:00Z'
  config.daily = url => {
    if (url.hostname === 'api.github.com') {
      if (url.pathname.endsWith('/issues/events')) return Response.json([{ event: 'closed', created_at: created,
        actor: { id: 12 }, issue: { number: 3 } }])
      assert.equal(url.searchParams.get('since'), '2024-02-28T15:59:59.000Z')
      const issue = { number: 1, title: '示例', state: 'open', created_at: created, updated_at: created }
      return Response.json([issue, { ...issue, number: 2, pull_request: {} },
        { ...issue, number: 3, created_at: '2024-02-28T15:59:59Z', updated_at: '2024-02-29T15:59:59Z' },
        { ...issue, number: 4, updated_at: updated }])
    }
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'sample' })
    assert.equal(url.searchParams.get('expand'), 'changelog')
    return Response.json({ issues: [{ key: 'APP-23', fields: {
      summary: '示例', status: { name: '未开始' }, issuetype: { name: '任务' }, created, updated
    }, changelog: { total: 1, histories: [{ created: '2024-02-29T14:00:00Z', author: { accountId: 'sample' },
      items: [{ field: 'status', fromString: 'Open', toString: 'Done' }] }] } }], isLast: true })
  }
  const github = await call('center-daily', { day, revision, source: 'github' })
  assert.equal(github.latestOnly, true)
  assert.deepEqual([github.added, github.changed, github.mine, github.unknown, github.anonymous], [2, 1, 0, 1, true])
  const jira = await call('center-daily', { day, revision, source: 'jira' })
  assert.deepEqual([jira.added, jira.changed, jira.mine, jira.others], [1, 1, 1, 0])
})

// 当天重开后再解决只计最后一次。操作者不同于负责人，匿名与取消项不能被分给当前账号。
test('GitHub 按实际关闭事件统计本人和其他人，排除 PR 和不计划处理', async t => {
  const { call, config, secrets } = fixture(t)
  secrets['task-source-github'].token = 'fixture'
  const { revision } = await call('center-list')
  const day = '2024-02-29'
  const stamp = day + 'T01:00:00Z'
  config.daily = url => {
    if (url.pathname === '/user') return Response.json({ id: 12 })
    if (url.pathname.endsWith('/issues/events')) return Response.json([1, 1, 2, 3, 4].map((number, i) => ({
      issue: { number, ...(number === 3 ? { pull_request: {} } : {}) }, actor: { id: i === 1 ? 12 : 13 },
      event: 'closed', created_at: i === 1 ? day + 'T02:00:00Z' : stamp, state_reason: number === 4 ? 'not_planned' : 'completed'
    })))
    return Response.json([1, 2, 4].map(number => ({ number, title: '示例', state: 'closed',
      created_at: stamp, updated_at: stamp, assignee: { login: 'fixture' } })))
  }
  const value = await call('center-daily', { day, revision, source: 'github' })
  assert.deepEqual([value.mine, value.others, value.unknown, value.changed], [1, 1, 0, 2])
})

// 使用模拟原生窗口逐块确认，校验伪造格式、乱序、过期回执和关窗后续传。
test('独立媒体窗口仅转交校验通过的字节，首块确认后才允许续传', { skip: process.platform !== 'darwin' }, async t => {
  const { call, windows } = fixture(t)
  const block = Buffer.alloc(384 * 1024)
  block.write('ftypisom', 4)
  const transfer = 'a'.repeat(32)
  const first = { transfer, index: 0, mime: 'video/mp4', size: block.length + 1, position: 8, base64: block.toString('base64') }
  const next = { ...first, index: 1, base64: 'AA==' }
  const acknowledge = (index, ok, id = transfer) => child.stdout.write(JSON.stringify({
    id: 1, name: 'media-ack', input: { transfer: id, index, ok }
  }) + '\n')
  assert.equal((await call('media-window', { ...first, mime: 'image/png' })).ok, false)
  assert.equal((await call('media-window', next)).ok, false)
  // 首个手动预览请求才会创建模拟管道。
  const opened = call('media-window', first)
  const { child, responses } = windows[0]
  await setImmediate()
  assert.equal(responses.findLast(row => row.preview).preview.last, false)
  assert.equal(responses.findLast(row => row.preview).preview.position, 8)
  acknowledge(0, true, 'b'.repeat(32))
  assert.equal((await call('media-window', next)).ok, false)
  acknowledge(0, true)
  assert.equal((await opened).ok, true)
  const done = call('media-window', next)
  await setImmediate()
  assert.equal(responses.findLast(row => row.preview).preview.last, true)
  acknowledge(1, false)
  assert.equal((await done).ok, false)
  assert.equal((await call('media-window', next)).ok, false)
  assert.equal(responses.some(row => row.show), false)
})

// 生成跨越宿主消息限制的项目。每页独立返回，故意让早期缺陷只在最后一页出现。
function projectPage(url, total) {
  const page = Number(url.searchParams.get('page'))
  const limit = Number(url.searchParams.get('limit'))
  assert.equal(limit, 200)
  assert.equal(url.searchParams.get('order'), 'id desc')
  const type = { '/bugs': 'Bug', '/stories': 'Story', '/tasks': 'Task' }[url.pathname]
  const first = total - (page - 1) * limit
  const data = Array.from({ length: Math.min(first, limit) }, (_, i) => ({
    [type]: { id: String(first - i), workspace_id: 123, title: '示例'.repeat(120), modified: '2024-03-01 12:00:00',
      status: first - i === 1 ? 'in_progress' : 'new' }
  }))
  return Response.json({ status: 1, data })
}

test('TAPD 首屏可用后自动读完所有模块，跨桥分块还原完整项目及网页状态', async t => {
  const gate = Promise.withResolvers()
  const calls = []
  const { call } = fixture(t, async url => {
    const page = Number(url.searchParams.get('page'))
    calls.push([url.pathname, page])
    if (page === 2) await gate.promise
    return projectPage(url, { '/bugs': 1205, '/stories': 201, '/tasks': 200 }[url.pathname])
  })
  await setImmediate()
  assert.equal(calls.length, 0)
  const initial = call('center-list')
  await setImmediate()
  const early = await call('center-list', { progressive: true })
  assert.equal(early.pending, true)
  assert.equal(early.sources[0].more, true)
  assert.ok(early.rows.some(row => row.kind === 'bug'))
  gate.resolve()
  const all = await initial
  assert.equal(all.sources[0].more, false)
  assert.ok(all.next)
  const items = all.rows.slice()
  let offset = all.next
  while (offset) {
    const slice = await call('center-slice', { revision: all.revision, offset })
    assert.ok(Buffer.byteLength(JSON.stringify(slice)) < 1024 * 1024)
    items.push(...slice.rows)
    offset = slice.next
  }
  assert.equal(items.filter(row => row.source === 'tapd').length, 1606)
  assert.equal(new Set(items.map(row => row.key)).size, items.length)
  const last = items.find(row => row.kind === 'bug' && row.id === '1')
  assert.equal(last.status, 'in_progress')
  assert.equal(last.statusLabel, '接受/处理')
  assert.deepEqual(calls.filter(([path]) => path === '/bugs').map(([, page]) => page), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(calls.filter(([path]) => path === '/tasks').length, 2)
  await call('center-project')
  assert.deepEqual(await call('center-slice', { revision: all.revision, offset: all.next }), { superseded: true })
  // 等待重新选择项目触发的刷新结束，避免后续测试接收到上一轮的异步请求。
  await call('center-list')
})

test('TAPD 重复整页或中途报错不丢弃首屏，保留其余模块并标记未同步完整', async t => {
  let requests = 0
  const { call } = fixture(t, async url => {
    if (++requests > 5) throw new Error('不能无限翻页')
    if (url.pathname === '/tasks') return projectPage(url, 1)
    if (url.pathname === '/stories' && url.searchParams.get('page') === '2') return new Response('', { status: 429 })
    url.searchParams.set('page', '1')
    return projectPage(url, 200)
  })
  const value = await call('center-list')
  const tapd = value.sources[0]
  assert.equal(tapd.state, 'partial')
  assert.equal(tapd.incomplete, true)
  assert.equal(value.rows.filter(row => row.source === 'tapd').length, 401)
  assert.equal(requests, 5)
  assert.deepEqual(tapd.failures.map(item => item.code).sort(), ['invalid', 'rate-limit'])
})
