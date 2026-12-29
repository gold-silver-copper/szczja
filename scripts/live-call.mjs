/**
 * One short paid call that an agent holds, through the companion as a page would: the key stays
 * behind it, and the client has a token and a secret for one session. Nothing starts it by itself.
 *
 *   RIG_LIVE_KEY_FILE=/path/to/key node scripts/live-call.mjs
 */
import { readFile } from 'node:fs/promises'
import { OPENAI } from '../companion/handle.js'
import { serve } from '../companion/serve.js'
import { authorized, call, judgeJournal, judgeVoice, memoryStore, openai, openRuntime, webSocketLink } from '../src/index.js'

const key = (await readFile(process.env.RIG_LIVE_KEY_FILE, 'utf8')).trim()
const clean = value => String(value).split(key).join('<key>').replace(/\b(sk|ek)[-_][\w*.-]+/g, '<key>').slice(0, 500)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const { origin, token, close } = await serve({ upstreams: { openai: OPENAI(key) } })
const base = `${origin}/x/openai/v1/`
const lend = authorized(fetch, origin, { 'x-rig-token': token, origin }) // a browser sets its origin itself
const ai = openai({
  fetch: lend, base, limit: 'max_completion_tokens',
  async socket(model, { signal }) {
    const response = await lend(`${base}realtime/client_secrets`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: { type: 'realtime', model } }) })
    if (!response.ok) throw new Error(`No secret: ${response.status}`)
    return webSocketLink(`wss://api.openai.com/v1/realtime?model=${model}`, { protocols: ['realtime', `openai-insecure-api-key.${(await response.json()).value}`], signal })
  },
})
let runtime
let mic
try {
  for (const [path, init, status] of [['models', { method: 'GET' }, 403], ['chat/completions', { method: 'POST', headers: { 'x-rig-token': 'wrong' } }, 403]]) {
    const answer = await fetch(base + path, { ...init, headers: { origin, 'x-rig-token': token, ...init.headers } })
    if (answer.status !== status) throw new Error(`${path} gave ${answer.status}`)
  }
  let ran = 0
  runtime = await openRuntime({
    store: memoryStore(), models: { voice: ai.model('gpt-realtime-mini') },
    tools: [{ name: 'get_weather', description: 'The weather in a city now.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, run: ({ city }) => { ran++; return `${city}: 18 C and clear` } }],
  })
  await runtime.agent('lead', { voice: 'voice', tools: ['get_weather'], system: 'When asked for a story, tell a long one. Answer anything else in one short sentence. For the weather call get_weather.' })
  const speak = async text => ai.artifacts.bytes((await call(ai.model('gpt-4o-mini-tts'), 'speak', { text, format: 'pcm' })).audio)
  const [story, question] = [await speak('Please tell me a long story about the sea.'), await speak('Stop. What is the weather in Paris right now?')]
  const session = await runtime.talk('lead')
  const events = [{ type: 'ready' }]
  session.listen(event => { if (event.type !== 'ready') events.push(event) })
  await session.ready
  let sound = new Uint8Array(0)
  mic = setInterval(() => { const chunk = new Uint8Array(4800); chunk.set(sound.subarray(0, 4800)); sound = sound.subarray(4800); session.mic(chunk) }, 100)
  const seen = async test => { for (const end = Date.now() + 25000; Date.now() < end; await sleep(50)) if (events.some(test)) return; throw new Error(`Seen only ${[...new Set(events.map(({ type }) => type))]}`) }
  sound = story
  await seen(({ type }) => type === 'audio')
  await sleep(900)
  sound = question
  await seen(({ type }) => type === 'call')
  await seen(({ type, status, text }) => type === 'reply.settled' && status === 'completed' && /18|eighteen/i.test(text))
  session.close()
  await runtime.close()
  const facts = await runtime.facts()
  console.log('kept', clean(JSON.stringify(facts.filter(({ type }) => type.startsWith('voice.')).map(({ type, text, heard, of }) => [type, text?.slice(0, 50), heard, of]))))
  console.log('tool ran', ran, 'laws broken', JSON.stringify(judgeVoice(events)), JSON.stringify(judgeJournal(facts)))
} catch (error) { console.log('FAIL', clean(error.stack)); process.exitCode = 1 } finally { clearInterval(mic); await close() }
process.exit()
