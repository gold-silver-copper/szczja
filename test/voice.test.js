import { toBase64 } from '../src/bytes.js'
import { realtime } from '../src/providers/openai-realtime.js'
import { sound } from '../src/providers/scripted-call.js'
import { call as operate, judgeJournal, judgeVoice, memoryLink, memoryStore, openai, openRuntime, openVoice, Player, scripted, VoiceCore } from '../src/index.js'
import { equal, eventually, fails, fixture, ok, test, turn } from './harness.js'

/** Speaks and listens to a call in steps of 100 ms of its own time. */
export async function pump(session, time, ms, loud = false) {
  for (let left = ms; left > 0; left -= 100) {
    time.now += 100
    session.mic(sound(100, loud))
    await turn()
  }
}

async function call(voice, setup = {}) {
  const time = { now: 0 }
  const events = []
  const session = await operate(scripted({ voice }).model('v'), 'voice', setup, { player: new Player(() => time.now) })
  session.listen(event => events.push(event))
  await session.ready
  const of = type => events.filter(event => event.type === type)
  return { time, events, session, of, pump: (ms, loud) => pump(session, time, ms, loud) }
}
const STORY = { hears: 'Tell me a story.', says: 'Once upon a time.', ms: 8000 }
const ASK = { hears: 'What is the weather?', calls: [{ name: 'weather', args: { city: 'Paris' } }], then: { says: 'It is {result}.', ms: 600 } }

test('a recorded call: the same requests go up at the same moments', async () => {
  const { frames } = await fixture('openai-realtime')
  const time = { now: 0 }
  const core = new VoiceCore({
    wire: realtime(), player: new Player(() => time.now),
    setup: { instructions: 'x', tools: [{ name: 'get_weather', description: 'd', parameters: {} }] },
  })
  const sent = []
  const events = []
  const take = ({ frames, events: told }) => {
    sent.push(...frames.map(frame => ({ at: time.now, ...JSON.parse(frame) })))
    events.push(...told)
    for (const { type, reply, call } of told) if (type === 'call') take(core.answer(reply, call, '{"celsius":18,"sky":"clear"}'))
  }
  take(core.opened())
  for (const { dir, ms, frame, bytes, close } of frames) {
    time.now = ms
    if (dir !== 'down') continue
    if (close) take(core.end('closed'))
    else if (frame) take(core.frame(JSON.stringify(bytes ? { ...frame, delta: toBase64(new Uint8Array(bytes)) } : frame)))
  }
  const asked = frames.filter(({ dir, frame }) => dir === 'up' && frame && frame.type !== 'input_audio_buffer.append').map(({ ms, frame }) => ({ at: ms, ...frame }))
  equal(sent.map(({ type }) => type), asked.map(({ type }) => type))
  for (const [index, { at }] of asked.entries()) ok(Math.abs(sent[index].at - at) <= 5, `request ${index} went at ${sent[index].at}, not ${at}`)
  const [mine, theirs] = [sent, asked].map(all => all.find(({ type }) => type === 'conversation.item.truncate'))
  equal(mine.item_id, theirs.item_id)
  ok(Math.abs(mine.audio_end_ms - theirs.audio_end_ms) <= 100, `${mine.audio_end_ms} ms were heard, the tape says ${theirs.audio_end_ms}`)
  equal(judgeVoice(events), [])
  const cut = events.find(({ type }) => type === 'reply.cut')
  ok(cut.of > cut.ms * 5, 'far more had arrived than was heard')
})

test('a reply that is spoken over stops where it was heard, and the provider forgets the rest', async () => {
  const { session, events, of, pump } = await call([STORY, { hears: 'Stop.', says: 'Fine.', ms: 400 }])
  await pump(600, true)
  await pump(1500)
  await pump(600, true)
  const [cut] = of('reply.cut')
  ok(cut.ms > 0 && cut.ms < 1700 && cut.of > cut.ms, JSON.stringify(cut))
  await pump(2000)
  equal(of('truncated').map(({ ms }) => ms), [cut.ms])
  equal(of('reply.settled').map(({ status }) => status), ['cut', 'completed'])
  session.close()
  equal(judgeVoice(events), [])
})

test('sound that was all made and is still playing is cut too, and nothing is cancelled', async () => {
  const { session, events, of, pump } = await call([{ ...STORY, ms: 1600 }, { hears: 'Stop.', says: 'Fine.', ms: 200 }])
  await pump(600, true)
  await pump(1000)
  ok(of('reply.ended').length === 1 && !of('reply.settled').length, 'it must have ended and still be playing')
  await pump(300, true)
  await pump(1500)
  equal(of('reply.cut').length, 1)
  equal(of('truncated').length, 1)
  equal(of('reply.settled')[0].status, 'cut', 'it was all made, and not all heard')
  equal(of('error'), [], 'a cancel of nothing is refused')
  session.close()
  equal(judgeVoice(events), [])
})

test('a reply that was heard to its end is never cut', async () => {
  const { session, events, of, pump } = await call([{ ...STORY, ms: 500 }, { hears: 'And?', says: 'No more.', ms: 200 }])
  await pump(600, true)
  await pump(3000)
  await pump(600, true)
  await pump(2000)
  equal(of('reply.cut'), [])
  session.close()
  equal(judgeVoice(events), [])
})

test('a tool answer waits until nobody speaks, and is asked for once', async () => {
  const { session, events, of, pump } = await call([ASK])
  await pump(600, true)
  await pump(600)
  const [{ reply, call: id, args }] = of('call')
  equal(JSON.parse(args), { city: 'Paris' })
  session.answer(reply, id, 'clear')
  await fails(() => session.answer(reply, id, 'again'), 'call')
  await pump(2000)
  equal(of('reply.settled').map(({ text }) => text), ['', 'It is clear.'])
  equal(of('error'), [])
  session.close()
  equal(judgeVoice(events), [])
})

test('an answer that comes while the person speaks goes with the provider\'s own reply', async () => {
  const { session, events, of, pump } = await call([ASK, { hears: 'Hurry.', says: 'Clear.', ms: 200 }])
  await pump(600, true)
  await pump(600)
  await pump(200, true)
  session.answer(1, of('call')[0].call, 'clear')
  await pump(2000)
  equal(of('reply.started').length, 2, 'it was asked for twice')
  equal(of('error'), [])
  session.close()
  equal(judgeVoice(events), [])
})

test('written words and a button work in a call, and hanging up closes everything once', async () => {
  const { session, events, of, pump } = await call([STORY])
  session.say('hello')
  await turn(); await turn()
  await pump(3000)
  equal(of('reply.settled')[0].text, 'You wrote: hello')
  await pump(600, true)
  await pump(1200)
  session.interrupt()
  await pump(300)
  equal(of('reply.cut').length, 1)
  session.close('bye')
  equal(await session.closed, 'bye')
  await fails(() => session.say('more'), 'not-open')
  session.mic(sound(100))
  equal(session.dropped, 1)
  equal(events.at(-1), { type: 'ended', why: 'bye' })
  equal(judgeVoice(events), [])
})

test('a call that ends at any moment closes all it opened', async () => {
  for (let at = 100; at <= 2600; at += 100) {
    const { session, events, pump } = await call([STORY, ASK])
    await pump(Math.min(at, 600), true)
    if (at > 600) await pump(at - 600)
    session.close()
    equal(judgeVoice(events), [], `ended at ${at} ms`)
  }
})

/** A core that is told the provider's events one by one, in any order one likes. */
function bench() {
  const time = { now: 0 }
  const core = new VoiceCore({ wire: realtime(), setup: {}, player: new Player(() => time.now) })
  const sent = []
  const events = []
  const take = ({ frames, events: told }) => { sent.push(...frames.map(frame => JSON.parse(frame))); events.push(...told) }
  const tell = (type, fields) => take(core.frame(JSON.stringify({ type, ...fields })))
  const count = type => sent.filter(frame => frame.type === type).length
  const reply = { begins: id => tell('response.created', { response: { id } }), ends: (id, status = 'completed') => tell('response.done', { response: { id, status } }) }
  tell('session.created')
  tell('session.updated')
  return { time, core, sent, events, take, tell, count, reply }
}

test('what is said between a request and its reply is asked for after it', () => {
  const { core, take, count, reply } = bench()
  take(core.say('a'))
  take(core.say('b'))
  equal(count('response.create'), 1)
  reply.begins('r1')
  reply.ends('r1')
  equal(count('response.create'), 2)
  reply.begins('r2')
  reply.ends('r2')
  equal(count('response.create'), 2)
})

test('a request that met the provider\'s own reply is made again after it, and other errors change nothing', () => {
  const { core, sent, events, take, tell, count, reply } = bench()
  take(core.say('a'))
  tell('error', { error: { code: 'other', message: 'something else' } })
  take(core.say('b'))
  equal(count('response.create'), 1, 'an error about something else let a second request out')
  const { event_id } = sent.findLast(({ type }) => type === 'response.create')
  reply.begins('own')
  tell('error', { error: { code: 'conversation_already_has_active_response', message: 'busy', event_id } })
  equal(count('response.create'), 1)
  reply.ends('own')
  equal(count('response.create'), 2)
  equal(events.filter(({ type }) => type === 'error').length, 1)
})

test('sound that comes after its reply was cut is not played, and the provider forgets it', () => {
  const { core, sent, events, take, tell, reply } = bench()
  reply.begins('r')
  take(core.interrupt())
  tell('response.output_audio.delta', { response_id: 'r', item_id: 'i', delta: toBase64(new Uint8Array(4800)) })
  reply.ends('r', 'cancelled')
  equal(events.filter(({ type }) => type === 'audio'), [])
  equal(sent.filter(({ type }) => type === 'conversation.item.truncate').map(({ item_id, audio_end_ms }) => [item_id, audio_end_ms]), [['i', 0]])
  take(core.end('bye'))
  equal(judgeVoice(events), [])
})

test('a provider that ends the call ends it once, with everything in it', () => {
  const wire = { ...realtime(), decode: data => data === 'over' ? [{ type: 'ended', why: 'time is up' }] : realtime().decode(data) }
  const core = new VoiceCore({ wire, setup: {}, player: new Player(() => 0) })
  const events = ['{"type":"session.updated"}', '{"type":"response.created","response":{"id":"r"}}', 'over', 'over'].flatMap(data => core.frame(data).events)
  equal(events.map(({ type }) => type), ['ready', 'reply.started', 'reply.cut', 'reply.ended', 'reply.settled', 'ended'])
  equal(judgeVoice(events), [])
})

test('a transcript that comes after the next answers keeps its place, and one that fails holds up nothing', async () => {
  const [mine, theirs] = memoryLink()
  const model = { ...scripted().model('v'), ops: { voice: (setup, context) => openVoice({ ...context, setup, wire: realtime(), link: mine }) } }
  const runtime = await openRuntime({ store: memoryStore(), models: { voice: model } })
  await runtime.agent('main', { voice: 'voice' })
  const session = await runtime.talk('main', { player: new Player(() => 0) })
  const tell = (type, fields) => theirs.send(JSON.stringify({ type, ...fields }))
  const speaks = item_id => { tell('input_audio_buffer.speech_started', { item_id }); tell('input_audio_buffer.speech_stopped', { item_id }) }
  const heard = (item_id, transcript) => tell('conversation.item.input_audio_transcription.completed', { item_id, transcript })
  const answers = (id, delta) => { tell('response.created', { response: { id } }); tell('response.output_audio_transcript.delta', { response_id: id, delta }); tell('response.done', { response: { id, status: 'completed' } }) }
  tell('session.created')
  tell('session.updated')
  await session.ready
  speaks('a'); answers('1', 'Stopping.')
  speaks('b'); answers('2', 'It is russet.'); heard('b', 'What colour?')
  speaks('c'); tell('conversation.item.input_audio_transcription.failed', { item_id: 'c', error: { message: 'no' } }); answers('3', 'Pardon?')
  await turn()
  equal((await runtime.facts()).filter(({ type }) => type === 'said'), [], 'it did not wait')
  heard('a', 'Stop.')
  await eventually(async () => (await runtime.facts()).filter(({ type }) => type === 'said').length === 3)
  equal((await runtime.facts()).filter(({ text }) => text).map(({ text }) => text), ['Stop.', 'Stopping.', 'What colour?', 'It is russet.', 'Pardon?'])
  await runtime.close()
})

test('writes asked for in one spoken reply run one by one, and a stop reaches them and not the call', async () => {
  const time = { now: 0 }
  const order = []
  let stuck
  const provider = scripted({ voice: [{ hears: 'Do it.', calls: [{ name: 'one' }, { name: 'two' }], then: { says: 'Done: {result}', ms: 200 } }, { hears: 'More.', calls: [{ name: 'hang' }], then: { says: 'So: {result}', ms: 200 } }] })
  const write = (name, run) => ({ name, description: name, parameters: {}, run })
  const runtime = await openRuntime({
    store: memoryStore(), models: { voice: provider.model('v') },
    tools: [write('one', async () => { order.push('1+'); await turn(); await turn(); order.push('1-') }), write('two', () => { order.push('2') }), write('hang', () => { stuck = true; return new Promise(() => {}) })],
  })
  await runtime.agent('main', { voice: 'voice', tools: ['one', 'two', 'hang'] })
  const session = await runtime.talk('main', { player: new Player(() => time.now) })
  const events = []
  session.listen(event => events.push(event))
  await session.ready
  const until = async test => { for (let at = 0; at < 100 && !test(); at++) await pump(session, time, 100); ok(test()) }
  await pump(session, time, 300, true)
  await until(() => events.some(({ type, text }) => type === 'reply.settled' && text.startsWith('Done')))
  equal(order, ['1+', '1-', '2'])
  await pump(session, time, 300, true)
  await until(() => stuck)
  await runtime.stop('main')
  await until(() => events.some(({ type, text }) => type === 'reply.settled' && text.includes('It was stopped')))
  session.close()
  await runtime.close()
  equal(judgeJournal(await runtime.facts()), [])
})

test('a call to OpenAI is opened with a secret for it alone, and ends with its socket', async () => {
  const sockets = []
  class WebSocket {
    readyState = 1
    bufferedAmount = 0
    sent = []
    constructor(url, protocols) { Object.assign(this, { url, protocols }); sockets.push(this); queueMicrotask(() => this.onopen()) }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3; this.closed = true }
    tell(event) { this.onmessage({ data: JSON.stringify(event) }) }
  }
  const asked = []
  const ai = openai({ WebSocket, fetch: async (url, { body }) => { asked.push([url, JSON.parse(body)]); return Response.json({ value: 'for-one-call' }) } })
  const session = await operate(ai.model('gpt-realtime-mini'), 'voice', { instructions: 'x' })
  const [socket] = sockets
  equal(asked, [['https://api.openai.com/v1/realtime/client_secrets', { session: { type: 'realtime', model: 'gpt-realtime-mini' } }]])
  equal([socket.url, socket.protocols], ['wss://api.openai.com/v1/realtime?model=gpt-realtime-mini', ['realtime', 'openai-insecure-api-key.for-one-call']])
  socket.tell({ type: 'session.created' })
  equal(socket.sent.map(({ type }) => type), ['session.update'])
  socket.tell({ type: 'session.updated' })
  await session.ready
  session.mic(new Uint8Array(4800))
  socket.bufferedAmount = 1e6
  session.mic(new Uint8Array(4800))
  equal([socket.sent.length, session.dropped], [2, 1], 'late sound was queued')
  socket.onclose({ code: 1006, reason: '' })
  equal(await session.closed, 'The connection closed (1006)')
  ok(socket.closed)
})

test('what waits behind a reply that is cut moves up', () => {
  const time = { now: 0 }
  const player = new Player(() => time.now)
  player.play({ reply: 1, ms: 1000 })
  player.play({ reply: 2, ms: 1000 })
  time.now = 400
  equal(player.stop(1), 400)
  time.now = 900
  equal([player.heard(1), player.heard(2)], [400, 500])
})

test('the laws notice each planted mistake', () => {
  const good = [
    { type: 'ready' }, { type: 'reply.started', reply: 1 }, { type: 'audio', reply: 1, at: 0, ms: 100 }, { type: 'audio', reply: 1, at: 100, ms: 100 },
    { type: 'reply.ended', reply: 1, status: 'completed' }, { type: 'call', reply: 1, call: 'a' }, { type: 'reply.settled', reply: 1 }, { type: 'ended' },
  ]
  equal(judgeVoice(good), [])
  const plant = (at, remove, ...add) => [...new Set(judgeVoice(good.toSpliced(at, remove, ...add)).map(({ law }) => law))]
  equal(plant(0, 1)[0], 'ready-first')
  ok(plant(2, 1).includes('sound-is-whole'))
  ok(plant(5, 0, { type: 'audio', reply: 1, at: 200, ms: 1 }).includes('sound-has-a-home'))
  ok(plant(3, 0, { type: 'reply.cut', reply: 1, ms: 50 }).includes('cut-means-quiet'))
  ok(plant(4, 0, { type: 'reply.cut', reply: 1, ms: 5000 }).includes('cut-is-honest'))
  ok(plant(5, 0, { type: 'reply.cut', reply: 1, ms: 200 }).includes('no-false-cut'))
  ok(plant(5, 0, { type: 'call', reply: 1, call: 'a' }).includes('call-once'))
  ok(plant(2, 0, { type: 'call', reply: 1, call: 'b' }).includes('call-once'))
  ok(plant(6, 1).includes('reply-closes'))
  ok(plant(7, 0, { type: 'ended' }).includes('one-end'))
})
