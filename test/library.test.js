import { chatBody, readChat } from '../src/providers/openai.js'
import { messagesBody, readMessages } from '../src/providers/anthropic.js'
import { fromBase64, sniff } from '../src/bytes.js'
import { png } from '../src/providers/png.js'
import { sse } from '../src/sse.js'
import { anthropic, Artifacts, assistant, authorized, call, callsOf, defineProvider, generate, memoryStore, openai, readArgs, scripted, stream, text, textOf, user } from '../src/index.js'
import { equal, fails, fixture, ok, test } from './harness.js'

const body = (value, size = Infinity) => {
  const bytes = new TextEncoder().encode(value)
  return new ReadableStream({ start(controller) { for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size)); controller.close() } })
}
const collect = async events => { const all = []; for await (const event of events) all.push(event); return all }
const answering = (exchange, seen = []) => async (url, init) => {
  seen.push({ url: String(url), init })
  return new Response(exchange.body, { status: exchange.status, headers: { 'content-type': 'text/event-stream' } })
}

test('events split at any byte and with any line end are put back together', async () => {
  const wire = ['event: a', 'data: {"é":', 'data: "東京"}', '', ': a comment', 'data:two', '', ''].join('\n')
  const should = [{ event: 'a', data: '{"é":\n"東京"}' }, { event: '', data: 'two' }]
  for (const end of ['\n', '\r\n', '\r']) for (const size of [1, 2, 3, 7, 1000]) equal(await collect(sse(body(wire.replaceAll('\n', end), size))), should, `line end ${JSON.stringify(end)}, ${size} bytes`)
})

test('a recorded OpenAI reply keeps its call and its letters', async () => {
  const { exchanges: [exchange] } = await fixture('openai-chat-tool-stream')
  const seen = []
  const model = openai({ fetch: answering(exchange, seen) }).model('gpt-4o-mini')
  const { message, usage } = await generate(model, { messages: [user('go')] })
  equal(message.stop.reason, 'calls')
  equal(callsOf(message).map(({ name }) => name), ['record_payload'])
  equal(readArgs(message, 0).args, { label: 'café 東京', values: [3, 5, 8], meta: { active: true } })
  ok(usage.input > 0 && usage.output > 0, 'the usage came after the end and was lost')
  equal(seen[0].url, 'https://api.openai.com/v1/chat/completions')
})

test('a recorded call that ran out of tokens is answered and never run', async () => {
  const { exchanges: [exchange] } = await fixture('openai-chat-cut-off-call')
  const { message } = await generate(openai({ fetch: answering(exchange) }).model('m'), { messages: [user('go')] })
  equal(message.stop.reason, 'length')
  ok(/before the arguments were whole/.test(readArgs(message, 0).error))
  const bare = { parts: [{ type: 'call', id: 'a', name: 'wipe', args: '' }], stop: { reason: 'length' } }
  ok(readArgs(bare, 0).error, 'a name without arguments passed for a call of none')
  equal(readArgs({ ...bare, stop: { reason: 'calls' } }, 0), { args: {} })
})

test('a stream that stops at any event before its end is no answer', async () => {
  const { exchanges: [exchange] } = await fixture('openai-chat-tool-stream')
  const events = exchange.body.split('\n\n').filter(event => event.trim())
  const end = events.findIndex(event => /"finish_reason":"/.test(event))
  ok(end > 5)
  for (const cut of [0, 1, 5, end]) await fails(generate(openai({ fetch: answering({ status: 200, body: `${events.slice(0, cut).join('\n\n')}\n\n` }) }).model('m'), { messages: [user('go')] }), 'cut-off')
})

test('a recorded Claude reply keeps its call', async () => {
  const { exchanges: [exchange] } = await fixture('anthropic-tool-stream')
  const { message, usage } = await generate(anthropic({ fetch: answering(exchange) }).model('claude'), { messages: [user('go')] })
  equal(readArgs(message, 0).args, { x: 9, y: 16 })
  equal([message.stop.reason, usage.input, usage.output], ['calls', 622, 69])
})

test('signed thinking goes back to the model that signed it, and to no other', async () => {
  const { exchanges: [exchange] } = await fixture('anthropic-thinking-stream')
  const { message } = await generate(anthropic({ fetch: answering(exchange) }).model('claude'), { messages: [user('go')] })
  const thought = message.parts.find(({ type }) => type === 'reasoning')
  ok(thought.native.signature && thought.native.thinking === thought.text)
  const turn = async model => (await messagesBody({ model, messages: [user('go'), message] })).messages[1].content
  equal((await turn('claude'))[0], thought.native)
  ok((await turn('another')).every(({ type }) => type === 'text'))
  ok(!JSON.stringify(await chatBody({ model: 'gpt', messages: [message] })).includes(thought.native.signature))
})

test('Claude gets the results of a turn and what the user said next as one message', async () => {
  const messages = [user('go'), { role: 'assistant', parts: [{ type: 'call', id: 'a', name: 'x', args: '{' }], stop: { reason: 'calls' } }, { role: 'tool', results: [{ call: 'a', name: 'x', parts: [text('no')], error: true }] }, user('more')]
  const { messages: turns } = await messagesBody({ model: 'claude', messages })
  equal(turns.map(({ role }) => role), ['user', 'assistant', 'user'])
  equal(turns[1].content[0].input, {}, 'broken arguments')
  equal(turns[2].content.map(({ type }) => type), ['tool_result', 'text'])
})

test('a picture from a tool reaches a chat that takes only text from tools', async () => {
  const artifacts = new Artifacts(memoryStore())
  const picture = await artifacts.put(png(2, 2, () => [1, 2, 3]))
  const { messages } = await chatBody({ model: 'm', messages: [
    { role: 'assistant', parts: [{ type: 'call', id: 'a', name: 'x', args: '{}' }, { type: 'call', id: 'b', name: 'y', args: '{}' }], stop: { reason: 'calls' } },
    { role: 'tool', results: [{ call: 'a', name: 'x', parts: [{ type: 'image', artifact: picture }] }, { call: 'b', name: 'y', parts: [text('fine')] }] },
  ] }, artifacts)
  equal(messages.map(({ role }) => role), ['assistant', 'tool', 'tool', 'user'], 'nothing may come between the results')
  ok(messages[3].content[1].image_url.url.startsWith('data:image/png;base64,iVBOR'))
})

test('calls with one id or none get one each', async () => {
  const chunks = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'x', arguments: '{}' } }, { index: 1, id: 'a', function: { name: 'x', arguments: '{}' } }, { index: 2, function: { name: 'x', arguments: '{}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]
  const provider = defineProvider({ id: 'p', ops: { chat: () => readChat(chunks.map(chunk => ({ data: JSON.stringify(chunk) }))) } })
  equal(callsOf((await generate(provider.model('m'), {})).message).map(({ id }) => id), ['a', 'a-2', 'call-3'])
})

test('recorded vectors come back in the order of the texts', async () => {
  const { exchanges: [exchange] } = await fixture('openai-embeddings')
  const shuffled = JSON.parse(exchange.body)
  const first = shuffled.data.find(({ index }) => index === 0).embedding
  shuffled.data.reverse()
  const model = openai({ fetch: async () => Response.json(shuffled) }).model('m')
  equal((await call(model, 'embed', { input: ['a', 'b', 'c'] })).vectors[0], first)
  await fails(call(model, 'embed', { input: ['a', 'b', 'c', 'd'] }), 'response')
})

test('a recorded picture is what its bytes say, and a refusal is in the provider\'s words', async () => {
  const { exchanges: [made] } = await fixture('openai-image')
  const seen = []
  const model = openai({ fetch: answering(made, seen) }).model('gpt-image')
  const { images: [picture] } = await call(model, 'image', { prompt: 'a circle', size: '1024x1024', extra: { output_format: 'jpeg' } })
  equal(picture.media, 'image/jpeg')
  equal(JSON.parse(seen[0].init.body), { model: 'gpt-image', prompt: 'a circle', size: '1024x1024', output_format: 'jpeg' })
  const { exchanges: [refused] } = await fixture('openai-image-refused')
  const error = await fails(call(openai({ fetch: answering(refused) }).model('m'), 'image', { prompt: 'x' }), 'provider')
  ok(error.status === 400 && error.message.includes('rig-invalid'))
})

test('an edit sends the bytes and names its source', async () => {
  const artifacts = new Artifacts(memoryStore())
  const source = await artifacts.put(png(2, 2, () => [9, 9, 9]))
  let form
  const model = openai({ artifacts, fetch: async (url, { body }) => { form = body; ok(url.endsWith('/images/edits')); return Response.json({ data: [{ b64_json: btoa(String.fromCharCode(...png(1, 1, () => [0, 0, 0]))) }] }) } }).model('m')
  const { images: [edited] } = await call(model, 'image', { prompt: 'darker', images: [source] })
  equal(edited.from, [source.id])
  equal(new Uint8Array(await form.get('image[]').arrayBuffer()), await artifacts.bytes(source))
  equal(form.get('prompt'), 'darker')
})

test('a credential goes to its own origin and nowhere else', async () => {
  const seen = []
  const fetch = authorized(async (url, init) => { seen.push([url.href, init.headers.get('authorization'), init.redirect]); return new Response() }, 'https://api.example', { authorization: 'secret' })
  await fetch('https://api.example/v1')
  for (const url of ['https://api.example.evil/v1', 'http://api.example/v1', 'https://evil/?https://api.example']) await fails(fetch(url), 'origin')
  equal(seen, [['https://api.example/v1', 'secret', 'error']])
})

test('what a provider cannot do is said, and a new operation needs no change here', async () => {
  const provider = defineProvider({ id: 'p', ops: { rerank: async ({ documents, model }) => ({ order: documents.map((_, at) => at).reverse(), model }) } })
  equal(await call(provider.model('m'), 'rerank', { documents: ['a', 'b'] }), { order: [1, 0], model: 'm' })
  await fails(call(provider.model('m'), 'image', {}), 'unsupported')
  await fails(call(provider.model('m'), 'toString', {}), 'unsupported')
})

test('an abort ends a stream at once', async () => {
  const controller = new AbortController()
  const model = scripted({ chat: () => 'one two three' }).model('m')
  await fails(async () => { for await (const { type } of stream(model, { messages: [] }, { signal: controller.signal })) if (type === 'delta') controller.abort(new Error('enough')) })
})

test('scripted pictures are PNG files, equal bytes are one artifact, and texts that share words are near', async () => {
  const model = scripted().model('m')
  ok(model.simulated)
  const [a, b] = [await call(model, 'image', { prompt: 'fox' }), await call(model, 'image', { prompt: 'fox' })]
  equal(a, b)
  equal(sniff(await model.artifacts.bytes(a.images[0])), 'image/png')
  if (globalThis.createImageBitmap) equal((await createImageBitmap(new Blob([await model.artifacts.bytes(a.images[0])], { type: 'image/png' }))).width, 48, 'a browser cannot read it')
  equal([...fromBase64('AAH/')], [0, 1, 255])
  equal(textOf(assistant('a', 'b')), 'ab')
})
