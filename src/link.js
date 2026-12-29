import { RigError } from './errors.js'
import { outlet } from './outlet.js'

/**
 * A link carries text both ways:
 *
 *   send(data)   close()   backlog() -> bytes not sent yet
 *   listen(event => ...)   { type: 'frame', data } and once { type: 'close', why }, kept until then
 *
 * This one is a WebSocket. `WebSocket` is a global in browsers, Node 22, Bun and Deno.
 */
export function webSocketLink(url, { protocols = [], signal, WebSocket = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const socket = new WebSocket(url, protocols)
    const { tell, listen } = outlet({ hold: true })
    const cut = () => { socket.close(); reject(signal.reason) }
    signal?.addEventListener('abort', cut, { once: true })
    socket.onopen = () => {
      signal?.removeEventListener('abort', cut)
      resolve({ listen, send: data => { if (socket.readyState === 1) socket.send(data) }, close: () => socket.close(), backlog: () => socket.bufferedAmount })
    }
    socket.onmessage = ({ data }) => tell({ type: 'frame', data })
    socket.onerror = () => reject(new RigError('link', 'The connection failed'))
    socket.onclose = ({ code, reason }) => {
      reject(new RigError('link', 'The connection was refused'))
      tell({ type: 'close', why: reason || `The connection closed (${code})` })
    }
  })
}

/** Two linked ends in memory. Frames arrive in order and never inside `send`. */
export function memoryLink() {
  const ends = [outlet({ hold: true }), outlet({ hold: true })]
  let open = true
  return ends.map(({ listen }, at) => ({
    listen,
    send(data) { if (open) queueMicrotask(() => ends[1 - at].tell({ type: 'frame', data })) },
    close() {
      if (!open) return
      open = false
      queueMicrotask(() => { for (const { tell } of ends) tell({ type: 'close', why: 'closed' }) })
    },
    backlog: () => 0,
  }))
}
