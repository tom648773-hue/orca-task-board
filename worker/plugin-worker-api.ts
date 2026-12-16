export type PluginWorkerOrcaApi = {
  // 仅桌面宿主需要注册入口。没有命令桥的离线面板不启动定时同步。
  commands?: {
    register(id: string, handler: () => Promise<string | void>): unknown
  }
  host: {
    call(method: string, params?: unknown): Promise<unknown>
    has(method: string): boolean
  }
  panels: {
    // 同一 HTML 同时用于侧栏和编辑器，调用端的真实表面由宿主提供，不能从请求正文推断。
    handle(name: string, handler: (input: unknown, context?: {
      signal?: AbortSignal
      panel: { id?: string; surface: 'panel' | 'editor'; contributionId: string }
    }) => unknown): unknown
  }
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
}
