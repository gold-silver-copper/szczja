// The one tool: JavaScript in this page. Everything else is a function it can call.
const LIMIT = 30000
const MOST_MS = 600000
const clip = (text, most) => text.length > most ? `${text.slice(0, most)}\n… cut, ${text.length - most} more characters. Return less at once.` : text
const AsyncFunction = (async () => {}).constructor

/** Models put a fence round their code although nobody asked. */
const unfenced = code => /^\s*```\w*\n([^]*?)\n?```\s*$/.exec(code)?.[1] ?? code

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Runs what a step asks of its files one after the other, also if the code does not wait for it. `rest` resolves once
 * all of it is over, and rejects with what failed meanwhile and nobody caught. `close` gives up on the rest of it.
 */
function inOrder() {
  let last = Promise.resolve()
  let isClosed = false
  const missed = new Map()
  const failed = ({ promise, reason }) => { missed.set(promise, reason) }
  const caught = ({ promise }) => { missed.delete(promise) }
  addEventListener('unhandledrejection', failed)
  addEventListener('rejectionhandled', caught)
  return {
    wrap: work => (...given) => {
      const run = last.then(() => work(...given))
      last = run.then(() => {}, () => {})
      return run.then(value => value) // a promise of its own, so that one nobody waits for is noticed
    },
    async rest() {
      for (let now; now !== last && !isClosed;) { await (now = last); await sleep(20) } // code that goes on may ask for more
      for (const reason of missed.values()) throw reason
    },
    close() {
      isClosed = true
      removeEventListener('unhandledrejection', failed)
      removeEventListener('rejectionhandled', caught)
    },
  }
}

const json = value => { try { return JSON.stringify(value, null, 1) ?? String(value) } catch { return String(value) } }

/** Text for the model. Errors of the kernel are from another window, so `instanceof Error` does not know them. */
function print(value) {
  if (typeof value === 'string') return value
  if (/Error|DOMException/.test(Object.prototype.toString.call(value))) return value.stack?.includes(value.message) ? value.stack : `${value}\n${value.stack ?? ''}` // Firefox leaves the message out
  // Several files at once: as they are, because in JSON no line of them could be copied for an edit.
  if ((value?.constructor === Object || Array.isArray(value)) && Object.values(value).some(part => typeof part === 'string' && part.includes('\n'))) {
    return Object.entries(value).map(([key, part]) => `--- ${key}\n${typeof part === 'string' ? part : json(part)}`).join('\n')
  }
  return json(value)
}

const LIVE = 'Passed the test and went live.'
/** What a step said, once it is known that its version did not go live after all. */
export const takeBack = text => text.replace(LIVE, 'Passed the test, but did not go live.')

/** The name the kernel gives a file. */
const nameOf = path => String(path).split('/').filter(part => part && part !== '.').join('/')

/** The text of every file of the draft, by its name. */
export const look = async ({ list, read }) => new Map(await Promise.all((await list()).map(async name => [name, await read(name).catch(() => undefined)])))

export const js = {
  name: 'js',
  description: `Run JavaScript in your page: the body of an async function. You get what it returns and logs. In scope, all async:
fs.list(), fs.read(path), fs.write(path, text), fs.remove(path), fs.changed(), fs.revert(): a draft of your files. Nothing runs until apply.
fs.edit(path, old, new): replaces a piece of a file. old must be copied exactly and occur once.
apply(note, example): starts the draft out of sight and tests it. If it fails you get the reason and nothing changes. If it passes, it replaces this page and the chat goes on there. Call it last.
example may be left out. It is a function that gets the window of that draft. It has answered a message and is back at its start page, where its chats are listed and a click opens one. What it saves is thrown away. Do there what the user will do with the new thing and return true if it works. Anything else is shown to you, and nothing goes live: async ({ document }) => { document.querySelector('#new').click(); return document.body.innerText.includes('…') }
show(nodeOrHtml): puts something live in the chat.
Everything else a web page can do is yours too: fetch, the DOM, imports from a CDN, WebGPU, audio, workers.
Return only what you need: files can be long. Look, change, check and apply in separate steps. To check, read again what you changed; an example for apply tries it as well. If any of a step fails, nothing goes live, and what it changed so far stays in the draft.`,
  parameters: {
    type: 'object', additionalProperties: false, required: ['note', 'code'],
    properties: { note: { type: 'string', description: 'What this step does, in a few words' }, code: { type: 'string' } },
  },
  /**
   * `refuse` is why nothing may be applied now, if so. `told` has each file as the model last knew it, see `look`,
   * and `touch` hears of each one it is about to change. `most` is how many characters to return. `files` are what `after`
   * puts live.
   */
  async run({ code }, { kernel, show, signal, refuse, told, touch, most = LIMIT }) {
    if (typeof code !== 'string' || !code.trim()) return { text: 'There was no code, so nothing ran. Send { "note": "what this does", "code": "the JavaScript" }.', error: true }
    const lines = []
    const problems = []
    let after // what puts the applied draft in place of this page, once the step is over
    let files = []
    let did = [] // what it changed, to be told
    let isOver = false
    const news = new Map() // files as this step shows them, which the model knows once it is over
    const foreign = new Set() // files that somebody else changed since the model knew them
    const { wrap, rest, close } = inOrder()
    const { list, read, changed, write, edit, remove, revert } = kernel.fs
    const textOf = name => read(name).catch(() => undefined)
    const changing = (work, say) => wrap(async (...given) => {
      signal?.throwIfAborted() // code cannot be stopped, but what it still does to the files can
      const name = say && nameOf(given[0])
      if (say) await touch?.(name) // first, or a stop in between would forget it
      if (say && told && !isOver && await textOf(name) !== told.get(name)) {
        foreign.add(name)
        if (work === write && !news.has(name)) throw new Error(`Somebody else changed ${name} since you read it, perhaps from another chat. Nothing was written. Read it again first.`)
      }
      const value = await work(...given)
      after = undefined // what was tested is not what is there now
      if (say) did.push(say(value, ...given))
      else did = []
      if (told && !isOver) { // what comes later is a surprise to the model too
        if (say) { told.set(name, await textOf(name)); news.delete(name) }
        else { told.clear(); news.clear(); foreign.clear(); for (const [name, text] of await look(kernel.fs)) told.set(name, text) }
      }
      return value
    })
    const fs = {
      list: wrap(list), changed: wrap(changed),
      read: wrap(async path => { const text = await read(path); news.set(nameOf(path), text); return text }), revert: changing(revert),
      write: changing(write, (_, path, text) => `${path} (written, ${text.length} characters)`),
      edit: changing(edit, (line, path) => `${path} (line ${line})`),
      remove: changing(remove, (_, path) => `${path} (removed)`),
    }
    const apply = wrap(async (note, example) => {
      if (isOver) throw new Error('This step is over, so nothing was applied.')
      if (refuse) throw new Error(`${refuse} Nothing was applied.`)
      const now = await look(kernel.fs)
      const names = await changed()
      if (!names.length) throw new Error('Nothing has changed, so there is nothing to apply.')
      if (told) for (const name of new Set([...now.keys(), ...told.keys()])) if (now.get(name) !== told.get(name)) { foreign.add(name); news.set(name, now.get(name)) }
      if (foreign.size) throw new Error('Nothing was applied, because somebody else changed the draft too.')
      const problem = await kernel.check(example && (async window => {
        const value = await example(window)
        if (value !== true) throw new Error(`It returned this, and not true:\n${clip(print(value), 4000)}`)
      }))
      if (problem) throw new Error(`Rejected. The running version is untouched. The test said:\n${problem}`)
      after = () => kernel.commit(note, new Map(names.map(name => [name, now.get(name)])))
      files = names
    })
    const log = (...parts) => lines.push(parts.map(print).join(' '))
    const quiet = { ...console, log, info: log, warn: log, error: log, debug: log }
    const work = async () => {
      try {
        const value = await new AsyncFunction('fs', 'apply', 'show', 'kernel', 'console', unfenced(code))(fs, apply, show, kernel, quiet)
        if (value !== undefined) lines.push(print(value))
      } catch (problem) { problems.push(print(problem)) }
      await rest()
    }
    let timer
    try {
      await Promise.race([work(), new Promise((_, reject) => {
        timer = setTimeout(reject, MOST_MS, new Error(`Still running after ${MOST_MS / 1000} seconds`))
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })])
    } catch (problem) { problems.push(print(problem)) } finally { isOver = true; clearTimeout(timer); close(); for (const [name, text] of news) told?.set(name, text) }
    signal?.throwIfAborted()
    const error = problems.length > 0
    if (error) after = undefined // also if the apply came first
    const isDraft = !after && did.length > 0 && (await changed()).length > 0
    return {
      text: [
        clip(lines.join('\n'), Math.min(most, LIMIT)),
        clip(problems.join('\n'), Math.min(most, LIMIT)),
        foreign.size && `You did not make all changes to ${[...foreign].join(', ')}. Others came while you worked, perhaps from another chat. Look at them. Apply if they may go live too, or else ask the user.`,
        after && `${LIVE} Changed: ${files.join(', ')}`,
        isDraft && `Changed: ${did.join(', ')}. This is in your draft. The user sees nothing of it until ${error ? 'you have mended what failed and call' : 'you call'} await apply(note).`,
      ].filter(Boolean).join('\n') || 'Done. Nothing was returned.',
      error, after, files: after && files,
    }
  },
}
