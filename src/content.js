/**
 * Messages are plain JSON, so they can be journaled, cloned and posted as they are:
 *
 *   { role: 'user', parts }
 *   { role: 'assistant', parts, stop: { reason, raw }, origin: { provider, model } }
 *   { role: 'tool', results: [{ call, name, parts, error }] }
 *
 * A part is { type: 'text', text }, { type: 'image' | 'audio' | 'video' | 'file', artifact },
 * { type: 'reasoning', text } or { type: 'call', id, name, args }, `args` being the text the
 * model wrote. A part may carry `native`: the provider's own item, replayed only to its origin.
 */
export const text = value => ({ type: 'text', text: String(value) })

const isRef = value => typeof value?.id === 'string' && typeof value.media === 'string'

/** Anything as a part. What is no part, whatever it calls itself, becomes its JSON. */
export function part(value) {
  if (typeof value === 'string') return text(value)
  if (isRef(value)) {
    const family = value.media.split('/')[0]
    return { type: ['image', 'audio', 'video'].includes(family) ? family : 'file', artifact: value }
  }
  if (value?.type === 'text' && typeof value.text === 'string') return value
  if (['image', 'audio', 'video', 'file'].includes(value?.type) && isRef(value.artifact)) return value
  return text(JSON.stringify(value) ?? String(value))
}

export const parts = value => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).map(part)
export const user = (...values) => ({ role: 'user', parts: parts(values) })
export const assistant = (...values) => ({ role: 'assistant', parts: parts(values), stop: { reason: 'stop' } })

export const textOf = message => (message?.parts ?? []).filter(({ type }) => type === 'text').map(({ text }) => text).join('')
export const callsOf = message => (message?.parts ?? []).filter(({ type }) => type === 'call')
export const artifactsOf = parts => parts.flatMap(({ artifact }) => artifact ? [artifact] : [])

/**
 * The arguments of the call at `at` in `message`, or why it must not run. A model that ran out
 * of tokens may have written a name and no arguments yet, so nothing at all is whole only when
 * the reply ended in order.
 */
export function readArgs(message, at) {
  const calls = callsOf(message)
  const { args } = calls[at]
  const cutOff = message.stop?.reason === 'length' && at === calls.length - 1
  if (!args.trim() && !cutOff) return { args: {} }
  try {
    const value = JSON.parse(args)
    if (value && typeof value === 'object' && !Array.isArray(value)) return { args: value }
    return { error: 'The arguments were not a JSON object. Nothing ran. Send the call again.' }
  } catch {
    return { error: cutOff ? 'The reply ended before the arguments were whole. Nothing ran. Send a shorter call.' : 'The arguments were not valid JSON. Nothing ran. Send the call again.' }
  }
}

/** A reply as it streams. It is also what is kept of one that was cut off. */
export class Partial {
  #parts = new Map()

  add(event) {
    let part = this.#parts.get(event.part)
    if (!part) this.#parts.set(event.part, part = event.kind === 'call' ? { type: 'call', id: '', name: '', args: '' } : { type: event.kind, text: '' })
    if (event.native !== undefined) part.native = event.native
    if (part.type === 'call') {
      part.id ||= event.id ?? ''
      part.name ||= event.name ?? ''
      part.args += event.text ?? ''
    } else part.text += event.text ?? ''
  }

  get parts() { return [...this.#parts.values()].map(part => ({ ...part })) }

  /** Blank text goes, and every call gets an id of its own: some providers send none, or one twice. */
  finish(stop, origin) {
    const taken = new Set()
    const kept = this.parts.filter(part => part.type === 'call' || part.native !== undefined || part.text.trim())
    kept.forEach((part, at) => {
      if (part.type !== 'call') return
      const wanted = part.id || `call-${at + 1}`
      let id = wanted
      for (let more = 2; taken.has(id); more++) id = `${wanted}-${more}`
      taken.add(id)
      part.id = id
    })
    return { role: 'assistant', parts: kept, stop, ...origin && { origin } }
  }
}
