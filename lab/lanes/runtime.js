import { Artifacts } from '../../src/artifacts.js'
import { digest } from '../../src/bytes.js'
import { callsOf, part, Partial, parts, readArgs, textOf } from '../../src/content.js'
import { report, RigError, stopped } from '../../src/errors.js'
import { worthRetrying } from '../../src/http.js'
import { call, stream } from '../../src/model.js'
import { outlet } from '../../src/outlet.js'
import { oneByOne, sleep, until, within } from '../../src/time.js'
import { project, requestOf, resultParts } from './project.js'
import { agentOf, answerTo, fold, isBelow, isGranted, judge, judgeOutcome, mayHave, openOf, recall, recovery, unseen, wakes } from './state.js'

const REVIEW_MS = 5000
const LATE = 8
const plain = value => JSON.parse(JSON.stringify(value))
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
const refused = message => ({ ok: false, ran: 'no', error: { code: 'refused', message } })
const schemas = tools => tools.map(({ name, description, parameters }) => ({ name, description, parameters }))

/**
 * Agents that share one journal. Everything an agent does is a span, and every span takes one path:
 * plugins prepare it, gates decide on it, it is written down, it runs, plugins review what came of
 * it, and that is written down. What the journal holds is what happened; the rest is a view.
 *
 *   tool     { name, description, parameters, writes = true, needs = [], run(args, ctx) }
 *   plugin   { name, prepare?(span, ctx), gate?(span, ctx), review?(span, outcome, ctx) }
 *
 * A plugin that throws closes the way: nothing it could not judge starts or is believed. What a
 * hook calls ends with the hook.
 */
export async function openRuntime({
  store, session = 'main', models, tools = [], plugins = [], capabilities = {},
  artifacts = new Artifacts(store), maxSteps = 50, journals = 'each',
}) {
  const named = new Map(tools.map(tool => [tool.name, tool]))
  if (named.size < tools.length) throw new RigError('setup', 'Two tools have the same name')
  if (!(maxSteps >= 1)) throw new RigError('setup', 'A turn needs a step')
  const release = await store.lock(`session:${session}`)
  let state
  /**
   * What is written one after the other: a lane for each agent, and '' for what they share. `broken` says
   * why nothing can be written in it any more. Lanes never wait for each other.
   */
  const lanes = new Map()
  /** Why the whole session is over, or null. */
  let over = null
  const journalOf = name => journals === 'shared' ? `journal:${session}` : `journal:${session}:${name}`
  const logs = new Map()
  function lane(name) {
    if (!lanes.has(name)) lanes.set(name, { name, queue: oneByOne(), broken: null, changed: Promise.withResolvers() })
    return lanes.get(name)
  }
  function appendTo(log, fact) {
    if (!logs.has(log)) logs.set(log, oneByOne())
    return logs.get(log)(() => store.append(log, fact))
  }
  /** What a stop reaches: { agent, stop(why) } for each turn, for the tools of a call and for each operation outside both. */
  const roots = new Set()
  /** What ends each voice call, by agent. */
  const calls = new Map()
  /** Resolves with what `close` gives, or null while the session is not closing. */
  let closing = null
  const enter = () => { if (closing) throw new RigError('closed', 'The session is closed') }
  /** Replies that stream now, by the number of their request. They are not facts until they end. */
  const partials = new Map()
  const { tell, listen } = outlet()
  const complain = error => { if (!['journal', 'closed'].includes(error?.code)) console.error(error) }

  // --- the journal

  async function write(at, made) {
    const fact = freeze(plain({ ...made, n: state.given + 1, time: Date.now() }))
    const count = judge(state, fact)
    try { await appendTo(journalOf(at.name), fact) } catch (error) {
      // Nobody knows whether it was written, so nothing may follow it in that journal. A restart reads the truth.
      const why = new RigError('journal', `The journal of ${at.name || 'the session'} cannot be written: ${error.message}`, { cause: error })
      for (const one of journals === 'shared' ? [...lanes.values()] : [at]) {
        one.broken = why
        for (const { agent, stop } of [...roots]) if (agent === one.name) stop(why)
        calls.get(one.name)?.abort(why)
        one.changed.resolve()
      }
      tell({ type: 'broken', agent: at.name, message: why.message })
      throw why
    }
    count()
    tell({ type: 'fact', n: fact.n, fact })
    return fact
  }

  /**
   * Writes facts of `name`, one, several or none, and resolves with them. A function is given the state in
   * which its facts will be judged, and no fact of that agent comes between. If `wake()` holds and that
   * leaves the agent with something to do, its turn begins in the same step.
   */
  function emit(name, make, wake) {
    const at = lane(name)
    return at.queue(async () => {
      if (over ?? at.broken) throw over ?? at.broken
      const facts = []
      for (const fact of [await (typeof make === 'function' ? make(state) : make) ?? []].flat()) facts.push(await write(at, fact))
      if (!closing && wake?.() && wakes(state, name)) turn(await write(at, { type: 'began', kind: 'turn', agent: name })).catch(complain)
      if (facts.length) { at.changed.resolve(); at.changed = Promise.withResolvers() }
      return facts
    })
  }

  /** Resolves with what `test(state)` gives once that is something. It looks when facts of `name` were written. */
  async function when(name, test, signal) {
    while (true) {
      const { promise } = lane(name).changed
      let found
      await emit(name, state => { found = test(state) })
      if (found) return found
      await until(signal, promise)
    }
  }

  // --- spans. A scope is { n, agent, signal, begun }: `begun` is what runs in it now.

  function hold({ begun }, work) {
    begun.add(work)
    const over = () => { begun.delete(work) }
    work.then(over, over)
    return work
  }

  /** Does `work(signal)` where a stop of `agent` reaches it. */
  async function rooted(agent, work) {
    const own = new AbortController()
    const root = { agent, stop: why => own.abort(why) }
    roots.add(root)
    try { return await work(own.signal) } finally { roots.delete(root) }
  }

  /** Does `work` in a scope of its own: what it began and did not wait for is stopped, and over before this is. */
  async function scoped(outer, work) {
    const own = new AbortController()
    const scope = { ...outer, signal: AbortSignal.any([outer.signal, own.signal]), begun: new Set() }
    try { return await work(scope) } finally {
      own.abort(stopped('what it was for is over'))
      await Promise.allSettled(scope.begun)
    }
  }

  /** Does `work` for a span that began and gives its outcome. */
  async function run({ n, kind, agent, writes }, signal, work, salvage) {
    try {
      signal.throwIfAborted()
      // Copied and judged before its scope is over, so nothing changes it any more and it can be written down.
      return await scoped({ n, agent, signal }, async scope => judgeOutcome(kind, { ok: true, value: plain(await until(signal, work(scope)) ?? null) }))
    } catch (error) {
      const value = salvage?.()
      return {
        ok: false, ran: writes ? 'maybe' : 'no',
        error: signal.aborted ? { code: 'stopped', message: `It was stopped: ${signal.reason?.message}.` } : report(error),
        ...value && { value: plain(value) },
      }
    }
  }

  /** The one path. Resolves with the span and its outcome, or rejects if it was stopped before it began. */
  const effect = (scope, about, work) => hold(scope, follow(scope, about, work))

  async function follow(scope, { needs = [], refuse, input, seal, salvage, writes = false, ...rest }, work) {
    const { agent, signal } = scope
    signal.throwIfAborted()
    const about = { agent, parent: scope.n, writes, ...rest }
    /** Asks a plugin. A review has its time and runs also after a stop, since what came out must not get past it. */
    const consult = (plugin, hook, ...given) => scoped(scope, async scope => {
      const asked = plugin[hook](...given.map(value => freeze(plain(value))), {
        signal: scope.signal,
        can: grant => isGranted(state, agent, grant),
        messages: () => project(agentOf(state, agent)),
        saved, savedKeys,
        save: (key, value) => hold(scope, emit('', () => {
          scope.signal.throwIfAborted()
          return { type: 'saved', key, value }
        })),
        call: (kind, request) => hold(scope, operation(scope, kind, request)),
      })
      const said = await (hook === 'review' ? within(REVIEW_MS, asked, 'it took too long') : until(signal, asked))
      return said && plain(said)
    })
    /** What the kernel itself refuses, now. */
    const judged = state => {
      const missing = needs.filter(grant => !isGranted(state, agent, grant))
      const why = refuse?.() ?? (missing.length ? `${agent} is not granted ${missing.join(', ')}.` : undefined)
      return why && refused(why)
    }
    let decided = judged(state)
    let by = 'kernel'
    input = freeze(plain(input))
    // All prepare before any decides, and nobody else holds what they made, so what a gate allowed is what runs.
    for (const hook of ['prepare', 'gate']) for (const plugin of plugins) {
      if (decided || !plugin[hook]) continue
      by = plugin.name
      try {
        const said = await consult(plugin, hook, { ...about, input })
        if (hook === 'prepare') input = freeze(plain({ ...input, ...said, ...said?.context && { context: [...input.context ?? [], ...said.context.map(part)] } }))
        else if (said?.refuse !== undefined) decided = refused(String(said.refuse))
        else if (said?.answer !== undefined) {
          decided = judgeOutcome(about.kind, { ok: true, value: about.kind === 'tool' ? parts(said.answer) : said.answer })
        }
      } catch (error) {
        signal.throwIfAborted()
        decided = refused(`${by} could not ${hook === 'gate' ? 'judge' : hook} it: ${error.message}`)
      }
    }

    // It counts as begun once that is written down, so a crash can never hide that it ran.
    const [began] = await emit(agent, async state => {
      signal.throwIfAborted()
      const no = judged(state) // a gate may have taken long, and what it allowed or answered may not be allowed now
      if (no && decided?.ok !== false) [decided, by] = [no, 'kernel']
      return { type: 'began', ...about, input, ...decided ? { by, outcome: decided } : await seal?.(input) }
    })
    if (began.outcome) return began

    let outcome = await run(began, signal, scope => work(began.input, scope), salvage)
    for (const plugin of plugins) {
      if (!plugin.review) continue
      try {
        const next = await consult(plugin, 'review', { ...began, type: undefined }, outcome)
        if (next) outcome = judgeOutcome(about.kind, next)
      } catch (error) {
        // What could not be reviewed is not shown to anyone, not even what it was.
        outcome = { ok: false, ran: outcome.ok ? 'yes' : outcome.ran, error: { code: 'review', message: `The result was held back: ${plugin.name} could not review it.` } }
        console.error(error)
      }
    }
    await emit(agent, { type: 'ended', of: began.n, outcome })
    return { ...began, outcome }
  }

  function modelOf(name) {
    if (!Object.hasOwn(models, name)) throw new RigError('model', `There is no model ${name}`)
    return models[name]
  }

  /** An operation of a model that gives one answer, such as image or embed. It needs the grant `model:<name>`. */
  async function operation(scope, kind, { model, ...request }) {
    if (['chat', 'voice', 'tool', 'turn'].includes(kind)) throw new RigError('unsupported', `${kind} is not a single operation`)
    const { outcome } = await effect(scope, { kind, name: model, needs: [`model:${model}`], input: request }, (input, { signal }) => call(modelOf(model), kind, input, { signal, artifacts }))
    if (!outcome.ok) throw new RigError(outcome.error.code, outcome.error.message, outcome.error)
    return outcome.value
  }

  // --- a turn

  async function turn({ n, agent }) {
    const outcome = await rooted(agent, signal => run({ n, kind: 'turn', agent }, signal, async scope => {
      let all = true
      for (let step = 0; step < maxSteps; step++) {
        await emit(agent, state => {
          scope.signal.throwIfAborted()
          return agentOf(state, agent).waiting.filter(({ mode }) => all || mode !== 'queue').map(message => ({ type: 'taken', turn: n, message: message.n }))
        })
        const { n: reply, outcome: { value: { message } } } = await chat(scope)
        const asked = callsOf(message)
        all = !asked.length
        if (asked.length) {
          const inOrder = sequence()
          const done = await Promise.allSettled(asked.map(({ name }, at) => inOrder(named.get(name)?.writes, () => tool(scope, { reply, at, name, ...readArgs(message, at) }))))
          const failed = done.find(({ status }) => status === 'rejected')
          if (failed) throw failed.reason
        } else if (!agentOf(state, agent).waiting.some(({ mode }) => mode !== 'inform')) {
          if (!textOf(message).trim() && message.stop.reason !== 'stop') throw new RigError('empty', `The model gave no answer (${message.stop.raw}).`)
          return
        }
      }
      throw new RigError('steps', `It took more than ${maxSteps} steps.`)
    }))
    await emit(agent, { type: 'ended', of: n, outcome }, () => true)
  }

  async function chat(scope) {
    for (let attempt = 0; ; attempt++) {
      const { spec } = agentOf(state, scope.agent)
      const model = modelOf(spec.model)
      const partial = new Partial()
      let request
      const span = await effect(scope, {
        kind: 'chat', name: spec.model, input: { tools: spec.tools, context: [], options: spec.options ?? {} },
        // The request is the history and this input, so its digest is enough to check a journal by.
        seal: async input => ({ request: await digest(request = requestOf(agentOf(state, scope.agent), input, named)) }),
        salvage: () => ({ message: partial.finish({ reason: 'aborted' }, { provider: model.provider, model: model.name }) }),
      }, async (_, { n, agent, signal }) => {
        partials.set(n, partial)
        try {
          for await (const event of stream(model, request, { signal, artifacts })) {
            if (event.type === 'end') return { message: event.message, usage: event.usage }
            if (event.type !== 'delta') continue
            partial.add(event)
            tell({ ...event, agent, effect: n })
          }
        } finally { partials.delete(n) }
      })
      if (span.outcome.ok) return span
      scope.signal.throwIfAborted()
      const { error } = span.outcome
      // What it said is out, so asking again would say it twice.
      if (partial.parts.length || attempt >= 2 || !worthRetrying(error)) throw new RigError(error.code, error.message, error)
      await sleep(error.retryAfter ?? 1000 * 2 ** attempt, scope.signal)
    }
  }

  /** `reply` and `at` say where a turn's call was asked for. A call in a voice call has neither. */
  function tool(scope, { reply, at, name, args = {}, error }) {
    const has = () => agentOf(state, scope.agent).spec.tools.includes(name)
    const found = has() ? named.get(name) : undefined
    return effect(scope, {
      kind: 'tool', name, reply, at, writes: found?.writes ?? true, needs: found?.needs, input: { args },
      refuse: () => has() ? error : `There is no tool ${name}.`,
    }, async ({ args }, scope) => parts(await found.run(structuredClone(args), reachOf(found, scope))))
  }

  /** What a tool can reach: its arguments, and what it needs by name. There is no way to anything else. */
  function reachOf({ name, needs = [] }, scope) {
    const need = grant => { if (!needs.includes(grant)) throw new RigError('grant', `${name} does not say that it needs ${grant}`) }
    return {
      agent: scope.agent, signal: scope.signal, artifacts,
      capability(grant) {
        need(grant)
        if (!Object.hasOwn(capabilities, grant)) throw new RigError('grant', `This host has no ${grant}`)
        return capabilities[grant]
      },
      call(kind, request) {
        need(`model:${request.model}`)
        return hold(scope, operation(scope, kind, request))
      },
      /** Asks an agent below this one and waits for its answer: `{ text, artifacts }`. */
      ask(child, message) {
        if (child === scope.agent || !isBelow(state, child, scope.agent)) throw new RigError('grant', `${child} is not below ${scope.agent}`)
        return hold(scope, question(scope, child, message))
      },
    }
  }

  async function question({ n: asker, agent, signal }, child, message) {
    const [{ n }] = await emit(child, () => {
      signal.throwIfAborted()
      return { type: 'message', agent: child, mode: 'join', by: agent, asker, parts: parts(message) }
    }, () => !signal.aborted)
    try {
      const { error, ...answer } = await when(child, state => answerTo(agentOf(state, child), n), signal)
      if (error) throw new RigError('agent', `${child} gave no answer. ${error}`)
      return answer
    } finally { // nobody waits for it any more, so it is not asked for
      await emit(child, state => agentOf(state, child).waiting.some(one => one.n === n) ? { type: 'recalled', agent: child, message: n } : null).catch(() => {})
    }
  }

  // --- what a host can do

  const saved = key => state.saved.get(key)
  const savedKeys = () => [...state.saved.keys()]
  const save = (key, value) => emit('', { type: 'saved', key, value })

  /**
   * Stops `names` and all below them, whatever their tools do. A call goes on, without its tools.
   * Resolves with what the user had sent and no model saw.
   */
  async function halt(names, why) {
    const reached = name => names.some(top => isBelow(state, name, top))
    const cut = () => { for (const { agent, stop } of [...roots]) if (reached(agent)) stop(stopped(why)) }
    cut() // at once, and again for what is just being written down
    const back = []
    // Each by itself, so one that cannot be written keeps none of the others from ending.
    const done = await Promise.allSettled([...state.agents.values()].filter(({ name }) => reached(name)).map(async one => {
      let going
      await emit(one.name, state => {
        cut()
        going = [...state.open.values()].filter(({ kind, agent }) => kind !== 'voice' && agent === one.name).map(({ n }) => n)
        back.push(...unseen([one]))
        return recall([one])
      })
      await when(one.name, state => !going.some(n => state.open.has(n)))
    }))
    const failed = done.find(({ status }) => status === 'rejected')
    if (failed) throw failed.reason
    return back.sort((a, b) => a.n - b.n).map(textOf)
  }

  /**
   * Opens a call with an agent whose spec names a `voice` model. The call belongs to the runtime and
   * not to whoever shows it, so it goes on while an interface is replaced. Give `player` to hear it.
   */
  async function talk(agent, { player, setup = {}, signal } = {}) {
    enter()
    const { spec, log } = agentOf(state, agent)
    if (!spec.voice) throw new RigError('unsupported', `${agent} has no voice model`)
    if (calls.has(agent)) throw new RigError('busy', `${agent} is on a call`)
    const end = new AbortController()
    let tools = new AbortController()
    const root = { agent, stop(why) { tools.abort(why); tools = new AbortController() } } // the call itself goes on
    const over = () => { calls.delete(agent); roots.delete(root) }
    calls.set(agent, end)
    roots.add(root)
    try {
      const session = await call(modelOf(spec.voice), 'voice', {
        ...setup, instructions: spec.system, history: project({ log }), tools: schemas(spec.tools.map(name => named.get(name))),
      }, { player, artifacts, signal: AbortSignal.any([end.signal, ...signal ? [signal] : []]) })
      const hangUp = () => session.close(end.signal.reason.message)
      if (end.signal.aborted) hangUp()
      else end.signal.addEventListener('abort', hangUp, { once: true })
      const [{ n }] = await emit(agent, () => {
        end.signal.throwIfAborted()
        return { type: 'began', kind: 'voice', agent, name: spec.voice }
      }).catch(error => { session.close(error.message); throw error })
      const begun = new Set()
      const inOrder = sequence()
      const spoken = transcript()
      session.listen(event => {
        const { type, reply, call, name, args } = event
        tell({ type: 'voice', agent, event: type === 'call' ? { type, reply, call, name } : event })
        for (const fact of spoken(event)) emit(agent, { ...fact, agent }).catch(complain)
        if (type !== 'call') return
        const scope = { n, agent, begun, signal: AbortSignal.any([end.signal, tools.signal]) }
        const asked = { parts: [{ type: 'call', args: args ?? '' }] }
        hold(scope, inOrder(named.get(name)?.writes, () => tool(scope, { name, ...readArgs(asked, 0) })
          .then(({ outcome }) => aloud(outcome), error => `It did not run: ${error.message}`)
          .then(output => session.answer(reply, call, output))
          .catch(() => {}))) // the call is over, and the journal has the outcome
      })
      session.closed.then(async why => {
        end.abort(stopped('the call ended'))
        await Promise.allSettled(begun)
        await emit(agent, { type: 'ended', of: n, outcome: { ok: true, value: { why } } })
      }).catch(complain).finally(over)
      return session
    } catch (error) { over(); throw error }
  }

  async function finish() {
    let back = []
    for (const call of calls.values()) call.abort(stopped('the program ended'))
    try {
      back = await halt([...state.agents.keys()], 'the program ended')
      await Promise.allSettled([...state.agents.keys()].map(name => when(name, state => ![...state.open.values()].some(({ agent }) => agent === name))))
    } catch (error) { complain(error) }
    over ??= new RigError('closed', 'The session is closed')
    await release()
    return back
  }

  /** Every journal of the session as one history. */
  async function facts() {
    const names = ['', ...await store.get(`agents:${session}`) ?? []]
    const all = await Promise.all((journals === 'shared' ? [''] : names).map(name => store.read(journalOf(name))))
    return all.flat().sort((a, b) => a.n - b.n)
  }
  try { state = fold(await facts()) } catch (error) { await release(); throw error }
  /** What was typed before a crash and no model saw. It is the user's again. */
  const recalled = unseen([...state.agents.values()]).map(textOf)
  try {
    const left = Object.groupBy(recovery(state), fact => fact.agent ?? state.open.get(fact.of).agent)
    await Promise.all(Object.entries(left).map(([name, facts]) => emit(name, facts)))
  } catch (error) { await release(); throw error }

  return {
    artifacts, recalled, saved, savedKeys, save, talk,

    /** Creates an agent, or changes one. A child can never be granted more than its parent has. */
    async agent(name, { model, voice, system, tools = [], grants = [], options, parent }) {
      enter()
      for (const one of [model, voice]) if (one !== undefined) modelOf(one)
      for (const tool of tools) if (!named.has(tool)) throw new RigError('tool', `There is no tool ${tool}`)
      const spec = { model, voice, system, tools, grants, options, parent }
      mayHave(state, spec)
      // Its journal has to be found after a crash, so its name is written before anything is in it.
      if (!state.agents.has(name)) await lane('').queue(async () => {
        const known = await store.get(`agents:${session}`) ?? []
        if (!known.includes(name)) await store.set(`agents:${session}`, [...known, name])
      })
      await emit(name, () => { mayHave(state, spec); return { type: 'agent', agent: name, spec } })
    },

    /**
     * Sends a message and returns its number. `join` goes with the running turn's next request, `queue`
     * once that turn would end, `inform` with whatever request comes next, asking for none itself.
     */
    async send(agent, message, { mode = 'join', by = 'user' } = {}) {
      enter()
      const [{ n }] = await emit(agent, { type: 'message', agent, mode, by, parts: parts(message) }, () => true)
      return n
    },
    async stop(agent, why = 'the user stopped it') {
      agentOf(state, agent)
      return halt([agent], why)
    },
    /** Resolves once `agent` has nothing left to do. */
    idle: async agent => { await when(agent, state => !openOf(state, agent, 'turn')) },

    /** Runs one operation for `agent` outside any turn, such as to fill its memory. */
    async call(agent, kind, request, { signal } = {}) {
      enter()
      return rooted(agent, own => operation({ agent, begun: new Set(), signal: signal ? AbortSignal.any([own, signal]) : own }, kind, request))
    },

    /** Calls `listener` with each fact (`fact`) and each piece of a reply (`delta`) from now on. */
    watch: listen,
    facts,
    messages: agent => project(agentOf(state, agent)),
    /** All there is to show, as plain data. With `watch` in the same step, nothing is missed or doubled. */
    view: () => structuredClone({
      n: state.n,
      agents: [...state.agents.values()].map(({ name, spec, log, waiting }) => {
        const open = [...state.open.values()].filter(({ agent }) => agent === name)
        const partial = open.find(({ n }) => partials.has(n))
        return {
          name, log, waiting, open, parent: spec.parent, model: spec.model, simulated: Boolean(models[spec.model]?.simulated),
          partial: partial ? { effect: partial.n, parts: partials.get(partial.n).parts } : null,
        }
      }),
    }),

    /** Stops everything, writes the last facts and lets go of the session. Resolves as `stop` does. */
    close() {
      if (!closing) {
        const { promise, resolve } = Promise.withResolvers()
        closing = promise // before anything hears of it and closes again
        resolve(finish())
      }
      return closing
    },
  }
}

/** Runs calls in the order they were asked for: reads side by side, and a write alone. */
function sequence() {
  let before = []
  let write = Promise.resolve()
  return (writes = true, work) => {
    const next = (writes ? Promise.all(before) : write).then(work)
    if (writes) { write = next; before = [next] } else before.push(next)
    return next
  }
}

/**
 * Gives what was said in a call as facts, in the order in which it was begun. A transcript of the
 * person often comes after the answer to it, that of a short word even after the next answer. One that
 * never comes holds up others until there are LATE of them.
 */
function transcript() {
  let slots = []
  const slot = key => slots.find(one => one.key === key) ?? slots[slots.push({ key, fact: undefined }) - 1]
  return event => {
    const { type, text, item, reply } = event
    if (type === 'person.started' && item) slot(item)
    if (type === 'reply.started') slot(reply)
    if (type === 'heard' && event.done) slot(item).fact = text.trim() ? { type: 'heard', text } : null
    if (type === 'reply.settled') slot(reply).fact = text.trim() || event.of ? { type: 'said', text, heard: Math.round(event.heard), of: Math.round(event.of), cut: event.status === 'cut' } : null
    const facts = []
    while (slots.length) {
      const [{ key, fact }] = slots
      const waits = fact === undefined && type !== 'ended'
      if (waits && (typeof key === 'number' || slots.filter(({ fact }) => fact).length < LATE)) break
      slots = slots.slice(1)
      if (fact) facts.push(fact)
    }
    return facts
  }
}

/** A voice hears words alone, so anything else is named. */
const aloud = outcome => resultParts(outcome).map(part => part.type === 'text' ? part.text : `(${part.type} ${part.artifact.id} is on the screen)`).join('\n')
