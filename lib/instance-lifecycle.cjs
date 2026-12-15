// Node-only lifecycle shared by the ESM controllers and Electron's CJS entry.
// A PID is never an authority to terminate a process. Only the nonce-authenticated
// local control endpoint accepts quit. Controller locks serialize start/stop;
// the separate, fixed owner endpoint also rejects late/independent double starts.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const crypto = require('node:crypto')
const childProcess = require('node:child_process')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const newInstanceId = () => crypto.randomBytes(32).toString('hex')
const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const mac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex')
const sameMac = (a, b) => validId(a) && validId(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
function failure(code, message) {
  return Object.assign(new Error(message), { code })
}
function isProcessAlive(pid) {
  if (!validPid(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code !== 'ESRCH' // permission/inspection failures are not proof of death
  }
}

// Match argv paths, not a runtime-directory or script-name substring. Windows
// backslashes are ordinary characters; only quotes group spaces in these paths.
function commandLineArgs(commandLine, platform = process.platform) {
  const text = String(commandLine || '')
  const args = []
  let value = '', quote = null, started = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote) quote = null
      else if (platform !== 'win32' && c === '\\' && i + 1 < text.length && quote === '"') value += text[++i]
      else value += c
    } else if (c === '"' || (c === "'" && platform !== 'win32')) {
      quote = c
      started = true
    } else if (/\s/.test(c)) {
      if (started) args.push(value)
      value = ''
      started = false
    } else {
      value += c
      started = true
    }
  }
  if (quote) return [] // malformed command lines cannot establish identity
  if (started) args.push(value)
  return args
}
function normalizedPath(value, platform) {
  const p = String(value || '')
  return platform === 'win32' ? path.win32.normalize(p.replace(/\//g, '\\')).toLowerCase() : path.posix.normalize(p)
}
function isOwnProcessCommandLine(commandLine, { executable, entry, platform = process.platform } = {}) {
  if (!executable || !entry) return false
  const args = commandLineArgs(commandLine, platform)
  if (!args.length || normalizedPath(args[0], platform) !== normalizedPath(executable, platform)) return false
  const entries = Array.isArray(entry) ? entry : [entry]
  // Only the first positional argument is the app/script. A later path may just
  // be an argument to an unrelated Electron app or node -e payload.
  let i = 1
  while (i < args.length && args[i].startsWith('--')) {
    if (args[i] === '--') { i++; break }
    if (/^--(eval|require|import|type)(=|$)/i.test(args[i])) return false
    if (!args[i].includes('=')) return false
    i++
  }
  return i < args.length && entries.some((candidate) => candidate && normalizedPath(args[i], platform) === normalizedPath(candidate, platform))
}

// Optional names/pids narrow the Windows WQL query: full-table CIM enumeration
// costs ~1s on a busy machine, and only the overlay executable plus the recorded
// PID (to detect recycling into an unrelated process) are ever needed.
function winFilter(names, pids) {
  const safeName = (n) => String(n || '').replace(/[^A-Za-z0-9._-]/g, '')
  const parts = []
  for (const n of names || []) {
    const name = safeName(n)
    if (name) parts.push("Name='" + name + "'")
  }
  for (const p of pids || []) {
    if (validPid(p)) parts.push('ProcessId=' + p)
  }
  return parts.length ? ' -Filter "' + parts.join(' OR ') + '"' : ''
}
function executableName(commandLine) {
  const first = commandLineArgs(commandLine)[0] || ''
  return path.basename(String(first)).toLowerCase()
}
function enumerateProcesses({ platform = process.platform, spawnSync = childProcess.spawnSync, names = null, pids = null } = {}) {
  try {
    const result = platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop" + winFilter(names, pids) + ' | Select-Object ProcessId,Name,CommandLine)'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 16 * 1024 * 1024 })
      : spawnSync('ps', ['-ax', '-o', 'pid=,args=', '-ww'],
        { encoding: 'utf8', timeout: 8000, maxBuffer: 16 * 1024 * 1024 })
    if (!result || result.error || result.status !== 0 || result.signal) {
      return { ok: false, code: 'ENUMERATION_FAILED', processes: [], error: String(result?.error?.message || result?.stderr || 'Process enumeration failed').trim() }
    }
    const stdout = String(result.stdout || '').trim()
    let processes = []
    if (platform === 'win32') {
      const parsed = JSON.parse(stdout)
      const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : null
      if (!rows) throw new Error('Invalid process enumeration JSON')
      processes = rows.filter((row) => row?.ProcessId !== 0).map((row) => {
        // Win32_Process includes the legitimate PID-0 System Idle Process.
        // It cannot be controlled and must not invalidate the whole snapshot.
        const name = row.Name == null ? '' : row.Name
        if (!validPid(row?.ProcessId) || (row.CommandLine != null && typeof row.CommandLine !== 'string') || typeof name !== 'string') throw new Error('Invalid process enumeration row')
        // Name is the kernel image name. Protected and system processes never
        // expose their command line, but their image name stays readable.
        return { pid: row.ProcessId, name, commandLine: row.CommandLine || '' }
      })
    } else if (stdout) {
      processes = stdout.split(/\r?\n/).map((line) => {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line)
        if (!match || !validPid(Number(match[1]))) throw new Error('Invalid process enumeration row')
        return { pid: Number(match[1]), commandLine: match[2] }
      })
    }
    // POSIX ps is cheap to run in full; narrow to the same rows as the WQL filter.
    if (platform !== 'win32' && (names || pids)) {
      const wantedNames = new Set((names || []).map((n) => String(n).toLowerCase()))
      const wantedPids = new Set((pids || []).filter(validPid))
      processes = processes.filter((row) => wantedPids.has(row.pid) || wantedNames.has(executableName(row.commandLine)))
    }
    return { ok: true, processes }
  } catch (err) {
    return { ok: false, code: 'ENUMERATION_FAILED', processes: [], error: err.message }
  }
}

// isProcessAlive() reporting "alive" is not proof that a recorded instance is
// still there. Windows answers EPERM for every process that denies
// PROCESS_QUERY_INFORMATION: all protected/system processes (csrss, wininit,
// lsass, fontdrvhost, ...), and also one of those that already exited while its
// kernel object is still referenced. None of them exposes a command line, and
// the exited one has no enumeration row at all, so argv identity cannot rule
// them out. Only a successful snapshot that asked for this PID may decide:
//   'gone'    no row: the process has exited
//   'foreign' the row's image name is not the expected executable
//   'unknown' enumeration failed, or the name is unreadable / matches: the
//             caller keeps its conservative behaviour
function classifyRecordedPid(pid, executable, { platform = process.platform, spawnSync = childProcess.spawnSync } = {}) {
  if (!validPid(pid)) return 'gone'
  if (platform !== 'win32') return 'unknown'
  const snapshot = enumerateProcesses({ platform, spawnSync, pids: [pid] })
  if (!snapshot.ok) return 'unknown'
  const row = snapshot.processes.find((item) => item.pid === pid)
  if (!row) return 'gone'
  const expected = path.win32.basename(String(executable || '')).toLowerCase()
  return row.name && expected && row.name.toLowerCase() !== expected ? 'foreign' : 'unknown'
}

// Read one process' command line. Used only to verify a legacy (pre-nonce) PID
// before it may be terminated; a single-PID query stays in the millisecond range.
function processCommandLine(pid, { platform = process.platform, spawnSync = childProcess.spawnSync } = {}) {
  if (!validPid(pid)) return null
  try {
    if (platform === 'win32') {
      const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -ErrorAction Stop -Filter \"ProcessId=" + pid + '" | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 })
      if (!result || result.error || result.status !== 0 || result.signal) return null
      const parsed = JSON.parse(String(result.stdout || '').trim() || '[]')
      const row = Array.isArray(parsed) ? parsed[0] : parsed
      return row && typeof row.CommandLine === 'string' ? row.CommandLine : null
    }
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'args=', '-ww'], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 })
    if (!result || result.error || result.status !== 0 || result.signal) return null
    const text = String(result.stdout || '').trim()
    return text || null
  } catch (err) {
    return null
  }
}

function createLifecycle({ dataDir, name, recordFile } = {}) {
  if (!dataDir || !/^[a-z0-9-]+$/.test(name || '')) throw new Error('Lifecycle requires dataDir and a safe name')
  const directory = path.resolve(dataDir)
  const file = recordFile || path.join(directory, name + '.json')
  const key = crypto.createHash('sha256').update(normalizedPath(directory, process.platform) + '\0' + name).digest('hex').slice(0, 32)
  const endpoint = (kind) => process.platform === 'win32'
    ? '\\\\.\\pipe\\zcode-fox-' + key + '-' + kind
    : path.join(os.tmpdir(), 'zcode-fox-' + (process.getuid?.() ?? 'user') + '-' + key + '-' + kind + '.sock')
  const ownerEndpoint = endpoint('owner')
  const lockEndpoint = endpoint('lock')

  function readRecord() {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
    let record
    try { record = JSON.parse(text) } catch (err) { throw failure('RECORD_INVALID', 'Invalid lifecycle record: ' + file) }
    if (!record || !validPid(record.pid)) throw failure('RECORD_INVALID', 'Invalid lifecycle PID: ' + file)
    return record // legacy records intentionally have no instanceId
  }
  // Low-level publication primitive. Controllers must hold withLock and have
  // ruled out any live/unknown owner before writing a starting reservation.
  // An owner writes ready only while holding the fixed owner endpoint. These
  // critical sections prevent a new pending write racing old-owner cleanup.
  function writeRecord(record) {
    if (!validPid(record?.pid) || !validId(record.instanceId)) throw failure('RECORD_INVALID', 'A controlled record requires pid and instanceId')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.' + newInstanceId() + '.tmp'
    try {
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, file)
    } finally {
      try { fs.unlinkSync(tmp) } catch (err) { if (err.code !== 'ENOENT') throw err }
    }
  }
  function clearRecord(expected) {
    if (!validId(expected?.instanceId)) return false
    const current = readRecord()
    if (!current || current.pid !== expected.pid || current.instanceId !== expected.instanceId) return false
    fs.unlinkSync(file)
    return true
  }

  async function request(command, record, { timeoutMs = 1000 } = {}) {
    if (!record) {
      try { record = readRecord() } catch (err) { return { ok: false, code: err.code || 'RECORD_INVALID', error: err.message } }
    }
    if (!record) return { ok: false, code: 'NOT_RUNNING', error: 'No instance record' }
    if (!validId(record.instanceId) || !validPid(record.pid)) return { ok: false, code: 'LEGACY_INSTANCE', error: 'Legacy instance has no authenticated control endpoint' }
    return new Promise((resolve) => {
      const socket = net.createConnection(ownerEndpoint)
      const challenge = newInstanceId()
      const context = name + ':' + record.pid + ':' + command + ':' + challenge
      let input = '', settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve(result)
      }
      const timer = setTimeout(() => finish({ ok: false, code: 'CONTROL_TIMEOUT', error: 'Instance control handshake timed out' }), Math.max(1, timeoutMs))
      // Neither direction discloses the nonce to an unknown listener/client.
      // Different MAC contexts prevent a listener from reflecting our proof.
      socket.on('connect', () => socket.write(JSON.stringify({ v: 1, command, pid: record.pid, challenge, proof: mac(record.instanceId, 'request:' + context) }) + '\n'))
      socket.on('error', (err) => finish({ ok: false, code: err.code || 'CONTROL_FAILED', error: err.message }))
      socket.on('end', () => finish({ ok: false, code: 'CONTROL_CLOSED', error: 'Instance closed without a valid handshake' }))
      socket.on('data', (chunk) => {
        input += chunk
        if (input.length > 16384) return finish({ ok: false, code: 'CONTROL_INVALID', error: 'Oversized instance response' })
        if (!input.includes('\n')) return
        try {
          const response = JSON.parse(input.slice(0, input.indexOf('\n')))
          if (!response || typeof response !== 'object' || Array.isArray(response)) return finish({ ok: false, code: 'CONTROL_INVALID', error: 'Invalid instance response' })
          if (!response.ok) return finish({ ok: false, code: response.code || 'CONTROL_REFUSED', error: response.error || 'Instance refused control request' })
          if (response.record?.pid !== record.pid || response.challenge !== challenge ||
              !sameMac(response.proof, mac(record.instanceId, 'response:' + context + ':' + JSON.stringify(response.record)))) {
            return finish({ ok: false, code: 'IDENTITY_MISMATCH', error: 'Instance could not prove ownership of its nonce' })
          }
          finish({ ok: true, record: { ...response.record, instanceId: record.instanceId } })
        } catch (err) { finish({ ok: false, code: 'CONTROL_INVALID', error: 'Invalid instance response' }) }
      })
    })
  }

  async function serve(input, { onQuit } = {}) {
    if (!validId(input?.instanceId) || input.pid !== process.pid) throw failure('RECORD_INVALID', 'Only the current process may own an instance endpoint')
    const record = { ...input, state: 'ready' }
    const sockets = new Set()
    let closing = false, closePromise = null, cleaned = false
    const publicRecord = { ...record }
    delete publicRecord.instanceId
    const challenges = new Set()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => {})
      socket.setTimeout(1500, () => socket.destroy())
      let text = '', handled = false
      socket.on('data', (chunk) => {
        try {
          if (handled) return
          text += chunk
          if (text.length > 8192) return socket.destroy()
          if (!text.includes('\n')) return
          handled = true
          const message = JSON.parse(text.slice(0, text.indexOf('\n')))
          // Validate primitives before concatenation/HMAC: JSON objects can
          // shadow both coercion methods and must never escape this callback.
          if (!message || typeof message !== 'object' || Array.isArray(message) ||
              typeof message.command !== 'string' || !validId(message.challenge) || !validId(message.proof)) return socket.destroy()
          const context = name + ':' + record.pid + ':' + message.command + ':' + message.challenge
          if (message.v !== 1 || message.pid !== record.pid ||
              !sameMac(message.proof, mac(record.instanceId, 'request:' + context)) || challenges.has(message.challenge)) {
            return socket.end(JSON.stringify({ ok: false, code: 'IDENTITY_MISMATCH', error: 'Instance nonce/PID proof mismatch' }) + '\n')
          }
          if (closing || !['probe', 'quit'].includes(message.command) || (message.command === 'quit' && typeof onQuit !== 'function')) {
            return socket.end(JSON.stringify({ ok: false, code: 'CONTROL_REFUSED', error: 'Instance cannot accept this request' }) + '\n')
          }
          if (challenges.size >= 1024) challenges.delete(challenges.values().next().value)
          challenges.add(message.challenge)
          socket.end(JSON.stringify({ ok: true, record: publicRecord, challenge: message.challenge,
            proof: mac(record.instanceId, 'response:' + context + ':' + JSON.stringify(publicRecord)) }) + '\n', () => {
            if (message.command === 'quit') {
              closing = true
              // Acknowledgement is not proof of exit; controllers must wait.
              setImmediate(() => { try { onQuit() } catch (err) { server.emit('error', err) } })
            }
          })
        } catch (err) { socket.destroy() }
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ path: ownerEndpoint, exclusive: true }, () => { server.removeListener('error', reject); resolve() })
    })
    // Keep the endpoint claimed until owner-only cleanup completes. An old owner
    // can never read/unlink a newer owner's record between releasing and cleanup.
    function cleanup() {
      if (cleaned) return false
      const removed = clearRecord(record)
      cleaned = true
      return removed
    }
    function close({ retainRecord = false } = {}) {
      if (closePromise) return closePromise
      closing = true
      let cleanupError
      try {
        if (retainRecord) {
          // Electron can stay alive after releasing its pipe. Retain ownership
          // until process exit so a controller cannot mistake it for legacy.
          const current = readRecord()
          if (!cleaned && current?.pid === record.pid && current.instanceId === record.instanceId) {
            writeRecord({ ...current, state: 'closing' })
          }
        } else cleanup() // shared watcher/default close semantics stay unchanged
      } catch (err) { cleanupError = err }
      closePromise = new Promise((resolve, reject) => {
        for (const socket of sockets) socket.destroy()
        server.close((err) => (err || cleanupError) ? reject(err || cleanupError) : resolve())
      })
      return closePromise
    }
    try {
      const current = readRecord()
      if (current?.instanceId && current.instanceId !== record.instanceId && current.state === 'starting') {
        throw failure('INSTANCE_CONFLICT', 'Another pending launch owns the record')
      }
      writeRecord(record)
    } catch (err) {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
      throw err
    }
    server.on('error', (err) => {
      // Do not claim a healthy owner after an asynchronous control-server error.
      try { cleanup() } catch (_) {}
      if (typeof onQuit === 'function') onQuit(err)
    })
    return { record, cleanup, close }
  }

  // A crashed POSIX holder leaves its socket file behind, so bind() keeps
  // returning EADDRINUSE forever. A failed connect proves nobody is accepting,
  // and only then is unlinking safe. Windows named pipes vanish with the process.
  function staleLockEndpoint() {
    if (process.platform === 'win32') return Promise.resolve(false)
    return new Promise((resolve) => {
      const socket = net.createConnection(lockEndpoint)
      let settled = false
      const done = (stale) => {
        if (settled) return
        settled = true
        socket.destroy()
        resolve(stale)
      }
      socket.once('connect', () => done(false))
      socket.once('error', (err) => done(err.code === 'ENOENT' || err.code === 'ECONNREFUSED'))
      socket.setTimeout(300, () => done(false))
    })
  }

  async function withLock(fn, { timeoutMs = 12000 } = {}) {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    let server
    for (;;) {
      server = net.createServer((socket) => socket.destroy())
      const err = await new Promise((resolve) => {
        server.once('error', resolve)
        server.listen({ path: lockEndpoint, exclusive: true }, () => { server.removeListener('error', resolve); resolve(null) })
      })
      if (!err) break
      if (err.code !== 'EADDRINUSE') throw err
      if (await staleLockEndpoint()) {
        try {
          fs.unlinkSync(lockEndpoint)
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') throw unlinkErr
        }
        continue
      }
      if (Date.now() >= deadline) throw failure('LOCK_TIMEOUT', 'Lifecycle controller lock timed out')
      await sleep(Math.min(40, Math.max(1, deadline - Date.now())))
    }
    try { return await fn() } finally { await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())) }
  }

  return { readRecord, writeRecord, clearRecord, controlEndpoint: ownerEndpoint, probe: (record, opts) => request('probe', record, opts),
    requestQuit: (record, opts) => request('quit', record, opts), serve, withLock }
}

module.exports = { createLifecycle, newInstanceId, isProcessAlive, commandLineArgs, isOwnProcessCommandLine, enumerateProcesses, processCommandLine, classifyRecordedPid }
