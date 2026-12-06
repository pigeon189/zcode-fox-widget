// 关闭与启动重试的调度回归。只用临时目录、本机锁和受控时钟，不启动真实挂件。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fox-start-intent-'))
const savedHome = process.env.ZCODE_HOME
const savedBase = process.env.ZCODE_DATA_BASE_DIR
process.env.ZCODE_HOME = path.join(root, 'home')
process.env.ZCODE_DATA_BASE_DIR = path.join(root, 'data-base')
const { createStartCoordinator } = await import('../lib/start-intent.mjs')
const { createWatchStartSchedule, shouldRetryWatchStart } = await import('../lib/zcode-watch.mjs')
let passed = 0, total = 0
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const fixture = () => {
  const directory = fs.mkdtempSync(path.join(root, 'case-'))
  return { directory, coordinator: createStartCoordinator(directory) }
}
async function test(name, fn) {
  total++
  try { await fn(); passed++; console.log('PASS ' + name) }
  catch (err) { console.error('FAIL ' + name + '\n' + err.stack); process.exitCode = 1 }
}
try {
  await test('主动关闭淘汰旧代数，但不永久关闭下次启动', async () => {
    const { coordinator } = fixture()
    const before = coordinator.generation()
    assert.equal(before, '')
    await coordinator.close(async () => 'closed')
    assert.notEqual(coordinator.generation(), before)
    let starts = 0
    const blocked = await coordinator.start(() => { starts++; }, { expectedGeneration: before })
    assert.equal(blocked.skipped, 'startup-cancelled')
    const next = await coordinator.start(() => { starts++; return 'started' })
    assert.equal(next, 'started')
    assert.equal(starts, 1)
  })

  await test('关闭发生在六秒重试前，实际调度器取消待执行重试', async () => {
    const { coordinator } = fixture()
    let time = 0, attempts = 0, running = false
    const schedule = createWatchStartSchedule({
      now: () => time, readGeneration: coordinator.generation,
      attempt: (opts) => coordinator.start(async () => {
        attempts++
        running = true
        return { server: 'started', overlay: 'failed:fixture' }
      }, opts),
    })
    assert.equal((await schedule.tick(true)).retryAt, 6000)
    time = 3000
    await coordinator.close(async () => { running = false })
    time = 6000
    assert.equal((await schedule.tick(true)).result.skipped, 'startup-cancelled')
    time = 12000
    assert.equal(await schedule.tick(true), null)
    assert.equal(attempts, 1)
    assert.equal(running, false)
    await schedule.tick(false)
    time = 15000
    await schedule.tick(true)
    assert.equal(attempts, 2)
  })

  await test('关闭和正在进行的启动串行，关闭返回后挂件保持停止', async () => {
    const { coordinator, directory } = fixture()
    const other = createStartCoordinator(directory)
    const entered = deferred(), release = deferred()
    const before = coordinator.generation()
    let running = false
    const start = coordinator.start(async () => {
      running = true
      entered.resolve()
      await release.promise
      return { server: 'started', overlay: 'failed:fixture' }
    }, { expectedGeneration: before })
    await entered.promise
    const close = other.close(async () => { running = false })
    release.resolve()
    await start
    await close
    assert.equal(running, false)
    const retry = await coordinator.start(() => { running = true }, { expectedGeneration: before })
    assert.equal(retry.skipped, 'startup-cancelled')
    assert.equal(running, false)
  })

  await test('关闭持锁时排队的旧重试，在获得锁后再次核对取消代数', async () => {
    const { coordinator } = fixture()
    const before = coordinator.generation()
    const entered = deferred(), release = deferred()
    let attempts = 0
    const close = coordinator.close(async () => { entered.resolve(); await release.promise })
    await entered.promise
    const retry = coordinator.start(() => { attempts++ }, { expectedGeneration: before })
    release.resolve()
    await close
    assert.equal((await retry).skipped, 'startup-cancelled')
    assert.equal(attempts, 0)
  })

  await test('关闭失败也取消旧重试，不吞掉关闭异常', async () => {
    const { coordinator } = fixture()
    const before = coordinator.generation()
    await assert.rejects(coordinator.close(async () => { throw new Error('fixture close failure') }), /fixture close failure/)
    assert.equal((await coordinator.start(() => assert.fail('old retry ran'), { expectedGeneration: before })).skipped, 'startup-cancelled')
  })

  await test('调度循环最多尝试三次，成功与 dock 交接后不再重试', async () => {
    for (const overlay of ['failed:fixture', 'started', 'reused', 'skipped:dock-online', 'skipped:dock-quit']) {
      let time = 0, attempts = 0
      const schedule = createWatchStartSchedule({
        now: () => time, readGeneration: () => '',
        attempt: async () => { attempts++; return { server: 'started', overlay } },
      })
      for (time = 0; time <= 24000; time += 3000) await schedule.tick(true)
      assert.equal(attempts, overlay === 'failed:fixture' ? 3 : 1, overlay)
    }
  })

  await test('取消记录损坏时旧重试安全失败，不执行启动或覆盖记录', async () => {
    const { coordinator, directory } = fixture()
    const file = path.join(directory, 'start-generation.json')
    fs.writeFileSync(file, '{bad json')
    await assert.rejects(coordinator.start(() => assert.fail('unsafe retry'), { expectedGeneration: '' }))
    assert.equal(fs.readFileSync(file, 'utf8'), '{bad json')
  })

  await test('真实 daemon 源码的调度循环会尊重关闭，而非只测试重试谓词', async () => {
    const { coordinator } = fixture()
    const file = fileURLToPath(new URL('../lib/zcode-watch.mjs', import.meta.url))
    const source = fs.readFileSync(file, 'utf8')
    const body = source.slice(source.indexOf('async function daemon() {'), source.indexOf('\nasync function main() {'))
    let time = 0, starts = 0, closed = false
    const ended = new Error('end controlled scheduler')
    const attempt = (opts) => coordinator.start(async () => {
      starts++
      return { server: 'started', overlay: starts === 1 ? 'failed:fixture' : 'started' }
    }, opts)
    const context = {
      Date: { now: () => time },
      process: { pid: 1, on() {}, exit() { throw ended } },
      console, log() {}, DISABLED_POLL_MS: 5000, RETRY_DELAY_MS: 6000, INTERVAL_MS: 3000,
      acquireOwner: async () => ({ close: async () => {}, cleanup() {} }),
      pluginEnabledStateNow: () => ({ state: 'enabled' }),
      shutdownForPluginDisabled: async () => {},
      isZCodeRunning: async () => { if (time >= 9000) throw ended; return true },
      shouldRetryWatchStart,
      runOnce: attempt,
      createWatchStartSchedule: () => createWatchStartSchedule({ now: () => time, readGeneration: coordinator.generation, attempt }),
      setTimeout(callback, ms) {
        queueMicrotask(async () => {
          time += ms
          if (time === 3000) await coordinator.close(async () => { closed = true })
          callback()
        })
      },
    }
    try { await vm.runInNewContext('(' + body + ')()', context) }
    catch (err) { if (err !== ended) throw err }
    assert.equal(closed, true)
    assert.equal(starts, 1)
  })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
  if (savedHome === undefined) delete process.env.ZCODE_HOME
  else process.env.ZCODE_HOME = savedHome
  if (savedBase === undefined) delete process.env.ZCODE_DATA_BASE_DIR
  else process.env.ZCODE_DATA_BASE_DIR = savedBase
  console.log('启动取消自检：' + passed + '/' + total + ' 通过')
  if (passed !== total) process.exitCode = 1
}
