/**
 * Does a fast stream of one agent starve the rest? Baseline kernel, one source and one way to yield a run:
 *   node lab/starve.mjs            starts every run in a process of its own and watches it from outside
 * Sources: `ready`, an iterator that never waits, and `http`, a real response of another process read with
 * fetch and the real decoder, as fast as it comes and in large chunks. Each lasts SECONDS.
 * Ways: `none`, `micro` (await a resolved promise after each piece) and `port`, `timer`, `immediate`: a task of the host once 8 ms went by, got in three ways.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { memoryStore, openai, openRuntime, scripted } from '../src/index.js'

const SECONDS = 3
const SLICE_MS = 8
const [role, source, way] = process.argv.slice(2)
const here = fileURLToPath(import.meta.url)
const start = (...args) => spawn(process.execPath, [...globalThis.Deno ? ['run', '-A'] : [], here, ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Resolves in a task of its own, after timers and I/O had their chance. A timer would do, but browsers make those wait 4 ms. */
const channel = new MessageChannel()
const resting = []
channel.port1.onmessage = () => resting.shift()()
const viaPort = () => new Promise(resolve => { resting.push(resolve); channel.port2.postMessage(0) })
const HOST = { port: viaPort, timer: () => new Promise(resolve => setTimeout(resolve, 0)), immediate: () => new Promise(resolve => setImmediate(resolve)) }

const event = JSON.stringify({ choices: [{ delta: { content: 'word ' } }] })
if (role === 'server') {
  const chunk = `data: ${event}\n\n`.repeat(1000)
  const server = createServer(async (request, response) => {
    for await (const _ of request);
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const end = Date.now() + SECONDS * 1000
    while (Date.now() < end && !response.destroyed) if (!response.write(chunk)) await new Promise(resolve => { response.once('drain', resolve); response.once('close', resolve) })
    response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1', () => console.log(server.address().port))
} else if (role === 'run') {
  let pieces = 0
  let model
  if (source === 'ready') {
    model = { ...scripted().model('e'), ops: { async* chat() {
      const end = performance.now() + SECONDS * 1000
      while (performance.now() < end) yield { type: 'delta', part: 't', kind: 'text', text: 'word ' }
      yield { type: 'end', stop: { reason: 'stop' } }
    } } }
  } else {
    const server = start('server')
    const port = await new Promise(resolve => server.stdout.once('data', data => resolve(String(data).trim())))
    process.on('exit', () => server.kill('SIGKILL'))
    model = openai({ fetch, base: `http://127.0.0.1:${port}/` }).model('e')
  }
  const { chat } = model.ops
  const eager = { ...model, ops: { async* chat(...args) {
    let since = performance.now()
    for await (const piece of chat(...args)) {
      pieces++
      yield piece
      if (way === 'micro') await null
      if (HOST[way] && performance.now() - since > SLICE_MS) { await HOST[way](); since = performance.now() }
    }
  } } }
  const runtime = await openRuntime({ store: memoryStore(), models: { eager, calm: scripted({ chat: async () => { await wait(5); return 'ok' } }).model('c') } })
  await runtime.agent('A', { model: 'eager' })
  for (let at = 0; at < 10; at++) await runtime.agent(`B${at}`, { model: 'calm' })
  let running = true
  const lags = []
  let last = performance.now()
  const timer = setInterval(() => { const now = performance.now(); lags.push(now - last - 10); last = now }, 10)
  const turns = []
  const began = performance.now()
  const others = Array.from({ length: 10 }, async (_, at) => { while (running) { const from = performance.now(); await runtime.send(`B${at}`, 'hi'); await runtime.idle(`B${at}`); turns.push({ at: from - began, ms: performance.now() - from }) } })
  await wait(300)
  const quiet = turns.length / 0.3
  lags.length = turns.length = 0
  const streamed = performance.now()
  await runtime.send('A', 'go')
  // Asked for by a timer, as a button would: when it comes at all shows what the host is given.
  let stopMs = null
  setTimeout(async () => { const from = streamed + 1500; await runtime.stop('A'); stopMs = performance.now() - from }, 1500 - (performance.now() - streamed))
  await runtime.idle('A')
  const took = performance.now() - streamed
  while (stopMs === null) await wait(5)
  const during = turns.filter(turn => turn.at + turn.ms + began < streamed + took).length
  running = false
  clearInterval(timer)
  await Promise.race([Promise.all(others), wait(500)])
  const worst = values => values.length ? Math.round(Math.max(...values)) : null
  const p99 = values => values.length ? Math.round(values.toSorted((a, b) => a - b)[Math.floor(values.length * 0.99)]) : null
  console.log(JSON.stringify({ streamMs: Math.round(took), piecesPerSecond: Math.round(pieces / took * 1000), othersPerSecondBefore: Math.round(quiet), othersPerSecondDuring: Math.round(during / took * 1000), timerLagP99: p99(lags), timerLagMax: worst(lags), stopMs: Math.round(stopMs) }))
  process.exit()
} else {
  const rows = {}
  for (let trial = 1; trial <= 3; trial++) for (const source of ['ready', 'http']) for (const way of ['none', 'port', 'timer', 'immediate']) {
    const run = start('run', source, way)
    let said = ''
    run.stdout.on('data', data => { said += data })
    let killed = false
    const watchdog = setTimeout(() => { killed = true; run.kill('SIGKILL') }, 15_000)
    await new Promise(resolve => run.on('close', resolve))
    clearTimeout(watchdog)
    const result = killed ? { stuck: 'killed after 15 s' } : said.trim() ? JSON.parse(said.trim()) : { stuck: 'died' }
    rows[`${source} ${way} #${trial}`] = result
    console.log(`STARVE ${source} | ${way} | ${JSON.stringify(result)}`)
  }
  process.exit()
}
