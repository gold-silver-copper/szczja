/**
 * Scenarios an investigator wrote without knowing the candidates (numbers are theirs), for one kernel:
 *   node lab/scenarios.mjs <kernel>          each in a process of its own, watched from outside
 */
import { spawn } from 'node:child_process'
import { callsOf, judgeJournal, memoryStore, Player, scripted, textOf } from '../src/index.js'
import { sound } from '../src/providers/scripted-call.js'
import { openRuntime as baseline } from '../src/agent/runtime.js'
import { openRuntime as lanes } from './lanes/runtime.js'
import { openRuntime as pure } from './pure/runtime.js'
import { openRuntime as fixed } from './fixed/runtime.js'
import { openRuntime as derived } from './derived/runtime.js'
import { placed } from './placed.js'

const [, , kernel, only] = process.argv
const KERNELS = { baseline, pure, fixed, derived, lanes, shared: options => lanes({ ...options, journals: 'shared' }) }
const open = KERNELS[kernel]
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const never = () => new Promise(() => {})
const must = (holds, why) => { if (!holds) throw new Error(why) }
const latch = () => { const { promise, resolve } = Promise.withResolvers(); return { promise, open: resolve, reached: false } }
const until = async (test, why, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(2)) if (await test()) return; throw new Error(why) }
const tool = (name, run, more) => ({ name, description: name, parameters: { type: 'object' }, run, ...more })
const lastUser = messages => textOf(messages.findLast(({ role }) => role === 'user'))
const lawful = async runtime => { const broken = judgeJournal(placed(await runtime.facts())); must(!broken.length, `laws: ${JSON.stringify(broken.slice(0, 2))}`) }

const SCENARIOS = {
  async '04 two ancestors ask one busy child and each gets its own answer'() {
    const gates = [latch(), latch(), latch(), latch()]
    let asked = 0
    const provider = scripted({ async chat({ system, messages }) {
      if (system !== 'G') return messages.at(-1).role === 'tool' ? `got ${textOf(messages.at(-1).results[0])}` : { calls: [{ name: 'ask', id: 'same', args: { token: `token-${system}` } }] }
      const seen = JSON.stringify(messages.slice(messages.findLastIndex(({ role }) => role === 'assistant') + 1)).match(/token-\w/g)
      const gate = gates[asked++]
      gate.reached = true
      await gate.promise
      return `saw ${seen.join(' and ')}`
    } })
    const runtime = await open({ store: memoryStore(), models: { m: provider.model('m') }, tools: [tool('ask', async ({ token }, { ask }) => (await ask('G', token)).text)] })
    for (const [name, parent] of [['P'], ['C', 'P'], ['G', 'C'], ['U']]) await runtime.agent(name, { model: 'm', system: name === 'U' ? 'G' : name, tools: ['ask'], parent })
    await runtime.send('P', 'go')
    await until(() => gates[0].reached, 'G was never asked')
    await runtime.send('C', 'go')
    await until(() => runtime.view().agents.find(({ name }) => name === 'G').waiting.length === 1, 'the second question never waited')
    gates[0].open(); await until(() => gates[1].reached, 'the second question was not taken')
    gates[1].open()
    await Promise.all([runtime.idle('P'), runtime.idle('C')])
    for (const name of ['P', 'C']) must(textOf(runtime.messages(name).at(-1)).includes(`token-${name}`), `${name} got: ${textOf(runtime.messages(name).at(-1))}`)
    await lawful(runtime)
  },

  async '10 a grant that is gone is gone for an approval that was open'() {
    const uses = []
    let allow
    const provider = scripted({ chat: ({ messages }) => messages.at(-1).role === 'tool' ? 'ok' : { calls: [{ name: 'write' }] } })
    const store = memoryStore()
    const options = {
      store, models: { m: provider.model('m') }, capabilities: { disk: who => uses.push(who) },
      tools: [tool('write', (_, { capability, agent }) => { capability('disk')(agent) }, { needs: ['disk'] })],
      plugins: [{ name: 'ask', gate: ({ kind, agent }) => kind === 'tool' && agent === 'C' ? new Promise(resolve => { allow = () => resolve() }) : undefined }],
    }
    let runtime = await open(options)
    await runtime.agent('P', { model: 'm', grants: ['disk'] })
    await runtime.agent('C', { model: 'm', tools: ['write'], grants: ['disk'], parent: 'P' })
    await runtime.agent('B', { model: 'm', tools: ['write'], grants: ['disk'] })
    await runtime.send('C', 'go')
    await until(() => allow, 'nobody was asked')
    await runtime.agent('P', { model: 'm' })
    allow()
    await runtime.idle('C')
    await runtime.send('B', 'go'); await runtime.idle('B')
    await runtime.close()
    runtime = await open(options)
    allow = null
    await runtime.send('C', 'again')
    await Promise.race([runtime.idle('C'), until(() => allow, 'x').then(() => allow()).then(() => runtime.idle('C'))])
    must(JSON.stringify(uses) === '["B"]', `the disk was used by ${uses}`)
    await lawful(runtime)
  },

  async '13 a stream that is always ready starves nobody'() {
    let pulls = 0
    const provider = scripted({ chat: () => 'nonce' })
    const endless = { ...provider.model('e'), ops: { async* chat() { while (true) { pulls++; yield { type: 'delta', part: 't', kind: 'text', text: 'x' } } } } }
    const runtime = await open({ store: memoryStore(), models: { e: endless, m: provider.model('m') } })
    await runtime.agent('A', { model: 'e' })
    await runtime.agent('B', { model: 'm' })
    await runtime.send('A', 'go')
    await wait(20)
    await runtime.send('B', 'hi'); await runtime.idle('B')
    await runtime.stop('A')
    const then = pulls
    await wait(30)
    must(pulls === then, 'it was read on after the stop')
  },

  async '18 an append that stalls stops its agent and nobody else'() {
    const store = memoryStore()
    const held = latch()
    const ran = []
    const provider = scripted({ chat: ({ messages, system }) => messages.at(-1).role === 'tool' ? 'ok' : system === 'A' ? { calls: [{ name: 'write' }] } : 'fine', voice: [{ hears: 'a', says: 'b', ms: 60_000 }] })
    const runtime = await open({
      store: { ...store, append: async (log, fact) => { if (fact.agent === 'A' && fact.kind === 'tool') { held.reached = true; await held.promise } return store.append(log, fact) } },
      models: { m: provider.model('m'), v: provider.model('v') }, tools: [tool('write', () => { ran.push('A') })],
    })
    for (const name of ['A', 'C', 'V']) await runtime.agent(name, { model: 'm', voice: 'v', system: name, tools: ['write'] })
    const session = await runtime.talk('V', { player: new Player(() => performance.now()) })
    let audio = 0
    session.listen(({ type }) => { if (type === 'audio') audio++ })
    await session.ready
    await runtime.send('A', 'go')
    await until(() => held.reached, 'A never got there')
    for (let at = 0; at < 15; at++) { session.mic(sound(100, at < 5)); await wait(1) }
    must(audio > 0 && runtime.view().agents.length === 3, 'the call or the view is stuck')
    const others = await Promise.race([runtime.send('C', 'hi').then(() => runtime.idle('C')).then(() => 'done'), wait(700).then(() => 'stuck')])
    must(!ran.length, 'the tool ran before its start was kept')
    held.open()
    await runtime.idle('A')
    must(ran.length === 1, `it ran ${ran.length} times`)
    session.close(); await session.closed; await wait(5)
    must(others === 'done', 'SAFE, BUT NOT ISOLATED: C waited for the append of A')
    await lawful(runtime)
  },

  async '19 an append that fails stops its agent and nobody else'() {
    const store = memoryStore()
    let bad = true
    const provider = scripted({ chat: () => 'fine' })
    const make = () => open({ store: { ...store, append: async (log, fact) => { if (bad && fact.agent === 'A' && fact.type !== 'agent') throw new Error('EIO'); return store.append(log, fact) } }, models: { m: provider.model('m') } })
    let runtime = await make()
    for (const name of ['A', 'B']) await runtime.agent(name, { model: 'm' })
    must(await runtime.send('A', 'go').then(() => false, ({ code }) => code === 'journal'), 'A was told that it was kept')
    const other = await runtime.send('B', 'hi').then(() => runtime.idle('B')).then(() => 'done', ({ message }) => message)
    await runtime.close()
    bad = false
    runtime = await make()
    for (const name of ['A', 'B']) { await runtime.send(name, 'after'); await runtime.idle(name) }
    await lawful(runtime)
    must(other === 'done', `SAFE, BUT NOT ISOLATED: ${other}`)
  },

  async '20 an append that was kept and called a failure is not kept twice'() {
    for (const target of [fact => fact.type === 'began' && fact.kind === 'tool', fact => fact.type === 'ended' && fact.outcome?.value?.[0]?.text === 'written', fact => fact.type === 'saved']) {
      const store = memoryStore()
      let once = true
      let ran = 0
      const provider = scripted({ chat: ({ messages }) => messages.at(-1).role === 'tool' || lastUser(messages) !== 'go' ? 'ok' : { calls: [{ name: 'write' }] } })
      const make = () => open({ store: { ...store, append: async (log, fact) => { await store.append(log, fact); if (once && target(fact)) { once = false; throw new Error('lost') } } }, models: { m: provider.model('m') }, tools: [tool('write', () => { ran++; return 'written' })] })
      const first = await make()
      await first.agent('A', { model: 'm', tools: ['write'] })
      await first.save('k', 'v').catch(() => {})
      await first.send('A', 'go').catch(() => {})
      await first.idle('A').catch(() => {})
      const before = ran
      await first.close()
      for (let again = 0; again < 2; again++) {
        const runtime = await make()
        must(ran === before, 'a restart ran it again')
        must(runtime.saved('k') === 'v' || once, 'what was saved is gone')
        await lawful(runtime)
        await runtime.send('A', 'hello'); await runtime.idle('A')
        const ids = (await runtime.facts()).map((fact, at) => fact.n ?? at)
        must(new Set(ids).size === ids.length, 'a number was used twice')
        await runtime.close()
      }
    }
  },

  /** 17 and 29: P and C both ask G; every crash the store allows, each reopened twice. */
  async '17+29 every crash can be opened, twice, and runs nothing'() {
    const commits = []
    const flying = new Set()
    const cuts = []
    let seed = 7
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
    const store = { ...memoryStore() }
    const kept = memoryStore()
    const commit = write => { flying.delete(write); commits.push(write); cuts.push({ done: commits.length, flying: [...flying] }) }
    const slow = act => async (...args) => { const write = { act, args: structuredClone(args) }; flying.add(write); await wait(random() * 3); await kept[act](...args); commit(write) }
    const tracked = { ...store, get: kept.get, read: kept.read, set: slow('set'), append: slow('append') }
    let live = true
    let calls = 0
    const provider = scripted({ chat({ system, messages }) {
      if (!live) calls++
      if (messages.at(-1).role === 'tool') return `got ${textOf(messages.at(-1).results[0])}`
      if (system === 'P' || system === 'C') return { calls: [{ name: 'ask', args: { token: `token-${system}` } }] }
      if (system === 'G' && lastUser(messages).includes('token-P')) return { calls: [{ name: 'write' }] }
      return `answer ${lastUser(messages)}`
    } })
    const make = store => open({ store, models: { m: provider.model('m') }, tools: [
      tool('ask', async ({ token }, { ask }) => { if (!live) calls++; return (await ask('G', token)).text }), tool('write', () => { if (!live) calls++; return 'written' }),
    ] })
    const runtime = await make(tracked)
    for (const [name, parent] of [['P'], ['C', 'P'], ['G', 'C'], ['U']]) await runtime.agent(name, { model: 'm', system: name, tools: ['ask', 'write'], parent })
    await Promise.all(['P', 'C', 'U'].map(name => runtime.send(name, 'go')))
    await runtime.send('U', 'later', { mode: 'queue' })
    await runtime.save('k', 1)
    await Promise.all(['P', 'C', 'G', 'U'].map(name => runtime.idle(name)))
    await runtime.close()
    live = false
    let opened = 0
    for (const { done, flying } of cuts) for (const extra of flying.length ? [[], flying, flying.slice(0, 1)] : [[]]) {
      const disk = memoryStore()
      for (const { act, args } of [...commits.slice(0, done), ...extra]) await disk[act](...args)
      const where = `cut after ${done} writes with ${extra.length} of ${flying.length} in flight`
      for (let again = 0; again < 2; again++) {
        let one
        try { one = await make(disk) } catch (error) { throw new Error(`${where}: ${error.message}`) }
        must(!calls, `${where}: it ran something`)
        const broken = judgeJournal(placed(await one.facts()))
        must(!broken.length, `${where}: ${JSON.stringify(broken[0])}`)
        await one.close()
        opened++
      }
      const one = await make(disk)
      live = true
      for (const { name } of one.view().agents) if (name === 'U') { await one.send('U', 'probe'); await one.idle('U'); must(textOf(one.messages('U').at(-1)).startsWith('answer'), `${where}: U does not answer`) }
      live = false
      await one.close()
    }
    must(opened > 60, `only ${opened} were opened`)
    console.log(`     ${opened} openings of ${cuts.length} crashes, at most ${Math.max(...cuts.map(({ flying }) => flying.length))} writes in flight`)
  },

  async '30 an unfamiliar wish: carry on after any crash, doing no write twice'() {
    if (kernel !== 'derived') throw new Error('not offered: a turn cannot be entered in the middle')
    const cuts = []
    const kept = memoryStore()
    const writes = []
    const ledger = []
    const tracked = { ...kept, append: async (log, fact) => { await kept.append(log, fact); writes.push([log, fact]); cuts.push({ facts: writes.length, ran: ledger.length }) } }
    const provider = scripted({ async chat({ messages }) {
      await wait(1)
      const done = messages.filter(({ role }) => role === 'tool').length
      return done < 2 ? { calls: [{ name: 'write', args: { id: `${done}a` } }, { name: 'write', args: { id: `${done}b` } }] } : `done after ${done}`
    } })
    const make = (store, note, carryOn) => open({ store, carryOn, models: { m: provider.model('m') }, tools: [tool('write', async ({ id }) => { note(id); await wait(1); return `wrote ${id}` })] })
    const runtime = await make(tracked, id => ledger.push(id), false)
    await runtime.agent('A', { model: 'm', tools: ['write'] })
    await runtime.send('A', 'go')
    await runtime.idle('A')
    await runtime.close()
    let resumed = 0
    for (const { facts, ran } of cuts) {
      const disk = memoryStore()
      for (const write of writes.slice(0, facts)) await disk.append(...write)
      const after = ledger.slice(0, ran)
      const one = await make(disk, id => after.push(id), true)
      if (one.view().agents.length) {
        await one.idle('A')
        must(new Set(after).size === after.length, `cut ${facts}: written twice: ${after}`)
        const had = writes.slice(0, facts).some(([, { type }]) => type === 'message')
        if (had) must(textOf(one.messages('A').at(-1)).startsWith('done after'), `cut ${facts}: it did not finish: ${JSON.stringify(one.messages('A').at(-1)).slice(0, 200)}`)
        if (had) resumed++
      }
      const broken = judgeJournal(placed(await one.facts()))
      must(!broken.length, `cut ${facts}: ${JSON.stringify(broken[0])}`)
      await one.close()
    }
    console.log(`     carried on from ${resumed} of ${cuts.length} crashes`)
  },

  async '22 who looks and listens at one moment misses nothing'() {
    const provider = scripted({ chat: () => 'ok' })
    const runtime = await open({ store: memoryStore(), models: { m: provider.model('m') } })
    const names = ['A', 'B', 'C']
    for (const name of names) await runtime.agent(name, { model: 'm' })
    const work = Promise.all(names.map(async name => { for (let at = 0; at < 10; at++) { await runtime.send(name, `${at}`); await runtime.idle(name) } }))
    await wait(3)
    let shown = JSON.stringify(runtime.view().agents)
    const off = runtime.watch(({ type }) => { if (type === 'fact') shown = JSON.stringify(runtime.view().agents) })
    await work
    must(shown === JSON.stringify(runtime.view().agents), 'the last view it was led to is not the last')
    off()
  },

  async '27 what a review may not show is in no journal and no request, beside others'() {
    const provider = scripted({ chat: ({ messages }) => messages.at(-1).role === 'tool' ? `read ${textOf(messages.at(-1).results[0])}` : { calls: [{ name: 'read' }] } })
    const runtime = await open({ store: memoryStore(), models: { m: provider.model('m') }, tools: [tool('read', (_, { agent }) => `secret-${agent}`, { writes: false })], plugins: [{ name: 'r', review: ({ kind, agent }, outcome) => kind === 'tool' && agent !== 'B' ? { ...outcome, value: [{ type: 'text', text: 'hidden' }] } : undefined }] })
    for (const name of ['A', 'B', 'C']) await runtime.agent(name, { model: 'm', tools: ['read'] })
    await Promise.all(['A', 'B', 'C'].map(async name => { await runtime.send(name, 'go'); await runtime.idle(name) }))
    const all = JSON.stringify(await runtime.facts())
    must(!all.includes('secret-A') && !all.includes('secret-C') && all.includes('secret-B'), 'it is in the journal')
  },
}
void never; void callsOf

if (only) {
  try { await SCENARIOS[only](); console.log('PASS'); process.exit(0) } catch (error) { console.log(`FAIL ${error.message}`.slice(0, 400)); process.exit(1) }
} else for (const name of Object.keys(SCENARIOS)) {
  const run = spawn(process.execPath, [new URL(import.meta.url).pathname, kernel, name], { stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  for (const stream of [run.stdout, run.stderr]) stream.on('data', data => { said += data })
  const watchdog = setTimeout(() => { said += 'FAIL the whole process was stuck and had to be killed'; run.kill('SIGKILL') }, 25_000)
  await new Promise(resolve => run.on('close', resolve))
  clearTimeout(watchdog)
  console.log(`SCENARIO ${kernel} | ${name} | ${said.trim().replaceAll('\n', ' ').slice(-420)}`)
}
