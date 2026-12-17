import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { Window } from 'happy-dom'

// 运行真实编辑器模块，不加载远程图片、真实工单或系统浏览器。异步派发由测试自行结束。
test('视图和筛选共享任务，仅弹出选中任务的详情，后台派发不会抢回焦点', async t => {
  const win = new Window({ settings: {
    disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true, disableCSSFileLoading: true
  } })
  t.after(() => win.happyDOM.close())
  win.document.write(await readFile(new URL('../panel/dashboard.html', import.meta.url), 'utf8'))
  for (const key of ['window', 'document', 'HTMLElement', 'DOMParser', 'Node', 'IntersectionObserver']) globalThis[key] = win[key]
  // 浏览器提供 Option 构造函数，测试环境用标准元素补齐。
  globalThis.Option = function Option(text, value) {
    const option = document.createElement('option')
    option.text = text
    option.value = value
    return option
  }
  const rows = ['tapd', 'jira', 'github'].map((source, index) => ({
    key: source, owner: index ? source : '1', version: 'v1', id: '24', source,
    kind: index ? source : 'bug', project: { id: '123', name: index ? '示例项目' : 'Sample-Alias' },
    priority: index ? 'P2' : 'P0', status: ['新建', '进行中', '已关闭'][index], assignee: '',
    title: ['示例缺陷', '示例需求', '示例问题'][index], modified: '2026-01-01', number: '#24'
  }))
  // 模拟编辑器重开，提前载入上次来源、排序以及本项目的三组选择。
  const initialScope = 'a'.repeat(32)
  const storage = new Map([['task-board:view', 'board'], ['task-board:display', { source: 'tapd', byTime: true }],
    ['task-board:filters:' + initialScope, { groups: ['0'], statuses: ['新建'], owners: ['unassigned'] }]])
  // 模拟老版本手动换列，升级后保留布局数据但默认按来源状态分列。
  storage.set('task-board:board-order', [{ key: 'bug0', lane: 2, origin: 1 }])
  const starts = []
  const marked = []
  const submit = Promise.withResolvers()
  let opened = 0
  let reads = 0
  let revision = 0
  let extra = []
  let disconnected = false
  let jiraMissing = true
  let jiraState
  let projectRequests = 0
  const slowProjects = Promise.withResolvers()
  const projects = [{ id: '123', name: '应用项目' }, { id: '456', name: '测试项目' }]
  let tapdScope = initialScope
  let projectChanges = 0
  let localRows = []
  let slowLocal, slowRemote
  const samples = [
    { id: 'a'.repeat(32), name: '示例 <文件>.txt', kind: 'file' },
    { id: 'b'.repeat(32), name: '示例目录', kind: 'folder' }
  ]
  const reveals = []
  let cancelPicker = false
  let customWrites = 0
  let rejectSave = false
  const sourceTabs = () => [...document.querySelectorAll('#sources .source')].map(tab => tab.classList[1] || 'all')
  const submissions = []
  const links = []
  let jiraStep = 'callback'
  let jiraStarts = 0
  let jiraStops = 0
  const jiraSaved = Promise.withResolvers()
  const get = selector => document.querySelector(selector)
  globalThis.orca = {
    // 仅记录用户主动打开的令牌入口，不访问外部页面。
    shell: { openExternal: async url => links.push(url) },
    document: { get: async () => { reads++; return {} } },
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
    plugin: { request: async (name, input) => {
      // 断开后在当前编辑器完成首次连接，隐藏的另一来源不应参与表单校验。
      // 原生窗口只使用模拟桥，模拟丢失一次回执、后台刷新、等候项目选择和保存后同步。
      if (name === 'jira-start') {
        jiraStarts++
        return { ok: true, value: { url: 'https://auth.atlassian.com/authorize?example' } }
      }
      if (name === 'jira-cancel') { jiraStops++; return { ok: true } }
      if (name === 'jira-next') {
        assert.equal(input.watch, true)
        if (jiraStep === 'lost') throw Error('private-fixture')
        if (jiraStep === 'domain') {
          if (!input.select) return { ok: true, value: { select: 'domain' } }
          assert.equal(input.select, 'domain')
          assert.equal(input.choice, 'example.atlassian.net')
          jiraStep = 'select'
        }
        if (jiraStep === 'callback') return { ok: true, value: { wait: true, stage: 'callback' } }
        if (jiraStep === 'failure') return { ok: false, stage: 'viewer', code: 'jira-format' }
        if (input.select === 'project' && input.choice === 'APP') return jiraSaved.promise
        return { ok: true, value: { select: 'project', choices: [{ id: 'APP', name: '示例' }] } }
      }
      if (name === 'center-daily') {
        const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
        assert.ok(['tapd', 'jira', 'github'].includes(input.source))
        return { added: today === input.day ? 3 : 0, changed: 1, mine: 2, others: 4, unknown: 1 }
      }
      if (name === 'center-list' && slowRemote) await slowRemote.promise
      if (name === 'custom-tasks' && slowLocal) await slowLocal.promise
      if (name === 'center-slice') {
        assert.equal(input.offset, rows.length)
        return { rows: extra }
      }
      if (name === 'center-list' && jiraState) return { rows: [], revision: String(++revision), refreshed: 1,
        sources: [{ source: 'jira', state: jiraState, projectId: '123', project: 'APP', authError: jiraState === 'offline' ? 'source-denied' : undefined }] }
      if (name === 'center-list') return { rows: extra.length ? rows.slice() : rows, ...(extra.length ? { next: rows.length } : {}), sources: disconnected
        ? ['jira', 'github'].map(source => ({ source, state: 'disconnected' })) : rows.map(row => ({ source: row.source,
          state: row.source === 'tapd' ? 'partial' : row.source === 'jira' && jiraMissing ? 'disconnected' : 'ready',
          failures: row.source === 'tapd' ? [{ kind: 'task', code: 'permission' }] : [],
          filterKey: row.source === 'tapd' ? tapdScope : row.source === 'jira' ? 'b'.repeat(32) : 'c'.repeat(32),
          projectId: row.project.id, project: row.project.name })), revision: String(++revision), refreshed: 1 }
      if (name === 'custom-attachments') {
        if (input.action === 'reveal') { reveals.push(input); return { ok: true } }
        return { ok: true, items: cancelPicker ? [] : samples.filter(item => item.kind === input.kind) }
      }
      if (name === 'custom-tasks') {
        if (input.action === 'save') {
          customWrites++
          if (rejectSave) return { ok: false, code: 'storage' }
          localRows = [{ ...input, version: input.version + 1, modified: '2026-01-01',
            attachments: samples.filter(item => input.attachmentIds.includes(item.id)) }]
        }
        if (input.action === 'delete') localRows = []
        return { ok: true, rows: localRows }
      }
      if (name === 'connection') return { account: { id: 'fixture' } }
      if (name === 'projects') return ++projectRequests === 1 ? slowProjects.promise : { ok: true, value: projects }
      if (name === 'source-projects') return { ok: true, value: [{ id: 'APP', name: 'APP · 应用项目' }] }
      if (name === 'center-project') { projectChanges++; return {} }
      if (name === 'source-connect') {
        submissions.push(input)
        // 首次匿名访问失败，用户应能保留仓库地址并使用令牌重试。
        if (!input.token && !input.cli) return { ok: false, code: 'source-github-anonymous' }
        disconnected = false
        return { ok: true }
      }
      if (name === 'center-read') { marked.push(input.entries); return { ok: true } }
      if (name === 'workspace-states') return input.refs.map(() => ({}))
      if (name === 'workspaces') return input.kind === 'jira' ? { links: [{ id: 'example', name: '示例' }] } : { links: [] }
      if (name === 'workspace-merges') return [true]
      if (name === 'open-workspace') { opened++; return { ok: true } }
      if (name === 'local-workspaces') return [{ id: 'demo', name: '已有工作区', projectId: 'mobile' }]
      if (name === 'codex-models') return [{ id: 'sample', label: '示例模型', defaultEffort: 'low',
        efforts: [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] }]
      if (name === 'orca-projects') return { destinations: [{ id: 'mobile', name: 'sample-board', hostId: 'local', tapdAlias: 'Sample-Alias', skipSetup: true, mergeEnabled: true }] }
      if (name === 'members') return { ok: true, value: [] }
      if (name === 'media-list') return { ok: true, value: [] }
      if (name === 'start-workspace') { starts.push(input); return submit.promise }
      if (name === 'item' || name === 'source-item') {
        const row = rows.find(row => row.source === (input.provider ?? 'tapd') && row.id === input.id)
        return { ok: true, value: { ...row, url: 'https://example.invalid/issues/24', description: '<p>复现步骤</p>' } }
      }
      throw new Error('非预期请求')
    } }
  }
  await import('../panel/dashboard.mjs')
  await setImmediate()
  assert.equal(reads, 1)
  assert.equal(get('.source.tapd').getAttribute('aria-pressed'), 'true')
  assert.equal(get('#sort').textContent, '按更新时间 ↓')
  assert.equal(get('#phase input:checked').value, '0')
  assert.equal(get('#actual-status input:checked').value, '新建')
  assert.equal(get('#assignee-filter input:checked').value, 'unassigned')
  for (const id of ['phase', 'actual-status', 'assignee-filter']) get('#' + id + ' button').click()
  get('#sort').click()
  get('.source').click()
  await setImmediate()
  assert.deepEqual(storage.get('task-board:display'), { source: '', byTime: false })
  assert.deepEqual(sourceTabs(), ['all', 'tapd', 'github', 'jira'])
  assert.match(get('.source.tapd').title, /任务无权限/)
  assert.equal(get('#connection-note'), null)
  assert.equal(get('#scope'), null)
  assert.doesNotMatch(get('#center').textContent, /按最近更新统计/)
  assert.equal(get('[data-view=desk]'), null)
  assert.equal(get('#open-desk'), null)
  assert.equal(get('#detail-title').textContent, '任务详情')
  // 唤起已预热的浮窗不能清空卡片，换账号必须在远端回执到达之前撤下旧卡片。
  slowRemote = Promise.withResolvers()
  win.dispatchEvent(new win.Event('center-shown'))
  await setImmediate()
  assert.equal(get('#refresh').disabled, true)
  assert.equal(document.querySelectorAll('.lane .tile').length, 3)
  win.dispatchEvent(new win.Event('center-reset'))
  assert.equal(document.querySelectorAll('.lane .tile').length, 0)
  slowRemote.resolve()
  slowRemote = null
  await setImmediate()
  assert.equal(document.querySelectorAll('.lane .tile').length, 3)
  // 无论哪一侧先完成，刷新图标都应保持旋转，失败后允许再次点击。
  const refresh = get('#refresh')
  slowLocal = Promise.withResolvers()
  refresh.click()
  await setImmediate()
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  assert.equal(refresh.disabled, true)
  slowLocal.resolve()
  slowLocal = null
  await setImmediate()
  assert.equal(refresh.getAttribute('aria-busy'), 'false')
  slowRemote = Promise.withResolvers()
  refresh.click()
  await setImmediate()
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  slowRemote.reject(new Error('模拟读取失败'))
  slowRemote = null
  await setImmediate()
  assert.equal(refresh.disabled, false)
  assert.equal(refresh.getAttribute('aria-busy'), 'false')
  assert.match(get('#notice').textContent, /无法同步/)
  jiraMissing = false
  get('#refresh').click()
  await setImmediate()
  assert.deepEqual(sourceTabs(), ['all', 'tapd', 'jira', 'github'])
  // 从汇总页及任一来源打开详情都不切视图，不触发阅读回执。
  for (const source of ['', '.tapd', '.github', '.jira']) {
    get('.source' + source).click()
    const card = get('.lane .tile')
    const selected = rows.find(row => row.key === card.dataset.key)
    card.click()
    await setImmediate()
    assert.equal(get('#task-dialog').open, true)
    assert.equal(get('#board').hidden, false)
    assert.equal(get('#task-dialog #list, #task-dialog .task'), null)
    assert.equal(get('#summary h2').textContent, selected.title)
    assert.ok(get('#summary .origin.' + selected.source))
    assert.match(get('#item-description').textContent, /复现步骤/)
    assert.equal(storage.get('task-board:view'), 'board')
    get('#close-detail').click()
    await setImmediate()
    assert.equal(get('#task-dialog').open, false)
    assert.equal(document.activeElement.dataset.key, selected.key)
    assert.equal(get('.source' + source).getAttribute('aria-pressed'), 'true')
  }
  assert.equal(marked.length, 0)
  get('.source').click()
  assert.equal(get('#board').hidden, false)
  assert.equal(document.querySelectorAll('.lane').length, 4)
  assert.equal(document.querySelectorAll('.lane .tile').length, 3)
  // 用键盘走与拖动相同的移动和持久化逻辑。移入空列后不能误开详情或改变来源状态。
  const moving = get('.lane.p1 .tile')
  moving.dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, altKey: true, key: 'ArrowRight' }))
  await setImmediate()
  assert.equal(get('.lane.p2 .tile').dataset.key, 'jira')
  assert.equal(get('.lane.p2 .pill').textContent, '进行中')
  assert.equal(get('#task-dialog').open, false)
  assert.equal(marked.length, 0)
  assert.ok(!JSON.stringify(storage.get('task-board:board-order')).includes('示例需求'))
  // 全部页保留完整任务，只有单一来源能切换自己的项目。
  assert.equal(get('.filters').hidden, true)
  assert.equal(get('#project-switches').hidden, true)
  assert.equal(get('#unread-count'), null)
  assert.equal(get('#unread'), null)
  assert.equal(get('#mark'), null)
  assert.equal(get('#assignee-filter').hidden, true)
  get('.source.tapd').click()
  assert.equal(get('.filters').hidden, false)
  assert.equal(document.querySelectorAll('#project-switches button').length, 1)
  assert.match(get('#project-switches button').textContent, /^TAPD/)
  assert.equal(get('#assignee-filter').hidden, false)
  // 项目菜单支持再次点击、外部点击和 Esc 收起。迟到的结果不能重新打开或误切项目。
  const projectButton = get('#project-switches button')
  const options = get('#project-options')
  projectButton.click()
  await setImmediate()
  assert.equal(projectButton.getAttribute('aria-expanded'), 'true')
  projectButton.click()
  slowProjects.resolve({ ok: true, value: projects })
  await setImmediate()
  assert.equal(options.hidden, true)
  assert.equal(options.childElementCount, 0)
  assert.equal(projectRequests, 1)
  projectButton.click()
  await setImmediate()
  assert.equal(get('#project-options select'), null)
  assert.equal(get('.project-option[aria-current=true] small').textContent, '123')
  const projectSearch = get('#project-options input')
  projectSearch.value = '456'
  projectSearch.dispatchEvent(new win.Event('input'))
  assert.equal(document.querySelectorAll('.project-option').length, 1)
  projectSearch.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  assert.equal(document.activeElement, get('.project-option'))
  document.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  assert.equal(document.activeElement, projectButton)
  assert.equal(options.hidden, true)
  projectButton.click()
  await setImmediate()
  get('#search').dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
  assert.equal(options.hidden, true)
  assert.equal(projectChanges, 0)
  projectButton.click()
  await setImmediate()
  get('.project-option:last-child').click()
  await setImmediate()
  assert.equal(storage.get('selected-project:fixture'), '456')
  assert.equal(projectChanges, 1)
  assert.equal(options.hidden, true)
  // TAPD 多人任务按每位负责人匹配，再次点击入口只收起菜单，保留筛选结果。
  const selectedOwner = 'member:' + 'e'.repeat(32)
  rows.push({ ...rows[0], id: '25', key: 'pair', assignee: '示例甲, 示例乙', assigneeKeys: ['d'.repeat(32), 'e'.repeat(32)] })
  get('#refresh').click()
  await setImmediate()
  const owner = value => get('#assignee-filter input[value="' + value + '"]')
  const trigger = get('#assignee-filter summary')
  const menu = get('#assignee-filter details')
  trigger.click()
  assert.equal(menu.open, true)
  const query = get('#assignee-filter input[type=search]')
  query.value = 'shiliyi'
  query.dispatchEvent(new win.Event('input'))
  assert.equal(owner('member:' + 'd'.repeat(32)).parentElement.hidden, true)
  assert.equal(owner(selectedOwner).parentElement.hidden, false)
  owner(selectedOwner).click()
  assert.equal(menu.open, true)
  trigger.click()
  await setImmediate()
  assert.equal(menu.open, false)
  assert.equal(owner(selectedOwner).checked, true)
  assert.equal(document.querySelectorAll('.lane .tile').length, 1)
  assert.equal(get('.lane .tile').dataset.key, 'pair')
  get('[data-view=overview]').click()
  assert.equal(get('.line').dataset.key, 'pair')
  assert.equal(get('.ring strong').textContent, '1')
  trigger.click()
  assert.equal(menu.open, true)
  assert.equal(owner(selectedOwner).checked, true)
  trigger.click()
  assert.equal(menu.open, false)
  get('[data-view=board]').click()
  // 全部页不筛选，换项目互不影响。恢复时只保存摘要，主动清空同样写入。
  get('#actual-status input[value="新建"]').click()
  get('#phase input[value="0"]').click()
  get('.source').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 4)
  get('.source.tapd').click()
  assert.equal(owner(selectedOwner).checked, true)
  assert.equal(get('#phase input[value="0"]').checked, true)
  assert.equal(get('#actual-status input[value="新建"]').checked, true)
  await setImmediate()
  const savedKey = 'task-board:filters:' + tapdScope
  assert.deepEqual(storage.get(savedKey), { groups: ['0'], statuses: ['新建'], owners: [selectedOwner] })
  tapdScope = 'f'.repeat(32)
  get('#refresh').click()
  await setImmediate()
  assert.equal(owner(selectedOwner).checked, false)
  assert.equal(get('#actual-status input:checked'), null)
  tapdScope = 'a'.repeat(32)
  get('#refresh').click()
  await setImmediate()
  assert.equal(owner(selectedOwner).checked, true)
  for (const id of ['phase', 'assignee-filter', 'actual-status']) get('#' + id + ' button').click()
  await setImmediate()
  assert.deepEqual(storage.get(savedKey), { groups: [], statuses: [], owners: [] })
  rows.pop()
  // 超过首屏的缺陷能在看板与总览中搜索、筛选，整列数量不受按需创建的卡片数量影响。
  extra = Array.from({ length: 125 }, (_, i) => ({ ...rows[0], id: String(1000 + i), key: 'bug' + i,
    number: '#' + (1000 + i), status: 'in_progress', statusLabel: '接受/处理', title: '历史缺陷' + i }))
  get('#refresh').click()
  await setImmediate()
  assert.equal(get('.lane.p1 small').textContent, '125')
  // 旧布局将历史缺陷拖到了待验证列。默认仍按网页状态统计，按需查看本地布局后可无损切回。
  assert.equal(get('#tapd-layout').getAttribute('aria-pressed'), 'false')
  get('#tapd-layout').click()
  assert.equal(get('.lane.p2 .tile').dataset.key, 'bug0')
  get('#tapd-layout').click()
  get('.lane.p1 .tile').dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, altKey: true, key: 'ArrowRight' }))
  await setImmediate()
  assert.equal(get('#tapd-layout').getAttribute('aria-pressed'), 'true')
  assert.equal(storage.get('task-board:tapd-local-layout'), true)
  assert.equal(get('.lane.p2 .tile .pill').textContent, '接受/处理')
  get('#tapd-layout').click()
  assert.equal(get('.lane.p1 small').textContent, '125')
  assert.equal(get('.lane.p2 small').textContent, '0')
  get('#tapd-layout').click()
  assert.ok(get('.lane.p2 .tile'))
  get('#tapd-layout').click()
  await setImmediate()
  assert.equal(storage.get('task-board:tapd-local-layout'), false)
  assert.equal(document.querySelectorAll('.lane.p1 .tile').length, 60)
  get('.lane.p1').dispatchEvent(new win.Event('scroll'))
  get('.lane.p1').dispatchEvent(new win.Event('scroll'))
  assert.equal(document.querySelectorAll('.lane.p1 .tile').length, 125)
  get('#actual-status input[value="接受/处理"]').click()
  get('[data-view=overview]').click()
  assert.equal(get('.ring strong').textContent, '125')
  get('#search').value = '#1124'
  get('#search').dispatchEvent(new win.Event('input'))
  assert.equal(get('.line').dataset.key, 'bug124')
  get('#search').value = ''
  get('#actual-status button').click()
  get('[data-view=board]').click()
  extra = []
  get('#refresh').click()
  await setImmediate()
  // 完整账号集合参与匹配。只选第二位负责人时，统计、看板和详情应保留同一条工单。
  rows.push({ ...rows[2], id: '26', key: 'shared', title: '多人协作', assignee: 'sample-a, sample-b',
    assigneeIds: ['sample-a', 'sample-b'], status: '开放' })
  get('.source.github').click()
  assert.equal(get('#project-switches').hidden, true)
  assert.equal(get('#assignee-filter').hidden, false)
  owner('member:sample-b').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 1)
  assert.equal(get('.lane .tile').dataset.key, 'shared')
  assert.equal(get('.source.github small').textContent, '1/2')
  get('[data-view=overview]').click()
  assert.equal(get('.ring strong').textContent, '1')
  get('.line').click()
  await setImmediate()
  assert.equal(get('#summary h2').textContent, '多人协作')
  assert.equal(get('#task-dialog .tile'), null)
  get('#close-detail').click()
  await setImmediate()
  owner('unassigned').click()
  assert.equal(get('.ring strong').textContent, '2')
  get('#actual-status input[value="开放"]').click()
  assert.equal(get('.ring strong').textContent, '1')
  owner('member:sample-b').click()
  assert.equal(get('.ring strong').textContent, '0')
  get('[data-view=board]').click()
  rows.pop()
  // 同名 Jira 成员按账号分别勾选，拼音查询不会把未匹配的成员移出当前筛选。
  rows.push(...['first', 'second'].map(id => ({ ...rows[1], id, key: id, assignee: '示例成员', assigneeIds: [id] })))
  get('.source.jira').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 3)
  assert.match(owner('member:first').parentElement.textContent, /示例成员.*first/)
  const searchOwner = get('#assignee-filter input[type=search]')
  searchOwner.value = 'slcy'
  searchOwner.dispatchEvent(new win.Event('input'))
  assert.equal(owner('unassigned').parentElement.hidden, true)
  assert.equal(owner('member:first').parentElement.hidden, false)
  owner('member:second').click()
  assert.equal(get('.lane .tile').dataset.key, 'second')
  assert.equal(document.querySelectorAll('.lane .tile').length, 1)
  get('#assignee-filter button').click()
  rows.splice(-2)
  assert.equal(document.querySelectorAll('#project-switches button').length, 1)
  assert.match(get('#project-switches button').textContent, /^Jira/)
  get('#project-switches button').click()
  await setImmediate()
  assert.match(get('.project-option').textContent, /APP/)
  get('#project-switches button').click()
  assert.equal(options.hidden, true)
  // 全部不应用来源条件。回到 Jira 时保留勾选，不恢复临时搜索。
  rows.push({ ...rows[1], key: 'extra', status: '已关闭' })
  get('#refresh').click()
  await setImmediate()
  get('#actual-status input[value="进行中"]').click()
  get('#actual-status input[value="已关闭"]').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 2)
  assert.equal(get('.lane.p2 .tile').dataset.key, 'jira')
  get('#phase input[value="0"]').click()
  get('#phase input[value="2"]').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 1)
  get('#search').value = '无匹配项'
  get('#search').dispatchEvent(new win.Event('input'))
  assert.match(get('#jira-sync-state').textContent, /筛选没有匹配/)
  assert.equal(get('#jira-sync-state').hidden, false)
  assert.equal(document.querySelectorAll('.lane .tile').length, 0)
  rows.pop()
  get('.source').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 3)
  assert.equal(get('.filters').hidden, true)
  assert.equal(get('#search').value, '')
  assert.equal(get('#phase input:checked'), null)
  assert.equal(get('#project-switches button'), null)
  get('#reset-board').click()
  await setImmediate()
  assert.equal(get('.lane.p1 .tile').dataset.key, 'jira')
  get('[data-view=overview]').click()
  await setImmediate()
  assert.equal(storage.get('task-board:view'), 'overview')
  assert.equal(get('.ring strong').textContent, '3')
  assert.equal(get('#metrics button'), null)
  assert.equal(document.querySelectorAll('#metrics .metric').length, 4)
  // 全部页保留原有四张卡片。来源统计按全员显示，即使列表只匹配一人。
  assert.equal(get('#source-day').hidden, true)
  get('.source.tapd').click()
  await setImmediate()
  assert.equal(get('#source-day').hidden, false)
  assert.equal(get('#today-solved').textContent, '7')
  assert.equal(get('#today-added').textContent, '3')
  assert.equal(get('#today-changed').textContent, '1')
  get('#open-days').click()
  assert.equal(get('#days-dialog').open, true)
  assert.equal(get('#next-month').disabled, true)
  get('#previous-month').click()
  const previous = get('#month-days button')
  const selectedDay = previous.getAttribute('aria-label')
  previous.click()
  await setImmediate()
  assert.equal(get('#day-added').textContent, '0')
  assert.equal(get('#day-changed').textContent, '1')
  assert.equal(get('#day-mine').textContent, '2')
  assert.equal(get('#day-others').textContent, '4')
  assert.equal(get('#day-unknown').textContent, '1')
  assert.equal(get('#today-added').textContent, '3')
  assert.equal(storage.get('task-board:day').day, selectedDay)
  get('#current-day').click()
  assert.equal(get('#day-added').textContent, '3')
  get('#close-days').click()
  assert.equal(get('#days-dialog').open, false)
  get('.source.jira').click()
  assert.equal(document.querySelectorAll('#actual-status input:checked').length, 2)
  assert.equal(document.querySelectorAll('#phase input:checked').length, 2)
  assert.equal(get('#search').value, '')
  get('#phase button').click()
  assert.equal(get('.ring strong').textContent, '1')
  get('.source').click()
  get('.line').click()
  await setImmediate()
  assert.equal(get('#task-dialog').open, true)
  assert.equal(get('#overview').hidden, false)
  assert.equal(storage.get('task-board:view'), 'overview')
  assert.equal(get('#summary h2').textContent, '示例缺陷')
  assert.equal(marked.length, 0)
  // 详情中的负责人选择器同样允许再次点击收起，迟到的成员响应不能重新展开。
  const picker = get('#summary .assignee-toggle')
  picker.click()
  assert.equal(get('#summary .assignee-picker').hidden, false)
  picker.click()
  await setImmediate()
  assert.equal(get('#summary .assignee-picker').hidden, true)
  assert.equal(picker.getAttribute('aria-expanded'), 'false')
  // 详情不嵌入配置。明确打开后才可修改模型、强度和仅供本次发送的参考。
  assert.equal(get('#task-dialog #dispatch'), null)
  get('#task-actions .primary').click()
  await setImmediate()
  assert.equal(get('#launch-dialog').open, true)
  assert.equal(get('#launch-project').value, 'mobile')
  const change = (selector, value) => {
    get(selector).value = value
    get(selector).dispatchEvent(new win.Event('change'))
  }
  // 新建缺陷默认开启，关联已有工作区隐藏且不提交自动合并选项。
  const merge = get('#launch-auto-merge')
  assert.equal(merge.parentElement.hidden, false)
  assert.equal(merge.checked, true)
  merge.click()
  await setImmediate()
  assert.equal(storage.get('task-board:auto-merge'), false)
  merge.click()
  change('#launch-workspace', 'demo')
  assert.equal(merge.parentElement.hidden, true)
  change('#launch-workspace', '')
  assert.equal(merge.parentElement.hidden, false)
  change('#launch-model', 'sample')
  change('#launch-effort', 'high')
  get('#dispatch .bar button').click()
  await setImmediate()
  assert.equal(get('.launch-files span').textContent, samples[0].name)
  const reference = get('#dispatch textarea')
  reference.value = '参考 iOS 示例'
  reference.dispatchEvent(new win.Event('input'))
  const start = get('#dispatch .primary')
  start.click()
  start.click()
  assert.equal(starts.length, 1)
  // 回执仍在等待时两个弹窗都应关闭，用户可以立即打开下一条任务。
  assert.equal(get('#launch-dialog').open, false)
  assert.equal(get('#task-dialog').open, false)
  assert.equal(get('#overview').hidden, false)
  assert.equal(starts[0].includeTapdFiles, true)
  assert.equal(starts[0].sourceStatus, '新建')
  assert.equal(starts[0].model, 'sample')
  assert.equal(starts[0].effort, 'high')
  assert.deepEqual(starts[0].referenceIds, [samples[0].id])
  assert.equal(starts[0].skipSetup, true)
  assert.equal(starts[0].autoMerge, true)
  assert.equal(starts[0].expectedOwner, '1')
  assert.match(starts[0].prompt, /修复这个 Bug[\s\S]+复现步骤[\s\S]+参考 iOS 示例/)
  // 跨来源切换到有合并记录的另一张工单，迟到的成功回执不能切回旧任务或自动打开工作区。
  await setImmediate()
  assert.match(get('.line[data-key=tapd] .activity').textContent, /正在派发/)
  get('.line[data-key=jira]').click()
  await setImmediate()
  submit.resolve({ ok: true, value: { attempt: { stage: 'sent' }, saved: true, linkSaved: true } })
  await setImmediate()
  assert.equal(get('#summary h2').textContent, '示例需求')
  assert.match(get('.open-link').textContent, /已合并/)
  assert.equal(opened, 0)
  get('.open-link').click()
  await setImmediate()
  assert.equal(opened, 1)
  assert.equal(starts.length, 1)
  get('#close-detail').click()
  await setImmediate()
  assert.equal(get('#task-dialog').open, false)
  assert.equal(get('#overview').hidden, false)
  assert.equal(get('#summary').childElementCount, 0)
  assert.equal(marked.length, 0)
  disconnected = true
  get('#refresh').click()
  await setImmediate()
  get('.source.jira').click()
  assert.equal(get('#task-dialog').open, false)
  assert.equal(get('#jira-connect').textContent, '连接 Jira')
  assert.equal(get('#jira-fields').disabled, true)
  assert.equal(get('#source-save').hidden, true)
  // 焦点恢复只读取原会话。校验失败显示固定阶段，不能误报授权失效或已连接。
  get('#jira-connect').click()
  await setImmediate()
  assert.match(get('#jira-message').textContent, /浏览器/)
  jiraStep = 'failure'
  win.dispatchEvent(new win.Event('focus'))
  await setImmediate()
  assert.match(get('#jira-message').textContent, /本人身份失败.*格式/)
  assert.equal(jiraStops, 1)
  jiraStep = 'lost'
  get('#jira-connect').click()
  await setImmediate()
  assert.match(get('#jira-message').textContent, /恢复/)
  // 自动发现失败才出现域名输入，非法链接不能送进桥，提交后复用原授权选择项目。
  jiraStep = 'domain'
  win.dispatchEvent(new win.Event('center-shown'))
  await setImmediate()
  assert.equal(get('#jira-domain-step').hidden, false)
  get('#jira-domain').value = 'https://example.atlassian.net.invalid'
  get('#jira-discover').click()
  assert.match(get('#jira-message').textContent, /只填写站点域名/)
  get('#jira-domain').value = 'https://example.atlassian.net/'
  get('#jira-discover').click()
  assert.equal(get('#jira-domain').value, '')
  assert.equal(get('#jira-domain-step').hidden, true)
  await setImmediate()
  assert.equal(get('#jira-choice').hidden, false)
  win.dispatchEvent(new win.Event('center-reset'))
  await setImmediate()
  assert.equal(get('#jira-choice').hidden, false)
  assert.equal(jiraStarts, 2)
  assert.equal(jiraStops, 1)
  get('#jira-choice').value = 'APP'
  get('#jira-choice').dispatchEvent(new win.Event('change'))
  // 重置通知可能早于登录回执，不能提前取消授权或抹掉原选择。
  disconnected = false
  win.dispatchEvent(new win.Event('center-reset'))
  await setImmediate()
  assert.equal(jiraStops, 1)
  assert.equal(get('#setup-source').hidden, false)
  jiraSaved.resolve({ ok: true, value: { project: { browser: true }, items: [] } })
  await setImmediate()
  assert.equal(get('#setup-source').hidden, true)
  assert.equal(get('.source.jira').getAttribute('aria-pressed'), 'true')
  assert.equal(jiraStops, 1)
  // 工单同步失败和空列表都能继续切换项目，且提示与项目搜索无匹配不同。
  for (const [state, pattern] of [['offline', /工单同步失败/], ['ready', /项目没有可显示的工单/]]) {
    jiraState = state
    get('#refresh').click()
    await setImmediate()
    assert.match(get('#jira-sync-state').textContent, pattern)
    assert.equal(get('#project-switches').hidden, false)
    get('#project-switches button').click()
    await setImmediate()
    assert.match(get('.project-option').textContent, /APP/)
    get('#project-switches button').click()
  }
  jiraState = undefined
  disconnected = true
  get('#refresh').click()
  await setImmediate()
  links.length = 0
  get('#jira-token').click()
  assert.equal(get('#jira-fields').disabled, false)
  get('#source-token').value = 'example'
  get('.source.github').click()
  assert.equal(get('#source-token').value, '')
  get('#setup-start').click()
  assert.equal(get('#source-token').required, false)
  assert.equal(get('#jira-fields').disabled, true)
  get('[name=repository]').value = 'example/project'
  get('#source-save').click()
  await setImmediate()
  assert.deepEqual(submissions, [{ provider: 'github', repository: 'example/project', token: '', onlyIfMissing: true }])
  assert.match(get('#setup-message').textContent, /私有仓库.*令牌/)
  assert.equal(get('[name=repository]').value, 'example/project')
  assert.equal(get('#github-collaborator').open, false)
  get('#github-collaborator').open = true
  get('#github-classic-link').click()
  assert.deepEqual(links, ['https://github.com/settings/tokens/new'])
  assert.equal(submissions.length, 1)
  // 切换到本机登录后，旧令牌立即清空且不会随仓库地址提交。
  get('#source-token').value = 'example-access'
  get('#github-cli').click()
  assert.equal(get('#source-token').value, '')
  assert.equal(get('#source-token-fields').hidden, true)
  assert.equal(get('#github-cli-hint').hidden, false)
  get('#source-save').click()
  await setImmediate()
  assert.deepEqual(submissions[1], { provider: 'github', repository: 'example/project', token: '', cli: true, onlyIfMissing: true })
  assert.equal(get('#source-token').value, '')
  assert.equal(get('#setup-source').hidden, true)
  assert.equal(get('#overview').hidden, false)
  assert.equal(get('#task-dialog').open, false)
  // 恢复 GitHub 上次选择后，明确清空才能展示先前被筛掉的任务。
  assert.equal(get('#actual-status input[value="开放"]').checked, true)
  get('#actual-status button').click()
  get('#assignee-filter button').click()
  // 看板卡片弹窗继承来源和搜索，关闭后保留选择和看板位置。
  get('[data-view=board]').click()
  get('#search').value = '示例问题'
  get('#search').dispatchEvent(new win.Event('input'))
  get('.lane .tile').click()
  await setImmediate()
  assert.equal(get('#task-dialog').open, true)
  assert.equal(get('#summary h2').textContent, '示例问题')
  assert.equal(get('#summary .origin').textContent, 'GitHub')
  get('#task-dialog').close()
  await setImmediate()
  assert.equal(get('#search').value, '示例问题')
  assert.equal(get('.source.github').getAttribute('aria-pressed'), 'true')
  assert.equal(get('#board').hidden, false)

  // 本机任务只通过插件存储读写。空标题、重复提交、写入失败和取消删除都不能丢失内容。
  assert.equal(get('#add-task').hidden, true)
  get('.source').click()
  get('[data-view=overview]').click()
  assert.equal(get('#add-task').hidden, false)
  get('#add-task').click()
  assert.equal(get('#custom-dialog').open, true)
  const saveLocal = () => get('#custom-form').dispatchEvent(new win.Event('submit', { cancelable: true }))
  get('#custom-title').value = '   '
  saveLocal()
  assert.equal(customWrites, 0)
  get('#custom-title').value = '整理测试计划'
  get('#custom-description').value = '<b>普通文本</b>'
  // 选择和取消不能提前保存任务，相同文件重复选择也只保留一项。
  for (const control of ['#attach-file', '#attach-folder', '#attach-file']) {
    get(control).click()
    saveLocal()
    await setImmediate()
  }
  cancelPicker = true
  get('#attach-folder').click()
  await setImmediate()
  assert.equal(customWrites, 0)
  assert.equal(document.querySelectorAll('.custom-attachment').length, 2)
  assert.equal(get('.custom-attachment span').textContent, samples[0].name)
  assert.equal(get('.custom-attachment span').childElementCount, 0)
  rejectSave = true
  saveLocal()
  await setImmediate()
  assert.equal(get('#custom-dialog').open, true)
  assert.equal(get('#custom-title').value, '整理测试计划')
  rejectSave = false
  saveLocal()
  saveLocal()
  await setImmediate()
  assert.equal(customWrites, 2)
  assert.deepEqual(localRows[0].attachmentIds, samples.map(item => item.id))
  assert.equal(get('#custom-dialog').open, false)
  assert.equal(get('.ring strong').textContent, '4')
  assert.equal(get('.source.custom small').textContent, '1')
  assert.equal(get('.line[data-key^="custom:"] strong').textContent, '整理测试计划')
  get('#refresh').click()
  await setImmediate()
  get('.source.custom').click()
  get('[data-view=board]').click()
  assert.equal(document.querySelectorAll('.lane .tile').length, 1)
  get('.lane.p0 .tile').click()
  await setImmediate()
  assert.equal(get('#task-dialog').open, true)
  assert.match(get('#item-description').textContent, /<b>普通文本<\/b>/)
  get('#task-actions .primary').click()
  await setImmediate()
  assert.equal(get('#launch-model').value, 'sample')
  assert.equal(get('#launch-effort').value, 'high')
  // 未选项目时确认无效，取消只退出设置，详情仍可继续操作。
  assert.equal(get('#dispatch .primary').disabled, true)
  get('#dispatch .primary').click()
  assert.equal(get('#launch-dialog').open, true)
  get('#close-launch').click()
  assert.equal(get('#task-dialog').open, true)
  get('#task-actions .primary').click()
  await setImmediate()
  change('#launch-project', 'mobile')
  change('#launch-workspace', 'demo')
  assert.equal(document.querySelectorAll('.launch-files .custom-attachment').length, 2)
  // 派发草稿移除一项不会修改已保存附件，重新添加也不产生重复引用。
  get('.launch-files button').click()
  assert.equal(document.querySelectorAll('.launch-files .custom-attachment').length, 1)
  cancelPicker = false
  get('#dispatch .bar button').click()
  await setImmediate()
  get('#dispatch .primary').click()
  await setImmediate()
  assert.equal(starts.length, 2)
  assert.equal(get('#launch-dialog').open, false)
  assert.equal(get('#task-dialog').open, false)
  assert.equal(get('#board').hidden, false)
  assert.equal(starts[1].existingWorkspaceId, 'demo')
  assert.equal(starts[1].kind, 'custom')
  assert.equal(starts[1].autoMerge, undefined)
  assert.equal(starts[1].customVersion, 1)
  assert.deepEqual(starts[1].referenceIds, [samples[1].id, samples[0].id])
  assert.match(starts[1].prompt, /自定义任务[\s\S]+整理测试计划[\s\S]+普通文本/)
  assert.doesNotMatch(starts[1].prompt, /undefined|TAPD/)
  get('.lane.p0 .tile').click()
  await setImmediate()
  get('#task-actions .edit-custom').click()
  assert.equal(get('#custom-description').value, '<b>普通文本</b>')
  assert.equal(document.querySelectorAll('.custom-attachment').length, 2)
  get('.custom-attachment .locate').click()
  await setImmediate()
  assert.deepEqual(reveals, [{ taskId: localRows[0].id, action: 'reveal', attachmentId: samples[0].id }])
  get('.custom-attachment button:last-child').click()
  assert.equal(document.querySelectorAll('.custom-attachment').length, 1)
  get('#custom-status').value = '已完成'
  saveLocal()
  await setImmediate()
  assert.match(get('#summary').textContent, /已完成/)
  get('#task-actions .edit-custom').click()
  assert.equal(get('.custom-attachment span').textContent, samples[1].name)
  get('#delete-custom').click()
  assert.equal(localRows.length, 1)
  get('#cancel-custom').click()
  get('#task-actions .edit-custom').click()
  get('#delete-custom').click()
  get('#delete-custom').click()
  await setImmediate()
  assert.equal(localRows.length, 0)
  assert.equal(get('.source.custom'), null)
  assert.equal(get('.source').getAttribute('aria-pressed'), 'true')
  assert.equal(starts.length, 2)
  // 收起和重新打开沿用当前看板，鼠标从内部拖到遮罩上不应误关。
  get('#close-center').click()
  assert.equal(get('#center').hidden, true)
  get('#reopen-center').click()
  assert.equal(get('#board').hidden, false)
  get('#close-center').dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
  assert.equal(get('#center').hidden, true)
  get('#reopen-center').click()
  get('#board').dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
  document.body.click()
  assert.equal(get('#center').hidden, false)
  document.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
  document.body.click()
  assert.equal(get('#center').hidden, true)


  // 拖动时即使部分任务被搜索隐藏，也只调整目标卡片。刷新后由来源阶段变化撤销旧位置。
  const { boardPositions, moveCard } = await import('../panel/dashboard-board.mjs')
  const tasks = ['first', 'hidden', 'last', 'moved'].map((key, index) => ({ key, phase: index === 3 ? 1 : 0 }))
  const phase = task => task.phase
  const saved = moveCard(new Map(), tasks, phase, 'moved', 0, 'last')
  assert.deepEqual(saved.map(entry => entry.key), ['first', 'hidden', 'moved', 'last'])
  const restored = boardPositions(saved, tasks, phase)
  assert.equal(restored.get('moved').lane, 0)
  assert.deepEqual(moveCard(restored, tasks, phase, 'first', 0, undefined, 'last').map(entry => entry.key),
    ['hidden', 'moved', 'last', 'first'])
  // 全量同步后历史条数可以超过本机偏好预算，拖入列头仍需记住本次操作。
  const large = Array.from({ length: 800 }, (_, i) => ({ key: 'sample-' + i, phase: 0 }))
  const moved = moveCard(new Map(), [...large, tasks[3]], phase, 'moved', 0, 'sample-0')
  assert.equal(moved[0].key, 'moved')
  assert.equal(moved.length, 600)
  tasks[3].phase = 3
  assert.equal(boardPositions(saved, tasks, phase).has('moved'), false)
})
