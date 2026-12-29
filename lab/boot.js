import { connect } from '../src/host/rpc.js'
const parent = globalThis.document === undefined && globalThis.postMessage && globalThis.self ? globalThis : (await import('node:worker_threads')).parentPort
const start = async ({ module, port }) => {
  const handlers = {}
  const early = connect(port, new Proxy({}, { getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 0 }), get: (_, name) => async (...given) => (await ready)[name](...given) }))
  const ready = import(module).then(({ main }) => main(early))
}
if (parent.once) parent.once('message', start)
else parent.onmessage = ({ data }) => { parent.onmessage = null; start(data) }
