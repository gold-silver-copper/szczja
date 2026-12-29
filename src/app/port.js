import { connect } from '../host/rpc.js'

const PACE_MS = 33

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
  let due
  let next = 0
  /** What was open in the last view, by number. */
  let known = new Set()
  /** A view holds everything, so after one there is a rest: at least PACE_MS, and ten times what it took. */
  const show = () => {
    due = undefined
    const from = performance.now()
    const view = runtime.view()
    known = new Set(view.agents.flatMap(({ open }) => open.map(({ n }) => n)))
    tell('view', view)
    const now = performance.now()
    next = now + Math.max(PACE_MS, 10 * (now - from))
  }
  const unwatch = runtime.watch(event => {
    if (event.type === 'delta') { if (known.has(event.effect)) tell('delta', event) } // if not, the view that is due has it
    else if (event.type === 'voice') { if (event.event.type !== 'audio') tell('voice', event) }
    else due ??= setTimeout(show, Math.max(0, next - performance.now())) // many facts are one view
  })
  show()
  return () => { unwatch(); clearTimeout(due); port.close() }
}
