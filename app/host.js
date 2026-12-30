// The part of the page no agent edits. It keeps the versions and every answer to "may I?", and shows
// the interface in a frame that can reach neither. The agents and calls are in `worker.js`.
import { supervise } from '../src/app/supervisor.js'
import { frameStage } from '../src/app/frame-stage.js'
import { openSound } from '../src/host/browser-audio.js'
import { browserStore } from '../src/host/browser-store.js'
import { connect } from '../src/host/rpc.js'
import { memoryStore } from '../src/store.js'
import { oneByOne } from '../src/time.js'

const $ = id => document.getElementById(id)
/**
 * Where frames come from. The companion answers to a second name, which is another site to a browser: Firefox
 * then runs the interface in a process of its own, and one that freezes freezes nothing else.
 */
const isCompanion = location.hostname === '127.0.0.1'
/**
 * Addresses that serve this application and nothing else, so what it keeps there is its own. Only there may a
 * user give a key, and not while another site shows this page in a frame, where a click could be led astray.
 */
const isOurs = ['https://szczja.mogy.la'].includes(location.origin) && window.top === window
const KEY = 'openai-key'
const key = isOurs ? sessionStorage.getItem(KEY) ?? localStorage.getItem(KEY) : null
const frame = new URL('frame.html', import.meta.url)
if (isCompanion) frame.hostname = 'localhost'
const say = text => { $('said').textContent = text }

// Kept for a reload of this tab. The interface has another origin and cannot read it. Anywhere but at the
// companion there is nothing to use it with, so the application is simulated.
const token = isCompanion ? new URLSearchParams(location.hash.slice(1)).get('token') ?? sessionStorage.getItem('token') : null
if (token) sessionStorage.setItem('token', token)
history.replaceState(null, '', location.pathname + location.search)

/** Asks in this page, where no version of the interface can draw or click. One question at a time. */
const inTurn = oneByOne()
const ask = (question, yes, no, signal) => inTurn(() => new Promise(resolve => {
  if (signal?.aborted) return resolve(false)
  const dialog = $('ask')
  dialog.querySelector('p').textContent = question
  for (const button of dialog.querySelectorAll('button')) button.textContent = button.value === 'yes' ? yes : no
  dialog.returnValue = 'no'
  dialog.onclose = () => resolve(dialog.returnValue === 'yes')
  signal?.addEventListener('abort', () => dialog.close('no'), { once: true })
  dialog.showModal()
}))

let supervisor
let hungup = () => {}
const worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' })
worker.onerror = event => say(`The agents stopped: ${event.message ?? 'their program could not be loaded'}`)
const agents = connect(worker, {
  // What changes is told by this page. The note is only what the agent says of it.
  allow({ agent, args }, { signal }) {
    const files = supervisor.changes().map(({ name, before, after }) => `${name} ${before === null ? 'is new' : `goes from ${before} to ${after} characters`}`)
    return ask(`${agent} wants to change its interface. It says: "${String(args.note).slice(0, 200)}". ${files.join(', ') || 'No file changes'}.`, 'Allow', 'Do not allow', signal)
  },
  spend: () => ask('szczja has sent many requests to OpenAI, which cost money. They are yours, or those of an interface that an agent changed. Go on?', 'Go on', 'Send no more'),
  draft: () => supervisor.draft(),
  write: ({ name, content }) => supervisor.write(name, content),
  apply: note => supervisor.apply(note),
  hungup: why => hungup(why),
})

async function start() {
  const files = ['main.js', 'draw.js', 'field.js', 'style.css']
  const seed = Object.fromEntries(await Promise.all(files.map(async name => [name, await (await fetch(`seed/${name}`)).text()])))
  // Made-up answers never join a real conversation. At an address that is not ours nothing is kept at all: whatever
  // else is there could read it.
  const isReal = Boolean(token ?? key)
  const database = isReal ? 'szczja' : isCompanion || isOurs ? 'szczja-simulated' : null
  $('mode').textContent = isReal ? '' : `(simulated: no model is used${database ? '' : ', and nothing is kept'})`

  const { recalled } = await agents.call('start', { token, key, database })
  setInterval(() => agents.tell('beat'), 1000)
  const disorder = database ? openMark(`open:${database}`) : { found: false, settled() {} }

  let ports = 0
  supervisor = await supervise({
    store: database ? await browserStore(database) : memoryStore(), seed,
    stage: frameStage({ parent: $('stage'), page: frame.href }),
    serve(port) {
      const id = ++ports
      agents.tell('interface', { id, port }, [port])
      return () => agents.tell('detach', id)
    },
    ...disorder.found && {
      goBack: (live, before) => ask(`The last page did not end in order. The interface "${live.note}" may have frozen it. Start it again, or go back to "${before.note}"?`, 'Go back', 'Start it again'),
    },
  })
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

/** Asks for a key in this page, which no version of the interface can draw or read, tries it and starts again with it. */
function account() {
  const dialog = $('key')
  const [form, problem] = [dialog.querySelector('form'), dialog.querySelector('[role=alert]')]
  const keep = (value, remember) => {
    for (const storage of [sessionStorage, localStorage]) storage.removeItem(KEY)
    if (value) (remember ? localStorage : sessionStorage).setItem(KEY, value)
    location.reload()
  }
  $('account').textContent = key ? 'Your key' : 'Use your key'
  $('account').hidden = false
  $('account').onclick = () => { problem.textContent = ''; dialog.showModal() }
  let attempt = 0
  dialog.onclose = () => { attempt++; $('secret').value = '' } // and what is being tried is not kept
  form.querySelector('[value=close]').onclick = () => dialog.close()
  form.querySelector('[value=forget]').hidden = !key
  form.querySelector('[value=forget]').onclick = () => { attempt++; keep(null) }
  form.onsubmit = async event => {
    event.preventDefault()
    const [value, remember, mine] = [$('secret').value.trim(), $('remember').checked, ++attempt]
    problem.textContent = ''
    try {
      await agents.call('check', { key: value })
      if (mine === attempt && dialog.open) keep(value, remember) // it is told late that it was closed
    } catch (error) { if (mine === attempt) problem.textContent = error.message }
  }
}
if (isOurs) account()

async function talk() {
  const over = new Promise(resolve => { hungup = resolve })
  // Before the call, which costs money: a question about the microphone may wait for long.
  const sound = token ?? key ? await openSound() : null
  try {
    if (sound) await agents.call('talk', { mic: sound.mic, speaker: sound.speaker, latency: sound.latency }, { transfer: [sound.mic, sound.speaker] })
    else await agents.call('talk')
    $('talk').hidden = true
    $('call').hidden = false
    $('speak').hidden = Boolean(token ?? key)
    say(`The call ended: ${await over}`)
  } finally {
    sound?.close()
    $('talk').hidden = false
    $('call').hidden = true
  }
}

function showVersions(supervisor) {
  const list = $('history').querySelector('ol')
  list.replaceChildren(...supervisor.versions().map(({ id, note, time, live }) => {
    const item = document.createElement('li')
    const button = Object.assign(document.createElement('button'), { textContent: live ? 'Running' : 'Go back to this', disabled: live })
    button.onclick = () => supervisor.restore(id).then(() => showVersions(supervisor), error => say(error.message))
    item.append(`${note}, ${new Date(time).toLocaleString()} `, button)
    return item
  }))
  if (!$('history').open) $('history').showModal()
}

start().catch(error => { console.error(error); say(error.message) })
