/**
 * One runtime with its share of the hundred agents, and the driver that gives them work. It is the same for
 * every kernel, in the main thread or in a worker. All of it is synthetic: no model, no network.
 */
import { appendFileSync } from 'node:fs'
import { interfaceTools, supervise } from '../src/app/supervisor.js'
import { serveInterface as serveEach } from '../src/app/port.js'
import { serveInterface as serveCalm } from './port.js'
import { openRuntime as baseline } from '../src/agent/runtime.js'
import { directoryStore } from '../src/host/node-store.js'
import { callsOf, memoryStore, Player, scripted, textOf } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'
import { fakeStage, GOOD } from '../test/fake-stage.js'
import { openRuntime as lanes } from './lanes/runtime.js'
import { alone } from './worker.js'

const KERNELS = { baseline: options => baseline(options), shared: options => lanes({ ...options, journals: 'shared' }), lanes: options => lanes(options) }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const never = () => new Promise(() => {})
/** Who does what. The rest are ordinary. */
export const ROLES = { loop: 'a0', wait: 'a1', disk: 'a2', voice: 'a3', ui: 'a4' }

export async function world({ kernel, iso, view = 'calm', folder, shard = 'main', names, faults, locked = true }) {
  const disk = await directoryStore(folder)
  let active = false
  const store = {
    ...disk,
    lock: locked ? disk.lock : async () => async () => {}, // who starts workers holds the lock for them
    append(log, record) {
      if (active && record.agent === ROLES.disk && faults.includes('fail')) return Promise.reject(new Error('EIO, planted'))
      if (active && record.agent === ROLES.disk && faults.includes('stall')) return never()
      return disk.append(log, record)
    },
  }
  const provider = scripted({
    voice: Array.from({ length: 50 }, () => ({ hears: 'Go on.', says: 'And then, and then.', ms: 60_000 })),
    async chat({ messages }) {
      await wait(5)
      if (messages.at(-1).role === 'tool') return 'Done.'
      const asked = textOf(messages.findLast(({ role, parts }) => role === 'user' && !parts[0].text.startsWith('[')))
      if (asked === 'loop') return { calls: [{ name: 'loop' }] }
      if (asked === 'wait') return { calls: [{ name: 'wait' }] }
      return { calls: [{ name: 'look' }, { name: 'note', args: { id: asked } }] }
    },
  })
  const tool = (name, run, more) => ({ name, description: name, parameters: { type: 'object' }, run, ...more })
  const runtime = await KERNELS[kernel]({
    store, session: shard, models: { chat: provider.model('chat'), voice: provider.model('voice') },
    tools: [
      tool('look', async () => { await wait(1); return 'seen' }, { writes: false }),
      tool('note', ({ id }) => { appendFileSync(`${folder}/effects.txt`, `${id}\n`); return 'noted' }),
      tool('loop', iso ? alone(new URL('./tool-loop.js', import.meta.url), 60_000) : () => { while (true) {} }),
      tool('wait', never),
      ...interfaceTools,
    ],
  })
  for (const name of names) await runtime.agent(name, { model: 'chat', voice: 'voice', tools: ['look', 'note', 'loop', 'wait'] })

  const began = Date.now()
  const turns = [] // { agent, at, ms }
  const acknowledged = []
  const errors = {}
  const seen = { voiceGap: 0, audio: 0, swaps: 0, swapFailed: 0, stopMs: null }
  let running = true
  let serial = 0

  async function ordinary(name) {
    while (running) {
      const id = `${name}-${began}-${++serial}`
      const from = performance.now()
      try {
        await runtime.send(name, id)
        await runtime.idle(name)
        turns.push({ agent: name, at: Date.now(), ms: performance.now() - from })
        acknowledged.push(id)
      } catch (error) { errors[name] = error.message; return }
      await wait(20)
    }
  }
  async function voice(name) {
    const session = await runtime.talk(name, { player: new Player(() => performance.now()) })
    let last = performance.now()
    session.listen(({ type }) => {
      if (type !== 'audio') return
      const now = performance.now()
      if (seen.audio++) seen.voiceGap = Math.max(seen.voiceGap, now - last)
      last = now
    })
    await session.ready
    let at = 0
    const timer = setInterval(() => { session.mic(sound(100, at++ < 6)); if (!running) clearInterval(timer) }, 100)
  }
  async function ui() {
    const stage = fakeStage()
    const app = await supervise({ store: memoryStore(), stage, seed: { 'main.js': GOOD }, serve: port => (view === 'each' ? serveEach : serveCalm)(runtime, port), startMs: 1500, answerMs: 1500 })
    while (running) {
      try {
        await app.write('main.js', `${GOOD}\n// ${++serial}`)
        await app.apply(`change ${serial}`)
        seen.swaps++
      } catch { seen.swapFailed++ }
      await wait(200)
    }
  }

  return {
    runtime,
    start() {
      for (const name of names) {
        if (name === ROLES.voice) voice(name).catch(error => { errors[name] = error.message })
        else if (name === ROLES.ui) { if (view !== 'none') ui().catch(error => { errors.ui = error.message }); ordinary(name) } else ordinary(name)
      }
    },
    /** From here on the planted faults are real. */
    plant() {
      active = true
      if (names.includes(ROLES.wait) && faults.includes('wait')) runtime.send(ROLES.wait, 'wait').catch(() => {})
      if (names.includes(ROLES.loop) && faults.includes('loop')) runtime.send(ROLES.loop, 'loop').catch(() => {})
    },
    async stop(name) {
      const from = performance.now()
      const done = await Promise.race([runtime.stop(name).then(() => true, () => false), wait(1500).then(() => null)])
      seen.stopMs = done === null ? 'never' : Math.round(performance.now() - from)
    },
    report: () => ({ turns: turns.splice(0), acknowledged: acknowledged.splice(0), errors, seen: { ...seen }, facts: null }),
    end() { running = false },
    facts: () => runtime.facts(),
  }
}
export { callsOf }
