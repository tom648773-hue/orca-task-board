import * as z from 'zod'
import type { ExternalTaskResult } from './contracts/external-task-source'
import { tapdTaskIdSchema } from './contracts/tapd-task-ref'
import { tapdGet } from './tapd-api'

// 分块长度为 3 的倍数，Base64 编码后仍低于 Orca 单次 1 MiB 的消息上限。
const CHUNK_BYTES = 3 * 192 * 1024
export const MAX_BYTES = { image: 12 * 1024 * 1024, video: 96 * 1024 * 1024 }
const origins = new Set(['https://www.tapd.cn', 'https://tapd.cn', 'https://file.tapd.cn'])
const projectNumber = z.union([z.string(), z.number().int().safe()]).transform(String)
// 部分接口把较短的编号返回为数字。拒绝已丢失精度的长编号，避免错取其他任务的文件。
const attachmentNumber = projectNumber.pipe(tapdTaskIdSchema)
const attachment = z.object({
  id: attachmentNumber, workspace_id: projectNumber, entry_id: attachmentNumber,
  filename: z.string().trim().min(1).max(1024), content_type: z.string().nullish()
})
const download = z.object({
  Attachment: z.object({
    workspace_id: projectNumber, download_url: z.string().url().max(8192),
    id: attachmentNumber.optional(), entry_id: attachmentNumber.optional()
  })
})
type Kind = keyof typeof MAX_BYTES
type Session = { id: string; token: string }
type Source = { projectId: string } & (
  { imagePath: string } | { videoPath: string } |
  { id: string; attachmentId: string; media: Kind }
)
type Chunk = { mime: string; base64: string; next?: { handle: string; index: number } }
const invalid = { ok: false, code: 'invalid' } as const
const missing = { ok: false, code: 'not-found' } as const

/** 列出当前工单的完整附件元数据，普通文档也保留。文件名或 MIME 只用来生成入口，下载后仍须校验文件头。 */
export async function listTapdMedia(projectId: string, id: string, token: string) {
  const params = new URLSearchParams({ workspace_id: projectId, entry_id: id, limit: '200' })
  const result = await tapdGet('attachments', params, token)
  if (!result.ok) return result
  if (!Array.isArray(result.value)) return invalid
  const items: { attachmentId: string; filename: string; media: Kind | 'file' }[] = []
  const seen = new Set<string>()
  for (const row of result.value) {
    const parsed = attachment.safeParse(row?.Attachment)
    if (!parsed.success) continue
    const item = parsed.data
    if (item.workspace_id !== projectId || item.entry_id !== id || seen.has(item.id)) continue
    seen.add(item.id)
    const type = item.content_type ?? ''
    const media = /\.(png|gif|jpe?g|bmp|webp)$/i.test(item.filename) || /^image\/(png|gif|jpeg|bmp|webp)$/i.test(type)
      ? 'image' : /\.(mp4|m4v|mov|webm|og[gv])$/i.test(item.filename) || /^video\//i.test(type) ? 'video' : 'file'
    items.push({ attachmentId: item.id, filename: item.filename, media })
    if (items.length === 200) break
  }
  return { ok: true, value: items }
}

/** 正文只接受 TAPD 自有资源。附件的临时地址由 API 返回，严禁把用户令牌转发到文件站点。 */
async function resolveMedia(source: Source | { projectId: string; id: string; attachmentId: string }, token: string): Promise<ExternalTaskResult<URL>> {
  const params = new URLSearchParams({ workspace_id: source.projectId })
  if ('attachmentId' in source) {
    params.set('id', source.attachmentId)
  } else {
    const image = 'imagePath' in source
    const url = new URL(image ? source.imagePath : source.videoPath, 'https://www.tapd.cn')
    if (!origins.has(url.origin) || url.username || url.password) return invalid
    if (!image) {
      // 封面和播放仅允许读取 TAPD 资源，不接受外站、任意 API 路径或重定向。
      if ((url.pathname.startsWith('/tfl/') && /\.(mp4|m4v|mov|webm|og[gv])$/i.test(url.pathname)) ||
          (url.origin === 'https://file.tapd.cn' && url.pathname.startsWith('/attachments/tmp_download/'))) {
        return { ok: true, value: url }
      }
      return invalid
    }
    if (!url.pathname.startsWith('/tfl/') || !/\.(png|gif|jpe?g|bmp|webp)$/i.test(url.pathname)) return invalid
    params.set('image_path', url.pathname)
  }
  const result = await tapdGet('attachmentId' in source ? 'attachments/down' : 'files/get_image', params, token)
  if (!result.ok) return result
  const parsed = download.safeParse(result.value)
  if (!parsed.success) return invalid
  const item = parsed.data.Attachment
  if (item.workspace_id !== source.projectId || ('attachmentId' in source &&
    (item.id !== source.attachmentId || item.entry_id !== source.id))) return invalid
  const url = new URL(item.download_url)
  if (url.origin !== 'https://file.tapd.cn' || url.username || url.password) return invalid
  return { ok: true, value: url }
}

/** 侧栏下载与独立窗口共用文件头校验，禁止仅凭扩展名或网页声明判定媒体类型。 */
export function mediaMime(bytes: Buffer, kind: Kind): string | null {
  const header = bytes.toString('latin1', 0, 12)
  if (kind === 'video') {
    if (header.startsWith('\x1a\x45\xdf\xa3')) return 'video/webm'
    if (header.startsWith('OggS')) return 'video/ogg'
    if (header.slice(4, 8) === 'ftyp' && /^(isom|iso\d|mp4[12]|avc1|M4V |qt  |dash)/.test(header.slice(8))) {
      return 'video/mp4'
    }
    return null
  }
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(header)) return 'image/gif'
  if (header.length >= 12 && header.startsWith('BM')) return 'image/bmp'
  if (header.startsWith('RIFF') && header.endsWith('WEBP')) return 'image/webp'
  return null
}

// 头部保留首个关键帧，尾部留给容器索引。两段一起编码后低于面板单次 1 MiB 上限。
const COVER_HEAD = 512 * 1024
const COVER_TAIL = 192 * 1024

/** 文件站点可能忽略 Range。即使返回整个文件也只读取预算内的字节，随后立刻取消下载。 */
async function coverRange(url: URL, start: number, length: number, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { Range: 'bytes=' + start + '-' + (start + length - 1) }, redirect: 'error', signal
  })
  const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i)
  const size = response.status === 206 ? Number(range?.[3]) : Number(response.headers.get('content-length'))
  if (!response.body || !response.ok || size > MAX_BYTES.video ||
      (response.status === 206 ? !range || Number(range[1]) !== start : start !== 0)) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  const reader = response.body.getReader()
  const bytes = Buffer.alloc(length)
  let used = 0
  try {
    while (used < length) {
      const { done, value } = await reader.read()
      if (done) break
      const part = value.subarray(0, length - used)
      bytes.set(part, used)
      used += part.length
    }
    return { bytes: bytes.subarray(0, used), size, partial: response.status === 206 }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** 只传递已验证的视频片段，不透出签名链接。部分手机录屏把 MP4 索引写在文件末尾。 */
async function readVideoCover(url: URL) {
  const signal = AbortSignal.timeout(15_000)
  const head = await coverRange(url, 0, COVER_HEAD, signal)
  if (!head) return invalid
  const mime = mediaMime(head.bytes, 'video')
  if (!mime) return invalid
  const size = head.size || head.bytes.length
  let tail = ''
  if (head.partial && mime === 'video/mp4' && size > head.bytes.length && !head.bytes.includes('moov')) {
    const length = Math.min(size - head.bytes.length, COVER_TAIL)
    const end = await coverRange(url, size - length, length, signal)
    if (end?.size === size && end.bytes.length === length) tail = end.bytes.toString('base64')
  }
  return { ok: true, value: { mime, base64: head.bytes.toString('base64'), size, tail } } as const
}

/** 依面板请求逐块读取，最多暂存一块和当前网络片段。无长度声明的响应也严格限制累计大小。 */
async function* mediaChunks(response: Response, kind: Kind) {
  const reader = response.body!.getReader()
  let pending = Buffer.alloc(CHUNK_BYTES)
  let used = 0
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BYTES[kind]) throw new Error('媒体超出预览限制')
      let offset = 0
      while (offset < value.byteLength) {
        // 看到下一字节后才声明有后续块，文件恰好整除分块大小时不会多请求一次。
        if (used === CHUNK_BYTES) {
          yield pending
          pending = Buffer.alloc(CHUNK_BYTES)
          used = 0
        }
        const size = Math.min(value.byteLength - offset, CHUNK_BYTES - used)
        pending.set(value.subarray(offset, offset + size), used)
        offset += size
        used += size
      }
    }
    return pending.subarray(0, used)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

type Transfer = {
  sessionId: string; index: number; kind: Kind; mime?: string
  stream: ReturnType<typeof mediaChunks>; timeout?: NodeJS.Timeout
}

/** 每个会话只能顺序读取自己的分块。关闭预览、断开登录或请求中断后主动释放网络流。 */
export function createTapdMediaPreview() {
  const active = new Map<string, Transfer>()
  let generation = 0

  /** 先移出索引再停止读取，使已在等待网络的旧请求无法向新页面继续供给数据。 */
  function release(handle: string) {
    const transfer = active.get(handle)
    if (!transfer) return
    active.delete(handle)
    clearTimeout(transfer.timeout)
    void transfer.stream.return(Buffer.alloc(0)).catch(() => {})
  }

  /** 领取分块时立即递增序号，防止两个并行请求重复消费同一位置。最后一块不再保留句柄。 */
  async function chunk(sessionId: string, handle: string, index: number): Promise<ExternalTaskResult<Chunk>> {
    const transfer = active.get(handle)
    if (!transfer || transfer.sessionId !== sessionId || transfer.index !== index) return missing
    transfer.index++
    clearTimeout(transfer.timeout)
    try {
      const { value, done } = await transfer.stream.next()
      if (active.get(handle) !== transfer) return missing
      const mime = transfer.mime ?? mediaMime(value, transfer.kind)
      if (!mime || !value.length) {
        release(handle)
        return invalid
      }
      transfer.mime = mime
      if (done) release(handle)
      else transfer.timeout = setTimeout(() => release(handle), 30_000).unref()
      return { ok: true, value: {
        mime, base64: value.toString('base64'), ...(done ? {} : { next: { handle, index: transfer.index } })
      } }
    } catch {
      release(handle)
      return { ok: false, code: 'unavailable' }
    }
  }

  return {
    /** 换账号时同时使仍在等待签名地址的请求失效。 */
    clear() {
      generation++
      for (const handle of active.keys()) release(handle)
    },
    /** 仅为可见视频生成封面，沿用点播的来源和归属校验。切换账号后丢弃迟到的响应。 */
    async cover(source: Source, session: Session) {
      const current = generation
      try {
        const target = await resolveMedia(source, session.token)
        if (!target.ok) return target
        if (current !== generation) return missing
        const result = await readVideoCover(target.value)
        return current === generation ? result : missing
      } catch {
        return { ok: false, code: 'unavailable' } as const
      }
    },
    /** 图片靠近视口时加载，视频由用户点播。签名链接只在 worker 内存中短暂使用。 */
    async load(source: Source, session: Session): Promise<ExternalTaskResult<Chunk>> {
      const current = generation
      const kind = 'media' in source ? source.media : 'videoPath' in source ? 'video' : 'image'
      try {
        const target = await resolveMedia(source, session.token)
        if (!target.ok) return target
        if (current !== generation) return missing
        const response = await fetch(target.value, {
          redirect: 'error', signal: AbortSignal.timeout(kind === 'video' ? 120_000 : 20_000)
        })
        if (current !== generation || !response.body || !response.ok ||
            Number(response.headers.get('content-length')) > MAX_BYTES[kind] || active.size >= 4) {
          await response.body?.cancel().catch(() => {})
          return invalid
        }
        const handle = crypto.randomUUID()
        active.set(handle, { kind, sessionId: session.id, stream: mediaChunks(response, kind), index: 0 })
        return chunk(session.id, handle, 0)
      } catch {
        return { ok: false, code: 'unavailable' }
      }
    },
    chunk,
    /** 面板取消播放时仅能释放本账号的传输。 */
    cancel(sessionId: string, handle: string) {
      if (active.get(handle)?.sessionId === sessionId) release(handle)
      return { ok: true, value: null }
    }
  }
}

// 文件只从已核实的工单或正文资源读取，授权头止于 TAPD API。禁止重定向和把临时下载地址返回面板。
export type TicketFile = { projectId: string; id: string; attachmentId: string } |
  { projectId: string; imagePath: string } | { projectId: string; videoPath: string }

/** 按实际字节限制下载。正文资源必须通过对应媒体签名检查，普通文件保持原始内容，不执行或解压。 */
export async function readTicketFile(source: TicketFile, token: string, limit: number, signal: AbortSignal) {
  const target = await resolveMedia(source, token)
  if (!target.ok || signal.aborted) return null
  const response = await fetch(target.value, { redirect: 'error', signal })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit ||
      /text\/html/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  const parts: Buffer[] = []
  let total = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) return null
      parts.push(Buffer.from(value))
    }
    const content = Buffer.concat(parts)
    if ('imagePath' in source && !mediaMime(content, 'image')) return null
    if ('videoPath' in source && !mediaMime(content, 'video')) return null
    return content
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** 仅将可解码的文本作为纯文本返回，二进制和大文件不送入网页渲染器。 */
export async function attachmentText(source: TicketFile, token: string) {
  try {
    const data = await readTicketFile(source, token, 256 * 1024, AbortSignal.timeout(15000))
    if (data && !data.includes(0)) {
      const value = new TextDecoder('utf-8', { fatal: true }).decode(data)
      return { ok: true, value }
    }
  } catch {
    // 失败不能透出临时地址，也不能把文件当 HTML 或脚本重新加载。
  }
  return invalid
}
