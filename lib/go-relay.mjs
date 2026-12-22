// OpenCode Go 本地中转（relay）：把发往本机 /relay/* 的 OpenAI 兼容请求转发到
// OpenCode Go 网关，并补上网关强制要求的 x-opencode-session 请求头。
//
// 背景：OpenCode Go 网关在鉴权之前就校验 x-opencode-session，缺失直接 400
// MissingSessionID；而 WorkBuddy 的自定义模型配置没有填请求头的地方。挂件本地
// 服务（127.0.0.1:<port>）本来就在常驻运行，把中转作为 /relay 路由挂上来，
// 不需要再起第二个常驻进程（设计见会话结论：常驻路由 + 三态开关）。
//
// 约定：
//   - 只做转发的「管道」，不存 Key：Authorization 由 WorkBuddy 原样透传；
//   - 会话头按对话前几条内容做稳定哈希（ses_<32hex>），同一段对话命中网关的
//     prompt 缓存（与参考实现 opencode-go-relay 同思路）；
//   - 默认上游 https://opencode.ai/inference/go，测试可通过 opts.upstream 注入；
//   - 日志只记路径、状态、模型、耗时、字节数，不记 Key、不记请求体/响应体。

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { HOST_MODELS_FILE } from './host.mjs'
import { readPluginConfig } from './credentials.mjs'

export const RELAY_PREFIX = '/relay'
export const RELAY_MODES = ['auto', 'on', 'off']
export const RELAY_DEFAULT_UPSTREAM = { scheme: 'https', host: 'opencode.ai', port: 443, prefix: '/inference/go' }

// 请求体上限：1M 上下文的对话 JSON 也可能到数 MB，给 64MB 足够，同时挡住异常大包
const MAX_BODY_BYTES = 64 * 1024 * 1024
// 上游超时 15 分钟（与参考实现 relay.py 的 900s 一致）
const UPSTREAM_TIMEOUT_MS = 15 * 60 * 1000

// 逐跳头，不能原样转发
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'accept-encoding',
])

// 响应里可以透传给客户端的头（小写比较）
const PASS_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'x-request-id',
  'openai-version',
  'openai-processing-ms',
  'opencode-allowance',
  'opencode-model',
  'retry-after',
])

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
}

// 运行统计（进程内）：最近一次请求与累计计数，给 /relay/health 与设置页状态行用
const stats = { total: 0, ok: 0, failed: 0, last: null }

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  let body
  try {
    body = JSON.stringify(payload)
  } catch (err) {
    body = '{"ok":false,"error":"serialize failed"}'
  }
  res.writeHead(status, JSON_HEADERS)
  res.end(body)
}

function firstHeader(v) {
  if (Array.isArray(v)) return v.join(', ')
  return v === undefined || v === null ? '' : String(v)
}

function upstreamOf(opts = {}) {
  const u = (opts && opts.upstream) || {}
  const scheme = u.scheme === 'http' ? 'http' : 'https'
  const host = u.host || RELAY_DEFAULT_UPSTREAM.host
  const port = Number(u.port) || (scheme === 'https' ? 443 : 80)
  const prefix = String(u.prefix || RELAY_DEFAULT_UPSTREAM.prefix).replace(/\/+$/, '')
  return { scheme, host, port, prefix }
}

// ---------- 路径与模型名映射 ----------

// 客户端打到 /relay 下的路径 → 上游 /inference/go 之后的子路径（含查询串）。
// 规则与参考实现 relay.py 相同：
//   /relay/v1/models        → /v1/models
//   /relay/v1/messages*     → /anthropic/v1/messages*
//   /relay/v1beta/*         → /google/v1beta/*
//   /relay/v1/*             → /openai/v1/*
//   /relay/inference/*      → 原样（已带上游前缀的完整路径）
//   其它                    → 原样拼在上游前缀后
export function mapUpstreamPath(rawPath) {
  const text = String(rawPath || '')
  const qIndex = text.indexOf('?')
  const p = qIndex >= 0 ? text.slice(0, qIndex) : text
  const qs = qIndex >= 0 ? text.slice(qIndex) : ''
  let inner = p.startsWith(RELAY_PREFIX) ? p.slice(RELAY_PREFIX.length) : p
  if (!inner.startsWith('/')) inner = '/' + inner
  if (inner === '/' || inner === '') return '/' + qs
  if (inner === '/v1/models' || inner === '/models') return '/v1/models' + qs
  if (inner === '/v1/messages' || inner.startsWith('/v1/messages')) return '/anthropic' + inner + qs
  if (inner.startsWith('/v1beta/')) return '/google' + inner + qs
  if (inner.startsWith('/v1/')) return '/openai' + inner + qs
  if (inner.startsWith('/inference/')) return inner + qs
  return inner + qs
}

function upstreamRequestPath(rawPath, upstream) {
  const mapped = mapUpstreamPath(rawPath)
  if (mapped.startsWith('/inference/')) return mapped
  return upstream.prefix + mapped
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string') out.push(part.text)
    else if (part.type === 'input_text' && typeof part.input_text === 'string') out.push(part.input_text)
  }
  return out.join(' ')
}

// 稳定会话头：同一段对话（instructions + 前 4 条消息内容）哈希出同一个 ses_*，
// 让网关能按会话路由并命中 prompt 缓存；没有可用文本时退回随机 ID。
export function sessionIdFor(bodyText) {
  let payload = null
  try {
    payload = JSON.parse(bodyText)
  } catch (err) {
    payload = null
  }
  const parts = []
  if (payload && typeof payload === 'object') {
    if (typeof payload.instructions === 'string') parts.push(payload.instructions)
    const messages = payload.messages
    if (Array.isArray(messages)) {
      for (const msg of messages.slice(0, 4)) {
        if (msg && typeof msg === 'object') parts.push(textOf(msg.content))
      }
    }
  }
  const seed = parts.join('\n').trim()
  if (!seed) return 'ses_relay_' + crypto.randomBytes(12).toString('hex')
  const digest = crypto.createHash('sha1').update(seed.slice(0, 20000), 'utf8').digest('hex')
  return 'ses_' + digest.slice(0, 32)
}

// 去掉 opencode-go/、opencode/、custom-local: 前缀：网关只认裸模型 ID。
// custom-local: 是 WorkBuddy 宿主给自定义模型内部 id 加的前缀（models.json 条目 id 不变，
// 合并进模型列表时变成 custom-local:<id>），宿主若按内部 id 发请求需剥掉。
export function normalizeModelText(bodyText) {
  if (!bodyText) return bodyText
  let payload
  try {
    payload = JSON.parse(bodyText)
  } catch (err) {
    return bodyText
  }
  if (!payload || typeof payload !== 'object' || typeof payload.model !== 'string') return bodyText
  for (const prefix of ['opencode-go/', 'opencode/', 'custom-local:']) {
    if (payload.model.startsWith(prefix)) {
      payload.model = payload.model.slice(prefix.length)
      return JSON.stringify(payload)
    }
  }
  return bodyText
}

function modelOf(bodyText) {
  if (!bodyText) return ''
  try {
    const payload = JSON.parse(bodyText)
    return payload && typeof payload.model === 'string' ? payload.model : ''
  } catch (err) {
    return ''
  }
}

// ---------- 开关与检测 ----------

// models.json 条目 url 是否指向本机挂件的中转入口（127.0.0.1/localhost/::1 + 同端口 + /relay 前缀）
export function isRelayEndpointUrl(rawUrl, port) {
  try {
    const u = new URL(String(rawUrl || ''))
    const host = u.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') return false
    const effectivePort = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
    if (effectivePort !== Number(port)) return false
    return u.pathname === RELAY_PREFIX || u.pathname.startsWith(RELAY_PREFIX + '/')
  } catch (err) {
    return false
  }
}

// 扫描 WorkBuddy 的 models.json，找出 url 指向本机中转的条目。
// 两种形状都兼容：顶层数组 [] 与 { models: [] }；读不到/坏文件按 0 条处理（不抛错）。
export function detectRelayEntries(port, modelsFile) {
  const file = modelsFile || HOST_MODELS_FILE
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    return { count: 0, ids: [], file }
  }
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.models) ? raw.models : []
  const ids = []
  for (const m of list) {
    if (!m || typeof m !== 'object') continue
    if (!isRelayEndpointUrl(m.url, port)) continue
    const id = typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : ''
    if (id) ids.push(id)
  }
  return { count: ids.length, ids, file }
}

function modeOf(cfg) {
  const m = cfg && cfg.relayMode
  return RELAY_MODES.indexOf(m) !== -1 ? m : 'auto'
}

// 三态开关解析：
//   off  强制拒绝；on 强制放行；auto（默认）看 models.json 是否真的指向本机中转
export function resolveRelayState(port, opts = {}) {
  const cfg = opts.config || readPluginConfig()
  const mode = modeOf(cfg)
  const det = detectRelayEntries(port, opts.modelsFile)
  let enabled = false
  let reason = ''
  if (mode === 'off') {
    reason = 'disabled_by_config'
  } else if (mode === 'on') {
    enabled = true
    reason = 'forced_on'
  } else if (det.count > 0) {
    enabled = true
    reason = 'auto_detected'
  } else {
    reason = 'auto_no_entries'
  }
  const p = Number(port)
  return {
    ok: true,
    mode,
    enabled,
    reason,
    port: p,
    endpoint: 'http://127.0.0.1:' + p + RELAY_PREFIX + '/v1/chat/completions',
    health: 'http://127.0.0.1:' + p + RELAY_PREFIX + '/health',
    detectedEntries: det.count,
    detectedIds: det.ids,
    modelsFile: det.file,
  }
}

export function relayStatus(port, opts = {}) {
  const upstream = upstreamOf(opts)
  return {
    ...resolveRelayState(port, opts),
    upstream: upstream.scheme + '://' + upstream.host + (upstream.port === 443 || upstream.port === 80 ? '' : ':' + upstream.port) + upstream.prefix,
    stats: { total: stats.total, ok: stats.ok, failed: stats.failed, last: stats.last ? { ...stats.last } : null },
  }
}

function recordStat(entry, ok) {
  stats.total += 1
  if (ok) stats.ok += 1
  else stats.failed += 1
  stats.last = entry
}

// ---------- 请求转发 ----------

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settled = true
        req.resume()
        const err = new Error('请求体超过 ' + limit + ' 字节上限')
        err.status = 413
        reject(err)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

function buildUpstreamHeaders(req, bodyText, upstream, bodyLength, method) {
  const out = {}
  const lowerKeys = new Set()
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    if (lower.startsWith('sec-') || lower.startsWith('x-forwarded-')) continue
    if (value === undefined || value === null) continue
    out[lower] = firstHeader(value)
    lowerKeys.add(lower)
  }
  // 有的客户端用 api-key / x-api-key 而不是 Authorization，统一补一个
  if (!lowerKeys.has('authorization')) {
    const alt = out['api-key'] || out['x-api-key']
    if (alt) {
      out.authorization = 'Bearer ' + alt
      lowerKeys.add('authorization')
    }
  }
  if (!lowerKeys.has('x-opencode-session')) {
    out['x-opencode-session'] = sessionIdFor(bodyText)
  }
  if (!lowerKeys.has('user-agent')) {
    out['user-agent'] = 'workbuddy-opencode-go-relay/1.0'
  }
  out.host = upstream.host
  out['accept-encoding'] = 'identity'
  if (bodyLength > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
    out['content-length'] = String(bodyLength)
  }
  return out
}

// 处理 /relay 下的请求。server.mjs 在 Host/Origin 校验通过后调用；测试可直接调用。
// opts.upstream 覆盖上游（selftest 用本地假上游），opts.config / opts.modelsFile 同理。
export async function handleRelay(req, res, port, opts = {}) {
  const pathname = String((req.url || '/').split('?')[0] || '/')
  const method = (req.method || 'GET').toUpperCase()

  if (pathname === RELAY_PREFIX + '/health' || pathname === RELAY_PREFIX + '/health/') {
    sendJson(res, 200, relayStatus(port, opts))
    return
  }

  const state = resolveRelayState(port, opts)
  if (!state.enabled) {
    sendJson(res, 503, {
      error: {
        type: 'relay_disabled',
        message:
          state.mode === 'off'
            ? 'FOX 本地中转已被关闭（relayMode=off）。在挂件菜单勾选「Go 中转」可重新启用。'
            : '未检测到指向本机中转的模型条目（models.json 中 url 应填写 ' +
              state.endpoint + '）。在挂件菜单勾选「Go 中转」可强制启用。',
        mode: state.mode,
        reason: state.reason,
        endpoint: state.endpoint,
      },
    })
    return
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Content-Length': '0' })
    res.end()
    return
  }

  const startedAt = Date.now()
  const rawPath = req.url || RELAY_PREFIX + '/'

  let rawBody
  try {
    rawBody = await readRawBody(req, opts.maxBody || MAX_BODY_BYTES)
  } catch (err) {
    const status = err && err.status === 413 ? 413 : 400
    sendJson(res, status, { error: { type: 'relay_bad_request', message: String((err && err.message) || err).slice(0, 200) } })
    return
  }

  const originalText = rawBody.toString('utf8')
  const bodyText = normalizeModelText(originalText)
  const bodyBuf = bodyText === originalText ? rawBody : Buffer.from(bodyText, 'utf8')
  const model = modelOf(bodyText)

  const upstream = upstreamOf(opts)
  const targetPath = upstreamRequestPath(rawPath, upstream)
  const headers = buildUpstreamHeaders(req, bodyText, upstream, bodyBuf.length, method)
  const transport = upstream.scheme === 'http' ? http : https

  let recorded = false
  const finishLog = (status, bytes, extra) => {
    if (recorded) return
    recorded = true
    const elapsed = Date.now() - startedAt
    const ok = status >= 200 && status < 400
    const entry = {
      ts: new Date().toISOString(),
      method,
      path: pathname,
      status,
      model: model || '',
      ms: elapsed,
      bytes: bytes || 0,
    }
    if (extra && extra.allowance) entry.allowance = String(extra.allowance).slice(0, 160)
    if (extra && extra.error) entry.error = String(extra.error).slice(0, 120)
    recordStat(entry, ok)
    console.log(
      '[fox-widget] [relay] ' + method + ' ' + pathname + ' -> ' + status + ' model=' + (model || '-') + ' ' + elapsed + 'ms ' + (bytes || 0) + 'B'
    )
  }

  const options = {
    hostname: upstream.host,
    port: upstream.port,
    path: targetPath,
    method,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  }

  let responded = false
  const fail = (statusCode, type, message) => {
    if (responded) return
    responded = true
    finishLog(statusCode, 0, { error: type })
    sendJson(res, statusCode, { error: { type, message } })
  }

  const upstreamReq = transport.request(options, (upstreamRes) => {
    responded = true
    const status = upstreamRes.statusCode || 502
    const outHeaders = {}
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (!PASS_RESPONSE_HEADERS.has(name.toLowerCase())) continue
      if (value === undefined) continue
      outHeaders[name] = Array.isArray(value) ? value.join(', ') : value
    }
    const allowance = upstreamRes.headers['opencode-allowance']
    let bytes = 0
    upstreamRes.on('data', (chunk) => {
      bytes += chunk.length
    })
    upstreamRes.on('error', (err) => {
      if (!res.writableEnded) res.destroy()
      finishLog(status, bytes, { allowance, error: err && err.code ? err.code : 'stream_error' })
    })
    upstreamRes.on('end', () => {
      finishLog(status, bytes, { allowance })
    })
    if (res.writableEnded) {
      upstreamRes.destroy()
      return
    }
    res.writeHead(status, outHeaders)
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    upstreamRes.pipe(res)
    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamRes.destroy()
        finishLog(status, bytes, { allowance, error: 'client_disconnected' })
      }
    })
  })

  upstreamReq.on('timeout', () => {
    const err = new Error('upstream timeout')
    err.code = 'FOX_RELAY_TIMEOUT'
    upstreamReq.destroy(err)
  })

  upstreamReq.on('error', (err) => {
    const code = err && err.code ? String(err.code) : 'ERROR'
    if (code === 'FOX_RELAY_TIMEOUT') {
      fail(504, 'upstream_timeout', 'OpenCode Go 上游超时，请检查网络或代理设置')
    } else if (!responded) {
      fail(502, 'relay_upstream_unreachable', '连接 OpenCode Go 失败（' + code + '）。如本机需走代理才能访问 opencode.ai，请确认挂件进程的代理设置')
    } else {
      if (!res.writableEnded) res.destroy()
      finishLog(502, 0, { error: code })
    }
  })

  if (bodyBuf.length > 0) upstreamReq.write(bodyBuf)
  upstreamReq.end()
}
