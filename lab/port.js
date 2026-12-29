import { connect } from '../src/host/rpc.js'

/**
 * All that an editable interface can do. It is given views to draw and may send messages, stop work
 * and read artifacts. It gets no credential, no journal, no version and no approval through here, so
 * a broken or hostile one can annoy the user and speak in their name, and no more.
 *
 *   it is told       view(view)   delta({ agent, effect, kind, text, ... })   voice({ agent, event })
 *   it may call      send({ agent, text, queue? })   stop({ agent })   artifact({ id })
 */
export function serveInterface(runtime, port) {
  const { tell } = connect(port, {
    async send({ agent, text, queue }) {
      if (typeof text !== 'string' || !text.trim() || text.length > 100_000) throw new Error('A message is a text of at most 100000 characters')
      return runtime.send(String(agent), text, { mode: queue ? 'queue' : 'join', by: 'user' })
    },
    stop: async ({ agent }) => runtime.stop(String(agent)),
    artifact: async ({ id }) => runtime.artifacts.bytes({ id: String(id) }),
  })
  let due = false
  const show = () => { due = false; tell('view', runtime.view()) }
  const unwatch = runtime.watch(event => {
    if (event.type === 'delta') tell('delta', event)
    else if (event.type === 'voice') { if (event.event.type !== 'audio') tell('voice', event) }
    else if (!due) { due = true; setTimeout(show, 33) } // at most thirty views a second, however many facts
  })
  show()
  return () => { unwatch(); port.close() }
}
