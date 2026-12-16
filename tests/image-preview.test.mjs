import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import activate from '../worker.mjs'

const projectId = '80000001'
const imagePath = '/tfl/captures/example.png'
const signedUrl = 'https://file.tapd.cn/attachments/tmp_download/example'

function imageRequests() {
  const handlers = new Map()
  activate({
    panels: { handle: (name, handler) => handlers.set(name, handler) },
    secrets: {
      get: async () => JSON.stringify({ id: '19', author: 'test', token: 'fixture-token' })
    }
  })
  return async (name, data) => {
    const result = z.json().parse(await handlers.get(name)(data))
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024)
    return result
  }
}

test('TAPD images reach the panel in bounded chunks without forwarding the token', async (t) => {
  const png = Buffer.alloc(1_200_000)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
  const fetch = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.host === 'api.tapd.cn') {
      assert.equal(url.pathname, '/files/get_image')
      assert.equal(url.searchParams.get('workspace_id'), projectId)
      assert.equal(url.searchParams.get('image_path'), imagePath)
      assert.equal(options.headers.Authorization, 'Bearer fixture-token')
      return Response.json({
        status: 1,
        data: { Attachment: { workspace_id: Number(projectId), download_url: signedUrl } }
      })
    }
    assert.equal(url.href, signedUrl)
    assert.equal(options.headers, undefined)
    assert.equal(options.redirect, 'error')
    return new Response(png)
  })
  const call = imageRequests()
  let response = await call('image-preview', { projectId, imagePath })
  const parts = []
  for (;;) {
    assert.equal(response.ok, true)
    assert.equal(response.value.mime, 'image/png')
    parts.push(response.value.base64)
    if (!response.value.next) break
    response = await call('image-preview-chunk', response.value.next)
  }
  assert.ok(parts.length > 1)
  assert.deepEqual(Buffer.from(parts.join(''), 'base64'), png)
  assert.equal(fetch.mock.callCount(), 2)
})

test('external hosts and non-image downloads cannot supply previews', async (t) => {
  let downloadUrl = 'https://example.com/remote'
  const fetch = t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).host === 'api.tapd.cn') {
      return Response.json({
        status: 1,
        data: { Attachment: { workspace_id: projectId, download_url: downloadUrl } }
      })
    }
    return new Response('<!doctype html>sign in', { headers: { 'content-type': 'image/png' } })
  })
  const call = imageRequests()
  const invalid = { ok: false, code: 'invalid' }
  assert.deepEqual(await call('image-preview', {
    projectId,
    imagePath: 'https://example.com/tfl/captures/example.png'
  }), invalid)
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(await call('image-preview', { projectId, imagePath }), invalid)
  assert.equal(fetch.mock.callCount(), 1)
  downloadUrl = signedUrl
  assert.deepEqual(await call('image-preview', { projectId, imagePath }), invalid)
  assert.equal(fetch.mock.callCount(), 3)
})

const ticket = { projectId, kind: 'bug', id: '456' }
const recording = {
  workspace_id: projectId, entry_id: ticket.id, id: '789', filename: '示例录屏.mp4', content_type: 'video/mp4'
}
const preview = { projectId, id: ticket.id, attachmentId: recording.id, media: 'video' }

/** 仅模拟容器文件头和固定长度的内容，验证传输边界，不向外部服务发送任何信息。 */
function videoBytes(length) {
  const bytes = Buffer.alloc(length)
  Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1').copy(bytes)
  return bytes
}

test('媒体附件严格限定项目和工单，列表不泄露临时地址，下载不带登录令牌', async t => {
  const data = videoBytes(3 * 192 * 1024 * 2)
  const call = imageRequests()
  const fetch = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.host === 'api.tapd.cn') {
      assert.equal(url.searchParams.get('workspace_id'), projectId)
      assert.equal(options.method, 'GET')
      if (url.pathname === '/attachments') {
        assert.equal(url.searchParams.get('entry_id'), ticket.id)
        const items = [recording, { ...recording, workspace_id: '321' }, { ...recording, entry_id: '123' },
          { ...recording, filename: '示例.txt', content_type: 'text/plain' }]
        return Response.json({ status: 1, data: items.map(item => ({ Attachment: { ...item, download_url: signedUrl } })) })
      }
      assert.equal(url.pathname, '/attachments/down')
      assert.equal(url.searchParams.get('id'), recording.id)
      return Response.json({ status: 1, data: { Attachment: { ...recording, download_url: signedUrl } } })
    }
    assert.equal(url.href, signedUrl)
    assert.equal(options.headers, undefined)
    assert.equal(options.redirect, 'error')
    return new Response(data)
  })
  const list = await call('media-list', ticket)
  assert.deepEqual(list, { ok: true, value: [{ attachmentId: recording.id, filename: recording.filename, media: 'video' }] })
  assert.equal(fetch.mock.callCount(), 1)
  const first = await call('attachment-preview', preview)
  assert.equal(first.value.mime, 'video/mp4')
  const last = await call('image-preview-chunk', first.value.next)
  assert.equal(last.value.next, undefined)
  assert.deepEqual(Buffer.from(first.value.base64 + last.value.base64, 'base64'), data)
  assert.equal((await call('image-preview-chunk', first.value.next)).ok, false)
})

test('外站、跨工单附件、伪装的媒体和超大视频不能进入播放器', async t => {
  const call = imageRequests()
  let payload = () => new Response('<html>无权访问</html>', { headers: { 'content-type': 'video/mp4' } })
  const fetch = t.mock.method(globalThis, 'fetch', async input => {
    if (new URL(input).host === 'api.tapd.cn') {
      return Response.json({ status: 1, data: { Attachment: { ...recording, download_url: signedUrl } } })
    }
    return payload()
  })
  // 即使域名在允许列表中，含用户信息的地址也必须拒绝。
  const userInfo = new URL('https://file.tapd.cn/tfl/movie.mp4')
  userInfo.username = 'fixture'
  for (const videoPath of ['https://example.org/tfl/movie.mp4', 'https://www.tapd.cn/settings/movie.mp4',
    userInfo.href, 'javascript:alert(1)']) {
    assert.equal((await call('video-preview', { projectId, videoPath })).ok, false)
  }
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await call('attachment-preview', { ...preview, id: '457' })).ok, false)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal((await call('attachment-preview', preview)).ok, false)
  payload = () => new Response(videoBytes(20), { headers: { 'content-length': String(97 * 1024 * 1024) } })
  assert.equal((await call('attachment-preview', preview)).ok, false)
})

test('正文视频只按顺序读取，取消后停止分块并释放网络流', async t => {
  const call = imageRequests()
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(videoBytes(800_000)) },
    cancel() { cancelled = true }
  })))
  const first = await call('video-preview', { projectId, videoPath: '/tfl/videos/example.mp4' })
  const next = first.value.next
  assert.equal((await call('image-preview-chunk', { ...next, index: 3 })).ok, false)
  await call('media-cancel', { handle: next.handle })
  assert.equal((await call('image-preview-chunk', next)).ok, false)
  assert.ok(cancelled)
})

test('录屏封面只取首帧和文件尾部索引，分段读取不转发令牌', async t => {
  const call = imageRequests()
  const bytes = videoBytes(3 * 1024 * 1024)
  bytes.write('moov', bytes.length - 128)
  const ranges = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    if (url.host === 'api.tapd.cn') {
      assert.equal(url.pathname, '/attachments/down')
      return Response.json({ status: 1, data: { Attachment: { ...recording, download_url: signedUrl } } })
    }
    assert.equal(url.href, signedUrl)
    assert.deepEqual(Object.keys(options.headers), ['Range'])
    assert.equal(options.redirect, 'error')
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range)
    ranges.push([Number(first), Number(last)])
    return new Response(bytes.subarray(Number(first), Number(last) + 1), {
      status: 206, headers: { 'Content-Range': 'bytes ' + first + '-' + last + '/' + bytes.length }
    })
  })
  const result = await call('video-cover', preview)
  assert.deepEqual(ranges, [[0, 524287], [bytes.length - 196608, bytes.length - 1]])
  assert.equal(result.value.size, bytes.length)
  assert.deepEqual(Buffer.from(result.value.base64, 'base64'), bytes.subarray(0, 524288))
  assert.deepEqual(Buffer.from(result.value.tail, 'base64'), bytes.subarray(-196608))
  // 快速启动的 MP4 在开头就有索引，不再额外请求文件末尾。
  bytes.write('moov', 32)
  assert.equal((await call('video-cover', preview)).value.tail, '')
  assert.equal(ranges.length, 3)
})

test('文件服务忽略 Range 时封面读取仍有限制，外站视频不会被后台下载', async t => {
  const call = imageRequests()
  let cancelled = false
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(videoBytes(700_000)) },
    cancel() { cancelled = true }
  })))
  assert.equal((await call('video-cover', { projectId, videoPath: 'https://example.org/tfl/example.mp4' })).ok, false)
  assert.equal(fetch.mock.callCount(), 0)
  const result = await call('video-cover', { projectId, videoPath: '/tfl/videos/example.mp4' })
  assert.equal(Buffer.from(result.value.base64, 'base64').length, 512 * 1024)
  assert.equal(result.value.tail, '')
  assert.ok(cancelled)
  assert.equal(fetch.mock.callCount(), 1)
})
