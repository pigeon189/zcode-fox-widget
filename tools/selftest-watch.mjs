#!/usr/bin/env node
// 独立、离线的 watcher 生命周期测试。所有 HOME/Startup/进程均由本脚本创建。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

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
const watch = await import(pathToFileURL(path.join(root, 'lib', 'watch-install.mjs')).href)
const { default: helper } = await import(pathToFileURL(path.join(root, 'lib', 'instance-lifecycle.cjs')).href)
const control = watch.watchLifecycle()
const entry = watch.watchScript()
const lockFile = watch.watchLockFile()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const children = new Set()
const knownRecords = new Map()
let passed = 0
let total = 0

function remember(record) {
  if (record?.instanceId) knownRecords.set(record.instanceId, record)
  return record
}
function child(args, env = {}) {
  const proc = spawn(process.execPath, args, {
    windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  proc.output = ''
  proc.errors = ''
  proc.stdout.on('data', (chunk) => { proc.output += chunk })
  proc.stderr.on('data', (chunk) => { proc.errors += chunk })
  proc.spawnError = null
  proc.on('error', (err) => { proc.spawnError = err })
  children.add(proc)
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
  const result = await watch.startWatcher(opts)
  try { remember(control.readRecord()) } catch {}
  return result
}
async function cleanup() {
  try { remember(control.readRecord()) } catch {}
  for (const record of knownRecords.values()) {
    await control.requestQuit(record, { timeoutMs: 150 })
  }
  for (const proc of children) {
    if (!exited(proc) && proc.connected) proc.send({ command: 'exit' })
  }
  for (const proc of children) {
    if (!exited(proc)) {
      try { await waitExit(proc, 6000) } catch {
        // 只持有本测试直接 spawn 出来的 ChildProcess；从不按锁 PID 发信号。
        proc.kill()
        await until(() => exited(proc), 3000)
      }
    }
  }
  for (const record of knownRecords.values()) {
    if (record.pid !== process.pid) await until(() => !helper.isProcessAlive(record.pid), 6000)
  }
  children.clear()
  knownRecords.clear()
  fs.rmSync(lockFile, { force: true })
  fs.rmSync(watch.watchVbsFile(startup), { force: true })
}
async function test(name, fn) {
  total++
  try {
    await fn()
    passed++
    console.log('PASS ' + name)
  } catch (err) {
    console.error('FAIL ' + name + '\n' + (err.stack || err))
  } finally {
    await cleanup()
  }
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
 owner=await control.serve(record,{onQuit:mode==='refuse-exit'?()=>{}:exit});
 process.on('exit',()=>owner.cleanup());
 process.on('message',m=>{if(m.command==='exit')exit()});
 process.stdout.write(JSON.stringify(owner.record)+'\\n');
})().catch(e=>{process.stderr.write(e.stack);process.exit(1)});
`)
const clientScript = path.join(scripts, 'watch-client.mjs')
fs.writeFileSync(clientScript, `
import {startWatcher} from ${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'watch-install.mjs')).href)};
const r=await startWatcher();console.log(JSON.stringify(r));process.exit(r.ok?0:1);
`)
const earlyExitScript = path.join(scripts, 'early-exit.mjs')
fs.writeFileSync(earlyExitScript, 'process.exit(0)\n')
async function fixture(mode = 'normal') {
  const proc = child([ownerScript, path.join(home, 'whale'), mode])
  await until(() => proc.output.includes('\n') || exited(proc))
  assert.equal(exited(proc), false, proc.errors)
  const record = remember(JSON.parse(proc.output.trim()))
  assert.equal((await control.probe(record)).ok, true)
  return { proc, record }
}

try {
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
      assert.equal(await waitExit(proc), 0, proc.errors + proc.output)
      results.push(JSON.parse(proc.output.trim()))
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
  try { await cleanup() } catch (err) { console.error('cleanup failed: ' + (err.stack || err)); process.exitCode = 1 }
  fs.rmSync(temp, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  console.log('看门狗生命周期自检：' + passed + '/' + total + ' 通过')
  if (passed !== total) process.exitCode = 1
}
