import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { RigError } from '../errors.js'
import { oneByOne } from '../time.js'

const missing = error => { if (error.code !== 'ENOENT') throw error }
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

/** A store in a folder, for Node, Bun and Deno. A journal is one JSON record a line. */
export async function directoryStore(folder) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = (kind, key) => join(folder, `${kind}-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`)
  const logs = new Map()
  const queues = new Map()
  /** Reads and writes of one log wait for each other, or a read could take a line that is being written for a torn one. */
  function inTurn(log, work) {
    if (!queues.has(log)) queues.set(log, oneByOne())
    return queues.get(log)(work)
  }

  async function durable(file, data) {
    const handle = await open(file, 'w', 0o600)
    try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
  }
  /** A name is durable only once its folder is. Windows cannot do that, and does not need it. */
  async function seal() {
    if (process.platform === 'win32') return
    const handle = await open(folder, 'r')
    try { await handle.sync() } finally { await handle.close() }
  }

  /** Reads a log. A last line without its end was cut short by a crash and never counted. */
  async function load(log) {
    const file = path('log', log)
    const bytes = await readFile(file).catch(missing) ?? Buffer.alloc(0)
    const size = bytes.lastIndexOf(10) + 1
    logs.set(log, { file, size, torn: bytes.length > size })
    return bytes.subarray(0, size).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  }

  return {
    async get(key) {
      const bytes = await readFile(path('value', key)).catch(missing)
      if (!bytes) return undefined
      return bytes[0] === 1 ? new Uint8Array(bytes.subarray(1)) : JSON.parse(bytes.subarray(1).toString('utf8'))
    },
    async set(key, value) {
      const file = path('value', key)
      const next = `${file}.${crypto.randomUUID()}`
      await durable(next, value instanceof Uint8Array ? Buffer.concat([Buffer.of(1), value]) : Buffer.concat([Buffer.of(0), Buffer.from(JSON.stringify(value))]))
      await rename(next, file)
      await seal()
    },

    read: log => inTurn(log, () => load(log)),
    append: (log, record) => inTurn(log, async () => {
      if (!logs.has(log)) await load(log)
      const known = logs.get(log)
      const line = Buffer.from(`${JSON.stringify(record)}\n`)
      const fresh = known.size === 0
      if (known.torn) { await truncate(known.file, known.size); known.torn = false }
      const handle = await open(known.file, 'a', 0o600)
      try {
        if ((await handle.stat()).size !== known.size) throw new RigError('busy', 'Someone else wrote to this journal')
        await handle.writeFile(line)
        await handle.sync()
      } finally { await handle.close() }
      known.size += line.length
      if (fresh) await seal()
    }),

    /** One process at a time. The lock of a process that died is taken over. */
    async lock(name) {
      const file = path('lock', name)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await open(file, 'wx', 0o600)
          try { await handle.writeFile(String(process.pid)) } finally { await handle.close() }
          return () => rm(file, { force: true })
        } catch (error) { if (error.code !== 'EEXIST') throw error }
        const pid = Number(await readFile(file, 'utf8').catch(missing))
        if (!pid || alive(pid)) break // no number yet: someone is taking it now
        await rm(file, { force: true })
      }
      throw new RigError('busy', `${name} is open in another process`)
    },
  }
}
