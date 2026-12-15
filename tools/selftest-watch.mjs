#!/usr/bin/env node
// 独立、离线的 watcher 生命周期测试。所有 HOME/Startup/进程均由本脚本创建。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import childProcess, { spawn } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fox-watch-selftest-'))
const home = path.join(temp, 'home')
const startup = path.join(temp, 'startup')
const scripts = path.join(temp, 'scripts')
const savedEnv = { ...process.env }
Object.assign(process.env, {
  ZCODE_HOME: home, ZCODE_DATA_BASE_DIR: path.join(temp, 'data'), FOX_WATCH_STARTUP_DIR: startup,
  WHALE_DISABLE_UPDATE_CHECK: '1', FOX_WATCH_INSTANCE_ID: '',
})
fs.mkdirSync(path.join(home, 'whale'), { recursive: true })
fs.mkdirSync(startup, { recursive: true })
fs.mkdirSync(scripts, { recursive: true })
fs.writeFileSync(path.join(home, 'whale', 'config.json'), JSON.stringify({
  autoStartWidget: false, autoStartOverlay: false, autoStartWithZcode: false,
}))
const children = new Set()
const knownRecords = new Map()
const originalSpawn = childProcess.spawn
let preserveTemp = false
let passed = 0
let total = 0

// 在 import 控制器之前接管本测试的 spawn；包括 startWatcher 的 detached 句柄。
// 终止权限来自一直持有的 ChildProcess，不来自锁中的 PID 或进程名。
childProcess.spawn = (...args) => {
  const proc = originalSpawn(...args)
  proc.ownedSpawn = { executable: args[0], args: args[1], instanceId: args[2]?.env?.FOX_WATCH_INSTANCE_ID }
  proc.spawnError = null
  proc.hasSpawned = false
  proc.descendants = new Map()
  proc.once('spawn', () => { proc.hasSpawned = true })
  proc.on('error', (err) => { if (!proc.hasSpawned) proc.spawnError = err; else proc.controlError = err })
  proc.on('message', (message) => {
    if (message?.type === 'owned-spawn') proc.descendants.set(message.id, { ...message, exited: false })
    if (message?.type === 'owned-exit') {
      const owned = proc.descendants.get(message.id)
      if (owned) Object.assign(owned, { exited: true, exitCode: message.exitCode, signal: message.signal, error: message.error })
    }
    if (message?.type === 'kill-error') {
      const owned = proc.descendants.get(message.id)
      if (owned) owned.controlError = message.error
    }
    if (message?.type === 'start-result') { proc.startResult = message.result; proc.reportedSpawnCount = message.spawnCount }
  })
  children.add(proc)
  return proc
}
syncBuiltinESMExports()

const watch = await import(pathToFileURL(path.join(root, 'lib', 'watch-install.mjs')).href)
const { default: helper } = await import(pathToFileURL(path.join(root, 'lib', 'instance-lifecycle.cjs')).href)
const control = watch.watchLifecycle()
const entry = watch.watchScript()
const lockFile = watch.watchLockFile()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function remember(record) {
  if (record?.instanceId) knownRecords.set(record.instanceId, record)
  return record
}
function child(args, env = {}) {
  const proc = spawn(process.execPath, args, {
    windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  proc.isStartClient = args[0] === clientScript
  proc.output = ''
  proc.errors = ''
  proc.stdout.on('data', (chunk) => { proc.output += chunk })
  proc.stderr.on('data', (chunk) => { proc.errors += chunk })
  return proc
}
async function until(fn, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= deadline) throw new Error('Timed out waiting for isolated child/instance')
    await sleep(30)
  }
}
function exited(proc) { return proc.exitCode !== null || proc.signalCode !== null || !!proc.spawnError }
async function waitExit(proc, timeoutMs = 10000) {
  await until(() => exited(proc), timeoutMs)
  assert.equal(proc.spawnError, null)
  return proc.exitCode
}
async function ready() {
  return until(async () => {
    let record
    try { record = control.readRecord() } catch { return false }
    if (!record || record.state !== 'ready') return false
    const proof = await control.probe(record, { timeoutMs: 150 })
    return proof.ok && remember(proof.record)
  })
}
async function start(opts) {
  try { return await watch.startWatcher(opts) }
  finally { try { remember(control.readRecord()) } catch {} }
}
function send(proc, message, errors) {
  try {
    proc.send(message, (err) => { if (err) errors.push('IPC: ' + err.message) })
  } catch (err) { errors.push('IPC: ' + err.message) }
}
function remoteExited(owned) {
  // 控制 client 意外退出时，只允许用 PID 观察“已死亡”，从不向 PID 发信号。
  return owned.exited || (Number.isInteger(owned.pid) && !helper.isProcessAlive(owned.pid))
}
function descendantsExited(proc) { return [...proc.descendants.values()].every(remoteExited) }
function controllerSettled(proc) {
  // 即使 client 在 spawn 与 IPC 上报之间崩溃，也不能把“没有收到 child”当没有 child。
  return !proc.isStartClient || (Number.isInteger(proc.reportedSpawnCount) && proc.reportedSpawnCount === proc.descendants.size)
}
function cleanupSnapshot(details = {}) {
  return {
    directory: temp, ...details, records: [...knownRecords.values()],
    children: [...children].map((proc) => ({
      pid: proc.pid, exited: exited(proc), alive: helper.isProcessAlive(proc.pid), exitCode: proc.exitCode, signal: proc.signalCode,
      spawnError: proc.spawnError?.message, spawn: proc.ownedSpawn, controllerSettled: controllerSettled(proc),
      descendants: [...proc.descendants.values()],
    })),
  }
}
function retainDiagnostics(err, details) {
  preserveTemp = true
  try {
    fs.writeFileSync(path.join(temp, 'cleanup-diagnostics.json'), JSON.stringify(cleanupSnapshot({ error: err.stack || String(err), ...details }), null, 2))
  } catch (writeError) { console.error('Cannot write cleanup diagnostics: ' + writeError.message) }
  console.error('SELFTEST_RETAINED ' + JSON.stringify({ directory: temp, lockFile }))
}
async function cleanup({ graceMs = 600, exitMs = 3000 } = {}) {
  const quitFailures = [], errors = [], forced = []
  const ownsPid = (pid) => [...children].some((proc) => proc.pid === pid || [...proc.descendants.values()].some((owned) => owned.pid === pid))
  const allExited = () => [...children].every((proc) => controllerSettled(proc) && exited(proc) && descendantsExited(proc))
  const released = new Set()
  function releaseControllers() {
    for (const proc of children) {
      // client 必须先处理并确认其 detached children 退出，不能先杀掉控制链。
      if (!exited(proc) && proc.connected && controllerSettled(proc) && descendantsExited(proc) && !released.has(proc)) {
        released.add(proc)
        send(proc, { command: 'exit' }, errors)
      }
    }
  }
  async function waitForExit(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    do {
      releaseControllers()
      if (allExited()) return true
      await sleep(30)
    } while (Date.now() < deadline)
    return allExited()
  }
  try {
    try { remember(control.readRecord()) } catch (err) { errors.push('Record: ' + err.message) }
    for (const record of knownRecords.values()) {
      if (!ownsPid(record.pid) || !helper.isProcessAlive(record.pid)) continue
      try {
        const quit = await control.requestQuit(record, { timeoutMs: 150 })
        if (!quit.ok) quitFailures.push({ record, result: quit })
      } catch (err) { quitFailures.push({ record, error: err.message }) }
    }
    if (!await waitForExit(graceMs)) {
      for (const proc of children) {
        for (const owned of proc.descendants.values()) {
          if (!remoteExited(owned) && !exited(proc) && proc.connected) {
            send(proc, { command: 'kill-owned', id: owned.id }, errors)
            forced.push({ controller: proc.pid, pid: owned.pid, id: owned.id })
          }
        }
        if (!exited(proc) && controllerSettled(proc) && descendantsExited(proc)) {
          try { forced.push({ pid: proc.pid, accepted: proc.kill('SIGKILL') }) }
          catch (err) { errors.push('ChildProcess.kill: ' + err.message) }
        }
      }
      if (!await waitForExit(exitMs)) throw new Error('Cleanup cannot confirm every owned child/daemon exited; later cases are aborted and control/diagnostics are retained')
    }
    let current
    try { current = control.readRecord() } catch (err) { errors.push('Record: ' + err.message) }
    // 当前测试 PID 是负向用例主动写入的哨兵；其它未知活 PID 只能保留，不能 kill。
    if (current && current.pid !== process.pid && !ownsPid(current.pid) && helper.isProcessAlive(current.pid)) {
      throw new Error('Cleanup found an untracked live record; no PID signal or record deletion is allowed')
    }
    // 只有全部句柄/远程退出报告已确认后才允许删控制文件或清空追踪集合。
    fs.rmSync(lockFile, { force: true })
    fs.rmSync(watch.watchVbsFile(startup), { force: true })
    children.clear()
    knownRecords.clear()
    return { quitFailures, forced }
  } catch (err) {
    retainDiagnostics(err, { quitFailures, errors, forced })
    throw err
  }
}
async function test(name, fn) {
  if (process.argv.includes('--cleanup-retention-probe') !== name.startsWith('retention-probe ')) return
  if (process.argv.includes('--cleanup-regression-only') && !name.startsWith('harness ')) return
  total++
  let failed = false
  try { await fn() }
  catch (err) {
    failed = true
    console.error('FAIL ' + name + '\n' + (err.stack || err))
  }
  // 清理失败直接冒泡到整轮：不继续下一个 case，也不把此 case 计为通过。
  await cleanup()
  if (!failed) { passed++; console.log('PASS ' + name) }
}

// 受控 owner 用真实的共享握手协议，但绝不调用挂件/网络功能。scripts 与 HOME 分离。
const ownerScript = path.join(scripts, 'controlled-owner.cjs')
fs.writeFileSync(ownerScript, `
const {createLifecycle,newInstanceId}=require(${JSON.stringify(path.join(root, 'lib', 'instance-lifecycle.cjs'))});
const dataDir=process.argv[2], mode=process.argv[3];
const control=createLifecycle({dataDir,name:'zcode-watch',recordFile:require('node:path').join(dataDir,'zcode-watch.lock')});
let owner,closing=false;
async function exit(){if(closing)return;closing=true;await owner.close();process.exit(0)}
(async()=>{
 const record={kind:'zcode-fox-widget-watch',protocol:1,pid:process.pid,instanceId:newInstanceId(),script:'old-install/lib/zcode-watch.mjs',executable:process.execPath,sourceHash:'old-source'};
 owner=await control.serve(record,{onQuit:mode.startsWith('refuse')?()=>{}:exit});
 process.on('exit',()=>owner.cleanup());
 process.on('message',m=>{if(m.command==='exit'&&mode!=='refuse-all')exit()});
 if(process.env.FOX_SELFTEST_RESCUE){
  setInterval(()=>{if(require('node:fs').existsSync(process.env.FOX_SELFTEST_RESCUE))exit()},30);
  setTimeout(exit,20000);
 }
 process.stdout.write(JSON.stringify(owner.record)+'\\n');
})().catch(e=>{process.stderr.write(e.stack);process.exit(1)});
`)
const clientScript = path.join(scripts, 'watch-client.mjs')
fs.writeFileSync(clientScript, `
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const spawn=childProcess.spawn, owned=new Map();let sequence=0,settled=false;
const exited=p=>p.exitCode!==null||p.signalCode!==null||p.spawnFailed;
const report=m=>{if(process.connected)process.send(m,()=>{})};
childProcess.spawn=(...args)=>{
 const p=spawn(...args),id=String(++sequence);owned.set(id,p);
 // 故障注入点：已真正 detached spawn，但尚未发出任何子进程报告。
 if(process.env.FOX_SELFTEST_DROP_SPAWN_REPORT==='1')process.exit(7);
 let spawned=false;p.once('spawn',()=>{spawned=true});
 report({type:'owned-spawn',id,pid:p.pid,instanceId:args[2]?.env?.FOX_WATCH_INSTANCE_ID});
 p.once('exit',(exitCode,signal)=>report({type:'owned-exit',id,exitCode,signal}));
 p.on('error',e=>{if(!spawned){p.spawnFailed=true;report({type:'owned-exit',id,error:e.message})}});
 return p;
};
syncBuiltinESMExports();
// 结果送达后仍保留句柄与 IPC；父 harness 确认 descendants 全退出后才放 client 退出。
setInterval(()=>{},1000);
process.on('message',m=>{
 if(m.command==='kill-owned'){
  const p=owned.get(m.id);if(p&&!exited(p)){try{p.kill('SIGKILL')}catch(e){report({type:'kill-error',id:m.id,error:e.message})}}
 }
 if(m.command==='exit'&&settled&&[...owned.values()].every(exited))process.exit(0);
});
const {startWatcher}=await import(${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'watch-install.mjs')).href)});
try{
 const r=await startWatcher(process.env.FOX_SELFTEST_START_OPTIONS?JSON.parse(process.env.FOX_SELFTEST_START_OPTIONS):{});
 settled=true;console.log(JSON.stringify(r));report({type:'start-result',result:r,spawnCount:sequence});
}catch(e){settled=true;console.error(e.stack);report({type:'start-result',result:{ok:false,error:e.message},spawnCount:sequence})}
`)
const earlyExitScript = path.join(scripts, 'early-exit.mjs')
fs.writeFileSync(earlyExitScript, 'process.exit(0)\n')
// 真实 detached 启动、真实握手拒绝；救援文件和超时只防止回归本身遗留进程。
const cleanupOwnerScript = path.join(scripts, 'cleanup-owner.mjs')
fs.writeFileSync(cleanupOwnerScript, `
import fs from 'node:fs';
import {watchLifecycle,watcherSource} from ${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'watch-install.mjs')).href)};
const control=watchLifecycle();
const owner=await control.serve({...watcherSource(process.argv[1]),pid:process.pid,instanceId:process.env.FOX_WATCH_INSTANCE_ID});
let closing=false,broken=false;
async function exit(){if(closing)return;closing=true;await owner.close();process.exit(0)}
setInterval(async()=>{
 if(fs.existsSync(process.env.FOX_SELFTEST_RESCUE))return exit();
 const trigger=process.env.FOX_SELFTEST_BREAK_CONTROL;
 if(trigger&&!broken&&fs.existsSync(trigger)){
  broken=true;await owner.close();control.writeRecord(owner.record);fs.writeFileSync(trigger+'.done','');
 }
},30);
setTimeout(exit,20000);
`)

async function fixture(mode = 'normal', env = {}) {
  const proc = child([ownerScript, path.join(home, 'whale'), mode], env)
  await until(() => proc.output.includes('\n') || exited(proc))
  assert.equal(exited(proc), false, proc.errors)
  const record = remember(JSON.parse(proc.output.trim()))
  assert.equal((await control.probe(record)).ok, true)
  return { proc, record }
}

try {
  await test('retention-probe 真实 owner 拒绝退出且后备终止不可用', async () => {
    const rescue = path.join(temp, 'rescue-retained')
    if (process.env.FOX_SELFTEST_RETENTION_SCENARIO === 'lost-spawn-report') {
      const client = child([clientScript], {
        FOX_SELFTEST_DROP_SPAWN_REPORT: '1',
        FOX_SELFTEST_START_OPTIONS: JSON.stringify({ script: cleanupOwnerScript, env: { FOX_SELFTEST_RESCUE: rescue } }),
      })
      assert.equal(await waitExit(client), 7)
      await ready()
      return
    }
    const { proc } = await fixture('refuse-all', { FOX_SELFTEST_RESCUE: rescue })
    // 注入“句柄终止不可用”，但被测 owner / 拒绝 quit / IPC 与退出等待全部真实。
    proc.kill = () => { throw new Error('injected ChildProcess termination unavailable') }
  })
  await test('retention-probe 后续 case 不应执行', async () => {
    fs.writeFileSync(path.join(temp, 'later-case-ran'), '')
  })

  await test('harness 清理间接 detached daemon：真实 quit 拒绝后仍确认退出', async () => {
    const rescue = path.join(temp, 'rescue-refused-quit')
    let record
    try {
      const result = await start({ script: cleanupOwnerScript, env: { FOX_SELFTEST_RESCUE: rescue } })
      assert.equal(result.ok, true)
      record = control.readRecord()
      assert.equal((await control.requestQuit(record, { timeoutMs: 150 })).ok, false)
      const report = await cleanup()
      assert.ok(report.quitFailures.some((failure) => failure.record.pid === record.pid))
      assert.ok(report.forced.some((attempt) => attempt.pid === record.pid))
      assert.equal(helper.isProcessAlive(record.pid), false)
    } finally {
      fs.writeFileSync(rescue, '')
      if (record) await until(() => !helper.isProcessAlive(record.pid), 10000)
    }
  })

  await test('harness 跨进程 client 保留 daemon 句柄：真实握手端点失效仍可隔离清理', async () => {
    const rescue = path.join(temp, 'rescue-broken-control')
    const trigger = path.join(temp, 'break-control')
    let record
    try {
      const client = child([clientScript], { FOX_SELFTEST_START_OPTIONS: JSON.stringify({
        script: cleanupOwnerScript, env: { FOX_SELFTEST_RESCUE: rescue, FOX_SELFTEST_BREAK_CONTROL: trigger },
      }) })
      await until(() => client.startResult || exited(client))
      assert.equal(client.startResult?.ok, true, client.errors + client.output)
      record = control.readRecord()
      assert.ok([...client.descendants.values()].some((owned) => owned.pid === record.pid))
      fs.writeFileSync(trigger, '')
      await until(() => fs.existsSync(trigger + '.done'))
      assert.equal((await control.requestQuit(record, { timeoutMs: 150 })).ok, false)
      assert.equal(helper.isProcessAlive(record.pid), true)
      const report = await cleanup()
      assert.ok(report.forced.some((attempt) => attempt.controller === client.pid && attempt.pid === record.pid))
      assert.equal(helper.isProcessAlive(record.pid), false)
      assert.equal(exited(client), true)
    } finally {
      fs.writeFileSync(rescue, '')
      if (record) await until(() => !helper.isProcessAlive(record.pid), 10000)
    }
  })

  await test('harness 无法确认退出时保留记录和诊断目录、失败退出且禁止后续 case', async () => {
    for (const scenario of ['termination-unavailable', 'lost-spawn-report']) {
      const probe = child([fileURLToPath(import.meta.url), '--cleanup-retention-probe'], { FOX_SELFTEST_RETENTION_SCENARIO: scenario })
      let directory, ownerPid
      try {
        assert.equal(await waitExit(probe, 15000), 1, probe.errors + probe.output)
        const marker = probe.errors.split(/\r?\n/).find((line) => line.startsWith('SELFTEST_RETAINED '))
        assert.ok(marker, probe.errors + probe.output)
        directory = JSON.parse(marker.slice('SELFTEST_RETAINED '.length)).directory
        const diagnostics = JSON.parse(fs.readFileSync(path.join(directory, 'cleanup-diagnostics.json'), 'utf8'))
        const record = JSON.parse(fs.readFileSync(path.join(directory, 'home', 'whale', 'zcode-watch.lock'), 'utf8'))
        ownerPid = record.pid
        if (scenario === 'termination-unavailable') {
          assert.ok(diagnostics.children.some((owned) => owned.pid === ownerPid && owned.alive && !owned.exited))
          assert.ok(diagnostics.errors.some((error) => error.includes('injected ChildProcess termination unavailable')))
        } else {
          assert.ok(diagnostics.records.some((owned) => owned.pid === ownerPid))
          assert.ok(diagnostics.children.some((owned) => owned.exited && !owned.controllerSettled && owned.descendants.length === 0))
        }
        assert.equal(fs.existsSync(path.join(directory, 'scripts', 'controlled-owner.cjs')), true)
        assert.equal(fs.existsSync(path.join(directory, 'later-case-ran')), false)
        assert.match(probe.output, /0\/1 通过/)
      } finally {
        if (directory) {
          fs.writeFileSync(path.join(directory, 'rescue-retained'), '')
          if (ownerPid) await until(() => !helper.isProcessAlive(ownerPid), 10000)
          // 故障现场断言后，救援也必须证实进程已退出才能删除嵌套测试目录。
          if (ownerPid && !helper.isProcessAlive(ownerPid)) fs.rmSync(directory, { recursive: true, force: true })
        }
      }
    }
  })

  await test('Startup 安装幂等，VBS 引号与隔离路径正确', async () => {
    const quoted = watch.buildWatchVbs('C:\\Program Files\\node.exe', 'C:\\A B\\zcode-watch.mjs')
    assert.ok(quoted.includes('""C:\\Program Files\\node.exe"" ""C:\\A B\\zcode-watch.mjs"" --daemon'))
    const first = watch.installWatch()
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)
    assert.equal(path.dirname(first.file), startup)
    assert.equal(watch.installWatch().changed, false)
    assert.equal((await watch.watchStatus()).installed, true)
    const removed = await watch.uninstallWatch({ stopWatcher: false })
    assert.equal(removed.removed, true)
    assert.equal(removed.watcher.skipped, true)
  })

  await test('旧锁指向当前测试 PID：启停均报 legacy/manual restart，绝不误杀或删锁', async () => {
    const legacy = JSON.stringify({ pid: process.pid, at: Date.now() })
    fs.writeFileSync(lockFile, legacy)
    const stopped = await watch.stopWatcher()
    assert.equal(stopped.ok, false)
    assert.equal(stopped.reason, 'legacy/manual restart')
    const started = await start()
    assert.equal(started.reason, 'legacy/manual restart')
    const status = await watch.watchStatus()
    assert.equal(status.running, false)
    assert.equal(status.manualRestart, true)
    assert.equal(fs.readFileSync(lockFile, 'utf8'), legacy)
    const direct = child([entry, '--daemon'])
    assert.equal(await waitExit(direct), 1)
    assert.match(direct.errors, /legacy\/manual restart/)
    assert.equal(fs.readFileSync(lockFile, 'utf8'), legacy)
  })

  await test('看门进程发现失效 PID 时重启，同名不明和启动保留项维持原保护', async () => {
    for (const [state, classification] of [['legacy', 'foreign'], ['legacy', 'gone'], ['ready', 'foreign'], ['ready', 'gone']]) {
      const old = state === 'legacy' ? { pid: process.pid, at: 12345 }
        : { ...watch.watcherSource(), pid: process.pid, instanceId: helper.newInstanceId(), state }
      fs.writeFileSync(lockFile, JSON.stringify(old))
      let inspectedOld = 0
      const run = await start({ classify: (pid) => {
        assert.equal(pid, old.pid)
        inspectedOld++
        return classification
      } })
      assert.ok(inspectedOld > 0)
      assert.equal(run.ok, true, JSON.stringify(run))
      assert.notEqual(run.pid, old.pid)
      assert.equal((await watch.stopWatcher()).ok, true)
    }
    const old = { ...watch.watcherSource(), pid: process.pid, instanceId: helper.newInstanceId(), state: 'ready' }
    control.writeRecord(old)
    assert.equal((await start({ classify: () => 'unknown' })).reason, 'legacy/manual restart')
    assert.deepEqual(control.readRecord(), old)
    assert.equal(watch.staleWatchRecordAfterProbe(old, { ok: false, code: 'CONTROL_TIMEOUT' }, { classify: () => 'foreign' }), false)
    const pending = { ...old, state: 'starting' }
    control.writeRecord(pending)
    const result = await start({ classify: () => { throw new Error('不得检查正在启动的实例') }, waitReadyMs: 80 })
    assert.equal(result.ok, false)
    assert.deepEqual(control.readRecord(), pending)
  })

  if (process.platform === 'win32') {
    await test('Windows 原生 CIM：浮层不认领无关进程，旧版与新版看门记录都能恢复', async () => {
      // Only this test's own idle child stands in for a reused PID. No system
      // process, real profile, or installed startup entry is touched.
      const unrelated = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/q', '/k'], {
        windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
      })
      const dir = path.dirname(lockFile)
      const before = new Set(fs.readdirSync(dir))
      const overlayFile = path.join(dir, 'overlay.json')
      try {
        await until(() => unrelated.hasSpawned || unrelated.spawnError)
        assert.equal(unrelated.spawnError, null)
        const pid = unrelated.pid
        assert.ok(helper.isProcessAlive(pid))
        assert.equal(helper.classifyRecordedPid(pid, process.execPath), 'foreign')

        const { overlayStatus } = await import('../lib/overlay.mjs')
        fs.writeFileSync(overlayFile, JSON.stringify({ pid, state: 'ready', instanceId: helper.newInstanceId() }))
        const overlay = await overlayStatus()
        assert.equal(overlay.running, false)
        assert.equal(overlay.pending, undefined)
        assert.equal(overlay.error, undefined)

        fs.writeFileSync(lockFile, JSON.stringify({ pid, at: 12345 }))
        const legacy = await start({ waitReadyMs: 15000 })
        assert.equal(legacy.ok, true, JSON.stringify(legacy))
        assert.notEqual(legacy.pid, pid)
        assert.equal((await watch.stopWatcher()).ok, true)

        fs.writeFileSync(lockFile, JSON.stringify({
          ...watch.watcherSource(), pid, state: 'ready', instanceId: helper.newInstanceId(),
        }))
        const direct = child([entry, '--daemon'])
        const current = await ready()
        assert.equal(current.pid, direct.pid)
        assert.notEqual(current.pid, pid)
        assert.equal((await watch.stopWatcher()).ok, true)
        assert.equal(exited(unrelated), false)
        assert.equal(helper.isProcessAlive(pid), true)
      } finally {
        if (unrelated.pid && !exited(unrelated)) unrelated.kill()
        await waitExit(unrelated)
        fs.rmSync(overlayFile, { force: true })
        for (const file of fs.readdirSync(dir)) {
          if (file.startsWith('zcode-watch.lock.legacy-') && !before.has(file)) {
            fs.rmSync(path.join(dir, file))
          }
        }
      }
    })
  }

  await test('旧版看门命令行核验：只认 node + 本插件 zcode-watch.mjs + --daemon', async () => {
    const node = process.execPath
    assert.equal(watch.looksLikeLegacyWatcher('"' + node + '" "' + entry + '" --daemon'), true)
    assert.equal(watch.looksLikeLegacyWatcher('"' + node + '" "' + entry + '"'), false)
    assert.equal(watch.looksLikeLegacyWatcher('"' + node + '" "' + path.join(path.dirname(entry), 'server.mjs') + '" --daemon'), false)
    assert.equal(watch.looksLikeLegacyWatcher('"' + node + '" -e "setTimeout(()=>{},1e9)" --daemon'), false)
    assert.equal(watch.looksLikeLegacyWatcher('"C:\\other-node\\node.exe" "' + entry + '" --daemon'), true)
    assert.equal(watch.looksLikeLegacyWatcher('"C:\\app.exe" "' + entry + '" --daemon'), false)
  })

  await test('旧版看门进程（活）经命令行核验后自动退出并归档迁移', async () => {
    const dir = path.dirname(lockFile)
    // 本用例会留下归档备份；后面「死 PID 锁」用例按目录里第一个 .bak 取内容，
    // 不清掉这里新增的文件会让它取错备份（测试间的隐式耦合）。
    const before = new Set(fs.readdirSync(dir))
    try {
      const fakeScript = path.join(scripts, 'legacy-watch.mjs')
      fs.writeFileSync(fakeScript, 'setTimeout(() => {}, 600000)\n')
      const legacyChild = child([fakeScript, '--daemon'])
      await until(() => legacyChild.pid && !legacyChild.spawnError, 5000)
      const text = JSON.stringify({ pid: legacyChild.pid, at: Date.now() - 1000 })
      fs.writeFileSync(lockFile, text)
      assert.equal(await watch.retireLegacyWatchRecord(JSON.parse(text), { script: fakeScript }), true)
      await waitExit(legacyChild, 5000)
      assert.equal(fs.existsSync(lockFile), false)
      const backups = fs.readdirSync(dir).filter((name) => name.includes('.legacy-') && name.endsWith('.bak'))
      assert.ok(backups.length >= 1, '迁移前的旧记录必须留备份')
    } finally {
      for (const name of fs.readdirSync(dir)) {
        if (before.has(name)) continue
        try { fs.rmSync(path.join(dir, name), { force: true }) } catch (err) {}
      }
    }
  })

  await test('旧版看门核验不通过（node -e / 其他脚本）绝不结束进程或删锁', async () => {
    const other = child(['-e', 'setTimeout(() => {}, 600000)'])
    await until(() => other.pid && !other.spawnError, 5000)
    const text = JSON.stringify({ pid: other.pid, at: Date.now() })
    fs.writeFileSync(lockFile, text)
    assert.equal(await watch.retireLegacyWatchRecord(JSON.parse(text), { script: entry }), false)
    assert.equal(fs.existsSync(lockFile), true)
    assert.equal(other.exitCode, null)
    other.kill()
    await waitExit(other, 5000)
    fs.unlinkSync(lockFile)
  })

  await test('stopWatcher=false 只撤 Startup，不停止实例也不改旧版锁', async () => {
    const text = JSON.stringify({ pid: process.pid })
    fs.writeFileSync(lockFile, text)
    watch.installWatch()
    const result = await watch.uninstallWatch({ stopWatcher: false })
    assert.equal(result.ok, true)
    assert.equal(result.removed, true)
    assert.equal(result.watcher.skipped, true)
    assert.equal(fs.readFileSync(lockFile, 'utf8'), text)
    watch.installWatch()
    const blocked = await watch.uninstallWatch()
    assert.equal(blocked.ok, false)
    assert.equal(blocked.watcher.reason, 'legacy/manual restart')
    assert.equal(fs.readFileSync(lockFile, 'utf8'), text)
  })

  await test('坏 JSON 与伪造新式身份均保守报错，原记录不丢失', async () => {
    fs.writeFileSync(lockFile, '{broken')
    assert.equal((await start()).reason, 'legacy/manual restart')
    assert.equal((await watch.stopWatcher()).reason, 'legacy/manual restart')
    assert.equal((await watch.watchStatus()).running, false)
    assert.equal(fs.readFileSync(lockFile, 'utf8'), '{broken')
    const forged = { ...watch.watcherSource(), pid: process.pid, instanceId: helper.newInstanceId(), state: 'ready' }
    control.writeRecord(forged)
    assert.equal((await watch.stopWatcher()).reason, 'legacy/manual restart')
    assert.deepEqual(control.readRecord(), forged)
    assert.equal((await start()).reason, 'legacy/manual restart')
  })

  await test('旧版死 PID 锁可安全归档迁移：stop、start 与直接 daemon 入口一致', async () => {
    const dead = child([earlyExitScript])
    assert.equal(await waitExit(dead), 0)
    const text = JSON.stringify({ pid: dead.pid, at: 12345 })
    const backupCount = () => fs.readdirSync(path.dirname(lockFile)).filter((name) => name.includes('.legacy-')).length
    const before = backupCount()
    fs.writeFileSync(lockFile, text)
    const stopped = await watch.stopWatcher()
    assert.equal(stopped.ok, true)
    assert.equal(stopped.stale, true)
    assert.equal(control.readRecord(), null)
    assert.equal(backupCount(), before + 1)
    const backup = fs.readdirSync(path.dirname(lockFile)).find((name) => name.includes('.legacy-'))
    assert.equal(fs.readFileSync(path.join(path.dirname(lockFile), backup), 'utf8'), text)
    fs.writeFileSync(lockFile, text)
    assert.equal((await start()).ok, true)
    assert.equal(backupCount(), before + 2)
    assert.equal((await watch.stopWatcher()).ok, true)
    fs.writeFileSync(lockFile, text)
    const direct = child([entry, '--daemon'])
    assert.equal((await ready()).pid, direct.pid)
    assert.equal(backupCount(), before + 3)
  })

  await test('源码指纹包含 boot/overlay/credentials 传递模块和插件版本', async () => {
    const copyRoot = path.join(temp, 'source-fixture')
    const lib = path.join(copyRoot, 'lib')
    fs.mkdirSync(lib, { recursive: true })
    fs.mkdirSync(path.join(copyRoot, '.zcode-plugin'), { recursive: true })
    const script = path.join(lib, 'zcode-watch.mjs')
    fs.writeFileSync(script, '// watcher unchanged\n')
    let previous = watch.watcherSource(script).sourceHash
    for (const name of ['boot-widget.mjs', 'overlay.mjs', 'credentials.mjs', 'transitive.cjs']) {
      fs.writeFileSync(path.join(lib, name), '// new module\n')
      const next = watch.watcherSource(script).sourceHash
      assert.notEqual(next, previous)
      previous = next
    }
    fs.writeFileSync(path.join(copyRoot, '.zcode-plugin', 'plugin.json'), JSON.stringify({ version: 'next' }))
    assert.notEqual(watch.watcherSource(script).sourceHash, previous)
  })

  await test('启动失败重试最多三次，成功/主动关闭后不心跳拉起，dock/禁用不重试', async () => {
    const { shouldRetryWatchStart } = await import(pathToFileURL(entry).href)
    for (const result of [
      { server: 'failed:probe', overlay: 'skipped' },
      { server: 'reused', overlay: 'failed:enumeration' },
      { server: 'started', overlay: 'skipped:budget' },
    ]) {
      assert.equal(shouldRetryWatchStart(result, 1), true)
      assert.equal(shouldRetryWatchStart(result, 2), true)
      assert.equal(shouldRetryWatchStart(result, 3), false)
      assert.equal(shouldRetryWatchStart(result, 4), false)
    }
    for (const result of [
      { server: 'started', overlay: 'started' },
      { server: 'reused', overlay: 'reused' },
      { server: 'reused', overlay: 'skipped:dock-online' },
      { server: 'reused', overlay: 'skipped:dock-quit' },
      { server: 'reused', overlay: 'skipped:no-runtime' },
      { skipped: 'autoStartWidget=false' }, { skipped: 'autoStartWithZcode=false' }, { skipped: 'plugin-disabled' },
    ]) assert.equal(shouldRetryWatchStart(result, 1), false)
  })

  await test('脚本缺失、运行时缺失及子进程提前退出不虚报启动成功', async () => {
    assert.equal((await start({ script: path.join(scripts, 'missing.mjs') })).reason, 'watch-script-missing')
    assert.equal((await start({ nodeExe: path.join(scripts, 'missing-node.exe') })).reason, 'spawn-failed')
    const early = await start({ script: earlyExitScript })
    assert.equal(early.ok, false)
    assert.equal(early.reason, 'watch-start-failed')
    assert.equal(control.readRecord(), null)
  })

  await test('多个直接 --daemon 同时争抢仅存活一份，失败者不清理赢家记录', async () => {
    const contenders = Array.from({ length: 6 }, () => child([entry, '--daemon']))
    const winner = await ready()
    await until(() => contenders.filter((proc) => !exited(proc)).length === 1)
    assert.equal(contenders.find((proc) => !exited(proc)).pid, winner.pid)
    assert.equal(control.readRecord().instanceId, winner.instanceId)
    await sleep(150)
    assert.equal((await watch.watchStatus()).running, true)
    const stopped = await watch.stopWatcher()
    assert.equal(stopped.ok, true)
    assert.equal(stopped.stopped, true)
    assert.equal(control.readRecord(), null)
    await until(() => contenders.every(exited))
  })

  await test('跨进程 start 与 Startup 直接入口同时争抢，只产生一个 ready daemon', async () => {
    const clients = Array.from({ length: 4 }, () => child([clientScript]))
    const direct = Array.from({ length: 2 }, () => child([entry, '--daemon']))
    const results = []
    for (const proc of clients) {
      await until(() => proc.startResult || exited(proc))
      assert.equal(proc.startResult?.ok, true, proc.errors + proc.output)
      results.push(proc.startResult)
    }
    const winner = await ready()
    assert.ok(results.every((result) => result.ok && result.pid === winner.pid))
    assert.ok(results.filter((result) => result.started).length <= 1)
    await until(() => direct.every((proc) => proc.pid === winner.pid || exited(proc)))
    const log = fs.readFileSync(watch.watchLogFile(), 'utf8')
    const starts = [...log.matchAll(/watch start pid=(\d+)/g)].map((match) => Number(match[1]))
    assert.equal(starts.filter((pid) => pid === winner.pid).length, 1)
    const result = await start()
    assert.equal(result.started, false)
    assert.equal(result.pid, winner.pid)
    assert.equal(fs.existsSync(path.join(home, 'whale', 'server.json')), false)
    assert.equal(fs.existsSync(path.join(home, 'whale', 'overlay.json')), false)
  })

  await test('正常启停与重复启停均握手确认，stopWatcher=false 不碰活实例', async () => {
    const first = await start()
    assert.equal(first.ok, true)
    assert.equal(first.started, true)
    assert.equal((await watch.watchStatus()).sourceCurrent, true)
    watch.installWatch()
    assert.equal((await watch.uninstallWatch({ stopWatcher: false })).ok, true)
    assert.equal((await watch.watchStatus()).pid, first.pid)
    const result = await watch.stopWatcher()
    assert.equal(result.ok, true)
    assert.equal(result.stopped, true)
    assert.equal(helper.isProcessAlive(first.pid), false)
    assert.equal(control.readRecord(), null)
    assert.equal((await watch.stopWatcher()).stopped, false)
  })

  await test('更新 VBS 不是更新活进程：新路径启动会安全替换已验证的旧 owner', async () => {
    const old = await fixture()
    watch.installWatch()
    assert.equal((await watch.watchStatus()).pid, old.record.pid)
    assert.equal((await watch.watchStatus()).sourceCurrent, false)
    const current = await start()
    assert.equal(current.ok, true)
    assert.equal(current.replaced, true)
    assert.notEqual(current.pid, old.record.pid)
    assert.equal(await waitExit(old.proc), 0)
    assert.equal((await watch.watchStatus()).sourceCurrent, true)
  })

  await test('nonce 握手不匹配时不停止活 owner、不删除伪造记录', async () => {
    const old = await fixture()
    const wrong = { ...old.record, instanceId: helper.newInstanceId() }
    control.writeRecord(wrong)
    const result = await watch.stopWatcher()
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'legacy/manual restart')
    assert.equal(helper.isProcessAlive(old.record.pid), true)
    assert.deepEqual(control.readRecord(), wrong)
    assert.equal((await control.probe(old.record)).ok, true)
    control.writeRecord(old.record)
  })

  await test('quit 已受理但实例不退出：明确超时、不升级为 PID kill', async () => {
    const old = await fixture('refuse-exit')
    const result = await watch.stopWatcher({ stopTimeoutMs: 150 })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'watch-stop-timeout')
    assert.equal(helper.isProcessAlive(old.record.pid), true)
    assert.deepEqual(control.readRecord(), old.record)
  })

  await test('daemon 退出按归属清理：后来替换的记录即便 PID 相同也保留', async () => {
    const proc = child([entry, '--daemon'])
    const original = await ready()
    const successor = { ...original, instanceId: helper.newInstanceId() }
    control.writeRecord(successor)
    assert.equal((await control.requestQuit(original)).ok, true)
    assert.equal(await waitExit(proc), 0)
    assert.deepEqual(control.readRecord(), successor)
  })

  await test('已证实死亡的新式记录可回收，退出后下一次启动仍可注册', async () => {
    const exitedChild = child([earlyExitScript])
    assert.equal(await waitExit(exitedChild), 0)
    const stale = { ...watch.watcherSource(), pid: exitedChild.pid, instanceId: helper.newInstanceId(), state: 'ready' }
    control.writeRecord(stale)
    const first = await start()
    assert.equal(first.ok, true)
    assert.equal((await watch.stopWatcher()).ok, true)
    const second = await start()
    assert.equal(second.ok, true)
    assert.notEqual(second.instanceId, first.instanceId)
  })
} catch (err) {
  console.error(err.stack || err)
  process.exitCode = 1
} finally {
  if (!preserveTemp) {
    try { await cleanup() }
    catch (err) { console.error('cleanup failed: ' + (err.stack || err)); process.exitCode = 1 }
  }
  if (!preserveTemp) {
    try { fs.rmSync(temp, { recursive: true, force: true }) }
    catch (err) { retainDiagnostics(err); process.exitCode = 1 }
  } else {
    // 失败时保留现场而不是强制 process.exit；释放本 harness 的等待句柄。
    // 不能确认退出的实例及其控制链仍完整记录在隔离目录里。
    for (const proc of children) {
      if (proc.connected) proc.disconnect()
      proc.stdout?.destroy()
      proc.stderr?.destroy()
      proc.unref()
    }
    process.exitCode = 1
  }
  childProcess.spawn = originalSpawn
  syncBuiltinESMExports()
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  console.log('看门狗生命周期自检：' + passed + '/' + total + ' 通过')
  if (passed !== total) process.exitCode = 1
}
