// Runs one probe for each thing an agent or a call needs, and notes when each got its turn.
import { PortPlayer } from '../src/host/browser-audio.js'
import { browserStore } from '../src/host/browser-store.js'
import { connect } from '../src/host/rpc.js'
import { judgeVoice, openRuntime, Player, scripted } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'

const time = () => performance.timeOrigin + performance.now()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const seen = {}
const mark = name => (seen[name] ??= []).push(time())
const forever = async (name, act) => { while (true) { await act(); mark(name); await wait(50) } }
const lost = name => error => { console.error(`${name}: ${error.message}`) }
let finish

connect(globalThis, {
  async start({ socket, echo, mic, speaker, latency }) {
    setInterval(() => mark('timer'), 50)
    const store = await browserStore('frozen')
    forever('journal', () => store.append('probe', { a: 1 })).catch(lost('journal'))
    forever('fetch', async () => (await fetch('/app/host.css', { cache: 'no-store' })).text()).catch(lost('fetch'))
    const link = new WebSocket(socket)
    let back
    link.onmessage = () => back()
    await new Promise((resolve, reject) => { link.onopen = resolve; link.onerror = () => reject(new Error('no socket')) })
    forever('socket', () => new Promise(resolve => { back = resolve; link.send('x') })).catch(lost('socket'))
    if (echo) {
      let back
      echo.onmessage = () => back()
      forever('loudspeaker', () => new Promise(resolve => { back = resolve; echo.postMessage(1) })).catch(lost('loudspeaker'))
      mic.onmessage = () => mark('microphone')
    }

    // A whole call of an agent, heard on the real loudspeaker where there is one.
    const player = speaker ? new PortPlayer(speaker, latency) : new Player(() => performance.now())
    await player.ready
    const provider = scripted({ voice: [{ hears: 'Tell me a story.', says: 'A long one.', ms: 60000 }, { hears: 'Stop.', says: 'Fine.', ms: 300 }] })
    const runtime = await openRuntime({ store, session: crypto.randomUUID(), models: { voice: provider.model('v') } })
    await runtime.agent('main', { voice: 'voice' })
    const session = await runtime.talk('main', { player })
    const events = [{ type: 'ready' }]
    session.listen(event => { if (event.type === 'ready') return; events.push(event); if (event.type === 'audio') mark('call') })
    let loud = 6
    const speaks = setInterval(() => session.mic(sound(100, loud-- > 0)), 100)
    finish = async () => {
      loud = 6 // the person speaks over the story
      await wait(2500)
      clearInterval(speaks)
      session.close()
      await runtime.close()
      const said = (await runtime.facts()).filter(({ type }) => type === 'voice.said')
      return { laws: judgeVoice(events), heardMs: said[0]?.heard, cut: said[0]?.cut }
    }
  },

  /** The longest that each probe had to wait in each window. */
  async result(windows) {
    const gaps = {}
    for (const [name, [from, to]] of Object.entries(windows)) {
      gaps[name] = {}
      for (const [probe, times] of Object.entries(seen)) {
        const inside = [from, ...times.filter(at => at > from && at < to), to]
        gaps[name][probe] = Math.round(Math.max(...inside.slice(1).map((at, index) => at - inside[index])))
      }
    }
    return { ...gaps, call: await finish() }
  },
})
