import { text, textOf } from '../content.js'
import { RigError } from '../errors.js'

/**
 * Asks before an effect runs. `when(effect)` says which, and `ask(effect, signal)` resolves to
 * whether it may. Give `ask` a part of the host that nothing editable can draw over or answer for.
 */
export const approval = ({ when, ask }) => ({
  name: 'approval',
  async gate(effect, { signal }) {
    if (when(effect) && await ask(effect, signal) !== true) return { refuse: 'The user did not allow it.' }
  },
})

const near = (a, b) => {
  let [dot, one, two] = [0, 0, 0]
  for (let at = 0; at < a.length; at++) { dot += a[at] * b[at]; one += a[at] ** 2; two += b[at] ** 2 }
  return one && two ? dot / Math.sqrt(one * two) : 0
}

/**
 * Memory by meaning. `remember` embeds a text and saves it with the session. Before an agent's model
 * is asked, what is nearest to the user's last words goes with the request. `model` names an
 * embedding model, and only an agent granted `model:<name>` remembers.
 */
export function memory({ model, top = 3, floor = 0.2 }) {
  const found = new Map() // an agent's last question and what it brought, so later steps do not pay again
  return {
    name: 'memory',

    async remember(runtime, agent, value) {
      const { vectors: [vector] } = await runtime.call(agent, 'embed', { model, input: [value] })
      if (!vector) throw new RigError('response', 'There is no vector for it')
      await runtime.save(`memory:${crypto.randomUUID()}`, { model, text: value, vector })
    },

    async prepare({ agent, turn, kind }, { can, messages, call, saved, savedKeys }) {
      if (kind !== 'chat' || !can(`model:${model}`)) return
      const items = savedKeys().filter(key => key.startsWith('memory:')).map(saved).filter(item => item.model === model)
      const question = textOf(messages().findLast(({ role }) => role === 'user')).trim()
      if (!items.length || !question) return
      const last = found.get(agent)
      if (last?.turn !== turn || last.question !== question) {
        const { vectors: [vector] } = await call('embed', { model, input: [question] })
        const best = items.map(item => ({ ...item, score: near(item.vector, vector) })).filter(({ score }) => score >= floor).sort((a, b) => b.score - a.score).slice(0, top)
        found.set(agent, { turn, question, context: best.length ? [text(`[From memory, which may be out of date]\n${best.map(({ text }) => `- ${text}`).join('\n')}`)] : [] })
      }
      return { context: found.get(agent).context }
    },
  }
}

export { verifyJournal } from './verify.js'
