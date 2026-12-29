// The inside of a `workerTool`: it runs one module once.
const port = typeof globalThis.postMessage === 'function' ? globalThis : (await import('node:worker_threads')).parentPort

port.onmessage = async ({ data: { module, args } }) => {
  try {
    const { run } = await import(module)
    port.postMessage({ value: await run(args) })
  } catch (error) { port.postMessage({ error: String(error?.message ?? error) }) }
}
