// 「ZCode 一启动就拉起挂件」的登录自启装置。
//
// 为什么需要它：ZCode 插件只有 SessionStart 等 7 个钩子，没有 AppStart；
// 用户不选会话时 SessionStart 不触发，挂件就要等到第一次对话才出现。
// 这里在 Windows 启动文件夹放一个隐藏的 VBS，登录后常驻一个很轻的看门进程；
// 它只做一件事：发现 ZCode.exe 出现 → 调 boot-widget 拉起服务/浮层。
//
// 设计边界：
//   · 只写当前用户的 Startup 文件夹，不碰注册表、不需要管理员；
//   · 不存任何密钥；runtime-env.json 只记 ZCODE_HOME / ZCODE_DATA_BASE_DIR；
//   · 看门进程单实例（lock 文件）；配置 autoStartWithZcode=false 时卸载；
//   · 不自动更新：VBS 指向当前插件根的 watch 脚本；插件更新后 SessionStart
//     会重新写入新路径，并把旧实例换掉。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DATA_DIR, PLUGIN_ROOT } from './paths.mjs'
import instanceLifecycle from './instance-lifecycle.cjs'

const { createLifecycle, newInstanceId, isProcessAlive, commandLineArgs, processCommandLine, classifyRecordedPid } = instanceLifecycle
const lifecycle = createLifecycle({ dataDir: DATA_DIR, name: 'zcode-watch', recordFile: watchLockFile() })
const WATCH_KIND = 'zcode-fox-widget-watch'
const START_ID_ENV = 'FOX_WATCH_INSTANCE_ID'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 所有入口（Startup VBS、hook、CLI）使用同一把控制锁；daemon 的 owner endpoint
// 在控制锁释放后仍保持占有。PID 只用于确认已退出，绝不据此向进程发停止信号。
export function watchLifecycle() {
  return lifecycle
}

function canonicalPath(file) {
  const resolved = path.resolve(file)
  let out = resolved
  try { out = fs.realpathSync.native(resolved) } catch {}
  return process.platform === 'win32' ? out.toLowerCase() : out
}

export function watcherSource(script = watchScript(), executable = process.execPath) {
  const hash = createHash('sha256')
  const lib = path.dirname(script)
  // 看门进程会长期保留 boot-widget/overlay/credentials 等传递依赖的模块缓存。
  // 不只 hash 入口：原地更新任一 Node 模块或插件版本后都需要新的 daemon。
  let modules = []
  try { modules = fs.readdirSync(lib).filter((name) => /\.(mjs|cjs)$/.test(name)).sort().map((name) => path.join(lib, name)) } catch {}
  const files = [...new Set([script, ...modules, path.join(lib, '..', '.zcode-plugin', 'plugin.json')])]
  for (const file of files) {
    hash.update(path.relative(lib, file) + '\0')
    try { hash.update(fs.readFileSync(file)) } catch { hash.update('<missing>') }
    hash.update('\0')
  }
  return { kind: WATCH_KIND, protocol: 1, script: canonicalPath(script), executable: canonicalPath(executable), sourceHash: hash.digest('hex') }
}

export function isWatchIdentity(record) {
  return !!(record && record.kind === WATCH_KIND && record.protocol === 1 &&
    Number.isInteger(record.pid) && record.pid > 0 && /^[a-f0-9]{64}$/.test(record.instanceId || ''))
}

// 仅供持有控制锁的调用方使用。旧版没有 nonce，不能交给 clearRecord；
// 已明确死亡的旧 PID 可以迁移，但先原子移到唯一备份并核对内容，不丢原始记录。
// recycled：PID 已被别的程序占用，或原进程已退出但内核对象仍被引用——两者
// isProcessAlive 都报活，但看门进程不可能还在这个 PID 上，按死亡同样处理。
export function retireDeadWatchRecord(expected, { classify } = {}) {
  const gone = () => !isProcessAlive(expected.pid) || (!!classify && watchRecordRecycled(expected, { classify }) !== 'unknown')
  if (!expected || isWatchIdentity(expected) || !gone()) return false
  const file = watchLockFile()
  let snapshot
  try {
    snapshot = fs.readFileSync(file, 'utf8')
  } catch (err) {
    // 旧版看门进程退出时会自己 releaseLock() 删掉记录；那说明迁移目标已经消失。
    if (err.code === 'ENOENT') return true
    throw err
  }
  if (JSON.stringify(JSON.parse(snapshot)) !== JSON.stringify(expected)) return false
  const backup = file + '.legacy-' + newInstanceId() + '.bak'
  fs.renameSync(file, backup)
  if (fs.readFileSync(backup, 'utf8') !== snapshot || !gone()) {
    // 防御不使用新锁协议的外部写入者。link 是“不覆盖已有文件”的恢复，绝不把
    // 期间出现的新实例记录覆盖回旧内容；若恢复受阻，保留备份供人工检查。
    try { fs.linkSync(backup, file); fs.unlinkSync(backup) } catch {}
    throw new Error('legacy/manual restart: watcher record changed during stale-record migration')
  }
  return true
}

// 旧版锁只有 {pid, at}，没有 nonce。判活不能只凭 PID（Windows 会把死 PID
// 回收给无关进程），所以结束前必须用命令行确认「这确实是本插件的看门进程」：
// node 可执行体 + 首个位置参数是本插件的 lib/zcode-watch.mjs + 带 --daemon。
// 核验通过才动手，让「从旧版升级」能自动完成，而不是每次都要重启系统。
export function looksLikeLegacyWatcher(commandLine, script = watchScript()) {
  const args = commandLineArgs(commandLine)
  if (!args.length || !/^node(\.exe)?$/i.test(path.basename(args[0]))) return false
  let i = 1
  while (i < args.length && args[i].startsWith('-')) i++
  if (i >= args.length) return false
  const normalized = (value) => {
    const resolved = path.resolve(String(value || ''))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  if (normalized(args[i]) !== normalized(script)) return false
  return args.slice(i + 1).includes('--daemon')
}

// 记录里的 PID 被 isProcessAlive 报活，不等于看门进程还在。Windows 对所有拒绝
// PROCESS_QUERY_INFORMATION 的进程都回 EPERM——csrss/wininit/lsass 这类受保护/系统
// 进程，以及其中已退出但内核对象仍被引用的进程；它们的命令行读不到，后者在快照里
// 连一行都没有。只有成功快照给出的正面证据才能作废记录，其余一律保持保守：
//   'gone'    快照里没有这一行：进程已退出
//   'foreign' 镜像名不是 node：PID 被别的程序复用
//   'unknown' 枚举失败，或镜像名相符/读不到
function watchRecordRecycled(record, opts = {}) {
  const verdict = (opts.classify || classifyRecordedPid)(record.pid, record.executable || process.execPath)
  return verdict === 'gone' || verdict === 'foreign' ? verdict : 'unknown'
}

// A live or unresponsive owner pipe is not proof that the old watcher is gone.
export function staleWatchRecordAfterProbe(record, probe, opts = {}) {
  return record.state !== 'starting' && !probe.ok &&
    ['ENOENT', 'ECONNREFUSED'].includes(probe.code) && watchRecordRecycled(record, opts) !== 'unknown'
}

// 死记录走原有归档流程；活记录先核验命令行、确认退出后才归档。
// 核验或退出任一环节不确定，都返回 false 让调用方保守报 legacy/manual restart。
export async function retireLegacyWatchRecord(expected, opts = {}) {
  if (!expected || isWatchIdentity(expected)) return false
  if (!isProcessAlive(expected.pid)) return retireDeadWatchRecord(expected)
  const commandLine = processCommandLine(expected.pid)
  if (commandLine && looksLikeLegacyWatcher(commandLine, opts.script || watchScript())) {
    try {
      process.kill(expected.pid)
    } catch (err) {
      return false
    }
    const deadline = Date.now() + (opts.killTimeoutMs || 3000)
    while (isProcessAlive(expected.pid) && Date.now() < deadline) await sleep(40)
    if (isProcessAlive(expected.pid)) return false
    return retireDeadWatchRecord(expected)
  }
  // 命令行读不到（受保护/系统进程）时 argv 帮不上忙：看快照有没有正面证据——
  // 这一行不存在，或镜像名根本不是 node。
  return retireDeadWatchRecord(expected, { classify: opts.classify || classifyRecordedPid })
}

function sameOwner(a, b) {
  return !!(a && b && a.pid === b.pid && a.instanceId === b.instanceId)
}

function sameSource(a, b) {
  return a.script === b.script && a.executable === b.executable && a.sourceHash === b.sourceHash
}

function failure(reason, error, extra = {}) {
  return { ok: false, reason, ...(error ? { error: String(error.message || error) } : {}), ...extra }
}

function legacy(record, error) {
  return failure('legacy/manual restart', error || 'Watcher identity cannot be verified; manually restart the old watcher.', {
    manualRestart: true, ...(Number.isInteger(record?.pid) ? { pid: record.pid } : {}),
  })
}

async function locked(fn, opts = {}) {
  try { return await lifecycle.withLock(fn, { timeoutMs: opts.lockTimeoutMs || 12000 }) }
  catch (err) { return failure(err.code === 'LOCK_TIMEOUT' ? 'watch-lock-timeout' : 'watch-control-failed', err) }
}

export function watchScript() {
  return path.join(PLUGIN_ROOT, 'lib', 'zcode-watch.mjs')
}

export function defaultStartupDir(env = process.env) {
  const override = String(env.FOX_WATCH_STARTUP_DIR || '').trim()
  if (override) return override
  if (process.platform !== 'win32') return ''
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
}

export function watchVbsFile(startupDir = defaultStartupDir()) {
  if (!startupDir) return ''
  return path.join(startupDir, 'zcode-fox-widget-watch.vbs')
}

export function watchLockFile() {
  return path.join(DATA_DIR, 'zcode-watch.lock')
}

export function watchLogFile() {
  return path.join(DATA_DIR, 'zcode-watch.log')
}

export function runtimeEnvFile() {
  return path.join(DATA_DIR, 'runtime-env.json')
}

export function readWatchLock() {
  return lifecycle.readRecord()
}

export async function isWatcherRunning() {
  const status = await watchStatus()
  return status.running
}

function vbsQuote(s) {
  return '"' + String(s).replace(/"/g, '""') + '"'
}

export function buildWatchVbs(nodeExe = process.execPath, script = watchScript()) {
  // sh.Run 的第一个参数是整条命令行；外层引号 + 内部引号双写，路径有空格也安全。
  const cmd = vbsQuote(nodeExe) + ' ' + vbsQuote(script) + ' --daemon'
  const runArg = vbsQuote(cmd)
  return 'Set sh = CreateObject("WScript.Shell")\r\nsh.Run ' + runArg + ', 0, False\r\n'
}

export function installWatch(opts = {}) {
  const startupDir = opts.startupDir || defaultStartupDir(opts.env)
  if (!startupDir) return { ok: false, reason: 'unsupported-platform' }
  const file = watchVbsFile(startupDir)
  const content = opts.content || buildWatchVbs(opts.nodeExe || process.execPath, opts.script || watchScript())
  try {
    fs.mkdirSync(startupDir, { recursive: true })
    let old = ''
    try {
      // VBS 用 UTF-16LE + BOM 写（含中文用户名也能被 WScript 正确读取）
      old = fs.readFileSync(file, 'utf16le').replace(/^\uFEFF/, '')
    } catch (err) {}
    const changed = old !== content
    if (changed) fs.writeFileSync(file, '\uFEFF' + content, 'utf16le')
    return { ok: true, file, changed, startupDir }
  } catch (err) {
    return { ok: false, reason: 'write-failed', error: String((err && err.message) || err), file }
  }
}

// 调用者已持有控制锁。starting 必须在锁外等，否则 daemon 注册会等同一把锁。
async function stopLocked(record, opts) {
  if (!record) return { ok: true, stopped: false }
  if (!isWatchIdentity(record)) {
    if (await retireLegacyWatchRecord(record, opts)) return { ok: true, stopped: false, stale: true, legacy: true }
    return legacy(record)
  }
  if (!isProcessAlive(record.pid)) {
    lifecycle.clearRecord(record)
    return { ok: true, stopped: false, stale: true }
  }
  if (record.state === 'starting') return { waitFor: record }
  const verified = await lifecycle.probe(record, { timeoutMs: opts.controlTimeoutMs || 800 })
  if (!verified.ok || !isWatchIdentity(verified.record)) {
    // 握手不通时再看快照：记录里的 PID 若已被回收（原进程已退出，或换成了别的程序），
    // 这份记录可以安全作废，不必让用户手动重启。
    if (!staleWatchRecordAfterProbe(record, verified, opts) || !lifecycle.clearRecord(record)) return legacy(record, verified.error)
    return { ok: true, stopped: false, stale: true }
  }
  const quit = await lifecycle.requestQuit(record, { timeoutMs: opts.controlTimeoutMs || 800 })
  if (!quit.ok) return failure('watch-quit-failed', quit.error, { pid: record.pid })
  const deadline = Date.now() + (opts.stopTimeoutMs || 4000)
  while (isProcessAlive(record.pid) && Date.now() < deadline) await sleep(40)
  if (isProcessAlive(record.pid)) return failure('watch-stop-timeout', 'Authenticated watcher has not exited; no signal was sent.', { pid: record.pid })
  lifecycle.clearRecord(record)
  return { ok: true, stopped: true, pid: record.pid }
}

export async function stopWatcher(opts = {}) {
  const deadline = Date.now() + (opts.waitReadyMs || 6000)
  for (;;) {
    const result = await locked(async () => {
      let record
      try { record = readWatchLock() } catch (err) { return legacy(null, err) }
      return stopLocked(record, opts)
    }, opts)
    if (!result.waitFor) return result
    if (Date.now() >= deadline) return failure('watch-start-timeout', 'Watcher startup did not complete; no signal was sent.', { pid: result.waitFor.pid })
    await sleep(40)
  }
}

async function spawnWatcher(script, source, opts) {
  const instanceId = newInstanceId()
  try {
    const child = spawn(opts.nodeExe || process.execPath, [script, '--daemon'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...opts.env, ZCODE_HOME: path.dirname(DATA_DIR), [START_ID_ENV]: instanceId },
    })
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    child.unref()
    const record = { ...source, pid: child.pid, instanceId, at: Date.now(), state: 'starting' }
    lifecycle.writeRecord(record)
    return { waitFor: record, spawned: true }
  } catch (err) {
    // 没有 pending 身份的子进程不允许 claim；写记录失败也不会留下未管理 daemon。
    return failure('spawn-failed', err)
  }
}

export async function startWatcher(opts = {}) {
  const script = path.resolve(opts.script || watchScript())
  if (!fs.existsSync(script)) return failure('watch-script-missing', null, { script })
  const source = watcherSource(script, opts.nodeExe || process.execPath)
  const deadline = Date.now() + (opts.waitReadyMs || 6000)
  let spawned = null
  let replaced = false
  for (;;) {
    const result = await locked(async () => {
      let record
      try { record = readWatchLock() } catch (err) { return legacy(null, err) }
      if (record && !isWatchIdentity(record)) {
        if (!(await retireLegacyWatchRecord(record, opts))) return legacy(record)
        record = null
      }
      if (record && !isProcessAlive(record.pid)) {
        lifecycle.clearRecord(record)
        if (sameOwner(spawned, record)) return failure('watch-start-failed', 'Watcher child exited before its ready handshake.', { pid: record.pid })
        record = null
      }
      if (!record && spawned) return failure('watch-start-failed', 'Watcher child released its record before becoming ready.', { pid: spawned.pid })
      if (record?.state === 'starting') return { waitFor: record }
      if (record) {
        const verified = await lifecycle.probe(record, { timeoutMs: opts.controlTimeoutMs || 800 })
        if (!verified.ok || !isWatchIdentity(verified.record)) {
          // 握手不通时再看快照：PID 已被回收（原进程已退出，或换成了别的程序）的
          // 记录可以安全作废并重拉，不必让用户手动重启。
          if (!staleWatchRecordAfterProbe(record, verified, opts) || !lifecycle.clearRecord(record)) return legacy(record, verified.error)
          record = null
        } else if (sameSource(verified.record, source)) {
          return { ok: true, started: sameOwner(spawned, record), pid: record.pid, instanceId: record.instanceId, ...(replaced ? { replaced: true } : {}) }
        } else {
          const stopped = await stopLocked(record, opts)
          if (!stopped.ok) return stopped
          replaced = true
        }
      }
      return spawnWatcher(script, source, opts)
    }, opts)
    if (!result.waitFor) return result
    if (result.spawned) spawned = result.waitFor
    if (Date.now() >= deadline) return failure('watch-start-timeout', 'Watcher did not complete its authenticated ready handshake.', { pid: result.waitFor.pid })
    await sleep(40)
  }
}

export async function uninstallWatch(opts = {}) {
  const startupDir = opts.startupDir || defaultStartupDir(opts.env)
  const file = watchVbsFile(startupDir)
  const watcher = opts.stopWatcher === false ? { ok: true, stopped: false, skipped: true } : await stopWatcher(opts)
  let removed = false
  if (file) {
    try {
      fs.unlinkSync(file)
      removed = true
    } catch (err) {
      if (err.code !== 'ENOENT') return failure('startup-remove-failed', err, { removed, file, watcher })
    }
  }
  return { ok: watcher.ok, removed, file, watcher }
}

export async function watchStatus(opts = {}) {
  const startupDir = opts.startupDir || defaultStartupDir(opts.env)
  const file = watchVbsFile(startupDir)
  const status = {
    supported: process.platform === 'win32', startupDir, file,
    installed: !!(file && fs.existsSync(file)), running: false, pid: null, script: watchScript(), state: 'stopped',
  }
  let record
  try { record = readWatchLock() } catch (err) { return { ...status, ...legacy(null, err), state: 'unknown' } }
  if (!record) return status
  if (!isWatchIdentity(record)) {
    if (watchRecordRecycled(record, opts) !== 'unknown') return { ...status, state: 'stale' }
    return { ...status, ...legacy(record), state: 'legacy' }
  }
  if (!isProcessAlive(record.pid)) return { ...status, state: 'stale' }
  const verified = await lifecycle.probe(record, { timeoutMs: opts.controlTimeoutMs || 800 })
  if (!verified.ok || !isWatchIdentity(verified.record)) {
    if (record.state === 'starting') return { ...status, state: 'starting', pendingPid: record.pid }
    if (staleWatchRecordAfterProbe(record, verified, opts)) return { ...status, state: 'stale' }
    return { ...status, ...legacy(record, verified.error), state: 'unknown' }
  }
  return { ...status, running: true, state: 'ready', pid: verified.record.pid, instanceId: verified.record.instanceId,
    activeScript: verified.record.script, sourceCurrent: sameSource(verified.record, watcherSource()) }
}

// 登录环境不会继承 ZCode 启动时的 ZCODE_DATA_BASE_DIR（例如 E:\ZCodeData）。
// 把这两个只影响“找哪个目录”的环境变量落到 whale 目录，看门进程启动时先读回。
export function persistRuntimeEnv(env = process.env) {
  const out = {}
  for (const key of ['ZCODE_HOME', 'ZCODE_DATA_BASE_DIR']) {
    const v = String(env[key] || '').trim()
    if (v) out[key] = v
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(runtimeEnvFile(), JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    return { ok: true, file: runtimeEnvFile(), keys: Object.keys(out) }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

export function loadRuntimeEnv(env = process.env, file = runtimeEnvFile()) {
  let j = {}
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    return { loaded: false, keys: [] }
  }
  const keys = []
  for (const key of ['ZCODE_HOME', 'ZCODE_DATA_BASE_DIR']) {
    if (typeof j[key] === 'string' && j[key].trim() && !env[key]) {
      env[key] = j[key].trim()
      keys.push(key)
    }
  }
  return { loaded: true, keys }
}
