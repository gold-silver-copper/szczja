/**
 * A few small paid calls to OpenAI with synthetic data, to see that the real wire does what the
 * tapes say. Nothing starts it by itself, and CI does not run it.
 *
 *   RIG_LIVE_KEY_FILE=/path/to/key node scripts/live-smoke.mjs [step ...]
 *
 * The key is read in this process, goes to api.openai.com only and is never printed.
 */
import { readFile } from 'node:fs/promises'
import { Artifacts } from '../src/artifacts.js'
import { callsOf, readArgs, textOf, user } from '../src/content.js'
import { authorized, bearer } from '../src/http.js'
import { judgeVoice } from '../src/laws.js'
import { webSocketLink } from '../src/link.js'
import { call, generate, stream, talk } from '../src/model.js'
import { openai } from '../src/providers/openai.js'
import { memoryStore } from '../src/store.js'

const HOME = 'https://api.openai.com'
const key = (await readFile(process.env.RIG_LIVE_KEY_FILE, 'utf8')).trim()
const clean = value => String(value).split(key).join('<key>').replace(/\b(sk|ek)[-_][\w*.-]+/g, '<key>').slice(0, 300)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const must = (holds, why) => { if (!holds) throw new Error(why) }

const fetch = authorized(globalThis.fetch, HOME, bearer(key))
const artifacts = new Artifacts(memoryStore())
// As a browser would: the key mints a secret that lasts a minute, and only that reaches the socket.
const socket = async (model, { signal }) => {
  const response = await fetch(`${HOME}/v1/realtime/client_secrets`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: 60 }, session: { type: 'realtime', model } }),
  })
  if (!response.ok) throw new Error(`No voice secret: ${response.status} ${await response.text()}`)
  const { value } = await response.json()
  return webSocketLink(`wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`, { protocols: ['realtime', `openai-insecure-api-key.${value}`], signal })
}
const ai = openai({ fetch, socket, artifacts })
const chat = ai.model('gpt-4o-mini')
const painter = ai.model(process.env.RIG_LIVE_IMAGE_MODEL ?? 'gpt-image-1-mini')
const weather = { name: 'get_weather', description: 'The weather in a city right now.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }
let picture
let spoken

const say = async text => artifacts.bytes((await call(ai.model('gpt-4o-mini-tts'), 'speak', { text, format: 'pcm' })).audio)

const steps = {
  async chat() {
    let deltas = 0
    for await (const event of stream(chat, { messages: [user('Reply with the single word: fox')], maxTokens: 16 })) {
      if (event.type === 'delta') deltas++
      else { must(/fox/i.test(textOf(event.message)), 'it did not say fox'); return { deltas, usage: event.usage } }
    }
  },
  async tools() {
    const messages = [user('What is the weather in Paris? Use the tool.')]
    const { message } = await generate(chat, { messages, tools: [weather], maxTokens: 64 })
    const [asked] = callsOf(message)
    must(readArgs(message, 0).args?.city, 'it called no tool')
    const result = { role: 'tool', results: [{ call: asked.id, name: asked.name, parts: [{ type: 'text', text: '18 C and clear' }] }] }
    const { message: answer, usage } = await generate(chat, { messages: [...messages, message, result], tools: [weather], maxTokens: 64 })
    must(/18/.test(textOf(answer)), 'it did not read the result')
    return { usage }
  },
  async embed() {
    const { vectors } = await call(ai.model('text-embedding-3-small'), 'embed', { input: ['a red fox', 'a russet vixen', 'tax law'], dimensions: 64 })
    const near = (a, b) => a.reduce((sum, value, at) => sum + value * b[at], 0)
    must(near(vectors[0], vectors[1]) > near(vectors[0], vectors[2]), 'the vectors are out of order')
    return { size: vectors[0].length }
  },
  async image() {
    const { images: [image], usage } = await call(painter, 'image', { prompt: 'a plain red circle on a white background', size: '1024x1024', extra: { quality: 'low' } })
    picture = image
    return { media: image.media, bytes: image.size, tokens: usage?.output_tokens }
  },
  async edit() {
    must(picture, 'the image step must run first')
    const { images: [image], usage } = await call(painter, 'image', { prompt: 'make the circle blue', images: [picture], size: '1024x1024', extra: { quality: 'low' } })
    must(image.from?.[0] === picture.id && image.id !== picture.id, 'it names no source')
    picture = image
    return { media: image.media, bytes: image.size, tokens: usage?.output_tokens }
  },
  async vision() {
    must(picture, 'the image step must run first')
    const { message, usage } = await generate(chat, { messages: [user('What colour is the circle? One word.', picture)], maxTokens: 16 })
    must(/blue/i.test(textOf(message)), `it saw ${textOf(message)}`)
    return { usage }
  },
  async speech() {
    spoken = (await call(ai.model('gpt-4o-mini-tts'), 'speak', { text: 'The quick brown fox.', format: 'wav' })).audio
    return { media: spoken.media, bytes: spoken.size }
  },
  async transcribe() {
    must(spoken, 'the speech step must run first')
    const { text } = await call(ai.model('gpt-4o-mini-transcribe'), 'transcribe', { audio: spoken })
    must(/brown fox/i.test(text), `it heard ${text}`)
    return { text }
  },
  async refusal() {
    try { await call(painter, 'image', { prompt: 'x', extra: { background: 'rig-invalid' } }) } catch (error) {
      must(error.code === 'provider' && error.status === 400 && /background|rig-invalid/.test(error.message), `it was refused for something else: ${error.message}`)
      return { status: error.status }
    }
    throw new Error('it was not refused')
  },
  /** The person speaks over a story, asks about the weather, and gets the tool's answer. */
  async voice() {
    const [story, question] = [await say('Please tell me a long story about the sea.'), await say('Stop. What is the weather in Paris right now?')]
    const session = await talk(ai.model('gpt-realtime-mini'), {
      instructions: 'When asked for a story, tell a long one. Answer anything else in one short sentence. For the weather, call get_weather and say what it answers.', tools: [weather],
    })
    const events = []
    const began = performance.now()
    let sound = new Uint8Array(0)
    let duplex = 0
    session.listen(event => {
      events.push(event)
      if (event.type === 'audio' && sound.length) duplex++
      if (event.type === 'call') session.answer(event.reply, event.call, '18 C and clear')
    })
    await session.ready
    const mic = setInterval(() => {
      const chunk = new Uint8Array(4800)
      chunk.set(sound.subarray(0, 4800))
      sound = sound.subarray(4800)
      session.mic(chunk)
    }, 100)
    const seen = async (what, test) => {
      for (const end = performance.now() + 25000; performance.now() < end; await sleep(50)) if (events.some(test)) return
      throw new Error(`never: ${what}. Seen: ${[...new Set(events.map(({ type }) => type))].join(', ')}. Errors: ${events.filter(({ type }) => type === 'error').map(({ message }) => message).join('; ')}`)
    }
    try {
      sound = story
      await seen('the story', ({ type }) => type === 'audio')
      await sleep(900)
      sound = question
      await seen('the cut', ({ type }) => type === 'reply.cut')
      await seen('the truncation', ({ type }) => type === 'truncated')
      await seen('the call', ({ type }) => type === 'call')
      await seen('the answer', ({ type, status, text }) => type === 'reply.settled' && status === 'completed' && /18|eighteen/i.test(text))
    } finally { clearInterval(mic); session.close() }
    const broken = judgeVoice(events)
    must(!broken.length, `laws broken: ${JSON.stringify(broken)}`)
    const cut = events.find(({ type }) => type === 'reply.cut')
    return { seconds: Math.round((performance.now() - began) / 1000), heardMs: cut.ms, madeMs: Math.round(events.find(({ type, reply }) => type === 'reply.settled' && reply === cut.reply).of), duplex, dropped: session.dropped, errors: events.filter(({ type }) => type === 'error').map(({ code, message }) => clean(`${code} ${message}`)), usage: events.filter(({ type }) => type === 'usage').map(({ usage }) => usage) }
  },
}

const wanted = process.argv.slice(2)
let failed = 0
for (const [name, step] of Object.entries(steps)) {
  if (wanted.length && !wanted.includes(name)) continue
  const began = performance.now()
  try { const seen = await step(); console.log('ok  ', name, `${Math.round(performance.now() - began)}ms`, clean(JSON.stringify(seen))) } catch (error) { failed++; console.log('FAIL', name, clean(`${error.code ?? ''} ${error.status ?? ''} ${error.message}`)) }
}
process.exit(failed ? 1 : 0)
