/** Long histories and many agents: what the way the state is kept costs. Each kernel does the same work in turns. */
import { judgeJournal, memoryStore, scripted } from '../src/index.js'
import { openRuntime as baseline } from '../src/agent/runtime.js'
import { openRuntime as lanes } from './lanes/runtime.js'
import { openRuntime as pure } from './pure/runtime.js'
import * as mutable from '../src/agent/state.js'
import * as value from './pure/state.js'

const KERNELS = { baseline, pure, lanes }
const median = values => values.toSorted((a, b) => a - b)[values.length >> 1]
async function work(open, agents, turns) {
  let at = 0
  const provider = scripted({ chat: () => at++ % 2 ? 'done' : { calls: [{ name: 'read' }, { name: 'write' }] } })
  const chat = async ({ messages }) => messages.at(-1).role === 'tool' ? 'done' : { calls: [{ name: 'read' }, { name: 'write' }] }
  const store = memoryStore()
  const tool = (name, writes) => ({ name, description: name, parameters: {}, writes, run: () => 'x' })
  const make = () => open({ store, models: { m: scripted({ chat }).model('m') }, tools: [tool('read', false), tool('write', true)] })
  void provider
  let runtime = await make()
  const names = Array.from({ length: agents }, (_, at) => `a${at}`)
  for (const name of names) await runtime.agent(name, { model: 'm', tools: ['read', 'write'] })
  globalThis.gc?.()
  const heap = process.memoryUsage().heapUsed
  let from = performance.now()
  await Promise.all(names.map(async name => { for (let turn = 0; turn < turns; turn++) { await runtime.send(name, `message ${turn}`); await runtime.idle(name) } }))
  const run = performance.now() - from
  from = performance.now()
  for (let at = 0; at < 20; at++) runtime.view()
  const view = (performance.now() - from) / 20
  globalThis.gc?.()
  const grew = (process.memoryUsage().heapUsed - heap) / 2 ** 20
  const facts = await runtime.facts()
  await runtime.close()
  from = performance.now()
  runtime = await make()
  const reopen = performance.now() - from
  await runtime.close()
  return { run, reopen, view, heapMiB: grew, facts: facts.length, journal: facts }
}
for (const [agents, turns] of [[1, 100], [1, 1000], [100, 10], [400, 5]]) {
  const seen = {}
  for (let trial = 0; trial < 5; trial++) for (const name of trial % 2 ? Object.keys(KERNELS) : Object.keys(KERNELS).reverse()) (seen[name] ??= []).push(await work(KERNELS[name], agents, turns))
  for (const [name, all] of Object.entries(seen)) console.log(`LONG ${agents} agents x ${turns} | ${name} | ${JSON.stringify(Object.fromEntries(['run', 'reopen', 'view', 'heapMiB', 'facts'].map(key => [key, +median(all.map(one => one[key])).toFixed(1)])))}`)
  if (agents === 1) {
    // The reducer by itself, and going back: a value kept is a snapshot, a changed state has to be folded again.
    const journal = seen.baseline[0].journal
    if (judgeJournal(journal).length) console.log('LONG the laws are broken')
    const time = act => median(Array.from({ length: 7 }, () => { const from = performance.now(); act(); return performance.now() - from }))
    const cuts = Array.from({ length: 50 }, (_, at) => Math.floor(journal.length * at / 50))
    const snapshots = []
    console.log(`LONG reducer over ${journal.length} facts | ${JSON.stringify({ mutable: +time(() => mutable.fold(journal)).toFixed(2), value: +time(() => value.fold(journal)).toFixed(2), fiftySnapshotsMutable: +time(() => cuts.map(cut => mutable.fold(journal.slice(0, cut)))).toFixed(1), fiftySnapshotsValue: +time(() => { snapshots.length = 0; journal.reduce((state, fact, at) => { if (cuts.includes(at)) snapshots.push(state); return value.evolve(state, fact) }, value.newState()) }).toFixed(1) })}`)
  }
}
