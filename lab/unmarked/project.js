import { digest } from '../../src/bytes.js'
import { callsOf, text, textOf } from '../../src/content.js'
import { judge, newState } from './state.js'

const RAN = {
  no: '',
  maybe: ' It may have taken effect. Find out before you do it again.',
  yes: ' It ran, and what it did stands.',
}

/** The parts a model reads of an outcome. */
export const resultParts = outcome => outcome.ok
  ? outcome.value.length ? outcome.value : [text('Done.')]
  : [text(`${outcome.error.message}${RAN[outcome.ran] ?? ''}`)]

const note = value => ({ role: 'user', parts: [text(`[${value}]`)] })
const seconds = ms => `${(ms / 1000).toFixed(1)} s`

/**
 * The conversation a model reads. It is derived each time and never stored, so a request is always
 * the agent's history and nothing else. It only grows at its end, which keeps provider caches warm.
 */
export function project(agent) {
  return agent.log.flatMap(entry => {
    switch (entry.kind) {
      case 'message':
        return [{ role: 'user', parts: [...entry.by === 'user' ? [] : [text(`[from ${entry.by}]`)], ...entry.parts] }]
      case 'reply': {
        if (entry.stopped) { // what it asked for never ran, and unfinished thinking is no use to anyone
          const said = textOf(entry.message)
          return said.trim() ? [{ role: 'assistant', parts: [text(said)], stop: entry.message.stop }] : []
        }
        const calls = callsOf(entry.message)
        const results = calls.flatMap(({ id, name }, at) => entry.results[at] ? [{ call: id, name, parts: resultParts(entry.results[at]), error: !entry.results[at].ok }] : [])
        return [...entry.message.parts.length ? [entry.message] : [], ...results.length ? [{ role: 'tool', results }] : []]
      }
      case 'ended':
        return entry.outcome.ok || entry.outcome.error.code === 'recalled' ? [] : [note(`This request did not finish. ${entry.outcome.error.message}`)]
      case 'heard': return [{ role: 'user', parts: [text(entry.text)] }]
      case 'said': return entry.cut && !entry.heard ? [] : [ // what nobody heard was not said
        ...entry.text.trim() ? [{ role: 'assistant', parts: [text(entry.text)], stop: { reason: 'stop' } }] : [],
        ...entry.cut ? [note(`Said aloud, and interrupted: they heard ${seconds(entry.heard)} of ${seconds(entry.of)}`)] : [],
      ]
      case 'call': {
        if (!entry.outcome) return []
        const id = `voice-${entry.n}`
        return [
          { role: 'assistant', parts: [{ type: 'call', id, name: entry.name, args: JSON.stringify(entry.input?.args ?? {}) }], stop: { reason: 'calls' } },
          { role: 'tool', results: [{ call: id, name: entry.name, parts: resultParts(entry.outcome), error: !entry.outcome.ok }] },
        ]
      }
      default: return []
    }
  })
}

/** The chat request of `agent` with what plugins added. `context` goes last and is not kept. */
export function requestOf(agent, { tools, context = [], options = {} }, schemas) {
  return {
    system: agent.spec.system,
    messages: [...project(agent), ...context.length ? [{ role: 'user', parts: context }] : []],
    tools: tools.map(name => schemas.get(name)).filter(Boolean).map(({ name, description, parameters }) => ({ name, description, parameters })),
    ...options,
  }
}

/**
 * Replays a journal without a model: rebuilds each chat request from the facts before it and compares
 * digests. `tools` are the tools of that session. Returns the numbers of those that differ, so an
 * empty list says that what each model read is what the journal says it read.
 */
export async function verifyJournal(facts, tools = []) {
  const schemas = new Map(tools.map(tool => [tool.name, tool]))
  const state = newState()
  const differ = []
  for (const fact of facts) {
    if (fact.request && await digest(requestOf(state.agents.get(fact.agent), fact.input, schemas)) !== fact.request) differ.push(fact.n ?? state.n + 1)
    judge(state, fact)()
  }
  return differ
}
