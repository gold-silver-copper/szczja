import { serveInterface } from '../src/app/port.js'
import { Supervisor } from '../src/app/supervisor.js'
import { memoryStore, openRuntime, scripted, textOf } from '../src/index.js'
import { fakeStage, GOOD } from './fake-stage.js'
import { equal, eventually, fails, ok, test } from './harness.js'

async function app({ store = memoryStore(), seed = { 'main.js': GOOD } } = {}) {
  const runtime = await openRuntime({ store: memoryStore(), models: { main: scripted({ chat: ({ messages }) => `You said ${textOf(messages.at(-1))}` }).model('m') } })
  await runtime.agent('main', { model: 'main' })
  const stage = fakeStage()
  const supervisor = new Supervisor({ store, stage, seed, serve: port => serveInterface(runtime, port), startMs: 300, answerMs: 400 })
  const close = async () => { await supervisor.close(); await runtime.close() }
  return { runtime, stage, supervisor, store, close }
}

test('an interface is replaced while the agent works, and the new one shows the same', async () => {
  const { runtime, stage, supervisor, close } = await app()
  const original = await supervisor.boot()
  await stage.shown[0].type('hello')
  await eventually(() => stage.shown[0].screen.text.includes('You said hello'))
  await supervisor.write('main.js', `${GOOD}\nscreen.second = true`)
  equal(stage.shown.length, 1)
  const next = await supervisor.apply('second')
  equal(stage.shown.length, 1)
  ok(stage.shown[0].screen.second && stage.shown[0].screen.text.includes('You said hello'))
  equal(stage.shown[0].screen.view, runtime.view())
  equal((await supervisor.versions()).map(({ id, live }) => [id, live]), [[original, false], [next, true]])
  await supervisor.restore(original)
  ok(!stage.shown[0].screen.second)
  equal(stage.frames.filter(({ open }) => open).length, 1, 'an old frame is left')
  await close()
})

test('a version one cannot talk through never goes live, and what runs is not touched', async () => {
  const { stage, supervisor, close } = await app()
  await supervisor.boot()
  const running = stage.shown[0]
  const broken = {
    'does not parse': 'let (',
    'never gets ready': '',
    'throws at once': 'throw new Error("no")',
    'has no text box': GOOD.replace('screen.type =', 'const unused ='),
    'sends nothing': GOOD.replace('host.postMessage', '(() => {})'),
    'never shows the answer': GOOD.replace('JSON.stringify(data.view)', '"hello"'),
  }
  for (const [name, code] of Object.entries(broken)) {
    await supervisor.write('main.js', code)
    await fails(supervisor.apply(name), 'app').catch(error => { throw new Error(`${name}: ${error.message}`) })
    ok(stage.shown.length === 1 && stage.shown[0] === running, name)
  }
  equal((await supervisor.versions()).length, 1)
  await supervisor.discard()
  await fails(supervisor.apply('nothing'), 'app')
  await close()
})

test('a live version that no longer starts gives way to the one before', async () => {
  const first = await app()
  const original = await first.supervisor.boot()
  await first.supervisor.write('main.js', `${GOOD}\nscreen.second = true`)
  const second = await first.supervisor.apply('second')
  const version = await first.store.get(`app:version:${second}`)
  await first.store.set(`app:version:${second}`, { ...version, files: { 'main.js': 'throw new Error("rotten")' } })
  await first.close()
  const next = await app({ store: first.store })
  equal(await next.supervisor.boot(), original)
  ok(/rotten/.test(next.supervisor.notice))
  await next.close()
})

test('after a page that ended in disorder the user says whether to go back, unless a test explains it', async () => {
  const first = await app()
  const original = await first.supervisor.boot({ goBack: () => { throw new Error('there is nothing to go back to') } })
  await first.supervisor.write('main.js', `${GOOD}\nscreen.second = true`)
  const second = await first.supervisor.apply('second')
  await first.close()
  const start = async goBack => {
    const next = await app({ store: first.store })
    const id = await next.supervisor.boot({ goBack })
    equal(next.stage.frames.length, 1, 'the version that was left out was started')
    const { notice } = next.supervisor
    await next.close()
    return { id, notice }
  }
  const asked = []
  equal((await start((...versions) => { asked.push(versions.map(({ note }) => note)); return false })).id, second)
  await first.store.set('app:trial', 'third')
  equal((await start(() => { throw new Error('it was asked') })).id, second)
  const { id, notice } = await start((...versions) => { asked.push(versions.map(({ note }) => note)); return true })
  equal(id, original)
  ok(notice.includes('went back from "second"'))
  equal(asked, [['second', 'Original'], ['second', 'Original']])
  equal((await start()).id, original, 'it did not stay')
})

test('a test that never finished is told at the next start', async () => {
  const { store, supervisor, close } = await app()
  await store.set('app:trial', 'endless loop')
  await supervisor.boot()
  ok(supervisor.notice.includes('endless loop'))
  equal(await store.get('app:trial'), undefined)
  await close()
})

test('an interface can ask only for what the port has, as the user and nobody else', async () => {
  const { runtime, close } = await app()
  const { port1, port2 } = new MessageChannel()
  const detach = serveInterface(runtime, port1)
  const answers = []
  port2.onmessage = ({ data }) => { if (data.type === 'reply') answers.push(data) }
  for (const [request, message] of [{ type: 'save' }, { type: 'close' }, { type: '__proto__' }, null, { type: 'send', agent: 'main', text: { length: 1 } }, { type: 'artifact', id: 'nothing' }, { type: 'send', agent: 'main', text: 'hi', by: 'kernel', mode: 'inform' }].entries()) port2.postMessage(message && { ...message, request })
  await eventually(() => answers.length === 7)
  ok(answers.filter(({ request }) => request !== 6).every(({ error }) => error))
  await runtime.idle('main')
  equal((await runtime.facts()).filter(({ type }) => type === 'message.accepted').map(({ by, mode }) => [by, mode]), [['user', 'join']])
  detach()
  port2.close()
  await close()
})
