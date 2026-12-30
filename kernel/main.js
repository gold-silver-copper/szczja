// The part the agent does not edit: it boots the agent's page, tests its
// changes before they go live, keeps versions, and holds the credentials.
import * as store from './store.js'
import { createAccounts } from './accounts.js'
import { playModel, rehearse, sleep } from './rehearsal.js'
import { focusAgent, signInPanel, toast, versionsPanel, welcome } from './panels.js'

const START_MS = 10000
const ANSWER_MS = 4000
const SETTLE_MS = 400
const EXAMPLE_MS = 10000
const stage = document.getElementById('stage')
const statusLine = document.getElementById('status')
const frames = new Set()
/** Passes a change on to the agent's page, as an ordinary event. */
const tell = name => { for (const { el } of frames) el.contentWindow.dispatchEvent(new Event(name)) }

/** Where `wanted` is in `text` but for its white space, exactly as it stands there. Nothing if it is not there once. */
function nearly(text, wanted) {
  const words = wanted.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const found = [...text.matchAll(new RegExp(words.join('\\s+'), 'g'))]
  return found.length === 1 ? found[0][0] : undefined
}

let accounts
let tested = null // the copy that last passed
let notice = null
let undone = false // the version that was just applied did not stay

const frameOf = win => [...frames].find(frame => frame.el.contentWindow === win)

window.szczja = {
  connect(win) {
    const frame = frameOf(win)
    if (!frame) throw new Error('Not a frame of this page')
    return api(frame)
  },
  report(win, message) {
    const frame = frameOf(win)
    if (!frame) return
    frame.errors.push(message)
    frame.fail()
  },
}

const placeOf = ({ hash }) => decodeURIComponent(hash.slice(1))

function api(frame) {
  const probe = frame.mode === 'probe'
  const draft = probe ? 'test' : 'work'
  const readOnly = () => { if (probe) throw new Error('This is a test start; nothing may be changed from it') }
  return {
    mode: frame.mode,
    /** Call once the interface is up. A version that never does is rejected. */
    ready: () => frame.markReady(),
    /** Resolves once the user sees this page. A new version is first watched for a moment. */
    shown: frame.shown,
    /** What the kernel has to tell the agent, once. */
    takeNotice() { if (probe) return null; const text = notice; notice = null; return text },
    /** Whether the version that was applied last did not stay, which the notice explains. */
    wasUndone: () => !probe && undone,
    fs: {
      list: async () => [...(await store.tree(draft)).keys()].sort(),
      async read(path) {
        const text = (await store.tree(draft)).get(store.normalise(path))
        if (text === undefined) throw new Error(`No such file: ${path}`)
        return text
      },
      async write(path, text) {
        readOnly()
        if (typeof text !== 'string') throw new Error('Files hold text. Put binary data in a data: URL.')
        const name = store.normalise(path)
        await store.updateWork(tree => { tree.set(name, text) })
      },
      /** Replaces a piece of a file and returns its line. `before` must occur once, or nothing is changed. */
      async edit(path, before, next) {
        readOnly()
        const name = store.normalise(path)
        return store.updateWork(tree => {
          const text = tree.get(name)
          if (text === undefined) throw new Error(`No such file: ${path}`)
          if (typeof before !== 'string' || typeof next !== 'string') throw new Error('fs.edit(path, old, new) needs two texts.')
          let count = 0
          for (let at = before ? text.indexOf(before) : -1; at >= 0; at = text.indexOf(before, at + 1)) count++
          const near = !count && before.trim() && nearly(text, before)
          if (count !== 1) throw new Error(`That text occurs ${count} times in ${path}, not once. Nothing was changed.${near ? ` It differs only in its white space from this, which you can copy:\n${near}` : ''}`)
          tree.set(name, text.replace(before, () => next))
          return text.slice(0, text.indexOf(before)).split('\n').length
        })
      },
      async remove(path) {
        readOnly()
        const name = store.normalise(path)
        if (!await store.updateWork(tree => tree.delete(name))) throw new Error(`No such file: ${path}`)
      },
      /** What is not live yet. For a page that is being tested nothing is: it runs as if it were. */
      changed: async () => probe ? [] : store.changes(await store.tree('live'), await store.tree('work')),
      async revert() { readOnly(); await store.replaceWork(await store.tree('live')) },
    },
    kv: {
      // What a page that is being tested keeps is gone with it, but it finds it again meanwhile.
      get: async key => frame.kept.has(key) ? structuredClone(frame.kept.get(key)) : store.get('app:' + key),
      set: async (key, value) => { probe ? frame.kept.set(key, structuredClone(value)) : await store.set('app:' + key, value) },
      delete: async key => { probe ? frame.kept.set(key, undefined) : await store.remove('app:' + key) },
    },
    llm: probe ? frame.play.llm : {
      status: accounts.status,
      models: accounts.models,
      choose: accounts.choose,
      request: accounts.request,
    },
    /** The part of the page address after #, which names the open chat. A page that is being tested has one of its own. */
    route: {
      get: () => probe ? frame.place : placeOf(location),
      push(id) { if (probe) frame.place = id; else history.pushState(null, '', '#' + encodeURIComponent(id)) },
      href: id => `${location.pathname}${location.search}#${encodeURIComponent(id)}`,
      title(text) { if (!probe) document.title = text ? `${text} - szczja` : 'szczja' },
    },
    versions: () => { readOnly(); return versionsPanel(panelActions) },
    signIn: () => { readOnly(); return signInPanel(accounts) },
    /** Starts the edited code out of sight. Returns null, or what went wrong. `example` gets its window, and throws if something is not as it should be. */
    async check(example) { readOnly(); return check(undefined, example) },
    /** Runs exactly the code that `check` passed, as a new version, if it is what `expected` says: the text of each changed file. Replaces the calling page. */
    async commit(label, expected) {
      readOnly()
      if (!tested) throw new Error('Nothing has passed a test. Call check first.')
      undone = false
      await store.promote(String(label || 'Untitled change').slice(0, 120), tested, expected)
      tested = null
      await boot(true)
    },
  }
}

/** Opens the page of a tree: `test`, or the number of a version, which no other tab can change while it loads. */
function openFrame(mode, tree) {
  const el = document.createElement('iframe')
  el.title = mode === 'probe' ? 'Test start' : 'Agent'
  el.className = 'waiting'
  const frame = { el, mode, errors: [], kept: new Map(), place: placeOf(location), play: mode === 'probe' ? playModel(accounts.status()) : null }
  frame.ready = new Promise(resolve => { frame.markReady = () => resolve(true) })
  frame.failed = new Promise(resolve => { frame.fail = resolve })
  frame.shown = new Promise(resolve => { frame.markShown = resolve })
  el.src = `./vfs/${tree}/app/index.html`
  frames.add(frame)
  stage.append(el)
  return frame
}

/** Whether it got ready in time. One that reports an error gets only `grace` more. */
const starts = (frame, grace) => Promise.race([frame.ready, frame.failed.then(() => sleep(grace)), sleep(START_MS)])

function closeFrame(frame) {
  frames.delete(frame)
  frame.el.remove()
}

/** The bar takes the colours of the page below it. */
function tint({ el }) {
  const { body, documentElement } = el.contentDocument
  const styles = [body, documentElement].map(node => el.contentWindow.getComputedStyle(node))
  const page = styles.find(({ backgroundColor }) => !/^(transparent|rgba\(.*, 0\))$/.test(backgroundColor))
  const bar = document.querySelector('nav')
  bar.style.background = page?.backgroundColor ?? ''
  for (const name of ['--grey', '--text']) page ? bar.style.setProperty(name, styles[0].color) : bar.style.removeProperty(name)
}
matchMedia('(prefers-color-scheme: dark)').onchange = () => { for (const frame of frames) if (frame.mode === 'live') tint(frame) }

function show(frame) {
  for (const other of [...frames]) if (other !== frame) closeFrame(other)
  frame.el.className = ''
  frame.markShown()
  tint(frame)
  statusLine.hidden = true
  // A frame cannot take the focus while it is hidden, so what the agent asked for at start was lost.
  if (!document.querySelector('dialog')) focusAgent()
}

// Stays behind if a test start freezes the page, which nothing on the page can survive. The lock of that name goes
// with the page, so a mark without its lock is one that was left. It also keeps two tabs from testing at once.
const TESTING = 'szczja.testing'

/** Brings a page that is being tested to its start page, and keeps its links to itself: they are meant for this window. */
async function bringHome(frame) {
  const page = frame.el.contentWindow
  const go = place => { frame.place = place; page.dispatchEvent(new Event('hashchange')) }
  page.addEventListener('click', event => {
    const link = event.composedPath().find(({ localName, href }) => localName === 'a' && href)
    if (!link || link.pathname === page.location.pathname) return
    event.preventDefault()
    if (link.pathname === location.pathname && link.origin === location.origin) go(placeOf(link))
  }, true)
  await sleep(SETTLE_MS) // its answer is shown a moment before it is saved
  go('')
  await sleep(SETTLE_MS)
}

/** Tests the draft, or `tree`, and then lets `example` use it. Returns null, or what went wrong. */
const check = (tree, example) => navigator.locks.request(TESTING, async () => {
  tested = null
  const trial = await store.freeze(tree)
  if (!trial.files.has('app/index.html')) return 'app/index.html is missing'
  try { localStorage.setItem(TESTING, tree ? 'import' : 'draft') } catch {} // it may be full
  const frame = openFrame('probe', 'test')
  try {
    const started = await starts(frame, 300)
    if (started) await sleep(SETTLE_MS)
    if (frame.errors.length) return frame.errors.join('\n')
    if (!started) return `The page did not call kernel.ready() within ${START_MS / 1000} seconds`
    const deaf = await rehearse(frame, ANSWER_MS)
    if (frame.errors.length || deaf) return ['In the rehearsal:', ...frame.errors, deaf].filter(Boolean).join('\n')
    if (example) {
      await bringHome(frame)
      const wrong = await Promise.race([
        (async () => {
          await example(frame.el.contentWindow)
          await sleep(SETTLE_MS) // what it set off may fail a moment later
        })().then(() => null, error => error?.message || String(error || 'It threw something without a message.')),
        sleep(EXAMPLE_MS).then(() => `It took longer than ${EXAMPLE_MS / 1000} seconds. It gets a window, and cannot use fs or apply.`),
      ])
      if (frame.errors.length || wrong !== null) return ['It starts and answers, but your example did not work:', wrong, ...frame.errors].filter(Boolean).join('\n')
    }
    tested = trial
    return null
  } finally { closeFrame(frame); localStorage.removeItem(TESTING) }
})

const UNDONE = 'szczja.undone' // the notice, for the page after this one
let boots = 0

/** Starts what is live. A version that is new also has to do without an error for a moment. */
async function boot(isNew = false) {
  const mine = ++boots // the user may pick a version while broken ones are still being tried
  const head = await store.get('head')
  let reason = 'its files are gone'
  if (store.sound(await store.tree('live'))) {
    // A service worker of before may not know versions by their number, and must not make them look broken.
    const isServed = await fetch(`./vfs/${head}/app/index.html`).then(({ ok }) => ok, () => false)
    if (mine !== boots) return
    const frame = openFrame('live', isServed ? head : 'live')
    const started = await starts(frame, 3000)
    const page = frame.el.contentDocument
    if (started && isNew) await sleep(SETTLE_MS)
    if (mine !== boots) return closeFrame(frame)
    const isGone = !page?.body || !frame.el.isConnected || frame.el.contentDocument !== page // it may have gone elsewhere
    if (started && !isGone && !(isNew && frame.errors.length)) return show(frame)
    reason = frame.errors.join('\n') || (isGone && started ? 'it removed itself, or the page around it' : '') || `it did not start within ${START_MS / 1000} seconds`
    closeFrame(frame)
  }
  if (mine !== boots) return
  const step = await store.stepBack(head)
  undone = isNew
  if (step?.isLate) { // another tab put something else live meanwhile
    if (isNew) notice = `The version you applied failed to start, and another one is live now. The reason: ${reason}`
    return boot()
  }
  if (!step) {
    say('The agent did not start. Open Versions to restore or reset it.')
    return versionsPanel(panelActions, reason)
  }
  notice = `The version "${step.from}" failed to start and was rolled back to "${step.to}". The reason: ${reason}\nThe failed code is still in the work tree; fix it or call kernel.fs.revert().`
  if (!stage.isConnected) { // there is nowhere left to start anything, so this page has to begin again
    if (isNew) sessionStorage.setItem(UNDONE, notice)
    return location.reload()
  }
  toast(`“${step.from}” failed to start. Went back to “${step.to}”.`)
  return boot()
}

function say(text) {
  statusLine.hidden = false
  statusLine.textContent = text
}

async function latestSeed() {
  const load = async path => {
    const response = await fetch(`./seed/${path}`)
    if (!response.ok) throw new Error(`Could not download ${path} (${response.status})`)
    return response
  }
  const paths = await (await load('manifest.json')).json()
  return new Map(await Promise.all(paths.map(async path => [path, await (await load(path)).text()])))
}

/** Puts something else live, on a fresh page: a broken version may have harmed this one. */
async function replace(change) {
  boots++
  await change()
  localStorage.removeItem(TESTING)
  location.reload()
}

const panelActions = {
  restore: id => replace(() => store.restore(id)),
  reset: () => replace(async () => store.plant('Reset to original', await latestSeed())),
  async install(label, tree) {
    const problem = await check(tree)
    if (problem) throw new Error(`It did not pass the test start: ${problem}`)
    await replace(() => store.promote(label, tested))
  },
  /** The last way out: like a first visit. */
  erase: () => replace(async () => {
    for (const frame of [...frames]) closeFrame(frame)
    await store.erase()
    for (const name of Object.keys(localStorage)) if (name.startsWith('szczja.')) localStorage.removeItem(name)
    history.replaceState(null, '', location.pathname)
  }),
}

/** Site updates reach people who changed nothing; everyone else can reset to get them. */
async function followSite() {
  const [old, live, work] = await Promise.all(['seed', 'live', 'work'].map(store.tree))
  if (store.changes(old, live).length || store.changes(old, work).length) return
  const next = await latestSeed()
  if (store.changes(old, next).length) await store.plant('Site update', next, work)
}

async function controlPage() {
  if (!navigator.serviceWorker || !window.indexedDB) throw new Error('This browser window does not support service workers. Private windows often turn them off.')
  const registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
  await registration.update().catch(() => {}) // we may be offline
  // After an update of the site, the old worker would not know what this page asks for.
  const next = registration.installing ?? registration.waiting
  if (next) await Promise.race([new Promise(resolve => {
    const look = () => { if (/activated|redundant/.test(next.state)) resolve() }
    next.addEventListener('statechange', look)
    look()
  }), sleep(5000)])
  const { active } = await navigator.serviceWorker.ready
  if (navigator.serviceWorker.controller === active) return
  // First visit, an update, or a forced reload.
  const controlled = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
  active.postMessage('claim')
  await Promise.race([controlled, sleep(5000)])
}

addEventListener('hashchange', () => tell('hashchange'))

function showAccount() {
  const { signedIn, provider, label } = accounts.status()
  document.getElementById('account').textContent = !signedIn ? 'Sign in' : provider === 'chatgpt' ? 'Using ChatGPT plan' : label
  document.getElementById('usage').hidden = provider !== 'chatgpt'
  tell('account')
}

async function start() {
  await controlPage()
  accounts = await createAccounts(showAccount)
  document.getElementById('account').onclick = () => signInPanel(accounts)
  document.getElementById('history').onclick = () => versionsPanel(panelActions)
  for (const id of ['account', 'history']) document.getElementById(id).disabled = false // a click before this would be lost
  await accounts.finishOpenRouter().catch(error => toast(error.message))
  showAccount()
  // The way back in when a version freezes the page or ruins the database: nothing is opened until you say so.
  if (new URLSearchParams(location.search).has('safe')) {
    history.replaceState(null, '', location.pathname + location.hash)
    say('The agent is not running. Restore a version, or reload to start the current one.')
    return versionsPanel(panelActions)
  }
  if (!await store.tree('live')) await store.plant('Original', await latestSeed())
  const wasLeft = await navigator.locks.request(TESTING, { ifAvailable: true }, lock => {
    const isMarked = lock && localStorage.getItem(TESTING)
    if (lock) localStorage.removeItem(TESTING)
    return isMarked
  })
  if (wasLeft) {
    notice = wasLeft === 'import' ? 'The user imported a version, and its test start never finished: it froze the page, or the page was closed. It did not go live. Your draft has nothing to do with it.'
      : 'The last test start never finished: the changed code froze the page, or the page was closed. It did not go live, and is still in the work tree. Look for an endless loop before you apply it again, or call kernel.fs.revert().'
    toast(`The last ${wasLeft === 'import' ? 'import' : 'change'} never finished its test, so it did not go live.`)
  }
  const left = sessionStorage.getItem(UNDONE)
  sessionStorage.removeItem(UNDONE)
  if (left) { notice = left; undone = true }
  await boot()
  if (accounts.event?.kind === 'new') welcome()
  else if (accounts.event?.kind === 'error') signInPanel(accounts, accounts.event.message)
  followSite().catch(error => console.warn('No site update:', error))
}

start().catch(error => {
  console.error(error)
  say(error.message)
  if (accounts) versionsPanel(panelActions, error.message)
})
