import processes from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import * as z from 'zod'
import { mediaMime, MAX_BYTES } from './tapd/tapd-media-preview'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'

// 浮窗只复用 task board 已有的业务入口，不开放通用宿主调用、密钥读写、终端或任意文件接口。
const methods = new Set([
  'center-list', 'center-slice', 'center-daily', 'center-project', 'connection', 'projects', 'item', 'members', 'edit', 'status-options', 'status-change',
  'source-connect', 'source-projects', 'source-select', 'source-item', 'source-members', 'source-update', 'source-status-options',
  'custom-tasks', 'custom-attachments', 'workspace-states', 'workspace-merges', 'workspaces', 'open-workspace',
  'orca-projects', 'local-workspaces', 'codex-models', 'start-workspace', 'retry-chat',
  'media-list', 'media-cancel', 'image-preview', 'image-preview-chunk', 'attachment-preview', 'video-cover', 'video-preview',
  'attachment-text'
])
const preference = z.object({
  key: z.string().regex(/^(?:task-board:(?:view|display|board-order|tapd-local-layout|filters:(?:custom|[a-f0-9]{32}))|selected-project:\d{1,30}|destination:(?:\d{1,30}|custom|jira|github):\d{1,30}|task-board:(?:codex|auto-merge|day))$/),
  value: z.json().optional()
})
// 独立预览仅接收已加载的媒体字节，不接受远程地址、文件路径或脚本。
const mediaPart = z.object({
  transfer: z.string().regex(/^[a-f0-9]{32}$/), index: z.number().int().min(0).max(255), size: z.number().int().positive().max(MAX_BYTES.video),
  position: z.number().finite().nonnegative(), mime: z.string().max(32), base64: z.string().min(4).max(524288).base64()
})
type Handler = Parameters<PluginWorkerOrcaApi['panels']['handle']>[1]
type Request = (name: string, input: unknown) => Promise<unknown>

/** 将同一份业务处理器注册给宿主和私有窗口。插件上下文保持独立，不缓存其他实例的账号或连接。 */
export function dashboardBridge(host: PluginWorkerOrcaApi) {
  const handlers = new Map<string, Handler>()
  const orca: PluginWorkerOrcaApi = {
    host: host.host, storage: host.storage, secrets: host.secrets, commands: host.commands,
    panels: { handle(name, handler) {
      handlers.set(name, handler)
      return host.panels.handle(name, handler)
    } }
  }
  async function invoke(name: string, input: unknown) {
    const handler = handlers.get(name)
    if (!handler) throw new Error('未知任务请求')
    return handler(input)
  }
  // 仅允许 task board 自己的偏好键。工作区关联、操作回执和附件路径一律由对应的业务入口读写。
  const request: Request = async (name, input) => {
    if (name === 'preference-read' || name === 'preference-write') {
      const { key, value } = preference.parse(input)
      if (name === 'preference-read') return host.storage.get(key)
      if (value === undefined) throw new Error('缺少偏好值')
      return host.storage.set(key, value)
    }
    if (!methods.has(name)) throw new Error('不支持的任务操作')
    return invoke(name, input)
  }
  return { orca, request, invoke }
}

/** 同一 worker 仅维护一个原生 task board。入口不依赖当前仓库，不打开编辑器、不在项目内生成文件。 */
export function dashboardCommand(request: Request) {
  const failed = '无法打开 task board 浮窗，请检查本机 Swift 环境和插件安装。'
  let current: ReturnType<typeof create> | undefined
  let opening: Promise<string | undefined> | undefined
  // 独立媒体窗口复用预热进程，传输凭据只存在于本次管道。更换窗口或进程时旧回执失效。
  let playback: { transfer: string; index: number; size: number; mime: string } | undefined
  let pending: ((ok: boolean) => void) | undefined
  function create() {
    // 只运行插件随附的固定脚本，不通过 shell，不把工作区环境、认证信息或任务内容放进参数。
    const file = fileURLToPath(new URL('./task-board.swift', import.meta.url))
    const { HOME, TMPDIR, LANG } = process.env
    const child = processes.spawn('/usr/bin/swift', [file], {
      cwd: '/', shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME, TMPDIR, LANG, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
    })
    // 预热的窗口不能阻止宿主退出。父进程结束后子进程通过管道 EOF 自行退出。
    child.unref?.()
    for (const stream of [child.stdin, child.stdout]) {
      if ('unref' in stream && typeof stream.unref === 'function') stream.unref()
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let resolve!: (ok: boolean) => void
    const ready = new Promise<boolean>(done => { resolve = done })
    const timer = setTimeout(() => { stop(); child.kill() }, 25_000).unref()
    // 关闭窗口不取消已提交的建区或状态操作，迟到的回执不转发到新窗口。
    function send(result: unknown) {
      if (current !== session || !child.stdin.writable) return
      child.stdin.write(JSON.stringify(result) + '\n')
    }
    const session = { ready, send }
    function stop() {
      clearTimeout(timer)
      if (current === session) {
        current = undefined
        pending?.(false)
        playback = undefined
      }
      lines.close()
      resolve(false)
    }
    child.once('error', stop)
    child.once('exit', stop)
    child.stdin.on('error', stop)
    // 结构错误、业务异常和原始子进程错误均不输出到插件日志。
    lines.on('line', async line => {
      if (line.length > 1048576 || current !== session) return
      let id: number | undefined
      try {
        const message = z.object({ id: z.number().int().positive(), name: z.string(), input: z.unknown() }).parse(JSON.parse(line))
        id = message.id
        if (message.name === 'media-ack') {
          const ack = z.object({ transfer: z.string().regex(/^[a-f0-9]{32}$/), index: z.number(), ok: z.boolean() }).parse(message.input)
          if (playback?.transfer === ack.transfer && playback.index === ack.index) pending?.(ack.ok)
          return
        }
        if (message.name === 'ready') {
          clearTimeout(timer)
          resolve(true)
          send({ id, ok: true })
          return
        }
        const value = await request(message.name, message.input)
        send({ id, ok: true, value: value ?? null })
      } catch {
        if (id) send({ id, ok: false })
      }
    })
    return session
  }

  // 初始化与来源同步并行。就绪只代表页面已载入，只有用户触发命令才展示浮窗。
  if (process.platform === 'darwin') {
    try { current = create() } catch { /* 后台不可用时保留点击重试入口。 */ }
  }

  /** 点击发生在预热期间时共用同一次启动，不重复抢焦点。 */
  async function show() {
    if (process.platform !== 'darwin') return 'task board 浮窗目前支持 macOS。'
    try {
      const session = current ??= create()
      if (!await session.ready || current !== session) return failed
      session.send({ show: true })
    } catch { return failed }
  }
  /** 首块校验文件头，后续块必须连续且总长度一致。仅原生页面已接收数据才允许发送下一块。 */
  async function preview(input: unknown) {
    const parsed = mediaPart.safeParse(input)
    if (!parsed.success || process.platform !== 'darwin') return { ok: false }
    const part = parsed.data
    const kind = part.mime.startsWith('video/') ? 'video' : 'image'
    const bytes = Buffer.from(part.base64, 'base64')
    const left = part.size - part.index * 384 * 1024
    if (part.size > MAX_BYTES[kind] || bytes.length !== Math.min(left, 384 * 1024) ||
        (!part.index && mediaMime(bytes, kind) !== part.mime)) return { ok: false }
    const session = current ??= create()
    if (!await session.ready || current !== session) return { ok: false }
    if (part.index === 0) {
      pending?.(false)
      playback = { transfer: part.transfer, size: part.size, mime: part.mime, index: 0 }
    }
    const target = playback
    if (pending || !target || target.transfer !== part.transfer || target.index !== part.index ||
        target.size !== part.size || target.mime !== part.mime) return { ok: false }
    const last = left === bytes.length
    const ok = await new Promise<boolean>(done => {
      const timer = setTimeout(() => pending?.(false), 15_000).unref()
      pending = accepted => {
        clearTimeout(timer)
        pending = undefined
        done(accepted)
      }
      session.send({ preview: { ...part, last } })
    })
    if (target === playback) {
      if (!ok || last) playback = undefined
      else target.index++
    }
    return { ok }
  }
  return {
    preview,
    open: () => opening ??= show().finally(() => { opening = undefined }),
    // 管道通知只携带变更类型，实际列表仍由经过校验的业务接口提供。
    notify: (change: 'reset' | 'updated') => current?.send({ change })
  }
}
