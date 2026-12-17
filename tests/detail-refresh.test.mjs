import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

// 仅在全新临时配置中以无界面模式加载打包后的 task board，所有来源、授权和工作区均使用虚构数据。
test('浏览详情时推送与轮询保留节点、焦点、选区、滚动和草稿，关闭后忽略迟到响应', { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp('/tmp/board-detail-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const bundle = await build({ entryPoints: ['panel/dashboard.mjs'], bundle: true, platform: 'browser', format: 'iife', write: false })
  const html = await readFile('panel/dashboard.html', 'utf8')
  const style = await Promise.all(['styles', 'dashboard'].map(name => readFile('panel/' + name + '.css', 'utf8')))
  const file = root + '/board.html'
  await writeFile(file, html.replace(/<link rel="stylesheet"[^>]*>/g, '').replace('</head>', () => '<style>' + style.join('\n') + '</style></head>')
    .replace('<script type="module" src="dashboard.mjs"></script>', () =>
      '<script>(' + simulate.toString() + ')();</script><script>' + bundle.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script>'))
  const { stdout } = await promisify(execFile)(chrome, ['--headless=new', '--disable-background-networking',
    '--disable-sync', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--user-data-dir=' + root + '/profile', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--virtual-time-budget=5000', '--dump-dom', 'file://' + file], { timeout: 30000, maxBuffer: 4_000_000 })
  assert.equal(stdout.match(/data-result="([^"]+)"/)?.[1], 'passed')
})

function simulate() {
  const row = { key: 'example', project: { id: '123', name: '示例项目' }, source: 'tapd', kind: 'bug',
    version: 'v1', id: '24', owner: '1', title: '示例', status: '新', modified: '2026-01-01', number: '#24', assignee: '', priority: 'P1' }
  let reads = 0
  let block
  let revision = 0
  const get = selector => document.querySelector(selector)
  const tick = () => new Promise(resolve => setTimeout(resolve, 60))
  const push = () => window.dispatchEvent(new Event('center-updated'))
  window.orca = { storage: { get: async () => null, set: async () => {} }, plugin: { request: async (name, input) => {
    if (name === 'center-list') return { rows: [{ ...row }, { ...row, key: 'other', id: '25', title: '另一个工单' }], sources: [{ source: 'tapd', state: 'ready' }], revision: String(++revision), refreshed: 1 }
    if (name === 'custom-tasks') return { ok: true, rows: [] }
    if (name === 'workspace-states') return [{ activity: revision % 2 ? 'working' : 'done' }]
    if (name === 'workspaces') return { links: [] }
    if (name === 'item') {
      if (input.id === '25') return { ok: true, value: { ...row, id: '25', title: '另一个工单' } }
      reads++
      const saved = { ...row }
      if (block) await block.promise
      return { ok: true, value: { ...saved, description: '<p>正文</p>'.repeat(150) } }
    }
    return { ok: true, value: [] }
  } } }
  const check = (value, label) => { if (!value) throw Error(label) }
  async function run() {
    await tick()
    get('[data-key=example]').click()
    await tick()
    const body = get('#item-description p')
    const title = get('#summary h2')
    const pane = get('#detail')
    get('#summary .assignee-toggle').click()
    await tick()
    const search = get('#summary input')
    search.value = '示例'
    search.focus()
    search.setSelectionRange(0, 1)
    pane.scrollTop = 270
    const scroll = pane.scrollTop
    push()
    await tick()
    get('#refresh').click()
    await tick()
    check(scroll > 0, 'scrollable')
    check(reads === 1 && body.isConnected && title.isConnected, 'unrelated')
    row.version = 'v2'
    row.title = '更新'
    push()
    await tick()
    check(search.isConnected && document.activeElement === search && search.value === '示例' && search.selectionEnd === 1, 'draft')
    check(pane.scrollTop === scroll && body.isConnected, 'scroll')
    get('#summary .assignee-toggle').click()
    await tick()
    check(get('#summary h2').textContent === '更新' && body.isConnected, 'update')
    const selection = window.getSelection()
    selection.selectAllChildren(body)
    row.version = 'v3'
    push()
    await tick()
    check(selection.toString() === '正文', 'selection')
    selection.removeAllRanges()
    await tick()
    block = Promise.withResolvers()
    row.version = 'v4'
    push()
    await tick()
    row.version = 'v5'
    row.title = '最新内容'
    push()
    await tick()
    block.resolve()
    await tick()
    check(get('#summary h2').textContent === '最新内容' && body.isConnected, 'out-of-order')
    block = Promise.withResolvers()
    row.version = 'v6'
    push()
    await tick()
    get('#close-detail').click()
    check(!get('#task-dialog').open, 'close')
    get('[data-key=other]').click()
    await tick()
    block.resolve()
    await tick()
    check(get('#task-dialog').open && get('#summary h2').textContent === '另一个工单', 'stale')
    document.body.dataset.result = 'passed'
  }
  run().catch(error => { document.body.dataset.result = error.message + Array.from(document.querySelectorAll('[data-key]'), item => item.dataset.key).join() + reads })
}
