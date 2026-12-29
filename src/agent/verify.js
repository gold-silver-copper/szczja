import { digest } from '../bytes.js'
import { requestOf } from './project.js'
import { check, newState } from './state.js'

/**
 * Replays a journal without a model: rebuilds the request of every chat effect from the facts before
 * it and compares digests. `tools` are the tools of that session. Returns the effects that differ,
 * so an empty list says that what each model read is what the journal says it read.
 */
export async function verifyJournal(facts, tools = []) {
  const schemas = new Map(tools.map(tool => [tool.name, tool]))
  const state = newState()
  const differ = []
  for (const fact of facts) {
    const apply = check(state, fact)
    if (fact.type === 'effect.started' && fact.kind === 'chat' && await digest(requestOf(state.agents.get(fact.agent), fact.input, schemas)) !== fact.request) differ.push(fact.effect)
    apply()
  }
  return differ
}
