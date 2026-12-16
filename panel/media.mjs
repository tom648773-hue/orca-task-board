import { button, byId, node, on, tapd, request } from './view.mjs'
import { capturePlayingCover, decodeBytes, decorateVideo, loadCover } from './video-cover.mjs'

const origins = new Set(['https://www.tapd.cn', 'https://tapd.cn', 'https://file.tapd.cn'])
const imageFile = /\.(png|jpe?g|bmp|gif|webp)$/i
const videoFile = /\.(mp4|m4v|mov|webm|og[gv])$/i
const viewer = byId('media-viewer')
const stage = byId('media-stage')
const entries = new WeakMap()
// 富文本和附件可能逆序到达。只在当前详情中保留用于辨认嵌入录屏的引用。
const videoReferences = new WeakMap()
let attachmentList = null
let itemRevision = 0
let previewRevision = 0
let selected = null
let playback = null
let zoom = 0
// 只有侧栏包含该入口。task board 自己的图片弹窗和内联播放器沿用原有交互。
const expand = byId('media-expand')

/** 复用已经解码过的本地媒体。每次只传一块并等待原生窗口确认，避免大视频跨桥时同时复制多份。 */
async function openMediaWindow(control, blob, position = 0) {
  if (control.disabled || !blob) return
  control.disabled = true
  const revision = itemRevision
  try {
    // 沙箱面板不一定提供安全上下文专属的 randomUUID，使用随机字节绑定分块。
    const transfer = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const size = 384 * 1024
    for (let offset = 0; offset < blob.size; offset += size) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      // 切换工单后不得再将旧附件发给另一个窗口。关闭独立窗口时由接收端停止传输。
      if (revision !== itemRevision) return
      const reply = await request('media-window', { transfer, index: offset / size, size: blob.size,
        position, mime: blob.type, base64: btoa(binary) })
      if (!reply?.ok) throw new Error('预览已停止')
    }
    control.textContent = '全屏'
  } catch {
    if (revision === itemRevision) control.textContent = '重试全屏'
  } finally { control.disabled = false }
}

/** 分块解码，避免在面板中拼接完整视频的 Base64 字符串。切走时通知 worker 释放剩余传输。 */
async function download(entry, current, progress) {
  const parts = []
  let received = 0
  let chunk = await tapd(entry.action, entry.input)
  const mime = chunk.mime
  for (;;) {
    if (!current()) {
      if (chunk.next) void tapd('media-cancel', { handle: chunk.next.handle }).catch(() => {})
      return null
    }
    parts.push(decodeBytes(chunk.base64))
    received += parts.at(-1).byteLength
    if (progress && chunk.next) {
      const size = (received / 1024 / 1024).toFixed(1)
      progress.textContent = '正在加载视频 · 已接收 ' + size + ' MB'
    }
    if (!chunk.next) return new Blob(parts, { type: mime })
    chunk = await tapd('image-preview-chunk', chunk.next)
  }
}

/** 缩略图和大图共用同一份图片。加载失败后保留手动重试入口，图片随工单 DOM 一起回收。 */
async function imageSource(control) {
  const entry = entries.get(control)
  if (entry.embedded) return entry.embedded
  if (!entry.loading) {
    const revision = itemRevision
    entry.loading = download(entry, () => revision === itemRevision && control.isConnected)
      .then(blob => {
        if (!blob) return null
        // 对象地址仅在当前渲染进程有效，独立窗口需要原始字节。
        entry.blob = blob
        const url = URL.createObjectURL(blob)
        imageUrls.add(url)
        return url
      }).catch(error => {
        entry.loading = null
        throw error
      })
  }
  return entry.loading
}

// 缩略图和封面分别排队，视频索引读取不能阻塞图片。切换工单时丢弃旧队列。
const imageUrls = new Set()
let queue = Promise.resolve()
const observer = new IntersectionObserver(records => {
  for (const { target, isIntersecting } of records) {
    if (!isIntersecting) continue
    observer.unobserve(target)
    queue = queue.then(async () => {
      if (!target.isConnected) return
      const url = await imageSource(target)
      if (!url || !target.isConnected) return
      const image = node('img')
      image.alt = entries.get(target).label
      image.src = url
      await image.decode()
      if (target.isConnected) target.replaceChildren(image)
    }).catch(() => { target.textContent = '图片加载失败，点击重试' })
  }
}, { rootMargin: '160px 0px' })

/** 仅对进入可视区域的录屏提取封面。用户先点击播放时优先使用播放器已有画面。 */
let covers = Promise.resolve()
const coverObserver = new IntersectionObserver(records => {
  for (const { target, isIntersecting } of records) {
    if (!isIntersecting) continue
    coverObserver.unobserve(target)
    const revision = itemRevision
    const current = () => itemRevision === revision && target.isConnected && !target.closest('[hidden]')
    covers = covers.then(async () => {
      if (current() && target.dataset.cover !== 'ready') {
        await loadCover(target, entries.get(target), current, imageUrls, download)
      }
    }).catch(() => {
      if (current() && target.dataset.cover !== 'ready') target.dataset.cover = 'unavailable'
    }).finally(() => {
      // 表单暂时覆盖详情时不访问视频；返回详情后重新等到封面可见。
      if (itemRevision === revision && target.isConnected && target.dataset.cover === 'loading') {
        coverObserver.observe(target)
      }
    })
  }
})

/** 沿用图片下载白名单，拒绝编辑器提供的外站地址、脚本和带用户信息的地址。 */
function videoPoster(element, baseUrl, projectId) {
  for (const attribute of ['poster', 'data-poster']) {
    const value = element.getAttribute(attribute)?.trim()
    if (!value) continue
    if (/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+=*$/i.test(value)) {
      return { embedded: value }
    }
    let url
    try { url = new URL(value, baseUrl) } catch { continue }
    if (origins.has(url.origin) && !url.username && !url.password &&
        url.pathname.startsWith('/tfl/') && imageFile.test(url.pathname)) {
      return { action: 'image-preview', input: { projectId, imagePath: url.pathname } }
    }
  }
  return null
}

/** 媒体信息绑定到当前控件，避免把临时地址写到 DOM 属性、插件存储或日志。 */
function mediaButton(entry) {
  const video = entry.media === 'video'
  const control = button((video ? '' : '查看图片 · ') + entry.label, event => {
    // 媒体操作始终留在当前工单，不触发富文本中的父链接。
    event.preventDefault()
    event.stopPropagation()
    if (video) void playInline(control)
    else void show(control)
  },
    'media-open ' + (video ? 'detail-video' : 'detail-image'))
  control.setAttribute('aria-label', (video ? '播放视频 · ' : '放大图片 · ') + entry.label)
  control.title = entry.label
  entries.set(control, entry)
  if (!video) {
    observer.observe(control)
    return control
  }
  // 容器保持在媒体原来的位置，播放、重试和收起只替换容器内部内容。
  const slot = node('span', '', 'inline-video')
  entries.set(slot, entry)
  decorateVideo(control, entry.label)
  slot.append(control)
  coverObserver.observe(control)
  return slot
}

/** 识别正文和评论的图片、视频、嵌套 source 及附件链接。外部媒体和不支持的格式只显示本地提示。 */
export function inlineMedia(element, baseUrl, { projectId, id }) {
  const link = element.localName === 'a'
  if (link && element.querySelector('img, video')) return null
  const sources = link ? [element.getAttribute('href')] :
    [element, ...element.querySelectorAll('source')].flatMap(child =>
      ['data-original', 'data-src', 'src'].map(name => child.getAttribute(name)))
  const label = (link ? element.textContent : element.getAttribute('alt') || element.getAttribute('title'))?.trim()
  const original = element.localName === 'video' ? 'video' : 'image'
  const attachment = element.getAttribute('data-attachment-id')
  const entry = { media: original, label: label || (original === 'video' ? '播放视频' : 'TAPD 图片') }
  if (original === 'video') entry.poster = videoPoster(element, baseUrl, projectId)
  // TAPD 编辑器可能将附件 ID 独立放在标签上。下载时 worker 会再次校验所属工单。
  if (!link && /^[1-9]\d{0,29}$/.test(attachment)) {
    return mediaButton({ ...entry, action: 'attachment-preview',
      input: { projectId, id, attachmentId: attachment, media: original } })
  }
  let linkedMedia = null
  let embedded
  for (const value of sources.filter(Boolean)) {
    if (!link && original === 'image' && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+=*$/i.test(value)) {
      embedded = value
      continue
    }
    let url
    try { url = new URL(value, baseUrl) } catch { continue }
    // 在判断是否允许下载前先识别媒体链接，避免不支持的媒体退化成外部跳转。
    const media = !link ? original : videoFile.test(url.pathname) || videoFile.test(label) ? 'video'
      : imageFile.test(url.pathname) || imageFile.test(label) ? 'image' : null
    if (link) linkedMedia = media
    if (!media || !origins.has(url.origin) || url.username || url.password) continue
    const item = { ...entry, media, label: label || (media === 'video' ? '播放视频' : 'TAPD 图片') }
    const attachmentId = url.pathname.match(/\/attachments\/(?:down|download|view)\/([1-9]\d{0,29})(?:\/|$)/)?.[1] ??
      (/\/attachments\/(?:down|download|view)\/?$/.test(url.pathname) ? url.searchParams.get('id') : null)
    if (attachmentId && /^[1-9]\d{0,29}$/.test(attachmentId)) {
      return mediaButton({ ...item, action: 'attachment-preview', input: { projectId, id, attachmentId, media } })
    }
    if (media === 'image' && url.pathname.startsWith('/tfl/') && imageFile.test(url.pathname)) {
      return mediaButton({ ...item, action: 'image-preview', input: { projectId, imagePath: url.pathname } })
    }
    if (media === 'video' && ((url.pathname.startsWith('/tfl/') && videoFile.test(url.pathname)) ||
        (url.origin === 'https://file.tapd.cn' && url.pathname.startsWith('/attachments/tmp_download/')))) {
      return mediaButton({ ...item, action: 'video-preview', input: { projectId, videoPath: url.href } })
    }
  }
  if (embedded) return mediaButton({ ...entry, embedded })
  if (link && !linkedMedia) return null
  const video = (linkedMedia ?? original) === 'video'
  const fallback = node('span', (label ? label + ' · ' : '') + (video ? '视频暂不支持预览' : '图片暂不支持预览'), 'muted')
  if (video) {
    // 编辑器不同版本使用不同属性承载附件标识。只对照本工单附件，不把未知地址交给下载器。
    const hints = [label, ...sources, ...[...element.attributes]
      .filter(attr => attr.name.startsWith('data-')).map(attr => attr.value)].filter(Boolean)
    const references = hints.map(value => {
      try { return decodeURIComponent(value) } catch { return value }
    })
    const external = sources.filter(Boolean).some(value => {
      try { return !origins.has(new URL(value, baseUrl).origin) } catch { return true }
    })
    fallback.classList.add('video-reference')
    videoReferences.set(fallback, { references, external, poster: entry.poster })
  }
  return fallback
}

// 创建窗口只展示当前详情已加载的文件名。派发时 worker 仍会重新核对来源和工单。
export function attachmentNames(projectId, id) {
  return attachmentList?.scope.projectId === projectId && attachmentList.scope.id === id
    ? attachmentList.files.map(file => file.filename) : []
}

/** 普通文件独立列出，文本按需以纯文本展开，绝不把附件内容作为页面代码解释。 */
function documentAttachment(scope, file) {
  const box = node('details', '', 'ticket-file')
  const title = node('summary', file.filename)
  const body = node('pre')
  box.append(title, body)
  entries.set(box, { input: { attachmentId: file.attachmentId } })
  let complete = false
  box.ontoggle = async () => {
    if (!box.open || complete) return
    complete = true
    body.textContent = '正在读取附件…'
    try {
      const text = await tapd('attachment-text', { ...scope, attachmentId: file.attachmentId })
      body.textContent = text || '空文件'
    } catch {
      body.textContent = '无法预览。支持 256 KiB 以内的 UTF-8 文本，派发时仍会尝试附上原件。'
      complete = false
    }
  }
  return box
}

/** 正文、评论或附件就绪时对齐嵌入位置。多条候选不猜测，仍在附件区按实际文件名列出。 */
export function syncAttachments() {
  if (!attachmentList) return
  const { scope, files } = attachmentList
  const list = byId('media-list')
  const shown = new Set([...document.querySelectorAll(':is(#item-description, #comments) :is(.inline-video, .detail-image)')]
    .map(control => entries.get(control)?.input?.attachmentId))
  const videos = files.filter(file => file.media === 'video')
  const references = [...document.querySelectorAll('#detail .video-reference')]
  const create = ({ filename, attachmentId, media }, poster) => mediaButton({
    media, poster, label: filename, action: 'attachment-preview',
    input: { projectId: scope.projectId, id: scope.id, attachmentId, media }
  })
  for (const reference of references) {
    const info = videoReferences.get(reference)
    if (!info || info.external) continue
    const keys = new Set(info.references.flatMap(value => [
      ...value.split(/\D+/), ...value.split(/[/?#&=]/)
    ]))
    const matches = videos.filter(file => keys.has(file.attachmentId) || keys.has(file.filename))
    if (matches.length === 1) {
      reference.replaceWith(create(matches[0], info.poster))
      shown.add(matches[0].attachmentId)
    } else if (references.length === 1 && videos.length === 1 && !shown.has(videos[0].attachmentId)) {
      // 唯一附件也可能与原视频不同。仅标注附件名，不把它标为已经核实的原视频。
      const file = videos[0]
      reference.replaceWith(create({ ...file, filename: '视频附件 · ' + file.filename }))
      shown.add(file.attachmentId)
    }
  }
  // 已出现的缩略图和正在播放的控件尽量复用，避免评论翻页时重复下载。
  const previous = new Map([...list.children].map(control => [entries.get(control)?.input?.attachmentId, control]))
  const controls = []
  for (const file of files) {
    if (shown.has(file.attachmentId)) continue
    shown.add(file.attachmentId)
    controls.push(previous.get(file.attachmentId) ?? (file.media === 'file' ? documentAttachment(scope, file) : create(file)))
  }
  // 不从 DOM 拔出正在播放的视频，评论加载或翻页时保留播放进度。
  const keep = new Set(controls)
  for (const child of [...list.children]) if (!keep.has(child)) child.remove()
  controls.forEach((control, index) => {
    if (list.children[index] !== control) list.insertBefore(control, list.children[index] ?? null)
  })
  byId('media-section').hidden = !controls.length
}

/** 附件接口与正文独立。仅展示当前工单的返回值，同一附件已在正文中展示时不重复列出。 */
export async function loadAttachments(scope) {
  const revision = itemRevision
  const section = byId('media-section')
  const list = byId('media-list')
  try {
    const files = await tapd('media-list', scope)
    if (revision !== itemRevision) return
    attachmentList = { scope, files }
    syncAttachments()
  } catch {
    if (revision !== itemRevision) return
    section.hidden = false
    list.replaceChildren(button('附件暂不可用，点击重试', () => void loadAttachments(scope), 'quiet'))
  }
}

/** 工单隐藏、播放器收起或切到另一段录屏时停止解码，释放地址并使在途分块失效。 */
function stopVideo() {
  if (!playback) return
  const { slot, control, player, url, watch } = playback
  playback = null
  watch.disconnect()
  slot.onkeydown = null
  if (player) {
    player.onerror = null
    player.pause()
    player.removeAttribute('src')
    player.load()
  }
  if (url) URL.revokeObjectURL(url)
  slot.replaceChildren(control)
  // 用户在首帧到达前就收起时，下次可见仍需尝试加载封面。
  if (slot.isConnected && control.dataset.cover === 'loading') coverObserver.observe(control)
}

/** 原位展开视频。进度和错误只写入该工单的播放区域，失败也不会打开浏览器或切换页面。 */
async function playInline(control) {
  stopVideo()
  const entry = entries.get(control)
  const slot = control.parentElement
  if (!slot?.isConnected || slot.closest('[hidden]')) return
  const bar = node('span', '', 'bar spread')
  const title = node('span', entry.label, 'grow ellipsis')
  title.title = entry.label
  const close = button('收起', () => {
    stopVideo()
    control.focus({ preventScroll: true })
  }, 'quiet')
  bar.append(title, close)
  const status = node('span', '正在加载视频…', 'muted')
  status.setAttribute('role', 'status')
  slot.replaceChildren(bar, status)
  close.focus({ preventScroll: true })
  // 键盘用户可直接收起视频。图片浮层打开时先由浮层处理 Esc。
  slot.onkeydown = event => {
    if (event.key === 'Escape' && !viewer.open && playback === session) close.click()
  }
  // 返回列表或刷新评论可能直接隐藏或移除控件，不能留下后台音频。
  const watch = new window.MutationObserver(() => {
    if (playback === session && (!slot.isConnected || slot.closest('[hidden]'))) stopVideo()
  })
  const session = { slot, control, watch }
  playback = session
  watch.observe(byId('detail'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] })
  const current = () => playback === session && slot.isConnected && !slot.closest('[hidden]')
  const failed = () => {
    if (!current()) return
    const retry = button('重试', () => void playInline(control))
    slot.replaceChildren(bar, node('span', '视频暂时无法播放。', 'muted'), retry)
  }
  try {
    const blob = await download(entry, current, status)
    if (!blob || !current()) return
    const player = session.player = node('video')
    player.controls = true
    if (expand) {
      // 独立窗口接手播放，原位播放器暂停并保留位置，避免两路声音叠加。
      player.setAttribute('controlslist', 'nofullscreen')
      const full = button('全屏', () => {
        player.pause()
        void openMediaWindow(full, blob, player.currentTime || 0)
      }, 'quiet')
      full.setAttribute('aria-label', '全屏播放视频')
      bar.insertBefore(full, close)
    }
    player.playsInline = true
    player.onerror = failed
    // 浏览器已解码的帧可补足没有独立封面、容器索引又过大的录屏。
    player.addEventListener('loadeddata', () => {
      void capturePlayingCover(control, player, current, imageUrls).catch(() => {
        if (current()) control.dataset.cover = 'unavailable'
      })
    }, { once: true })
    session.url = URL.createObjectURL(blob)
    player.src = session.url
    status.replaceWith(player)
    // 宿主限制异步自动播放时仍可使用原生控件手动播放。
    void player.play().catch(() => {})
  } catch { failed() }
}

/** 仅清理图片浮层。工具条切换图片不触发工单导航和滚动。 */
function clearStage() {
  previewRevision++
  stage.replaceChildren()
  selected = null
  if (expand) expand.onclick = null
}

/** 旧账号的缩略图和附件不得留给下个工单，未触发的观察任务也必须清理。 */
export function resetMedia() {
  itemRevision++
  attachmentList = null
  stopVideo()
  if (viewer.open) viewer.close()
  clearStage()
  observer.disconnect()
  coverObserver.disconnect()
  covers = Promise.resolve()
  queue = Promise.resolve()
  for (const url of imageUrls) URL.revokeObjectURL(url)
  imageUrls.clear()
  byId('media-section').hidden = true
  byId('media-list').replaceChildren()
}

/** 以原图像素为基准缩放。默认完整适配侧栏，放大后可滚动查看细节。 */
function resize(scale) {
  const image = stage.querySelector('img')
  if (!image) return
  zoom = scale
  image.style.width = scale ? Math.round(image.naturalWidth * scale) + 'px' : ''
  image.classList.toggle('zoomed', Boolean(scale))
  byId('media-fit').textContent = scale ? '适应' : '原图'
  byId('media-minus').disabled = !scale || scale <= 0.125
  byId('media-plus').disabled = scale >= 4
}

/** 只在当前工单的图片间切换，避免翻看截图时误播放视频。 */
const gallery = () => [...byId('detail').querySelectorAll('.detail-image')]

/** 原生浮层覆盖在工单上，关闭时无需重新渲染详情或跳转到其他页面。 */
async function show(control) {
  playback?.player?.pause()
  clearStage()
  selected = control
  const revision = previewRevision
  const current = () => viewer.open && revision === previewRevision
  const entry = entries.get(control)
  const controls = gallery()
  const index = controls.indexOf(control)
  byId('media-caption').textContent = entry.label
  byId('media-position').textContent = (index + 1) + ' / ' + controls.length
  byId('media-prev').disabled = index <= 0
  byId('media-next').disabled = index === controls.length - 1
  if (expand) {
    expand.hidden = true
    expand.textContent = '全屏'
  }
  byId('media-zoom').hidden = true
  if (!viewer.open) viewer.showModal()
  stage.replaceChildren(node('span', '正在加载图片…'))
  try {
    const url = await imageSource(control)
    if (!url || !current()) return
    const image = node('img')
    image.alt = entry.label
    image.src = url
    await image.decode()
    if (!current()) return
    stage.replaceChildren(image)
    if (expand) {
      expand.hidden = false
      expand.onclick = () => {
        // 内嵌图片已由白名单校验，只在点击时将其转换为与附件一致的字节流。
        const blob = entry.blob ?? new Blob([decodeBytes(entry.embedded.split(',')[1])],
          { type: entry.embedded.slice(5, entry.embedded.indexOf(';')) })
        void openMediaWindow(expand, blob)
      }
    }
    byId('media-zoom').hidden = false
    resize(0)
    image.addEventListener('click', () => resize(zoom ? 0 : 1))
  } catch {
    if (!current()) return
    stage.replaceChildren(node('span', '图片暂时无法预览。'), button('重试', () => void show(control)))
  }
}

/** 图片可用方向键切换，Esc 由原生对话框处理。 */
function move(step) {
  const controls = gallery()
  const next = controls[controls.indexOf(selected) + step]
  if (next) void show(next)
}
on('media-close', () => viewer.close())
// 点遮罩退出，点图片或工具条仅执行对应的预览操作。
viewer.addEventListener('click', event => {
  if (event.target !== viewer) return
  const rect = viewer.getBoundingClientRect()
  if (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) viewer.close()
})
viewer.addEventListener('close', () => { if (!viewer.open) clearStage() })
viewer.addEventListener('keydown', event => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    move(event.key === 'ArrowLeft' ? -1 : 1)
  }
})
on('media-prev', () => move(-1))
on('media-next', () => move(1))
on('media-fit', () => resize(zoom ? 0 : 1))
on('media-minus', () => resize(Math.max(0.125, zoom / 2)))
on('media-plus', () => resize(zoom ? Math.min(4, zoom * 2) : 1))
