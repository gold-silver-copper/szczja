// The one tool: JavaScript in this page. Everything else is a function it can call.
const LIMIT = 30000
const MOST_MS = 600000
const clip = text => text.length > LIMIT ? `${text.slice(0, LIMIT)}\n… cut, ${text.length - LIMIT} more characters` : text
const AsyncFunction = (async () => {}).constructor

/** Models put a fence round their code although nobody asked. */
const unfenced = code => /^\s*```\w*\n([^]*?)\n?```\s*$/.exec(code)?.[1] ?? code

/**
 * Runs what the code asks of its files one after the other, also if it does not wait for it. `rest` resolves
 * once all of it is over, and rejects with the first failure that the code did not see.
 */
function inOrder() {
  let last = Promise.resolve()
  let missed = null
  const wrap = work => (...given) => {
    let isSeen = false
    const run = last.then(() => work(...given))
    last = run.catch(error => { if (!isSeen) missed ??= error })
    // `await` calls the `then` of a thing that is no promise, and so tells that someone waits.
    const seen = name => (...given) => { isSeen = true; return run[name](...given) }
    return { then: seen('then'), catch: seen('catch'), finally: seen('finally') }
  }
  return { wrap, async rest() { for (let now; now !== last;) await (now = last); if (missed) throw missed } }
}

/** Where `wanted` is in `text` but for its white space, exactly as it stands there. Nothing if it is not there once. */
function nearly(text, wanted) {
  const words = wanted.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const found = [...text.matchAll(new RegExp(words.join('\\s+'), 'g'))]
  return found.length === 1 ? found[0][0] : undefined
}

function print(value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack?.includes(value.message) ? value.stack : `${value}\n${value.stack ?? ''}` // Firefox leaves the message out
  try { return JSON.stringify(value, null, 1) ?? String(value) } catch { return String(value) }
}

export const js = {
  name: 'js',
  description: `Run JavaScript in your page: the body of an async function. You get what it returns and logs. In scope, all async:
fs.list(), fs.read(path), fs.write(path, text), fs.remove(path), fs.changed(), fs.revert(): a draft of your files. Nothing runs until apply.
fs.edit(path, old, new): replaces a piece of a file. old must be copied exactly and occur once.
apply(note): starts the draft out of sight and tests it. If it fails you get the reason and nothing changes. If it passes, it replaces this page and the chat goes on there. Call it last.
show(nodeOrHtml): puts something live in the chat.
Everything else a web page can do is yours too: fetch, the DOM, imports from a CDN, WebGPU, audio, workers.
Return only what you need: files can be long. Look, change, check and apply in separate steps.`,
  parameters: {
    type: 'object', additionalProperties: false, required: ['note', 'code'],
    properties: { note: { type: 'string', description: 'What this step does, in a few words' }, code: { type: 'string' } },
  },
  /** `hasFailed` says that an earlier step of the same reply went wrong. */
  async run({ code }, { kernel, show, signal, hasFailed }) {
    if (typeof code !== 'string' || !code.trim()) return { text: 'There was no code, so nothing ran. Send { "note": "what this does", "code": "the JavaScript" }.', error: true }
    const lines = []
    let after // what puts the applied draft in place of this page, once the step is over
    let applied = ''
    let isOver = false
    let draft // whether this step left the draft changed, or undefined if it did not touch it
    const { wrap, rest } = inOrder()
    const changing = (work, left = true) => wrap(async (...given) => {
      signal?.throwIfAborted() // code cannot be stopped, but what it still does to the files can
      if (isOver) throw new Error('This step is over')
      const value = await work(...given)
      draft = left
      after = undefined // what was tested is not what is there now
      return value
    })
    const fs = {
      list: wrap(kernel.fs.list), read: wrap(kernel.fs.read), changed: wrap(kernel.fs.changed),
      write: changing(kernel.fs.write), remove: changing(kernel.fs.remove), revert: changing(kernel.fs.revert, false),
      edit: changing(async (path, before, next) => {
        const text = await kernel.fs.read(path)
        const count = before ? text.split(before).length - 1 : 0
        const near = !count && before?.trim() && nearly(text, before)
        if (count !== 1) throw new Error(`That text occurs ${count} times in ${path}, not once. Nothing was changed.${near ? ` It differs only in its white space from this, which you can copy:\n${near}` : ''}`)
        await kernel.fs.write(path, text.replace(before, () => next))
      }),
    }
    const apply = wrap(async note => {
      if (hasFailed) throw new Error('An earlier step of this reply failed, so nothing was applied. Read what went wrong, mend it, and then call apply.')
      const changed = await kernel.fs.changed()
      if (!changed.length) throw new Error('Nothing has changed, so there is nothing to apply.')
      const problem = await kernel.check()
      if (problem) throw new Error(`Rejected. The running version is untouched. The test said:\n${problem}`)
      after = () => kernel.commit(note)
      applied = `Passed the test and went live. Changed: ${changed.join(', ')}`
    })
    const log = (...parts) => lines.push(parts.map(print).join(' '))
    const quiet = { ...console, log, info: log, warn: log, error: log, debug: log }
    let error = false
    try {
      const value = await new Promise((resolve, reject) => {
        setTimeout(reject, MOST_MS, new Error(`Still running after ${MOST_MS / 1000} seconds`))
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        new AsyncFunction('fs', 'apply', 'show', 'kernel', 'console', unfenced(code))(fs, apply, show, kernel, quiet).then(async value => { await rest(); return value }).then(resolve, reject)
      })
      if (value !== undefined) lines.push(print(value))
    } catch (problem) {
      signal?.throwIfAborted()
      error = true
      after = undefined
      lines.push(print(problem))
    } finally { isOver = true }
    if (after) { draft = false; lines.push(applied) }
    const text = clip(lines.join('\n')) || 'Done. Nothing was returned.'
    return { text: draft ? `${text}\nThis is only in your draft. The user sees nothing of it until you call await apply(note).` : text, error, after, draft }
  },
}
