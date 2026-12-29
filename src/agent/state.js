import { callsOf } from '../content.js'
import { RigError } from '../errors.js'

/**
 * The session as a fold over its journal. A fact is what happened, never what should happen, and
 * is plain JSON. `check(state, fact)` throws if it cannot have happened and otherwise returns the
 * function that applies it, so a fact can be written down before it counts. Live state and restored
 * state come from the same code.
 */
export const newState = () => ({ facts: 0, effect: 0, turn: 0, message: 0, agents: new Map(), open: new Map(), saved: new Map() })

const must = (holds, why) => { if (!holds) throw new RigError('fact', why) }

function agentOf(state, name) {
  const agent = state.agents.get(name)
  must(agent, `There is no agent ${name}`)
  return agent
}

function turnOf(state, { agent: name, turn }) {
  const agent = agentOf(state, name)
  must(agent.turn === turn, `Turn ${turn} of ${name} is not running`)
  return agent
}

const openIn = (state, turn) => [...state.open.values()].filter(effect => effect.turn === turn)
const lastReply = agent => agent.log.findLast(({ kind }) => kind === 'reply')
const answered = agent => (lastReply(agent)?.results ?? []).every(result => result)

/** The place in the conversation that an effect fills when it is over. */
function slot(agent, { kind, turn, reply: of, at, voice }) {
  if (kind !== 'tool') return null
  if (voice) {
    must(agent.voice?.id === voice.id, `Voice ${voice.id} is not open`)
    return null
  }
  const reply = lastReply(agent)
  must(turn !== undefined && reply?.effect === of && at in reply.results, `There is no call ${at} in reply ${of}`)
  must(!reply.results[at], `Call ${at} of reply ${of} has its result`)
  return reply.results
}

const RULES = {
  'session.opened': state => {
    must(state.facts === 0, 'A session opens once')
    return () => {}
  },

  /** `spec`: { model, voice?, system?, tools: [name], grants: [name], options?, parent? } */
  'agent.set': (state, { agent: name, spec }) => {
    const old = state.agents.get(name)
    if (old) must(old.spec.parent === spec.parent, 'An agent keeps its parent')
    if (spec.parent) {
      const parent = agentOf(state, spec.parent)
      const more = spec.grants.filter(grant => !parent.spec.grants.includes(grant))
      must(!more.length, `${spec.parent} cannot grant what it does not have: ${more.join(', ')}`)
    }
    return () => {
      if (old) old.spec = spec
      else state.agents.set(name, { name, spec, log: [], waiting: [], turn: null, voice: null })
    }
  },

  'message.accepted': (state, { agent: name, id, mode, by, message }) => {
    const agent = agentOf(state, name)
    must(id === state.message + 1, `Message ${id} is out of order`)
    must(['join', 'queue', 'inform'].includes(mode), `No such mode: ${mode}`)
    must(message?.role === 'user' && message.parts.length, 'A message needs content')
    return () => { state.message = id; agent.waiting.push({ id, mode, by, message }) }
  },
  'message.recalled': (state, { agent: name, id }) => {
    const agent = agentOf(state, name)
    must(agent.waiting.some(one => one.id === id), `Message ${id} is not waiting`)
    return () => { agent.waiting = agent.waiting.filter(one => one.id !== id) }
  },
  'message.taken': (state, fact) => {
    const agent = turnOf(state, fact)
    const taken = agent.waiting.find(({ id }) => id === fact.id)
    must(taken, `Message ${fact.id} is not waiting`)
    must(!openIn(state, fact.turn).length && answered(agent), 'A message never splits a call from its result')
    return () => {
      agent.waiting = agent.waiting.filter(one => one !== taken)
      agent.log.push({ kind: 'message', id: taken.id, by: taken.by, message: taken.message })
    }
  },

  'turn.started': (state, { agent: name, turn }) => {
    const agent = agentOf(state, name)
    must(agent.turn === null, `${name} is busy`)
    must(turn === state.turn + 1, `Turn ${turn} is out of order`)
    return () => { state.turn = turn; agent.turn = turn }
  },
  'turn.ended': (state, fact) => {
    const agent = turnOf(state, fact)
    must(!openIn(state, fact.turn).length, 'A turn ends after its effects')
    must(['answered', 'failed', 'stopped'].includes(fact.how), `No such end: ${fact.how}`)
    if (fact.how === 'answered') must(agent.log.at(-1)?.kind !== 'message' && lastReply(agent)?.results.length === 0, 'A turn is answered by a reply that asks for nothing')
    return () => {
      agent.turn = null
      const results = lastReply(agent)?.results ?? []
      for (let at = 0; at < results.length; at++) results[at] ??= { ok: false, ran: 'no', error: { code: 'stopped', message: 'It did not run: the request had ended.' } }
      agent.log.push({ kind: 'ended', turn: fact.turn, how: fact.how, why: fact.why })
    }
  },

  /**
   * `kind` is chat, tool or a provider operation; `input` what it was given in the end. A tool call
   * names the `reply` that asked and its place `at`: ids are the provider's and may repeat.
   */
  'effect.started': (state, fact) => {
    const agent = fact.turn === undefined ? agentOf(state, fact.agent) : turnOf(state, fact)
    must(fact.effect === state.effect + 1, `Effect ${fact.effect} is out of order`)
    if (fact.parent !== undefined) must(state.open.has(fact.parent), `Effect ${fact.parent} is over`)
    if (fact.kind === 'chat') must(fact.turn !== undefined && !openIn(state, fact.turn).length && answered(agent), 'The model is asked once everything it asked for is answered')
    slot(agent, fact)
    return () => {
      state.effect = fact.effect
      state.open.set(fact.effect, fact)
      if (fact.voice) agent.log.push({ kind: 'call', effect: fact.effect, name: fact.name, input: fact.input, outcome: null })
    }
  },
  /** Decided before it ran: by a gate, by a missing grant, or since the call made no sense. */
  'effect.refused': (state, fact) => {
    const agent = fact.turn === undefined ? agentOf(state, fact.agent) : turnOf(state, fact)
    must(fact.effect === state.effect + 1, `Effect ${fact.effect} is out of order`)
    const results = slot(agent, fact)
    return () => {
      state.effect = fact.effect
      if (results) results[fact.at] = fact.outcome
      if (fact.voice) agent.log.push({ kind: 'call', effect: fact.effect, name: fact.name, input: fact.input, outcome: fact.outcome })
    }
  },
  /** `outcome`: { ok: true, value } or { ok: false, ran: 'no' | 'maybe' | 'yes', error, value? } */
  'effect.settled': (state, { effect, outcome }) => {
    const started = state.open.get(effect)
    must(started, `Effect ${effect} is not running`)
    const agent = agentOf(state, started.agent)
    return () => {
      state.open.delete(effect)
      if (started.voice) agent.log.find(entry => entry.kind === 'call' && entry.effect === effect).outcome = outcome
      else if (started.kind === 'tool') lastReply(agent).results[started.at] = outcome
      else if (started.kind === 'chat' && outcome.value?.message && (outcome.ok || outcome.value.message.parts.length)) {
        const { message } = outcome.value
        // The calls of a reply that was stopped are never run.
        agent.log.push({ kind: 'reply', effect, message, stopped: !outcome.ok, results: outcome.ok ? callsOf(message).map(() => null) : [] })
      }
    }
  },

  'voice.opened': (state, { agent: name, voice, model }) => {
    const agent = agentOf(state, name)
    must(!agent.voice, `${name} is on a call`)
    return () => { agent.voice = { id: voice, model } }
  },
  'voice.heard': (state, { agent: name, text }) => {
    const agent = agentOf(state, name)
    must(agent.voice, `${name} is on no call`)
    return () => { agent.log.push({ kind: 'heard', text }) }
  },
  'voice.said': (state, { agent: name, text, heard, of, cut }) => {
    const agent = agentOf(state, name)
    must(agent.voice, `${name} is on no call`)
    return () => { agent.log.push({ kind: 'said', text, heard, of, cut }) }
  },
  'voice.closed': (state, { agent: name, why }) => {
    const agent = agentOf(state, name)
    must(agent.voice, `${name} is on no call`)
    return () => { agent.voice = null; agent.log.push({ kind: 'hung-up', why }) }
  },

  'saved': (state, { key, value }) => {
    must(typeof key === 'string', 'What is saved needs a key')
    return () => { if (value === undefined || value === null) state.saved.delete(key); else state.saved.set(key, value) }
  },
}

export function check(state, fact) {
  const rule = Object.hasOwn(RULES, fact?.type) && RULES[fact.type]
  must(rule, `No such fact: ${fact?.type}`)
  if (fact.type !== 'session.opened') must(state.facts > 0, 'The session is not open')
  const apply = rule(state, fact)
  return () => { apply(); state.facts++ }
}

/** The state a journal leads to. A journal that cannot have happened is refused whole. */
export function fold(facts) {
  const state = newState()
  facts.forEach((fact, at) => {
    try { check(state, fact)() } catch (error) { throw new RigError('journal', `Fact ${at + 1} cannot have happened: ${error.message}`, { cause: error }) }
  })
  return state
}

/** Whether `name` is `ancestor` or below it. */
export function isBelow(state, name, ancestor) {
  for (let at = name; at; at = state.agents.get(at)?.spec.parent) if (at === ancestor) return true
  return false
}

/** Whether an agent may use `grant` now. A grant taken from a parent is gone below it too. */
export function isGranted(state, name, grant) {
  for (let at = name; at; at = state.agents.get(at)?.spec.parent) if (!state.agents.get(at)?.spec.grants.includes(grant)) return false
  return true
}

/**
 * The facts that close what a crash left open. Nothing runs again. What may change the world is
 * said to have perhaps happened, and what the user typed and no model saw goes back to the user.
 */
export function recovery(state) {
  const facts = []
  for (const { effect, writes } of [...state.open.values()].sort((a, b) => b.effect - a.effect)) facts.push({
    type: 'effect.settled', effect,
    outcome: { ok: false, ran: writes ? 'maybe' : 'no', error: { code: 'interrupted', message: 'The program stopped while this ran.' } },
  })
  for (const { name, turn, voice, waiting } of state.agents.values()) {
    if (turn !== null) facts.push({ type: 'turn.ended', agent: name, turn, how: 'stopped', why: 'the program was restarted' })
    if (voice) facts.push({ type: 'voice.closed', agent: name, why: 'the program was restarted' })
    for (const { id, by } of waiting) if (by === 'user') facts.push({ type: 'message.recalled', agent: name, id })
  }
  return facts
}
