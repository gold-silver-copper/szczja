import { artifactsOf, callsOf, textOf } from '../content.js'
import { RigError } from '../errors.js'

/**
 * The session as a fold over its journal. A fact is what happened, never what should happen, and is
 * plain JSON. Its place in the journal, from 1, is its name: a message, a turn, a tool call and a
 * voice call are all known by the number `n` of the fact that began them.
 *
 *   agent     { agent, spec }                      message   { agent, mode, by, parts }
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
 */
export const newState = () => ({ n: 0, agents: new Map(), open: new Map(), saved: new Map() })

const must = (holds, why) => { if (!holds) throw new RigError('fact', why) }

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

/** Takes a message out of those that wait. */
function leave(agent, n) {
  const message = agent.waiting.find(one => one.n === n)
  must(message, `Message ${n} is not waiting`)
  agent.waiting = agent.waiting.filter(one => one !== message)
  return message
}

/** Puts the outcome of a span where the conversation wants it. */
function settle(state, { n: of, kind, agent: name, reply, at }, outcome, n) {
  const { log } = agentOf(state, name)
  if (kind === 'turn') {
    // What it asked for and never got has a result too, or no model would read the conversation.
    const last = lastReply({ log })
    if (last) last.results = last.results.map(result => result ?? { ok: false, ran: 'no', error: { code: 'stopped', message: 'It did not run: the request had ended.' } })
    log.push({ kind: 'ended', n, outcome })
  } else if (kind === 'voice') log.push({ kind: 'hung-up', n, outcome })
  else if (kind === 'tool' && reply === undefined) log.findLast(entry => entry.n === of).outcome = outcome
  else if (kind === 'tool') lastReply({ log }).results[at] = outcome
  else if (kind === 'chat' && outcome.value?.message && (outcome.ok || outcome.value.message.parts.length)) {
    const { message } = outcome.value
    // The calls of a reply that was stopped are never run.
    log.push({ kind: 'reply', n: of, message, stopped: !outcome.ok, results: outcome.ok ? callsOf(message).map(() => null) : [] })
  }
}

/** Each throws before it changes anything if its fact cannot have happened. */
const RULES = {
  /** `spec`: { model?, voice?, system?, tools: [name], grants: [name], options?, parent? } */
  agent(state, { agent: name, spec }) {
    const old = state.agents.get(name)
    if (old) must(old.spec.parent === spec.parent, 'An agent keeps its parent')
    const more = spec.parent ? spec.grants.filter(grant => !agentOf(state, spec.parent).spec.grants.includes(grant)) : []
    must(!more.length, `${spec.parent} cannot grant what it does not have: ${more.join(', ')}`)
    if (old) old.spec = spec
    else state.agents.set(name, { name, spec, log: [], waiting: [] })
  },

  message(state, { n, agent, mode, by, parts }) {
    must(['join', 'queue', 'inform'].includes(mode), `No such mode: ${mode}`)
    must(parts?.length, 'A message needs content')
    agentOf(state, agent).waiting.push({ n, mode, by, parts })
  },
  recalled(state, { agent, message }) { leave(agentOf(state, agent), message) },
  taken(state, { turn, message }) {
    const span = state.open.get(turn)
    must(span?.kind === 'turn', `Turn ${turn} is not running`)
    const agent = agentOf(state, span.agent)
    must(isEmpty(state, turn) && answered(agent), 'A message never splits a call from its result')
    const { n, by, parts } = leave(agent, message)
    agent.log.push({ kind: 'message', n, by, parts })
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
    if (kind === 'chat') must(above?.kind === 'turn' && isEmpty(state, parent) && answered(agent), 'The model is asked once everything it asked for is answered')
    if (kind === 'tool') {
      const last = lastReply(agent)
      must(reply === undefined ? above?.kind === 'voice' : above?.kind === 'turn' && last?.n === reply && last.results[at] === null, `There is no such call to run`)
      if (reply === undefined) agent.log.push({ kind: 'call', n, name: span.name, input, outcome: null })
    }
    if (outcome) settle(state, span, outcome, n)
    else state.open.set(n, span)
  },
  ended(state, { n, of, outcome }) {
    const span = state.open.get(of)
    must(span, `${of} is not open`)
    must(isEmpty(state, of), `${of} ends after all that is in it`)
    if (span.kind === 'turn' && outcome.ok) {
      const agent = agentOf(state, span.agent)
      must(agent.log.at(-1)?.kind !== 'message' && lastReply(agent)?.results.length === 0, 'A turn is answered by a reply that asks for nothing')
    }
    state.open.delete(of)
    settle(state, span, outcome, n)
  },

  heard(state, { n, agent, text }) {
    must(openOf(state, agent, 'voice'), `${agent} is on no call`)
    agentOf(state, agent).log.push({ kind: 'heard', n, text })
  },
  said(state, { n, agent, text, heard, of, cut }) {
    must(openOf(state, agent, 'voice'), `${agent} is on no call`)
    agentOf(state, agent).log.push({ kind: 'said', n, text, heard, of, cut })
  },

  saved(state, { key, value }) {
    must(typeof key === 'string', 'What is saved needs a key')
    if (value === undefined || value === null) state.saved.delete(key)
    else state.saved.set(key, value)
  },
}

/** Adds the next fact to `state`, or throws and leaves it as it was. */
export function apply(state, fact) {
  must(Object.hasOwn(RULES, fact?.type), `No such fact: ${fact?.type}`)
  const n = state.n + 1
  RULES[fact.type](state, { ...fact, n })
  state.n = n
}

/** The state a journal leads to. A journal that cannot have happened is refused whole. */
export function fold(facts) {
  const state = newState()
  for (const fact of facts) try { apply(state, fact) } catch (error) { throw new RigError('journal', `Fact ${state.n + 1} cannot have happened: ${error.message}`, { cause: error }) }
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

/** Whether a message that waits may start a turn. What an agent sent before a stop waits for the user. */
function starts({ log }, { n, mode, by }) {
  const last = log.findLast(({ kind }) => kind === 'ended')
  const stopped = ['stopped', 'interrupted'].includes(last?.outcome.error?.code)
  return mode !== 'inform' && (by === 'user' || !stopped || n > last.n)
}
export const wakes = (state, name) => !openOf(state, name, 'turn') && agentOf(state, name).waiting.some(message => starts(agentOf(state, name), message))

/** What came of message `n`: null while it is open, or { error } or { text, artifacts }. */
export function answerTo(agent, n) {
  const { log, waiting } = agent
  const message = waiting.find(one => one.n === n)
  if (message && starts(agent, message)) return null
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

/** What the users sent that no model saw. */
export const unseen = agents => agents.flatMap(({ name, waiting }) => waiting.filter(({ by }) => by === 'user').map(message => ({ ...message, agent: name })))

/**
 * The facts that close what a crash left open. Nothing runs again. What may change the world is
 * said to have perhaps happened, and what the user typed and no model saw goes back to the user.
 */
export const recovery = state => [
  ...spans(state).reverse().map(({ n, writes }) => ({
    type: 'ended', of: n, outcome: { ok: false, ran: writes ? 'maybe' : 'no', error: { code: 'interrupted', message: 'The program was restarted meanwhile.' } },
  })),
  ...unseen([...state.agents.values()]).map(({ agent, n }) => ({ type: 'recalled', agent, message: n })),
]
