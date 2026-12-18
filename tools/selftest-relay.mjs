// OpenCode Go 本地中转（lib/go-relay.mjs）自测：全本地回环，不访问外网、不读写
// 真实配置（config/modelsFile 全部注入临时文件）。运行：
//   node tools/selftest-relay.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  handleRelay,
  mapUpstreamPath,
  detectRelayEntries,
  resolveRelayState,
  relayStatus,
  isRelayEndpointUrl,
  sessionIdFor,
  normalizeModelText,
} from '../lib/go-relay.mjs'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fox-relay-selftest-'))
const modelsFile = path.join(tmpDir, 'models.json')

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('ok - ' + name)
  } catch (err) {
    console.error('FAIL - ' + name)
    console.error(err && err.stack ? err.stack : err)
    process.exitCode = 1
  }
}

function writeModels(obj) {
  fs.writeFileSync(modelsFile, JSON.stringify(obj), 'utf8')
}

// ---------- 1. 纯函数 ----------
await test('mapUpstreamPath 路由映射', () => {
  assert.equal(mapUpstreamPath('/relay/v1/chat/completions'), '/openai/v1/chat/completions')
  assert.equal(mapUpstreamPath('/relay/v1/responses?x=1'), '/openai/v1/responses?x=1')
  assert.equal(mapUpstreamPath('/relay/v1/models'), '/v1/models')
  assert.equal(mapUpstreamPath('/relay/models'), '/v1/models')
  assert.equal(mapUpstreamPath('/relay/v1/messages'), '/anthropic/v1/messages')
  assert.equal(mapUpstreamPath('/relay/v1beta/models/gemini:generate'), '/google/v1beta/models/gemini:generate')
  assert.equal(mapUpstreamPath('/relay/inference/go/openai/v1/chat/completions'), '/inference/go/openai/v1/chat/completions')
})

await test('sessionIdFor 稳定且区分对话', () => {
  const body = JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hello' }] })
  const a = sessionIdFor(body)
  const b = sessionIdFor(body)
  assert.match(a, /^ses_[0-9a-f]{32}$/)
  assert.equal(a, b)
  const other = sessionIdFor(JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'other' }] }))
  assert.notEqual(a, other)
  assert.match(sessionIdFor('not json'), /^ses_relay_[0-9a-f]{24}$/)
})

await test('normalizeModelText 去掉模型前缀', () => {
  const out = normalizeModelText(JSON.stringify({ model: 'opencode-go/glm-5.3', messages: [] }))
  assert.equal(JSON.parse(out).model, 'glm-5.3')
  const host = normalizeModelText(JSON.stringify({ model: 'custom-local:deepseek-v4.1-flash', messages: [] }))
  assert.equal(JSON.parse(host).model, 'deepseek-v4.1-flash')
  const raw = JSON.stringify({ model: 'glm-5.3', messages: [] })
  assert.equal(normalizeModelText(raw), raw)
})

// ---------- 2. 检测与开关 ----------
await test('isRelayEndpointUrl 识别本机中转地址', () => {
  assert.equal(isRelayEndpointUrl('http://127.0.0.1:39321/relay/v1/chat/completions', 39321), true)
  assert.equal(isRelayEndpointUrl('http://localhost:39321/relay/v1/chat/completions', '39321'), true)
  assert.equal(isRelayEndpointUrl('http://127.0.0.1:40000/relay/v1/chat/completions', 39321), false)
  assert.equal(isRelayEndpointUrl('https://opencode.ai/inference/go/openai/v1', 39321), false)
  assert.equal(isRelayEndpointUrl('not a url', 39321), false)
})

await test('detectRelayEntries 兼容数组与对象两种形状', () => {
  writeModels([{ id: 'a', url: 'http://127.0.0.1:39321/relay/v1/chat/completions' }])
  assert.deepEqual(detectRelayEntries(39321, modelsFile).ids, ['a'])
  writeModels({ models: [{ id: 'b', url: 'http://127.0.0.1:39321/relay/v1/chat/completions' }, { id: 'c', url: 'https://x' }] })
  assert.deepEqual(detectRelayEntries(39321, modelsFile).ids, ['b'])
  writeModels([])
  assert.equal(detectRelayEntries(39321, modelsFile).count, 0)
})

await test('resolveRelayState 三态与 auto 检测', () => {
  writeModels([{ id: 'deepseek-v4.1-flash', url: 'http://127.0.0.1:39321/relay/v1/chat/completions' }])
  let s = resolveRelayState(39321, { config: { relayMode: 'auto' }, modelsFile })
  assert.equal(s.enabled, true)
  assert.equal(s.reason, 'auto_detected')
  s = resolveRelayState(39321, { config: { relayMode: 'off' }, modelsFile })
  assert.equal(s.enabled, false)
  assert.equal(s.reason, 'disabled_by_config')
  s = resolveRelayState(39321, { config: { relayMode: 'on' }, modelsFile: path.join(tmpDir, 'missing.json') })
  assert.equal(s.enabled, true)
  assert.equal(s.reason, 'forced_on')
  writeModels([])
  s = resolveRelayState(39321, { config: { relayMode: 'auto' }, modelsFile })
  assert.equal(s.enabled, false)
  assert.equal(s.reason, 'auto_no_entries')
  s = resolveRelayState(39321, { config: {}, modelsFile })
  assert.equal(s.mode, 'auto')
})

// ---------- 3. 转发（HTTP 回环 + 假上游） ----------
const upstreamSeen = []
const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8')
    upstreamSeen.push({ method: req.method, url: req.url, headers: req.headers, body: bodyText })
    if (req.url === '/inference/go/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }))
      return
    }
    if (req.url === '/inference/go/openai/v1/chat/completions') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'opencode-allowance': 'remaining=0.98',
        'x-should-not-pass': 'secret',
      })
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
      setTimeout(() => {
        res.write('data: [DONE]\n\n')
        res.end()
      }, 30)
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"error":"not found"}')
  })
})

await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamPort = upstream.address().port
const upstreamOpts = { scheme: 'http', host: '127.0.0.1', port: upstreamPort, prefix: '/inference/go' }

let relayPort = 0
let relayConfig = { relayMode: 'on' }
const relayServer = http.createServer((req, res) => {
  handleRelay(req, res, relayPort, { upstream: upstreamOpts, config: relayConfig, modelsFile }).catch((err) => {
    res.writeHead(500)
    res.end(String(err))
  })
})
await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
relayPort = relayServer.address().port

function request(method, pathName, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: relayPort, path: pathName, method, headers: headers || {} }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

await test('关闭状态返回 503 relay_disabled', async () => {
  relayConfig = { relayMode: 'off' }
  const r = await request('POST', '/relay/v1/chat/completions', { 'Content-Type': 'application/json' }, '{}')
  assert.equal(r.status, 503)
  const d = JSON.parse(r.text)
  assert.equal(d.error.type, 'relay_disabled')
})

await test('auto 模式无指向条目返回 503，有指向则放行', async () => {
  relayConfig = { relayMode: 'auto' }
  writeModels([])
  let r = await request('GET', '/relay/v1/models', {})
  assert.equal(r.status, 503)
  writeModels([{ id: 'deepseek-v4.1-flash', url: 'http://127.0.0.1:' + relayPort + '/relay/v1/chat/completions' }])
  r = await request('GET', '/relay/v1/models', {})
  assert.equal(r.status, 200)
  assert.match(r.text, /deepseek-v4\.1-flash/)
})

await test('chat 转发：补会话头、透传 Authorization、剥模型前缀、SSE 与允许头', async () => {
  relayConfig = { relayMode: 'on' }
  upstreamSeen.length = 0
  const body = JSON.stringify({
    model: 'opencode-go/deepseek-v4.1-flash',
    stream: true,
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello relay' },
    ],
  })
  const r = await request(
    'POST',
    '/relay/v1/chat/completions',
    { 'Content-Type': 'application/json', Authorization: 'Bearer oc_sk_test_fake', 'User-Agent': 'WorkBuddy-test' },
    body
  )
  assert.equal(r.status, 200)
  assert.match(r.headers['content-type'], /text\/event-stream/)
  assert.equal(r.headers['opencode-allowance'], 'remaining=0.98')
  assert.equal(r.headers['x-should-not-pass'], undefined)
  assert.match(r.text, /data: \[DONE\]/)
  assert.equal(upstreamSeen.length, 1)
  const seen = upstreamSeen[0]
  assert.equal(seen.url, '/inference/go/openai/v1/chat/completions')
  assert.match(seen.headers['x-opencode-session'], /^ses_[0-9a-f]{32}$/)
  assert.equal(seen.headers.authorization, 'Bearer oc_sk_test_fake')
  assert.equal(seen.headers['user-agent'], 'WorkBuddy-test')
  assert.equal(JSON.parse(seen.body).model, 'deepseek-v4.1-flash')
  // 同对话再次请求 → 同一会话头；换首条消息 → 不同会话头
  await request('POST', '/relay/v1/chat/completions', { 'Content-Type': 'application/json', Authorization: 'Bearer oc_sk_test_fake' }, body)
  assert.equal(upstreamSeen[1].headers['x-opencode-session'], seen.headers['x-opencode-session'])
  const body2 = JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: '另一个对话' }] })
  await request('POST', '/relay/v1/chat/completions', { 'Content-Type': 'application/json' }, body2)
  assert.notEqual(upstreamSeen[2].headers['x-opencode-session'], seen.headers['x-opencode-session'])
  // 客户端自带会话头 → 原样保留
  await request('POST', '/relay/v1/chat/completions', { 'Content-Type': 'application/json', 'x-opencode-session': 'ses_custom' }, body2)
  assert.equal(upstreamSeen[3].headers['x-opencode-session'], 'ses_custom')
  // 未带 Authorization 的请求不伪造
  assert.equal(upstreamSeen[2].headers.authorization, undefined)
})

await test('/relay/health 返回状态与最近请求统计', async () => {
  const r = await request('GET', '/relay/health', {})
  assert.equal(r.status, 200)
  const d = JSON.parse(r.text)
  assert.equal(d.ok, true)
  assert.equal(d.enabled, true)
  assert.equal(d.mode, 'on')
  assert.ok(d.stats.total >= 4)
  assert.equal(d.stats.last.status, 200)
  assert.equal(d.stats.last.model, 'deepseek-v4.1-flash')
  assert.equal(d.stats.last.allowance, 'remaining=0.98')
})

await test('上游不可达返回 502 relay_upstream_unreachable', async () => {
  // 起一个极短命的监听拿一个必然关闭的端口
  const dead = http.createServer(() => {})
  await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve))
  const deadPort = dead.address().port
  await new Promise((resolve) => dead.close(resolve))
  const r = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handleRelay(req, res, relayPort, {
        upstream: { scheme: 'http', host: '127.0.0.1', port: deadPort, prefix: '/inference/go' },
        config: { relayMode: 'on' },
        modelsFile,
      })
    })
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      const req = http.request(
        { host: '127.0.0.1', port, path: '/relay/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' } },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            srv.close()
            resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })
          })
        }
      )
      req.on('error', reject)
      req.end('{"model":"m","messages":[]}')
    })
  })
  assert.equal(r.status, 502)
  assert.equal(JSON.parse(r.text).error.type, 'relay_upstream_unreachable')
})

await test('relayStatus 不含任何密钥字段', () => {
  const s = JSON.stringify(relayStatus(relayPort, { config: relayConfig, modelsFile, upstream: upstreamOpts }))
  assert.equal(s.indexOf('oc_sk_'), -1)
})

relayServer.close()
upstream.close()
try {
  fs.rmSync(tmpDir, { recursive: true, force: true })
} catch (err) {}
console.log('\n' + passed + ' passed' + (process.exitCode ? ', with failures' : ''))
