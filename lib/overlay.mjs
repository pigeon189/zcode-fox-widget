// 桌面浮层窗口的管理：单例检查、启动、停止，以及 Electron 运行时的按需安装。
//
// 浮层用独立 Electron 进程承载（ZCode 客户端本身不提供界面注入点）。Electron
// 运行时体积较大，所以装在数据目录 ~/.zcode/whale/desktop-runtime 下，插件包
// 里只放几 KB 的窗口代码。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR, DEFAULT_PORT, PLUGIN_ROOT } from './paths.mjs'
import { isBlockedHost, readPluginConfig } from './credentials.mjs'
import { ensureServer } from './service.mjs'
import lifecycleTools from './instance-lifecycle.cjs'

const { createLifecycle, newInstanceId, isProcessAlive, commandLineArgs, isOwnProcessCommandLine, enumerateProcesses } = lifecycleTools

const RUNTIME_DIR = path.join(DATA_DIR, 'desktop-runtime')
const ELECTRON_DIST = path.join(RUNTIME_DIR, 'node_modules', 'electron', 'dist')

// Electron 二进制的**平台相对路径**。macOS 在 .app 里（dist/Electron.app/
// Contents/MacOS/Electron），旧版按 win32/其它二分只拼了 dist/electron，
// 在 macOS 上恒不存在 → isRuntimeInstalled() 永远 false、window start 永远失败。
function electronExeCandidates() {
  if (process.platform === 'win32') return [path.join(ELECTRON_DIST, 'electron.exe')]
  if (process.platform === 'darwin') {
    return [path.join(ELECTRON_DIST, 'Electron.app', 'Contents', 'MacOS', 'Electron')]
  }
  return [path.join(ELECTRON_DIST, 'electron')]
}
const ELECTRON_EXE = electronExeCandidates()[0]

// 实际可用的二进制（第一个存在的候选）；未安装返回 null
export function resolveElectronExe() {
  for (const p of electronExeCandidates()) {
    try {
      if (fs.statSync(p).isFile()) return p
    } catch (err) {}
  }
  return null
}
const OVERLAY_INFO_FILE = path.join(DATA_DIR, 'overlay.json')
const OVERLAY_ENTRY_DIR = path.join(PLUGIN_ROOT, 'desktop')
// 单例判定的「亲缘目录」：electron 可执行文件所在的 dist 目录。它在 RUNTIME_DIR
// 之下，所以同一条产品线的多个安装副本（仓库副本 / cache 快照）共享同一个目录 →
// 依然互相识别、依然去重；而 WorkBuddy 版（fox-widget）的运行时在
// ~/.workbuddy/plugins/data/<插件>-<市场>/desktop-runtime，绝不相交 → 跨产品线
// 互不干涉，各跟各的宿主。不直接用 RUNTIME_DIR：运行时安装器的 node 进程也在它
// 之下，用 dist 目录可顺手排除，避免安装期间被误当成浮层。
const OVERLAY_MARKER_DIR = path.join(RUNTIME_DIR, 'node_modules', 'electron', 'dist')
// 镜像地址先做形态校验再进命令行/下载：这些值来自环境变量，Windows 下起 npm
// 要走 shell（.cmd 不能裸 spawn），未经校验的元字符会被拼进命令行；下载地址
// 同理不该带出 shell/引号面。形态不干净一律回落内置默认。
const ELECTRON_MIRROR = safeMirrorUrl(process.env.ELECTRON_MIRROR, 'https://npmmirror.com/mirrors/electron/')
const NPM_REGISTRY = safeMirrorUrl(process.env.WHALE_NPM_REGISTRY, 'https://registry.npmmirror.com')

// 只放行「http(s)://主机[:端口][/路径]」形态：字符集里没有 shell 元字符
// （& | ; " ' ` $ ( ) < > 空格），拼进命令行也不会改写命令结构；主机再过
// isBlockedHost——镜像地址属于「拉工具时会去请求的 URL」，环回/私有/保留地址
// 与出站硬约束同口径拒绝（需要内网 npm 镜像的场景请用可解析的公网域名或代理）。
export function safeMirrorUrl(raw, fallback) {
  const v = String(raw || '').trim()
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~%/-]*)?$/.test(v)) return fallback
  try {
    const u = new URL(v)
    if (isBlockedHost(u.hostname)) return fallback
    return v
  } catch (err) {
    return fallback
  }
}

// 与依赖安装时的 electron 版本保持一致；升级这里即可换运行时。
const ELECTRON_RANGE = '^44.3.0'

function npmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

// shell 只在必须起 .cmd（npm）时打开；裸 node 路径含空格时经 shell 会被拆词，
// 所以带路径的调用显式 shell:false（默认也是 false）。
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, shell: opts.shell === true })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (out += c))
    child.on('error', (err) => resolve({ ok: false, out: out + String(err.message) }))
    child.on('close', (code) => resolve({ ok: code === 0, code, out }))
  })
}

// 只看可执行体会被「装了一半」的运行时骗过：npm install 中断后 dist 可能缺
// icudtl.dat / v8_context_snapshot.bin，浮层每次启动都死在 ICU 上、桌面什么都不出现
// （2026-10-15 真机：overlay-spawn.log 全是 "Invalid file descriptor to ICU data"）。
// 用哨兵文件兜住：可执行体 + ICU 数据 + v8 快照，缺任一即视为未装，让 desktop
// install 走修复路径。哨兵只在 Windows/Linux 的 dist 平铺布局里存在；macOS 的
// ICU 与 v8 快照在 Electron.app/Contents/Frameworks 下，用同一份名单会误判。
const RUNTIME_SENTINELS = ['icudtl.dat', 'v8_context_snapshot.bin']
export function isRuntimeInstalled() {
  if (!resolveElectronExe()) return false
  if (process.platform === 'darwin') {
    try {
      return fs.statSync(path.join(ELECTRON_DIST, 'Electron.app', 'Contents', 'Frameworks')).isDirectory()
    } catch (err) {
      return false
    }
  }
  for (const name of RUNTIME_SENTINELS) {
    try {
      if (!fs.statSync(path.join(ELECTRON_DIST, name)).isFile()) return false
    } catch (err) {
      return false
    }
  }
  return true
}

export function runtimePaths() {
  return { runtimeDir: RUNTIME_DIR, electronExe: resolveElectronExe() || ELECTRON_EXE, overlayEntry: OVERLAY_ENTRY_DIR }
}

// 按需安装：npm 装 electron 包，再触发它自带的脚本下载二进制（走国内镜像）。
export async function installRuntime() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true })
  const pkgFile = path.join(RUNTIME_DIR, 'package.json')
  if (!fs.existsSync(pkgFile)) {
    fs.writeFileSync(
      pkgFile,
      JSON.stringify(
        {
          name: 'zcode-whale-desktop-runtime',
          version: '1.0.0',
          private: true,
          dependencies: { electron: ELECTRON_RANGE },
        },
        null,
        2
      ),
      'utf8'
    )
  }

  // npm.cmd 在 Windows 下必须经 shell 才能起（Node 不允许裸 spawn .cmd）；
  // 参数全是常量 + 形态校验过的 registry（见 safeMirrorUrl），无拼接注入面
  const install = await run(npmBin(), ['install', '--no-audit', '--no-fund', '--registry=' + NPM_REGISTRY], {
    cwd: RUNTIME_DIR,
    shell: process.platform === 'win32',
  })
  if (!install.ok) {
    return { ok: false, step: 'npm install', output: install.out.slice(-1200) }
  }

  if (!isRuntimeInstalled()) {
    // electron 包的 postinstall 在新版 npm 下不一定会跑，这里显式触发
    const installer = path.join(RUNTIME_DIR, 'node_modules', 'electron', 'install.js')
    if (!fs.existsSync(installer)) {
      return { ok: false, step: 'electron install.js 缺失', output: install.out.slice(-800) }
    }
    const fetched = await run(process.execPath, [installer], {
      cwd: RUNTIME_DIR,
      env: { ...process.env, ELECTRON_MIRROR },
    })
    if (!fetched.ok || !isRuntimeInstalled()) {
      return {
        ok: false,
        step: '下载 Electron 二进制',
        output: (fetched.out || '').slice(-1200) + '\n可手动重试：cd ' + RUNTIME_DIR + ' && npm install',
      }
    }
  }
  return { ok: true, electronExe: resolveElectronExe() || ELECTRON_EXE }
}

function runtimeExecutable(markerDir = OVERLAY_MARKER_DIR) {
  if (process.platform === 'win32') return path.join(markerDir, 'electron.exe')
  if (process.platform === 'darwin') return path.join(markerDir, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  return path.join(markerDir, 'electron')
}

// Pure argv identity predicate. A bare executable, a directory substring, and
// another Electron app using the same runtime are not overlay identities.
export function isOwnOverlayCommandLine(commandLine, markerDir = OVERLAY_MARKER_DIR, entryDirs = [OVERLAY_ENTRY_DIR]) {
  return isOwnProcessCommandLine(commandLine, { executable: runtimeExecutable(markerDir), entry: entryDirs })
}

// Other installed copies may have a different desktop entry but must identify
// both their desktop package and product manifest. Never load/execute that code.
function verifiedEntry(commandLine, currentEntry) {
  for (const arg of commandLineArgs(commandLine)) {
    if (!/(?:^|[\\/])desktop(?:[\\/]main\.cjs)?$/i.test(arg)) continue
    const entry = /main\.cjs$/i.test(arg) ? path.dirname(arg) : arg
    if (path.resolve(entry) === path.resolve(currentEntry)) return arg
    try {
      const desktop = JSON.parse(fs.readFileSync(path.join(entry, 'package.json'), 'utf8'))
      const manifest = JSON.parse(fs.readFileSync(path.join(entry, '..', '.zcode-plugin', 'plugin.json'), 'utf8'))
      if (desktop.name === 'zcode-fox-overlay' && desktop.main === 'main.cjs' && manifest.name === 'zcode-fox-widget') return arg
    } catch (err) {}
  }
  return null
}

function scanOverlayProcesses(enumerate = enumerateProcesses, markerDir = OVERLAY_MARKER_DIR, entryDir = OVERLAY_ENTRY_DIR, extraPids = [], platform = process.platform) {
  let result
  try {
    // Only the overlay executable and the recorded PID are needed: the first is
    // the sole identity candidate, the second detects recycling into an
    // unrelated process. A full CIM table scan costs >1s on a busy machine.
    result = enumerate({ names: [path.basename(runtimeExecutable(markerDir))], pids: extraPids })
  } catch (err) { return { ok: false, pids: [], unverifiedPids: [], code: 'ENUMERATION_FAILED', error: err.message } }
  if (!result?.ok || !Array.isArray(result.processes)) {
    return { ok: false, pids: [], unverifiedPids: [], code: 'ENUMERATION_FAILED', error: result?.error || '浮层进程枚举失败' }
  }
  const pids = [], unverifiedPids = [], foreignPids = [], absentPids = []
  const exe = runtimeExecutable(markerDir)
  const exeName = path.basename(exe).toLowerCase()
  const norm = (s) => process.platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s
  for (const row of result.processes) {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0) return { ok: false, pids: [], unverifiedPids: [], code: 'ENUMERATION_FAILED', error: '无效进程枚举记录' }
    // The image name rules a row out on its own. Protected and system processes
    // (csrss, wininit, ...) deny PROCESS_QUERY_INFORMATION, so isProcessAlive
    // reports them alive, while their command line is never readable.
    if (platform === 'win32' && row.name && row.name.toLowerCase() !== exeName) {
      foreignPids.push(row.pid)
      continue
    }
    const args = commandLineArgs(row.commandLine)
    if (!args.length) continue // an unreadable command line establishes no identity
    if (norm(args[0]) !== norm(exe) || args.some((a) => a.startsWith('--type='))) {
      foreignPids.push(row.pid)
      continue
    }
    const entry = verifiedEntry(row.commandLine, entryDir)
    const own = entry && isOwnOverlayCommandLine(row.commandLine, markerDir, [entry])
    const target = own ? pids : unverifiedPids
    if (!target.includes(row.pid)) target.push(row.pid)
  }
  // The snapshot asked for the recorded PIDs specifically: no row means the
  // process has exited. Windows keeps answering EPERM for an exited protected
  // process whose kernel object is still referenced, and such a process never
  // shows up in enumeration, so only this absence can prove it gone.
  for (const pid of platform === 'win32' ? extraPids : []) {
    if (Number.isSafeInteger(pid) && pid > 0 && !result.processes.some((row) => row.pid === pid) && !absentPids.includes(pid)) absentPids.push(pid)
  }
  return { ok: true, pids, unverifiedPids, foreignPids, absentPids }
}

// Explicit result shape: enumeration failure is not a successful empty set.
export function listOverlayPids() { return scanOverlayProcesses() }
export function isOwnOverlayPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  const result = listOverlayPids()
  return result.ok && result.pids.includes(pid)
}

const overlayLifecycle = createLifecycle({ dataDir: DATA_DIR, name: 'overlay', recordFile: OVERLAY_INFO_FILE })
export function readOverlayInfo() { return overlayLifecycle.readRecord() }
export async function overlayStatus() { return defaultController.status() }

// ---------- 浮层子进程的环境与 profile ----------
//
// 1) **环境清理**（与 WorkBuddy 线同口径）：宿主如果把 Electron 二进制当 node 用，会给
//    派生的子进程注入 `ELECTRON_RUN_AS_NODE=1`。浮层是**真正的 Electron GUI**，继承该
//    变量后 electron.exe 会以 node 模式启动，`require('electron')` 拿不到 app /
//    BrowserWindow，主进程立刻抛错退出——症状是「服务正常、桌面上什么都没有」。
//    继承来的 `NODE_OPTIONS` 也一并清掉：宿主会塞 `--require=<它的 node shim>`，把宿主的
//    node 补丁注进浮层主进程没有收益、只有串味风险。只影响浮层这一个子进程。
// 2) **每个实例用自己的 Electron profile**：同线多实例共用 `%APPDATA%\<productName>` 时，
//    第二个实例会抢 GPUCache 文件锁 → 两边 GPU 进程连环崩、正在用的浮层渲染进程被打死，
//    留下「窗口在、进程活、但渲染已死」的僵尸态。按端口派生 profile 目录，天然互不干扰。
// 3) **数据目录显式传下去**：浮层侧也要读同一份 server.json（让路时停本机服务）与主题
//    观测文件；让两侧各自解析 ZCODE_HOME，会在「设了但没导出给子进程」时静默分叉。
export function overlayProfileDir(port) {
  return path.join(DATA_DIR, 'overlay-profile-' + String(port || overlayPort()))
}
export function overlaySpawnEnv(svc) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  return {
    ...env,
    WHALE_PORT: String(svc.port),
    WHALE_DATA_DIR: DATA_DIR,
    // 跟随哪个进程：默认 ZCode，可用环境变量覆盖（便于测试或适配改名的构建）
    WHALE_TARGET_PROCESS: process.env.WHALE_TARGET_PROCESS || 'ZCode',
    // 跟随探测间隔（毫秒）：配置文件里可改，挂件菜单里也能即时调整
    WHALE_FOLLOW_INTERVAL_MS: String(
      readPluginConfig().followIntervalMs || process.env.WHALE_FOLLOW_INTERVAL_MS || 40
    ),
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const errorResult = (err) => ({ code: err.code || 'LIFECYCLE_FAILED', error: err.message || String(err) })

// Dependencies are injectable so lifecycle tests never inspect/launch the real
// runtime or touch the user's data. Production uses the defaults below.
export function createOverlayController(deps = {}) {
  const dataDir = deps.dataDir || DATA_DIR
  const entryDir = deps.entryDir || OVERLAY_ENTRY_DIR
  const markerDir = deps.markerDir || OVERLAY_MARKER_DIR
  const lifecycle = deps.lifecycle || createLifecycle({ dataDir, name: 'overlay' })
  const installed = deps.installed || isRuntimeInstalled
  const isAlive = deps.isAlive || isProcessAlive
  // 记录里的 PID 一并取回来：只枚举浮层可执行体时，仍要能判断这个 PID 是否
  // 已被无关进程复用（否则 stop 会把「已退出但 PID 被占用」误判成超时）。
  const scan = () => {
    let recordPid = null
    try { recordPid = lifecycle.readRecord()?.pid } catch (err) {}
    return scanOverlayProcesses(deps.enumerate || enumerateProcesses, markerDir, entryDir, recordPid ? [recordPid] : [], deps.platform)
  }

  async function inspect(result) {
    const info = lifecycle.readRecord()
    if (!result.ok) return { running: false, code: result.code, error: result.error }
    // isProcessAlive() answering "alive" is not proof that the recorded PID is
    // still the overlay: Windows answers EPERM for protected/system processes
    // and for an exited one whose kernel object stays referenced. Only positive
    // evidence from the snapshot rules the PID out — a foreign image name, or no
    // row at all (exited). A starting reservation keeps its pending semantics:
    // another controller may just have spawned that child.
    const holdsPid = (pid, endpointGone = true) => isAlive(pid) && (!endpointGone ||
      (!result.foreignPids?.includes(pid) && !(info?.state !== 'starting' && result.absentPids?.includes(pid))))
    if (info?.instanceId) {
      const handshake = await lifecycle.probe(info)
      const endpointGone = !handshake.ok && ['ENOENT', 'ECONNREFUSED'].includes(handshake.code)
      if (info.state === 'closing' && (handshake.ok || result.pids.includes(info.pid) || holdsPid(info.pid, endpointGone))) {
        return { running: false, pid: info.pid, pending: true, closing: true, code: 'INSTANCE_CLOSING', error: '浮层正在退出，等待旧实例释放身份' }
      }
      if (handshake.ok) return { running: true, ...handshake.record, controlled: true }
      // A pending child or a recognized main process whose pipe does not answer
      // is unknown, not dead. Keep its record and refuse an overlapping start.
      if (holdsPid(info.pid, endpointGone) || result.pids.includes(info.pid)) {
        return { running: false, pid: info.pid, pending: true, code: handshake.code, error: '无法确认浮层实例：' + handshake.error }
      }
    }
    if (info && holdsPid(info.pid) && !result.pids.includes(info.pid)) {
      return { running: false, code: 'UNVERIFIED_INSTANCE', error: '记录中的浮层 PID 仍存活，但无法确认进程身份' }
    }
    if (result.unverifiedPids.length) return { running: false, code: 'UNVERIFIED_INSTANCE', error: '同运行时存在无法确认入口身份的 Electron 主进程，拒绝启停', pids: result.unverifiedPids }
    if (result.pids.length > 1) return { running: false, code: 'LEGACY_MULTIPLE_INSTANCES', error: '发现多个旧版浮层，无法安全退出或自动去重', pids: result.pids }
    if (result.pids.length === 1) {
      return { running: true, legacy: true, pid: result.pids[0], port: info?.pid === result.pids[0] ? info.port || null : null, startedAt: info?.pid === result.pids[0] ? info.startedAt || null : null }
    }
    return { running: false, pid: null }
  }
  async function status() {
    try {
      const info = lifecycle.readRecord()
      // The authenticated endpoint is sufficient for a non-mutating status
      // query; only legacy discovery needs the slower process enumeration.
      if (info?.instanceId && info.state !== 'closing') {
        const handshake = await lifecycle.probe(info)
        if (handshake.ok) return { running: true, installed: installed(), ...handshake.record, controlled: true }
      }
      return { installed: installed(), ...await inspect(scan()) }
    } catch (err) { return { running: false, installed: installed(), ...errorResult(err) } }
  }
  async function start(opts = {}) {
    try {
      return await lifecycle.withLock(async () => {
        // will-quit releases the pipe before Electron actually exits. Wait for
        // its retained closing identity, never downgrade it to a legacy reuse.
        const inspectSettled = async () => {
          const deadline = Date.now() + Math.max(1, Number(opts.exitTimeoutMs) || 3000)
          for (;;) {
            const result = scan()
            if (!result.ok) return { result, existing: null }
            const existing = await inspect(result)
            if (!existing.closing) return { result, existing }
            if (Date.now() >= deadline) return { result, existing: { ...existing, code: 'CLOSING_TIMEOUT', error: '旧浮层未在时限内退出；保留身份记录，可稍后重试' } }
            await sleep(Math.min(50, Math.max(1, deadline - Date.now())))
          }
        }
        let { result, existing } = await inspectSettled()
        if (!result.ok) return { running: false, started: false, code: result.code, error: result.error }
        if (result.unverifiedPids.length || result.pids.length > 1) {
          return { running: false, started: false, code: 'UNVERIFIED_INSTANCE', error: '存在额外或未确认身份的浮层主进程，拒绝启动' }
        }
        if (existing.running) return { ...existing, started: false }
        if (existing.error) return { ...existing, started: false }
        if (!installed()) return { running: false, started: false, installed: false, error: '尚未安装 Electron 运行时', hint: '运行：node lib/cli.mjs desktop install（约 150MB，一次性）' }
        const svc = opts.svc?.running ? opts.svc : await (deps.ensureServer || ensureServer)()
        if (!svc.running) return { running: false, started: false, error: '挂件服务未就绪：' + (svc.error || '未知原因') }
        const exe = (deps.resolveExe || resolveElectronExe)()
        if (!exe) return { running: false, started: false, installed: false, error: 'Electron 运行时缺少可执行体，请重跑 node lib/cli.mjs desktop install' }

        // Recheck after awaited service startup. A direct/old desktop launch is
        // not necessarily a participant in the controller's operation lock.
        ;({ result, existing } = await inspectSettled())
        if (!result.ok) return { running: false, started: false, code: result.code, error: result.error }
        if (result.unverifiedPids.length || result.pids.length > 1) return { running: false, started: false, code: 'UNVERIFIED_INSTANCE', error: '启动期间出现额外或未确认身份的主进程' }
        if (existing.running || existing.error) return { ...existing, started: false }

        const pending = { pid: process.pid, launcherPid: process.pid, instanceId: newInstanceId(), state: 'starting', port: svc.port, startedAt: new Date().toISOString() }
        // Publish a reservation before spawning. The desktop waits for this
        // nonce AND its own PID before binding/publishing, preventing the parent
        // from overwriting a fast child's ready record with a starting record.
        lifecycle.writeRecord(pending)
        let child, spawnError = null, exited = false
        try {
          child = (deps.spawn || spawn)(exe, ['--user-data-dir=' + (deps.profileDir || overlayProfileDir)(svc.port), entryDir], {
            detached: true, stdio: 'ignore', windowsHide: false,
            env: { ...(deps.spawnEnv || overlaySpawnEnv)(svc), WHALE_OVERLAY_INSTANCE_ID: pending.instanceId },
          })
          child.on('error', (err) => { spawnError = err })
          child.on('exit', () => { exited = true })
          child.unref()
          if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
            await sleep(0) // allow the asynchronous spawn error to arrive
            throw spawnError || new Error('浮层未获得进程 PID')
          }
          const childRecord = { ...pending, pid: child.pid }
          lifecycle.writeRecord(childRecord)
          const timeoutMs = Math.max(1, Number(opts.startupTimeoutMs ?? opts.settleMs) || 5000)
          const deadline = Date.now() + timeoutMs
          for (;;) {
            if (spawnError || exited || !isAlive(child.pid)) {
              lifecycle.clearRecord(childRecord)
              return { running: false, started: false, code: 'SPAWN_FAILED', error: '浮层进程启动失败：' + (spawnError?.message || '进程在完成身份握手前退出') }
            }
            const handshake = await lifecycle.probe(childRecord, { timeoutMs: Math.min(150, Math.max(1, deadline - Date.now())) })
            if (handshake.ok) return { running: true, started: true, controlled: true, ...handshake.record }
            if (Date.now() >= deadline) return { running: false, started: false, pending: true, pid: child.pid, port: svc.port, code: 'START_TIMEOUT', error: '浮层启动身份握手超时；保留实例记录，不按 PID 强杀，可稍后重试状态/停止' }
            await sleep(Math.min(50, Math.max(1, deadline - Date.now())))
          }
        } catch (err) {
          // Only a provably unspawned/dead child permits controller cleanup.
          // Otherwise retain the nonce reservation for a late child's handshake.
          if (!child?.pid || spawnError || !isAlive(child.pid)) lifecycle.clearRecord(child?.pid ? { ...pending, pid: child.pid } : pending)
          return { running: false, started: false, ...errorResult(err) }
        }
      }, { timeoutMs: opts.lockTimeoutMs ?? 12000 })
    } catch (err) { return { running: false, started: false, ...errorResult(err) } }
  }
  async function stop(opts = {}) {
    try {
      return await lifecycle.withLock(async () => {
        const result = scan()
        if (!result.ok) return { ok: false, code: result.code, error: result.error }
        if (result.unverifiedPids.length || result.pids.length > 1) return { ok: false, code: 'UNVERIFIED_INSTANCE', error: '存在额外或未确认身份的主进程，无法安全停止' }
        const existing = await inspect(result)
        if (existing.legacy) return { ok: false, running: true, legacy: true, pid: existing.pid, code: 'LEGACY_INSTANCE', error: '旧版浮层身份已确认，但没有安全退出通道；请从旧版挂件菜单退出后重试' }
        if (!existing.running) return { ok: false, code: existing.code || 'NOT_RUNNING', error: existing.error || '浮层未在运行' }
        const quit = await lifecycle.requestQuit(existing)
        if (!quit.ok) return { ok: false, code: quit.code, error: '浮层拒绝退出：' + quit.error }
        const deadline = Date.now() + Math.max(1, Number(opts.exitTimeoutMs) || 3000)
        for (;;) {
          const handshake = await lifecycle.probe(existing, { timeoutMs: Math.min(100, Math.max(1, deadline - Date.now())) })
          const current = lifecycle.readRecord(), remaining = scan()
          if (!remaining.ok) return { ok: false, code: remaining.code, error: remaining.error }
          // A live PID can already belong to an unrelated process. Require a
          // closed endpoint AND death/strict foreign argv identity; unknown
          // command lines, handshakes and successor records remain fail-closed.
          const endpointGone = !handshake.ok && ['ENOENT', 'ECONNREFUSED'].includes(handshake.code)
          if (endpointGone && (!isAlive(existing.pid) || remaining.foreignPids.includes(existing.pid))) {
            if (remaining.pids.length || remaining.unverifiedPids.length ||
                (current && (current.pid !== existing.pid || current.instanceId !== existing.instanceId))) {
              return { ok: false, code: 'INSTANCE_REMAINS', error: '仍存在浮层或未确认身份的主进程/记录' }
            }
            lifecycle.clearRecord(existing)
            return { ok: true, stopped: true, killed: 1, pid: existing.pid }
          }
          if (Date.now() >= deadline) return { ok: false, running: true, pid: existing.pid, code: 'STOP_TIMEOUT', error: '浮层已收到退出请求，但进程未在时限内退出；保留实例记录' }
          await sleep(Math.min(50, Math.max(1, deadline - Date.now())))
        }
      }, { timeoutMs: opts.lockTimeoutMs ?? 12000 })
    } catch (err) { return { ok: false, ...errorResult(err) } }
  }
  return { status, start, stop, scan, lifecycle }
}

const defaultController = createOverlayController({ lifecycle: overlayLifecycle })
export async function startOverlay(opts = {}) { return defaultController.start(opts) }
export async function stopOverlay(opts = {}) { return defaultController.stop(opts) }

// Inspection failure cannot be mistaken for proof that all old processes exited.
export async function waitOverlayExit(ms) {
  const deadline = Date.now() + ms
  for (;;) {
    const result = listOverlayPids()
    if (!result.ok) return false
    if (!result.pids.length && !result.unverifiedPids.length) return true
    if (Date.now() >= deadline) return false
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())))
  }
}

// 让浮层用指定端口（默认跟挂件服务一致）
export function overlayPort() {
  return readPluginConfig().port || DEFAULT_PORT
}
