import { RigError } from './errors.js'

/**
 * A link carries text frames both ways:
 *
 *   send(frame)   close()   backlog() -> bytes not sent yet
 *   listen({ frame, close })   once; what came earlier is kept until then
 */
function inbox() {
  let listener
  let waiting = []
  const give = (kind, value) => { if (listener) listener[kind]?.(value); else waiting.push([kind, value]) }
  return {
    give,
    listen(next) {
      listener = next
      const held = waiting
      waiting = []
      for (const [kind, value] of held) give(kind, value)
    },
  }
}

/** A WebSocket as a link. `WebSocket` is a global in browsers, Node 22, Bun and Deno. */
export function webSocketLink(url, { protocols = [], signal, WebSocket = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const socket = new WebSocket(url, protocols)
    const { give, listen } = inbox()
    const cut = () => { socket.close(); reject(signal.reason) }
    signal?.addEventListener('abort', cut, { once: true })
    socket.onopen = () => {
      signal?.removeEventListener('abort', cut)
      resolve({ listen, send: frame => { if (socket.readyState === 1) socket.send(frame) }, close: () => socket.close(), backlog: () => socket.bufferedAmount })
    }
    socket.onmessage = ({ data }) => give('frame', data)
    socket.onerror = () => reject(new RigError('link', 'The connection failed'))
    socket.onclose = ({ code, reason }) => { reject(new RigError('link', 'The connection was refused')); give('close', reason || `The connection closed (${code})`) }
  })
}

/** Two linked ends in memory. Frames arrive in order and never inside `send`. */
export function memoryLink() {
  const boxes = [inbox(), inbox()]
  let open = true
  const end = (mine, other) => ({
    listen: mine.listen,
    send(frame) { if (open) queueMicrotask(() => other.give('frame', frame)) },
    close() {
      if (!open) return
      open = false
      queueMicrotask(() => { for (const box of boxes) box.give('close', 'closed') })
    },
    backlog: () => 0,
  })
  return [end(boxes[0], boxes[1]), end(boxes[1], boxes[0])]
}
