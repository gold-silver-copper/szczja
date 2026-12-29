/**
 * Two sides that call each other's functions over a message port or a worker.
 * `handlers[name](value, { signal })` answers the other side; only names in it can be called.
 *
 *   call(name, value, { transfer, signal })   resolves with the answer; an abort reaches the handler
 *   tell(name, value, transfer)               asks for no answer
 *
 * It imports nothing, since an interface in its frame is given this file as text.
 */
export function connect(port, handlers = {}) {
  const waiting = new Map()
  const working = new Map()
  let last = 0
  const failure = ({ code, message }) => Object.assign(new Error(message), { code })

  async function serve({ id, name, value }) {
    const known = Object.hasOwn(handlers, name)
    if (id === undefined) return void await (known && handlers[name](value, {}))
    const controller = new AbortController()
    working.set(id, controller)
    try {
      if (!known) throw failure({ code: 'unsupported', message: `There is no ${name} here` })
      port.postMessage({ answer: id, value: await handlers[name](value, { signal: controller.signal }) })
    } catch (error) { port.postMessage({ answer: id, error: { code: error.code ?? 'failed', message: String(error.message) } }) }
    working.delete(id)
  }

  port.onmessage = ({ data }) => {
    const { name, cancel, why, answer, error, value } = data ?? {}
    if (name !== undefined) return void serve(data).catch(console.error)
    if (cancel !== undefined) return working.get(cancel)?.abort(failure({ code: 'stopped', message: why }))
    const asked = waiting.get(answer)
    waiting.delete(answer)
    if (error) asked?.reject(failure(error))
    else asked?.resolve(value)
  }

  return {
    tell: (name, value, transfer = []) => port.postMessage({ name, value }, transfer),
    async call(name, value, { transfer = [], signal } = {}) {
      signal?.throwIfAborted()
      const id = ++last
      const asked = Promise.withResolvers()
      const cut = () => {
        port.postMessage({ cancel: id, why: String(signal.reason?.message) })
        asked.reject(signal.reason)
      }
      waiting.set(id, asked)
      signal?.addEventListener('abort', cut, { once: true })
      port.postMessage({ id, name, value }, transfer)
      try { return await asked.promise } finally {
        waiting.delete(id)
        signal?.removeEventListener('abort', cut)
      }
    },
  }
}
