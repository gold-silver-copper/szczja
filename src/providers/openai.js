import { fromBase64, toBase64 } from '../bytes.js'
import { callsOf, textOf } from '../content.js'
import { RigError } from '../errors.js'
import { post } from '../http.js'
import { webSocketLink } from '../link.js'
import { defineProvider } from '../model.js'
import { sse } from '../sse.js'
import { openVoice } from '../voice.js'
import { realtime } from './openai-realtime.js'

const HOME = 'https://api.openai.com/v1/'

/**
 * OpenAI, and any server that speaks its chat format: pass `base` for Ollama, llama.cpp and others.
 *
 * `fetch` must already carry the credential (see `authorized`). A voice session is opened at `calls`
 * with a secret for that session alone, which `fetch` asks for. `limit` is the server's name for `maxTokens`. `extra` in any request is merged over what is built
 * here, so a parameter this file does not know can still be sent.
 */
export function openai({ fetch, WebSocket, calls = 'wss://api.openai.com/v1/realtime', base = HOME, id = 'openai', artifacts, limit = base === HOME ? 'max_completion_tokens' : 'max_tokens' } = {}) {
  const at = path => new URL(path, base.endsWith('/') ? base : `${base}/`).href
  const send = (path, body, { signal }) => {
    if (!fetch) throw new RigError('unsupported', `${id} was given no fetch`)
    return post(fetch, at(path), body, { signal })
  }

  return defineProvider({
    id, artifacts,
    ops: {
      async* chat(request, context) {
        const response = await send('chat/completions', await chatBody(request, context.artifacts, limit), context)
        yield* readChat(sse(response.body))
      },

      /** `{ prompt, images?, mask?, size?, count? }`. With `images` it edits them. */
      async image({ model, prompt, images = [], mask, size, count, extra }, context) {
        let response
        if (images.length || mask) {
          const form = new FormData()
          const fields = { model, prompt, ...size && { size }, ...count && { n: count }, ...extra }
          for (const [name, value] of Object.entries(fields)) form.append(name, String(value))
          for (const ref of images) form.append('image[]', new Blob([await context.artifacts.bytes(ref)], { type: ref.media }), fileName(ref))
          if (mask) form.append('mask', new Blob([await context.artifacts.bytes(mask)], { type: mask.media }), fileName(mask))
          response = await send('images/edits', form, context)
        } else response = await send('images/generations', { model, prompt, ...size && { size }, ...count && { n: count }, ...extra }, context)
        const { data = [], output_format, usage } = await response.json()
        const from = images.map(({ id }) => id)
        const made = []
        for (const { b64_json } of data) {
          if (!b64_json) throw new RigError('response', 'The provider sent a link instead of the image. Ask for the bytes, such as with extra: { response_format: "b64_json" }.')
          made.push(await context.artifacts.put(fromBase64(b64_json), { media: `image/${output_format ?? 'png'}`, from }))
        }
        if (!made.length) throw new RigError('response', 'The provider sent no image')
        return { images: made, usage }
      },

      /** `{ input: [text], dimensions? }` to `{ vectors }`, in the order of `input`. */
      async embed({ model, input, dimensions, extra }, context) {
        const { data = [], usage } = await (await send('embeddings', { model, input, ...dimensions && { dimensions }, ...extra }, context)).json()
        const vectors = []
        for (const { index, embedding } of data) vectors[index] = embedding
        if (vectors.length !== input.length || vectors.includes(undefined)) throw new RigError('response', `${input.length} texts were sent and ${data.length} vectors came back`)
        return { vectors, usage }
      },

      /** `{ text, voice, format? }` to `{ audio }`, whole. */
      async speak({ model, text, voice = 'alloy', format = 'mp3', extra }, context) {
        const response = await send('audio/speech', { model, input: text, voice, response_format: format, ...extra }, context)
        const media = response.headers.get('content-type')?.split(';')[0]
        return { audio: await context.artifacts.put(await response.arrayBuffer(), { media: media?.startsWith('audio/') ? media : 'audio/mpeg' }) }
      },

      /** `{ audio, language? }` to `{ text }`. */
      async transcribe({ model, audio, language, extra }, context) {
        const form = new FormData()
        for (const [name, value] of Object.entries({ model, ...language && { language }, ...extra })) form.append(name, String(value))
        form.append('file', new Blob([await context.artifacts.bytes(audio)], { type: audio.media }), fileName(audio))
        const { text, usage } = await (await send('audio/transcriptions', form, context)).json()
        return { text, usage }
      },

      async voice(setup, context) {
        const { model } = setup
        const { value } = await (await send('realtime/client_secrets', { session: { type: 'realtime', model } }, context)).json()
        const link = await webSocketLink(`${calls}?model=${encodeURIComponent(model)}`, { protocols: ['realtime', `openai-insecure-api-key.${value}`], signal: context.signal, WebSocket })
        return openVoice({ ...context, setup, wire: realtime(), link })
      },
    },
  })
}

const EXTENSIONS = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'image/jpeg': 'jpg' }
const fileName = ({ name, media }) => name ?? `file.${EXTENSIONS[media] ?? media.split('/')[1].split(/[;+]/)[0]}`

async function media({ artifact, type }, artifacts) {
  const data = toBase64(await artifacts.bytes(artifact))
  if (type === 'image') return { type: 'image_url', image_url: { url: `data:${artifact.media};base64,${data}` } }
  if (type === 'audio') return { type: 'input_audio', input_audio: { data, format: fileName({ media: artifact.media }).split('.')[1] } }
  if (type === 'file') return { type: 'file', file: { filename: fileName(artifact), file_data: `data:${artifact.media};base64,${data}` } }
  throw new RigError('unsupported', `Chat completions take no ${type}`)
}

const content = async (parts, artifacts) => parts.every(({ type }) => type === 'text')
  ? parts.map(({ text }) => text).join('\n')
  : Promise.all(parts.map(part => part.type === 'text' ? { type: 'text', text: part.text } : media(part, artifacts)))

async function chatMessages({ system, messages }, artifacts) {
  const out = system ? [{ role: 'system', content: system }] : []
  for (const message of messages) {
    if (message.role === 'user') out.push({ role: 'user', content: await content(message.parts, artifacts) })
    else if (message.role === 'assistant') {
      const calls = callsOf(message)
      out.push({
        role: 'assistant', content: textOf(message) || null,
        ...calls.length && { tool_calls: calls.map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args || '{}' } })) },
      })
    } else {
      // A tool message takes text only, so what else a tool gave follows as a message of its own.
      const seen = []
      for (const { call, parts } of message.results) {
        const said = textOf({ parts })
        const rest = parts.filter(({ type }) => type !== 'text')
        seen.push(...rest)
        out.push({ role: 'tool', tool_call_id: call, content: [said, ...rest.map(({ type, artifact }) => `(${type} ${artifact.id} follows)`)].filter(Boolean).join('\n') || 'Done.' })
      }
      if (seen.length) out.push({ role: 'user', content: [{ type: 'text', text: 'From the tools above:' }, ...await Promise.all(seen.map(part => media(part, artifacts)))] })
    }
  }
  return out
}

export async function chatBody(request, artifacts, limit = 'max_completion_tokens') {
  const { model, tools = [], maxTokens, temperature, effort, extra } = request
  return {
    model, stream: true, stream_options: { include_usage: true },
    messages: await chatMessages(request, artifacts),
    ...tools.length && { tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) },
    ...maxTokens && { [limit]: maxTokens },
    ...temperature !== undefined && { temperature },
    ...effort && { reasoning_effort: effort },
    ...extra,
  }
}

const STOPS = { stop: 'stop', tool_calls: 'calls', function_call: 'calls', length: 'length', content_filter: 'filter' }

/** Chat-completion chunks as `delta` events and one `end`. Without a finish reason there is no end. */
export async function* readChat(events) {
  let finish
  let usage
  let last = 0
  for await (const { data } of events) {
    if (data === '[DONE]') break
    const chunk = JSON.parse(data)
    if (chunk.error) throw new RigError('provider', chunk.error.message ?? String(chunk.error), { status: Number(chunk.error.code) || undefined })
    if (chunk.usage) usage = {
      input: chunk.usage.prompt_tokens ?? 0,
      output: chunk.usage.completion_tokens ?? 0,
      cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
    }
    const choice = chunk.choices?.[0]
    if (!choice) continue
    const { content, refusal, reasoning_content, reasoning, tool_calls = [] } = choice.delta ?? {}
    const thought = reasoning_content ?? reasoning
    if (typeof thought === 'string' && thought) yield { type: 'delta', part: 'reasoning', kind: 'reasoning', text: thought }
    for (const said of [content, refusal]) if (typeof said === 'string' && said) yield { type: 'delta', part: 'text', kind: 'text', text: said }
    for (const { index, id, function: { name, arguments: args } = {} } of tool_calls ?? []) {
      if (index == null) { if (id) last++ } else last = index // some servers send whole calls and number none
      yield { type: 'delta', part: `call-${last}`, kind: 'call', id, name, text: args ?? '' }
    }
    finish = choice.finish_reason ?? finish
  }
  if (finish) yield { type: 'end', stop: { reason: STOPS[finish] ?? 'stop', raw: finish }, usage }
}
