import { artifactsOf, callsOf, textOf } from '../../src/content.js'
import { RigError } from '../../src/errors.js'

/**
 * The session as a value. `evolve(state, fact)` gives the state after a fact, or throws if it cannot come
 * next. It changes nothing, so a fact counts when the state it leads to is taken, which is after it was
 * written down. A fact is what happened, and plain JSON. Its place in the journal, from 1, is its name.
 *
 *   agent     { agent, spec }                      message   { agent, mode, by, parts, asker? }
 *   taken     { turn, message }                    recalled  { agent, message }
 *   began     { kind, agent, parent?, ... }        ended     { of, outcome }
 *   heard     { agent, text }                      said      { agent, text, heard, of, cut }
 *   saved     { key, value }
 *
 * Whatever takes time is a span, from `began` to `ended`: a `turn`, a `voice` call, and in them a
 * `chat` request, a `tool` or an operation of a model. A span ends after every span in it. One that
 * was decided before it ran has its `outcome` in `began` and never ends. `asker` is the tool that
 * waits for the answer to a message.
 *
 * An outcome is { ok: true, value } or { ok: false, ran: 'no' | 'maybe' | 'yes', error, value? }.
 *
 * An agent is { name, spec, waiting, owes, log }. `owes` is what its last reply asked for: the number of
 * `calls` and the places `left` that nothing has begun, or null. `log` is the newest entry and what was
 * before it, so it grows without a copy.
 */
export const newState = () => ({ n: 0, agents: new Map(), open: new Map(), saved: new Map() })

const must = (holds, why) => { if (!holds) throw new RigError('fact', why) }
const areParts = value => Array.isArray(value) && value.every(part => typeof part?.type === 'string' && (part.type !== 'call' || typeof part.args === 'string'))

/** Returns `outcome`, or throws unless a span of this kind can have it, whoever made it. */
export function judgeOutcome(kind, outcome) {
  const { ok, value, error } = outcome
  must(ok === true || (ok === false && typeof error?.message === 'string'), 'That is no outcome')
  if (ok && kind === 'tool') must(areParts(value), 'A tool gives parts')
  if (kind === 'chat' && (ok || value)) must(areParts(value?.message?.parts) && value.message.stop, 'A model gives a message')
  return outcome
}

export function agentOf(state, name) {
  const agent = state.agents.get(name)
  must(agent, `There is no agent ${name}`)
  return agent
}
const spans = state => [...state.open.values()]
/** The open turn or voice call of an agent. There is one of each at most. */
export const openOf = (state, name, kind) => spans(state).find(span => span.agent === name && span.kind === kind)
const isEmpty = (state, n) => !spans(state).some(({ parent }) => parent === n)

/** `state` with changes to one agent, and nothing else. */
const change = (state, name, changes) => ({ ...state, agents: new Map(state.agents).set(name, { ...state.agents.get(name), ...changes }) })
const grown = ({ log }, entry) => entry ? { log: { entry, before: log } } : {}
const without = (map, key) => { const next = new Map(map); next.delete(key); return next }
function leave({ waiting }, n) {
  const message = waiting.find(one => one.n === n)
  must(message, `Message ${n} is not waiting`)
  return [message, waiting.filter(one => one !== message)]
}

/** What the conversation keeps of the outcome of a span, and what is owed after it. */
function settled(state, { n: of, kind, agent: name, reply, at }, outcome, n) {
  judgeOutcome(kind, outcome)
  const agent = agentOf(state, name)
  const message = outcome.value?.message
  if (kind === 'turn') return { ...grown(agent, { kind: 'ended', n, outcome }), owes: null }
  if (kind === 'voice') return grown(agent, { kind: 'hung-up', n, outcome })
  if (kind === 'tool') return grown(agent, { kind: 'result', n, of: reply === undefined ? of : `${reply}/${at}`, outcome })
  if (kind !== 'chat' || !message || !(outcome.ok || message.parts.length)) return {}
  // The calls of a reply that was stopped are never run.
  const calls = outcome.ok ? callsOf(message).length : 0
  return { ...grown(agent, { kind: 'reply', n: of, message, stopped: !outcome.ok }), owes: outcome.ok ? { reply: of, calls, left: Array.from({ length: calls }, (_, at) => at) } : null }
}

const RULES = {
  /** `spec`: { model?, voice?, system?, tools: [name], grants: [name], options?, parent? } */
  agent(state, { agent: name, spec }) {
    const old = state.agents.get(name)
    if (old) must(old.spec.parent === spec.parent, 'An agent keeps its parent')
    must(typeof name === 'string' && name, 'An agent needs a name')
    const parent = spec.parent === undefined ? null : agentOf(state, spec.parent) // it is there first, so no agent is above itself
    const more = parent ? spec.grants.filter(grant => !parent.spec.grants.includes(grant)) : []
    must(!more.length, `${spec.parent} cannot grant what it does not have: ${more.join(', ')}`)
    return change(state, name, old ? { spec } : { name, spec, waiting: [], owes: null, log: null })
  },

  message(state, { n, agent, mode, by, parts, asker }) {
    must(['join', 'queue', 'inform'].includes(mode), `No such mode: ${mode}`)
    must(parts?.length, 'A message needs content')
    return change(state, agent, { waiting: [...agentOf(state, agent).waiting, { n, mode, by, parts, asker }] })
  },
  recalled: (state, { agent, message }) => change(state, agent, { waiting: leave(agentOf(state, agent), message)[1] }),
  taken(state, { turn, message }) {
    const span = state.open.get(turn)
    must(span?.kind === 'turn', `Turn ${turn} is not running`)
    const agent = agentOf(state, span.agent)
    must(isEmpty(state, turn) && !agent.owes?.left.length, 'A message never splits a call from its result')
    const [{ n, by, parts }, waiting] = leave(agent, message)
    return change(state, span.agent, { waiting, owes: null, ...grown(agent, { kind: 'message', n, by, parts }) })
  },

  /**
   * `input` is what a span was given in the end. A tool call in a turn names the `reply` that asked
   * and its place `at`: ids are the provider's and may repeat.
   */
  began(state, span) {
    const { n, kind, agent: name, parent, reply, at, outcome, input } = span
    const agent = agentOf(state, name)
    const above = state.open.get(parent)
    must(parent === undefined || above?.agent === name, `${parent} is not open`)
    if (kind === 'turn' || kind === 'voice') must(!above && !openOf(state, name, kind), `${name} has a ${kind} already`)
    if (kind === 'chat') must(above?.kind === 'turn' && isEmpty(state, parent) && !agent.owes?.left.length, 'The model is asked once everything it asked for is answered')
    let next = state
    if (kind === 'tool' && reply === undefined) {
      must(above?.kind === 'voice', 'There is no such call to run')
      next = change(state, name, grown(agent, { kind: 'call', n, name: span.name, input }))
    } else if (kind === 'tool') {
      must(above?.kind === 'turn' && agent.owes?.reply === reply && agent.owes.left.includes(at), 'There is no such call to run')
      next = change(state, name, { owes: { ...agent.owes, left: agent.owes.left.filter(one => one !== at) } })
    }
    return outcome ? change(next, name, settled(next, span, outcome, n)) : { ...next, open: new Map(state.open).set(n, span) }
  },
  ended(state, { n, of, outcome }) {
    const span = state.open.get(of)
    must(span, `${of} is not open`)
    must(isEmpty(state, of), `${of} ends after all that is in it`)
    if (span.kind === 'turn' && outcome.ok) must(agentOf(state, span.agent).owes?.calls === 0, 'A turn is answered by a reply that asks for nothing')
    return { ...change(state, span.agent, settled(state, span, outcome, n)), open: without(state.open, of) }
  },

  heard: (state, { n, agent, text }) => spoken(state, agent, { kind: 'heard', n, text }),
  said: (state, { n, agent, text, heard, of, cut }) => spoken(state, agent, { kind: 'said', n, text, heard, of, cut }),

  saved(state, { key, value }) {
    must(typeof key === 'string', 'What is saved needs a key')
    return { ...state, saved: value === undefined || value === null ? without(state.saved, key) : new Map(state.saved).set(key, value) }
  },
}
function spoken(state, name, entry) {
  must(openOf(state, name, 'voice'), `${name} is on no call`)
  return change(state, name, grown(agentOf(state, name), entry))
}

export function evolve(state, fact) {
  must(Object.hasOwn(RULES, fact?.type), `No such fact: ${fact?.type}`)
  const n = state.n + 1
  return { ...RULES[fact.type](state, { ...fact, n }), n }
}

/** The state a journal leads to. A journal that cannot have happened is refused whole. */
export const fold = facts => facts.reduce((state, fact) => {
  try { return evolve(state, fact) } catch (error) { throw new RigError('journal', `Fact ${state.n + 1} cannot have happened: ${error.message}`, { cause: error }) }
}, newState())

const NOT_RUN = { ok: false, ran: 'no', error: { code: 'stopped', message: 'It did not run: the request had ended.' } }
const known = new WeakMap()
/** The conversation from its start, each call with its result. A log never changes, so neither does this. */
export function entriesOf({ log }) {
  if (!log) return []
  if (!known.has(log)) {
    const results = new Map()
    const entries = []
    let over = false // whether the turn of what comes next in this walk, which goes back, has ended
    for (let at = log; at; at = at.before) {
      const { entry } = at
      if (entry.kind === 'ended') over = true
      if (entry.kind === 'result') results.set(entry.of, entry.outcome)
      else if (entry.kind === 'call') entries.push({ ...entry, outcome: results.get(entry.n) ?? null })
      else if (entry.kind !== 'reply') entries.push(entry)
      else entries.push({ ...entry, results: entry.stopped ? [] : callsOf(entry.message).map((_, place) => results.get(`${entry.n}/${place}`) ?? (over ? NOT_RUN : null)) })
    }
    known.set(log, entries.reverse())
  }
  return known.get(log)
}

/** The agent `name` and all above it, the nearest first. */
function* upwards(state, name) {
  for (let agent = state.agents.get(name); agent; agent = state.agents.get(agent.spec.parent)) yield agent
}
/** Whether `name` is `ancestor` or below it. */
export const isBelow = (state, name, ancestor) => [...upwards(state, name)].some(agent => agent.name === ancestor)
/** Whether an agent may use `grant` now. A grant taken from a parent is gone below it too. */
export const isGranted = (state, name, grant) => state.agents.has(name) && [...upwards(state, name)].every(({ spec }) => spec.grants.includes(grant))

/** Whether a message that waits may start a turn. What an agent sent before a stop waits, unless it waits for the answer. */
function starts({ log }, { n, mode, by, asker }) {
  while (log && log.entry.kind !== 'ended') log = log.before
  const stopped = ['stopped', 'interrupted'].includes(log?.entry.outcome.error?.code)
  return mode !== 'inform' && (by === 'user' || asker !== undefined || !stopped || n > log.entry.n)
}
export const wakes = (state, name) => !openOf(state, name, 'turn') && agentOf(state, name).waiting.some(message => starts(agentOf(state, name), message))

/** What came of message `n`: null while it is open, or { error } or { text, artifacts }. */
export function answerTo(agent, n) {
  if (agent.waiting.some(message => message.n === n)) return null
  const log = entriesOf(agent)
  const from = log.findIndex(entry => entry.kind === 'message' && entry.n === n)
  if (from < 0) return { error: 'It was stopped first.' }
  const to = log.findIndex((entry, at) => at > from && entry.kind === 'ended')
  if (to < 0) return null
  if (!log[to].outcome.ok) return { error: log[to].outcome.error.message }
  const replies = log.slice(from, to).filter(({ kind }) => kind === 'reply')
  return {
    text: textOf(replies.at(-1).message),
    artifacts: replies.flatMap(({ results }) => results.flatMap(({ ok, value }) => ok ? artifactsOf(value) : [])),
  }
}

const waitingAt = (agents, test) => agents.flatMap(({ name, waiting }) => waiting.filter(test).map(message => ({ ...message, agent: name })))
/** What the users sent that no model saw. */
export const unseen = agents => waitingAt(agents, ({ by }) => by === 'user')
/** The facts that give back what users sent and questions nobody will wait for. What else agents sent stays. */
export const recall = agents => waitingAt(agents, ({ by, asker }) => by === 'user' || asker !== undefined).map(({ agent, n }) => ({ type: 'recalled', agent, message: n }))

/**
 * The facts that close what a crash left open. Nothing runs again. What may change the world is
 * said to have perhaps happened, and what the user typed and no model saw goes back to the user.
 */
export const recovery = state => [
  ...spans(state).reverse().map(({ n, writes }) => ({
    type: 'ended', of: n, outcome: { ok: false, ran: writes ? 'maybe' : 'no', error: { code: 'interrupted', message: 'The program was restarted meanwhile.' } },
  })),
  ...recall([...state.agents.values()]),
]
