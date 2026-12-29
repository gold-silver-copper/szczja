// The part no agent edits. It holds the session, the call, the versions and every answer to
// "may I?", and shows the interface in a frame that can reach none of them.
import { Supervisor, interfaceTools } from '../src/app/supervisor.js'
import { frameStage } from '../src/app/frame-stage.js'
import { serveInterface } from '../src/app/port.js'
import { browserStore } from '../src/host/browser-store.js'
import { microphone, SpeakerPlayer, startSound } from '../src/host/browser-audio.js'
import { approval, authorized, openai, openRuntime, Player, webSocketLink } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'
import { crew, demo } from './crew.js'

const $ = id => document.getElementById(id)
const say = text => { $('said').textContent = text }

// Kept for a reload of this tab. The interface has another origin and cannot read it.
const token = new URLSearchParams(location.hash.slice(1)).get('token') ?? sessionStorage.getItem('token')
if (token) sessionStorage.setItem('token', token)
history.replaceState(null, '', location.pathname + location.search)

function live() {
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

/** Asks in this page, where no version of the interface can draw or click. One question at a time. */
let asking = Promise.resolve()
const allow = (effect, signal) => asking = asking.catch(() => {}).then(() => new Promise(resolve => {
  if (signal.aborted) return resolve(false)
  const dialog = $('ask')
  dialog.querySelector('p').textContent = `${effect.agent} wants to use ${effect.name}: ${JSON.stringify(effect.input.args).slice(0, 600)}`
  dialog.returnValue = 'no'
  dialog.onclose = () => resolve(dialog.returnValue === 'yes')
  signal.addEventListener('abort', () => dialog.close('no'), { once: true })
  dialog.showModal()
}))

async function start() {
  const files = ['main.js', 'draw.js', 'style.css']
  const seed = Object.fromEntries(await Promise.all(files.map(async name => [name, await (await fetch(`seed/${name}`)).text()])))
  const store = await browserStore(token ? 'szczja' : 'szczja-simulated') // made-up answers never join a real conversation
  const provider = token ? live() : demo()
  $('mode').textContent = token ? '' : '(simulated: no model is used)'

  const app = {}
  const { models, tools, plugins, setup } = crew(provider, !token)
  const runtime = await openRuntime({
    store, models, tools: [...tools, ...interfaceTools],
    plugins: [...plugins, approval({ when: ({ kind, name }) => kind === 'tool' && name === 'apply_interface', ask: allow })],
    capabilities: { interface: { draft: () => app.supervisor.draft(), write: (...args) => app.supervisor.write(...args), apply: note => app.supervisor.apply(note) } },
  })
  await setup(runtime)
  const supervisor = app.supervisor = new Supervisor({
    store, seed, stage: frameStage({ parent: $('stage'), page: new URL('frame.html', location.href).href }), serve: port => serveInterface(runtime, port),
  })
  await supervisor.boot()
  say(supervisor.notice ?? (runtime.recalled.length ? `Not sent before the restart: ${runtime.recalled.join(' / ')}` : ''))

  $('talk').onclick = () => (token ? talk(runtime) : talkSimulated(runtime)).catch(error => say(error.message))
  $('versions').onclick = () => showVersions(supervisor)
  for (const id of ['talk', 'versions']) $(id).disabled = false
}

function shown(session) {
  $('talk').hidden = true
  $('call').hidden = false
  $('hang').onclick = () => session.close()
  return session.closed.then(why => { $('talk').hidden = false; $('call').hidden = true; say(`The call ended: ${why}`) })
}

async function talk(runtime) {
  $('speak').hidden = true
  const context = new AudioContext()
  let quiet
  try {
    await startSound(context) // before the call, which costs money
    const session = await runtime.talk('lead', { player: new SpeakerPlayer(context) })
    quiet = await microphone(bytes => session.mic(bytes)).catch(error => { session.close('there is no microphone'); throw error })
    await shown(session)
  } finally { quiet?.(); context.close().catch(() => {}) }
}

/** No microphone and no loudspeaker: "Speak" plays a person who talks for a second. */
async function talkSimulated(runtime) {
  const session = await runtime.talk('lead', { player: new Player(() => performance.now()) })
  let left = 0
  const mic = setInterval(() => session.mic(sound(100, left-- > 0)), 100)
  $('speak').onclick = () => { left = 10 }
  await shown(session)
  clearInterval(mic)
}

async function showVersions(supervisor) {
  const list = $('history').querySelector('ol')
  list.replaceChildren(...(await supervisor.versions()).map(({ id, note, time, live }) => {
    const item = document.createElement('li')
    const button = Object.assign(document.createElement('button'), { textContent: live ? 'Running' : 'Go back to this', disabled: live })
    button.onclick = () => supervisor.restore(id).then(() => showVersions(supervisor), error => say(error.message))
    item.append(`${note}, ${new Date(time).toLocaleString()} `, button)
    return item
  }))
  if (!$('history').open) $('history').showModal()
}

start().catch(error => { console.error(error); say(error.message) })
