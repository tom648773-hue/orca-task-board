import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setup } from './panel-fixture.mjs'

test('封面采样保留文件尾部索引位置，优先采用现成封面且不开始播放', async t => {
  const { window, requests } = await setup()
  t.after(() => window.happyDOM.close())
  const { coverSample, decorateVideo, loadCover } = await import('../panel/video-cover.mjs')
  // 使用虚构片段验证占位区间，确保补齐索引不会导致预览请求完整录屏。
  const sample = coverSample({ mime: 'video/mp4', base64: btoa('head'), tail: btoa('tail'), size: 800_000 })
  assert.equal(sample.size, 800_000)
  assert.equal(await sample.slice(0, 4).text(), 'head')
  assert.equal(await sample.slice(-4).text(), 'tail')
  assert.equal(new Uint8Array(await sample.slice(4, -4).arrayBuffer()).some(Boolean), false)
  assert.throws(() => coverSample({ base64: btoa('head'), tail: btoa('tail'), size: 2 }))
  const button = document.createElement('button')
  decorateVideo(button, '示例录屏')
  assert.ok(button.querySelector('.video-play'))
  // 测试 DOM 只模拟图片解码完成，实际视频帧解码在浏览器内验证。
  Object.defineProperty(window.HTMLImageElement.prototype, 'decode', { configurable: true, value: async () => {} })
  const poster = { embedded: 'data:image/png;base64,AAAA' }
  await loadCover(button, { poster }, () => true, new Set(), () => assert.fail('内嵌图片不需要下载'))
  assert.equal(button.querySelector('.video-screen img').src, poster.embedded)
  assert.equal(button.dataset.cover, 'ready')
  assert.equal(button.querySelector('video'), null)
  assert.equal(requests.some(row => ['video-cover', 'attachment-preview', 'video-preview'].includes(row.name)), false)
})
