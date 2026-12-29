/** A module worker with one port to it, the same in a browser, Node, Bun and Deno. `boot` calls what the module exports as `main(port)`. */
import { connect } from '../src/host/rpc.js'

export async function startWorker(module, handlers) {
  const Worker = globalThis.Worker ?? (await import('node:worker_threads')).Worker
  const worker = new Worker(new URL('./boot.js', import.meta.url), { type: 'module' })
  const { port1, port2 } = new MessageChannel()
  worker.postMessage({ module: String(module), port: port2 }, [port2])
  worker.onerror = event => { event.preventDefault?.() }
  worker.on?.('error', () => {})
  return { ...connect(port1, handlers), end() { port1.close(); return worker.terminate() } }
}

/**
 * Makes a tool's `run` out of `main(args)` of a module. It runs in a worker of its own that is ended when
 * it answers, when it is stopped and after `ms`, whatever it does. It is given no capability.
 */
export const alone = (module, ms = 30_000) => async (args, { signal }) => {
  const worker = await startWorker(module, {})
  const late = AbortSignal.any([signal, AbortSignal.timeout(ms)])
  try { return await worker.call('run', args, { signal: late }) } finally { worker.end() }
}
