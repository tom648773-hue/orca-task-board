import assert from 'node:assert/strict'
import { test } from 'node:test'
import processes from 'node:child_process'
import files from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import activate from '../worker.mjs'
import { canMergeRepair, chooseProject, makePrompt, skipSetup } from '../panel/workspaces.mjs'

const local = { name: 'sample-board', id: 'sample-project', kind: 'git', hostId: 'local' }
// 模拟用户独立配置的项目，避免读取开发机的个人规则。
const configured = { ...local, tapdAlias: 'Sample-Alias', skipSetup: true, mergeEnabled: true }
const rules = JSON.stringify([{ projectId: local.id, tapdAlias: configured.tapdAlias, skipSetup: true,
  mergeRoot: join(homedir(), 'orca', 'workspaces', 'sample-project') }])
const other = { ...local, name: 'example', id: 'other' }
const remote = { ...local, hostId: 'ssh:example' }
const ticket = { projectId: '123', kind: 'bug', id: '456' }
const workspaceId = 'repo::/example/work space'
const localIdentity = 'identity:wt2:local:00000000-0000-4000-8000-000000000001'
const task = { ...ticket, title: '示例缺陷', url: 'https://www.tapd.cn/tapd_fe/123/bug/detail/456' }
const prompt = makePrompt(task, '示例描述 "$()"\n--agent other')
const start = {
  ...ticket, title: task.title, name: 'tapd-123-bug-456', destination: local.id, hostId: 'local',
  skipSetup: true, prompt, previousAttempt: null
}
const receipt = { outcome: { kind: 'structured' }, prompt: { outcome: 'journaled' } }

// 用独立的内存存储模拟重启，所有进程调用均在工单数据离开测试前被拦截。
function fixture(t, reply = receipt, faults = {}) {
  const storage = new Map()
  const target = faults.target ?? workspaceId
  const diagnostics = []
  t.mock.method(console, 'warn', (...fields) => diagnostics.push(fields))
  const creates = []
  // 记录宿主副作用，打开旧链接时不得调用改名、建区或发送。
  const launches = []
  const opens = []
  const renames = []
  const lists = []
  const cli = '/Applications/Orca.app/Contents/Resources/bin/orca'
  t.mock.method(files, 'realpath', async () => faults.cli ?? cli)
  t.mock.method(files, 'access', async () => {})
  // 只拦截设置文件，保留附件沙箱内的真实读写。
  const read = files.readFile
  t.mock.method(files, 'readFile', (file, ...args) =>
    String(file).endsWith('/task-board/projects.json') ? Promise.resolve(faults.settings ?? rules) : read(file, ...args))
  t.mock.method(processes, 'execFile', (file, args, options, done) => {
    // 自动合并测试只消费模拟会话和提交回执，绝不启动真实 Git 或 Codex。
    if (faults.repair && (file.endsWith('task-board-merge') || ['list', 'read'].includes(args[1]))) {
      return faults.repair(args, options, done)
    }
    // 只读核验不计入启动次数。模拟本机 CLI 在目标解析失败时返回非零退出码和 JSON。
    if (file === '/usr/bin/osascript' && faults.picked) return done(null, JSON.stringify(faults.picked))
    // 模型和强度来自当前目录，查询本身不算启动。
    if (args[1] === 'models') return done(null, JSON.stringify({ ok: true, result: {
      agent: 'codex', models: [{ id: 'sample', label: '示例模型', defaultEffort: 'high',
        efforts: [{ value: 'high', label: '高' }] }]
    } }))
    if (args[0] === 'worktree' || args[1] === 'list') {
      const selector = args[args.indexOf('--worktree') + 1]
      if (selector === 'id:' + localIdentity && !faults.oldSelectorValid) {
        return done(new Error('模拟选择器错误'), JSON.stringify({
          ok: false, error: { code: 'selector_not_found' }
        }))
      }
      const result = args[0] === 'worktree'
        ? { worktree: { hostId: 'local', repoId: faults.project ?? local.id, address: { worktree: selector } } }
        : { agents: faults.agents ?? [], truncated: !!faults.truncated,
          hostScope: { hostIds: ['local'], omittedHostIds: [] } }
      return done(null, JSON.stringify({ ok: true, result }))
    }
    launches.push({ file, args, options })
    if (faults.refusal) return done(new Error(prompt), JSON.stringify({
      ok: false, error: { code: faults.refusal, message: prompt }
    }))
    if (reply instanceof Error) return done(reply, '', '')
    done(null, JSON.stringify({ ok: true, result: reply }), '')
  })

  // 重建 worker 时只保留已持久化的数据，防止内存缓存掩盖重复创建问题。
  function restart() {
    const handlers = new Map()
    activate({
      panels: { handle: (key, handler) => handlers.set(key, handler) },
      secrets: { get: async key => JSON.stringify(faults.sources?.[key] ?? { id: '1', author: 'fixture', token: 'fixture' }) },
      storage: {
        get: async key => storage.get(key),
        // 在指定阶段模拟断电或存储不可写，重启后不应依赖尚未落盘的数据。
        set: async (key, value) => {
          if ((faults.failSave && faults.failSave === value.stage) || (faults.failLinks && Array.isArray(value))) {
            throw new Error('模拟存储失败')
          }
          storage.set(key, structuredClone(value))
        }
      },
      host: {
        async call(name, params) {
          if (name === 'storage.keys') return { keys: [...storage.keys()] }
          if (name === 'workspace.rename') {
            renames.push(params)
            if (faults.rename || params.name.length > faults.nameLimit) {
              throw Object.assign(new Error(), { code: faults.rename ?? 'invalid_params' })
            }
            return { name: params.name }
          }
          if (name === 'project.list') return { projects: [other, local, remote], truncated: false }
          if (name === 'workspace.create') {
            creates.push(params)
            if (faults.create) throw new Error('模拟创建超时')
            return { workspaceId: faults.target ?? target }
          }
          // 模拟工作区已删除、目录截断和权限变化，禁止依靠名字推断目标。
          if (name === 'workspace.list') {
            lists.push(name)
            if (faults.list) throw Object.assign(new Error(), { code: faults.list })
            return {
              workspaces: faults.rows ?? [{ id: target, name: start.name, hostId: 'local', kind: 'worktree', projectId: local.id }],
              truncated: !!faults.partial
            }
          }
          if (name === 'workspace.open') {
            opens.push(params)
            if (faults.open) throw Object.assign(new Error(), { code: faults.open })
            return { opened: !faults.notOpened }
          }
          assert.fail('不应调用其他 Host 方法')
        }
      }
    })
    // 模拟 Orca 对返回值的 JSON 校验，防止界面因不可序列化的字段丢失回执。
    return async (name, data) => z.json().parse(await handlers.get(name)(data))
  }
  return { call: restart(), restart, storage, creates, launches, cli, diagnostics, opens, renames, lists }
}

// 借助同一宿主反复读取，核实配置撤销、同名项目隔离和异常回退。面板不应获得合并目录。
test('本机规则只影响明确指定的项目，重复或无效配置不授权合并', async t => {
  const faults = { settings: rules }
  const { call } = fixture(t, receipt, faults)
  const projects = async () => (await call('orca-projects')).destinations
  assert.deepEqual(await projects(), [other, configured, remote])
  const [rule] = JSON.parse(rules)
  for (const invalid of ['[]', '{', JSON.stringify([rule, rule, rule]), JSON.stringify([{ ...rule, mergeRoot: '.' }])]) {
    faults.settings = invalid
    assert.deepEqual(await projects(), [other, local, remote])
  }
})

test('只默认选择已保存的目标或唯一匹配的本地项目', () => {
  const projects = [other, configured, remote]
  // 只有已配置的本机项目缺陷会展示默认开关，外部来源需要明确标记。
  assert.equal(canMergeRepair(configured, 'bug'), true)
  assert.equal(canMergeRepair(configured, 'jira', true), true)
  assert.equal(canMergeRepair(configured, 'github', false), false)
  assert.equal(canMergeRepair(remote, 'bug'), false)
  assert.equal(canMergeRepair(other, 'bug'), false)
  assert.equal(canMergeRepair(configured, 'custom', true), false)
  assert.equal(chooseProject(projects, 'Sample-Alias'), configured)
  assert.equal(chooseProject(projects, 'Sample-Alias', other), other)
  assert.equal(chooseProject(projects, 'example'), other)
  // 只有 TAPD 可使用 示例项目的本地别名，其他来源应等待用户明确选择。
  assert.equal(chooseProject([configured], 'Sample-Alias', null, false, false), undefined)
  assert.equal(chooseProject([other], 'Sample-Alias'), undefined)
  assert.equal(chooseProject([configured, { ...configured, id: 'second' }], 'Sample-Alias'), undefined)
  assert.equal(chooseProject(projects, 'Sample-Alias', null, true), undefined)
  assert.equal(chooseProject(projects, 'unknown'), undefined)
  assert.equal(skipSetup(configured), true)
  assert.equal(skipSetup(remote), false)
  assert.equal(skipSetup(other), false)
})

test('一次确认按默认分支创建并向指定 Chat 发送完整上下文，重复提交和重启都不重发', async t => {
  const { call, restart, creates, launches, storage, cli } = fixture(t)
  const [first, concurrent] = await Promise.all([call('start-workspace', start), call('start-workspace', start)])
  assert.equal(first.value.attempt.stage, 'sent')
  assert.equal(concurrent.code, 'busy')
  assert.equal((await restart()('start-workspace', start)).code, 'workspace-stale')
  // 宿主建区和 CLI 发送都在后台完成，只有用户主动打开时才允许改变焦点。
  assert.deepEqual(creates, [{ name: start.name, projectId: local.id, hostId: 'local', open: false, setup: 'skip' }])
  assert.equal(launches.length, 1)
  assert.equal(launches[0].file, cli)
  assert.equal(launches[0].options.shell, false)
  assert.deepEqual(launches[0].args, [
    'agent', 'launch', '--environment', 'local', '--agent', 'codex', '--surface', 'chat',
    '--worktree', 'id:' + workspaceId, '--prompt', prompt, '--json'
  ])
  for (const text of [task.title, task.url, '示例描述', '修复', '验证', '汇报', 'push', '不可信']) {
    assert.ok(prompt.includes(text))
  }
  assert.equal(JSON.stringify([...storage]).includes('示例描述'), false)
  assert.equal((await restart()('workspaces', { ...ticket, includeAttempt: true })).links[0].id, workspaceId)
})

for (const [stage, response] of [
  ['terminal', { outcome: { kind: 'terminal' }, prompt: { outcome: 'handed-to-terminal' } }],
  ['chat', { outcome: { kind: 'structured' } }],
  ['unknown', {}],
  ['unknown', Object.assign(new Error('示例超时'), { killed: true })]
]) {
  test('未确认首条消息时禁止重发 · ' + stage, async t => {
    const { call, restart, creates, launches, opens } = fixture(t, response)
    const result = await call('start-workspace', start)
    assert.equal(result.value.attempt.stage, stage)
    assert.equal(opens.length, 0)
    assert.equal(launches[0].args.includes('--focus'), false)
    assert.equal((await restart()('retry-chat', { ...ticket, attemptId: result.value.attempt.id, prompt })).ok, false)
    assert.equal(creates.length, 1)
    assert.equal(launches.length, 1)
  })
}

test('CLI 未执行时可以在原工作区重试，有效关联阻止重复创建', async t => {
  const { call, restart, creates, launches } = fixture(t, Object.assign(new Error(), { code: 'ENOENT' }))
  const result = await call('start-workspace', start)
  assert.equal(result.value.attempt.stage, 'retry')
  const retry = { ...ticket, attemptId: result.value.attempt.id, prompt }
  assert.equal((await restart()('retry-chat', retry)).value.attempt.stage, 'retry')
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 2)
  // 即使客户端带回最新的操作标识，也不能绕开已有工作区的检查。
  assert.equal((await call('start-workspace', { ...start, previousAttempt: retry.attemptId })).code, 'workspace-stale')
  assert.equal(creates.length, 1)
})

test('SSH 目标只创建工作区，失效的项目不能创建', async t => {
  const { call, creates, launches, opens } = fixture(t)
  assert.equal((await call('start-workspace', { ...start, destination: 'missing' })).code, 'workspace-project')
  const result = await call('start-workspace', { ...start, hostId: remote.hostId, skipSetup: false })
  assert.equal(result.value.attempt.stage, 'unsupported')
  assert.equal(opens.length, 0)
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 0)
})

test('嵌套的启动回执同样必须同时确认原生聊天与首条消息', async t => {
  const { call } = fixture(t, { launch: receipt })
  assert.equal((await call('start-workspace', start)).value.attempt.stage, 'sent')
})

test('创建超时后保留操作标识，刷新后拒绝重放旧的确认', async t => {
  const { call, restart, creates, launches } = fixture(t, receipt, { create: true })
  assert.equal((await call('start-workspace', start)).code, 'workspace-create')
  const restored = restart()
  assert.equal((await restored('workspaces', { ...ticket, includeAttempt: true })).attempt.stage, 'creating')
  assert.equal((await restored('start-workspace', start)).code, 'workspace-stale')
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 0)
})

test('无法保存创建意图时不创建工作区', async t => {
  const { call, creates, launches } = fixture(t, receipt, { failSave: 'creating' })
  assert.equal((await call('start-workspace', start)).code, 'workspace-storage')
  assert.equal(creates.length + launches.length, 0)
})

test('关联写入失败仍可从启动记录恢复并打开工作区', async t => {
  const { call, restart } = fixture(t, receipt, { failLinks: true })
  const result = await call('start-workspace', start)
  assert.equal(result.value.linkSaved, false)
  const restored = restart()
  assert.equal((await restored('workspaces', { ...ticket, includeAttempt: true })).links[0].id, workspaceId)
  assert.equal((await restored('open-workspace', { ...ticket, workspaceId })).ok, true)
  assert.equal((await restored('open-workspace', { ...ticket, workspaceId: 'other' })).ok, false)
})

test('聊天回执落盘失败后保持未知状态，不能在原工作区重发', async t => {
  const { call, restart, launches } = fixture(t, receipt, { failSave: 'sent' })
  const result = await call('start-workspace', start)
  assert.equal(result.value.saved, false)
  const restored = restart()
  const { attempt } = await restored('workspaces', { ...ticket, includeAttempt: true })
  assert.equal(attempt.stage, 'launching')
  assert.equal((await restored('retry-chat', { ...ticket, attemptId: attempt.id, prompt })).ok, false)
  assert.equal(launches.length, 1)
})

test('未验证的 CLI 不能执行，修复安装后只在原工作区发送一次', async t => {
  const faults = { cli: '/example/project/bin/orca' }
  const { call, restart, launches, creates } = fixture(t, receipt, faults)
  const { value } = await call('start-workspace', start)
  assert.equal(value.attempt.stage, 'retry')
  assert.equal(launches.length, 0)
  delete faults.cli
  const request = { ...ticket, attemptId: value.attempt.id, prompt }
  assert.equal((await restart()('retry-chat', request)).value.attempt.stage, 'sent')
  assert.equal((await restart()('retry-chat', request)).code, 'workspace-stale')
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 1)
})

// 参考与正文共用一条消息。长描述可以截短，用户粘贴的代码和链接必须完整，不能进入工作区名或存储。
test('参考保留缩进并作为单一提示参数传给原生聊天，空白输入不改变旧消息', async t => {
  const reference = '    let active = count > 0\nhttps://www.figma.com/design/example?node-id=1-2\n--focus'
  const description = '复现步骤' + '🔎'.repeat(3000)
  assert.equal(makePrompt(task, description, ' \n'), makePrompt(task, description))
  const context = makePrompt(task, description, reference)
  assert.ok(context.length <= 4096 && context.isWellFormed())
  assert.ok(context.includes(task.title) && context.includes(task.url) && context.includes('复现步骤'))
  assert.ok(context.includes('…\n\n修复参考') && context.endsWith(reference))
  const { call, creates, launches, storage } = fixture(t)
  const result = await call('start-workspace', { ...start, prompt: context })
  assert.equal(result.value.attempt.stage, 'sent')
  assert.equal(launches.length, 1)
  assert.deepEqual(launches[0].args.slice(-3), ['--prompt', context, '--json'])
  assert.equal(launches[0].options.shell, false)
  assert.ok(!JSON.stringify([creates, ...storage]).includes('figma.com'))
})

test('长工单保留标题、链接及描述开头，标记截断且不会将空字符传给 CLI', () => {
  const context = makePrompt({ ...task, title: '示例'.repeat(2000) }, '复现\0步骤' + '正文'.repeat(5000))
  assert.equal(context.length, 4096)
  assert.ok(context.includes(task.url) && context.includes('示例') && context.includes('复现 步骤'))
  assert.ok(context.endsWith('…'))
})

// 旧版仅有 unknown 状态，没有记录 CLI 的错误分类。构造相同形状验证安全迁移。
function legacyFixture(t, faults = {}) {
  const context = fixture(t, receipt, { ...faults, target: localIdentity })
  const attemptId = '00000000-0000-4000-8000-000000000002'
  context.storage.set('chat:workspaces:1:123:bug:456', {
    id: attemptId, destination: local.id, stage: 'unknown', workspace: { id: localIdentity, name: start.name }
  })
  return { ...context, retry: { ...ticket, attemptId, prompt } }
}

test('Host 返回的 identity 选择器必须原样传递，不再重复拼接 id 前缀', async t => {
  const { call, launches } = fixture(t, receipt, { target: localIdentity })
  const result = await call('start-workspace', start)
  assert.equal(result.value.attempt.diagnostic, 'journaled')
  assert.equal(launches[0].args[launches[0].args.indexOf('--worktree') + 1], localIdentity)
})

test('旧错误可复现且原区没有 Agent 时仅允许一次原区恢复', async t => {
  const { call, restart, retry, launches, creates } = legacyFixture(t)
  assert.equal((await call('workspaces', { ...ticket, includeAttempt: true })).canRecover, true)
  assert.equal(launches.length, 0)
  const [first, second] = await Promise.all([call('retry-chat', retry), call('retry-chat', retry)])
  assert.equal(first.value.attempt.stage, 'sent')
  assert.equal(second.code, 'busy')
  assert.equal((await restart()('retry-chat', retry)).code, 'workspace-stale')
  assert.equal(creates.length, 0)
  assert.equal(launches.length, 1)
  assert.ok(launches[0].args.includes(localIdentity))
  assert.ok(launches[0].args.includes(prompt))
})

for (const [label, faults] of [
  ['原选择器仍有效', { oldSelectorValid: true }],
  ['项目不符', { project: other.id }],
  ['列表不完整', { truncated: true }],
  ['已有聊天', { agents: [{ kind: 'chat' }] }]
]) {
  test('旧区恢复必须拒绝' + label, async t => {
    const { call, retry, launches, creates } = legacyFixture(t, faults)
    assert.equal((await call('workspaces', { ...ticket, includeAttempt: true })).canRecover, false)
    assert.equal((await call('retry-chat', retry)).code, 'workspace-stale')
    assert.equal(creates.length + launches.length, 0)
  })
}

test('收到选择器拒绝时只记录脱敏分类，未知错误不能恢复', async t => {
  const faults = { target: localIdentity, refusal: 'selector_not_found' }
  const { call, diagnostics, storage } = fixture(t, receipt, faults)
  const first = await call('start-workspace', start)
  assert.equal(first.value.attempt.stage, 'retry')
  assert.deepEqual(diagnostics, [['[TAPD] Codex Chat', 'selector_not_found']])
  faults.refusal = 'unexpected_' + prompt
  const result = await call('retry-chat', { ...ticket, prompt, attemptId: first.value.attempt.id })
  assert.equal(result.value.attempt.stage, 'unknown')
  assert.equal((await call('workspaces', { ...ticket, includeAttempt: true })).canRecover, false)
  assert.equal(JSON.stringify([diagnostics, ...storage]).includes('示例描述'), false)
})

test('查看详情后若出现新聊天，点击恢复时必须重新检查，不能发送', async t => {
  const agents = []
  const { call, retry, launches, creates } = legacyFixture(t, { agents })
  assert.equal((await call('workspaces', { ...ticket, includeAttempt: true })).canRecover, true)
  // 模拟用户在另一个窗口中手动打开聊天，旧按钮已不具备恢复条件。
  agents.push({ kind: 'chat' })
  assert.equal((await call('retry-chat', retry)).code, 'workspace-stale')
  assert.equal(creates.length + launches.length, 0)
})

test('缺陷没有描述时标明缺失，保留原标题、链接与修复要求', () => {
  const context = makePrompt(task, '')
  assert.ok(context.includes(task.title) && context.includes(task.url))
  assert.ok(context.includes('（无描述）') && context.includes('修复这个 Bug'))
})

test('同名跨项目工单使用独立创建名，仅将完整标题交给侧栏', async t => {
  const faults = { target: 'first' }
  const { call, creates, renames, storage, launches } = fixture(t, receipt, faults)
  const title = '【示例】' + '🔍 / $() "?:*'.repeat(200)
  for (const projectId of ['123', '789']) {
    // 客户端遗留的可编辑名称不再影响 Git 分支或目录。
    await call('start-workspace', { ...start, projectId, title, name: '../example' })
    faults.target = 'second'
  }
  assert.deepEqual(creates.map(row => row.name), ['tapd-123-bug-456', 'tapd-789-bug-456'])
  assert.deepEqual(renames, [{ workspaceId: 'first', name: title }, { workspaceId: 'second', name: title }])
  assert.equal(launches.length, 2)
  assert.equal(JSON.stringify([...storage]).includes(title), false)
})

test('空标题保留创建名，改名失败不重建、不丢失聊天回执', async t => {
  const { call, creates, renames, launches } = fixture(t, receipt, { rename: 'capability_denied' })
  const empty = await call('start-workspace', { ...start, title: '  ' })
  assert.equal(empty.value.attempt.workspace.name, start.name)
  const denied = await call('start-workspace', { ...start, id: '457' })
  assert.equal(denied.value.attempt.nameWarning, true)
  assert.equal(denied.value.attempt.stage, 'sent')
  assert.equal(renames.length, 1)
  assert.equal(creates.length, 2)
  assert.equal(launches.length, 2)
})

test('批量查询复用完整目录，旧关联改名后按原 ID 打开且不会发送', async t => {
  const faults = { rows: [{ id: workspaceId, name: '同名' }, { id: 'other', name: '同名' }] }
  const { restart, storage, lists, opens, creates, launches, renames } = fixture(t, receipt, faults)
  storage.set('workspaces:1:123:bug:456', [{ id: 'missing', name: '旧区' }, { id: workspaceId, name: '旧名' }])
  storage.set('workspaces:1:123:task:456', [{ id: 'other', name: '同名' }])
  const restored = restart()
  const refs = [ticket, { ...ticket, kind: 'task' }, { ...ticket, projectId: '789' }]
  const states = await restored('workspace-states', { refs })
  assert.deepEqual(states, [{ workspaceId }, { workspaceId: 'other' }, {}])
  assert.equal(lists.length, 1)
  assert.equal((await restored('open-workspace', { ...ticket, workspaceId: 'other' })).ok, false)
  assert.equal((await restored('open-workspace', { ...ticket, workspaceId })).ok, true)
  assert.deepEqual(opens, [{ workspaceId }])
  assert.equal((await restored('start-workspace', start)).code, 'workspace-stale')
  assert.equal(creates.length + launches.length + renames.length, 0)
})

test('权限、未打开回执和目录截断不等于删除，确认失效后可恢复创建', async t => {
  const faults = { open: 'not_permitted' }
  const { call, storage, creates, launches } = fixture(t, receipt, faults)
  storage.set('workspaces:1:123:bug:456', [{ id: workspaceId, name: '历史名称' }])
  // 每次都用同一个旧链接，观察权限或目录变化，不在测试中自行清除关联。
  const open = () => call('open-workspace', { ...ticket, workspaceId })
  assert.equal((await open()).code, 'workspace-denied')
  delete faults.open
  faults.notOpened = true
  assert.equal((await open()).code, 'workspace-open')
  faults.list = 'capability_denied'
  assert.deepEqual(await call('workspace-states', { refs: [ticket] }), [{ code: 'workspace-denied' }])
  delete faults.list
  faults.rows = []
  faults.partial = true
  assert.deepEqual(await call('workspace-states', { refs: [ticket] }), [{ workspaceId }])
  assert.equal((await call('start-workspace', start)).code, 'workspace-stale')
  faults.partial = false
  assert.equal((await open()).code, 'workspace-missing')
  assert.deepEqual(await call('workspace-states', { refs: [ticket] }), [{ code: 'workspace-missing' }])
  assert.equal((await call('start-workspace', start)).code, 'workspace-stale')
  await call('start-workspace', { ...start, recreate: true, baseBranch: 'main', skipSetup: false })
  assert.equal(creates.length, 1)
  assert.equal(creates[0].baseBranch, 'main')
  assert.equal(creates[0].setup, undefined)
  assert.equal(launches.length, 1)
})

test('仅当宿主明确拒绝长标题时缩短显示名，保留完整字符并提示用户', async t => {
  const { call, renames, creates, launches, restart } = fixture(t, receipt, { nameLimit: 128 })
  const title = '🔍'.repeat(200)
  const result = await call('start-workspace', { ...start, title })
  assert.deepEqual(renames.map(row => row.name), [title, '🔍'.repeat(63) + '…'])
  assert.equal(result.value.attempt.nameWarning, true)
  assert.equal((await restart()('workspaces', { ...ticket, includeAttempt: true })).attempt.nameWarning, true)
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 1)
})

test('创建待确认、旧记录损坏时卡片不能把查询结果显示为未创建', async t => {
  const { call, storage } = fixture(t, receipt, { create: true })
  await call('start-workspace', start)
  const read = () => call('workspace-states', { refs: [ticket] })
  assert.deepEqual(await read(), [{ code: 'workspace-create' }])
  // 损坏的数据不能被静默覆盖，也不能用于打开未经核实的目标。
  storage.set('chat:workspaces:1:123:bug:456', { stage: 'broken' })
  assert.deepEqual(await read(), [{ code: 'workspace-read' }])
  assert.equal((await call('workspaces', { ...ticket, includeAttempt: true })).code, 'workspace-read')
})

test('工作区反查按账号和唯一标识隔离，支持旧关联、历史工作区和只保存了启动记录的工单', async t => {
  const { call, restart, storage, launches, creates, opens } = fixture(t, receipt, {
    rows: [{ id: localIdentity, projectId: 'repo', path: '/example/work space', hostId: 'local' }]
  })
  const key = 'workspaces:1:123:bug:456'
  const saved = { id: localIdentity, name: '示例名称' }
  storage.set(key, [saved, { ...saved, id: 'older' }])
  storage.set('workspaces:1:123:bug:555', { malformed: true })
  storage.set('workspaces:2:123:bug:999', [saved, { ...saved, id: 'foreign' }])
  storage.set('chat:workspaces:1:123:task:457', {
    id: '00000000-0000-4000-8000-000000000002', destination: local.id, stage: 'sent',
    workspace: { ...saved, id: 'partial' }
  })
  // 原始 ID 只能经宿主当前目录精确解析。工单标题、其他账号的 ID 都不能命中。
  for (const id of [localIdentity, workspaceId, 'older']) {
    assert.deepEqual(await call('workspace-ticket', { workspaceId: id }), ticket)
  }
  for (const id of [saved.name, 'foreign', 'unknown']) {
    assert.equal(await call('workspace-ticket', { workspaceId: id }), null)
  }
  assert.deepEqual(await call('workspace-ticket', { workspaceId: 'partial' }), {
    ...ticket, kind: 'task', id: '457'
  })
  storage.set('workspaces:1:123:story:456', [saved])
  assert.equal(await restart()('workspace-ticket', { workspaceId: localIdentity }), null)
  assert.equal(launches.length + creates.length + opens.length, 0)
})

test('已缓存的反查在创建新工作区后立即更新，包括关联存储失败时的内存记录', async t => {
  const { call, creates, launches } = fixture(t, receipt, { target: localIdentity, failLinks: true })
  const focus = { workspaceId: localIdentity }
  assert.equal(await call('workspace-ticket', focus), null)
  assert.equal((await call('start-workspace', start)).ok, true)
  assert.deepEqual(await call('workspace-ticket', focus), ticket)
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 1)
})

// 测试仅使用临时文件和虚构标识，确认首条消息内引用顺序和特殊字符不受 CLI 解析影响。
test('自定义任务核对版本、文件和模型后在后台派发一次，重启后仍能反查关联', async t => {
  const { call, restart, storage, launches, creates, diagnostics } = fixture(t)
  const root = await files.mkdtemp('/tmp/task-references-')
  t.after(() => files.rm(root, { recursive: true, force: true }))
  const path = root + '/参考 "示例" --model.txt'
  await files.writeFile(path, '不会发送文件内容')
  const attachments = [{ id: 'a'.repeat(32), kind: 'file', path }, { id: 'b'.repeat(32), kind: 'folder', path: root }]
  const ref = { projectId: '1', kind: 'custom', id: 'c'.repeat(32) }
  const title = '示例任务'
  const description = '示例任务说明'
  storage.set('task-board:custom', [{ id: ref.id, version: 3, title, description, priority: '普通',
    status: '待处理', modified: new Date().toISOString(), attachments }])
  const data = { ...start, ...ref, title, customVersion: 3, referenceIds: attachments.map(item => item.id),
    sourceStatus: '待处理', model: 'sample', effort: 'high', prompt: makePrompt({ ...ref, title }, description, '示例参考') }
  assert.equal((await call('codex-models'))[0].id, 'sample')
  for (const [patch, code] of [
    [{ customVersion: 1 }, 'custom-stale'], [{ id: 'e'.repeat(32) }, 'custom-stale'],
    [{ referenceIds: ['e'.repeat(32)] }, 'workspace-reference'], [{ effort: 'other' }, 'workspace-model'],
    [{ model: 'other' }, 'workspace-model'], [{ model: '--agent' }, 'invalid']
  ]) assert.equal((await call('start-workspace', { ...data, ...patch })).code, code)
  assert.equal(creates.length, 0)
  assert.equal(launches.length, 0)
  const result = await call('start-workspace', data)
  assert.equal(result.value.attempt.stage, 'sent')
  assert.equal(result.value.attempt.progress, 'updated')
  assert.equal(storage.get('task-board:custom')[0].status, '进行中')
  assert.equal(storage.get('task-board:custom')[0].attachments.length, 2)
  assert.equal(creates[0].name, 'custom-' + ref.id)
  assert.equal(creates[0].open, false)
  const { args, options } = launches[0]
  assert.equal(options.shell, false)
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--worktree')), ['--model', 'sample', '--effort', 'high'])
  const message = args[args.indexOf('--prompt') + 1]
  assert.ok(message.startsWith(data.prompt))
  assert.match(message, /只读查阅/)
  assert.ok(message.endsWith('文件 ' + JSON.stringify(path) + '\n文件夹 ' + JSON.stringify(root)))
  assert.doesNotMatch(message, /不会发送文件内容|undefined|TAPD/)
  assert.equal(JSON.stringify(result).includes(root), false)
  assert.equal(diagnostics.length, 0)
  const next = restart()
  assert.deepEqual(await next('workspace-ticket', { workspaceId }), ref)
  assert.equal((await next('start-workspace', data)).code, 'workspace-stale')
  assert.equal(creates.length, 1)
  assert.equal(launches.length, 1)
})

// 关联模式绝不能回退成创建模式。检查跨项目、并发确认和重启后的重复提交。
test('选择已有工作区时只发送一次，不创建、不改名、不抢焦点', async t => {
  const { call, restart, launches, creates, renames, opens } = fixture(t, receipt, { target: localIdentity })
  const data = { ...start, sourceStatus: 'new', existingWorkspaceId: localIdentity, model: 'sample', effort: 'high' }
  assert.equal((await call('local-workspaces'))[0].id, localIdentity)
  assert.equal((await call('start-workspace', { ...data, destination: other.id })).code, 'workspace-project')
  assert.equal((await call('start-workspace', { ...data, existingWorkspaceId: 'missing' })).code, 'workspace-project')
  const results = await Promise.all([call('start-workspace', data), call('start-workspace', data)])
  const saved = results.find(row => row.ok).value
  assert.equal(saved.attempt.existing, true)
  assert.equal(saved.attempt.progress, undefined)
  assert.equal(saved.attempt.stage, 'sent')
  assert.equal((await restart()('start-workspace', data)).code, 'workspace-stale')
  assert.equal(launches.length, 1)
  assert.equal(launches[0].args[launches[0].args.indexOf('--worktree') + 1], localIdentity)
  assert.deepEqual([creates, renames, opens], [[], [], []])
})

// 本次派发的临时引用按来源账号与工单绑定，不可用于其他工单或在丢失原件后继续静默创建。
test('远端工单的临时文件不会跨任务、失效或落盘复用', { skip: process.platform !== 'darwin' }, async t => {
  const folder = await files.mkdtemp('/tmp/task-folder-')
  t.after(() => files.rm(folder, { recursive: true, force: true }))
  const file = folder + '/参考.txt'
  const { call, storage, creates, launches } = fixture(t, receipt, { picked: [file] })
  const taskId = createHash('sha256').update(JSON.stringify(['tapd', '1', ticket.projectId, ticket.kind, ticket.id]))
    .digest('hex').slice(0, 32)
  const picked = await call('custom-attachments', { action: 'pick', kind: 'file', taskId })
  const data = { ...start, referenceIds: [picked.items[0].id] }
  assert.equal((await call('start-workspace', data)).code, 'workspace-reference')
  await files.writeFile(file, '')
  assert.equal((await call('start-workspace', { ...data, id: '78' })).code, 'workspace-reference')
  assert.equal(creates.length, 0)
  assert.equal((await call('start-workspace', data)).value.attempt.stage, 'sent')
  const { args } = launches[0]
  assert.ok(args[args.indexOf('--prompt') + 1].endsWith(JSON.stringify(file)))
  assert.equal(JSON.stringify([...storage]).includes(file), false)
})

// 模拟 TAPD 的工单、工作流、附件和文件站点。只对本次新建转一次状态，不将签名链接或令牌交给聊天。
test('工作区创建后同步进行中，正文图片与普通附件进入私有清单，失败项明确列出', async t => {
  const { call, creates, launches, restart } = fixture(t)
  let status = 'new'
  let writes = 0
  const file = { workspace_id: 123, entry_id: 456, id: 789, filename: '../../示例.txt' }
  const ok = data => Response.json({ status: 1, data })
  const signed = 'https://file.tapd.cn/attachments/tmp_download/'
  const downloaded = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.host === 'file.tapd.cn') {
      downloaded.push([options.headers, options.redirect])
      if (url.pathname.endsWith('/image')) return new Response(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      return new Response('演示内容')
    }
    assert.equal(url.host, 'api.tapd.cn')
    if (url.pathname === '/attachments') return ok([{ Attachment: file }, { Attachment: { ...file, id: 790, filename: '不可用.zip' } }])
    if (url.pathname === '/attachments/down') return ok({ Attachment: { ...file, download_url: signed + 'file' } })
    if (url.pathname === '/files/get_image') return ok({ Attachment: { workspace_id: 123, download_url: signed + 'image' } })
    if (url.pathname === '/workflows/status_map') return ok({ new: '新建', in_progress: '进行中' })
    if (url.pathname === '/workflows/all_transitions') return ok([{ StepPrevious: 'new', StepNext: 'in_progress' }])
    assert.equal(url.pathname, '/bugs')
    const bug = { id: ticket.id, workspace_id: 123, title: '示例问题', status,
      description: '<img src="/tfl/img/demo.png"><img src="https://example.invalid/demo.png">' }
    if (options.method === 'GET') return ok([{ Bug: bug }])
    assert.equal(creates.length, 1)
    writes++
    status = options.body.get('status')
    return ok({ Bug: bug })
  })
  const data = { ...start, includeTapdFiles: true, sourceStatus: 'new' }
  const result = await call('start-workspace', data)
  const { args } = launches[0]
  const message = args[args.indexOf('--prompt') + 1]
  const index = JSON.parse(message.match(/读取清单 ("[^"]+")/)?.[1] ?? 'null')
  assert.ok(index?.endsWith('/attachments.json'))
  const root = index.slice(0, index.lastIndexOf('/'))
  t.after(() => files.rm(root, { recursive: true, force: true }))
  assert.equal(status, 'in_progress')
  assert.equal(result.value.attempt.progress, 'updated')
  assert.equal(result.value.attempt.attachmentWarning, true)
  assert.doesNotMatch(message, /tmp_download|Bearer|example.invalid/)
  assert.deepEqual(downloaded, [[undefined, 'error'], [undefined, 'error']])
  const manifest = JSON.parse(await files.readFile(index, 'utf8'))
  assert.deepEqual(manifest.map(row => row.file), ['reference-1.txt', '', 'reference-3.png'])
  assert.equal(await files.readFile(root + '/reference-1.txt', 'utf8'), '演示内容')
  assert.equal((await restart()('start-workspace', data)).code, 'workspace-stale')
  assert.equal(writes, 1)
  assert.equal(launches.length, 1)
})

test('新建失败、工作流不允许和未确认送达时不会错误修改状态或重复发任务', async t => {
  const { call, launches } = fixture(t, new Error('未收到回执'))
  let writes = 0
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    if (options.method === 'POST') writes++
    return new Response(null, { status: 403 })
  })
  const data = { ...start, sourceStatus: 'new' }
  assert.equal((await call('start-workspace', { ...data, destination: '不存在' })).ok, false)
  const result = await call('start-workspace', data)
  assert.equal(result.value.attempt.progress, 'blocked')
  assert.equal((await call('start-workspace', data)).code, 'workspace-stale')
  assert.equal(launches.length, 1)
  assert.equal(writes, 0)
})

// GitHub 只标注本机进度；Jira 按已确认的目标流转，使用操作编号，必填字段不可跳过。
test('按来源更新进行中，GitHub 不写远端，Jira 核实版本并回读状态', async t => {
  const sources = {
    'task-source-github': { provider: 'github', repository: 'example/demo', token: '', projectId: '123' },
    'task-source-jira': { provider: 'jira', site: 'example.atlassian.net', project: 'APP', scoped: false,
      email: 'sample@example.invalid', token: 'example', projectId: '123' }
  }
  const { call } = fixture(t, receipt, { sources })
  let status = { name: 'To Do', id: '91' }
  const next = { name: 'In Progress', id: '92' }
  const writes = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.hostname, 'example.atlassian.net')
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body))
      status = next
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith('/transitions')) return Response.json({ transitions: [
      { id: '37', name: '开始', to: next }, { id: '38', name: '需要补充', to: next, fields: { other: { required: true } } }
    ] })
    return Response.json({ key: 'APP-456', fields: { summary: '示例', status, issuetype: { name: 'Task' }, updated: 'v1' } })
  })
  const github = await call('start-workspace', { ...start, kind: 'github', sourceStatus: '开放' })
  assert.equal(github.value.attempt.progress, 'local')
  assert.equal(writes.length, 0)
  const detail = await call('source-item', { provider: 'jira', projectId: start.projectId, id: start.id })
  const jira = await call('start-workspace', { ...start, kind: 'jira', sourceStatus: 'To Do', sourceVersion: detail.value.editVersion })
  assert.equal(jira.value.attempt.progress, 'updated')
  assert.deepEqual(writes, [{ transition: { id: '37' } }])
})

// 每次派发使用不同的随机编号。仅凭工作区空闲、工具输出和其他任务的成功消息都不能合并。
for (const verdict of ['verified', 'bare', 'wrong-chat', 'no-marker', 'wrong-id', 'no-test', 'wrong-role', 'changed', 'uncertain', 'conflict', 'disabled']) {
  test('自动合并只接受匹配的修复回执 ' + verdict, async t => {
    const parent = '1'.repeat(40)
    const tip = '2'.repeat(40)
    const scope = 'a'.repeat(64)
    const chat = 'orca_session_id:00000000-0000-4000-8000-000000000002'
    const calls = []
    let count = 0
    const faults = {
      target: localIdentity, rows: [{ id: localIdentity, name: '示例工作区', kind: 'worktree', projectId: local.id,
        hostId: 'local', path: join(homedir(), 'orca', 'workspaces', 'sample-project', 'example') }],
      repair(args, options, done) {
        calls.push({ args, options })
        if (args[0] === '--plan-verified') return done(null, JSON.stringify({
          parent, scope, workspace: createHash('sha256').update(workspaceId).digest('hex')
        }))
        if (args[0] === '--merge-verified' && verdict === 'conflict') return done({ code: 3 }, 'REPAIR_CONFLICT\n')
        if (args[0] === '--merge-verified') return done(null, verdict === 'uncertain' ? '' : 'VERIFIED_MERGE ' + tip)
        const reply = result => done(null, JSON.stringify({ ok: true, result }))
        // 列表和详情接口的前缀可能不同，必须比较 UUID 本身。
        const info = { kind: 'chat', agent: 'codex', orcaSessionId: verdict === 'bare' && args[1] === 'list' ? chat.slice(-36) : chat, state: 'done' }
        if (args[1] === 'read') {
          assert.equal(args[2], chat.slice(-36))
          assert.equal(args.at(4), '1')
        }
        if (args[1] === 'list') return reply({ agents: [{ ...info, hostId: 'local', worktreeId: workspaceId }],
          truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: [] } })
        const id = launches[0].args.at(-2).match(/ORCA_FIX_VERIFIED ([a-f0-9-]+)/)[1]
        const tested = verdict === 'no-test' ? '' : '验证通过：示例回归测试\n'
        const marker = 'ORCA_FIX_VERIFIED ' + (verdict === 'wrong-id' ? 'bad' : id) + ' ' + tip
        const skip = verdict === 'no-marker' || (verdict === 'changed' && count++ > 0)
        return reply({ ...info, ...(verdict === 'wrong-chat' ? { orcaSessionId: chat.slice(0, -1) + '3' } : {}),
          entries: [{ kind: 'message', role: verdict === 'wrong-role' ? 'user' : 'assistant',
          text: skip ? '需要确认' : tested + marker }] })
      }
    }
    const { call, launches, storage } = fixture(t, receipt, faults)
    const result = await call('start-workspace', { ...start, autoMerge: verdict !== 'disabled' })
    assert.equal(result.value.attempt.stage, 'sent')
    await setImmediate()
    if (verdict === 'wrong-chat') {
      assert.equal(calls.some(c => c.args[0] === '--merge-verified'), false)
      assert.equal(calls.some(c => c.args[1] === 'read'), true)
      return
    }
    if (verdict === 'disabled') {
      assert.equal(calls.length, 0)
      assert.doesNotMatch(launches[0].args.at(-2), /ORCA_FIX_VERIFIED/)
      return
    }
    const writes = calls.filter(c => c.args[0] === '--merge-verified')
    const [state] = await call('workspace-states', { refs: [ticket] })
    assert.equal(writes.length, ['verified', 'bare', 'uncertain', 'conflict'].includes(verdict) ? 1 : 0)
    assert.equal(state.repairStatus, ({ verified: 'merged', bare: 'merged', changed: 'paused', uncertain: 'uncertain', conflict: 'conflict' })[verdict] ?? 'unverified')
    if (writes.length) {
      assert.equal(writes[0].options.env.TASK_BOARD_REPAIR_PARENT, parent)
      assert.equal(writes[0].options.env.TASK_BOARD_REPAIR_SCOPE, scope)
      assert.equal(writes[0].options.env.TASK_BOARD_REPAIR_TIP, tip)
      assert.equal(writes[0].options.env.GIT_ALLOW_PROTOCOL, '')
      assert.equal(writes[0].options.shell, false)
    }
    assert.equal(JSON.stringify([...storage]).includes('示例回归测试'), false)
    assert.equal(calls.some(c => c.args.includes('--cleanup')), false)
  })
}

test('重启后按队列串行合并，写入中断不重放，未启用的旧工作区不参与', async t => {
  // 只让后台轮询器运行，预热、宿主命令和外部服务都不访问本机。
  const timers = []
  t.mock.method(globalThis, 'setInterval', callback => { timers.push(callback); return { unref() {} } })
  t.mock.method(processes, 'spawn', () => { throw new Error('不启动原生窗口') })
  t.mock.method(files, 'realpath', async () => '/Applications/Orca.app/Contents/Resources/bin/orca')
  t.mock.method(files, 'access', async () => {})
  // 只拦截设置文件，保留附件沙箱内的真实读写。
  const read = files.readFile
  t.mock.method(files, 'readFile', (file, ...args) =>
    String(file).endsWith('/task-board/projects.json') ? Promise.resolve(rules) : read(file, ...args))
  const storage = new Map()
  const rows = []
  const pending = []
  const keys = []
  const attempts = []
  for (let i = 0; i < 8; i++) {
    const key = 'workspaces:1:123:bug:' + i
    const id = localIdentity.slice(-36, -1) + i
    const address = 'identity:wt2:local:' + id
    rows.push({ id: address, kind: 'worktree', projectId: local.id, hostId: 'local',
      path: join(homedir(), 'orca', 'workspaces', 'sample-project', 'sample-' + i) })
    const attempt = { id, stage: 'sent', destination: local.id, workspace: { id: address, name: '示例' },
      repair: { scope: 'a'.repeat(64), parent: '1'.repeat(40), workspace: createHash('sha256').update('workspace' + i).digest('hex') } }
    storage.set('chat:' + key, attempt)
    attempts.push(attempt)
    keys.push('repair:' + key)
    // 只恢复等待中的任务。暂停或写入结果不明的记录不重放。
    if (i !== 3) storage.set(keys[i], { id, created: Date.now() - (i === 5 ? 90_000_000 : 0),
      phase: i === 2 ? 'merging' : i < 2 ? 'waiting' : 'paused',
      ...(i === 4 ? { sessionChecked: true } : i === 6 ? { chat: 'd'.repeat(64) } : i === 7 ? { tip: '1'.repeat(40) } : {}) })
  }
  let ready = false
  let waitState = 'waiting'
  t.mock.method(processes, 'execFile', (file, args, options, done) => {
    if (args[0] === '--merge-verified') {
      pending.push({ done, tip: options.env.TASK_BOARD_REPAIR_TIP })
      return {}
    }
    const i = Number(args[1] === 'list' ? args[3].at(-1) : args[2].at(-1))
    const agent = { orcaSessionId: attempts[i].id, kind: 'chat', agent: 'codex',
      worktreeId: 'workspace' + i, hostId: 'local', state: ready ? 'done' : waitState }
    const value = args[1] === 'list'
      ? { agents: [agent], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: [] } }
      : { ...agent, entries: [{ kind: 'message', role: 'assistant',
        text: '验证通过：示例回归测试\nORCA_FIX_VERIFIED ' + attempts[i].id + ' ' + String(i + 2).repeat(40) }] }
    done(null, JSON.stringify({ ok: true, result: value }))
  })
  activate({
    commands: { register() {} }, panels: { handle() {} }, secrets: { get: async () => null },
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, structuredClone(value)) },
    host: { call: async name => name === 'storage.keys' ? { keys: [...storage.keys()] } : { workspaces: rows, truncated: false } }
  })
  await setImmediate()
  assert.equal(storage.get(keys[2]).phase, 'uncertain')
  assert.equal(pending.length, 0)
  for (const value of ['blocked', 'working']) {
    assert.equal(storage.get(keys[1]).phase, 'waiting')
    waitState = value
    for (const run of timers) run()
    await setImmediate()
    assert.equal(pending.length, 0)
  }
  ready = true
  for (const run of timers) run()
  await setImmediate()
  assert.equal(pending.length, 1)
  assert.equal(storage.get(keys[1]).phase, 'queued')
  pending[0].done(null, 'VERIFIED_MERGE ' + pending[0].tip)
  await setImmediate()
  assert.equal(pending.length, 2)
  pending[1].done(new Error('模拟预检失败'), '')
  await setImmediate()
  for (const run of timers) run()
  await setImmediate()
  assert.equal(pending.length, 2)
  assert.deepEqual(keys.map(key => storage.get(key)?.phase), ['merged', 'uncertain', 'uncertain', undefined,
    'paused', 'paused', 'paused', 'paused'])
  assert.equal(storage.get(keys[0]).sessionChecked, true)
})
