import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup, items, project } from './panel-fixture.mjs'

// 只在真实侧栏 DOM 和内存桥上切换聚焦，旧工单详情即使延迟返回也不能覆盖新任务。
test('侧栏只显示当前工作区的任务，未关联时没有项目列表，支持跨来源和草稿恢复', async t => {
  const pending = Promise.withResolvers()
  const external = { id: '31', name: 'sample/issues' }
  const refs = {
    custom: { projectId: '1', kind: 'custom', id: 'a'.repeat(32) },
    first: { projectId: project.id, kind: 'bug', id: items[0].id },
    late: { projectId: project.id, kind: 'bug', id: items[1].id },
    github: { projectId: external.id, kind: 'github', id: '24' }
  }
  const ok = value => ({ ok: true, value })
  const { window, get, requests, focus } = await setup({ sidebar: true, focused: 'unlinked', handlers: {
    'workspace-ticket': ({ workspaceId }) => refs[workspaceId] ?? null,
    'custom-tasks': () => ({ ok: true, rows: [{ id: refs.custom.id, title: '示例本机任务', priority: '高', status: '待处理',
      description: '<b>本机描述</b>', attachments: [{ kind: 'folder', name: '设计资料' }] }] }),
    item: ({ id }) => id === items[1].id ? pending.promise : ok(items[0]),
    'source-config': () => ok(external),
    'source-item': () => ok({ id: '24', key: '#24', title: '示例问题', description: '示例描述', url: 'https://example.invalid' })
  } })
  t.after(() => window.happyDOM.close())
  assert.deepEqual(requests.map(row => row.name), ['workspace-ticket'])
  assert.equal(get('#source-tabs').hidden, true)
  assert.equal(get('#list-navigation').hidden, true)
  assert.match(get('#workspace-message').textContent, /没有关联/)
  focus('first')
  await setImmediate()
  assert.equal(get('#item-title').textContent, items[0].title)
  assert.equal(get('#workspace-actions').hidden, true)
  assert.equal(get('#detail-back').hidden, true)
  get('#comment-form textarea').value = '示例草稿'
  focus('late')
  await setImmediate()
  assert.equal(get('#detail').hidden, true)
  focus('github')
  await setImmediate()
  pending.resolve(ok(items[1]))
  await setImmediate()
  assert.equal(get('#item-title').textContent, '示例问题')
  assert.equal(get('#comments-section').hidden, true)
  assert.equal(get('#edit').hidden, true)
  focus('first')
  await setImmediate()
  assert.equal(get('#comment-form textarea').value, '示例草稿')
  // 自定义关联无需请求来源平台，文本与文件夹名称只通过安全节点显示。
  focus('custom')
  await setImmediate()
  assert.match(get('#workspace-message').textContent, /示例本机任务.*<b>本机描述<\/b>.*设计资料/)
  assert.equal(get('#workspace-message b'), null)
  focus(null)
  await setImmediate()
  assert.equal(get('#workspace-empty').hidden, false)
  assert.equal(get('#detail').hidden, true)
  assert.equal(get('#list').hidden, true)
  assert.ok(requests.every(row => !['items', 'todo-list', 'source-items', 'start-workspace', 'comment'].includes(row.name)))
})
