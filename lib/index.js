/**
 * dsh-free-model-check —— 宿主半。
 *
 * 浏览器半侧直接调同源 /api/our-free-model/*（dsh-our-free-model 提供）。
 * 这里额外注册一个小 API，把「渠道包」里其它家的模型也暴露给检测面板：
 *   GET  /api/free-model-check/channel-models
 *   POST /api/free-model-check/channel-probe  { model }
 *
 * 为什么需要宿主半：our-free-model 的本地转发 / relay 的 JSON 响应没有 CORS 头，
 * 浏览器跨端口读不到；宿主半在服务端调 relay（同一台机器，无 CORS），再同源返回。
 *
 * relay 的 host/port/key 从 ~/.dsh/our-free-model/settings.json 的
 * chanGateway.relay 读（our-free-model 2.1.0 起存在）。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const name = 'free-model-check'

/** 没有必需服务；webServer 靠 ctx.inject 延迟等。 */
export const inject = []

const API_PREFIX = '/api/free-model-check'

/** 不是「接入的其他家」：our-free-model 自己的免费 lane、区域 lane，以及 modlens 的包装副本。 */
const EXCLUDED_ID = /^(?:our-free-model|our-free-model-region)\/|^modlens-|^deepseek-modlens\//

function relayConfig() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const file = path.join(home, 'our-free-model', 'settings.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const relay = raw && raw.chanGateway && raw.chanGateway.relay
    if (!relay || relay.enabled === false || !relay.key) return null
    const port = Number(relay.port)
    if (!Number.isFinite(port) || port <= 0) return null
    return { host: relay.host || '127.0.0.1', port, key: String(relay.key) }
  } catch {
    return null
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return resolve({})
      try { resolve(JSON.parse(text)) } catch { reject(new Error('request body is not valid JSON')) }
    })
    req.on('error', reject)
  })
}

/** 与 dsh-our-free-model 的 trust 栅栏同款：优先用宿主的 connection.admit，否则做结构检查。 */
function rejectionFor(req, connection) {
  try {
    if (connection && typeof connection.admit === 'function') {
      const admission = connection.admit(req)
      return admission && typeof admission === 'object' ? admission.rejection : undefined
    }
    if (connection && typeof connection.requestRejection === 'function') {
      const status = connection.requestRejection(req)
      return status === undefined ? undefined : status
    }
  } catch {
    return 503
  }
  const host = authorityOf(req.headers && req.headers.host, 'http')
  if (host === null || !['127.0.0.1', '[::1]', '::1', 'localhost'].includes(host.hostname)) return 403
  const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase()
  if (site === 'cross-site') return 403
  for (const header of ['origin', 'referer']) {
    const raw = req.headers && req.headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (header === 'referer' && raw.startsWith('dsh-app://app')) continue
    const a = authorityOf(raw.trim())
    if (a === null) return 403
    if (a.scheme !== host.scheme || a.hostname !== host.hostname || a.port !== host.port) return 403
  }
  return undefined
}

function authorityOf(value, defaultScheme) {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.includes('://') ? value.trim() : `${defaultScheme || 'http'}://${value.trim()}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.replace(':', ''), hostname: url.hostname.toLowerCase(), port }
}

/**
 * 把 relay 的 model 对象转成：id / name / provider / vision / reasoning / canDisableThinking。
 * 元数据只有 input、reasoning，没有 contextWindow / maxOutput（渠道模型拿不到）。
 */
function toRow(m) {
  const id = String(m && m.id ? m.id : '')
  const reasoning = !!(m && m.reasoning)
  const efforts = m && m.reasoning && Array.isArray(m.reasoning.efforts) ? m.reasoning.efforts : []
  return {
    id,
    modelId: id.includes('/') ? id.slice(id.indexOf('/') + 1) : id,
    name: m && m.name ? String(m.name) : id,
    provider: m && m.owned_by ? String(m.owned_by) : (id.includes('/') ? id.split('/')[0] : ''),
    vision: !!(m && Array.isArray(m.input) && m.input.includes('image')),
    reasoning,
    canDisableThinking: reasoning && efforts.some((e) => e && (e.canonical === 'none' || e.id === 'off')),
  }
}

async function listChannelModels(cfg) {
  const r = await fetch(`http://${cfg.host}:${cfg.port}/v1/models`, {
    headers: { authorization: 'Bearer ' + cfg.key },
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) return { ok: false, error: `relay /v1/models HTTP ${r.status}`, models: [] }
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  const data = body && Array.isArray(body.data) ? body.data : []
  const models = data.filter((m) => m && typeof m.id === 'string' && !EXCLUDED_ID.test(m.id)).map(toRow)
  return { ok: true, models }
}

async function probeChannelModel(cfg, modelId) {
  const started = Date.now()
  try {
    const r = await fetch(`http://${cfg.host}:${cfg.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.key },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        max_tokens: 8,
        stream: false,
      }),
      signal: AbortSignal.timeout(30000),
    })
    const text = await r.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = null }
    const ok = r.ok && !!(data && Array.isArray(data.choices) && data.choices.length > 0)
    let message = ''
    if (!ok) {
      const err = data && data.error
      message = String((err && (err.message || err.code)) || err || text || '')
        .replace(/\s+/g, ' ')
        .slice(0, 160)
    }
    return { ok, status: r.status, ms: Date.now() - started, message }
  } catch (error) {
    const aborted = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      message: aborted ? '超时(30s)' : ('网络错误：' + String((error && error.message) || error).slice(0, 120)),
    }
  }
}

async function handler(req, res, connection) {
  const rejection = rejectionFor(req, connection)
  if (rejection !== undefined) {
    return json(res, rejection, { error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission unavailable' : 'forbidden' })
  }
  const url = new URL(req.url || '/', 'http://localhost')
  const routePath = url.pathname.slice(API_PREFIX.length).replace(/\/+$/, '') || '/'
  const method = String(req.method || 'GET').toUpperCase()
  try {
    if (method === 'GET' && routePath === '/channel-models') {
      const cfg = relayConfig()
      if (!cfg) return json(res, 200, { ok: false, error: '渠道包 relay 未启用或读不到设置', models: [] })
      const listed = await listChannelModels(cfg)
      return json(res, 200, { ok: listed.ok, error: listed.error, models: listed.models || [] })
    }
    if (method === 'POST' && routePath === '/channel-probe') {
      const body = await readJson(req).catch(() => null)
      const modelId = body && typeof body.model === 'string' ? body.model : ''
      if (modelId === '') return json(res, 400, { ok: false, error: 'model 必填' })
      const cfg = relayConfig()
      if (!cfg) return json(res, 200, { ok: false, status: 0, ms: 0, message: '渠道包 relay 未启用或读不到设置' })
      const result = await probeChannelModel(cfg, modelId)
      return json(res, 200, result)
    }
    return json(res, 404, { error: 'not found' })
  } catch (error) {
    return json(res, 500, { error: String((error && error.message) || error) })
  }
}

export function apply(ctx) {
  // webServer 可能还没提供：ctx.inject 会等它出现再挂路由（和 our-free-model 一样）。
  // DSH 0.3.0 起 Cordis 依赖注入收紧：connection.admit() 内部会读 connection.authentication，
  // 调用方 ctx 必须声明这两个 inject，否则代理抛错 → 所有请求被当成 503 admission unavailable。
  ctx.inject(['webServer', 'connection', 'connection.authentication'], (scoped) => {
    const server = scoped.webServer
    const connection = () => {
      try { return typeof scoped.get === 'function' ? scoped.get('connection') : undefined } catch { return undefined }
    }
    const api = (req, res) => handler(req, res, connection())
    scoped.effect(() => server.register({ kind: 'prefix', path: API_PREFIX, handler: api }), 'free-model-check: api routes')
  })
}
