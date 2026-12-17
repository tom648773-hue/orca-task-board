import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup } from './panel-fixture.mjs'

// 模拟实际侧栏，所有接口和建区回执都在内存中完成，切换来源不能误用未连接的 TAPD。
test('未登录 TAPD 也可切换来源、配置仓库、查看详情并带参考启动，旧连接响应不能抢焦点', async t => {
  const slowJira = Promise.withResolvers()
  const project = { name: 'example/sample', id: '81' }
  const item = { id: '24', key: '#24', kind: 'github', title: '示例问题', typeLabel: 'Issue', isBug: true,
    url: 'https://github.com/example/sample/issues/24', status: '开放', assignee: '', modified: '2026-01-01' }
  const { window, get, starts, requests, focus } = await setup({ handlers: {
    connection: () => ({ account: null }),
    'source-config': data => data.provider === 'jira' ? slowJira.promise : { ok: true, value: null },
    'source-connect': () => ({ ok: true, value: { project, items: [item], cursor: null } }),
    'source-item': () => ({ ok: true, value: { ...item, description: '示例 Map<Key, Value>' } }),
    'orca-projects': () => ({ destinations: [{ id: 'sample-repo', name: 'sample', hostId: 'local' }] })
  } })
  t.after(() => window.happyDOM.close())
  assert.equal(get('#connection').hidden, false)
  get('#tab-jira').click()
  get('#tab-github').click()
  await setImmediate()
  slowJira.resolve({ ok: true, value: null })
  await setImmediate()
  assert.equal(get('#source-title').textContent, '连接 GitHub')
  assert.equal(get('#github-fields').disabled, false)
  assert.equal(get('#jira-fields').disabled, true)
  assert.equal(get('#source-token').required, false)
  get('[name=repository]').value = project.name
  get('#source-save').click()
  await setImmediate()
  assert.deepEqual(requests.find(row => row.name === 'source-connect')?.data,
    { provider: 'github', repository: project.name, token: '' })
  assert.equal(get('#source-token').value, '')
  assert.equal(get('#source-tasks').hidden, false)
  // 连接成功后标签前移，选中项不变，方向键从视觉顺序中的下一个来源开始。
  assert.deepEqual([...get('#source-tabs').children].map(tab => tab.dataset.source), ['github', 'tapd', 'jira'])
  assert.equal(get('#tab-github').getAttribute('aria-selected'), 'true')
  get('#source-results .ticket-body').click()
  await setImmediate()
  assert.equal(get('#edit').hidden, true)
  assert.equal(get('#comments-section').hidden, true)
  assert.match(get('#item-description').textContent, /Map<Key, Value>/)
  get('#start').click()
  await setImmediate()
  assert.equal(get('#workspace').hidden, false)
  get('#repair-reference').value = '参考另一端实现'
  get('#confirm-start').click()
  await setImmediate()
  assert.equal(starts.length, 1)
  assert.equal(starts[0].data.destination, 'sample-repo')
  assert.equal(starts[0].data.kind, 'github')
  assert.match(starts[0].data.prompt, /GitHub #24/)
  assert.match(starts[0].data.prompt, /参考另一端实现/)
  assert.match(starts[0].data.prompt, /Map<Key, Value>/)
  assert.equal(get('#source-list').hidden, false)
  get('#tab-jira').click()
  await setImmediate()
  assert.equal(get('#jira-fields').hidden, true)
  assert.equal(requests.some(row => row.name === 'jira-start'), false)
  get('#jira-token').click()
  assert.equal(get('#jira-fields').hidden, false)
  assert.equal(get('#source-token').required, true)
  // 切换后收到其他来源的建区回执和聚焦变化，不得覆盖 Jira 表单。
  starts[0].resolve({ ok: true, value: { saved: true, linkSaved: true,
    attempt: { stage: 'sent', id: 'example', workspace: { id: 'created' } } } })
  focus('created')
  await setImmediate()
  assert.equal(get('#tab-jira').getAttribute('aria-selected'), 'true')
  assert.equal(get('#source-title').textContent, '连接 Jira')
  get('#tab-jira').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft' }))
  assert.equal(get('#tab-tapd').getAttribute('aria-selected'), 'true')
  assert.equal(get('#connection').hidden, false)
  assert.ok(!requests.some(row => ['item', 'media-list', 'comments', 'edit', 'status-change'].includes(row.name)))
})
