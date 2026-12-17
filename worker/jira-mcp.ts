import * as z from 'zod'
import { resource, SourceError } from './jira-oauth'

type Params = Record<string, unknown>
type Tool = (name: string, args?: Params, write?: boolean, site?: string) => Promise<unknown>
// 仅当服务端明确拒绝已有会话时，读请求才允许重新初始化一次。
const sessionExpired = Symbol('jira-session')
const version = '2025-11-25'
// 限定到受支持的 HTTPS 云站点根地址。它只作为工具参数，网络请求仍只发往固定的 MCP 服务。
export const cloudUrl = z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/)

/** 只解完整 JSON 值，兼容单层字符串转义及完整代码块，绝不从说明文字中搜索地址或片段。 */
function decode(text: string): unknown {
  const body = text.trim()
  const fenced = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/i.exec(body)
  const parsed = JSON.parse(fenced?.[1] ?? body)
  return typeof parsed === 'string' ? JSON.parse(parsed) : parsed
}

/** 结构化内容优先，空对象才退回同一响应的文本副本。非文本附件不执行也不下载。 */
function jiraPayload(result: { structuredContent?: unknown; content?: unknown }) {
  const data = result.structuredContent
  if (data != null && (typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length)) {
    return typeof data === 'object' && Object.keys(data).length === 1 && 'result' in data ? data.result : data
  }
  const blocks = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(result.content)
  const texts = blocks.filter(block => block.type === 'text').map(block => z.string().parse(block.text))
  if (!texts.length) throw new SyntaxError()
  const values = texts.map(decode)
  return values.length === 1 ? values[0] : values
}

type JiraResult = { structuredContent?: unknown; content?: unknown }
const jiraObject = (value: unknown): value is Params => !!value && typeof value === 'object' && !Array.isArray(value)
const unsupportedViewer = Symbol('unsupported-viewer')

/** 只解已知结果外壳，禁止递归搜索用户、经办人或任意文本中的标识。 */
function jiraRecord(input: unknown, viewer: boolean): Params {
  let value = input
  for (let depth = 0; depth <= 4; depth++) {
    if (value == null || value === '' || Array.isArray(value) && !value.length) {
      throw new SourceError(viewer ? 'jira-viewer-empty' : 'jira-format')
    }
    if (Array.isArray(value)) {
      if (value.length !== 1) throw new SourceError(viewer ? 'jira-viewer-ambiguous' : 'jira-format')
      value = value[0]
      continue
    }
    if (typeof value === 'string') {
      value = decode(value)
      continue
    }
    if (!jiraObject(value)) throw new SourceError('jira-format')
    if (value.statusCode === 403) throw new SourceError('source-denied')
    if (value.statusCode === 401) throw new SourceError('jira-reconnect')
    if (value.statusCode === 429) throw new SourceError('source-limit')
    if (typeof value.statusCode === 'number' && value.statusCode >= 400 ||
        value.error != null || value.isError === true || value.success === false ||
        value.errors != null && !(Array.isArray(value.errors) && !value.errors.length)) throw new SourceError('jira-tool-error')
    if (viewer && (value.active === false || value.account_status === 'inactive' || value.account_status === 'closed')) {
      throw new SourceError('jira-viewer-inactive')
    }
    if (viewer && value.account_status != null && value.account_status !== 'active') throw new SourceError('jira-format')
    if (viewer && value.active != null && value.active !== true) throw new SourceError('jira-format')
    const direct = viewer ? 'accountId' in value || 'account_id' in value : 'issues' in value
    const keys = viewer ? ['data', 'result', 'currentUser'] : ['data', 'result']
    const row = value
    const wrappers = keys.filter(key => Object.hasOwn(row, key))
    if (wrappers.length + Number(direct) > 1) throw new SourceError(viewer ? 'jira-viewer-ambiguous' : 'jira-format')
    if (!wrappers.length) return value
    value = value[wrappers[0]]
  }
  throw new SourceError('jira-format')
}

/** 失败诊断仅保留结构枚举和固定字段存在性，绝不枚举或输出服务端提供的键名与内容。 */
function jiraShape(stage: 'viewer' | 'account' | 'read', result: JiraResult, value: unknown) {
  const row = jiraObject(value) ? value : {}
  const shape = Array.isArray(value) ? 'array' : jiraObject(value) ? 'object' : value == null ? 'empty' : 'scalar'
  console.info('jira-shape', stage, shape, result.structuredContent != null, Array.isArray(result.content),
    'data' in row, 'result' in row, 'currentUser' in row, 'accountId' in row, 'account_id' in row, 'issues' in row)
}

/** 两个本人工具只接受明确的账号字段。可见姓名、邮箱、时区均不参与身份核验。 */
function jiraViewer(result: JiraResult, siteBound: boolean) {
  let value = result.structuredContent
  try {
    const accounts = new Set<string>()
    let unsupported = false
    let hasText = false
    function collect(input: unknown) {
      value = input
      const row = jiraRecord(input, true)
      value = row
      if (!Object.keys(row).length) throw new SourceError('jira-viewer-empty')
      if (!('accountId' in row || 'account_id' in row)) {
        unsupported = true
        return
      }
      for (const key of ['accountId', 'account_id']) {
        if (!(key in row)) continue
        const id = row[key]
        if (id == null || id === '') throw new SourceError('jira-viewer-empty')
        if (typeof id !== 'string' || !/^[a-zA-Z0-9:-]{1,128}$/.test(id) || id === 'unknown') throw new SourceError('jira-format')
        accounts.add(id)
      }
      if (accounts.size !== 1) throw new SourceError('jira-viewer-ambiguous')
    }
    if (value != null && (!jiraObject(value) || Object.keys(value).length)) collect(value)
    // MCP 可同时返回结构化结果及其文本副本，完整 JSON 副本必须与原结果一致。
    if (result.content != null && !Array.isArray(result.content)) throw new SourceError('jira-format')
    if (Array.isArray(result.content)) {
      for (const part of result.content) {
        if (part?.type !== 'text') continue
        if (typeof part.text !== 'string') throw new SourceError('jira-format')
        if (!part.text.trim()) continue
        let decoded
        try { decoded = decode(part.text) } catch {
          // 不可解析的说明文字不作为身份依据，继续检查其他完整副本是否冲突或报告错误。
          hasText = true
          continue
        }
        collect(decoded)
      }
    }
    if (accounts.size && unsupported) throw new SourceError('jira-viewer-ambiguous')
    if (!accounts.size && (unsupported || hasText)) throw unsupportedViewer
    if (!accounts.size) throw new SourceError('jira-viewer-empty')
    return { accountId: [...accounts][0] }
  } catch (error) {
    jiraShape(siteBound ? 'viewer' : 'account', result, value)
    if (error === unsupportedViewer && siteBound) throw error
    throw error instanceof SourceError ? error : new SourceError('jira-format')
  }
}

/** 首屏与重开共用同一分页解析。只有显式 issues 数组可以代表零条工单。 */
function jiraSearchPage(result: JiraResult) {
  let value = result.structuredContent
  try {
    value = jiraPayload(result)
    const row = jiraRecord(value, false)
    value = row
    if (!Array.isArray(row.issues) || row.isLast === false && !row.nextPageToken) throw new SourceError('jira-format')
    return row
  } catch (error) {
    jiraShape('read', result, value)
    throw error instanceof SourceError ? error : new SourceError('jira-format')
  }
}

// 支持流式 HTTP 的单个 JSON 回复与事件流。只消费对应编号的回复，不响应服务器发起的调用。
async function message(response: Response, id: number) {
  const stream = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!stream) throw new SourceError('source-offline')
  const events = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
  let data = ''
  let size = 0
  try {
    while (true) {
      const { value, done } = await stream.read()
      if (value) {
        size += value.length
        if (size > 8_388_608) throw new SourceError('source-offline')
        data += value
      }
      const blocks = events ? data.split(/\r\n\r\n|\n\n|\r\r/) : [data]
      data = done ? '' : blocks.pop()!
      for (const block of blocks) {
        const json = events ? block.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n') : block
        if (!json.trim()) continue
        const reply = JSON.parse(json)
        if (reply?.jsonrpc === '2.0' && reply.id === id && !reply.method) return reply
      }
      if (done) throw new SourceError('source-offline')
    }
  } finally {
    await stream.cancel().catch(() => {})
  }
}

/** 每组调用使用独立的 MCP 会话。访问令牌仅发送给官方资源，禁止跟随跳转、执行动态工具或重放写入。 */
function client(token: string): Tool {
  let session = ''
  let serial = 0
  let protocol = version
  let ready: Promise<void> | undefined
  async function rpc(method: string, params: Params, write = false) {
    const id = ++serial
    const notify = method === 'notifications/initialized'
    const response = await fetch(new URL(resource + '?tools=all'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': protocol, ...(session ? { 'Mcp-Session-Id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(!notify ? { id } : {}), method, params })
    })
    if (response.status === 404 && session && !write) throw sessionExpired
    if (response.status === 401) throw new SourceError('jira-reconnect')
    if (response.status === 403) throw new SourceError(write ? 'source-write-denied' : 'source-denied')
    if (response.status === 429) throw new SourceError('source-limit')
    if (!response.ok) throw new SourceError(write ? 'source-unconfirmed' : 'source-offline')
    if (notify) { await response.body?.cancel(); return }
    if (method === 'initialize') session = response.headers.get('mcp-session-id') ?? ''
    const reply = await message(response, id)
    if (reply.error || reply.result?.isError) throw new SourceError(write ? 'source-unconfirmed' : 'jira-tool-error')
    if (!reply.result || typeof reply.result !== 'object') throw new SourceError(write ? 'source-unconfirmed' : 'jira-format')
    return reply.result
  }
  async function init() {
    const info = await rpc('initialize', { protocolVersion: version, capabilities: {},
      clientInfo: { name: 'orca-task-board', version: '1.0' } })
    // 服务端只能协商已实现的流式 HTTP 版本，协议失败不能伪装成站点列表为空。
    const negotiated = z.enum(['2025-03-26', '2025-06-18', version]).safeParse(info.protocolVersion)
    if (!negotiated.success) throw new SourceError('jira-protocol')
    protocol = negotiated.data
    await rpc('notifications/initialized', {})
  }
  /** 工具错误不等同于权限不足。结构化结果优先，文本仅允许完整 JSON，禁止提取嵌入的片段。 */
  async function invoke(name: string, args: Params, write: boolean) {
    // 全局本人工具不接收站点参数；调用前仍由同一会话核对站点绑定。
    const result = await rpc('tools/call', { name, arguments: name === 'atlassianUserInfo' ? {} : args }, write)
    if (write) return null
    if (name === 'getJiraCurrentUser' || name === 'atlassianUserInfo') return jiraViewer(result, name === 'getJiraCurrentUser')
    if (name === 'searchJiraIssuesUsingJql') return jiraSearchPage(result)
    try {
      return jiraPayload(result)
    } catch {
      // 只记录固定结构分类，不记录响应、字段名、站点或用户输入。
      if (name === 'getAccessibleAtlassianResources') {
        console.info('jira-discovery', 'content', result.structuredContent != null, Array.isArray(result.content))
        throw new SourceError('jira-site-content')
      }
      throw new SourceError('jira-format')
    }
  }
  // 自动发现按会话缓存，重建后重新核对原编号与域名。手动指定站点由服务端核验该授权的实际访问权。
  let sites: Promise<Map<string, string>> | undefined
  return async (name, args = {}, write = false, site) => {
    for (let attempt = 0; ; attempt++) {
      const opening = ready ??= init()
      try {
        await opening
        // Atlassian 支持把已知的云站点 URL 直接作为 cloudId。该分支只接受上层已绑定的精确域名。
        if (cloudUrl.safeParse(args.cloudId).success) {
          if (!site || args.cloudId !== 'https://' + site) throw new SourceError('source-stale')
          return await invoke(name, args, write)
        }
        const available = await (sites ??= invoke('getAccessibleAtlassianResources', {}, false).then(parseSites))
        if (name === 'getAccessibleAtlassianResources') return available
        if (typeof args.cloudId !== 'string' || !available.has(args.cloudId)) throw new SourceError('jira-no-sites')
        if (site && available.get(args.cloudId) !== site) throw new SourceError('source-stale')
        return await invoke(name, args, write)
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof z.ZodError) throw new SourceError('jira-protocol')
        if (error !== sessionExpired) throw error
        // 并发读共享重建，旧请求不能复位新会话。绝不重放任何写操作。
        if (ready === opening) {
          ready = undefined
          sites = undefined
          session = ''
          protocol = version
        }
        if (attempt || write) throw new SourceError('jira-session')
      }
    }
  }
}

const clients = new WeakMap<object, Tool>()
// 站点、项目、本人、首屏逐步补齐配置，浅拷贝仍共享本次授权对象。刷新后新对象不会沿用旧令牌。
function tools(config: { token: string; oauth?: object }) {
  const key = config.oauth ?? config
  const tool = clients.get(key) ?? client(config.token)
  clients.set(key, tool)
  return tool
}

export const projectKey = z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,49}$/)
export const domain = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/)
/** 只解一层已知响应外壳，分页元数据和集合必须从同一层读取。 */
function jiraCollection(data: unknown, name: 'resources' | 'projects') {
  if (Array.isArray(data)) return { rows: data, meta: {} }
  const object = z.record(z.string(), z.unknown())
  let row = object.parse(data)
  if ('error' in row || row.isError === true) throw new SourceError('jira-tool-error')
  if (!('values' in row || name in row || 'id' in row || 'cloudId' in row)) {
    if (row.data != null && row.result != null) throw new SourceError('jira-format')
    const nested = row.data ?? row.result
    if (Array.isArray(nested)) return { rows: nested, meta: row }
    if (nested != null) row = object.parse(nested)
  }
  if ('error' in row || row.isError === true) throw new SourceError('jira-tool-error')
  const lists = [row[name], row.values].filter(Array.isArray)
  if (lists.length > 1) throw new SourceError('jira-format')
  return { rows: lists[0] ?? [row], meta: row }
}

/** 同时识别有 scopes 的旧站点和有 products 的站点。明确无 Jira 权限的条目不参与选择。 */
function parseSites(data: unknown) {
  const sites = new Map<string, string>()
  try {
    const { rows } = jiraCollection(data, 'resources')
    for (const value of rows) {
      const access = z.object({ products: z.array(z.object({ id: z.string(), access: z.string().optional() })).nullish(),
        scopes: z.array(z.string()).nullish() }).parse(value)
      if (access.products && !access.products.some(product => /^jira(?:[-_].*)?$/i.test(product.id) &&
        !/^(?:none|denied|no[-_]access|blocked)$/i.test(product.access ?? ''))) continue
      if (access.scopes?.length && !access.scopes.some(scope => scope.includes('jira'))) continue
      const row = z.object({ id: z.uuid().optional(), cloudId: z.uuid().optional(), url: z.string() }).parse(value)
      const id = row.cloudId ?? row.id
      if (!id) throw new SyntaxError()
      if (row.id && row.id !== id) throw new SourceError('jira-format')
      const site = domain.safeParse(/^https:\/\/([^/]+)\/?$/i.exec(row.url)?.[1].toLowerCase())
      if (!site.success) continue
      if (sites.has(id) && sites.get(id) !== site.data) throw new SourceError('jira-format')
      sites.set(id, site.data)
    }
  } catch (error) {
    // 编号冲突和拒绝访问直接终止，只有无法识别的成功响应允许在原授权内指定站点。
    if (error instanceof SourceError) throw error
    console.info('jira-discovery', 'resources', Array.isArray(data))
    throw new SourceError('jira-site-content')
  }
  if (!sites.size) throw new SourceError('jira-no-sites')
  return sites
}

/** 首次登录与会话恢复使用同一条发现路径，面板只接收校验后的选项。 */
export async function jiraSites(config: { token: string; oauth: object }) {
  return await tools(config)('getAccessibleAtlassianResources') as Map<string, string>
}

type Cloud = { token: string; cloudId: string; site: string; oauth?: object }
// 数字编号只接受无精度损失的正整数，统一转换为原有的项目字符串标识。
const remoteId = z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive().transform(String)])
/** 兼容分页对象与逐条文本，保留分页元数据和重复项目校验。 */
export async function jiraProjects(config: Cloud) {
  const projects = new Map<string, { id: string; name: string }>()
  for (let startAt = 0; startAt < 5000;) {
    const data = await tools(config)('listJiraProjects', { cloudId: config.cloudId, startAt, maxResults: 50 }, false, config.site)
    const { rows, meta } = jiraCollection(data, 'projects')
    const page = z.object({ startAt: z.number().int().nonnegative().optional(), total: z.number().int().nonnegative().optional(),
      isLast: z.boolean().optional(), values: z.array(z.object({ id: remoteId, key: projectKey, name: z.string() })) })
      .parse({ ...meta, values: rows })
    // 服务端忽略偏移量或返回重复页时不得悄悄选中错误项目。
    if (page.startAt != null && page.startAt !== startAt) throw new SourceError('jira-format')
    for (const row of page.values) {
      if (projects.has(row.key)) throw new SourceError('jira-format')
      projects.set(row.key, { id: row.id, name: row.name.slice(0, 240) })
    }
    startAt += page.values.length
    // 有 isLast 时以显式标志为准，避免总数变化导致漏页。缺少分页字段的裸数组视作完整集合。
    if (page.isLast ?? (startAt >= (page.total ?? 0))) {
      if (!projects.size) throw new SourceError('jira-no-projects')
      return projects
    }
    if (!page.values.length) throw new SourceError('jira-format')
  }
  throw new SourceError('source-limit')
}

/** 只把既有业务操作映射到固定的 Jira 工具，保留上层的项目归属、版本、流转和回读校验。 */
export async function jiraTool(config: Cloud & { project: string; oauth: { writable: boolean } }, path: string,
  params: Record<string, string>, change?: { body: Params }) {
  const { cloudId, project } = config
  const invoke = tools(config)
  const call = (name: string, args: Params = {}) => invoke(name, { ...args, cloudId }, Boolean(change), config.site)
  const issueIdOrKey = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)(?:\/(?:transitions|assignee))?$/.exec(path)?.[1]
  if (change) {
    if (!config.oauth.writable || !issueIdOrKey) throw new SourceError('source-write-denied')
    if (path.endsWith('/transitions')) return call('transitionJiraIssue', { issueIdOrKey, transition: change.body.transition })
    if (path.endsWith('/assignee')) return call('editJiraIssue', { issueIdOrKey, fields: { assignee: { accountId: change.body.accountId } } })
    throw new SourceError('source-write-denied')
  }
  if (path.endsWith('/myself')) {
    try { return await call('getJiraCurrentUser') } catch (error) {
      // 仅成功但不支持的表示允许用同一授权独立核验。拒绝、空值、冲突和工具错误直接终止。
      if (error !== unsupportedViewer) throw error
      return call('atlassianUserInfo')
    }
  }
  if (path.endsWith('/search/jql')) return call('searchJiraIssuesUsingJql', {
    ...params, fields: params.fields.split(','), maxResults: Number(params.maxResults)
  })
  if (path.endsWith('/statuses')) {
    const result = await call('listJiraStatuses', { projectIdOrKey: project })
    const rows = Array.isArray(result) ? result : z.object({ values: z.array(z.unknown()) }).parse(result).values
    return rows[0]?.statuses ? rows : [{ statuses: rows }]
  }
  if (path.endsWith('/user/assignable/search')) {
    const result = await call('listJiraIssueAssignableUsers', { ...params, startAt: Number(params.startAt), maxResults: 100 })
    return Array.isArray(result) ? result : z.object({ values: z.array(z.unknown()) }).parse(result).values
  }
  if (issueIdOrKey && path.endsWith('/transitions')) {
    const result = await call('listJiraIssueTransitions', { issueIdOrKey, expand: params.expand })
    return Array.isArray(result) ? { transitions: result } : result
  }
  if (issueIdOrKey) return call('getJiraIssue', { issueIdOrKey, fields: params.fields.split(',') })
  throw new SourceError('source-invalid')
}
