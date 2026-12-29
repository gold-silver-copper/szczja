import { toBase64 } from '../bytes.js'
import { RigError } from '../errors.js'
import { post } from '../http.js'
import { defineProvider } from '../model.js'
import { sse } from '../sse.js'

/** Claude's Messages API. `fetch` must already carry the credential (see `authorized`). */
export function anthropic({ fetch, base = 'https://api.anthropic.com/v1/', id = 'anthropic', artifacts } = {}) {
  return defineProvider({
    id, artifacts,
    ops: {
      async* chat(request, { signal, artifacts }) {
        const body = await messagesBody(request, artifacts, id)
        const response = await post(fetch, new URL('messages', base).href, body, { signal, headers: { 'anthropic-version': '2023-06-01' } })
        yield* readMessages(sse(response.body))
      },
    },
  })
}

async function block(part, artifacts) {
  if (part.type === 'text') return { type: 'text', text: part.text }
  const source = { type: 'base64', media_type: part.artifact.media, data: toBase64(await artifacts.bytes(part.artifact)) }
  if (part.type === 'image') return { type: 'image', source }
  if (part.artifact.media === 'application/pdf') return { type: 'document', source }
  throw new RigError('unsupported', `Claude takes no ${part.artifact.media}`)
}

function reply(message, home, model) {
  // Signed thinking is good only for the model that signed it. Elsewhere it is left out.
  const own = message.origin?.provider === home && message.origin.model === model
  return message.parts.flatMap(part => {
    if (part.native !== undefined) return own ? [part.native] : []
    if (part.type === 'text') return part.text.trim() ? [{ type: 'text', text: part.text }] : []
    if (part.type !== 'call') return []
    let input = {}
    try { input = JSON.parse(part.args || '{}') } catch {} // its result says that it was broken
    return [{ type: 'tool_use', id: part.id, name: part.name, input }]
  })
}

export async function messagesBody({ model, system, messages, tools = [], maxTokens = 8192, temperature, extra }, artifacts, home = 'anthropic') {
  const turns = []
  const add = (role, content) => {
    if (!content.length) return
    if (turns.at(-1)?.role === role) turns.at(-1).content.push(...content)
    else turns.push({ role, content })
  }
  for (const message of messages) {
    if (message.role === 'user') add('user', await Promise.all(message.parts.map(part => block(part, artifacts))))
    else if (message.role === 'assistant') add('assistant', reply(message, home, model))
    else add('user', await Promise.all(message.results.map(async ({ call, parts, error }) => ({
      type: 'tool_result', tool_use_id: call, ...error && { is_error: true },
      content: await Promise.all(parts.map(part => block(part, artifacts))),
    }))))
  }
  return {
    model, stream: true, max_tokens: maxTokens, messages: turns,
    ...system && { system: [{ type: 'text', text: system }] },
    ...tools.length && { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) },
    ...temperature !== undefined && { temperature },
    ...extra,
  }
}

const STOPS = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'calls', max_tokens: 'length', refusal: 'filter' }

/** Messages API events as `delta` events and one `end`, which only `message_stop` brings. */
export async function* readMessages(events) {
  const thinking = new Map()
  let raw
  const usage = { input: 0, output: 0, cached: 0 }
  const count = used => {
    if (!used) return
    usage.input = used.input_tokens ?? usage.input
    usage.output = used.output_tokens ?? usage.output
    usage.cached = used.cache_read_input_tokens ?? usage.cached
  }
  for await (const { data } of events) {
    const event = JSON.parse(data)
    const part = `block-${event.index}`
    if (event.type === 'error') throw new RigError('provider', event.error?.message ?? 'The model failed', { status: event.error?.type === 'overloaded_error' ? 529 : undefined })
    if (event.type === 'message_start') count(event.message?.usage)
    else if (event.type === 'content_block_start') {
      const block = event.content_block
      if (block.type === 'tool_use') yield { type: 'delta', part, kind: 'call', id: block.id, name: block.name, text: '' }
      else if (block.type === 'text') yield { type: 'delta', part, kind: 'text', text: block.text ?? '' }
      else if (block.type === 'thinking') thinking.set(event.index, { ...block })
      else yield { type: 'delta', part, kind: 'reasoning', text: '', native: block } // redacted thinking, and what comes next
    } else if (event.type === 'content_block_delta') {
      const { delta } = event
      const thought = thinking.get(event.index)
      if (delta.type === 'text_delta') yield { type: 'delta', part, kind: 'text', text: delta.text }
      else if (delta.type === 'input_json_delta') yield { type: 'delta', part, kind: 'call', text: delta.partial_json }
      else if (delta.type === 'thinking_delta') { thought.thinking += delta.thinking; yield { type: 'delta', part, kind: 'reasoning', text: delta.thinking } }
      else if (delta.type === 'signature_delta') thought.signature = (thought.signature ?? '') + delta.signature
    } else if (event.type === 'content_block_stop' && thinking.has(event.index)) {
      yield { type: 'delta', part, kind: 'reasoning', text: '', native: thinking.get(event.index) }
    } else if (event.type === 'message_delta') { raw = event.delta?.stop_reason ?? raw; count(event.usage) }
    else if (event.type === 'message_stop') { yield { type: 'end', stop: { reason: STOPS[raw] ?? 'stop', raw }, usage }; return }
  }
}
