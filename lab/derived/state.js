import { artifactsOf, callsOf, textOf } from '../../src/content.js'
import { RigError } from '../../src/errors.js'

/**
 * The session as a fold over its journal. A fact is what happened, never what should happen, and is
 * plain JSON. Its place in the journal, from 1, is its name: a message, a turn, a tool call and a
 * voice call are all known by the number `n` of the fact that began them.
 *
 *   agent     { agent, spec }                      message   { agent, mode, by, parts, asker? }
 *   taken     { turn, message }                    recalled  { agent, message }
 *   began     { kind, agent, parent?, ... }        ended     { of, outcome }
 *   heard     { agent, text }                      said      { agent, text, heard, of, cut }
 *   saved     { key, value }
 *
 * Whatever takes time is a span, from `began` to `ended`: a `turn`, a `voice` call, and in them a
 * `chat` request, a `tool` or an operation of a model. A span ends after every span in it. One that
 * was decided before it ran has its `outcome` in `began` and never ends.
 *
 * An outcome is { ok: true, value } or { ok: false, ran: 'no' | 'maybe' | 'yes', error, value? }.
 * `asker` is the tool that waits for the answer to a message.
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

const lastReply = agent => agent.log.findLast(({ kind }) => kind === 'reply')
const answered = agent => !lastReply(agent)?.results.includes(null)

function waitingFor(agent, n) {
  const message = agent.waiting.find(one => one.n === n)
  must(message, `Message ${n} is not waiting`)
  return message
}

/** Judges the outcome of a span and returns what puts it where the conversation wants it. */
function settle(state, { n: of, kind, agent: name, reply, at }, outcome, n) {
  judgeOutcome(kind, outcome)
  const { log } = agentOf(state, name)
  switch (kind) {
    case 'turn': return () => {
      // What it asked for and never got has a result too, or no model would read the conversation.
      const last = lastReply({ log })
      if (last) last.results = last.results.map(result => result ?? { ok: false, ran: 'no', error: { code: 'stopped', message: 'It did not run: the request had ended.' } })
      log.push({ kind: 'ended', n, outcome })
    }
    case 'voice': return () => { log.push({ kind: 'hung-up', n, outcome }) }
    case 'tool': return () => {
      if (reply === undefined) log.findLast(entry => entry.n === of).outcome = outcome
      else lastReply({ log }).results[at] = outcome
    }
    case 'chat': {
      const message = outcome.value?.message
      if (!message || !(outcome.ok || message.parts.length)) return () => {}
      // The calls of a reply that was stopped are never run.
      const results = outcome.ok ? callsOf(message).map(() => null) : []
      return () => { log.push({ kind: 'reply', n: of, message, stopped: !outcome.ok, results }) }
    }
    default: return () => {}
  }
}

/**
 * Up to its `yield` each rule throws if its fact cannot have happened. After it, it changes the state and
 * cannot fail. So a fact can be judged, then written down, and only then count.
 */
const RULES = {
  /** `spec`: { model?, voice?, system?, tools: [name], grants: [name], options?, parent? } */
  *agent(state, { agent: name, spec }) {
    const old = state.agents.get(name)
    if (old) must(old.spec.parent === spec.parent, 'An agent keeps its parent')
    must(typeof name === 'string' && name, 'An agent needs a name')
    const parent = spec.parent === undefined ? null : agentOf(state, spec.parent) // it is there first, so no agent is above itself
    const more = parent ? spec.grants.filter(grant => !parent.spec.grants.includes(grant)) : []
    must(!more.length, `${spec.parent} cannot grant what it does not have: ${more.join(', ')}`)
    yield
    if (old) old.spec = spec
    else state.agents.set(name, { name, spec, log: [], waiting: [] })
  },

  *message(state, { n, agent, mode, by, parts, asker }) {
    must(['join', 'queue', 'inform'].includes(mode), `No such mode: ${mode}`)
    must(parts?.length, 'A message needs content')
    const { waiting } = agentOf(state, agent)
    yield
    waiting.push({ n, mode, by, parts, asker })
  },
  *recalled(state, { agent: name, message }) {
    const agent = agentOf(state, name)
    const one = waitingFor(agent, message)
    yield
    agent.waiting = agent.waiting.filter(other => other !== one)
  },
  *taken(state, { turn, message }) {
    const span = state.open.get(turn)
    must(span?.kind === 'turn', `Turn ${turn} is not running`)
    const agent = agentOf(state, span.agent)
    must(isEmpty(state, turn) && answered(agent), 'A message never splits a call from its result')
    const one = waitingFor(agent, message)
    yield
    const { n, by, parts } = one
    agent.waiting = agent.waiting.filter(other => other !== one)
    agent.log.push({ kind: 'message', n, by, parts })
  },

  /**
   * `input` is what a span was given in the end. A tool call in a turn names the `reply` that asked
   * and its place `at`: ids are the provider's and may repeat.
   */
  *began(state, span) {
    const { n, kind, agent: name, parent, reply, at, outcome, input } = span
    const agent = agentOf(state, name)
    const above = state.open.get(parent)
    must(parent === undefined || above?.agent === name, `${parent} is not open`)
    if (kind === 'turn' || kind === 'voice') must(!above && !openOf(state, name, kind), `${name} has a ${kind} already`)
    if (kind === 'chat') must(above?.kind === 'turn' && isEmpty(state, parent) && answered(agent), 'The model is asked once everything it asked for is answered')
    if (kind === 'tool') {
      const last = lastReply(agent)
      must(reply === undefined ? above?.kind === 'voice' : above?.kind === 'turn' && last?.n === reply && last.results[at] === null, 'There is no such call to run')
    }
    const put = outcome && settle(state, span, outcome, n)
    yield
    if (kind === 'tool' && reply === undefined) agent.log.push({ kind: 'call', n, name: span.name, input, outcome: null })
    if (outcome) put()
    else state.open.set(n, span)
  },
  *ended(state, { n, of, outcome }) {
    const span = state.open.get(of)
    must(span, `${of} is not open`)
    must(isEmpty(state, of), `${of} ends after all that is in it`)
    if (span.kind === 'turn' && outcome.ok) {
      const agent = agentOf(state, span.agent)
      must(agent.log.at(-1)?.kind !== 'message' && lastReply(agent)?.results.length === 0, 'A turn is answered by a reply that asks for nothing')
    }
    const put = settle(state, span, outcome, n)
    yield
    state.open.delete(of)
    put()
  },

  *heard(state, { n, agent, text }) {
    must(openOf(state, agent, 'voice'), `${agent} is on no call`)
    yield
    agentOf(state, agent).log.push({ kind: 'heard', n, text })
  },
  *said(state, { n, agent, text, heard, of, cut }) {
    must(openOf(state, agent, 'voice'), `${agent} is on no call`)
    yield
    agentOf(state, agent).log.push({ kind: 'said', n, text, heard, of, cut })
  },

  *saved(state, { key, value }) {
    must(typeof key === 'string', 'What is saved needs a key')
    yield
    if (value === undefined || value === null) state.saved.delete(key)
    else state.saved.set(key, value)
  },
}

/** Throws if `fact` cannot come next, and otherwise returns the function that lets it count. */
export function judge(state, fact) {
  must(Object.hasOwn(RULES, fact?.type), `No such fact: ${fact?.type}`)
  const n = state.n + 1
  const rule = RULES[fact.type](state, { ...fact, n })
  rule.next()
  return () => { rule.next(); state.n = n }
}

/** The state a journal leads to. A journal that cannot have happened is refused whole. */
export function fold(facts) {
  const state = newState()
  for (const fact of facts) try { judge(state, fact)() } catch (error) { throw new RigError('journal', `Fact ${state.n + 1} cannot have happened: ${error.message}`, { cause: error }) }
  return state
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
  const last = log.findLast(({ kind }) => kind === 'ended')
  const stopped = ['stopped', 'interrupted'].includes(last?.outcome.error?.code)
  return mode !== 'inform' && (by === 'user' || asker !== undefined || !stopped || n > last.n)
}
export const wakes = (state, name) => !openOf(state, name, 'turn') && agentOf(state, name).waiting.some(message => starts(agentOf(state, name), message))

/**
 * What an agent in a turn does next, whoever asks and however it came here:
 *
 *   { run: reply, at }   the places of its last reply that have no result yet
 *   { ask, take }        a request to the model, after it took these messages
 *   { end: reply }       nothing: this was its answer
 */
export function nextOf({ log, waiting }) {
  const from = log.findLastIndex(({ kind }) => kind === 'reply' || kind === 'ended')
  const last = log[from]
  const results = last?.kind === 'reply' ? last.results : []
  if (results.includes(null)) return { run: last, at: results.flatMap((result, at) => result ? [] : [at]) }
  const take = waiting.filter(({ mode }) => !results.length || mode !== 'queue')
  const isNew = results.length > 0 || log.slice(from + 1).some(({ kind }) => kind === 'message')
  return isNew || take.some(({ mode }) => mode !== 'inform') ? { ask: true, take } : { end: last }
}

/** What came of message `n`: null while it is open, or { error } or { text, artifacts }. */
export function answerTo({ log, waiting }, n) {
  if (waiting.some(message => message.n === n)) return null
  const from = log.findIndex(entry => entry.kind === 'message' && entry.n === n)
  if (from < 0) return { error: 'It was stopped first.' }
  // Its answer is the first reply after it that asks for nothing: a later one may be to someone else.
  const to = log.findIndex(({ kind, stopped, results }, at) => at > from && (kind === 'ended' || (kind === 'reply' && !stopped && !results.length)))
  if (to < 0) return null
  if (log[to].kind === 'ended') return { error: log[to].outcome.error?.message ?? 'It gave no answer.' }
  const replies = log.slice(from, to + 1).filter(({ kind }) => kind === 'reply')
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
 * said to have perhaps happened, and what the user typed and no model saw goes back to the user. With
 * `carryOn` turns stay open and messages stay where they are: what is next follows from the state.
 */
export const recovery = (state, carryOn = false) => [
  ...spans(state).reverse().filter(({ kind }) => !carryOn || kind !== 'turn').map(({ n, writes }) => ({
    type: 'ended', of: n, outcome: { ok: false, ran: writes ? 'maybe' : 'no', error: { code: 'interrupted', message: 'The program was restarted meanwhile.' } },
  })),
  ...carryOn ? [] : recall([...state.agents.values()]),
]
