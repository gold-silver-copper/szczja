import { canonical, digest } from '../bytes.js'
import { systemClock, until } from '../clock.js'
import { user } from '../content.js'
import { RigError } from '../errors.js'
import { openRuntime } from '../agent/runtime.js'
import { scripted } from '../providers/scripted.js'
import { memoryStore } from '../store.js'
import { serveInterface } from './port.js'

export const ENTRY = 'main.js'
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
 */
export class Supervisor {
  #store; #stage; #serve; #clock; #seed; #startMs; #answerMs
  #frame = null
  #busy = Promise.resolve()
  /** What the host should tell the user, or null. */
  notice = null
  live = null

  constructor({ store, stage, seed, serve, clock = systemClock, startMs = 8000, answerMs = 4000 }) {
    this.#store = store
    this.#stage = stage
    this.#seed = seed
    this.#serve = serve
    this.#clock = clock
    this.#startMs = startMs
    this.#answerMs = answerMs
  }

  /** One change at a time: two at once could each remove the other's frame. */
  #alone(work) {
    const run = this.#busy.then(work)
    this.#busy = run.catch(() => {})
    return run
  }

  /**
   * Starts the version that was live, or the last one before it that still starts. Give `goBack` if the
   * last page did not end in order: it is asked, with the live version and the one before, whether to
   * leave the live one out. A page that froze looks like one that crashed, so only the user can tell.
   */
  boot({ goBack } = {}) {
    return this.#alone(async () => {
      if (!await this.#store.get('app:live')) await this.#publish(await this.#record('Original', this.#seed, null))
      const trial = await this.#store.get('app:trial')
      if (trial) {
        await this.#store.delete('app:trial')
        this.notice = `The change "${trial}" never finished its test: it froze the page, or the page was closed. It did not go live.`
      }
      let id = await this.#store.get('app:live')
      const live = await this.#store.get(`app:version:${id}`)
      // After a test that never finished it is known what happened, and the live version had no part in it.
      if (goBack && !trial && live?.parent) {
        const before = await this.#store.get(`app:version:${live.parent}`)
        if (before && await goBack(live, before)) {
          this.notice = `You went back from "${live.note}" to "${before.note}".`
          id = live.parent
        }
      }
      while (id) {
        const version = await this.#store.get(`app:version:${id}`)
        const problem = version ? await this.#swap(version) : 'its files are gone'
        if (!problem) {
          if (await this.#store.get('app:live') !== id) await this.#store.set('app:live', id)
          return id
        }
        this.notice = `"${version?.note ?? id}" did not start and was rolled back: ${problem}`
        id = version?.parent
      }
      throw new RigError('app', this.notice)
    })
  }

  // --- the draft, which nothing runs

  async draft() { return await this.#store.get('app:draft') ?? (await this.#store.get(`app:version:${this.live}`))?.files ?? this.#seed }
  async write(name, content) {
    if (!NAME.test(name)) throw new RigError('app', `Not a file of an interface: ${name}`)
    if (typeof content !== 'string') throw new RigError('app', 'Files hold text')
    return this.#alone(async () => { await this.#store.set('app:draft', { ...await this.draft(), [name]: content }) })
  }
  async remove(name) {
    return this.#alone(async () => {
      const { [name]: gone, ...rest } = await this.draft()
      if (gone === undefined) throw new RigError('app', `There is no file ${name}`)
      await this.#store.set('app:draft', rest)
    })
  }
  async discard() { return this.#alone(() => this.#store.delete('app:draft')) }

  /** Tests the draft, and if it passes puts it live as a new version. Throws what was wrong with it. */
  apply(note) {
    return this.#alone(async () => {
      const files = await this.draft()
      if (canonical(files) === canonical((await this.#store.get(`app:version:${this.live}`))?.files)) throw new RigError('app', 'Nothing has changed')
      const version = await this.#record(String(note || 'Untitled change').slice(0, 120), files, this.live)
      await this.#store.set('app:trial', version.note)
      const problem = await this.#rehearse(version.files) ?? await this.#swap(version)
      await this.#store.delete('app:trial')
      if (problem) throw new RigError('app', `It did not go live, and what runs was not touched. ${problem}`)
      await this.#publish(version)
      await this.#store.delete('app:draft')
      return version.id
    })
  }

  restore(id) {
    return this.#alone(async () => {
      const version = await this.#store.get(`app:version:${id}`)
      if (!version) throw new RigError('app', `There is no version ${id}`)
      const problem = await this.#swap(version)
      if (problem) throw new RigError('app', `"${version.note}" did not start: ${problem}`)
      await this.#store.set('app:live', id)
    })
  }

  async versions() {
    const ids = await this.#store.get('app:versions') ?? []
    const all = await Promise.all(ids.map(id => this.#store.get(`app:version:${id}`)))
    return all.filter(Boolean).map(({ id, note, time, parent }) => ({ id, note, time, parent, live: id === this.live }))
  }

  async close() { await this.#busy; this.#frame?.close(); this.#frame = null }

  /** `parent` is part of the id, so going back to old files is a new version and never a loop. */
  async #record(note, files, parent) { return { id: (await digest({ files, parent })).slice(0, 16), note, files, parent, time: this.#clock.now() } }

  async #publish(version) {
    await this.#store.set(`app:version:${version.id}`, version)
    const ids = await this.#store.get('app:versions') ?? []
    if (!ids.includes(version.id)) await this.#store.set('app:versions', [...ids, version.id])
    await this.#store.set('app:live', version.id) // last, so it never names files that are not there
  }

  /** Whether the frame got ready in time: null, or what went wrong. */
  async #start(frame) {
    const late = new AbortController()
    try {
      return await Promise.race([
        frame.ready.then(() => null),
        frame.failed,
        this.#clock.sleep(this.#startMs, late.signal).then(() => `It was not ready within ${this.#startMs / 1000} seconds`),
      ])
    } finally { late.abort() }
  }

  /** Starts `version` beside what runs and puts it in its place. */
  async #swap(version) {
    const { port1, port2 } = new MessageChannel()
    const detach = this.#serve(port1)
    let frame
    try {
      if (typeof version.files[ENTRY] !== 'string') throw new Error(`${ENTRY} is missing`)
      frame = await this.#stage.open({ files: version.files, port: port2, live: true })
      const problem = await this.#start(frame)
      if (problem) throw new Error(problem)
    } catch (error) { frame?.close(); detach(); return error.message }
    const old = this.#frame
    this.#frame = { close() { frame.close(); detach() } }
    this.live = version.id
    frame.show()
    old?.close()
    return null
  }

  /** Whether the files make an interface one can talk through: null, or what went wrong. */
  async #rehearse(files) {
    if (typeof files[ENTRY] !== 'string') return `${ENTRY} is missing`
    const word = `rehearsal-${crypto.randomUUID().slice(0, 8)}`
    const typed = `typed-${crypto.randomUUID().slice(0, 8)}`
    const heard = []
    const inTime = answer => until(AbortSignal.timeout(this.#answerMs), answer) // a frozen version never answers
    const provider = scripted({ chat: ({ messages }) => { heard.push(JSON.stringify(messages.at(-1))); return `Yes: ${word}` } })
    const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('rehearsal') } })
    let frame
    let detach
    try {
      await runtime.agent('main', { model: 'main' })
      // What it finds is not empty: a picture, an answer and a request that was stopped.
      const { images: [picture] } = await provider.model('rehearsal').ops.image({ prompt: 'red' }, { artifacts: runtime.artifacts })
      await runtime.send('main', user('Before', picture).parts)
      await runtime.idle('main')
      heard.length = 0

      const { port1, port2 } = new MessageChannel()
      detach = serveInterface(runtime, port1)
      frame = await this.#stage.open({ files, port: port2, live: false })
      let failure = null
      frame.failed.then(problem => { failure = problem })
      const problem = await this.#start(frame)
      if (problem) return problem
      if (!await inTime(frame.type(typed))) return 'In the rehearsal there was no text box to type a message in'
      const end = this.#clock.now() + this.#answerMs
      while (this.#clock.now() < end) {
        if (failure) return `In the rehearsal: ${failure}`
        const shown = await inTime(frame.text())
        // The word was on the page before, so the new answer is told by its count.
        if (heard.some(message => message.includes(typed)) && shown.split(word).length > 2) return null
        await this.#clock.sleep(30)
      }
      return heard.some(message => message.includes(typed)) ? 'In the rehearsal the answer never appeared on the page' : 'In the rehearsal a message was typed and sent with Enter, and never arrived'
    } catch (error) { return `In the rehearsal: ${error.message}` } finally {
      frame?.close()
      detach?.()
      await runtime.close()
    }
  }
}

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
    description: 'Changes one file of your draft. `old` must occur exactly once and becomes `new`. Without `old`, `new` is the whole file. Nothing runs until you apply it.',
    parameters: { type: 'object', required: ['name', 'new'], properties: { name: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } } },
    async run({ name, old, new: next }, { capability }) {
      const app = capability('interface')
      if (old === undefined) return void await app.write(name, next)
      const file = (await app.draft())[name]
      const times = old && file !== undefined ? file.split(old).length - 1 : 0
      if (times !== 1) throw new RigError('app', `That text occurs ${times} times in ${name}, not once. Nothing was changed.`)
      await app.write(name, file.replace(old, () => next))
    },
  },
  {
    name: 'apply_interface', needs: ['interface'],
    description: 'Tests your draft out of sight and, if one can talk through it, puts it in place of the interface. You and any call go on meanwhile.',
    parameters: { type: 'object', required: ['note'], properties: { note: { type: 'string', description: 'What changed, in a few words' } } },
    async run({ note }, { capability }) { return `It is live as version ${await capability('interface').apply(note)}.` },
  },
]
