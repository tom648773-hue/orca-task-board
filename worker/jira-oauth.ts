import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import * as z from 'zod'

export class SourceError extends Error {}
export const resource = 'https://mcp.atlassian.com/v2/mcp'
const auth = 'https://auth.atlassian.com'
const scopes = ['read:me', 'read:account', 'offline_access', 'read:jira:agent-interface',
  'search:jira:agent-interface', 'write:jira:agent-interface']
const credential = z.string().regex(/^[!-~]{1,32768}$/)
export const grant = z.object({
  client: credential, refresh: credential, expires: z.number().int().positive(), writable: z.boolean()
})
const nonce = () => randomBytes(32).toString('base64url')

/** 发现和注册只用于手动连接，任何服务器响应都不能改变实际发送凭据的目标。 */
async function request(url: string, body?: URLSearchParams | Record<string, unknown>) {
  const form = body instanceof URLSearchParams
  const response = await fetch(new URL(url), {
    redirect: 'error', signal: AbortSignal.timeout(12000), method: body ? 'POST' : 'GET',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined
  })
  if (!response.ok) {
    if (response.status === 429) throw new SourceError('source-limit')
    if ([400, 401, 403].includes(response.status)) throw new SourceError('jira-reconnect')
    throw new SourceError('source-offline')
  }
  return await response.json() as unknown
}

/** 令牌端点只调用一次。服务端显式缩减授权时必须仍有读取与搜索权限，省略 scope 沿用原请求。 */
async function exchange(client: string, params: Record<string, string>, writable = true) {
  const reply = z.object({ token_type: z.string().regex(/^bearer$/i), access_token: credential,
    refresh_token: credential, expires_in: z.number().int().positive(), scope: z.string().optional()
  }).parse(await request(auth + '/oauth/token', new URLSearchParams({ client_id: client, resource, ...params })))
  const granted = reply.scope?.split(/\s+/)
  if (granted && (!granted.includes('read:jira:agent-interface') || !granted.includes('search:jira:agent-interface'))) {
    throw new SourceError('jira-scope')
  }
  return { token: reply.access_token, oauth: { client, refresh: reply.refresh_token,
    expires: Date.now() + reply.expires_in * 1000,
    writable: writable && (!granted || granted.includes('write:jira:agent-interface')) } }
}

export function renew(saved: z.infer<typeof grant>) {
  return exchange(saved.client, { grant_type: 'refresh_token', refresh_token: saved.refresh }, saved.writable)
}

/** 回调仅绑定随机本地端口。一次性随机路径、主机、参数、签发方和 state 全部核对后才消耗本次授权。 */
export async function authorize(signal: AbortSignal) {
  const metadata = z.object({ resource: z.literal(resource), authorization_servers: z.tuple([
    z.string().regex(/^https:\/\/auth\.atlassian\.com\/[A-Za-z0-9_-]+$/)
  ]), scopes_supported: z.array(z.string()) }).parse(
    await request('https://mcp.atlassian.com/.well-known/oauth-protected-resource/v2/mcp'))
  const [issuer] = metadata.authorization_servers
  const details = z.object({ issuer: z.literal(issuer), authorization_endpoint: z.literal(auth + '/authorize'),
    token_endpoint: z.literal(auth + '/oauth/token'), registration_endpoint: z.literal(issuer + '/dcr/register'),
    token_endpoint_auth_methods_supported: z.array(z.string()), code_challenge_methods_supported: z.array(z.string())
  }).parse(await request(auth + '/.well-known/oauth-authorization-server' + new URL(issuer).pathname))
  if (!details.token_endpoint_auth_methods_supported.includes('none') || !details.code_challenge_methods_supported.includes('S256') ||
      !scopes.every(scope => metadata.scopes_supported.includes(scope))) throw new SourceError('source-denied')
  signal.throwIfAborted()
  const state = nonce()
  const verifier = nonce()
  const path = '/jira/' + nonce()
  let host = ''
  let received = false
  // 授权码只保留到首次换码。回调唤醒 worker，浏览器切到前台时不依赖页面定时器。
  let notify!: () => void
  const callback = new Promise<void>(resolve => { notify = resolve })
  let code = ''
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Connection', 'close')
    const params = new URLSearchParams(req.url?.split('?').slice(1).join('?'))
    const check = Buffer.from(params.get('state') ?? '')
    if (received || signal.aborted || req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(path + '?') ||
        req.url.includes('#') || [...params.keys()].some(key => !['state', 'code', 'error', 'error_description', 'iss'].includes(key) ||
          params.getAll(key).length !== 1) || (params.has('iss') && params.get('iss') !== issuer) ||
        check.length !== state.length || !timingSafeEqual(check, Buffer.from(state)) ||
        params.has('code') === params.has('error') ||
        (params.has('code') && (!credential.safeParse(params.get('code')).success || params.has('error_description')))) {
      res.writeHead(400).end('无效的 Jira 授权回调。')
      return
    }
    received = true
    code = params.get('code') ?? ''
    res.end(code ? '已收到授权回调，尚未连接。请返回原 task board 或编辑器，按提示选择站点和项目，等待验证并保存。' : '授权已取消，可关闭此页。')
    server.close()
    notify()
  })
  server.maxConnections = 8
  server.unref()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => { server.close(); server.closeAllConnections() }
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    const address = server.address()
    if (!address || typeof address === 'string') throw new SourceError('source-offline')
    host = '127.0.0.1:' + address.port
    const redirect = 'http://' + host + path
    const { client_id } = z.object({ client_id: credential, token_endpoint_auth_method: z.literal('none').optional(),
      redirect_uris: z.tuple([z.literal(redirect)]).optional() }).parse(await request(issuer + '/dcr/register', {
      client_name: 'Orca Task Board', application_type: 'native', token_endpoint_auth_method: 'none',
      redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      scope: scopes.join(' ')
    }))
    signal.throwIfAborted()
    const query = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      scope: scopes.join(' '), resource, prompt: 'consent' })
    return { url: auth + '/authorize?' + query, callback, async take() {
      signal.throwIfAborted()
      if (!code) throw new SourceError('jira-cancelled')
      const value = code
      code = ''
      return exchange(client_id, { code: value, grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier })
    } }
  } catch (error) {
    close()
    throw error
  }
}
