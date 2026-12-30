import { RigError } from '../errors.js'
import { call } from '../model.js'
import { openRuntime } from '../agent/runtime.js'
import { scripted } from '../providers/scripted.js'
import { memoryStore } from '../store.js'
import { oneByOne, sleep, within } from '../time.js'
import { serveInterface } from './port.js'

const ENTRY = 'main.js'
const NAME = /^[\w-]+(\/[\w-]+)*\.(js|css|json|svg|md)$/

/**
 * Keeps the versions of an interface that agents may rewrite, and changes the one that runs without
 * touching the runtime behind it. A new version must first hold a conversation out of sight with a
 * scripted runtime. Then it starts beside the old one, which goes only when the new one is ready, so
 * a version that fails is never seen and nothing has to be brought back.
 *
 * This guards against accidents. Containment is the stage's: it must run a version where it reaches
 * nothing but the port it is given.
 *
 *   stage.open({ files, port, live }) -> { ready, failed, show(), type(text), text(), close() }
 *
 * `ready` resolves when the version says so and `failed` with the first error it reports.
 *
 * Resolves once a version runs: the one that was live, or the last one before it that still starts.
 * Give `goBack` if the last page did not end in order: it is asked, with the live version and the one
 * before, whether to leave the live one out. A page that froze looks like one that crashed, so only the
 * user can tell.
 */
export async function supervise({ store, stage, seed, serve, goBack, startMs = 8000, answerMs = 4000 }) {
  /**
   * All there is to keep, written as one. A version is { note, time, files, parent } and known by its
   * place. One that came with a release is `given`, as the first is. `draft` is null while it is the live version, and `trial` names a change that is being tested.
   */
  let app = await store.get('app') ?? { versions: [{ note: 'Original', time: Date.now(), files: seed, parent: null }], live: 0, draft: null, trial: null }
  const save = async change => {
    const next = { ...app, ...change }
    await store.set('app', next)
    app = next
  }
  // Who never changed the interface gets the one that comes with a new release. Everyone else keeps theirs.
  const isGiven = app.live === 0 || app.versions[app.live].given
  if (isGiven && !app.draft && !app.trial && JSON.stringify(app.versions[app.live].files) !== JSON.stringify(seed)) {
    await save({ versions: [...app.versions, { note: 'The new original', time: Date.now(), files: seed, parent: app.live, given: true }], live: app.versions.length })
  }
  const alone = oneByOne() // two changes at once could each remove the other's frame
  const draft = () => app.draft ?? app.versions[app.live].files
  let frame = null
  /** What the host should tell the user, or null. */
  let notice = null

  /** Starts `files` out of sight on a port that `serve` answers. Rejects with what went wrong. */
  async function start(files, serve, live) {
    if (typeof files[ENTRY] !== 'string') throw new RigError('app', `${ENTRY} is missing`)
    const { port1, port2 } = new MessageChannel()
    const detach = serve(port1)
    let opened
    const close = () => { opened?.close(); detach() }
    try {
      opened = await stage.open({ files, port: port2, live })
      const problem = await within(startMs, Promise.race([opened.ready, opened.failed]), `It was not ready within ${startMs / 1000} seconds`)
      if (problem) throw new RigError('app', problem)
      return { ...opened, close }
    } catch (error) { close(); throw error }
  }

  /** Starts `files` beside what runs and puts them in its place. */
  async function swap(files) {
    const next = await start(files, serve, true)
    next.show()
    frame?.close()
    frame = next
  }

  /** Throws unless the files make an interface one can talk through. */
  async function rehearse(files) {
    const word = `rehearsal-${crypto.randomUUID().slice(0, 8)}`
    const typed = `typed-${crypto.randomUUID().slice(0, 8)}`
    const inTime = answer => within(answerMs, answer, 'the page did not answer') // as when it froze
    let arrived = false
    const provider = scripted({ chat({ messages }) { arrived ||= JSON.stringify(messages.at(-1)).includes(typed); return `Yes: ${word}` } })
    const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('rehearsal') } })
    let trial
    try {
      await runtime.agent('main', { model: 'main' })
      // What it finds is not empty: a picture and an answer.
      const { images: [picture] } = await call(provider.model('rehearsal'), 'image', { prompt: 'red' }, { artifacts: runtime.artifacts })
      await runtime.send('main', ['Before', picture])
      await runtime.idle('main')

      trial = await start(files, port => serveInterface(runtime, port), false)
      let failure
      trial.failed.then(problem => { failure = problem })
      if (!await inTime(trial.type(typed))) throw new Error('there was no text box to type a message in')
      for (const end = performance.now() + answerMs; performance.now() < end; await sleep(30)) {
        if (failure) throw new Error(failure)
        // The word was on the page before, so the new answer is told by its count.
        if ((await inTime(trial.text())).split(word).length > 2 && arrived) return
      }
      throw new Error(arrived ? 'the answer never appeared on the page' : 'a message was typed and sent with Enter, and never arrived')
    } catch (error) { throw new RigError('app', `In the rehearsal: ${error.message}`) } finally {
      trial?.close()
      await runtime.close()
    }
  }

  if (app.trial) {
    notice = `The change "${app.trial}" never finished its test: it froze the page, or the page was closed. It did not go live.`
  }
  let id = app.live
  const before = app.versions[app.versions[id].parent]
  // After a test that never finished it is known what happened, and the live version had no part in it.
  if (goBack && !app.trial && before && await goBack(app.versions[id], before)) {
    notice = `You went back from "${app.versions[id].note}" to "${before.note}".`
    id = app.versions[id].parent
  }
  while (true) {
    const { note, files, parent } = app.versions[id]
    try { await swap(files); break } catch (error) {
      notice = `"${note}" did not start and was rolled back: ${error.message}`
      if (parent === null) throw new RigError('app', notice)
      id = parent
    }
  }
  await save({ live: id, trial: null })

  return {
    notice, draft,

    /** Changes a file of the draft, which nothing runs. */
    async write(name, content) {
      if (!NAME.test(name)) throw new RigError('app', `Not a file of an interface: ${name}`)
      if (typeof content !== 'string') throw new RigError('app', 'Files hold text')
      return alone(() => save({ draft: { ...draft(), [name]: content } }))
    },

    /** Tests the draft, and if it passes puts it live as a new version. Throws what was wrong with it. */
    apply: note => alone(async () => {
      const files = draft()
      if (JSON.stringify(files) === JSON.stringify(app.versions[app.live].files)) throw new RigError('app', 'Nothing has changed')
      const version = { note: String(note || 'Untitled change').slice(0, 120), time: Date.now(), files, parent: app.live }
      await save({ trial: version.note })
      try {
        await rehearse(files)
        await swap(files)
      } catch (error) {
        await save({ trial: null })
        throw new RigError('app', `It did not go live, and what runs was not touched. ${error.message}`)
      }
      await save({ versions: [...app.versions, version], live: app.versions.length, draft: null, trial: null })
      return app.live
    }),

    restore: id => alone(async () => {
      if (!app.versions[id]) throw new RigError('app', `There is no version ${id}`)
      await swap(app.versions[id].files)
      await save({ live: id })
    }),

    /** What the draft changes, in characters: [{ name, before, after }], null where there is no file. */
    changes() {
      const [live, next] = [app.versions[app.live].files, draft()]
      const size = (files, name) => files[name]?.length ?? null
      return [...new Set([...Object.keys(live), ...Object.keys(next)])].filter(name => live[name] !== next[name])
        .map(name => ({ name, before: size(live, name), after: size(next, name) }))
    },

    versions: () => app.versions.map(({ note, time }, id) => ({ id, note, time, live: id === app.live })),
    close: () => alone(() => frame.close()),
  }
}

/** A model that is told only that it is done believes that the page has changed, and says so. */
const DRAFTED = 'Your draft has the change. The user sees nothing of it until you call apply_interface.'

/** Tools with which an agent edits the interface. They reach the supervisor through a capability. */
export const interfaceTools = [
  {
    name: 'read_interface', writes: false, needs: ['interface'],
    description: 'The files of the interface as your draft has them. Give a name for one whole file, or nothing for a list.',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    async run({ name }, { capability }) {
      const files = await capability('interface').draft()
      if (name === undefined) return Object.entries(files).map(([name, { length }]) => `${name} (${length} characters)`).join('\n')
      if (!Object.hasOwn(files, name)) throw new RigError('app', `There is no file ${name}`)
      return files[name]
    },
  },
  {
    name: 'edit_interface', needs: ['interface'],
    description: 'Changes one file of your draft. `old` is copied exactly from the file, occurs in it once, and becomes `new`: read the file first. To add to a file, repeat the end of `old` in `new`. Without `old` this makes a new file. Only `whole: true` throws an existing file away and puts `new` in its place. Nothing runs until you apply it.',
    parameters: { type: 'object', required: ['name', 'new'], properties: { name: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, whole: { type: 'boolean' } } },
    async run({ name, old, new: next, whole }, { capability }) {
      const app = capability('interface')
      const file = (await app.draft())[name]
      if (file === undefined || whole === true) { await app.write(name, next); return DRAFTED }
      // A model that did not find its text leaves it out next time, and would wipe the file.
      if (old === undefined) throw new RigError('app', `${name} exists and has ${file.length} characters. Nothing was changed. Give the text to replace as \`old\`, or \`whole: true\` to replace all of it.`)
      const times = old ? file.split(old).length - 1 : 0
      if (times !== 1) throw new RigError('app', `That text occurs ${times} times in ${name}, not once. Nothing was changed.`)
      await app.write(name, file.replace(old, () => next))
      return DRAFTED
    },
  },
  {
    name: 'apply_interface', needs: ['interface'],
    description: 'Tests your draft out of sight and, if one can talk through it, puts it in place of the interface. You and any call go on meanwhile.',
    parameters: { type: 'object', required: ['note'], properties: { note: { type: 'string', description: 'What changed, in a few words' } } },
    async run({ note }, { capability }) { return `It is live as version ${await capability('interface').apply(note)}.` },
  },
]
