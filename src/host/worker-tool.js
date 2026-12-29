import { until, within } from '../time.js'

/**
 * A tool that runs in a worker of its own, in browsers, Node, Bun and Deno. The worker is ended when the
 * tool is over, stopped, or took longer than `ms`, so one that never stops holds up nobody but its agent.
 *
 *   workerTool({ name, description, parameters, writes, module: new URL('./tool.js', import.meta.url), ms })
 *
 * `module` exports `run(args)`, which returns what any tool returns. It shares no memory with the agents and
 * is given nothing but its arguments. It can still do what the platform lets every worker do, such as `fetch`
 * or reading files, so this is no sandbox.
 */
export const workerTool = ({ module, ms = 60_000, ...tool }) => ({
  ...tool,
  async run(args, { signal }) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const worker = await start(new URL('./tool-worker.js', import.meta.url), resolve, reject)
    try {
      signal?.throwIfAborted() // it may have been stopped while the worker was made
      worker.postMessage({ module: String(module), args })
      const { value, error } = await within(ms, until(signal, promise), `${tool.name} took longer than ${ms} ms and was ended`)
      if (error !== undefined) throw new Error(error)
      return value
    } finally { await worker.terminate() }
  },
})

async function start(address, answer, fail) {
  if (globalThis.Worker) {
    const worker = new Worker(address, { type: 'module' })
    worker.onmessage = ({ data }) => answer(data)
    worker.onerror = event => { event.preventDefault?.(); fail(new Error(event.message ?? 'Its worker could not be loaded')) }
    return worker
  }
  const threads = await import('node:worker_threads')
  const worker = new threads.Worker(address)
  worker.on('message', answer)
  worker.on('error', fail)
  worker.on('exit', () => fail(new Error('Its worker ended without an answer')))
  return worker
}
