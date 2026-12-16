import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { setup, project, items } from './panel-fixture.mjs'

test('图片在工单浮层查看，视频原位播放，切换工单后取消旧视频', async t => {
  const ok = value => ({ ok: true, value })
  const pending = Promise.withResolvers()
  const source = '<a href="https://example.org"><img src="/tfl/captures/demo.png"></a>' +
    '<video autoplay onerror="invalid"><source src="/tfl/videos/demo.mp4"></video>' +
    '<iframe src="https://example.org"></iframe><video src="https://example.org/demo.mp4"></video>' +
    '<a href="https://example.org/demo.png">外部截图</a><img src="https://example.org/demo.jpg">' +
    '<a href="https://example.org/demo.mp4">外部录屏</a><a href="https://example.org/docs">参考文档</a>'
  const { window, get, focus, requests } = await setup({
    focused: 'first',
    handlers: {
      'workspace-ticket': ({ workspaceId }) => ({
        projectId: project.id, id: workspaceId === 'first' ? '456' : '457', kind: 'bug'
      }),
      item: ({ id }) => ok({ ...items.find(item => item.id === id), description: id === '456' ? source : '<video data-video-id="999"></video>' }),
      comments: ({ id }) => ok({ items: id === '456' ? [{
        author: '示例', created: '示例', body: '<video data-attachment-id="777"></video>'
      }] : [] }),
      'media-list': ({ id }) => ok(id === '456' ? [
        { attachmentId: '123', media: 'file', filename: '示例日志.txt' },
        { attachmentId: '888', media: 'video', filename: '示例录屏.mp4' }
      ] : [{ attachmentId: '999', media: 'video', filename: '另一段录屏.mp4' }]),
      'attachment-text': () => ok('<b>附件示例</b>'),
      'image-preview': () => ({ ok: false, code: 'unavailable' }),
      'video-preview': () => pending.promise,
      'media-cancel': () => ok(null),
      'media-window': () => ok(null),
      'attachment-preview': ({ media }) => ok(media === 'image' ? { mime: 'image/png', base64: 'iVBORw0KGgo=' }
        : { mime: 'video/mp4', base64: 'AAAAEGZ0eXBpc29t' })
    }
  })
  t.after(() => window.happyDOM.close())
  const calls = action => requests.filter(row => row.name === action).map(row => row.data)
  assert.equal(get('#item-description iframe, #item-description video, #item-description [onerror]'), null)
  // 媒体即使无法预览也不能回退到外部链接；普通文档链接仍可手动打开。
  const opened = []
  globalThis.orca.shell = { openExternal: async url => opened.push(url) }
  assert.deepEqual([...get('#item-description').querySelectorAll('a')].map(link => link.textContent), ['参考文档'])
  assert.equal(get('#item-description a .media-open'), null)
  assert.equal(get('#item-description').querySelectorAll('.media-open').length, 2)
  assert.equal(get('#detail').querySelectorAll('.media-open').length, 4)
  assert.equal(get('#media-section').hidden, false)
  assert.equal(calls('attachment-preview').length + calls('video-preview').length, 0)
  // 文本只能按需、按原始字符显示，切换任务时列表也会清理。
  const file = get('.ticket-file')
  assert.match(file.textContent, /示例日志/)
  file.open = true
  await file.ontoggle()
  await setImmediate()
  assert.equal(get('.ticket-file pre').textContent, '<b>附件示例</b>')
  assert.equal(get('.ticket-file b'), null)
  // 图片请求失败时只提供原地重试，不打开新页面，也不改变工单滚动位置。
  window.scrollTo(0, 180)
  get('#item-description .detail-image').click()
  await setImmediate()
  assert.equal(get('#media-viewer').open, true)
  assert.equal(get('#media-position').textContent, '1 / 1')
  assert.equal(get('#media-viewer a'), null)
  assert.match(get('#media-stage').textContent, /重试/)
  get('#media-close').click()
  await setImmediate()
  assert.equal(window.scrollY, 180)
  get('#item-description .detail-video').click()
  await setImmediate()
  assert.equal(get('#media-viewer').open, false)
  assert.equal(get('#detail').hidden, false)
  assert.match(get('#item-description .inline-video').textContent, /正在加载视频/)
  assert.equal(window.scrollY, 180)
  assert.deepEqual(opened, [])
  assert.deepEqual(calls('video-preview'), [{ projectId: project.id, videoPath: 'https://www.tapd.cn/tfl/videos/demo.mp4' }])
  // 收到旧视频的首块之前切换工作区，播放器不能继续下载，也不能出现在新工单中。
  focus('second')
  await setImmediate()
  pending.resolve(ok({ mime: 'video/mp4', base64: 'AAAA', next: { handle: 'fixture', index: 1 } }))
  await setImmediate()
  assert.equal(get('#media-viewer').open, false)
  assert.equal(get('#media-section').hidden, true)
  // 另一张工单的编辑器仅保存附件编号，面板应把附件放回正文且只出现一次。
  assert.equal(get('#detail').querySelectorAll('.media-open').length, 1)
  assert.equal(get('#item-description .detail-video').textContent, '另一段录屏.mp4')
  assert.equal(get('#item-description .video-reference'), null)
  assert.deepEqual(calls('media-cancel'), [{ handle: 'fixture' }])
  assert.deepEqual(calls('image-preview-chunk'), [])

  // 全屏只转交播放器已有字节和播放位置。弹出窗口时原播放器停止出声，不能再次下载附件。
  t.mock.method(window.HTMLMediaElement.prototype, 'play', async () => {})
  const pause = t.mock.method(window.HTMLMediaElement.prototype, 'pause', () => {})
  get('#item-description .detail-video').click()
  await setImmediate()
  const video = get('#item-description video')
  video.currentTime = 9
  get('#item-description [aria-label="全屏播放视频"]').click()
  await setImmediate()
  assert.ok(pause.mock.callCount() > 0)
  assert.equal(calls('media-window').length, 1)
  assert.equal(calls('media-window')[0].position, 9)
  assert.equal(calls('media-window')[0].mime, 'video/mp4')
  assert.equal(calls('attachment-preview').length, 1)
  assert.deepEqual(opened, [])

  // 嵌入图不需要向来源重发请求，独立窗口只收到受支持的图片和尺寸。
  t.mock.method(window.HTMLImageElement.prototype, 'decode', async () => {})
  const { inlineMedia } = await import('../panel/media.mjs')
  const image = document.createElement('img')
  image.src = 'data:image/png;base64,iVBORw0KGgo='
  const control = inlineMedia(image, 'https://www.tapd.cn/', { projectId: project.id, id: '457' })
  get('#item-description').append(control)
  control.click()
  await setImmediate()
  assert.equal(get('#media-expand').hidden, false)
  get('#media-expand').click()
  await setImmediate()
  assert.equal(calls('media-window').at(-1).mime, 'image/png')
  assert.equal(calls('media-window').at(-1).size, 8)
  assert.deepEqual(opened, [])
  assert.deepEqual(calls('edit'), [])
})
