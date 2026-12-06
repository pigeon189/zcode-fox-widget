// 启动与主动关闭共享操作锁。取消标识只淘汰已排队的旧重试，不关闭下次自启。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DATA_DIR } from './paths.mjs'
import instanceLifecycle from './instance-lifecycle.cjs'

export function createStartCoordinator(dataDir) {
  const lifecycle = instanceLifecycle.createLifecycle({ dataDir, name: 'widget-start' })
  const file = path.join(dataDir, 'start-generation.json')
  function generation() {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch (err) {
      if (err.code === 'ENOENT') return ''
      throw err
    }
    const record = JSON.parse(text)
    if (!record || typeof record.generation !== 'string' || !/^[a-f0-9]{64}$/.test(record.generation)) {
      throw new Error('Invalid widget startup generation')
    }
    return record.generation
  }
  function cancel() {
    fs.mkdirSync(dataDir, { recursive: true })
    const value = randomBytes(32).toString('hex')
    const tmp = file + '.' + value + '.tmp'
    try {
      fs.writeFileSync(tmp, JSON.stringify({ generation: value }), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, file)
    } finally {
      try { fs.unlinkSync(tmp) } catch (err) { if (err.code !== 'ENOENT') throw err }
    }
  }
  async function start(fn, { expectedGeneration = generation(), lockTimeoutMs = 30000 } = {}) {
    return lifecycle.withLock(async () => {
      if (expectedGeneration !== undefined && generation() !== expectedGeneration) {
        return { skipped: 'startup-cancelled', server: 'skipped', overlay: 'skipped', dock: 'skipped', elapsed: 0 }
      }
      return fn()
    }, { timeoutMs: lockTimeoutMs })
  }
  async function close(fn, { lockTimeoutMs = 30000 } = {}) {
    return lifecycle.withLock(async () => {
      // 先登记用户意图；即使关闭失败，也不应继续旧的自动启动重试。
      cancel()
      return fn()
    }, { timeoutMs: lockTimeoutMs })
  }
  return { generation, start, close }
}

const coordinator = createStartCoordinator(DATA_DIR)
export const readStartGeneration = coordinator.generation
export const withWidgetStart = coordinator.start
export const withWidgetClose = coordinator.close
