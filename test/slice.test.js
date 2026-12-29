import { crew, demo } from '../app/crew.js'
import { serveInterface } from '../src/app/port.js'
import { interfaceTools, supervise } from '../src/app/supervisor.js'
import { artifactsOf } from '../src/content.js'
import { judgeJournal, judgeVoice, memoryStore, openRuntime, Player, verifyJournal } from '../src/index.js'
import { crashEverywhere } from './agent.test.js'
import { fakeStage, GOOD } from './fake-stage.js'
import { equal, eventually, ok, test } from './harness.js'
import { pump } from './voice.test.js'

/**
 * Everything at once and all of it simulated: a picture made and changed by a second agent, memory,
 * a call that is interrupted, a tool in that call, and the interface replaced while both go on.
 */
test('two agents, pictures, memory, an interrupted call and a new interface in the middle of it', async () => {
  const store = memoryStore()
  const held = { on: false, go: null }
  const provider = demo({ pause: () => held.on ? new Promise(resolve => { held.go = () => { held.on = false; resolve() } }) : Promise.resolve() })
  const { models, tools, plugins, setup } = crew(provider, true)
  const all = [...tools, ...interfaceTools]
  const app = {}
  const open = async () => {
    const runtime = await openRuntime({ store, models, tools: all, plugins, capabilities: { interface: { draft: () => app.supervisor.draft(), write: (...args) => app.supervisor.write(...args), apply: note => app.supervisor.apply(note) } } })
    await setup(runtime)
    return runtime
  }
  const runtime = await open()
  const stage = fakeStage()
  const supervisor = app.supervisor = await supervise({ store, stage, seed: { 'main.js': GOOD }, serve: port => serveInterface(runtime, port) })
  const lead = () => runtime.view().agents.find(({ name }) => name === 'lead')
  const now = (agent, kind) => agent.open.some(span => span.kind === kind)

  // A picture, from memory, by way of the painter.
  await stage.shown[0].type('Paint the fox')
  await eventually(() => lead().log.at(-1)?.kind === 'ended')
  const reply = lead().log.find(({ kind, results }) => kind === 'reply' && results.length)
  const [picture] = artifactsOf(reply.results[0].value)
  equal([picture.media, picture.from.length], ['image/png', 1], 'it was painted and then changed')
  ok(JSON.stringify(runtime.messages('painter')).includes('russet'), 'the painter was not told what is remembered')
  ok((await runtime.artifacts.bytes(picture)).length === picture.size)

  // A call in which the person interrupts.
  const time = { now: 0 }
  const events = [{ type: 'ready' }] // the runtime heard it first
  const session = await runtime.talk('lead', { player: new Player(() => time.now) })
  session.listen(event => { if (event.type !== 'ready') events.push(event) })
  await session.ready
  await pump(session, time, 1000, true)
  await pump(session, time, 1500)
  held.on = true // the painter will take its time
  await pump(session, time, 600, true)
  await pump(session, time, 700)
  await eventually(() => held.go, 'the call never reached the painter')
  equal(events.filter(({ type }) => type === 'reply.cut').length, 1)

  // The interface goes while the painter works and the call is open.
  const old = stage.shown[0]
  await supervisor.write('main.js', `${GOOD}\nscreen.second = true`)
  const swap = supervisor.apply('second')
  while (!stage.shown[0]?.screen.second) await pump(session, time, 100)
  await swap
  ok(!old.open && stage.shown.length === 1)
  equal([now(lead(), 'voice'), events.at(-1).type === 'ended'], [true, false], 'the call ended')
  ok(now(stage.shown[0].screen.view.agents.find(({ name }) => name === 'painter'), 'turn'), 'the new interface does not show the work')

  held.go()
  await runtime.idle('painter')
  await eventually(async () => { await pump(session, time, 100); return events.some(({ type, text }) => type === 'reply.settled' && text.includes('The painter is done')) })
  await eventually(() => stage.shown[0].screen.text.includes('The painter is done'), 'the new interface was not told')
  session.close()
  await session.closed
  await eventually(() => !now(lead(), 'voice'))
  equal(judgeVoice(events), [])
  const talked = lead().log.filter(({ kind }) => ['heard', 'said'].includes(kind)).map(({ kind }) => kind)
  equal(talked, ['heard', 'said', 'heard', 'said'], 'the call is not in the order in which it was spoken')
  const said = lead().log.find(({ kind }) => kind === 'said')
  ok(said.heard > 0 && said.heard < said.of, 'the journal does not say what was heard')

  const read = JSON.stringify(runtime.messages('lead'))
  ok(/they heard \d\.\d s of/.test(read), 'the model is not told that it was interrupted')

  // The agent changes its own interface, and what it had said stays.
  await runtime.send('lead', 'Make it violet')
  await runtime.idle('lead')
  ok(stage.shown[0].files['theme.css'].includes('rebeccapurple') && stage.shown[0].screen.second)

  const before = runtime.view()
  await supervisor.close()
  await runtime.close()
  const facts = await runtime.facts()
  equal(judgeJournal(facts), [])
  equal(await verifyJournal(facts, all), [])
  crashEverywhere(facts)
  const again = await open()
  equal(again.view().agents.map(({ log }) => log), before.agents.map(({ log }) => log))
  await again.close()
})
