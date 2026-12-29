import { Artifacts } from '../artifacts.js'
import { digest } from '../bytes.js'
import { systemClock, until } from '../clock.js'
import { artifactsOf, callsOf, part, Partial, parts, readArgs, text, textOf } from '../content.js'
import { report, RigError, stopped } from '../errors.js'
import { worthRetrying } from '../http.js'
import { call as callModel, stream, talk as talkTo } from '../model.js'
import { check, fold, isBelow, isGranted, recovery } from './state.js'
import { project, requestOf, resultParts } from './project.js'

const REVIEW_MS = 5000
const plain = value => JSON.parse(JSON.stringify(value))
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

/**
 * Agents that share one journal. Everything an agent does is an effect, and every effect takes one
 * path: plugins prepare it, gates decide on it, it is written down, it runs, plugins review what
 * came of it, and that is written down. What the journal holds is what happened; the rest is a view.
 *
 *   tool     { name, description, parameters, writes = true, needs = [], run(args, ctx) }
 *   plugin   { name, prepare?(effect, ctx), gate?(effect, ctx), review?(effect, outcome, ctx) }
 *
 * A plugin that throws closes the way: nothing it could not judge starts or is believed.
 */
export async function openRuntime(options) {
  const { store, session = 'main' } = options
  const release = await store.lock(`session:${session}`)
  try {
    const log = `journal:${session}`
    const runtime = new Runtime(options, log, fold(await store.read(log)), release)
    await runtime.recover()
    return runtime
  } catch (error) { await release(); throw error }
}

class Runtime {
  #store; #log; #state; #release; #models; #plugins; #capabilities; #maxSteps
  #tools = new Map()
  #tail = Promise.resolve()
  #broken = null
  #listeners = new Set()
  /** Agents at work: name to { controller, promise }. */
  #running = new Map()
  /** Replies that stream now, by effect. They are not facts until they end. */
  #partials = new Map()
  #calls = new Map()
  /** Effects on their way, by turn: a tool that was stopped may have left some of its own. */
  #under = new Map()
  /** What was typed before a crash and no model saw. It is the user's again. */
  recalled = []

  constructor({ store, models, tools = [], plugins = [], capabilities = {}, clock = systemClock, artifacts = new Artifacts(store), maxSteps = 50 }, log, state, release) {
    this.#store = store
    this.#log = log
    this.#state = state
    this.#release = release
    this.#models = models
    this.#plugins = plugins
    this.#capabilities = capabilities
    this.#maxSteps = maxSteps
    this.clock = clock
    this.artifacts = artifacts
    for (const tool of tools) {
      if (this.#tools.has(tool.name)) throw new RigError('setup', `Two tools are called ${tool.name}`)
      this.#tools.set(tool.name, tool)
    }
  }

  async recover() {
    if (!this.#state.facts) await this.#emit({ type: 'session.opened', format: 1 })
    for (const fact of recovery(this.#state)) {
      if (fact.type === 'message.recalled') this.recalled.push(textOf(this.#agent(fact.agent).waiting.find(({ id }) => id === fact.id).message))
      await this.#emit(fact)
    }
  }

  // --- the journal

  /** Writes a fact down, then lets it count. A function gets the state in which its fact is judged: nothing changes it meanwhile. */
  #emit(make) {
    const run = this.#tail.then(async () => {
      if (this.#broken) throw this.#broken
      const made = typeof make === 'function' ? await make(this.#state) : make
      if (!made) return null
      const fact = freeze(plain({ ...made, time: this.clock.now() }))
      const apply = check(this.#state, fact)
      try { await this.#store.append(this.#log, fact) } catch (error) {
        // Nobody knows whether it was written, so nothing may follow it. A restart reads the truth.
        this.#broken = new RigError('journal', `The journal cannot be written: ${error.message}`, { cause: error })
        for (const { controller } of this.#running.values()) controller.abort(this.#broken)
        for (const { controller } of this.#calls.values()) controller.abort(this.#broken)
        this.#tell({ type: 'broken', message: this.#broken.message })
        throw this.#broken
      }
      apply()
      this.#tell({ type: 'fact', n: this.#state.facts, fact })
      return fact
    })
    this.#tail = run.catch(() => {})
    return run
  }

  #tell(event) {
    for (const listener of [...this.#listeners]) try { listener(event) } catch (error) { console.error(error) }
  }

  /** Calls `listener` with each fact (`fact`) and each piece of a reply (`delta`) from now on. */
  watch(listener) {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** All there is to show, as plain data. With `watch` in the same step, nothing is missed or doubled. */
  view() {
    return structuredClone({
      n: this.#state.facts,
      agents: [...this.#state.agents.values()].map(({ name, spec, log, waiting, turn, voice }) => ({
        name, log, waiting, turn, voice,
        parent: spec.parent, model: spec.model, simulated: Boolean(this.#models[spec.model]?.simulated),
        running: [...this.#state.open.values()].filter(effect => effect.agent === name),
        partial: [...this.#partials.values()].filter(one => one.agent === name).map(({ effect, partial }) => ({ effect, parts: partial.parts }))[0] ?? null,
      })),
    })
  }

  facts() { return this.#store.read(this.#log) }
  saved(key) { return this.#state.saved.get(key) }
  savedKeys() { return [...this.#state.saved.keys()] }
  save(key, value) { return this.#emit({ type: 'saved', key, value }) }
  messages(name) { return structuredClone(project(this.#agent(name))) }

  #agent(name) {
    const agent = this.#state.agents.get(name)
    if (!agent) throw new RigError('agent', `There is no agent ${name}`)
    return agent
  }

  #model(name) {
    const model = Object.hasOwn(this.#models, name) && this.#models[name]
    if (!model) throw new RigError('model', `There is no model ${name}`)
    return model
  }

  // --- agents and messages

  /** Creates an agent, or changes one. A child can never be granted more than its parent has. */
  async agent(name, { model, voice, system, tools = [], grants = [], options, parent }) {
    if (model !== undefined) this.#model(model)
    if (voice !== undefined) this.#model(voice)
    for (const tool of tools) if (!this.#tools.has(tool)) throw new RigError('tool', `There is no tool ${tool}`)
    await this.#emit({ type: 'agent.set', agent: name, spec: { model, voice, system, tools, grants, options, parent } })
    return name
  }

  /**
   * Sends a message and returns its id. `join` goes with the running turn's next request, `queue`
   * once that turn would end, `inform` with whatever request comes next, asking for none itself.
   */
  async send(name, message, { mode = 'join', by = 'user' } = {}) {
    const { id } = await this.#emit(state => ({ type: 'message.accepted', agent: name, id: state.message + 1, mode, by, message: { role: 'user', parts: parts(message) } }))
    this.#wake(name)
    return id
  }

  /** Resolves once `name` has nothing left to do. */
  async idle(name) {
    while (this.#running.has(name)) await this.#running.get(name).promise
    if (this.#broken) throw this.#broken
  }

  /**
   * Stops an agent and all below it at once, whatever their tools do. Resolves with what the user
   * had sent and no model saw.
   */
  async stop(name, why = 'the user stopped it') {
    this.#agent(name)
    const below = [...this.#state.agents.keys()].filter(one => isBelow(this.#state, one, name))
    const work = below.map(one => this.#running.get(one)).filter(Boolean)
    const calls = below.map(one => this.#calls.get(one)).filter(call => call?.work)
    const waiting = below.flatMap(one => this.#agent(one).waiting.filter(({ by }) => by === 'user').map(({ id, message }) => ({ agent: one, id, message })))
    for (const { controller } of work) controller.abort(stopped(why))
    for (const call of calls) { // its tools stop and the call goes on
      call.tools.abort(stopped(why))
      call.tools = new AbortController()
    }
    const back = []
    for (const { agent, id, message } of waiting) {
      const fact = await this.#emit(state => state.agents.get(agent).waiting.some(one => one.id === id) ? { type: 'message.recalled', agent, id } : null)
      if (fact) back.push(textOf(message))
    }
    await Promise.all([...work.map(({ promise }) => promise), ...calls.flatMap(({ work }) => [...work])])
    return back
  }

  /** Stops everything, writes the last facts and lets go of the session. */
  async close() {
    for (const held of [...this.#calls.values()]) { held.session?.close('the program ended'); await held.done }
    for (const name of [...this.#running.keys()]) await this.stop(name, 'the program ended').catch(() => {})
    await this.#tail
    this.#broken ??= new RigError('closed', 'The session is closed')
    await this.#release()
  }

  #wake(name) {
    if (this.#running.has(name) || this.#broken) return
    if (!this.#agent(name).waiting.some(({ mode }) => mode !== 'inform')) return
    const controller = new AbortController()
    const work = { controller }
    this.#running.set(name, work)
    work.promise = this.#turn(name, controller.signal, last => { work.last = last }).catch(error => { if (!this.#broken) { console.error(error); return 'failed' } }).then(how => {
      this.#running.delete(name)
      // What other agents had sent before a stop starts nothing by itself. What came since does.
      if (how !== 'stopped' || this.#agent(name).waiting.some(({ id, by, mode }) => mode !== 'inform' && (by === 'user' || id > work.last))) this.#wake(name)
    })
  }

  // --- the turn

  async #turn(name, signal, ends) {
    const { turn } = await this.#emit(state => ({ type: 'turn.started', agent: name, turn: state.turn + 1 }))
    let how
    let why
    try {
      let all = true
      for (let step = 0; ; step++) {
        signal.throwIfAborted()
        if (step >= this.#maxSteps) throw new RigError('steps', `it took more than ${this.#maxSteps} steps`)
        for (const { id, mode } of [...this.#agent(name).waiting]) if (all || mode !== 'queue') {
          await this.#emit(state => state.agents.get(name).waiting.some(one => one.id === id) ? { type: 'message.taken', agent: name, turn, id } : null)
        }
        const { effect, message } = await this.#chat(name, turn, signal)
        const calls = callsOf(message)
        all = false
        if (calls.length) await this.#callAll(name, turn, effect, message, signal)
        else if (this.#agent(name).waiting.some(({ mode }) => mode !== 'inform')) all = true
        else if (!textOf(message).trim() && message.stop.reason !== 'stop') throw new RigError('empty', `the model gave no answer (${message.stop.raw})`)
        else { how = 'answered'; break }
      }
    } catch (error) {
      if (this.#broken) throw this.#broken
      how = signal.aborted ? 'stopped' : 'failed'
      why = signal.aborted ? signal.reason.message : error.message
    }
    while (this.#under.get(turn)?.size) await Promise.allSettled(this.#under.get(turn))
    this.#under.delete(turn)
    await this.#emit(state => { ends(state.message); return { type: 'turn.ended', agent: name, turn, how, why } })
    return how
  }

  async #chat(name, turn, signal) {
    for (let attempt = 0; ; attempt++) {
      const { spec } = this.#agent(name)
      const model = this.#model(spec.model)
      let began = false
      let request
      const { effect, outcome } = await this.#effect({
        agent: name, turn, kind: 'chat', name: spec.model, writes: false, signal,
        input: { tools: spec.tools, context: [], options: spec.options ?? {} },
        // The request is the history and this input, so its digest is enough to check a journal by.
        seal: async input => ({ request: await digest(request = requestOf(this.#agent(name), input, this.#tools)) }),
        run: async (input, { effect, signal, keep }) => {
          const partial = new Partial()
          keep(() => ({ message: partial.finish({ reason: 'aborted' }, { provider: model.provider, model: model.name }) }))
          this.#partials.set(effect, { agent: name, effect, partial })
          try {
            for await (const event of stream(model, request, { signal, artifacts: this.artifacts })) {
              if (signal.aborted) throw signal.reason
              if (event.type === 'end') return { message: event.message, usage: event.usage }
              if (event.type !== 'delta') continue
              began = true
              partial.add(event)
              this.#tell({ ...event, type: 'delta', agent: name, effect })
            }
          } finally { this.#partials.delete(effect) }
        },
      })
      if (outcome.ok) return { effect, message: outcome.value.message }
      signal.throwIfAborted()
      const { error } = outcome
      if (began || attempt >= 2 || !worthRetrying(error)) throw new RigError(error.code, error.message, error)
      await this.clock.sleep(error.retryAfter ?? 1000 * 2 ** attempt, signal)
    }
  }

  /** Reads run side by side. A write waits for every call before it, and all after it wait for it. */
  async #callAll(agent, turn, reply, message, signal) {
    const begun = []
    let write = Promise.resolve()
    callsOf(message).forEach(({ name }, at) => {
      const writes = this.#tools.get(name)?.writes ?? true
      const run = (writes ? Promise.all(begun) : write).then(() => this.#tool({ agent, turn, reply, at, name, signal, ...readArgs(message, at) }))
      begun.push(run)
      if (writes) write = run
    })
    const failed = (await Promise.allSettled(begun)).find(({ status }) => status === 'rejected')
    if (failed) throw failed.reason
  }

  async #tool({ agent, turn, reply, at, voice, name, args, error, signal }) {
    signal.throwIfAborted()
    const { spec } = this.#agent(agent)
    const tool = spec.tools.includes(name) ? this.#tools.get(name) : undefined
    const missing = (tool?.needs ?? []).filter(grant => !isGranted(this.#state, agent, grant))
    const refuse = !tool ? `There is no tool ${name}.` : error ?? (missing.length ? `${agent} was not granted ${missing.join(', ')}.` : undefined)
    return this.#effect({
      agent, turn, reply, at, voice, kind: 'tool', name, signal, refuse, needs: tool?.needs,
      writes: tool?.writes ?? true, input: { args: args ?? {} },
      run: async ({ args }, { effect, signal }) => {
        const over = new AbortController()
        const begun = new Set()
        try {
          return parts(await tool.run(structuredClone(args), this.#toolContext({ agent, turn, effect, tool, begun, signal: AbortSignal.any([signal, over.signal]) })))
        } finally { // what it began and did not wait for ends with it
          over.abort(stopped(`${name} returned`))
          await Promise.allSettled(begun)
        }
      },
    })
  }

  /** What a tool can reach: its arguments, and what it needs by name. There is no way to anything else. */
  #toolContext({ agent, turn, effect, tool, begun, signal }) {
    const hold = work => { begun.add(work); return work }
    const need = grant => {
      if (!tool.needs?.includes(grant)) throw new RigError('grant', `${tool.name} does not say that it needs ${grant}`)
    }
    return {
      agent, signal, artifacts: this.artifacts,
      capability: name => {
        need(name)
        if (!Object.hasOwn(this.#capabilities, name)) throw new RigError('grant', `This host has no ${name}`)
        return this.#capabilities[name]
      },
      /** Runs an operation of a model, such as image or embed. It needs the grant `model:<name>`. */
      call: (kind, { model, ...request }) => { need(`model:${model}`); return hold(this.#operation({ agent, turn, parent: effect, kind, model, request, signal })) },
      /** Asks an agent below this one and waits for its answer: `{ text, artifacts }`. */
      ask: (child, message) => {
        if (child === agent || !isBelow(this.#state, child, agent)) throw new RigError('grant', `${child} is not below ${agent}`)
        return hold(this.#ask(child, message, agent, signal))
      },
    }
  }

  async #operation({ agent, turn, parent, kind, model, request, signal }) {
    if (['chat', 'voice', 'tool'].includes(kind)) throw new RigError('unsupported', `${kind} is not a single operation`)
    const { outcome } = await this.#effect({
      agent, turn, parent, kind, name: model, writes: false, signal, input: request, needs: [`model:${model}`],
      run: (input, { signal }) => callModel(this.#model(model), kind, input, { signal, artifacts: this.artifacts }),
    })
    if (!outcome.ok) throw new RigError(outcome.error.code, outcome.error.message, outcome.error)
    return outcome.value
  }

  /** Runs one operation for `agent` outside any turn, such as to fill its memory. It needs the grant too. */
  call(agent, kind, { model, ...request }, { signal = new AbortController().signal } = {}) {
    return this.#operation({ agent, kind, model, request, signal })
  }

  async #ask(child, message, by, signal) {
    signal.throwIfAborted()
    let id
    let turn
    let done
    const over = new Promise(resolve => { done = resolve })
    const unwatch = this.watch(({ type, fact, message }) => {
      if (type === 'broken') done({ how: 'failed', why: message })
      if (type !== 'fact') return
      if (fact.type === 'message.taken' && fact.id === id) turn = fact.turn
      if (fact.type === 'turn.ended' && fact.agent === child && (fact.turn === turn || (id && !turn && fact.how === 'stopped'))) done(fact)
    })
    try {
      // The id is known before the message can be taken: taking it is a later fact.
      const sent = await this.#emit(state => ({ type: 'message.accepted', agent: child, id: id = state.message + 1, mode: 'join', by, message: { role: 'user', parts: parts(message) } }))
      id = sent.id
      signal.throwIfAborted() // stopped while it was written: the child must not begin
      this.#wake(child)
      const { how, why } = await until(signal, over)
      if (how !== 'answered') throw new RigError('agent', `${child} gave no answer: ${why}`)
      const { log } = this.#agent(child)
      const own = log.slice(log.findIndex(entry => entry.kind === 'message' && entry.id === id))
      const replies = own.slice(0, own.findIndex(entry => entry.kind === 'ended' && entry.turn === turn)).filter(({ kind }) => kind === 'reply')
      return {
        text: textOf(replies.at(-1).message),
        artifacts: replies.flatMap(({ results }) => results.flatMap(outcome => outcome.ok ? artifactsOf(outcome.value) : [])),
      }
    } finally {
      unwatch()
      // Nobody waits for the answer any more, so it is not asked for.
      if (id && !turn) await this.#emit(state => state.agents.get(child).waiting.some(one => one.id === id) ? { type: 'message.recalled', agent: child, id } : null).catch(() => {})
    }
  }

  // --- the one path of every effect

  #effect(effect) {
    const { turn } = effect
    const run = this.#follow(effect)
    if (turn === undefined) return run
    if (!this.#under.has(turn)) this.#under.set(turn, new Set())
    const under = this.#under.get(turn).add(run)
    const over = () => { under.delete(run) }
    run.then(over, over)
    return run
  }

  async #follow({ agent, turn, reply, at, voice, parent, kind, name, writes, needs = [], input, signal, refuse, seal, run }) {
    signal.throwIfAborted()
    const about = { agent, turn, reply, at, voice, parent, kind, name, writes }
    const context = {
      signal,
      can: grant => isGranted(this.#state, agent, grant),
      messages: () => this.messages(agent),
      saved: key => structuredClone(this.saved(key)),
      savedKeys: () => this.savedKeys(),
      save: (key, value) => this.save(key, value),
      call: (kind, { model, ...request }) => {
        if (!isGranted(this.#state, agent, `model:${model}`)) throw new RigError('grant', `${agent} was not granted model:${model}`)
        return this.#operation({ agent, turn, kind, model, request, signal })
      },
    }
    let given = input
    let decided = refuse && { by: 'kernel', reason: refuse }
    if (!decided) for (const plugin of this.#plugins) {
      if (!plugin.prepare) continue
      try {
        const patch = await until(signal, plugin.prepare(freeze(plain({ ...about, input: given })), context))
        if (patch) given = { ...given, ...patch, ...patch.context && { context: [...given.context ?? [], ...patch.context.map(part)] } }
      } catch (error) {
        signal.throwIfAborted()
        decided = { by: plugin.name, reason: `${plugin.name} could not prepare it: ${error.message}` }
        break
      }
    }
    // From here on nothing changes what was asked, so what a gate allowed is what runs.
    given = freeze(plain(given))
    if (!decided) for (const plugin of this.#plugins) {
      if (!plugin.gate) continue
      try {
        const decision = await until(signal, plugin.gate(freeze(plain({ ...about, input: given })), context))
        if (decision?.refuse !== undefined) decided = { by: plugin.name, reason: String(decision.refuse) }
        else if (decision?.answer !== undefined) decided = { by: plugin.name, answer: decision.answer }
      } catch (error) {
        signal.throwIfAborted()
        decided = { by: plugin.name, reason: `${plugin.name} could not judge it: ${error.message}` }
      }
      if (decided) break
    }
    signal.throwIfAborted()
    const no = message => ({ ok: false, ran: 'no', error: { code: 'refused', message } })
    const refusal = (state, by, outcome) => ({ type: 'effect.refused', ...about, effect: state.effect + 1, input: given, by, outcome })
    if (decided) {
      const outcome = decided.answer !== undefined ? { ok: true, value: kind === 'tool' ? parts(decided.answer) : decided.answer } : no(decided.reason)
      const { effect } = await this.#emit(state => refusal(state, decided.by, outcome))
      return { effect, outcome }
    }

    // It counts as begun once that is written down, so a crash can never hide that it ran.
    // A gate may have taken long, so the grants are looked at in the same step.
    const begun = await this.#emit(async state => {
      const missing = needs.filter(grant => !isGranted(state, agent, grant))
      if (missing.length) return refusal(state, 'kernel', no(`${agent} is not granted ${missing.join(', ')}.`))
      return { type: 'effect.started', ...about, effect: state.effect + 1, input: given, ...await seal?.(given) }
    })
    const { effect } = begun
    if (begun.type === 'effect.refused') return { effect, outcome: begun.outcome }
    let kept
    let outcome
    try {
      signal.throwIfAborted()
      outcome = { ok: true, value: plain(await until(signal, run(given, { effect, signal, keep: value => { kept = value } })) ?? null) }
    } catch (error) {
      const value = kept?.()
      outcome = {
        ok: false, ran: writes ? 'maybe' : 'no',
        error: signal.aborted ? { code: 'stopped', message: `It was stopped: ${signal.reason?.message}.` } : report(error),
        ...value && { value: plain(value) },
      }
    }
    for (const plugin of this.#plugins) {
      if (!plugin.review) continue
      const late = new AbortController()
      try {
        const next = await Promise.race([
          plugin.review(freeze(plain({ ...about, effect, input: given })), freeze(plain(outcome)), context),
          this.clock.sleep(REVIEW_MS, late.signal).then(() => { throw new Error('it took too long') }),
        ])
        if (next) outcome = plain(next)
      } catch (error) {
        // What could not be reviewed is not shown to anyone, not even what it was.
        outcome = { ok: false, ran: outcome.ok ? 'yes' : outcome.ran, error: { code: 'review', message: `The result was held back: ${plugin.name} could not review it.` } }
        console.error(error)
      } finally { late.abort(new RigError('stopped', 'the review is over')) }
    }
    await this.#emit({ type: 'effect.settled', effect, outcome })
    return { effect, outcome }
  }

  // --- voice

  /**
   * Opens a call with an agent whose spec names a `voice` model. The call belongs to the runtime and
   * not to whoever shows it, so it goes on while an interface is replaced. Its tools take the path of
   * every other effect. Give `player` to hear it.
   */
  async talk(name, { player, setup = {}, signal } = {}) {
    const { spec } = this.#agent(name)
    if (!spec.voice) throw new RigError('unsupported', `${name} has no voice model`)
    if (this.#calls.has(name)) throw new RigError('busy', `${name} is on a call`)
    const controller = new AbortController()
    const held = { controller }
    this.#calls.set(name, held)
    try {
      const session = await talkTo(this.#model(spec.voice), {
        ...setup, instructions: spec.system, history: this.messages(name),
        tools: spec.tools.map(tool => this.#tools.get(tool)).map(({ name, description, parameters }) => ({ name, description, parameters })),
      }, { player, clock: this.clock, artifacts: this.artifacts, signal })
      held.session = session
      let voice
      const opened = this.#emit(state => ({ type: 'voice.opened', agent: name, voice: state.facts + 1, model: spec.voice })).then(fact => { voice = fact.voice })
      let order = opened.catch(() => {})
      const write = work => { order = order.then(work).catch(error => { if (!this.#broken) console.error(error) }) }
      const working = held.work = new Set()
      held.tools = new AbortController()
      let lastWrite = Promise.resolve()
      const spoken = inOrder()
      controller.signal.addEventListener('abort', () => session.close(controller.signal.reason?.message), { once: true })
      session.listen(event => {
        const { type, reply } = event
        this.#tell({ type: 'voice', agent: name, event: type === 'call' ? { ...event, args: undefined } : event })
        for (const fact of spoken(event)) write(() => this.#emit({ ...fact, agent: name }))
        if (type === 'call') {
          const asked = { parts: [{ type: 'call', id: event.call, name: event.name, args: event.args ?? '' }] }
          const writes = this.#tools.get(event.name)?.writes ?? true
          const before = writes ? Promise.all(working) : lastWrite // as in a turn, and none of these rejects
          const signal = AbortSignal.any([controller.signal, held.tools.signal])
          const run = order.then(() => before)
            .then(() => this.#tool({ agent: name, voice: { id: voice, reply, call: event.call }, name: event.name, signal, ...readArgs(asked, 0) }))
            .then(({ outcome }) => said(outcome), error => `It did not run: ${error.message}`)
            .then(output => session.answer(reply, event.call, output))
            .catch(() => {}) // the call is over, and the journal has the outcome
            .finally(() => working.delete(run))
          working.add(run)
          if (writes) lastWrite = run
        }
        if (type === 'ended') controller.abort(stopped('the call ended'))
      })
      held.done = session.closed.then(async why => {
        controller.abort(stopped('the call ended'))
        await Promise.all(working)
        write(() => this.#emit({ type: 'voice.closed', agent: name, why }))
        await order
        this.#calls.delete(name)
      })
      await opened
      return session
    } catch (error) { held.session?.close(); this.#calls.delete(name); throw error }
  }
}

/**
 * Gives what was said in a call as facts, in the order in which it was begun. A transcript of the
 * person often comes after the answer to it, and one that never comes holds up two others at most.
 */
function inOrder() {
  let slots = []
  const slot = key => slots.find(one => one.key === key) ?? slots[slots.push({ key, fact: undefined }) - 1]
  return event => {
    const { type, text, item, reply } = event
    if (type === 'person.started' && item) slot(item)
    if (type === 'reply.started') slot(reply)
    if (type === 'heard' && event.done) slot(item).fact = text.trim() ? { type: 'voice.heard', text } : null
    if (type === 'reply.settled') slot(reply).fact = text.trim() || event.of ? { type: 'voice.said', text, heard: Math.round(event.heard), of: Math.round(event.of), cut: event.status === 'cut' } : null
    const facts = []
    while (slots.length) {
      const [{ key, fact }] = slots
      const waits = fact === undefined && type !== 'ended'
      if (waits && (typeof key === 'number' || slots.filter(({ fact }) => fact).length < 2)) break
      slots = slots.slice(1)
      if (fact) facts.push(fact)
    }
    return facts
  }
}

/** A voice hears words alone, so anything else is named. */
const said = outcome => resultParts(outcome).map(part => part.type === 'text' ? part.text : `(${part.type} ${part.artifact.id} is on the screen)`).join('\n')
