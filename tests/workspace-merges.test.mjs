import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import activate from '../worker.mjs'
import { setup } from './panel-fixture.mjs'

const ticket = { projectId: '123', kind: 'bug', id: '456' }
const branch = 'fix/tapd-123-bug-456'

/** 仅在隔离的临时仓库构造历史，禁用系统配置、全局身份和钩子，不接触真实仓库或远端。 */
async function history(t) {
  const path = await mkdtemp(join(tmpdir(), 'tapd-merge-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const git = (...args) => execFileSync('/usr/bin/git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture', '-c', 'user.email=fixture.invalid', ...args
  ], { cwd: path, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q', '--initial-branch=main')
  git('commit', '--allow-empty', '-qm', 'base')
  git('switch', '-qc', branch)
  const storage = new Map([['workspaces:1:123:bug:456', [{ id: 'original', name: 'fixture' }]]])
  const row = { id: 'original', kind: 'worktree', hostId: 'local', projectId: 'repo', path }
  // 每次重启插件，仅保留模拟宿主存储，验证历史标记能跨进程保留。
  async function check(workspaceId = 'original', account = '1') {
    const handlers = new Map()
    activate({
      panels: { handle: (name, handler) => handlers.set(name, handler) },
      secrets: { get: async () => JSON.stringify({ id: account, author: 'fixture', token: 'fixture' }) },
      storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
      host: { call: async name => {
        assert.equal(name, 'workspace.list')
        return { workspaces: [row], truncated: false }
      } }
    })
    const links = [{ ...ticket, workspaceId: workspaceId || undefined }]
    return (await handlers.get('workspace-merges')({ links }))[0]
  }
  return { git, check, row, storage }
}

test('合并之后另有提交仍标记，历史不传给重建区或其他账号', async t => {
  const { git, check, row, storage } = await history(t)
  assert.equal(await check(), false)
  git('commit', '--allow-empty', '-qm', 'fix')
  assert.equal(await check(), false)
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', '-m', 'merge', branch)
  git('switch', '-q', branch)
  git('commit', '--allow-empty', '-qm', 'follow-up')
  // 已合并的提交在当前 HEAD 之前，首次检查也应能认出。远端或无关联时禁止借用本机路径。
  row.hostId = 'ssh:fixture'
  assert.equal(await check(), false)
  row.hostId = 'local'
  assert.equal(await check('unlinked'), false)
  assert.equal(await check(), true)
  git('reflog', 'expire', '--expire=now', '--all')
  assert.equal(await check(), true)
  assert.equal(await check(''), true)
  row.id = 'new'
  const previous = storage.get('workspaces:1:123:bug:456')
  storage.set('workspaces:1:123:bug:456', [{ id: 'new', name: 'fixture' }, ...previous])
  assert.equal(await check('new'), false)
  // 账号切换后，即使关联的是相同工作区，也不能读取其他账号保存的标记。
  row.id = 'original'
  storage.set('workspaces:2:123:bug:456', previous)
  assert.equal(await check('original', '2'), false)
})

test('普通拉入上游不能算工作区已合并，快进合入另一分支才标记', async t => {
  const { git, check } = await history(t)
  git('switch', '-q', 'main')
  git('commit', '--allow-empty', '-qm', 'upstream')
  git('switch', '-q', branch)
  git('merge', '--ff-only', 'main')
  assert.equal(await check(), false)
  git('commit', '--allow-empty', '-qm', 'fix')
  git('switch', '-q', 'main')
  git('merge', '--ff-only', branch)
  assert.equal(await check(), false)
  git('switch', '-q', branch)
  assert.equal(await check(), true)
})

test('卡片合并核验不阻塞打开入口，详情按工作区独立显示，保留回执警告', async t => {
  const pending = Promise.withResolvers()
  const { window, get, requests } = await setup({
    handlers: {
      'workspace-states': () => [{ workspaceId: 'original', attention: true }, { workspaceId: 'other' }],
      'workspace-merges': ({ links }) => pending.promise.then(() => links.map(link => link.workspaceId === 'original')),
      workspaces: () => ({ links: [{ id: 'original', name: 'fixture' }, { id: 'other', name: 'new' }] })
    }
  })
  t.after(() => window.happyDOM.close())
  get('#show-todos').click()
  await setImmediate()
  const list = get('#todo-results')
  assert.equal(list.querySelectorAll('.workspace-button').length, 2)
  assert.equal(list.querySelector('.merged'), null)
  pending.resolve()
  await setImmediate()
  assert.equal(list.querySelectorAll('.merged').length, 1)
  assert.match(list.firstElementChild.textContent, /已合并过.*详情待核实/)
  list.querySelector('.ticket-body').click()
  await setImmediate()
  const detail = get('#linked-workspaces')
  assert.equal(detail.querySelectorAll('.merged').length, 1)
  assert.match(detail.querySelector('.workspace-row').textContent, /已合并过.*打开工作区/)
  assert.match(detail.lastElementChild.textContent, /已创建工作区/)
  assert.ok(requests.some(({ name, data }) => name === 'workspace-merges' && data.links.length === 2))
  assert.ok(!requests.some(({ name }) => ['start-workspace', 'edit', 'open-workspace'].includes(name)))
})
