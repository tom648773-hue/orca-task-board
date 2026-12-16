import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import activate from '../worker.mjs'

test('sparse TAPD responses cross the Orca panel bridge', async (t) => {
  const projectId = '80000001'
  const id = '8000000000000000002'
  const story = { id, workspace_id: projectId, name: 'Example story' }
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin + url.pathname, 'https://api.tapd.cn/stories')
    const data = options.method === 'POST' ? { Story: story } : [{ Story: story }]
    return Response.json({ status: 1, data })
  })
  const handlers = new Map()
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    secrets: {
      get: async () => JSON.stringify({ id: '19', author: 'test', token: 'fixture-token' })
    }
  })
  const scope = { projectId, kind: 'story' }
  // Orca validates structured-cloned responses with z.json() before delivery.
  const call = async (name, payload) => {
    const bridge = z.json().safeParse(await handlers.get(name)(payload))
    assert.ok(bridge.success, `Orca rejected the ${name} response as non-JSON`)
    return bridge.data
  }
  const list = await call('items', { ...scope, page: 1 })
  const detail = await call('item', { ...scope, id })
  const created = await call('create', { ...scope, fields: { title: story.name } })

  for (const result of [list, detail, created]) {
    assert.equal(result.ok, true)
  }
  for (const item of [list.value.items[0], detail.value, created.value]) {
    assert.equal(item.id, id)
    assert.equal(item.title, story.name)
    assert.equal(Object.hasOwn(item, 'details'), false)
    assert.equal(Object.hasOwn(item, 'description'), false)
  }
})

test('读取缺陷时保留原题，空标题不阻断同页其他工单', async t => {
  const projectId = '123'
  const titles = ['', '  示例 / # 🔎  ', null]
  // 所有响应在本地生成，读取契约的调整不能触发真实请求。
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 1,
    data: titles.map((title, index) => ({ Bug: { id: String(index + 1), workspace_id: projectId, title } }))
  }))
  const handlers = new Map()
  activate({
    panels: { handle: (key, handler) => handlers.set(key, handler) },
    secrets: { get: async () => JSON.stringify({ id: '1', author: 'fixture', token: 'fixture' }) }
  })
  const list = await handlers.get('items')({ projectId, kind: 'bug', page: 1 })
  assert.deepEqual(list.value.items.map(row => row.title), ['', titles[1], ''])
})

test('更换缺陷负责人只写入 current_owner，稀疏回执重新读取，版本冲突不提交', async t => {
  const ref = { projectId: '123', kind: 'bug', id: '456' }
  const identity = { id: ref.id, workspace_id: ref.projectId }
  const fields = { assignee: 'member-b' }
  const writes = []
  let reads = 0
  let staleOwner = false
  // 模拟 TAPD 写入成功但只回传工单号。回读应更新版本，并规范化成员名末尾的分号。
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(input).pathname, '/bugs')
    if (options.method === 'POST') {
      writes.push(Object.fromEntries(options.body))
      return Response.json({ status: 1, data: { Bug: identity } })
    }
    reads++
    const Bug = { ...identity, title: '示例缺陷', current_owner: writes.length && !staleOwner ? 'member-b;' : 'member-a;',
      modified: writes.length ? 'v2' : 'v1' }
    return Response.json({ status: 1, data: [{ Bug }] })
  })
  const handlers = new Map()
  activate({
    panels: { handle: (key, handler) => handlers.set(key, handler) },
    secrets: { get: async () => JSON.stringify({ id: '1', author: 'fixture', token: 'fixture' }) }
  })
  const edit = () => handlers.get('edit')({ ...ref, expectedModified: 'v1', fields })
  const saved = await edit()
  assert.equal(saved.value.assignee, fields.assignee)
  assert.equal(saved.value.modified, 'v2')
  assert.equal(reads, 2)
  assert.deepEqual(await edit(), { ok: false, code: 'conflict' })
  assert.deepEqual(writes, [{ ...identity, current_user: 'fixture', current_owner: fields.assignee }])
  // 服务器接受请求但回读仍为原负责人时，禁止把用户选择当作成功回执。
  staleOwner = true
  const uncertain = await handlers.get('edit')({ ...ref, expectedModified: 'v2', fields })
  assert.deepEqual(uncertain, { ok: false, code: 'assignee-unconfirmed' })
  assert.equal(writes.length, 2)
})
