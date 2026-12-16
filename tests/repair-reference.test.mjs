import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup, items, project } from './panel-fixture.mjs'

// 使用虚构项目和内存回执，覆盖同一面板连续处理多张缺陷时的表单、预览和重试隔离。
test('创建时可补充参考，切换远程、取消及另一张工单都不会带出代码', async t => {
  const attempt = { id: 'first', stage: 'retry', workspace: { id: 'local-workspace', name: '示例' } }
  let linked = false
  const { window, get, starts, requests, storage } = await setup({ handlers: {
    'orca-projects': () => ({ destinations: [
      { ...project, hostId: 'local' }, { ...project, hostId: 'ssh:example' }
    ] }),
    workspaces: data => linked && data.id === items[0].id
      ? { links: [attempt.workspace], attempt } : { links: [], attempt: null },
    'retry-chat': () => ({ ok: true, value: { saved: true, linkSaved: true, attempt: { ...attempt, stage: 'sent' } } })
  } })
  t.after(() => window.happyDOM.close())
  get('#show-todos').click()
  await setImmediate()
  const card = index => get('#todo-results').children[index]
  const notes = get('#repair-reference')
  const preview = get('#prompt-preview textarea')
  const confirm = get('#confirm-start')
  const destination = get('#start-form select')
  // 与键盘粘贴和项目选择走相同的事件，不直接调用实现函数。
  function change(element, value, event = 'input') {
    element.value = value
    element.dispatchEvent(new window.Event(event, { bubbles: true }))
  }

  card(0).querySelector('.workspace-button').click()
  await setImmediate()
  assert.equal(get('#reference-field').hidden, false)
  assert.equal(notes.value, '')
  assert.equal(confirm.disabled, false)
  change(notes, '预'.repeat(2001))
  assert.equal(confirm.disabled, true)
  assert.match(get('#reference-hint').textContent, /超出 1 个字符/)
  const sample = 'https://www.figma.com/design/example\niOS 示例\n    let active = count > 0'
  get('[name="skipSetup"]').checked = true
  change(notes, sample)
  assert.equal(get('[name="skipSetup"]').checked, true)
  assert.equal(confirm.disabled, false)
  assert.ok(preview.value.endsWith(sample))
  const expected = preview.value
  change(destination, '1', 'change')
  assert.equal(get('#reference-field').hidden, true)
  assert.ok(!preview.value.includes(sample))
  change(destination, '0', 'change')
  assert.equal(preview.value, expected)
  confirm.click()
  assert.equal(starts[0].data.prompt, expected)
  assert.equal(notes.value, '')
  assert.equal(preview.value, '')
  linked = true
  starts[0].resolve({ ok: true, value: { saved: true, linkSaved: true, attempt } })
  await setImmediate()

  // 另一个工单打开和取消表单后，首次工单仍可在原工作区显式重试原消息。
  card(1).querySelector('.workspace-button').click()
  await setImmediate()
  assert.equal(notes.value, '')
  assert.ok(!preview.value.includes(sample))
  change(notes, '仅第二张工单可见')
  get('#start-cancel').click()
  assert.equal(notes.value, '')
  get('#detail-back').click()
  await setImmediate()
  card(0).querySelector('.ticket-body').click()
  await setImmediate()
  const retry = [...document.querySelectorAll('#linked-workspaces button')].find(button => button.textContent.includes('重试 Codex'))
  retry.click()
  await setImmediate()
  assert.equal(requests.find(row => row.name === 'retry-chat').data.prompt, expected)
  assert.equal(starts.length, 1)
  assert.ok(!JSON.stringify([...storage]).includes('figma.com'))
})
