import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { items, setup } from './panel-fixture.mjs'

// 同一工单跨状态返回时去重，下一页只继续还有内容的查询。
test('TAPD 项目状态同时勾选两项，独立翻页，切换类型重置状态', async t => {
  const rows = items.map((item, index) => ({ ...item, modified: 'v1', status: index ? 'new' : 'fixed' }))
  const { window, get, requests } = await setup({ handlers: {
    items: ({ status }) => ({ ok: true, value: { items: rows, hasMore: status === 'new' } })
  } })
  t.after(() => window.happyDOM.close())
  const calls = () => requests.filter(row => row.name === 'items').map(row => row.data)
  get('#item-status input[value="new"]').click()
  get('#item-status input[value="fixed"]').click()
  get('#filters').dispatchEvent(new window.Event('submit', { cancelable: true }))
  await setImmediate()
  assert.deepEqual(calls().slice(-2).map(row => row.status), ['new', 'fixed'])
  assert.equal(window.document.querySelectorAll('#item-results .ticket-body').length, 2)
  get('#more-items').click()
  await setImmediate()
  assert.equal(calls().at(-1).status, 'new')
  assert.equal(calls().at(-1).page, 2)
  get('#kinds [data-kind="bug"]').click()
  await setImmediate()
  assert.equal(calls().at(-1).status, undefined)
})
