// OpenCode Go 订阅用量：三窗口百分比 + 本地 token 用量。
//
// 与 vendors.mjs 的关系：opencode-go 模板负责「接口 + 鉴权 + 字段路径」，
// 但这里**不经过 vendors 的 5 分钟远程缓存**——那个缓存是给厂商面板/菜单用的，
// 对 2 分钟心跳来说太粗（比例要 5 分钟才动一次）。OCG 的 usage 端点实测无限流、
// 不产生用量费用，所以这里自建 120s TTL + in-flight 单飞，直接调模板取数。
//
// 数据源：
//   - 三窗口：TEMPLATES['opencode-go'].quota（GET /zen/go/v1/usage，Bearer key）
//   - 本轮/今日 token：turn-cost / usage-records（只作辅助，不进气泡）
import { TEMPLATES, fetchFromTemplate, resolveTemplateKey } from './vendors.mjs'
import { readLatestTurn } from './turn-cost.mjs'
import { usageRecords } from './usage-records.mjs'

// 官方窗口名 → 挂件用词（5h / 周 / 月）。未知窗口原样保留。
const LABELS = { '5 小时': '5h', '本周': '周', '本月': '月' }
// OCG 的 5h 额度是请求数口径（console 显示 Est. requests / 5 hr ≈ 43,300），
// 千万级 token 才动 1%——增长极慢、percent 又是整数，2 分钟刷一次看不到变化。
// 与前端 5 分钟心跳对齐；火山保持 2 分钟（Percent 6 位小数、增长快）。
const TTL_MS = 300_000

let cache = null // { at, payload }
let pending = null
// 窗口值变化时记一次采样时间：前端气泡用它判断「两轮之间有没有新观测」，
// 没有新观测就不显示增量（不显示假的 +0%）。
let lastSig = ''
let lastSampledAt = 0

function toWindows(raw) {
  return (Array.isArray(raw) ? raw : []).map((w) => ({
    label: LABELS[w.label] || w.label || '额度',
    percentUsed: Number(w.percentUsed) || 0,
    resetAt: w.resetAt || null,
  }))
}

async function fetchQuota(force) {
  if (pending) return pending
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.payload
  const tpl = TEMPLATES['opencode-go']
  if (!tpl) return { ok: false, reason: 'no-template', windows: [] }
  const { key, source } = resolveTemplateKey('opencode-go')
  pending = fetchFromTemplate(tpl, key)
    .then((r) => {
      const payload = r && r.ok
        ? { ok: true, windows: toWindows(r.windows), keySource: source }
        : { ok: false, reason: (r && r.reason) || 'unknown', windows: [], keySource: source }
      cache = { at: Date.now(), payload }
      return payload
    })
    .catch((err) => ({ ok: false, reason: String((err && err.message) || err), windows: [] }))
    .finally(() => {
      pending = null
    })
  return pending
}

export async function readOpencodeUsage(force = false) {
  let q = { ok: false, reason: 'unknown', windows: [] }
  try {
    q = await fetchQuota(!!force)
  } catch (err) {
    q = { ok: false, reason: String((err && err.message) || err), windows: [] }
  }
  const windows = q.windows || []
  const sig = windows.map((w) => w.label + ':' + w.percentUsed).join('|')
  if (sig !== lastSig) {
    lastSig = sig
    lastSampledAt = Date.now()
  }
  return {
    ok: !!q.ok,
    reason: q.ok ? undefined : q.reason || 'unknown',
    windows,
    keySource: q.keySource,
    tokens: localTokens(),
    sampledAt: lastSampledAt || Date.now(),
    updatedAt: Date.now(),
  }
}

function emptyTokens() {
  return { lastTurn: null, today: null }
}

// 本地 token：读不到就给 null（展示为 --），绝不填 0 冒充「没用过」。
function localTokens() {
  const out = emptyTokens()
  try {
    const turn = readLatestTurn()
    if (turn && turn.ok && Number.isFinite(Number(turn.tokens))) out.lastTurn = Number(turn.tokens)
  } catch (err) {}
  try {
    const rec = usageRecords()
    if (rec && rec.ok && rec.today && Number.isFinite(Number(rec.today.tokens))) out.today = Number(rec.today.tokens)
  } catch (err) {}
  return out
}
