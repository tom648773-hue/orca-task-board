import { node, tapd } from './view.mjs'

/** Orca 分块使用 Base64。新版浏览器直接解码，旧版仅为当前块分配字节数组。 */
export function decodeBytes(base64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** 录屏索引有时在文件尾部，用同一个空白块占位保持索引偏移，不下载中间的视频内容。 */
export function coverSample({ mime, base64, tail, size }) {
  const head = decodeBytes(base64)
  const parts = [head]
  if (tail) {
    const end = decodeBytes(tail)
    let gap = size - head.byteLength - end.byteLength
    if (!Number.isSafeInteger(gap) || gap < 0 || size > 96 * 1024 * 1024) throw new Error('视频片段无效')
    const blank = new Blob([new Uint8Array(256 * 1024)])
    while (gap > 0) {
      parts.push(gap >= blank.size ? blank : blank.slice(0, gap))
      gap -= blank.size
    }
    parts.push(end)
  }
  return new Blob(parts, { type: mime })
}

/** 只保留适合侧栏的静态画面。竖屏录屏按原比例完整显示，播放时使用未缩放的视频。 */
function capture(video) {
  const canvas = node('canvas')
  const ratio = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight))
  canvas.width = Math.round(video.videoWidth * ratio)
  canvas.height = Math.round(video.videoHeight * ratio)
  const context = canvas.getContext('2d')
  if (!context || !canvas.width || !canvas.height) throw new Error('没有可用的视频画面')
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法提取封面')), 'image/jpeg', 0.86)
  })
}

/** 离屏解码第一帧，既不调用播放也不挂载到页面。片段不足时及时释放解码器，不阻挡手动点播。 */
async function firstFrame(sample) {
  const probe = node('video')
  const url = URL.createObjectURL(sample)
  probe.muted = true
  probe.playsInline = true
  probe.preload = 'auto'
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('封面加载超时')), 6000)
      probe.onloadeddata = resolve
      probe.onerror = () => reject(new Error('封面解码失败'))
      probe.src = url
    })
    return { image: await capture(probe), duration: probe.duration }
  } finally {
    clearTimeout(timer)
    probe.onerror = probe.onloadeddata = null
    probe.removeAttribute('src')
    probe.load()
    URL.revokeObjectURL(url)
  }
}

/** 给现有播放按钮加封面和时长，保留键盘操作和完整文件名，播放热区覆盖整张封面。 */
export function decorateVideo(control, label) {
  const screen = node('span', '', 'video-screen')
  const play = node('span', '', 'video-play')
  play.setAttribute('aria-hidden', 'true')
  screen.append(play)
  control.dataset.cover = 'loading'
  control.replaceChildren(screen, node('span', label, 'video-label ellipsis'))
}

/** 封面只在图片解码成功后替换占位。已切换工单时不再创建持久的对象地址。 */
async function display(control, image, duration, current, urls) {
  const cover = node('img')
  cover.alt = ''
  const url = typeof image === 'string' ? image : URL.createObjectURL(image)
  try {
    cover.src = url
    await cover.decode()
    // 用户在提取过程中快速播放并收起时，两个解码结果只采用先完成的一份。
    if (!current() || control.dataset.cover === 'ready') return
    const screen = control.querySelector('.video-screen')
    screen.prepend(cover)
    if (cover.naturalHeight > cover.naturalWidth) screen.classList.add('portrait')
    if (Number.isFinite(duration) && duration > 0) {
      const seconds = Math.max(1, Math.round(duration))
      const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
      screen.append(node('span', time, 'video-duration'))
      control.setAttribute('aria-label', '播放视频 · ' + control.title + ' · 时长 ' + time)
    }
    control.dataset.cover = 'ready'
    if (typeof image !== 'string') urls.add(url)
  } finally {
    if (typeof image !== 'string' && !urls.has(url)) URL.revokeObjectURL(url)
  }
}

/** 优先使用编辑器给出的安全封面，缺失或失效时再请求视频采样。两条路径都不自动播放。 */
export async function loadCover(control, entry, current, urls, download) {
  if (entry.poster) {
    try {
      const image = entry.poster.embedded ?? await download(entry.poster, current)
      if (image && current()) await display(control, image, null, current, urls)
      if (!current() || control.dataset.cover === 'ready') return
    } catch {
      if (!current()) return
    }
  }
  const bytes = await tapd('video-cover', entry.input)
  if (!current()) return
  const { image, duration } = await firstFrame(coverSample(bytes))
  if (current()) await display(control, image, duration, current, urls)
}

/** 分段数据不足以提取封面时，用用户实际点播后解码出的画面补齐，收起后无需再次请求。 */
export async function capturePlayingCover(control, player, current, urls) {
  if (control.dataset.cover === 'ready') return
  const image = await capture(player)
  if (current()) await display(control, image, player.duration, current, urls)
}
