import { notLive, run } from './agent.js'
import { dress } from './cloth.js'
import { contextSize } from './compact.js'
import { cutName } from './name.js'
import { systemPrompt } from './prompt.js'
import { js, look, takeBack } from './tool.js'
import { createView, element } from './view.js'

const kernel = parent.szczja.connect(window)
const real = kernel.mode !== 'probe'
const $ = id => document.getElementById(id)
const input = $('input')
const view = createView($('log'))

let chat
let running = null
let isLeaving = false // you applied a version by hand, and it is about to replace this page
let model = null // the chosen one

// --- chats: each has its own address, and the address without one is the start page

const newChat = () => ({ id: crypto.randomUUID(), title: '', transcript: [], queue: [], resume: false })
/** Without what a broken version of me may have put in the list. */
const chats = async () => [await kernel.kv.get('chats')].flat().filter(one => typeof one?.id === 'string')

async function openChat() {
  const id = kernel.route.get()
  if (chat && id === chat.id) return
  running?.abort()
  const found = (id && await kernel.kv.get('chat:' + id)) || newChat()
  if (id !== kernel.route.get()) return // another chat was opened meanwhile
  chat = found
  try { await draw() } catch (error) {
    chat = newChat()
    await draw()
    note(`That chat cannot be shown: ${error.message}`, 'error')
  }
}

async function save(saved) {
  if (!saved.transcript.length) return // a new chat is saved with its first message, which names it
  const first = saved.transcript.find(({ text }) => !text.startsWith('[kernel]'))?.text ?? ''
  saved.title ||= (first.startsWith('! ') ? first.split('\n')[0] : first).slice(0, 200) // of your own JavaScript, not what it returned
  await kernel.kv.set('chat:' + saved.id, saved)
  if (real) others.postMessage(saved.id)
  const index = await chats()
  if (index[0]?.id !== saved.id) await kernel.kv.set('chats', [{ id: saved.id, title: saved.title }, ...index.filter(({ id }) => id !== saved.id)])
  if (saved !== chat) return
  if (kernel.route.get() !== saved.id) kernel.route.push(saved.id)
  showPlace()
}

// Other tabs may have the same chat open. An idle one follows along, and only one at a time may work on it.
const others = new BroadcastChannel('szczja')
const lockOf = one => `szczja:${kernel.mode}:${one.id}` // a test start opens the chat that is waiting for it
others.onmessage = async ({ data: id }) => {
  const found = id === chat?.id && !running && await kernel.kv.get('chat:' + id)
  if (!found || id !== chat.id || running) return
  chat = found
  await draw()
}

// --- the page

function showPlace() {
  const started = chat.transcript.length > 0
  document.body.classList.toggle('home', !started)
  kernel.route.title(started ? (running || chat.resume ? '● ' : '') + chat.title : '')
  const full = contextSize(chat.transcript) / model?.context
  $('context').textContent = full > .1 ? `${Math.round(full * 100)}% full` : ''
}

async function draw() {
  dress(chat.id).catch(() => {}) // it is only the dress
  view.clear()
  chat.transcript.forEach(view.entry) // at once: an entry that comes in between would be drawn twice
  showPlace()
  $('chats').replaceChildren(...(await chats()).map(({ id, title }) => element('li', {}, element('a', { href: kernel.route.href(id), target: '_top', textContent: title }))))
  document.scrollingElement.scrollTop = chat.transcript.length ? document.scrollingElement.scrollHeight : 0
}

function follow(change) {
  const page = document.scrollingElement
  const atEnd = page.scrollHeight - page.scrollTop - page.clientHeight < 120
  change()
  if (atEnd) page.scrollTop = page.scrollHeight
}

const note = (text, className = 'note') => follow(() => view.add(element('p', { role: className === 'error' ? 'alert' : 'status', className, textContent: text })))
/** For the js tool: puts live content, unlike an answer, in the chat. */
const show = content => follow(() => view.add(element('figure', {}, typeof content === 'string' ? document.createRange().createContextualFragment(content) : content)))

async function showModels() {
  const { models = [], selected = null, effort } = kernel.llm.status().signedIn ? await kernel.llm.models().catch(error => { if (real) note(error.message, 'error'); return {} }) : {}
  model = selected
  const fill = (select, options) => { select.replaceChildren(...options); select.hidden = !options.length }
  fill($('models'), selected ? models.map(({ id, label }) => new Option(label, id, false, id === selected.id)) : [])
  fill($('efforts'), (selected?.efforts ?? []).map(level => new Option(level, level, false, level === effort)))
  showPlace()
}

// --- running

const DOING = { waiting: 'Waiting for the model', thinking: 'Thinking', writing: 'Writing', coding: 'Writing code', working: 'Running' }

/** Adds what was said to the chat, with the `files` it put live, if any. */
async function record(text, files) {
  const entry = { role: 'user', text, ...files && { files } }
  chat.transcript.push(entry)
  follow(() => view.entry(entry))
  await save(chat)
}

async function go() {
  const [mine, began, controller] = [chat, performance.now(), new AbortController()]
  const { signal } = running = controller
  const here = work => (...args) => { if (chat === mine) work(...args) }
  const recorded = Promise.all(mine.queue.splice(0).map(text => record(text))) // now, so that you see it even if the model cannot be reached
  let doing
  const tell = () => { $('status').textContent = `${doing} ${Math.round((performance.now() - began) / 1000)}s${mine.queue.length ? ` · ${mine.queue.length} queued` : ''}` }
  const state = here((name, detail = '') => { document.body.dataset.state = name; doing = `${DOING[name]} ${detail}`; tell() })
  state('waiting')
  const clock = setInterval(here(tell), 500)
  try {
    await recorded
    const { selected, effort } = await kernel.llm.models()
    if (!selected) throw new Error('This account has no usable models.')
    const told = await look(kernel.fs) // first, so that what comes between is noticed
    const changed = await kernel.fs.changed()
    await navigator.locks.request(lockOf(mine), { signal }, async () => run({
      chat: mine, llm: kernel.llm, model: selected.id, effort, window: selected.context, signal,
      system: systemPrompt(await kernel.fs.list(), changed), tools: [js], context: { kernel, show, told }, save: () => save(mine),
      on: {
        state,
        thinking: here(delta => follow(() => view.thinking(delta))),
        writing: here(delta => view.writing(delta, follow)),
        running: here(view.running),
        redraw: here(draw),
        entry: here(entry => follow(() => view.entry(entry))),
      },
    }))
  } catch (error) { if (!signal.aborted) here(note)(error.message, 'error') } finally {
    clearInterval(clock)
    if (running === controller) { running = null; delete document.body.dataset.state; showPlace() }
  }
}

/** "! code" runs JavaScript yourself. The model sees it with your next message. */
async function runMine(source) {
  const code = /^(return|const|let|for|if|throw)\b|;|\n/.test(source) ? source : `return (${source}\n)`
  const { text, after, files } = await js.run({ code }, { kernel, show, refuse: running && 'The agent is at work. Apply once it is done.' })
  if (running) { // it may have begun meanwhile
    chat.queue.push(`! ${source}\n${takeBack(text)}`) // never between a step and its result
    if (after) note('Nothing was applied, because the agent is at work.', 'error')
    if (chat.resume || isLeaving) await save(chat)
    return
  }
  await record(`! ${source}\n${text}`, files)
  if (!after) return
  running = new AbortController() // nothing else may begin in a page that is about to go
  isLeaving = true
  try { await after() } catch (error) {
    running = null
    isLeaving = chat.resume = false
    notLive(chat)
    await draw()
    await record(`[kernel] The new version did not go live: ${error.message}`)
    if (chat.queue.length) await go()
  }
}

async function submit(text) {
  const back = () => { input.value = text }
  if (!text.trim()) return
  if (!running && (await navigator.locks.query()).held.some(({ name }) => name === lockOf(chat))) { back(); return note('This chat is busy in another tab.') }
  if (text.startsWith('!')) return runMine(text.slice(1).trim())
  if (!kernel.llm.status().signedIn) { back(); return kernel.signIn() }
  chat.queue.push(text)
  if (!running) await go()
  else if (chat.resume || isLeaving) { chat.resume = true; await save(chat) } // the next version of this page is on its way, and takes it over
}

/** Stops, and gives back the messages that were still waiting. */
function stop() {
  if (!running) return
  running.abort()
  const mine = chat.queue.filter(text => !text.startsWith('! '))
  chat.queue = chat.queue.filter(text => text.startsWith('! '))
  input.value = [...mine, input.value].filter(Boolean).join('\n')
  keepDraft()
  if (chat.resume) { chat.resume = false; save(chat) } // or the next version would go on
}

// --- the message box. What you have not sent yet survives a reload and a new version.

const keepDraft = () => { if (real) sessionStorage.setItem('szczja.draft', input.value) }
if (real) input.value = sessionStorage.getItem('szczja.draft') ?? ''
input.oninput = keepDraft

$('composer').onsubmit = event => {
  event.preventDefault()
  const text = input.value
  input.value = ''
  keepDraft()
  submit(text)
}
input.onkeydown = event => {
  if (event.isComposing) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('composer').requestSubmit() }
  if (event.key === 'ArrowUp' && !input.value) { event.preventDefault(); input.value = chat.transcript.findLast(({ role, text }) => role === 'user' && !text.startsWith('[kernel] '))?.text ?? '' }
}
$('stop').onclick = stop
addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing) stop() })
$('models').onchange = () => { kernel.llm.choose({ model: $('models').value }); showModels() }
$('efforts').onchange = () => kernel.llm.choose({ effort: $('efforts').value })

// --- start

addEventListener('hashchange', async () => { await openChat(); input.focus() })
addEventListener('account', showModels)
await openChat()
showModels()
const notice = kernel.takeNotice()
if (kernel.wasUndone()) { notLive(chat); await save(chat); await draw() }
cutName($('name'))
kernel.ready()

if (real) {
  if (notice) chat.queue.push(`[kernel] ${notice}`)
  kernel.shown.then(async () => {
    const saved = await kernel.kv.get('chat:' + chat.id)
    if (!saved || running) return
    // What you sent or stopped in the old version while this one was started.
    chat.queue = [...notice ? [`[kernel] ${notice}`] : [], ...saved.queue]
    chat.resume = saved.resume
    if (!input.value) input.value = sessionStorage.getItem('szczja.draft') ?? ''
    if (chat.resume) go()
    else showPlace()
  })
}
