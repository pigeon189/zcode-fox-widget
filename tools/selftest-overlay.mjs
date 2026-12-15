// Isolated Node-only lifecycle regression suite. No installed Electron, actual
// user data, external network, or live widget is used. Real CLI/MCP regressions
// may perform read-only system process enumeration; service requests, if any,
// are restricted to a controlled loopback HTTP fixture in a temporary home.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import lifecycleTools from '../lib/instance-lifecycle.cjs'

const { createLifecycle, newInstanceId, enumerateProcesses, classifyRecordedPid, isOwnProcessCommandLine, isProcessAlive } = lifecycleTools
const self = fileURLToPath(import.meta.url)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Controlled test child: the only processes this suite can ever terminate are
// children created below. Fixtures use a fresh temp data directory per test.
if (process.argv[2] === '--fixture') {
  const [directory, instanceId, mode = 'normal'] = process.argv.slice(3)
  const lifecycle = createLifecycle({ dataDir: directory, name: 'overlay' })
  let owner
  let done = false
  async function exit() {
    if (done) return
    done = true
    try { if (owner) await owner.close() } finally { process.exit(0) }
  }
  process.on('message', (message) => {
    if (message === 'test-exit') exit()
    if (message === 'begin-closing') owner.close({ retainRecord: true }).then(() => process.send?.('closing'))
  })
  process.once('exit', () => owner?.cleanup())
  process.on('SIGTERM', exit)
  if (mode === 'exit') process.exit(7)
  if (mode === 'never-ready') {
    setInterval(() => {}, 1000)
  } else {
    if (mode === 'slow') await sleep(300)
    const deadline = Date.now() + 5000
    for (;;) {
      const record = lifecycle.readRecord()
      if (record?.instanceId === instanceId && record.pid === process.pid) break
      if (Date.now() >= deadline) throw new Error('Test reservation timed out')
      await sleep(10)
    }
    owner = await lifecycle.serve({ ...lifecycle.readRecord(), pid: process.pid, instanceId }, {
      onQuit: () => { if (mode !== 'ignore-quit') exit() },
    })
    process.send?.('ready')
  }
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fox-overlay-selftest-'))
  const oldHome = process.env.ZCODE_HOME
  process.env.ZCODE_HOME = path.join(root, 'home')
  const { createOverlayController, isOwnOverlayCommandLine } = await import('../lib/overlay.mjs')
  const children = new Set()
  let passed = 0, total = 0, serial = 0
  const directory = () => {
    const dir = path.join(root, 'case-' + (++serial))
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  const quote = (value) => '"' + value + '"'
  async function test(label, fn) {
    total++
    try { await fn(); passed++; console.log('PASS ' + label) }
    catch (err) { console.error('FAIL ' + label + '\n' + (err.stack || err)); process.exitCode = 1 }
  }
  async function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise((resolve) => child.once('exit', resolve))
    if (child.connected) child.send('test-exit')
    await Promise.race([exited, sleep(2000)])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM') // exclusively this suite's controlled child
      await Promise.race([exited, sleep(2000)])
    }
    if (child.exitCode === null && child.signalCode === null) throw new Error('Controlled test child did not exit: ' + child.pid)
  }
  function harness({ mode = 'normal', enumerate, platform, transportStub = false, isAlive, spawnOverride, dir = directory() } = {}) {
    const entryDir = path.join(dir, 'desktop')
    const markerDir = path.join(dir, 'runtime', 'dist')
    const exe = process.platform === 'win32' ? path.join(markerDir, 'electron.exe') : process.platform === 'darwin'
      ? path.join(markerDir, 'Electron.app', 'Contents', 'MacOS', 'Electron') : path.join(markerDir, 'electron')
    const ownCommand = quote(exe) + ' --user-data-dir=' + quote(path.join(dir, 'profile')) + ' ' + quote(entryDir)
    const launched = []
    let spawnCount = 0
    const lifecycle = createLifecycle({ dataDir: dir, name: 'overlay' })
    const controller = createOverlayController({
      dataDir: dir, markerDir, entryDir, isAlive, platform,
      lifecycle: transportStub ? { ...lifecycle, withLock: (fn) => fn(),
        probe: async () => ({ ok: false, code: 'ENOENT', error: 'no owner' }) } : lifecycle,
      installed: () => true, resolveExe: () => exe,
      ensureServer: async () => ({ running: true, port: 39321 }),
      profileDir: () => path.join(dir, 'profile'),
      spawnEnv: () => ({ ...process.env, WHALE_DATA_DIR: dir }),
      enumerate: enumerate || (() => ({ ok: true, processes: [
        { pid: process.pid, commandLine: quote(process.execPath) + ' ' + quote(self) },
        ...launched.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => ({ pid: child.pid, commandLine: ownCommand })),
      ] })),
      spawn: (...args) => {
        spawnCount++
        if (spawnOverride) return spawnOverride(...args)
        const options = args[2]
        const child = spawn(process.execPath, [self, '--fixture', dir, options.env.WHALE_OVERLAY_INSTANCE_ID, mode], {
          env: options.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
        })
        let stderr = ''
        child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4096) })
        child.on('exit', (code) => { if (code && code !== 7) console.error('Fixture exited ' + code + ': ' + stderr) })
        launched.push(child)
        children.add(child)
        return child
      },
    })
    return { ...controller, dir, exe, ownCommand, entryDir, markerDir, launched, spawnCount: () => spawnCount }
  }
  async function withBrokenRecordFixture(fn) {
    const home = directory()
    const data = path.join(home, 'whale')
    fs.mkdirSync(data, { recursive: true })
    const overlayFile = path.join(data, 'overlay.json')
    fs.writeFileSync(overlayFile, '{broken-overlay-record')
    let shutdownRequests = 0
    // The real service is never launched. This sentinel answers only on an
    // ephemeral loopback port and refuses shutdown so even failing regressions
    // cannot reach service restart/spawn paths.
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      if (request.url === '/whale/health') {
        response.end(JSON.stringify({ app: 'zcode-fox-widget', pid: process.pid, testFixture: true }))
      } else if (request.url === '/whale/shutdown') {
        shutdownRequests++
        response.end(JSON.stringify({ ok: false, error: 'Test sentinel refuses shutdown' }))
      } else {
        response.statusCode = 404
        response.end(JSON.stringify({ ok: false }))
      }
    })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const port = server.address().port
    const infoFile = path.join(data, 'server.json')
    const info = JSON.stringify({ pid: process.pid, port, token: newInstanceId(), testFixture: true })
    fs.writeFileSync(infoFile, info)
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port, autoStartWidget: false, autoStartOverlay: false }))
    const env = { ...process.env, ZCODE_HOME: home, WHALE_DATA_DIR: data, WHALE_DISABLE_UPDATE_CHECK: '1' }
    delete env.ZCODE_DATA_BASE_DIR
    delete env.NODE_OPTIONS
    delete env.ELECTRON_RUN_AS_NODE
    async function runEntry(entry, args = [], messages = []) {
      const script = path.resolve(path.dirname(self), '..', 'lib', entry)
      const child = spawn(process.execPath, [script, ...args], {
        env, cwd: home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      })
      children.add(child)
      let stdout = '', stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM') // exclusively this test's CLI/MCP child
          reject(new Error('Isolated ' + entry + ' timed out: ' + stdout + stderr))
        }, 20000)
        child.once('error', (err) => { clearTimeout(timer); reject(err) })
        child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }) })
        child.stdin.on('error', () => {})
        child.stdin.end(messages.map((message) => JSON.stringify(message) + '\n').join(''))
      })
    }
    function assertUntouched() {
      assert.equal(shutdownRequests, 0, 'Overlay failure must abort before requesting service shutdown')
      assert.equal(fs.readFileSync(overlayFile, 'utf8'), '{broken-overlay-record')
      assert.equal(fs.readFileSync(infoFile, 'utf8'), info)
      assert.equal(server.listening, true)
    }
    function assertStartCancelled() {
      const marker = JSON.parse(fs.readFileSync(path.join(data, 'start-generation.json'), 'utf8'))
      assert.match(marker.generation, /^[a-f0-9]{64}$/, 'Failed close must still cancel previously queued startup')
    }
    try { await fn({ runEntry, assertUntouched, assertStartCancelled }) }
    finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
  try {
    await test('Windows PID/nonce 假记录不等于存活身份', async () => {
      const h = harness()
      h.lifecycle.writeRecord({ pid: process.pid, instanceId: newInstanceId(), state: 'ready' })
      const before = h.lifecycle.readRecord()
      assert.equal((await h.status()).running, false)
      assert.equal((await h.stop()).ok, false)
      assert.deepEqual(h.lifecycle.readRecord(), before)
      assert.equal(h.spawnCount(), 0)
      assert.equal(isProcessAlive(process.pid), true)
    })
    await test('同名 Electron 与目录子串不能作为入口身份', () => {
      const exe = 'C:\\runtime\\electron.exe', entry = 'C:\\plugin\\desktop'
      const options = { executable: exe, entry, platform: 'win32' }
      assert.equal(isOwnProcessCommandLine('"' + exe + '" "' + entry + '"', options), true)
      assert.equal(isOwnProcessCommandLine('"' + exe + '" C:\\other-app', options), false)
      assert.equal(isOwnProcessCommandLine('"' + exe + '" C:\\other-app "' + entry + '"', options), false)
      assert.equal(isOwnProcessCommandLine('"' + exe + '.old" "' + entry + '"', options), false)
      assert.equal(isOwnProcessCommandLine('"' + exe + '" --type=renderer "' + entry + '"', options), false)
      assert.equal(isOwnProcessCommandLine('C:\\node.exe -e "' + entry + '"', options), false)
    })
    await test('浮层纯谓词要求精确 executable + desktop argv', () => {
      const h = harness()
      assert.equal(isOwnOverlayCommandLine(h.ownCommand, h.markerDir, [h.entryDir]), true)
      assert.equal(isOwnOverlayCommandLine(quote(h.exe), h.markerDir, [h.entryDir]), false)
      assert.equal(isOwnOverlayCommandLine(quote(h.exe) + ' ' + quote(h.entryDir + '-other'), h.markerDir, [h.entryDir]), false)
    })
    await test('PowerShell 枚举异常/非零退出/坏 JSON 不返回成功空', () => {
      for (const result of [undefined, { status: 1, stdout: '' }, { status: 0, stdout: '' }, { status: 0, stdout: '{bad' }, { status: 0, stdout: '{}' }, { status: 0, stdout: 'false' }, { status: 0, stdout: '[]', error: new Error('timeout') }, { status: null, stdout: '[]', signal: 'SIGTERM' }]) {
        assert.equal(enumerateProcesses({ platform: 'win32', spawnSync: () => result }).ok, false)
      }
      assert.equal(enumerateProcesses({ platform: 'win32', spawnSync: () => { throw new Error('denied') } }).ok, false)
      assert.deepEqual(enumerateProcesses({ platform: 'win32', spawnSync: () => ({ status: 0, stdout: '[]' }) }), { ok: true, processes: [] })
      assert.deepEqual(enumerateProcesses({ platform: 'win32', spawnSync: () => ({ status: 0,
        stdout: JSON.stringify([{ ProcessId: 0, CommandLine: null }, { ProcessId: 123, CommandLine: 'C:\\Windows\\example.exe' }]),
      }) }), { ok: true, processes: [{ pid: 123, name: '', commandLine: 'C:\\Windows\\example.exe' }] })
      for (const ProcessId of [-1, 1.5, '123']) {
        assert.equal(enumerateProcesses({ platform: 'win32', spawnSync: () => ({ status: 0, stdout: JSON.stringify([{ ProcessId, CommandLine: null }]) }) }).ok, false)
      }
    })
    await test('Windows PID 快照区分异名、缺行和无法判定', () => {
      const inspect = (rows) => classifyRecordedPid(731, 'C:/Runtime/node.exe', {
        platform: 'win32', spawnSync: (_exe, args) => {
          assert.ok(args.at(-1).includes('ProcessId=731'))
          assert.ok(args.at(-1).includes('ProcessId,Name,CommandLine'))
          return { status: 0, stdout: rows === null ? '' : JSON.stringify(rows) }
        },
      })
      assert.equal(inspect([{ ProcessId: 731, Name: 'other.exe', CommandLine: null }]), 'foreign')
      assert.equal(inspect([]), 'gone')
      assert.equal(inspect([{ ProcessId: 731, Name: 'NODE.EXE', CommandLine: null }]), 'unknown')
      assert.equal(inspect([{ ProcessId: 731, Name: null, CommandLine: null }]), 'unknown')
      assert.equal(inspect([{ ProcessId: 731, Name: 1, CommandLine: null }]), 'unknown')
      assert.equal(inspect(null), 'unknown')
      if (process.platform === 'win32') {
        const snapshot = enumerateProcesses({ pids: [process.pid] })
        assert.equal(snapshot.ok, true, snapshot.error)
        assert.equal(snapshot.processes.find((row) => row.pid === process.pid)?.name?.toLowerCase(),
          path.basename(process.execPath).toLowerCase())
      }
    })
    await test('浮层仅在旧 PID 明确失效时重启，身份未知或正在启动则保留', async () => {
      for (const [state, sample, retry] of [
        ['legacy', 'foreign', true], ['legacy', 'absent', true],
        ['ready', 'foreign', true], ['ready', 'absent', true],
        ['ready', 'unknown', false], ['starting', 'absent', false], ['ready', 'failure', false],
      ]) {
        const pid = process.pid
        const h = harness({
          platform: 'win32', transportStub: true, isAlive: () => true,
          enumerate: ({ pids }) => {
            assert.deepEqual(pids, [pid])
            if (sample === 'failure') return { ok: false, error: 'denied' }
            const name = sample === 'foreign' ? 'another-program.exe' : path.basename(h.exe)
            return { ok: true, processes: sample === 'absent' ? [] : [{ pid, name, commandLine: '' }] }
          },
          spawnOverride: () => { throw new Error('reached-spawn') },
        })
        const record = state === 'legacy' ? { pid } : { pid, state, instanceId: newInstanceId() }
        if (state === 'legacy') fs.writeFileSync(path.join(h.dir, 'overlay.json'), JSON.stringify(record))
        else h.lifecycle.writeRecord(record)
        const result = await h.start()
        assert.equal(h.spawnCount(), retry ? 1 : 0, JSON.stringify({ state, sample, result }))
        if (retry) assert.match(result.error, /reached-spawn/)
        else assert.deepEqual(h.lifecycle.readRecord(), record)
      }
    })
    await test('POSIX ps 枚举失败与合法空输出分离', () => {
      assert.equal(enumerateProcesses({ platform: 'linux', spawnSync: () => ({ status: 1, stdout: '' }) }).ok, false)
      assert.equal(enumerateProcesses({ platform: 'linux', spawnSync: () => ({ status: 0, stdout: 'garbage' }) }).ok, false)
      assert.deepEqual(enumerateProcesses({ platform: 'linux', spawnSync: () => ({ status: 0, stdout: '' }) }), { ok: true, processes: [] })
      assert.equal(enumerateProcesses({ platform: 'linux', spawnSync: () => ({ status: 0, stdout: ' 123 /opt/electron /opt/desktop' }) }).processes[0].pid, 123)
    })
    await test('枚举失败拒绝 start/stop 并保留记录', async () => {
      for (const enumerate of [() => ({ ok: false, error: 'mock denied' }), () => { throw new Error('mock failure') }]) {
        const h = harness({ enumerate })
        h.lifecycle.writeRecord({ pid: process.pid, instanceId: newInstanceId(), state: 'ready' })
        const before = h.lifecycle.readRecord()
        assert.equal((await h.start()).code, 'ENUMERATION_FAILED')
        assert.equal((await h.stop()).code, 'ENUMERATION_FAILED')
        assert.deepEqual(h.lifecycle.readRecord(), before)
        assert.equal(h.spawnCount(), 0)
      }
    })
    await test('活着但命令行未知的 controlled/legacy PID 安全拒绝而非清空', async () => {
      for (const controlled of [true, false]) {
        const h = harness({ enumerate: () => ({ ok: true, processes: [{ pid: process.pid, commandLine: '' }] }) })
        if (controlled) h.lifecycle.writeRecord({ pid: process.pid, instanceId: newInstanceId(), state: 'starting' })
        else fs.writeFileSync(path.join(h.dir, 'overlay.json'), JSON.stringify({ pid: process.pid, port: 39321 }))
        const before = h.lifecycle.readRecord()
        const result = await h.start()
        assert.equal(result.started, false)
        assert.ok(result.error)
        if (controlled) assert.equal(result.pending, true)
        else assert.equal(result.code, 'UNVERIFIED_INSTANCE')
        assert.equal((await h.stop()).ok, false)
        assert.deepEqual(h.lifecycle.readRecord(), before)
        assert.equal(h.spawnCount(), 0)
      }
    })
    await test('旧版明确身份可复用但无安全退出能力则 legacy 错误', async () => {
      let ownCommand
      const h = harness({ enumerate: () => ({ ok: true, processes: [{ pid: process.pid, commandLine: ownCommand }] }) })
      ownCommand = h.ownCommand
      fs.writeFileSync(path.join(h.dir, 'overlay.json'), JSON.stringify({ pid: process.pid, port: 39321 }))
      const reused = await h.start()
      assert.equal(reused.running, true)
      assert.equal(reused.started, false)
      assert.equal(reused.legacy, true)
      assert.equal((await h.stop()).code, 'LEGACY_INSTANCE')
      assert.equal(h.spawnCount(), 0)
      assert.ok(h.lifecycle.readRecord())
    })
    await test('其他 Electron 使用同运行时不得误复用/误杀', async () => {
      let exe
      const h = harness({ enumerate: () => ({ ok: true, processes: [{ pid: process.pid, commandLine: quote(exe) + ' ' + quote('C:/other-electron-app') }] }) })
      exe = h.exe
      assert.equal((await h.start()).code, 'UNVERIFIED_INSTANCE')
      assert.equal((await h.stop()).code, 'UNVERIFIED_INSTANCE')
      assert.equal(h.spawnCount(), 0)
    })
    await test('nonce 握手拒绝假 PID、旧 nonce 与不匹配身份', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() }, { onQuit: () => assert.fail('must not quit') })
      try {
        assert.equal((await lifecycle.probe()).ok, true)
        assert.equal((await lifecycle.probe({ ...owner.record, instanceId: newInstanceId() })).code, 'IDENTITY_MISMATCH')
        assert.equal((await lifecycle.requestQuit({ ...owner.record, pid: process.pid + 100000 })).code, 'IDENTITY_MISMATCH')
      } finally { await owner.close() }
    })
    await test('未认证 null/array/primitive 控制输入不会崩溃 owner', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      try {
        for (const input of ['null', '[]', 'true', '42', '"text"', '{}']) {
          await new Promise((resolve, reject) => {
            const socket = net.createConnection(lifecycle.controlEndpoint)
            socket.on('error', reject)
            socket.on('data', () => {})
            socket.on('close', resolve)
            socket.on('connect', () => socket.end(input + '\n'))
          })
          assert.equal((await lifecycle.probe()).ok, true)
        }
      } finally { await owner.close() }
    })
    for (const field of ['command', 'challenge']) {
      await test('raw pipe nested malformed ' + field + ' 不会崩溃受控 owner 进程', async () => {
        const h = harness()
        assert.equal((await h.start()).started, true)
        const child = h.launched[0]
        try {
          const input = { v: 1, pid: child.pid, command: 'probe', challenge: newInstanceId(), proof: newInstanceId(),
            [field]: { toString: 1, valueOf: 1 } }
          await new Promise((resolve, reject) => {
            const socket = net.createConnection(h.lifecycle.controlEndpoint)
            socket.setTimeout(1500, () => { socket.destroy(); reject(new Error('Raw pipe test timed out')) })
            socket.on('error', (err) => err.code === 'ECONNRESET' ? resolve() : reject(err))
            socket.on('data', () => {})
            socket.on('close', resolve)
            socket.on('connect', () => socket.end(JSON.stringify(input) + '\n'))
          })
          await sleep(30)
          assert.equal((await h.lifecycle.probe()).ok, true, 'Malformed ' + field + ' killed the owner')
          assert.equal(child.exitCode, null)
        } finally { await stopChild(child) }
      })
    }
    await test('未知 listener 回显请求不能伪造 HMAC 身份且收不到 nonce', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const record = { pid: process.pid, instanceId: newInstanceId(), state: 'ready' }
      lifecycle.writeRecord(record)
      let captured = ''
      const server = net.createServer((socket) => {
        socket.on('error', () => {})
        socket.once('data', (chunk) => {
          captured = String(chunk)
          const request = JSON.parse(captured)
          socket.end(JSON.stringify({ ok: true, record: { pid: process.pid, state: 'ready' }, challenge: request.challenge, proof: request.proof }) + '\n')
        })
      })
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(lifecycle.controlEndpoint, resolve) })
      try {
        assert.equal((await lifecycle.probe(record)).code, 'IDENTITY_MISMATCH')
        assert.equal(captured.includes(record.instanceId), false)
        assert.equal(Object.hasOwn(JSON.parse(captured), 'instanceId'), false)
      } finally { await new Promise((resolve) => server.close(resolve)) }
    })
    await test('迟到旧 pending 子进程不得覆盖新 nonce 保留项', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const pending = { pid: process.pid, instanceId: newInstanceId(), state: 'starting' }
      lifecycle.writeRecord(pending)
      await assert.rejects(lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() }), (err) => err.code === 'INSTANCE_CONFLICT')
      assert.deepEqual(lifecycle.readRecord(), pending)
      const owner = await lifecycle.serve(pending)
      try { assert.equal((await lifecycle.probe()).ok, true) } finally { await owner.close() }
    })
    await test('固定 owner 端点拒绝双占且不覆写现有记录', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      try {
        await assert.rejects(lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() }), (err) => err.code === 'EADDRINUSE' || err.code === 'EACCES')
        assert.deepEqual(lifecycle.readRecord(), owner.record)
      } finally { await owner.close() }
    })
    await test('陈旧 ready 记录复用活 PID 不阻止新 owner 握手', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const staleId = newInstanceId()
      lifecycle.writeRecord({ pid: process.pid, instanceId: staleId, state: 'ready' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      try { assert.equal((await lifecycle.probe()).ok, true); assert.notEqual(owner.record.instanceId, staleId) }
      finally { await owner.close() }
    })
    await test('owner-only cleanup 不得删除新实例记录', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      const replacement = { pid: process.pid, instanceId: newInstanceId(), state: 'ready' }
      lifecycle.writeRecord(replacement)
      assert.equal(owner.cleanup(), false)
      await owner.close()
      assert.deepEqual(lifecycle.readRecord(), replacement)
    })
    await test('正常关闭清除自身记录，close 幂等且不清后继实例', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const first = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      await Promise.all([first.close(), first.close()])
      assert.equal(lifecycle.readRecord(), null)
      const second = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      try { await first.close(); first.cleanup(); assert.equal((await lifecycle.probe()).record.instanceId, second.record.instanceId) }
      finally { await second.close() }
    })
    await test('retainRecord close 保留 closing 标记直到 exit cleanup，默认 close 不变', async () => {
      const lifecycle = createLifecycle({ dataDir: directory(), name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      try {
        await owner.close({ retainRecord: true })
        assert.equal(lifecycle.readRecord()?.state, 'closing')
        assert.equal((await lifecycle.probe(owner.record)).ok, false)
        assert.equal(owner.cleanup(), true)
        assert.equal(lifecycle.readRecord(), null)
      } finally { owner.cleanup(); await owner.close() }
    })
    await test('desktop main 真实 will-quit 到 process exit 事件期间保留 closing 归属', async () => {
      const dir = directory(), lifecycle = createLifecycle({ dataDir: dir, name: 'overlay' })
      const owner = await lifecycle.serve({ pid: process.pid, instanceId: newInstanceId() })
      const app = new EventEmitter(), fakeProcess = new EventEmitter(), ipcMain = new EventEmitter()
      let quits = 0
      const exits = []
      app.commandLine = { appendSwitch() {} }
      app.whenReady = () => new Promise(() => {}) // no BrowserWindow or renderer is created
      app.exit = (code) => { assert.equal(code, 0); exits.push(code) }
      app.quit = () => {
        quits++
        // Real Electron may ignore a second quit after an async will-quit veto.
        if (quits > 1) return
        app.emit('before-quit')
        app.emit('will-quit', { preventDefault() {} })
      }
      ipcMain.handle = () => {}
      Object.assign(fakeProcess, { pid: process.pid, execPath: process.execPath, platform: process.platform,
        env: { ZCODE_HOME: dir, WHALE_DATA_DIR: dir, WHALE_OVERLAY_LOG: '0' } })
      const main = path.resolve(path.dirname(self), '../desktop/main.cjs'), require = createRequire(main)
      const context = vm.createContext({ console, Buffer, process: fakeProcess, __dirname: path.dirname(main),
        setTimeout, clearTimeout, setInterval: () => ({ unref() {} }), clearInterval() {}, fixtureOwner: owner,
        require: (id) => id === 'electron' ? { app, ipcMain, screen: new EventEmitter() } : require(id) })
      try {
        vm.runInContext(fs.readFileSync(main, 'utf8'), context, { filename: main })
        vm.runInContext('controlOwner = fixtureOwner', context)
        app.quit()
        for (let i = 0; i < 100 && exits.length === 0; i++) await sleep(5)
        assert.equal(exits.length, 1, 'will-quit must finish with app.exit after closing the endpoint')
        assert.equal(quits, 1, 'do not depend on app.quit re-entering will-quit')
        assert.equal(lifecycle.readRecord()?.state, 'closing', 'Real desktop handler discarded identity before exit')
        assert.equal((await lifecycle.probe(owner.record)).ok, false)
        fakeProcess.emit('exit', 0)
        assert.equal(lifecycle.readRecord(), null, 'Real process exit handler must clean its retained record')
      } finally { owner.cleanup(); await owner.close() }
    })
    await test('原子记录发布无截断 JSON，坏记录/IO 错误不静默', async () => {
      const dir = directory(), lifecycle = createLifecycle({ dataDir: dir, name: 'overlay' })
      for (let i = 0; i < 20; i++) {
        const record = { pid: process.pid, instanceId: newInstanceId(), i }
        lifecycle.writeRecord(record)
        assert.deepEqual(lifecycle.readRecord(), record)
      }
      assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false)
      fs.writeFileSync(path.join(dir, 'overlay.json'), '{')
      assert.throws(() => lifecycle.readRecord(), (err) => err.code === 'RECORD_INVALID')
      const blocked = path.join(dir, 'blocked')
      fs.writeFileSync(blocked, 'not a directory')
      const invalid = createLifecycle({ dataDir: blocked, name: 'overlay' })
      assert.throws(() => invalid.writeRecord({ pid: process.pid, instanceId: newInstanceId() }))
    })
    await test('跨控制器互斥、锁超时与异常释放', async () => {
      const dir = directory()
      const a = createLifecycle({ dataDir: dir, name: 'overlay' }), b = createLifecycle({ dataDir: dir, name: 'overlay' })
      let release, entered = false
      const held = a.withLock(async () => { entered = true; await new Promise((resolve) => { release = resolve }) })
      while (!entered) await sleep(5)
      await assert.rejects(b.withLock(() => assert.fail('must not enter'), { timeoutMs: 40 }), (err) => err.code === 'LOCK_TIMEOUT')
      release(); await held
      await assert.rejects(a.withLock(() => { throw new Error('mock operation failure') }), /mock operation failure/)
      assert.equal(await b.withLock(() => 42), 42)
    })
    await test('starting/closing 假 PID 被无关进程复用可安全恢复', async () => {
      for (const state of ['starting', 'closing']) {
        const h = harness()
        h.lifecycle.writeRecord({ pid: process.pid, launcherPid: process.pid, instanceId: newInstanceId(), state })
        assert.equal((await h.start()).started, true)
        assert.equal(h.spawnCount(), 1)
        assert.equal((await h.stop()).ok, true)
        assert.equal(h.lifecycle.readRecord(), null)
      }
    })
    await test('并发 start 只生成一个受控子进程', async () => {
      const h = harness()
      const results = await Promise.all(Array.from({ length: 5 }, () => h.start()))
      assert.equal(results.every((item) => item.running), true)
      assert.equal(results.filter((item) => item.started).length, 1)
      assert.equal(new Set(results.map((item) => item.instanceId)).size, 1)
      assert.equal(h.spawnCount(), 1)
      assert.equal((await h.stop()).ok, true)
    })
    await test('并发 start/stop 串行，旧实例退出不清新实例', async () => {
      const h = harness({ mode: 'slow' })
      const starting = h.start()
      while (h.spawnCount() === 0) await sleep(5)
      const stopping = h.stop()
      const restarting = h.start()
      const [a, b, c] = await Promise.all([starting, stopping, restarting])
      assert.equal(a.started, true)
      assert.equal(b.ok, true)
      assert.equal(c.running, true)
      assert.ok(h.spawnCount() <= 2)
      // Mutex acquisition is not FIFO: the competing start may reuse the first
      // owner before stop, or start a replacement after stop. Both serialize.
      const current = await h.start()
      assert.equal(current.running, true)
      assert.notEqual(a.instanceId, current.instanceId)
      assert.equal((await h.status()).instanceId, current.instanceId)
      assert.equal((await h.stop()).ok, true)
    })
    await test('spawn 异步 error 如实失败且清自身保留项', async () => {
      const h = harness({ spawnOverride: () => {
        const child = new EventEmitter()
        child.unref = () => {}
        queueMicrotask(() => child.emit('error', new Error('mock spawn denied')))
        return child
      } })
      const result = await h.start()
      assert.equal(result.started, false)
      assert.match(result.error, /mock spawn denied/)
      assert.equal(h.lifecycle.readRecord(), null)
    })
    await test('受控子进程握手前退出不能误报成功', async () => {
      const h = harness({ mode: 'exit' })
      const result = await h.start()
      assert.equal(result.started, false)
      assert.equal(result.code, 'SPAWN_FAILED')
      assert.equal(h.lifecycle.readRecord(), null)
    })
    await test('启动超时保留 nonce，拒绝重复启动但允许迟到握手', async () => {
      const h = harness({ mode: 'slow' })
      const result = await h.start({ startupTimeoutMs: 40 })
      assert.equal(result.code, 'START_TIMEOUT')
      assert.ok(h.lifecycle.readRecord())
      await sleep(600)
      const reused = await h.start()
      assert.equal(reused.running, true)
      assert.equal(reused.started, false)
      assert.equal(h.spawnCount(), 1)
      assert.equal((await h.stop()).ok, true)
    })
    await test('quit 已确认但实际未退出必须超时报错并保留记录', async () => {
      const h = harness({ mode: 'ignore-quit' })
      assert.equal((await h.start()).started, true)
      const before = h.lifecycle.readRecord()
      const stopped = await h.stop({ exitTimeoutMs: 80 })
      assert.equal(stopped.ok, false)
      assert.equal(stopped.code, 'STOP_TIMEOUT')
      assert.deepEqual(h.lifecycle.readRecord(), before)
      await stopChild(h.launched[0])
      assert.equal(h.lifecycle.readRecord(), null)
    })
    await test('controller exiting-window 有界等待且真实退出后重启，不误复用 legacy', async () => {
      const h = harness()
      assert.equal((await h.start()).started, true)
      const child = h.launched[0], oldId = h.lifecycle.readRecord().instanceId
      try {
        const closing = new Promise((resolve) => {
          const listener = (message) => { if (message === 'closing') { child.off('message', listener); resolve(message) } }
          child.on('message', listener)
        })
        child.send('begin-closing')
        assert.equal(await closing, 'closing')
        const result = await h.start({ exitTimeoutMs: 80 })
        assert.equal(result.running, false, 'An exiting controlled process must not be reused as legacy')
        assert.equal(result.code, 'CLOSING_TIMEOUT')
        assert.equal(h.spawnCount(), 1)
        const restarting = h.start({ exitTimeoutMs: 1500 })
        await sleep(70)
        await stopChild(child)
        const next = await restarting
        assert.equal(next.started, true)
        assert.notEqual(next.instanceId, oldId)
        assert.equal(h.spawnCount(), 2)
        assert.equal((await h.stop()).ok, true)
      } finally { await stopChild(child) }
    })
    await test('stop 原 owner 退出且 PID 被明确 foreign 复用不报 STOP_TIMEOUT', async () => {
      let h, oldPid
      h = harness({
        isAlive: (pid) => pid === oldPid || isProcessAlive(pid),
        enumerate: () => ({ ok: true, processes: h.launched.map((child) => ({ pid: child.pid,
          commandLine: child.exitCode === null && child.signalCode === null ? h.ownCommand : quote(process.execPath) + ' foreign-app.cjs' })) }),
      })
      assert.equal((await h.start()).started, true)
      oldPid = h.launched[0].pid
      const result = await h.stop({ exitTimeoutMs: 400 })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(h.lifecycle.readRecord(), null)
      assert.equal((await h.lifecycle.probe({ pid: oldPid, instanceId: newInstanceId() })).ok, false)
    })
    await test('stop 明确 foreign PID 也不能绕过尚未关闭的 owner 端点', async () => {
      let h, foreign = false
      h = harness({ mode: 'ignore-quit', enumerate: () => ({ ok: true, processes: h.launched.map((child) => ({
        pid: child.pid, commandLine: foreign ? quote(process.execPath) + ' foreign-app.cjs' : h.ownCommand,
      })) }) })
      assert.equal((await h.start()).started, true)
      const record = h.lifecycle.readRecord(), requestQuit = h.lifecycle.requestQuit
      h.lifecycle.requestQuit = async (...args) => { const result = await requestQuit(...args); foreign = true; return result }
      try {
        assert.equal((await h.stop({ exitTimeoutMs: 100 })).code, 'STOP_TIMEOUT')
        assert.deepEqual(h.lifecycle.readRecord(), record)
        assert.equal(isProcessAlive(h.launched[0].pid), true)
      } finally { await stopChild(h.launched[0]) }
    })
    await test('stop foreign PID 恢复可清本人残留记录但不清后继 nonce', async () => {
      for (const successor of [false, true]) {
        let h, oldPid
        h = harness({ isAlive: (pid) => pid === oldPid || isProcessAlive(pid),
          enumerate: () => ({ ok: true, processes: h.launched.map((child) => ({ pid: child.pid,
            commandLine: child.exitCode === null ? h.ownCommand : quote(process.execPath) + ' foreign-app.cjs' })) }),
        })
        assert.equal((await h.start()).started, true)
        const child = h.launched[0], old = h.lifecycle.readRecord(), requestQuit = h.lifecycle.requestQuit
        oldPid = child.pid
        const retained = successor ? { ...old, instanceId: newInstanceId(), state: 'starting' } : old
        h.lifecycle.requestQuit = async (...args) => {
          const exited = new Promise((resolve) => child.once('exit', resolve))
          const result = await requestQuit(...args)
          await exited
          h.lifecycle.writeRecord(retained)
          return result
        }
        const result = await h.stop({ exitTimeoutMs: 300 })
        assert.equal(result.ok, !successor, JSON.stringify(result))
        if (successor) {
          assert.equal(result.code, 'INSTANCE_REMAINS')
          assert.deepEqual(h.lifecycle.readRecord(), retained)
        } else assert.equal(h.lifecycle.readRecord(), null)
      }
    })
    await test('stop 退出后 PID 身份未知或枚举失败仍 fail closed', async () => {
      for (const unreadable of [false, true]) {
        let h, oldPid
        h = harness({
          isAlive: (pid) => pid === oldPid || isProcessAlive(pid),
          enumerate: () => oldPid && h.launched[0].exitCode !== null
            ? unreadable ? { ok: false, error: 'mock denied after quit' } : { ok: true, processes: [{ pid: oldPid, commandLine: '' }] }
            : { ok: true, processes: h.launched.map((child) => ({ pid: child.pid, commandLine: h.ownCommand })) },
        })
        assert.equal((await h.start()).started, true)
        oldPid = h.launched[0].pid
        const result = await h.stop({ exitTimeoutMs: 150 })
        assert.equal(result.ok, false)
        assert.equal(result.code, unreadable ? 'ENUMERATION_FAILED' : 'STOP_TIMEOUT')
      }
    })
    await test('不响应身份握手的活子进程不得盲杀或误报停止', async () => {
      const h = harness({ mode: 'never-ready' })
      assert.equal((await h.start({ startupTimeoutMs: 40 })).code, 'START_TIMEOUT')
      assert.equal((await h.start()).started, false)
      assert.equal((await h.stop()).ok, false)
      assert.equal(isProcessAlive(h.launched[0].pid), true)
      assert.equal(h.spawnCount(), 1)
      await stopChild(h.launched[0])
    })
    for (const args of [['window', 'restart'], ['close'], ['restart-all']]) {
      await test('真实 CLI ' + args.join(' ') + ' 遇 RECORD_INVALID 非零退出且不关闭服务', async () => {
        await withBrokenRecordFixture(async ({ runEntry, assertUntouched, assertStartCancelled }) => {
          const result = await runEntry('cli.mjs', args)
          assert.equal(result.signal, null, result.stderr)
          assert.notEqual(result.code, 0, result.stdout + result.stderr)
          assert.match(result.stdout + result.stderr, /RECORD_INVALID|Invalid lifecycle record/)
          assert.doesNotMatch(result.stdout + result.stderr, /桌面浮层已关闭|插件已关闭|本次已关闭|服务都已停止|服务已停止|服务已关闭/)
          assertUntouched()
          if (args[0] === 'close') assertStartCancelled()
        })
      })
    }
    for (const action of ['close', 'overlay_status']) {
      await test('真实 MCP ' + action + ' 遇 RECORD_INVALID 返回 isError 且不关闭服务', async () => {
        await withBrokenRecordFixture(async ({ runEntry, assertUntouched, assertStartCancelled }) => {
          const result = await runEntry('mcp-server.mjs', [], [
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'overlay-isolated-selftest', version: '1' } } },
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whale_widget', arguments: { action } } },
          ])
          assert.equal(result.signal, null, result.stderr)
          assert.equal(result.code, 0, result.stderr)
          const responses = result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
          const response = responses.find((message) => message.id === 2)
          assert.ok(response?.result, result.stdout + result.stderr)
          assert.equal(response.result.isError, true, JSON.stringify(response))
          const text = response.result.content.map((item) => item.text || '').join('\n')
          assert.match(text, /RECORD_INVALID|Invalid lifecycle record/)
          assert.doesNotMatch(text, /桌面浮层已关闭|插件已关闭|本次已关闭|服务都已停止|服务已停止|服务已关闭|桌面浮层：未运行/)
          assertUntouched()
          if (action === 'close') assertStartCancelled()
        })
      })
    }
  } finally {
    for (const child of children) {
      try { await stopChild(child) } catch (err) { console.error(err.message); process.exitCode = 1 }
    }
    if (oldHome === undefined) delete process.env.ZCODE_HOME
    else process.env.ZCODE_HOME = oldHome
    fs.rmSync(root, { recursive: true, force: true })
    console.log('浮层生命周期自检：' + passed + '/' + total + ' 通过')
  }
}
