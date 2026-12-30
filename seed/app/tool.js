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
 * all of it is over, and rejects with what failed meanwhile and nobody caught.
 */
function inOrder() {
  let last = Promise.resolve()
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
      try {
        for (let now; now !== last;) { await (now = last); await sleep(20) } // code that goes on may ask for more
        for (const reason of missed.values()) throw reason
      } finally {
        removeEventListener('unhandledrejection', failed)
        removeEventListener('rejectionhandled', caught)
      }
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

export const js = {
  name: 'js',
  description: `Run JavaScript in your page: the body of an async function. You get what it returns and logs. In scope, all async:
fs.list(), fs.read(path), fs.write(path, text), fs.remove(path), fs.changed(), fs.revert(): a draft of your files. Nothing runs until apply.
fs.edit(path, old, new): replaces a piece of a file. old must be copied exactly and occur once.
apply(note): starts the draft out of sight and tests it. If it fails you get the reason and nothing changes. If it passes, it replaces this page and the chat goes on there. Call it last.
show(nodeOrHtml): puts something live in the chat.
Everything else a web page can do is yours too: fetch, the DOM, imports from a CDN, WebGPU, audio, workers.
Return only what you need: files can be long. Look first, then change and apply in a later step. Each step says what it changed, and if any of it fails nothing is applied.`,
  parameters: {
    type: 'object', additionalProperties: false, required: ['note', 'code'],
    properties: { note: { type: 'string', description: 'What this step does, in a few words' }, code: { type: 'string' } },
  },
  /**
   * `refuse` is why nothing may be applied now, if so. `most` is how many characters to return. A result says whether it `touched` the draft, and which
   * `files` go live.
   */
  async run({ code }, { kernel, show, signal, refuse, most = LIMIT }) {
    if (typeof code !== 'string' || !code.trim()) return { text: 'There was no code, so nothing ran. Send { "note": "what this does", "code": "the JavaScript" }.', error: true }
    const lines = []
    let after // what puts the applied draft in place of this page, once the step is over
    let applied = ''
    let files
    let touched = false
    let did = [] // what it changed, to be told
    const { wrap, rest } = inOrder()
    const changing = (work, say) => wrap(async (...given) => {
      signal?.throwIfAborted() // code cannot be stopped, but what it still does to the files can
      const value = await work(...given)
      touched = true
      did = say ? [...did, say(value, ...given)] : []
      after = undefined // what was tested is not what is there now
      return value
    })
    const { list, read, changed, write, edit, remove, revert } = kernel.fs
    const fs = {
      list: wrap(list), read: wrap(read), changed: wrap(changed), revert: changing(revert),
      write: changing(write, (_, path, text) => `${path} (written, ${text.length} characters)`),
      edit: changing(edit, (line, path) => `${path} (line ${line})`),
      remove: changing(remove, (_, path) => `${path} (removed)`),
    }
    const apply = wrap(async note => {
      if (refuse) throw new Error(`${refuse} Nothing was applied.`)
      const names = await changed()
      if (!names.length) throw new Error('Nothing has changed, so there is nothing to apply.')
      const problem = await kernel.check()
      if (problem) throw new Error(`Rejected. The running version is untouched. The test said:\n${problem}`)
      after = () => kernel.commit(note)
      files = names
      applied = `Passed the test and went live. Changed: ${names.join(', ')}`
    })
    const log = (...parts) => lines.push(parts.map(print).join(' '))
    const quiet = { ...console, log, info: log, warn: log, error: log, debug: log }
    let error = false
    const fail = problem => { signal?.throwIfAborted(); error = true; after = undefined; lines.push(print(problem)) }
    try {
      const value = await new Promise((resolve, reject) => {
        setTimeout(reject, MOST_MS, new Error(`Still running after ${MOST_MS / 1000} seconds`))
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        new AsyncFunction('fs', 'apply', 'show', 'kernel', 'console', unfenced(code))(fs, apply, show, kernel, quiet).then(resolve, reject)
      })
      if (value !== undefined) lines.push(print(value))
    } catch (problem) { fail(problem) } finally { await rest().catch(fail) }
    const ends = [clip(lines.join('\n'), Math.min(most, LIMIT)), after ? applied : touched && (await changed()).length ? `${did.length ? `Changed: ${did.join(', ')}. This` : 'What you changed'} is in your draft. The user sees nothing of it until you call await apply(note).` : '']
    return { text: ends.filter(Boolean).join('\n') || 'Done. Nothing was returned.', error, after, touched, files: after && files }
  },
}
