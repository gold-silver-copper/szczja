import { callsOf, text, textOf } from '../content.js'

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
        return [entry.by === 'user' ? entry.message : { ...entry.message, parts: [text(`[from ${entry.by}]`), ...entry.message.parts] }]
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
        return entry.how === 'answered' ? [] : [note(entry.how === 'stopped' ? `This request was stopped: ${entry.why}` : `This request failed: ${entry.why}`)]
      case 'heard': return [{ role: 'user', parts: [text(entry.text)] }]
      case 'said': return entry.cut && !entry.heard ? [] : [ // what nobody heard was not said
        ...entry.text.trim() ? [{ role: 'assistant', parts: [text(entry.text)], stop: { reason: 'stop' } }] : [],
        ...entry.cut ? [note(`Said aloud, and interrupted: they heard ${seconds(entry.heard)} of ${seconds(entry.of)}`)] : [],
      ]
      case 'call': {
        if (!entry.outcome) return []
        const id = `voice-${entry.effect}`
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
