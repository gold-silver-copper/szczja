// The part of the page no agent edits. It keeps the versions and every answer to "may I?", and shows
// the interface in a frame that can reach neither. The agents and calls are in `worker.js`.
import { Supervisor } from '../src/app/supervisor.js'
import { frameStage } from '../src/app/frame-stage.js'
import { openSound } from '../src/host/browser-audio.js'
import { browserStore } from '../src/host/browser-store.js'
import { connect } from '../src/host/rpc.js'

const $ = id => document.getElementById(id)
/**
 * Where frames come from. The companion answers to a second name, which is another site to a browser: Firefox
 * then runs the interface in a process of its own, and one that freezes freezes nothing else.
 */
const frames = location.hostname === '127.0.0.1' ? `http://localhost:${location.port}` : location.origin
const say = text => { $('said').textContent = text }

// Kept for a reload of this tab. The interface has another origin and cannot read it.
const token = new URLSearchParams(location.hash.slice(1)).get('token') ?? sessionStorage.getItem('token')
if (token) sessionStorage.setItem('token', token)
history.replaceState(null, '', location.pathname + location.search)

/** Asks in this page, where no version of the interface can draw or click. One question at a time. */
let asking = Promise.resolve()
const allow = ({ agent, name, args }, { signal }) => asking = asking.catch(() => {}).then(() => new Promise(resolve => {
  if (signal.aborted) return resolve(false)
  const dialog = $('ask')
  dialog.querySelector('p').textContent = `${agent} wants to use ${name}: ${JSON.stringify(args).slice(0, 600)}`
  dialog.returnValue = 'no'
  dialog.onclose = () => resolve(dialog.returnValue === 'yes')
  signal.addEventListener('abort', () => dialog.close('no'), { once: true })
  dialog.showModal()
}))

let supervisor
let hungup = () => {}
const worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' })
worker.onerror = event => say(`The agents stopped: ${event.message ?? 'their program could not be loaded'}`)
const agents = connect(worker, {
  allow,
  draft: () => supervisor.draft(),
  write: ({ name, content }) => supervisor.write(name, content),
  apply: note => supervisor.apply(note),
  hungup: why => hungup(why),
})

async function start() {
  const files = ['main.js', 'draw.js', 'style.css']
  const seed = Object.fromEntries(await Promise.all(files.map(async name => [name, await (await fetch(`seed/${name}`)).text()])))
  const database = token ? 'szczja' : 'szczja-simulated' // made-up answers never join a real conversation
  $('mode').textContent = token ? '' : '(simulated: no model is used)'

  const { recalled } = await agents.call('start', { token, database })
  setInterval(() => agents.tell('beat'), 1000)
  const disorder = openMark(`open:${database}`)

  let ports = 0
  supervisor = new Supervisor({
    store: await browserStore(database), seed,
    stage: frameStage({ parent: $('stage'), page: `${frames}/app/frame.html` }),
    serve(port) {
      const id = ++ports
      agents.tell('interface', { id, port }, [port])
      return () => agents.tell('detach', id)
    },
  })
  await supervisor.boot(disorder.found ? { goBack } : {})
  disorder.settled()
  say([supervisor.notice, recalled.length && `Not sent before the restart: ${recalled.join(' / ')}`].filter(Boolean).join(' '))

  $('talk').onclick = () => { $('talk').disabled = true; talk().catch(error => say(error.message)).finally(() => { $('talk').disabled = false }) }
  $('speak').onclick = () => agents.tell('speak')
  $('hang').onclick = () => agents.tell('hang')
  $('versions').onclick = () => showVersions(supervisor)
  for (const id of ['talk', 'versions']) $(id).disabled = false
}

/**
 * A mark that stands while the page is open and seen. One that is found at the start means that the last
 * page froze or crashed. It is made beforehand, since a frozen page can write nothing, and in some
 * browsers its worker cannot either.
 */
function openMark(name) {
  const found = localStorage.getItem(name) !== null
  let settled = !found // until then the old mark stays, also if the user leaves at the question
  const mark = open => { if (settled) open ? localStorage.setItem(name, '1') : localStorage.removeItem(name) }
  addEventListener('visibilitychange', () => mark(!document.hidden))
  addEventListener('pagehide', () => mark(false))
  addEventListener('pageshow', () => mark(!document.hidden))
  mark(!document.hidden)
  return { found, settled() { settled = true; mark(!document.hidden) } }
}

const goBack = (live, before) => new Promise(resolve => {
  const dialog = $('disorder')
  dialog.querySelector('p').textContent = `The last page did not end in order. The interface "${live.note}" may have frozen it. Start it again, or go back to "${before.note}"?`
  dialog.returnValue = 'again'
  dialog.onclose = () => resolve(dialog.returnValue === 'back')
  dialog.showModal()
})

async function talk() {
  const over = new Promise(resolve => { hungup = resolve })
  // Before the call, which costs money: a question about the microphone may wait for long.
  const sound = token ? await openSound() : null
  try {
    if (sound) await agents.call('talk', { mic: sound.mic, speaker: sound.speaker, latency: sound.latency }, { transfer: [sound.mic, sound.speaker] })
    else await agents.call('talk')
    $('talk').hidden = true
    $('call').hidden = false
    $('speak').hidden = Boolean(token)
    say(`The call ended: ${await over}`)
  } finally {
    sound?.close()
    $('talk').hidden = false
    $('call').hidden = true
  }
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
