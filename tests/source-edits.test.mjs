import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup } from './panel-fixture.mjs'

// 真实表单配合内存接口，浏览和打开选择器都不得产生写请求。
test('Jira 切换项目后重新加载状态多选，状态和成员必须确认后才提交', async t => {
  const ok = value => ({ ok: true, value })
  const writes = []
  let project = { name: 'APP', id: '81' }
  let item = { id: '24', key: 'WEB-24', kind: 'jira', title: '示例问题', typeLabel: 'Bug',
    url: 'https://example.atlassian.net/browse/WEB-24', status: '开放', statusId: '11',
    canEdit: true, editVersion: '1', assigneeIds: [], assignee: '', modified: 'v1' }
  const { window, get, requests } = await setup({ handlers: {
    'source-config': () => ok(project),
    'source-projects': () => ok([{ id: 'WEB', name: 'WEB · 网页' }]),
    'source-select': data => {
      project = { name: data.project, id: '82' }
      return ok({ project, items: [item], cursor: null })
    },
    'source-items': () => ok({ items: [item], cursor: null }),
    'source-statuses': () => ok([{ id: '11', label: '开放' }, { id: '12', label: '关闭' }]),
    'source-item': () => ok(item),
    'source-status-options': () => ok([{ id: '33', target: '12', label: '关闭' }]),
    'source-members': () => ok({ items: [{ name: '成员甲', nick: 'sample' }] }),
    'source-update': data => {
      writes.push(data)
      item = data.field === 'status' ? { ...item, statusId: '12', status: '关闭', editVersion: '2' }
        : { ...item, assignee: '成员甲', assigneeIds: ['sample'], editVersion: '3' }
      return ok(item)
    }
  } })
  t.after(() => window.happyDOM.close())
  get('#tab-jira').click()
  await setImmediate()
  get('#source-switch').click()
  await setImmediate()
  const select = get('#source-projects select')
  select.value = 'WEB'
  select.dispatchEvent(new window.Event('change'))
  await setImmediate()
  assert.equal(get('#source-title').textContent, 'WEB')
  const menu = get('#source-filter details')
  menu.open = true
  menu.dispatchEvent(new window.Event('toggle'))
  await setImmediate()
  get('#source-filter input[value="11"]').click()
  get('#source-filter input[value="12"]').click()
  await setImmediate()
  assert.deepEqual(requests.filter(row => row.name === 'source-items').at(-1).data,
    { provider: 'jira', projectId: '82', all: false, statuses: ['11', '12'] })
  // 项目列表的状态和负责人条件叠加，转交成功后不再显示在未分配列表中。
  get('#source-assignee input[value="unassigned"]').click()
  get('#source-results .ticket-body').click()
  await setImmediate()
  get('#load-status').click()
  await setImmediate()
  get('#status-options').value = '33'
  assert.equal(writes.length, 0)
  get('#status-form').dispatchEvent(new window.Event('submit', { cancelable: true }))
  await setImmediate()
  assert.deepEqual(writes[0], { provider: 'jira', projectId: '82', id: '24', field: 'status', expected: '1', value: '33' })
  get('.assignee-toggle').click()
  await setImmediate()
  const members = get('.assignee-picker select')
  members.value = 'sample'
  members.dispatchEvent(new window.Event('change'))
  assert.equal(writes.length, 1)
  get('.assignee-picker .primary').click()
  await setImmediate()
  assert.deepEqual(writes[1], { provider: 'jira', projectId: '82', id: '24', field: 'assignee', expected: '2', value: 'sample' })
  assert.equal(get('.assignee-toggle').textContent, '成员甲')
  get('#detail-back').click()
  await setImmediate()
  assert.equal(get('#source-results .ticket-body'), null)
  get('#source-assignee input[value="member:sample"]').click()
  assert.ok(get('#source-results .ticket-body'))
  assert.equal(writes.length, 2)
})
