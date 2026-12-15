#!/usr/bin/env node
// 登录后常驻的轻量看门进程：ZCode.exe 一出现就拉起挂件服务/浮层。
//
// 为什么不是钩子：ZCode 只有 SessionStart 等 7 个事件，没有 AppStart；
// 用户不选会话时钩子不触发，挂件就等到第一次对话才出现。
//
// 启动方式：lib/watch-install.mjs 在 Startup 文件夹写一个隐藏 VBS，登录时跑
// `node lib/zcode-watch.mjs --daemon`。它只做进程探测（tasklist），发现状态
// 从「没有 ZCode」变成「有 ZCode」时调用一次 boot-widget 的幂等启动。
//
// 使用：
//   node lib/zcode-watch.mjs --daemon     常驻（VBS 用）
//   node lib/zcode-watch.mjs --once       检测一次并启动（测试/排障）
//   node lib/zcode-watch.mjs --status     查看看门进程、Startup 项与插件启用状态
//   node lib/zcode-watch.mjs --install    安装 Startup 项并启动看门进程
//   node lib/zcode-watch.mjs --uninstall  移除
//   node lib/zcode-watch.mjs --stop       只停看门进程
//
// 反向职责：ZCode 禁用插件（「取消使用」）只改 enabledPlugins，不通知已运行的进程。
// 常驻期间每 5s 查一次插件状态，明确被禁用就停浮层、停服务、删 Startup 项并退出
// （issue #24：禁用后挂件还挂在桌面上，只能任务管理器手杀）。判定口径见
// lib/plugin-state.mjs 的头部注释。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// 先读回 ZCode 启动时保存的目录环境（登录环境通常没有 ZCODE_DATA_BASE_DIR）。
// 必须在动态 import 业务模块之前做：paths.mjs 在 import 时就定了 DATA_DIR。
function applyRuntimeEnv() {
  const home = process.env.ZCODE_HOME || path.join(os.homedir(), '.zcode')
  const file = path.join(home, 'whale', 'runtime-env.json')
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const key of ['ZCODE_HOME', 'ZCODE_DATA_BASE_DIR']) {
      const v = typeof j[key] === 'string' ? j[key].trim() : ''
      if (v && !process.env[key]) process.env[key] = v
    }
  } catch (err) {}
}
applyRuntimeEnv()

const HOME = process.env.ZCODE_HOME || path.join(os.homedir(), '.zcode')
const DATA_DIR = path.join(HOME, 'whale')
const LOG_FILE = path.join(DATA_DIR, 'zcode-watch.log')
const LOG_KEEP = 200
const INTERVAL_MS = 3000
const RETRY_DELAY_MS = 6000
const MAX_START_ATTEMPTS = 3
// 插件启用状态几拍查一次：config.json 只有几 KB，5s 的代价可忽略，
// 但又能在用户点「取消使用」后很快把挂件收掉（issue #24）。
const DISABLED_POLL_MS = 5000

const { ensureWidgetStarted } = await import('./boot-widget.mjs')
const { readPluginConfig } = await import('./credentials.mjs')
const { installWatch, startWatcher, stopWatcher, uninstallWatch, watchStatus, persistRuntimeEnv,
  watchLifecycle, watcherSource, isWatchIdentity, retireLegacyWatchRecord, staleWatchRecordAfterProbe } = await import('./watch-install.mjs')
const { default: instanceLifecycle } = await import('./instance-lifecycle.cjs')
const { newInstanceId, isProcessAlive } = instanceLifecycle
const { pluginEnabledStateNow } = await import('./plugin-state.mjs')
const { stopServer } = await import('./service.mjs')
const { stopOverlay } = await import('./overlay.mjs')
const { readStartGeneration } = await import('./start-intent.mjs')

function log(text) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + text + '\n', 'utf8')
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean)
    if (lines.length > LOG_KEEP) fs.writeFileSync(LOG_FILE, lines.slice(-LOG_KEEP).join('\n') + '\n', 'utf8')
  } catch (err) {}
}

async function acquireOwner(onQuit) {
  const control = watchLifecycle()
  // startWatcher 只在锁里发布 pending 身份，不在锁里等 ready，因此这里取同一把锁
  // 不会互等。直接 --daemon 也必须检查旧版记录，不能让 serve 覆盖 legacy PID 锁。
  return control.withLock(async () => {
    let current = control.readRecord()
    const requestedId = process.env.FOX_WATCH_INSTANCE_ID
    const source = watcherSource(fileURLToPath(import.meta.url))
    let record
    if (requestedId) {
      if (!isWatchIdentity(current) || current.pid !== process.pid || current.instanceId !== requestedId || current.state !== 'starting') {
        throw new Error('watch-start-claim-lost: pending watcher identity no longer belongs to this child')
      }
      if (current.sourceHash !== source.sourceHash || current.script !== source.script || current.executable !== source.executable) {
        control.clearRecord(current)
        throw new Error('watch-source-changed: retry startup after the update finishes')
      }
      record = current
    } else {
      if (current && !isWatchIdentity(current)) {
        if (!(await retireLegacyWatchRecord(current))) throw new Error('legacy/manual restart: old watcher identity cannot be verified')
        current = null
      }
      if (current && isProcessAlive(current.pid)) {
        if (current.state === 'starting') return null
        const proof = await control.probe(current)
        if (proof.ok) return null
        // 握手不通时再看快照：记录里的 PID 已被回收（原进程已退出，或换成了别的程序）
        // 就作废它并接管，不必让用户手动重启。
        if (!staleWatchRecordAfterProbe(current, proof) || !control.clearRecord(current)) {
          throw new Error('legacy/manual restart: watcher control handshake failed')
        }
        current = null
      }
      if (current) control.clearRecord(current)
      record = { ...source, pid: process.pid, instanceId: newInstanceId(), at: Date.now() }
    }
    return control.serve(record, { onQuit })
  })
}

export function parseTasklistOutput(text) {
  return /\bzcode\.exe\b/i.test(String(text || ''))
}

export async function isZCodeRunning(opts = {}) {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq ZCode.exe', '/NH'], {
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 64 * 1024,
      })
      return parseTasklistOutput(stdout)
    } catch (err) {
      return false
    }
  }
  try {
    const { stdout } = await execFileAsync('pgrep', ['-x', 'ZCode'], { timeout: 2000 })
    return String(stdout || '').trim().length > 0
  } catch (err) {
    return false
  }
}

// 只修复同一次启动中的明确失败，绝不变成“用户关了又拉起”的心跳恢复。
// 一旦成功、复用或主动让给 dock，本次 ZCode present 周期便不再尝试。
export function shouldRetryWatchStart(result, attempts) {
  if (!result || result.skipped || attempts >= MAX_START_ATTEMPTS) return false
  const overlay = String(result.overlay || '')
  if (overlay === 'skipped:dock-online' || overlay === 'skipped:dock-quit') return false
  return String(result.server || '').startsWith('failed:') || overlay.startsWith('failed:') || overlay === 'skipped:budget'
}

// daemon 和隔离测试使用同一调度器，覆盖关闭与排队重试的实际交错。
export function createWatchStartSchedule({ now = Date.now, readGeneration = readStartGeneration, attempt = runOnce } = {}) {
  let present = false, attempts = 0, retryAt = 0, generation
  return {
    async tick(running) {
      if (!running) {
        present = false
        attempts = 0
        retryAt = 0
        return null
      }
      if (!present) {
        generation = readGeneration()
        present = true
      } else if (!retryAt || now() < retryAt) return null
      if (readGeneration() !== generation) {
        retryAt = 0
        return { result: { skipped: 'startup-cancelled' }, attempts, retryAt }
      }
      attempts++
      let result
      try { result = await attempt({ expectedGeneration: generation }) } catch (err) {
        result = { server: 'failed:' + String(err.message || err), overlay: 'skipped' }
      }
      retryAt = shouldRetryWatchStart(result, attempts) ? now() + RETRY_DELAY_MS : 0
      return { result, attempts, retryAt }
    },
  }
}

async function runOnce(opts = {}) {
  // 插件被禁用后不允许再拉起任何东西：SessionStart 钩子在禁用后本来就不会跑，
  // 但看门进程是登录级常驻，必须自己过这一道门。
  const plugin = pluginEnabledStateNow()
  if (plugin.state === 'disabled') {
    log('skip plugin-disabled ' + plugin.matched.map((m) => m.key).join(','))
    return { ok: true, zcodeRunning: await isZCodeRunning(), skipped: 'plugin-disabled' }
  }
  const running = await isZCodeRunning()
  if (!running) {
    log('probe zcode=absent')
    return { ok: true, zcodeRunning: false, started: false }
  }
  const cfg = readPluginConfig()
  if (!cfg.autoStartWithZcode) {
    log('skip autoStartWithZcode=false')
    return { ok: true, zcodeRunning: true, skipped: 'autoStartWithZcode=false' }
  }
  const startedAt = Date.now()
  const r = await ensureWidgetStarted({ cfg, startedAt, source: 'zcode-watch', expectedGeneration: opts.expectedGeneration })
  log(
    'zcode=present server=' + r.server +
      ' overlay=' + r.overlay +
      ' dock=' + r.dock +
      ' elapsed=' + (Date.now() - startedAt) + 'ms'
  )
  return { ok: true, zcodeRunning: true, ...r }
}

// 用户点了「取消使用」：挂件服务/浮层都还活着，连同看门进程自己一起收掉。
// Startup 项同时删掉（插件已被禁用，保留它只会每次登录白起一次再退出）；
// 重新启用插件后由 SessionStart 钩子（autostart.mjs 的 installWatch）自动装回。
// 自己退出时只撤 Startup 项，不向自己的控制端点发 quit 并等待自己退出；
// stopWatcher:false 保持“不停止 watcher、不清理实例记录”的语义。
async function shutdownForPluginDisabled(plugin) {
  const keys = plugin.matched.map((m) => m.key).join(',')
  log('plugin disabled (' + keys + ')；收掉挂件与看门进程')
  let overlay = 'unknown'
  try {
    const r = await stopOverlay()
    overlay = r && r.ok ? 'stopped' : (r && r.error) || 'not-running'
  } catch (err) {
    overlay = 'error:' + String((err && err.message) || err)
  }
  let server = 'unknown'
  try {
    const r = await stopServer()
    server = r && r.ok ? 'stopped' : (r && r.error) || 'not-running'
  } catch (err) {
    server = 'error:' + String((err && err.message) || err)
  }
  let vbs = 'absent'
  try {
    const r = await uninstallWatch({ stopWatcher: false })
    vbs = r && r.removed ? 'removed' : 'absent'
  } catch (err) {
    vbs = 'error:' + String((err && err.message) || err)
  }
  log('shutdown overlay=' + overlay + ' server=' + server + ' startup=' + vbs)
}

async function daemon() {
  let stopping = false
  let owner
  const stop = async (signal) => {
    if (stopping) return
    stopping = true
    log('watch stop ' + signal)
    try { if (owner) await owner.close() } catch (err) { log('watch close failed ' + err.message) }
    process.exit(0)
  }
  try {
    owner = await acquireOwner(() => stop('authenticated quit'))
  } catch (err) {
    const text = String(err.message || err)
    log('watch claim failed ' + text)
    console.error(text)
    return 1
  }
  if (!owner) return 0
  // 常规停止 close 一次（POSIX 同时释放 socket）；exit 兜底仍只按 nonce+PID
  // 清理自己的记录。控制器等待进程真正退出后才认停止成功。
  process.on('exit', () => { try { owner.cleanup() } catch (err) { log('watch cleanup failed ' + err.message) } })
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
  log('watch start pid=' + process.pid)

  let last = null
  const schedule = createWatchStartSchedule()
  let lastPluginCheckAt = 0
  for (;;) {
    if (stopping) return
    // 反向职责：用户在 ZCode 里禁用/卸载插件时不会通知已运行的进程，这里自己看。
    if (Date.now() - lastPluginCheckAt >= DISABLED_POLL_MS) {
      lastPluginCheckAt = Date.now()
      const plugin = pluginEnabledStateNow()
      if (plugin.state === 'disabled') {
        await shutdownForPluginDisabled(plugin)
        await stop('plugin-disabled')
        return 0
      }
    }
    const running = await isZCodeRunning()
    if (stopping) return
    try {
      const tick = await schedule.tick(running)
      if (tick?.retryAt) log('watch retry scheduled attempt=' + (tick.attempts + 1))
      if (tick?.result.skipped === 'startup-cancelled') log('watch retry cancelled by explicit close')
    } catch (err) {
      log('watch start coordination failed ' + String(err.message || err))
    }
    if (!running && last === true) log('zcode=absent (process exit); keep service running')
    last = running
    await new Promise((r) => setTimeout(r, INTERVAL_MS))
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--install')) {
    persistRuntimeEnv()
    const w = installWatch()
    const s = await startWatcher()
    console.log(JSON.stringify({ install: w, watcher: s, status: await watchStatus() }, null, 2))
    return w.ok && s.ok ? 0 : 1
  }
  if (args.includes('--uninstall')) {
    const r = await uninstallWatch()
    console.log(JSON.stringify(r, null, 2))
    return r.ok ? 0 : 1
  }
  if (args.includes('--stop')) {
    const r = await stopWatcher()
    console.log(JSON.stringify(r, null, 2))
    return r.ok ? 0 : 1
  }
  if (args.includes('--status')) {
    console.log(
      JSON.stringify(
        { ...(await watchStatus()), zcodeRunning: await isZCodeRunning(), plugin: pluginEnabledStateNow() },
        null,
        2
      )
    )
    return 0
  }
  if (args.includes('--once') || args.includes('--dry-run')) {
    if (args.includes('--dry-run')) {
      console.log(JSON.stringify({ zcodeRunning: await isZCodeRunning() }, null, 2))
      return 0
    }
    console.log(JSON.stringify(await runOnce(), null, 2))
    return 0
  }
  return daemon()
}

function isEntry() {
  try {
    return process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
  } catch (err) {
    return false
  }
}

// 被 selftest/CLI import 时只导出函数，不启动看门循环。
if (isEntry()) {
  const code = await main()
  if (typeof code === 'number') process.exit(code)
}
