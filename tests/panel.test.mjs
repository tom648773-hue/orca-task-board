import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup, project, items } from './panel-fixture.mjs'

test('待办保存选择，确认后可以立即处理下一张工单，乱序回执只更新原卡片', async () => {
  const { window, storage, requests, starts, get } = await setup()
  get('#show-todos').click()
  await setImmediate()
  // 首次查询就应用上次保存的自定义类型、项目和排序，不先发送一次未筛选的请求。
  const first = requests.find(row => row.name === 'todo-list').data
  assert.equal(first.projectId, project.id)
  assert.equal(first.type, 'CUSTOM')
  assert.equal(first.order, 'updated')
  for (const [selector, value] of [['#todo-project', ''], ['#todo-type', 'BUG'], ['#todo-sort', 'due']]) {
    const control = get(selector)
    control.value = value
    control.dispatchEvent(new window.Event('change'))
    await setImmediate()
  }
  const card = index => get('#todo-results').children[index]
  // 人为挂起两次创建，确认列表没有等待创建回执或再次加载所有卡片。
  for (const index of [0, 1]) {
    window.scrollTo(0, 360)
    card(index).querySelector('.workspace-button').click()
    await setImmediate()
    assert.equal(get('#workspace').hidden, false)
    get('#confirm-start').click()
    await setImmediate()
    assert.equal(get('#panel').inert, false)
    assert.equal(get('#todos').hidden, false)
    assert.equal(window.scrollY, 360)
    assert.match(card(index).textContent, /后台创建/)
    assert.equal(starts[index].data.id, items[index].id)
    assert.ok(starts[index].data.prompt.includes(items[index].title))
  }
  // 后发先至，同时用户已聚焦筛选栏。工作区结果不得导致滚动或导航。
  get('#todo-type').focus()
  starts[1].resolve({ ok: true, value: {
    saved: true, linkSaved: true, attempt: { stage: 'sent', workspace: { id: 'second' } }
  } })
  await setImmediate()
  assert.match(card(1).textContent, /打开工作区/)
  assert.match(card(0).textContent, /后台创建/)
  starts[0].resolve({ ok: false, code: 'workspace-create' })
  await setImmediate()
  assert.equal(get('#todos').hidden, false)
  assert.equal(document.activeElement, get('#todo-type'))
  assert.equal(window.scrollY, 360)
  assert.match(card(0).textContent, /核实/)
  assert.match(card(1).textContent, /打开工作区/)
  assert.equal(requests.filter(row => row.name === 'open-workspace').length, 0)
  assert.equal(starts.length, 2)
  assert.deepEqual(storage.get('todo-filters:1'), { projectId: '', type: 'BUG', order: 'due' })
  assert.deepEqual(storage.get('todo-filters:2'), { projectId: '987', type: 'STORY', order: 'due' })
  // 项目列表也应立即恢复，已提交的任务不能把正在查看的另一张详情页顶掉。
  get('#show-project-items').click()
  await setImmediate()
  const list = get('#item-results')
  window.scrollTo(0, 210)
  list.children[0].querySelector('.ticket-body').click()
  await setImmediate()
  get('#start').click()
  await setImmediate()
  get('#confirm-start').click()
  get('#confirm-start').click()
  assert.equal(get('#list').hidden, false)
  assert.equal(window.scrollY, 210)
  assert.equal(starts.length, 3)
  list.children[1].querySelector('.ticket-body').click()
  await setImmediate()
  starts[2].resolve({ ok: true, value: {
    saved: true, linkSaved: true, attempt: { stage: 'unknown', workspace: { id: 'third' } }
  } })
  await setImmediate()
  assert.equal(get('#detail').hidden, false)
  assert.equal(get('#item-title').textContent, items[1].title)
  assert.match(list.children[0].textContent, /详情待核实/)
  assert.equal(get('#start').disabled, false)
  await window.happyDOM.close()
})
