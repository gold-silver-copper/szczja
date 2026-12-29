import { RigError } from '../errors.js'

/**
 * Two sides that call each other's functions over a message port or a worker.
 * `handlers[name](value, { signal })` answers the other side; only names in it can be called.
 *
 *   call(name, value, { transfer, signal })   resolves with the answer; an abort reaches the handler
 *   tell(name, value, transfer)               asks for no answer
 */
export function connect(port, handlers = {}) {
  const waiting = new Map()
  const working = new Map()
  let last = 0

  async function serve({ id, name, value }) {
    const controller = new AbortController()
    if (id !== undefined) working.set(id, controller)
    let answer
    try {
      if (!Object.hasOwn(handlers, name)) throw new RigError('unsupported', `There is no ${name} here`)
      answer = { value: await handlers[name](value, { signal: controller.signal }) }
    } catch (error) {
      if (id === undefined) console.error(error)
      answer = { error: { code: error.code ?? 'failed', message: String(error.message) } }
    }
    working.delete(id)
    if (id !== undefined) port.postMessage({ answer: id, ...answer })
  }

  port.onmessage = ({ data }) => {
    if (data.name !== undefined) return void serve(data)
    if (data.cancel !== undefined) return working.get(data.cancel)?.abort(new RigError('stopped', data.why))
    const asked = waiting.get(data.answer)
    waiting.delete(data.answer)
    if (data.error) asked?.reject(new RigError(data.error.code, data.error.message))
    else asked?.resolve(data.value)
  }

  return {
    tell: (name, value, transfer = []) => { port.postMessage({ name, value }, transfer) },
    call: (name, value, { transfer = [], signal } = {}) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const id = ++last
      const cut = () => {
        waiting.delete(id)
        port.postMessage({ cancel: id, why: String(signal.reason?.message) })
        reject(signal.reason)
      }
      const settle = act => value => { signal?.removeEventListener('abort', cut); act(value) }
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
      signal?.addEventListener('abort', cut, { once: true })
      port.postMessage({ id, name, value }, transfer)
    }),
  }
}
