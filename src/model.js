import { Artifacts } from './artifacts.js'
import { Partial } from './content.js'
import { RigError } from './errors.js'
import { memoryStore } from './store.js'

/**
 * A provider is a set of operations, each a function `(request, { signal, artifacts })`.
 * There are three shapes, and any operation has one of them:
 *
 *   unary    image, embed, speak, transcribe, and any name you add, such as rerank or video
 *   stream   chat, an async iterable of `delta` events and one `end`
 *   duplex   voice, a session that is heard and spoken to at the same time
 *
 * A provider never sees a credential. It is given transports (`fetch`, `socket`) that carry one.
 */
export function defineProvider({ id, simulated = false, artifacts = new Artifacts(memoryStore()), ops }) {
  return Object.freeze({
    id, simulated, artifacts,
    model: name => Object.freeze({ id: `${id}/${name}`, provider: id, name, simulated, artifacts, ops: Object.freeze({ ...ops }) }),
  })
}

function operation(model, name) {
  const run = Object.hasOwn(model.ops, name) && model.ops[name]
  if (!run) throw new RigError('unsupported', `${model.id} cannot do ${name}. It can: ${Object.keys(model.ops).join(', ')}`)
  return run
}

const context = (model, { signal, artifacts = model.artifacts } = {}) => ({ signal, artifacts })

/** Runs a unary operation. */
export async function call(model, name, request = {}, options) {
  const run = operation(model, name)
  options?.signal?.throwIfAborted()
  return run({ ...request, model: model.name }, context(model, options))
}

/**
 * Streams a reply: `{ type: 'delta', part, kind, text, id?, name? }` as it comes, then once
 * `{ type: 'end', message, usage }`. A stream that stops before its end throws `cut-off`: it is
 * never a short answer. Tool calls count only in `message`.
 */
export async function* stream(model, request, options) {
  const run = operation(model, 'chat')
  options?.signal?.throwIfAborted()
  const origin = { provider: model.provider, model: model.name }
  const partial = new Partial()
  for await (const event of run({ ...request, model: model.name }, context(model, options))) {
    options?.signal?.throwIfAborted()
    if (event.type === 'delta') partial.add(event)
    if (event.type !== 'end') { yield event; continue }
    yield { type: 'end', message: partial.finish(event.stop, origin), usage: event.usage ?? {} }
    return
  }
  throw new RigError('cut-off', 'The reply stopped before its end')
}

/** The whole reply: `{ message, usage }`. */
export async function generate(model, request, options) {
  for await (const event of stream(model, request, options)) if (event.type === 'end') return event
}

/** Opens a duplex voice session. See `VoiceSession`. */
export async function talk(model, setup, options = {}) {
  const run = operation(model, 'voice')
  options.signal?.throwIfAborted()
  return run({ ...setup, model: model.name }, { ...options, ...context(model, options) })
}
