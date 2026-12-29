import { RigError } from './errors.js'

/**
 * The one storage capability. Every runtime adapter implements it:
 *
 *   get(key) -> value | undefined     set(key, value)     delete(key)
 *   append(log, record)               read(log) -> records in order
 *   lock(name) -> release function; throws `busy` if someone else holds it
 *
 * Values are JSON or a Uint8Array, records are JSON. `set` and `append` resolve
 * only once what was written survives a crash, as far as the host can promise it.
 */
export function memoryStore() {
  const values = new Map()
  const logs = new Map()
  const locks = new Set()
  return {
    async get(key) { return values.has(key) ? structuredClone(values.get(key)) : undefined },
    async set(key, value) { values.set(key, structuredClone(value)) },
    async delete(key) { values.delete(key) },
    async append(log, record) {
      if (!logs.has(log)) logs.set(log, [])
      logs.get(log).push(JSON.stringify(record))
    },
    async read(log) { return (logs.get(log) ?? []).map(line => JSON.parse(line)) },
    async lock(name) {
      if (locks.has(name)) throw new RigError('busy', `${name} is already open`)
      locks.add(name)
      return async () => { locks.delete(name) }
    },
  }
}
