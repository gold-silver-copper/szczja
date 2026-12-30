// Where everything runs that must outlive the page's bad moments: the agents, the journal, the calls
// and what may use the key. The page shows the interface and asks the user. If an interface freezes
// it, this goes on.
import { interfaceTools } from '../src/app/supervisor.js'
import { serveInterface } from '../src/app/port.js'
import { PortPlayer } from '../src/host/browser-audio.js'
import { browserStore } from '../src/host/browser-store.js'
import { connect } from '../src/host/rpc.js'
import { approval, authorized, bearer, memoryStore, openai, openRuntime, Player } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'
import { crew, demo } from './crew.js'
import { exchange, freeChat } from './openrouter.js'
import { purse } from './purse.js'

/** A call that nobody can hang up must not cost money for ever: two minutes, in ticks. */
const LONELY = 120

let runtime
let session = null
let quiet = 0
/** Ticks since the page last said that it is alive. */
let silent = 0
const shown = new Map()

const OPENAI = 'https://api.openai.com'
/** The user's own key, at an address that is ours. It goes to OpenAI and nowhere else. */
const direct = key => purse({ key, fetch: authorized(fetch.bind(globalThis), OPENAI, bearer(key)), allow: () => page.call('spend') })
/** What the companion lends, which has the key. */
const live = token => openai({
  fetch: authorized(fetch.bind(globalThis), location.origin, { 'x-rig-token': token }),
  base: `${location.origin}/x/openai/v1/`, limit: 'max_completion_tokens',
})

// An interface has a port of its own and never this one, so it can neither answer a question here nor ask for a call.
const page = connect(globalThis, {
  /** Throws if OpenAI does not know the key. One that may not list models can still be good for the rest. */
  async check({ key }) {
    let answer
    try { answer = await direct(key)(`${OPENAI}/v1/models`) } catch { throw new Error('OpenAI could not be reached, or that is no key.') }
    if (answer.status === 401) throw new Error('OpenAI does not know that key.')
    if (!answer.ok && answer.status !== 403) throw new Error(`OpenAI could not say whether the key is good (${answer.status}). Try again later.`)
  },
  exchange: ({ code, verifier }) => exchange({ fetch: fetch.bind(globalThis), code, verifier }),
  /** `key` is for OpenAI and `router` for OpenRouter, which then does the talking. */
  async start({ token, key, router, database }) {
    const store = database ? await browserStore(database) : memoryStore()
    const chat = router ? await freeChat({ fetch: fetch.bind(globalThis), key: router, left: count => page.tell('left', count) }) : undefined
    const provider = token ? live(token) : key ? openai({ fetch: direct(key) }) : router ? null : demo()
    const { models, tools, plugins, setup } = crew(provider, !token && !key && !router, chat)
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
    setInterval(() => { // in ticks and not by the clock, so a computer that slept is no silent page
      if (session && ++silent >= LONELY) session.close('the page did not answer for two minutes')
    }, 1000)
    return { recalled: runtime.recalled }
  },
  beat: () => { silent = 0 },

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
