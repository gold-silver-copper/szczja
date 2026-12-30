import { purse, ROUND } from '../app/purse.js'
import { serveInterface } from '../src/app/port.js'
import { interfaceTools, supervise } from '../src/app/supervisor.js'
import { memoryStore, openRuntime, scripted, textOf } from '../src/index.js'
import { fakeStage, GOOD } from './fake-stage.js'
import { equal, eventually, fails, ok, test } from './harness.js'

const SECOND = `${GOOD}\nscreen.second = true`

async function app({ store = memoryStore(), goBack, seed = GOOD } = {}) {
  const runtime = await openRuntime({ store: memoryStore(), models: { main: scripted({ chat: ({ messages }) => `You said ${textOf(messages.at(-1))}` }).model('m') } })
  await runtime.agent('main', { model: 'main' })
  const stage = fakeStage()
  const supervisor = await supervise({ store, stage, goBack, seed: { 'main.js': seed }, serve: port => serveInterface(runtime, port), startMs: 300, answerMs: 400 })
  const close = async () => { await supervisor.close(); await runtime.close() }
  const running = () => supervisor.versions().find(({ live }) => live).note
  return { runtime, stage, supervisor, store, close, running }
}

/** A store that has two versions, the second being live. */
async function twoVersions() {
  const { supervisor, store, close } = await app()
  await supervisor.write('main.js', SECOND)
  await supervisor.apply('second')
  await close()
  return store
}

test('an interface is replaced while the agent works, and the new one shows the same', async () => {
  const { runtime, stage, supervisor, close, running } = await app()
  await stage.shown[0].type('hello')
  await eventually(() => stage.shown[0].screen.text.includes('You said hello'))
  await supervisor.write('main.js', SECOND)
  equal(stage.shown.length, 1)
  await supervisor.apply('second')
  equal(stage.shown.length, 1)
  ok(stage.shown[0].screen.second && stage.shown[0].screen.text.includes('You said hello'))
  equal(stage.shown[0].screen.view, runtime.view())
  equal(supervisor.versions().map(({ note, live }) => [note, live]), [['Original', false], ['second', true]])
  await supervisor.restore(0)
  ok(!stage.shown[0].screen.second)
  equal(running(), 'Original')
  equal(stage.frames.filter(({ open }) => open).length, 1, 'an old frame is left')
  await fails(supervisor.restore(7), 'app')
  await fails(supervisor.write('../main.js', ''), 'app')
  await close()
})

test('a version one cannot talk through never goes live, and what runs is not touched', async () => {
  const { stage, supervisor, close } = await app()
  const [running] = stage.shown
  const broken = {
    'does not parse': 'let (',
    'never gets ready': '',
    'throws at once': 'throw new Error("no")',
    'has no text box': GOOD.replace('screen.type =', 'const unused ='),
    'sends nothing': GOOD.replace('host.postMessage', '(() => {})'),
    'never shows the answer': GOOD.replace('JSON.stringify(data.value)', '"hello"'),
  }
  for (const [name, code] of Object.entries(broken)) {
    await supervisor.write('main.js', code)
    await fails(supervisor.apply(name), 'app').catch(error => { throw new Error(`${name}: ${error.message}`) })
    ok(stage.shown.length === 1 && stage.shown[0] === running, name)
  }
  equal(stage.frames.filter(({ open }) => open).length, 1, 'a frame of a test is left')
  equal(supervisor.versions().length, 1)
  await supervisor.write('main.js', GOOD)
  ok((await fails(supervisor.apply('nothing'), 'app')).message.includes('Nothing has changed'))
  await close()
})

test('an edit that forgets what it replaces wipes nothing, and the changes are told by their size', async () => {
  const { supervisor, close } = await app()
  const edit = args => interfaceTools.find(({ name }) => name === 'edit_interface').run(args, { capability: () => supervisor })
  await fails(edit({ name: 'main.js', new: 'x' }), 'app')
  await fails(edit({ name: 'main.js', old: 'not there', new: 'x' }), 'app')
  equal(supervisor.changes(), [])
  await edit({ name: 'style.css', new: 'a {}' })
  await edit({ name: 'main.js', old: 'let agent', new: 'let agent = null' })
  equal(supervisor.changes(), [{ name: 'main.js', before: GOOD.length, after: GOOD.length + 7 }, { name: 'style.css', before: null, after: 4 }])
  await edit({ name: 'main.js', new: 'x', whole: true })
  equal(supervisor.draft()['main.js'], 'x')
  await close()
})

test('a live version that no longer starts gives way to the one before', async () => {
  const store = await twoVersions()
  const kept = await store.get('app')
  kept.versions[1].files = { 'main.js': 'throw new Error("rotten")' }
  await store.set('app', kept)
  const { supervisor, close, running } = await app({ store })
  equal(running(), 'Original')
  ok(/rotten/.test(supervisor.notice))
  await close()
})

test('after a page that ended in disorder the user says whether to go back, unless a test explains it', async () => {
  const store = await twoVersions()
  const asked = []
  const start = async answer => {
    const { stage, supervisor, close, running } = await app({ store, goBack: (...versions) => { asked.push(versions.map(({ note }) => note)); return answer } })
    equal(stage.frames.length, 1, 'the version that was left out was started')
    await close()
    return [running(), supervisor.notice]
  }
  equal(await start(false), ['second', null])
  await store.set('app', { ...await store.get('app'), trial: 'endless loop' })
  const [version, notice] = await start(true)
  ok(version === 'second' && notice.includes('endless loop'))
  equal(asked, [['second', 'Original']], 'it was asked after a test that explains it')
  equal(await start(true), ['Original', 'You went back from "second" to "Original".'])
  equal(await start(true), ['Original', null], 'it did not stay')
  equal(asked.length, 2, 'there was nothing to go back to')
})

test('an interface can ask only for what the port has, as the user and nobody else', async () => {
  const { runtime, close } = await app()
  const { port1, port2 } = new MessageChannel()
  const detach = serveInterface(runtime, port1)
  const answers = []
  port2.onmessage = ({ data }) => { if (data.answer !== undefined) answers.push(data) }
  port2.postMessage(null)
  for (const [id, message] of [{ name: 'save' }, { name: 'close' }, { name: '__proto__' }, { name: 'send' }, { name: 'send', value: { agent: 'main', text: { length: 1 } } }, { name: 'artifact', value: { id: 'nothing' } }, { name: 'send', value: { agent: 'main', text: 'hi', by: 'kernel', mode: 'inform' } }].entries()) port2.postMessage({ ...message, id })
  await eventually(() => answers.length === 7)
  ok(answers.filter(({ answer }) => answer !== 6).every(({ error }) => error))
  await runtime.idle('main')
  equal((await runtime.facts()).filter(({ type }) => type === 'message').map(({ by, mode }) => [by, mode]), [['user', 'join']])
  detach()
  port2.close()
  await close()
})

test('many facts are few views, the last is right, and no piece comes before the view it belongs to', async () => {
  const told = []
  const views = () => told.filter(({ name }) => name === 'view')
  // It says nothing before a view shows that it was asked, so its pieces have a place.
  const provider = scripted({ chat: () => 'one two three', pause: () => eventually(() => views().at(-1).value.agents[0].open.some(({ kind }) => kind === 'chat')) })
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('m') } })
  await runtime.agent('main', { model: 'main' })
  const { port1, port2 } = new MessageChannel()
  port2.onmessage = ({ data }) => told.push(data)
  const detach = serveInterface(runtime, port1)
  for (let at = 0; at < 200; at++) await runtime.send('main', `${at}`, { mode: 'inform' })
  await eventually(() => views().at(-1)?.value.agents[0].waiting.length === 200)
  ok(views().length < 50, `${views().length} views`)
  await runtime.send('main', 'go')
  await runtime.idle('main')
  await eventually(() => views().at(-1).value.n === runtime.view().n)
  equal(views().at(-1).value, runtime.view())
  let open = []
  for (const { name, value } of told) {
    if (name === 'view') open = value.agents[0].open.map(({ n }) => n)
    else ok(open.includes(value.effect), 'a piece came before its view')
  }
  ok(told.some(({ name }) => name === 'delta'))
  detach()
  port2.close()
  await runtime.close()
})

test('who never changed the interface gets a new original, and who did keeps theirs', async () => {
  const store = memoryStore()
  const seen = async (seed, act) => {
    const one = await app({ store, seed })
    await act?.(one.supervisor)
    const versions = one.supervisor.versions().map(({ note, live }) => live ? `(${note})` : note)
    await one.close()
    return versions
  }
  equal(await seen(GOOD), ['(Original)'])
  equal(await seen(SECOND), ['Original', '(The new original)'])
  equal(await seen(SECOND), ['Original', '(The new original)'])
  equal(await seen(`throw new Error('no')\n${SECOND}`), ['Original', '(The new original)', 'The new original'], 'one that does not start is left again')
  equal(await seen(SECOND, async supervisor => { await supervisor.write('main.js', `${GOOD}\n// mine`); await supervisor.apply('mine') }), ['Original', 'The new original', 'The new original', '(mine)'])
  equal(await seen(`${GOOD}\n// newer`), ['Original', 'The new original', 'The new original', '(mine)'])
})

test('requests that cost money are asked for after each round, and after a no none is sent', async () => {
  const answers = [true, false]
  let asked = 0
  let sent = 0
  const send = purse({ key: 'sk-secret-key', fetch: async () => { sent++; return new Response('ok') }, allow: async () => { await new Promise(resolve => setTimeout(resolve, 5)); return answers[asked++] } })
  const chat = () => send('https://api.openai.com/v1/chat/completions')
  await Promise.all(Array.from({ length: ROUND }, chat))
  equal([sent, asked], [ROUND, 0])
  await Promise.all([chat(), chat(), chat()])
  equal([sent, asked], [ROUND + 3, 1], 'some at once are asked for once')
  await Promise.all(Array.from({ length: ROUND - 3 }, chat))
  equal([sent, asked], [2 * ROUND, 1])
  await Promise.all([fails(chat()), fails(send('https://api.openai.com/v1/images/generations'))])
  await fails(chat())
  equal([sent, asked], [2 * ROUND, 2], 'after a no it asked or sent again')
  await send('https://api.openai.com/v1/models')
})

test('a refusal that repeats the key is told without it', async () => {
  const send = purse({ key: 'odd/key', fetch: async () => new Response('{"error":{"message":"Wrong: odd/key, sk-proj-abc***wxyz"}}', { status: 429, headers: { 'retry-after': '3', 'content-type': 'application/json' } }), allow: () => true })
  const answer = await send('https://api.openai.com/v1/chat/completions')
  equal([answer.status, answer.headers.get('retry-after')], [429, '3'])
  equal((await answer.json()).error.message, 'Wrong: (the key), (the key)')
})

test('a stream that repeats the key is told without it, also in two pieces, and as it comes', async () => {
  for (const [end, type] of [['\n', 'text/event-stream; charset=utf-8'], ['\r', 'Text/Event-Stream'], ['\r\n', 'text/event-stream']]) {
    const pieces = [`data: one${end}${end}da`, 'ta: Wrong: sk-sec', `ret-key é${end}${end}`, 'data: sk-secret-key']
    let next
    const body = new ReadableStream({ start(out) { next = () => { const piece = pieces.shift(); if (piece === undefined) out.close(); else out.enqueue(new TextEncoder().encode(piece)) } } })
    const send = purse({ key: 'sk-secret-key', fetch: async () => new Response(body, { headers: { 'content-type': type } }), allow: () => true })
    const reader = (await send('https://api.openai.com/v1/chat/completions')).body.pipeThrough(new TextDecoderStream()).getReader()
    next()
    equal((await reader.read()).value, `data: one${end}${end}`, 'it waited for more')
    for (let at = 0; at < 4; at++) next()
    let rest = ''
    for (let one = await reader.read(); !one.done; one = await reader.read()) rest += one.value
    equal(rest, `data: Wrong: (the key) é${end}${end}data: (the key)`)
  }
})

test('what was stopped asks for no money', async () => {
  let asked = 0
  const send = purse({ key: 'k', fetch: async () => new Response('ok'), allow: () => { asked++; return true } })
  for (let at = 0; at < ROUND; at++) await send('https://api.openai.com/v1/chat/completions')
  await fails(send('https://api.openai.com/v1/chat/completions', { signal: AbortSignal.abort(new Error('stopped')) }))
  equal(asked, 0)
})
