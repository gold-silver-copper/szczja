// The parts between a page and its worker that need neither.
import { PortPlayer } from '../src/host/browser-audio.js'
import { connect } from '../src/host/rpc.js'
import { PageWatch } from '../src/host/watch.js'
import { equal, eventually, fails, ok, test, turn } from './harness.js'

test('two sides call each other, and only what the other offers', async () => {
  const { port1, port2 } = new MessageChannel()
  let stopped
  const here = connect(port1, { double: value => value * 2 })
  const there = connect(port2, {
    ask: value => there.call('double', value),
    bad: () => { throw Object.assign(new Error('no'), { code: 'nope' }) },
    wait: (_, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => { stopped = signal.reason.message; reject(signal.reason) }) }),
  })
  equal(await here.call('ask', 21), 42)
  await fails(here.call('bad'), 'nope')
  await fails(here.call('toString'), 'unsupported')
  const controller = new AbortController()
  const waiting = here.call('wait', null, { signal: controller.signal })
  await turn()
  controller.abort(new Error('enough'))
  await fails(waiting)
  await eventually(() => stopped === 'enough')
  port1.close()
  port2.close()
})

test('a page is frozen when it is silent, and not when it is hidden', () => {
  const told = []
  const watch = new PageWatch({ after: 3, froze: () => told.push('froze'), thawed: () => told.push('thawed') })
  const ticks = count => { for (let at = 0; at < count; at++) watch.tick() }
  ticks(2); watch.beat(); ticks(2); watch.beat()
  equal(told, [])
  ticks(10)
  equal([told, watch.silent], [['froze'], 10])
  watch.beat()
  equal(told, ['froze', 'thawed'])
  watch.beat({ hidden: true })
  ticks(10)
  equal(told, ['froze', 'thawed'])
})

test('a player on another thread believes the device about the time, and only for a moment without it', async () => {
  const { port1, port2 } = new MessageChannel()
  const sent = []
  port2.onmessage = ({ data }) => sent.push(data)
  const player = new PortPlayer(port1, 10)
  port2.postMessage(1000)
  await player.ready
  const data = new Uint8Array(4800)
  player.play({ reply: 1, ms: 100, data })
  player.play({ reply: 1, ms: 100, data })
  player.play({ reply: 2, ms: 1000, data: new Uint8Array(48000) })
  await eventually(() => sent.length === 3)
  ok(sent[0].at >= 1060 && sent[0].at < 1300, `it starts at ${sent[0].at}`)
  ok(Math.abs(sent[1].at - sent[0].at - 100) < 0.01, 'there is a gap')
  equal([sent[0].samples.length, data.length], [2400, 4800], 'the caller lost its sound')
  equal(player.heard(1), 0)
  await new Promise(resolve => setTimeout(resolve, 600))
  ok(player.heard(1) <= 200 && player.heard(2) === 0, 'the device said nothing, and more was taken for heard')
  port2.postMessage(sent[2].at + 510)
  await eventually(() => player.heard(2) > 0)
  equal(Math.round(player.heard(1)), 200)
  const heard = player.stop(2)
  ok(heard >= 500 && heard < 800, `${heard} ms were heard`)
  await eventually(() => sent.at(-1).stop)
  player.now() // it never goes back
  port1.close()
  port2.close()
})
