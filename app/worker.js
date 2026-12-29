// Where everything runs that must outlive the page's bad moments: the agents, the journal, the calls
// and what may use the key. The page shows the interface and asks the user. If an interface freezes
// it, this goes on.
import { interfaceTools } from '../src/app/supervisor.js'
import { serveInterface } from '../src/app/port.js'
import { PortPlayer } from '../src/host/browser-audio.js'
import { browserStore } from '../src/host/browser-store.js'
import { connect } from '../src/host/rpc.js'
import { PageWatch } from '../src/host/watch.js'
import { approval, authorized, openai, openRuntime, Player, webSocketLink } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'
import { crew, demo } from './crew.js'

/** A call that nobody can hang up must not cost money for ever: two minutes, in ticks. */
const LONELY = 120

let runtime
let session = null
let quiet = 0
let beat = () => {}
const shown = new Map()

function live(token) {
  const lend = authorized(fetch.bind(globalThis), location.origin, { 'x-rig-token': token })
  const base = `${location.origin}/x/openai/v1/`
  return openai({
    fetch: lend, base, limit: 'max_completion_tokens',
    async socket(model, { signal }) {
      const response = await lend(`${base}realtime/client_secrets`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: { type: 'realtime', model } }) })
      if (!response.ok) throw new Error('The provider gave no secret for a call')
      const { value } = await response.json()
      return webSocketLink(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, { protocols: ['realtime', `openai-insecure-api-key.${value}`], signal })
    },
  })
}

// An interface has a port of its own and never this one, so it can neither answer a question here nor ask for a call.
const page = connect(globalThis, {
  async start({ token, database }) {
    const store = await browserStore(database)
    const { models, tools, plugins, setup } = crew(token ? live(token) : demo(), !token)
    const ask = (name, value, signal) => page.call(name, value, { signal })
    runtime = await openRuntime({
      store, models, tools: [...tools, ...interfaceTools],
      plugins: [...plugins, approval({
        when: ({ kind, name }) => kind === 'tool' && name === 'apply_interface',
        ask: ({ agent, name, input }, signal) => ask('allow', { agent, name, args: input.args }, signal),
      })],
      capabilities: { interface: { draft: () => ask('draft'), write: (name, content) => ask('write', { name, content }), apply: note => ask('apply', note) } },
    })
    await setup(runtime)
    let marked = Promise.resolve() // one after the other, or a late mark would outlive its end
    const mark = act => { marked = marked.then(act).catch(error => console.error(error)) }
    const watch = new PageWatch({
      // During a test it is the tested version that froze the page, and `app:trial` says so.
      froze: () => mark(async () => { if (!await store.get('app:trial')) await store.set('app:frozen', await store.get('app:live')) }),
      thawed: () => mark(() => store.delete('app:frozen')),
    })
    beat = value => watch.beat(value)
    setInterval(() => {
      watch.tick()
      if (session && watch.silent >= LONELY) session.close('the page did not answer for two minutes')
    }, 1000)
    return { recalled: runtime.recalled }
  },
  beat: value => beat(value),

  interface: ({ id, port }) => { shown.set(id, serveInterface(runtime, port)) },
  detach: id => { shown.get(id)?.(); shown.delete(id) },

  /** With the ports of `openSound`, a real call. Without, a person who speaks for a second when told to. */
  async talk({ mic, speaker, latency } = {}) {
    let end = () => {}
    if (mic) {
      const player = new PortPlayer(speaker, latency)
      await player.ready
      session = await runtime.talk('lead', { player })
      mic.onmessage = ({ data }) => session?.mic(new Uint8Array(data))
      end = () => { mic.close(); speaker.close() }
    } else {
      session = await runtime.talk('lead', { player: new Player(() => performance.now()) })
      const timer = setInterval(() => session?.mic(sound(100, quiet-- > 0)), 100)
      end = () => clearInterval(timer)
    }
    session.closed.then(why => { session = null; end(); page.tell('hungup', why) })
  },
  speak: () => { quiet = 10 },
  hang: () => session?.close(),
})
