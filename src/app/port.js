/**
 * All that an editable interface can do. It is given views to draw and may send messages, stop work
 * and read artifacts. It gets no credential, no journal, no version and no approval through here, so
 * a broken or hostile one can annoy the user and speak in their name, and no more.
 *
 *   to the interface    { type: 'view', view }   { type: 'delta', agent, effect, kind, text, ... }
 *                       { type: 'voice', agent, event }   { type: 'reply', request, value | error }
 *   from the interface  { type: 'send', agent, text, queue? }   { type: 'stop', agent }
 *                       { type: 'artifact', id }, each with an optional `request`
 */
export function serveInterface(runtime, port) {
  let due = false
  let over = false
  const show = () => { due = false; if (!over) port.postMessage({ type: 'view', view: runtime.view() }) }
  const unwatch = runtime.watch(event => {
    if (event.type === 'delta') port.postMessage(event)
    else if (event.type === 'voice') { if (event.event.type !== 'audio') port.postMessage(event) }
    else if (!due) { due = true; queueMicrotask(show) } // many facts at once are one view
  })
  const requests = {
    send: async ({ agent, text, queue }) => {
      if (typeof text !== 'string' || !text.trim() || text.length > 100_000) throw new Error('A message is a text of at most 100000 characters')
      return runtime.send(String(agent), text, { mode: queue ? 'queue' : 'join', by: 'user' })
    },
    stop: async ({ agent }) => runtime.stop(String(agent)),
    artifact: async ({ id }) => runtime.artifacts.bytes({ id: String(id) }),
  }
  port.onmessage = async ({ data }) => {
    const act = typeof data?.type === 'string' && Object.hasOwn(requests, data.type) && requests[data.type]
    let answer
    try {
      if (!act) throw new Error('There is no such request')
      answer = { value: await act(data) }
    } catch (error) { answer = { error: String(error.message) } }
    if (!over) port.postMessage({ type: 'reply', request: data?.request, ...answer })
  }
  show()
  return () => { over = true; unwatch(); port.onmessage = null; port.close() }
}
