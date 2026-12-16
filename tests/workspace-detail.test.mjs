import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup, project, items } from './panel-fixture.mjs'

test('聚焦关联工作区自动显示对应缺陷，同时保护浏览位置、负责人选择和评论草稿', async t => {
  // 初次聚焦发生在连接完成之前。关联项目和当前列表不同，不能沿用列表的项目或工单类型。
  const target = { id: '789', name: '关联项目' }
  const ticket = { projectId: target.id, kind: 'bug', id: '456' }
  const links = { first: ticket, second: { ...ticket, id: '457' }, late: { ...ticket, id: '458' } }
  const slow = Promise.withResolvers()
  const ok = value => ({ ok: true, value })
  let conflict = true
  let todoRequests = 0
  const loading = Promise.withResolvers()
  const { window, get, requests, focus, storage } = await setup({
    focused: 'first',
    handlers: {
      projects: () => ok([project, target]),
      // 第一次待办数据尚未返回就切换工作区，返回列表后应重新请求而非停在加载状态。
      'todo-list': () => ++todoRequests === 1 ? loading.promise :
        ok({ items, count: items.length, progress: { loading: false }, types: ['BUG'] }),
      'workspace-ticket': ({ workspaceId }) => links[workspaceId] ?? null,
      item: ({ id }) => id === '458' ? slow.promise : ok({
        ...items.find(item => item.id === id), assignee: 'member-a', modified: 'v1'
      }),
      members: () => ok([{ name: '成员甲', nick: 'member-a' }, { name: '成员乙', nick: 'member-b' }]),
      edit: ({ fields }) => conflict ? { ok: false, code: 'conflict' } : ok({ ...fields, modified: 'v2' })
    }
  })
  t.after(() => window.happyDOM.close())
  const calls = name => requests.filter(row => row.name === name).map(row => row.data)
  assert.equal(get('#detail').hidden, false)
  assert.match(get('#item-reference').textContent, /关联项目 · 缺陷 #456/)
  assert.deepEqual(calls('item'), [ticket])
  assert.equal(storage.has('selected-project:1'), false)
  assert.equal(calls('members').length, 0)

  // 展开后可以查找和取消。切换工作区不得销毁正在选择的人员或代为提交。
  get('.assignee-toggle').click()
  await setImmediate()
  assert.deepEqual(calls('members'), [{ projectId: target.id }])
  assert.equal(get('.assignee-picker option').disabled, true)
  focus('second')
  await setImmediate()
  assert.equal(get('.assignee-picker').hidden, false)
  assert.match(get('#workspace-ticket').textContent, /457/)
  get('.assignee-picker .quiet').click()
  assert.deepEqual(calls('edit'), [])
  get('#workspace-ticket').click()
  await setImmediate()
  assert.equal(get('#item-title').textContent, items[1].title)
  get('.assignee-toggle').click()
  await setImmediate()
  const search = get('.assignee-picker input')
  search.value = '乙'
  search.dispatchEvent(new window.Event('input'))
  const select = get('.assignee-picker select')
  assert.equal(select.options.length, 1)
  const confirm = get('.assignee-picker .primary')
  assert.equal(confirm.disabled, true)
  select.value = 'member-b'
  select.dispatchEvent(new window.Event('change'))
  assert.equal(confirm.disabled, false)
  // 改用拼音搜索时即使匹配到同一人也必须重新选中，输入过程不重新请求成员或发起写入。
  const loads = calls('members').length
  search.value = 'CY Y'
  search.dispatchEvent(new window.Event('input'))
  assert.equal(select.options.length, 1)
  assert.equal(select.options[0].value, 'member-b')
  assert.equal(confirm.disabled, true)
  assert.equal(calls('members').length, loads)
  assert.deepEqual(calls('edit'), [])
  select.value = 'member-b'
  select.dispatchEvent(new window.Event('change'))
  confirm.click()
  await setImmediate()
  assert.match(get('.assignee-picker p').textContent, /已变更/)
  assert.equal(get('.assignee-toggle').textContent, 'member-a')
  assert.deepEqual(calls('edit'), [{ ...links.second, expectedModified: 'v1', fields: { assignee: 'member-b' } }])
  conflict = false
  confirm.click()
  await setImmediate()
  assert.equal(get('.assignee-toggle').textContent, 'member-b')
  assert.equal(get('.assignee-picker').hidden, true)

  // 慢请求不能倒灌，重复工作区事件不能打断手工返回。无关联时还原原来的待办列表。
  get('#detail-back').click()
  await setImmediate()
  get('#show-todos').click()
  await setImmediate()
  focus('second')
  await setImmediate()
  assert.equal(get('#todos').hidden, false)
  assert.equal(calls('item').length, 2)
  focus('late')
  await setImmediate()
  assert.equal(get('#panel').inert, false)
  focus('first')
  await setImmediate()
  slow.resolve(ok({ id: '458', title: '迟到的缺陷' }))
  await setImmediate()
  assert.equal(get('#item-title').textContent, items[0].title)
  const draft = get('#comment-form textarea')
  draft.value = '未提交的草稿'
  focus('second')
  await setImmediate()
  assert.equal(draft.value, '未提交的草稿')
  assert.equal(get('#item-title').textContent, items[0].title)
  draft.value = ''
  focus(null)
  await setImmediate()
  assert.equal(get('#todos').hidden, false)
  assert.equal(get('#workspace-ticket').hidden, true)
  assert.equal(todoRequests, 2)
  assert.equal(get('#todo-results').children.length, 2)
  loading.resolve(ok({ items: [], count: 0, progress: { loading: false }, types: [] }))
  await setImmediate()
  assert.equal(get('#todo-results').children.length, 2)
  for (const action of ['comment', 'open-workspace', 'start-workspace', 'retry-chat']) {
    assert.deepEqual(calls(action), [])
  }
})
