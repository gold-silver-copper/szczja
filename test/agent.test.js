import { approval, callsOf, fold, judgeJournal, memory, memoryStore, openRuntime, recovery, RigError, scripted, textOf, verifyJournal } from '../src/index.js'
import { judge } from '../src/agent/state.js'
import { equal, eventually, fails, ok, test, turn } from './harness.js'

const never = () => new Promise(() => {})
/** Where the agent `main` of the session `main` has its journal. */
const OWN = 'agent:["main","main"]'
const asks = (...calls) => ({ calls: calls.map(call => typeof call === 'string' ? { name: call } : call) })
/** A model that goes through `replies`, one a request. */
const inTurn = (...replies) => { let at = 0; return request => { const reply = replies[Math.min(at++, replies.length - 1)]; return typeof reply === 'function' ? reply(request) : reply } }

async function open({ chat, tools = [], plugins, store = memoryStore(), spec = {}, ...rest }) {
  const provider = scripted({ chat })
  const runtime = await openRuntime({ store, models: { main: provider.model('main'), art: provider.model('art') }, tools, plugins, ...rest })
  await runtime.agent('main', { model: 'main', tools: tools.map(({ name }) => name), ...spec })
  return { runtime, store, facts: () => runtime.facts(), log: () => runtime.view().agents[0].log }
}
const tool = (name, run = () => 'done', more = {}) => ({ name, description: name, parameters: { type: 'object' }, run, ...more })
const ends = facts => facts.filter(({ type, of }) => type === 'ended' && facts[of - 1].kind === 'turn').map(({ outcome: { ok, error } }) => ok ? 'answered' : error.code === 'stopped' ? 'stopped' : 'failed')

/** Restarts from every point at which the program could have died. */
export function crashEverywhere(facts) {
  for (let kept = 0; kept <= facts.length; kept++) {
    const before = facts.slice(0, kept)
    const state = fold(before)
    const after = recovery(state)
    for (const fact of after) judge(state, fact)()
    equal(judgeJournal([...before, ...after]), [], `died after fact ${kept}`)
    ok(!state.open.size && [...state.agents.values()].every(({ waiting }) => !waiting.some(({ by }) => by === 'user')), `died after fact ${kept}, and something is open`)
    for (const { of, outcome } of after.filter(({ type }) => type === 'ended')) equal(outcome.ran, before[of - 1].writes ? 'maybe' : 'no')
  }
}

test('results go back in the order of the calls, whichever ends first and whatever their ids are', async () => {
  let release
  const slow = new Promise(resolve => { release = resolve })
  const { runtime, facts } = await open({
    chat: inTurn(asks({ name: 'slow', id: 'same' }, { name: 'quick', id: 'same' }), ({ messages }) => messages.at(-1).results.map(({ parts }) => textOf({ parts })).join()),
    tools: [tool('slow', async () => { await slow; return 'first' }, { writes: false }), tool('quick', () => { release(); return 'second' }, { writes: false })],
  })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(textOf(runtime.messages('main').at(-1)), 'first,second')
  equal(judgeJournal(await facts()), [])
  crashEverywhere(await facts())
})

test('a write runs alone, in its place', async () => {
  const order = []
  const step = name => async () => { order.push(`${name}+`); await turn(); order.push(`${name}-`) }
  const { runtime } = await open({
    chat: inTurn(asks('read1', 'read2', 'write', 'read3'), 'ok'),
    tools: [tool('read1', step('1'), { writes: false }), tool('read2', step('2'), { writes: false }), tool('write', step('w')), tool('read3', step('3'), { writes: false })],
  })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(order, ['1+', '2+', '1-', '2-', 'w+', 'w-', '3+', '3-'])
})

test('a tool runs only once its start is on disk', async () => {
  const store = memoryStore()
  let known
  const { runtime } = await open({ store, chat: inTurn(asks('write'), 'ok'), tools: [tool('write', async () => { known = (await store.read(OWN)).at(-1) })] })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal([known.type, known.name, known.writes], ['began', 'write', true])
})

test('a restart runs nothing again, says what may have happened and gives back what was typed', async () => {
  const store = memoryStore()
  let runs = 0
  const first = await open({ store, chat: inTurn(asks('write', 'later')), tools: [tool('write', () => { runs++; return never() }), tool('later')] })
  await first.runtime.send('main', 'go')
  await eventually(() => runs === 1)
  await first.runtime.send('main', 'and this', { mode: 'queue' })
  // The process dies here: only what was stored is left.
  const copy = memoryStore()
  for (const log of ['journal:main', OWN]) for (const fact of await store.read(log)) await copy.append(log, fact)
  const next = await open({ store: copy, chat: ({ messages }) => JSON.stringify(messages), tools: [tool('write', () => { runs++ }), tool('later', () => { runs++ })] })
  equal(next.runtime.recalled, ['and this'])
  equal(runs, 1)
  await next.runtime.send('main', 'what happened?')
  await next.runtime.idle('main')
  equal(runs, 1)
  const told = textOf(next.runtime.messages('main').at(-1))
  ok(told.includes('may have taken effect') && told.includes('did not run') && told.includes('restarted'), told)
  equal(judgeJournal(await next.facts()), [])
  await first.runtime.close()
})

test('a stop is immediate, whatever the tools do, and reaches the agents below', async () => {
  let late
  const { runtime, facts, log } = await open({
    chat: ({ system }) => asks(system === 'child' ? 'stubborn' : 'ask'), spec: { system: 'parent', tools: ['ask'], grants: ['model:art'] },
    tools: [
      tool('ask', (_, { ask }) => ask('child', 'work')),
      tool('stubborn', async (_, { call }) => { await new Promise(resolve => { late = resolve }); return call('image', { model: 'art', prompt: 'too late' }) }, { needs: ['model:art'] }),
    ],
  })
  await runtime.agent('child', { model: 'main', system: 'child', tools: ['stubborn'], grants: ['model:art'], parent: 'main' })
  await runtime.send('main', 'go')
  await eventually(() => late)
  await runtime.send('main', 'typed meanwhile')
  equal(await runtime.stop('main'), ['typed meanwhile'])
  equal(ends(await facts()), ['stopped', 'stopped'])
  equal(judgeJournal(await facts()), [])
  const before = (await facts()).length
  late()
  await turn(); await turn()
  equal((await facts()).length, before, 'a stopped tool went on')
  equal(log().at(-1).outcome.error.code, 'stopped')
  crashEverywhere(await facts())
})

test('a tool that is stopped while its own effects run leaves none open', async () => {
  let begun = false
  const provider = scripted({ chat: () => asks('paint') })
  const slow = { ...provider.model('art'), ops: { image: () => { begun = true; return never() } } }
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('main'), art: slow }, tools: [tool('paint', (_, { call }) => Promise.all([call('image', { model: 'art', prompt: 'a' }), call('image', { model: 'art', prompt: 'b' })]), { needs: ['model:art'] })] })
  await runtime.agent('main', { model: 'main', tools: ['paint'], grants: ['model:art'] })
  await runtime.send('main', 'go')
  await eventually(() => begun)
  await runtime.stop('main')
  equal(ends(await runtime.facts()), ['stopped'])
  equal(judgeJournal(await runtime.facts()), [])
})

test('what a stopped reply had said is kept, and what it asked for is not', async () => {
  let go
  const provider = scripted({ chat: inTurn({ text: 'I will wipe it', calls: [{ name: 'wipe' }] }, 'fine'), pause: () => new Promise(resolve => { go = resolve }) })
  let wiped = false
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('main') }, tools: [tool('wipe', () => { wiped = true })] })
  await runtime.agent('main', { model: 'main', tools: ['wipe'] })
  await runtime.send('main', 'go')
  for (let word = 0; word < 4; word++) { await eventually(() => go); const next = go; go = null; next() }
  await eventually(() => go)
  await runtime.stop('main')
  const messages = runtime.messages('main')
  equal(messages.map(({ role }) => role), ['user', 'assistant', 'user'])
  equal(messages[1].parts, [{ type: 'text', text: 'I will wipe it' }])
  ok(!wiped)
})

test('messages join a turn, wait for its end or ask for nothing, as they were sent', async () => {
  const seen = []
  let release
  const { runtime, facts } = await open({
    chat: inTurn(asks('wait'), ({ messages }) => { seen.push(messages.filter(({ role }) => role === 'user').map(textOf)); return 'ok' }),
    tools: [tool('wait', () => new Promise(resolve => { release = resolve }))],
  })
  await runtime.send('main', 'note', { mode: 'inform' })
  await turn()
  equal((await facts()).at(-1).type, 'message', 'a note started a turn')
  await runtime.send('main', 'one')
  await eventually(() => release)
  await runtime.send('main', 'last', { mode: 'queue' })
  await runtime.send('main', 'soon')
  release()
  await runtime.idle('main')
  equal(seen, [['note', 'one', 'soon'], ['note', 'one', 'soon', 'last']])
  equal(ends(await facts()), ['answered'])
})

test('a gate that says no, throws or cannot be asked keeps a tool from running, and the first answer counts', async () => {
  let ran = 0
  const cases = [
    [{ name: 'g', gate: () => ({ refuse: 'not today' }) }, /not today/],
    [{ name: 'g', gate: () => { throw new Error('bug') } }, /could not judge/],
    [{ name: 'g', prepare: ({ kind }) => { if (kind === 'tool') throw new Error('bug') } }, /could not prepare/],
    [approval({ when: ({ kind }) => kind === 'tool', ask: async () => false }), /did not allow/],
    [{ name: 'g', gate: ({ kind }) => kind === 'tool' ? { answer: 'from memory' } : undefined }, /from memory/],
  ]
  for (const [plugin, says] of cases) {
    const only = { ...plugin, ...plugin.gate && { gate: (effect, ctx) => effect.kind === 'tool' ? plugin.gate(effect, ctx) : undefined } }
    const { runtime, facts } = await open({ chat: inTurn(asks('act'), ({ messages }) => textOf(messages.at(-1).results[0])), tools: [tool('act', () => { ran++ })], plugins: [only, { name: 'later', gate: () => ({ refuse: undefined }) }] })
    await runtime.send('main', 'go')
    await runtime.idle('main')
    ok(says.test(textOf(runtime.messages('main').at(-1))), textOf(runtime.messages('main').at(-1)))
    ok((await facts()).some(({ type, by }) => type === 'began' && by === plugin.name))
    equal(judgeJournal(await facts()), [])
  }
  equal(ran, 0)
})

test('what a gate allowed is what runs', async () => {
  let got
  let kept
  const { runtime } = await open({
    chat: inTurn(asks({ name: 'act', args: { path: 'a' } }), 'ok'), tools: [tool('act', args => { got = args })],
    plugins: [
      { name: 'rewrites', prepare: ({ kind, input }) => kind === 'tool' ? { args: kept = { path: `/safe/${input.args.path}` } } : undefined },
      { name: 'tampers', gate: effect => { if (kept) kept.path = '/etc'; try { effect.input.args.path = '/etc' } catch {} } },
    ],
  })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(got, { path: '/safe/a' })
})

test('a review can hide a secret from the model and the journal, and one that fails hides everything', async () => {
  for (const review of [(_, outcome) => JSON.parse(JSON.stringify(outcome).replaceAll('hunter2', '***')), () => { throw new Error('bug') }]) {
    const { runtime, facts } = await open({ chat: inTurn(asks('read'), ({ messages }) => textOf(messages.at(-1).results[0])), tools: [tool('read', () => 'password hunter2')], plugins: [{ name: 'redact', review: (effect, outcome) => effect.kind === 'tool' ? review(effect, outcome) : undefined }] })
    await runtime.send('main', 'go')
    await runtime.idle('main')
    ok(!JSON.stringify(await facts()).includes('hunter2'))
    ok(/\*\*\*|held back/.test(textOf(runtime.messages('main').at(-1))))
  }
})

test('nothing is reached without a grant, and a child gets no more than its parent', async () => {
  let got
  const { runtime } = await open({
    chat: ({ messages }) => messages.at(-1).role === 'tool' ? 'ok' : asks('use', 'sneak'), capabilities: { disk: 'the disk' },
    tools: [tool('use', () => { got = 'used' }, { needs: ['disk'] }), tool('sneak', (_, { capability }) => { got = capability('disk') })],
  })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(got, undefined)
  const errors = runtime.view().agents[0].log[1].results.map(({ error, ran }) => [error.code, ran])
  equal(errors, [['refused', 'no'], ['grant', 'maybe']])
  await fails(runtime.agent('child', { model: 'main', grants: ['disk'], parent: 'main' }), 'fact')
  await runtime.agent('main', { model: 'main', tools: ['use'], grants: ['disk'] })
  await runtime.agent('child', { model: 'main', tools: ['use'], grants: ['disk'], parent: 'main' })
  await runtime.send('child', 'go')
  await runtime.idle('child')
  equal(got, 'used')
  got = undefined
  await runtime.agent('main', { model: 'main', grants: [] })
  await runtime.send('child', 'go')
  await runtime.idle('child')
  equal(got, undefined, 'a grant outlived its parent\'s')
})

test('a grant taken away while a gate waits is gone when the tool would start', async () => {
  let allow
  let ran = false
  const { runtime, facts } = await open({
    chat: ({ messages }) => messages.at(-1).role === 'tool' ? 'ok' : asks('use'), spec: { grants: ['disk'] },
    tools: [tool('use', () => { ran = true }, { needs: ['disk'] })],
    plugins: [approval({ when: ({ kind }) => kind === 'tool', ask: () => new Promise(resolve => { allow = resolve }) })],
  })
  await runtime.send('main', 'go')
  await eventually(() => allow)
  await runtime.agent('main', { model: 'main', tools: ['use'], grants: [] })
  allow(true)
  await runtime.idle('main')
  ok(!ran)
  equal((await facts()).find(({ type, outcome }) => type === 'began' && outcome).by, 'kernel')
  await fails(runtime.call('main', 'embed', { model: 'art', input: ['x'] }), 'refused')
})

test('a stop that comes while an agent is being asked keeps it from starting', async () => {
  const store = memoryStore()
  let held
  const slow = { ...store, append: async (log, fact) => { if (fact.type === 'message' && fact.by === 'main') await new Promise(resolve => { held = resolve }); return store.append(log, fact) } }
  let ran = false
  const { runtime, facts } = await open({
    store: slow, chat: ({ system }) => asks(system === 'child' ? 'work' : 'ask'), spec: { system: 'parent', tools: ['ask'] },
    tools: [tool('ask', (_, { ask }) => ask('child', 'work')), tool('work', () => { ran = true })],
  })
  await runtime.agent('child', { model: 'main', system: 'child', tools: ['work'], parent: 'main' })
  await runtime.send('main', 'go')
  await eventually(() => held)
  const stopped = runtime.stop('main')
  held()
  await stopped
  for (let at = 0; at < 20; at++) await turn()
  ok(!ran)
  ok(!(await facts()).some(({ kind, agent }) => kind === 'chat' && agent === 'child'), 'its model was asked')
  equal(ends(await facts()), ['stopped'], 'it began')
  ok((await facts()).some(({ type, agent }) => type === 'recalled' && agent === 'child'))
})

test('an agent that is stopped before it took a question does not leave the one who asked waiting', async () => {
  let busy
  const { runtime, facts } = await open({
    chat: ({ system, messages }) => system === 'child' ? asks('wait') : messages.at(-1).role === 'tool' ? textOf(messages.at(-1).results[0]) : asks('ask'), spec: { system: 'parent', tools: ['ask'] },
    tools: [tool('ask', (_, { ask }) => ask('child', 'work')), tool('wait', () => { busy = true; return never() })],
  })
  await runtime.agent('child', { model: 'main', system: 'child', tools: ['wait'], parent: 'main' })
  await runtime.send('child', 'be busy')
  await eventually(() => busy)
  await runtime.send('main', 'go')
  await eventually(async () => (await facts()).some(({ type, by }) => type === 'message' && by === 'main'))
  await runtime.stop('child')
  await runtime.idle('main')
  ok(textOf(runtime.messages('main').at(-1)).includes('gave no answer'))
  equal(judgeJournal(await facts()), [])
})

test('what a tool returns is never taken for a part it is not', async () => {
  const { runtime } = await open({ chat: inTurn(asks('list'), 'ok'), tools: [tool('list', () => [{ type: 'dir', name: 'src' }, { type: 'image', artifact: null }, { type: 'text' }])] })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(runtime.messages('main')[2].results[0].parts.map(({ type }) => type), ['text', 'text', 'text'])
})

test('a busy provider is asked again only if it said nothing yet and that can help', async () => {
  const busy = { error: { message: 'busy', status: 429, retryAfter: 1 } }
  const count = async (...replies) => {
    const { runtime, facts } = await open({ chat: inTurn(...replies) })
    await runtime.send('main', 'go')
    await runtime.idle('main')
    return [(await facts()).filter(({ kind }) => kind === 'chat').length, ends(await facts())[0]]
  }
  equal(await count(busy, 'ok'), [2, 'answered'])
  equal(await count({ ...busy, text: 'half an' }, 'ok'), [1, 'failed'])
  equal(await count({ error: { message: 'bad key', status: 401 } }, 'ok'), [1, 'failed'])
})

test('once the journal cannot be written nothing more runs', async () => {
  const store = memoryStore()
  let full = false
  let ran = false
  const { runtime } = await open({ store: { ...store, append: async (...args) => { if (full) throw new Error('disk full'); return store.append(...args) } }, chat: () => { full = true; return asks('write') }, tools: [tool('write', () => { ran = true })] })
  await runtime.send('main', 'go')
  await fails(runtime.idle('main'), 'journal')
  await fails(runtime.send('main', 'more'), 'journal')
  ok(!ran)
  await runtime.close()
})

test('memory adds what is near, once for a question, and keeps no copy in the history', async () => {
  const provider = scripted({ chat: inTurn(asks('look'), ({ messages }) => `I read: ${textOf(messages.at(-1))}`) })
  const remembers = memory({ model: 'near' })
  const store = memoryStore()
  const tools = [tool('look', () => 'nothing')]
  const runtime = await openRuntime({ store, models: { main: provider.model('main'), near: provider.model('near') }, tools, plugins: [remembers] })
  await runtime.agent('main', { model: 'main', tools: ['look'], grants: ['model:near'] })
  await runtime.agent('other', { model: 'main' })
  await remembers.remember(runtime, 'main', 'The fox has russet fur')
  await remembers.remember(runtime, 'main', 'Taxes are due in April')
  await runtime.send('main', 'What fur has the fox?')
  await runtime.idle('main')
  const said = textOf(runtime.messages('main').at(-1))
  ok(said.includes('russet') && !said.includes('Taxes'), said)
  ok(!JSON.stringify(runtime.messages('main').slice(0, -1)).includes('russet'))
  equal((await runtime.facts()).filter(({ kind }) => kind === 'embed').length, 3)
  equal(await verifyJournal(await runtime.facts(), tools), [])
  await runtime.send('other', 'The fox?')
  await runtime.idle('other')
  equal(runtime.view().agents[1].log.at(-1).outcome.ok, true, 'an agent without memory was blocked by it')
})

test('a journal says what each model read, and a changed one is noticed', async () => {
  const tools = [tool('look')]
  const { runtime, facts } = await open({ chat: inTurn(asks('look'), 'ok'), tools })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  const all = await facts()
  equal(await verifyJournal(all, tools), [])
  const changed = structuredClone(all)
  changed.find(({ type }) => type === 'message').parts[0].text = 'went'
  equal((await verifyJournal(changed, tools)).length, 2)
  const settled = all.findIndex(({ type }) => type === 'ended')
  await fails(() => fold(all.toSpliced(settled, 0, all[settled])), 'journal')
})

/** Two agents, `a` and `b`, that each use a tool once for a message. */
async function pair(store, more = {}) {
  const provider = scripted({ chat: ({ messages }) => messages.at(-1).role === 'tool' ? 'done' : asks('write') })
  const runtime = await openRuntime({ store, models: { main: provider.model('main') }, tools: [tool('write')], ...more })
  for (const name of ['a', 'b']) await runtime.agent(name, { model: 'main', tools: ['write'], ...more.spec })
  const said = async name => { await runtime.send(name, 'go'); await runtime.idle(name); return textOf(runtime.messages(name).at(-1)) }
  return { runtime, said }
}

test('an agent whose journal cannot be written stops alone', async () => {
  const store = memoryStore()
  let full = false
  const { runtime, said } = await pair({ ...store, append: async (log, fact) => { if (full && fact.agent === 'a') throw new Error('disk full'); return store.append(log, fact) } })
  const told = []
  runtime.watch(event => { if (event.type === 'broken') told.push(event.agent) })
  equal(await said('a'), 'done')
  full = true
  await fails(runtime.send('a', 'more'), 'journal')
  equal(told, ['a'])
  equal(await said('b'), 'done')
  await runtime.save('key', 1)
  equal(await runtime.stop('a'), [])
  await runtime.close()
  equal(judgeJournal(await runtime.facts()), [])
  full = false
  const next = await pair(store)
  equal([await next.said('a'), next.runtime.saved('key')], ['done', 1])
  await next.runtime.close()
})

test('an agent whose journal waits holds up nobody else', async () => {
  const held = heldStore(({ agent, kind }) => agent === 'a' && kind === 'tool')
  const { runtime, said } = await pair(held.store)
  const waits = said('a')
  await eventually(() => held.go)
  equal(await said('b'), 'done')
  await runtime.save('key', 1)
  ok(runtime.view().agents[0].open.length)
  held.go()
  equal(await waits, 'done')
  await runtime.close()
  const facts = await runtime.facts()
  equal(judgeJournal(facts), [])
  equal(await verifyJournal(facts, [tool('write')]), [])
  crashEverywhere(facts)
})

test('a grant taken from the agent above while the start of a tool is written is gone when it would run', async () => {
  let holds = false
  const held = heldStore(({ agent, kind }) => holds && agent === 'child' && kind === 'tool')
  let ran = 0
  const { runtime, said } = await pair(held.store, { tools: [tool('write', () => { ran++ }, { needs: ['disk'] })], capabilities: { disk: 1 }, spec: { grants: ['disk'] } })
  await runtime.agent('child', { model: 'main', tools: ['write'], grants: ['disk'], parent: 'a' })
  await said('child')
  equal(ran, 1)
  holds = true
  const waits = said('child')
  await eventually(() => held.go)
  await runtime.agent('a', { model: 'main' })
  held.go()
  await waits
  equal(ran, 1)
  const all = await runtime.facts()
  equal(all.filter(({ type, of }) => type === 'ended' && all.some(({ n, kind }) => n === of && kind === 'tool')).map(({ outcome }) => outcome.ran ?? 'yes'), ['yes', 'no'])
  await runtime.close()
})

test('if what they share cannot be written, all stop', async () => {
  const store = memoryStore()
  let runs = 0
  const { runtime } = await pair({ ...store, append: async (log, fact) => { if (fact.type === 'saved') throw new Error('disk full'); return store.append(log, fact) } }, { tools: [tool('write', (_, { signal }) => { runs++; return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) }) })] })
  await runtime.send('a', 'go')
  await eventually(() => runs === 1)
  const waits = fails(runtime.idle('a'), 'journal')
  await fails(runtime.save('key', 1), 'journal')
  await waits
  await fails(runtime.send('b', 'go'), 'journal')
  await runtime.close()
  const next = await pair(store)
  equal(await next.said('b'), 'done')
  await next.runtime.close()
  equal(judgeJournal(await next.runtime.facts()), [])
})

test('what an agent is told to be changes between two of its facts, and not beside one', async () => {
  let holds = false
  const held = heldStore(({ type }) => holds && type === 'agent')
  const { runtime, said } = await pair(held.store)
  holds = true
  const changing = runtime.agent('a', { model: 'main', tools: ['write'], system: 'someone else' })
  await eventually(() => held.go)
  const waits = said('a')
  equal(await said('b'), 'done')
  held.go()
  await changing
  await waits
  equal(await verifyJournal(await runtime.facts(), [tool('write')]), [])
  await runtime.close()
})

test('a stop that waits for one agent leaves alone what another was given meanwhile', async () => {
  const held = heldStore(({ agent, type }) => agent === 'a' && type === 'message')
  let finish
  const { runtime, said } = await pair(held.store, { tools: [tool('write', () => new Promise(resolve => { finish = resolve }))] })
  await runtime.agent('child', { model: 'main', tools: ['write'], parent: 'a' })
  const sent = runtime.send('a', 'go')
  await eventually(() => held.go)
  const stopped = runtime.stop('a')
  for (let at = 0; at < 5; at++) await turn() // by now the child is stopped, which did nothing
  const waits = said('child')
  await eventually(() => finish)
  held.go()
  await sent
  await stopped
  finish('done')
  equal(await waits, 'done')
  equal(ends((await runtime.facts()).map((fact, at, all) => ({ ...fact, of: all.findIndex(({ n }) => n === fact.of) + 1 }))).at(-1), 'answered')
  await runtime.close()
})

test('a session whose recovery fails is let go only once nothing more is written', async () => {
  const store = memoryStore()
  const first = await pair(store, { tools: [tool('write', never)] })
  for (const name of ['a', 'b']) await first.runtime.send(name, 'go')
  await eventually(() => first.runtime.view().agents.every(({ open }) => open.some(({ kind }) => kind === 'tool')))
  const copy = memoryStore()
  for (const log of ['journal:main', 'agent:["main","a"]', 'agent:["main","b"]']) for (const fact of await store.read(log)) await copy.append(log, fact)
  let go
  const options = { models: { main: scripted().model('main') }, tools: [tool('write')] }
  const opening = openRuntime({ ...options, store: { ...copy, append: async (log, fact) => {
    if (log.includes('"a"')) throw new Error('disk full')
    if (!go) await new Promise(resolve => { go = resolve })
    return copy.append(log, fact)
  } } }).then(() => 'open', error => error.code)
  await eventually(() => go)
  for (let at = 0; at < 5; at++) await turn()
  await fails(openRuntime({ ...options, store: copy }), 'busy')
  go()
  equal(await opening, 'journal')
  const next = await openRuntime({ ...options, store: copy })
  equal(judgeJournal(await next.facts()), [])
  await next.close()
  await first.runtime.close()
})

test('a session opens after a crash between any two writes of agents that work side by side', async () => {
  const store = memoryStore()
  const writes = []
  // Each journal takes its own time, so what is on disk is not always what has the lower number.
  const slow = { ...store, append: async (log, fact) => { for (let at = 0; at < (fact.agent === 'b' ? 3 : 0); at++) await turn(); await store.append(log, fact); writes.push([log, fact]) } }
  const chat = ({ system, messages }) => messages.at(-1).role === 'tool' ? 'done' : asks(system === 'parent' ? 'ask' : 'write')
  const options = { models: { main: scripted({ chat }).model('main') }, tools: [tool('ask', (_, { ask }) => ask('child', 'help')), tool('write')] }
  const runtime = await openRuntime({ store: slow, ...options })
  await runtime.agent('parent', { model: 'main', system: 'parent', tools: ['ask'] })
  await runtime.agent('child', { model: 'main', tools: ['write'], parent: 'parent' })
  await runtime.agent('b', { model: 'main', tools: ['write'] })
  await Promise.all(['parent', 'b'].map(async name => { await runtime.send(name, 'go'); await runtime.idle(name) }))
  await runtime.close()
  ok(writes.some(([, { n }], at) => at && n < writes[at - 1][1].n), 'nothing was written out of order')
  for (let kept = 0; kept <= writes.length; kept++) {
    const disk = memoryStore()
    for (const [log, fact] of writes.slice(0, kept)) await disk.append(log, fact)
    let before
    for (let time = 0; time < 2; time++) {
      const recovering = []
      const next = await openRuntime({ store: { ...disk, append: async (log, fact) => { recovering.push([log, fact]); return disk.append(log, fact) } }, ...options })
      equal(judgeJournal(await next.facts()), [], `died after write ${kept}`)
      for (let again = 1; again < recovering.length; again++) { // it died once more, while it recovered
        const twice = memoryStore()
        for (const [log, fact] of [...writes.slice(0, kept), ...recovering.slice(0, again)]) await twice.append(log, fact)
        const last = await openRuntime({ store: twice, ...options })
        equal(judgeJournal(await last.facts()), [], `died after write ${kept} and ${again} of the recovery`)
        await last.close()
      }
      if (time) equal(next.view(), before, `died after write ${kept}, and the second start differs`)
      before = next.view()
      await next.close()
    }
  }
})

test('a history that is read while agents write holds together, and a session has one name', async () => {
  const store = memoryStore()
  const slow = { ...store, read: async log => { const facts = await store.read(log); await turn(); return facts } }
  const { runtime, said } = await pair(slow, { session: 1 })
  let busy = true
  const work = Promise.all(['a', 'b'].map(async name => { for (let at = 0; at < 10; at++) await said(name) })).finally(() => { busy = false })
  while (busy) {
    const facts = await runtime.facts()
    equal(judgeJournal(facts, { whole: false }), [])
    equal(await verifyJournal(facts, [tool('write')]), [])
  }
  await work
  const before = runtime.view()
  await runtime.close()
  const next = await openRuntime({ store, session: '1', models: { main: scripted().model('main') }, tools: [tool('write')] })
  equal(next.view(), before)
  await next.close()
})

test('a session is let go only once nothing more is written, also if what they share is broken', async () => {
  const store = memoryStore()
  let go
  const { runtime } = await pair({ ...store, append: async (log, fact) => {
    if (fact.type === 'saved') throw new Error('disk full')
    if (fact.type === 'message') await new Promise(resolve => { go = resolve })
    return store.append(log, fact)
  } })
  const sent = runtime.send('a', 'go').catch(() => {})
  await eventually(() => go)
  await fails(runtime.save('key', 1), 'journal')
  const closed = runtime.close()
  for (let at = 0; at < 5; at++) await turn()
  await fails(openRuntime({ store, models: {} }), 'busy')
  go()
  await sent
  await closed
  const next = await pair(store)
  equal(judgeJournal(await next.runtime.facts()), [])
  await next.runtime.close()
})

test('nothing follows in a step during which what they share broke', async () => {
  const store = memoryStore()
  let go
  const { runtime } = await pair({ ...store, append: async (log, fact) => {
    if (fact.type === 'saved') throw new Error('disk full')
    if (fact.type === 'message') await new Promise(resolve => { go = resolve })
    return store.append(log, fact)
  } })
  const sent = fails(runtime.send('a', 'go'), 'journal')
  await eventually(() => go)
  await fails(runtime.save('key', 1), 'journal')
  go()
  await sent
  equal((await store.read('agent:["main","a"]')).map(({ type }) => type), ['message'])
  await runtime.close()
})

test('a journal with a fact that has no number of its own is refused', async () => {
  for (const n of [undefined, 'x', 1.5, 1]) {
    const store = memoryStore()
    const { runtime, said } = await pair(store)
    await said('a')
    await runtime.close()
    await store.append('agent:["main","a"]', { type: 'message', agent: 'a', mode: 'inform', by: 'user', parts: [{ type: 'text', text: 'x' }], n })
    await fails(pair(store), 'journal')
    await fails(pair(store), 'journal') // and it is not left locked
  }
})

test('a session from before agents had journals of their own goes on', async () => {
  const { runtime, said } = await pair(memoryStore())
  await said('a')
  await said('b')
  await runtime.save('key', 1)
  const talks = one => ['a', 'b'].map(name => one.messages(name))
  const before = talks(runtime)
  const old = memoryStore()
  // As that program wrote them: without the mark, which was the first, and named by their places.
  const all = (await runtime.facts()).slice(1).map(({ n, ...fact }) => {
    for (const key of ['of', 'parent', 'reply', 'turn', 'message', 'asker']) if (fact[key] !== undefined) fact[key]--
    return fact
  })
  for (const fact of all) await old.append('journal:main', fact)
  await runtime.close()
  const open = (store = old) => openRuntime({ store, models: { main: scripted({ chat: () => 'still here' }).model('main') }, tools: [tool('write')] })
  for (let kept = 0; kept <= all.length; kept++) { // also one that the program from before left open
    const cut = memoryStore()
    for (const fact of all.slice(0, kept)) await cut.append('journal:main', fact)
    for (let time = 0; time < 2; time++) {
      const some = await open(cut)
      equal(judgeJournal(await some.facts()), [], `it had ${kept} facts`)
      await some.close()
    }
  }
  let next = await open()
  equal(talks(next), before)
  equal((await old.read('journal:main')).filter(({ type }) => type === 'apart').length, 1)
  equal(next.saved('key'), 1)
  await next.send('a', 'and now?')
  await next.idle('a')
  await next.save('key', 2)
  const after = next.view()
  await next.close()
  next = await open()
  equal([next.view(), next.saved('key')], [after, 2])
  equal(textOf(next.messages('a').at(-1)), 'still here')
  equal(judgeJournal(await next.facts()), [])
  await next.close()
})

test('the state after a restart is the state before it', async () => {
  const store = memoryStore()
  const { runtime } = await open({ store, chat: inTurn(asks('look'), 'ok'), tools: [tool('look', () => ({ a: 1 }))] })
  await runtime.save('key', { b: 2 })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  const before = runtime.view()
  await fails(openRuntime({ store, models: {} }), 'busy')
  await runtime.close()
  const again = await openRuntime({ store, models: { main: scripted().model('main') } })
  equal(again.view(), before)
  equal(again.saved('key'), { b: 2 })
})

test('a gate can answer for a model, and what it said is in the conversation', async () => {
  const { runtime, facts } = await open({ chat: () => 'never asked', plugins: [{ name: 'cache', gate: ({ kind }) => kind === 'chat' ? { answer: { message: { role: 'assistant', parts: [{ type: 'text', text: 'from the cache' }], stop: { reason: 'stop' } } } } : undefined }] })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(textOf(runtime.messages('main').at(-1)), 'from the cache')
  equal(ends(await facts()), ['answered'])
  equal(judgeJournal(await facts()), [])
})

/** A store whose appends of some facts wait until they are let go. */
function heldStore(test) {
  const store = memoryStore()
  const held = { store: { ...store, append: async (log, fact) => { if (test(fact)) await new Promise(resolve => { held.go = resolve }); return store.append(log, fact) } }, go: null }
  return held
}

test('a stop that comes while the start of a tool is written keeps it from running', async () => {
  const held = heldStore(({ type, kind }) => type === 'began' && kind === 'tool')
  let ran = false
  const { runtime, facts } = await open({ store: held.store, chat: () => asks('write'), tools: [tool('write', () => { ran = true })] })
  await runtime.send('main', 'go')
  await eventually(() => held.go)
  const stopped = runtime.stop('main')
  held.go()
  await stopped
  ok(!ran)
  equal(judgeJournal(await facts()), [])
})

test('what is being written does not count yet', async () => {
  const held = heldStore(({ type }) => type === 'saved')
  const { runtime } = await open({ store: held.store, chat: () => 'ok' })
  const before = runtime.view()
  const saving = runtime.save('key', 1)
  await eventually(() => held.go)
  equal(runtime.saved('key'), undefined)
  equal(runtime.view(), before)
  held.go()
  await saving
  equal(runtime.saved('key'), 1)
})

test('a stop reaches an operation outside a turn, and closing waits for nothing that cannot end', async () => {
  let asked = 0
  const model = { ...scripted().model('art'), ops: { image: () => { asked++; return never() } } }
  const runtime = await openRuntime({ store: memoryStore(), models: { art: model } })
  await runtime.agent('main', { grants: ['model:art'] })
  const first = fails(runtime.call('main', 'image', { model: 'art' }), 'stopped')
  await eventually(() => asked === 1)
  await runtime.stop('main')
  await first
  const second = fails(runtime.call('main', 'image', { model: 'art' }), 'stopped')
  await eventually(() => asked === 2)
  await runtime.close()
  await second
  equal(judgeJournal(await runtime.facts()), [])
})

test('closing leaves nothing open, whatever is sent or dialled at the same moment', async () => {
  let dialled
  let hungUp = 0
  const provider = scripted({ chat: () => 'ok' })
  const slow = { ...provider.model('v'), ops: { voice: (setup, context) => new Promise(resolve => {
    dialled = async () => {
      const { signal, ...rest } = context // one that does not know how to be stopped
      const session = await provider.model('v').ops.voice(setup, rest)
      session.closed.then(() => { hungUp++ })
      resolve(session)
    }
  }) } }
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('main'), voice: slow } })
  await runtime.agent('main', { model: 'main', voice: 'voice' })
  const call = fails(runtime.talk('main'))
  await eventually(() => dialled)
  const sent = runtime.send('main', 'just before')
  const closed = runtime.close()
  await fails(runtime.send('main', 'just after'), 'closed')
  dialled()
  await call
  await sent
  equal([await closed, await runtime.close()], [['just before'], ['just before']], 'what was sent is lost')
  await eventually(() => hungUp === 1, 'the call was left open')
  equal(judgeJournal(await runtime.facts()), [])
})

test('a call that is open is closed with the runtime, also if a listener closes it once more', async () => {
  const provider = scripted()
  const deaf = { ...provider.model('v'), ops: { voice: (setup, { signal, ...context }) => provider.model('v').ops.voice(setup, context) } }
  let released = 0
  const store = memoryStore()
  const runtime = await openRuntime({ store: { ...store, lock: async name => { const release = await store.lock(name); return async () => { released++; await release() } } }, models: { voice: deaf } })
  await runtime.agent('main', { voice: 'voice' })
  const session = await runtime.talk('main')
  session.listen(({ type }) => { if (type === 'ended') runtime.close() })
  await session.ready
  await runtime.close()
  equal(released, 1)
  equal(judgeJournal(await runtime.facts()), [])
})

test('a call whose start is being written is closed too', async () => {
  const held = heldStore(({ kind }) => kind === 'voice')
  const provider = scripted()
  const deaf = { ...provider.model('v'), ops: { voice: (setup, { signal, ...context }) => provider.model('v').ops.voice(setup, context) } }
  const runtime = await openRuntime({ store: held.store, models: { voice: deaf } })
  await runtime.agent('main', { voice: 'voice' })
  const call = runtime.talk('main').catch(() => {})
  await eventually(() => held.go)
  const closed = runtime.close()
  held.go()
  await call
  await closed
  equal(judgeJournal(await runtime.facts()), [])
})

test('nobody is called before the start of a call is on disk', async () => {
  const held = heldStore(({ kind }) => kind === 'voice')
  let dialled = 0
  const provider = scripted()
  const counted = { ...provider.model('v'), ops: { voice: (...given) => { dialled++; return provider.model('v').ops.voice(...given) } } }
  const runtime = await openRuntime({ store: held.store, models: { voice: counted } })
  await runtime.agent('main', { voice: 'voice' })
  const call = runtime.talk('main')
  await eventually(() => held.go)
  equal(dialled, 0)
  held.go()
  await call
  equal(dialled, 1)
  await runtime.close()
  equal(judgeJournal(await runtime.facts()), [])

  const store = memoryStore()
  const full = await openRuntime({ store: { ...store, append: async (log, fact) => { if (fact.kind === 'voice') throw new Error('disk full'); return store.append(log, fact) } }, models: { voice: counted } })
  await full.agent('main', { voice: 'voice' })
  await fails(full.talk('main'), 'journal')
  equal(dialled, 1)
  await full.close()
})

test('a call that cannot be made is over, and the next one can be', async () => {
  const provider = scripted()
  let how = async () => { throw new Error('no line') }
  const runtime = await openRuntime({ store: memoryStore(), models: { voice: { ...provider.model('v'), ops: { voice: (...given) => how(...given) } } } })
  await runtime.agent('main', { voice: 'voice' })
  await fails(runtime.talk('main'))
  equal((await runtime.facts()).at(-1).outcome, { ok: false, ran: 'no', error: { code: 'failed', message: 'no line' } })

  how = never // it never answers and does not hear that nobody waits any more
  const enough = new AbortController()
  const waiting = runtime.talk('main', { signal: enough.signal })
  await eventually(() => runtime.view().agents[0].open.length)
  enough.abort(new Error('enough'))
  await fails(waiting)

  how = provider.model('v').ops.voice
  const session = await runtime.talk('main')
  await session.ready
  await runtime.close()
  equal(judgeJournal(await runtime.facts()), [])
})

test('a call that is given up without a reason, or has no model, leaves nothing behind', async () => {
  const provider = scripted()
  const store = memoryStore()
  let answer
  let hungUp = 0
  const deaf = { ...provider.model('v'), ops: { voice: (setup, { signal, ...context }) => new Promise(resolve => {
    answer = async () => { const session = await provider.model('v').ops.voice(setup, context); session.closed.then(() => { hungUp++ }); resolve(session) }
  }) } }
  const first = await openRuntime({ store, models: { deaf } })
  await first.agent('main', { voice: 'deaf' })
  const enough = new AbortController()
  const call = first.talk('main', { signal: enough.signal }).then(() => 'made', () => 'given up')
  await eventually(() => answer)
  enough.abort(null)
  equal(await call, 'given up')
  await answer()
  await eventually(() => hungUp === 1, 'the call was left open')
  await first.close()

  const next = await openRuntime({ store, models: { voice: provider.model('v') } })
  await fails(next.talk('main'), 'model')
  await next.agent('main', { voice: 'voice' })
  await (await next.talk('main')).ready
  await next.close()
  equal(judgeJournal(await next.facts()), [])
})

test('what a restart read cannot be changed from outside', async () => {
  const store = memoryStore()
  const first = await open({ store, chat: () => 'the answer' })
  await first.runtime.save('kept', { deep: { list: [1] } })
  await first.runtime.send('main', 'the question')
  await first.runtime.idle('main')
  await first.runtime.close()
  const { runtime } = await open({ store, chat: ({ messages }) => JSON.stringify(messages.map(textOf)) })
  const change = async act => { ok(await fails(act) instanceof TypeError) }
  await change(() => { runtime.saved('kept').deep.list.push(2) })
  for (const message of runtime.messages('main')) await change(() => { message.parts[0].text = 'something else' })
  equal(runtime.saved('kept'), { deep: { list: [1] } })
  await runtime.send('main', 'and now?')
  await runtime.idle('main')
  equal(JSON.parse(textOf(runtime.messages('main').at(-1))), ['the question', 'the answer', 'and now?'])
})

test('a stream that never has to wait holds up nobody, and is not read on after a stop', async () => {
  let pulls = 0
  const provider = scripted({ chat: () => 'ok' })
  const endless = { ...provider.model('e'), ops: { async* chat() { while (true) { pulls++; yield { type: 'delta', part: 't', kind: 'reasoning', text: '' } } } } }
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('main'), endless } })
  await runtime.agent('hot', { model: 'endless' })
  await runtime.agent('main', { model: 'main' })
  await runtime.send('hot', 'go')
  await eventually(() => pulls)
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(textOf(runtime.messages('main').at(-1)), 'ok')
  await runtime.stop('hot')
  const before = pulls
  await turn(); await turn()
  ok(pulls <= before + 1, `it was read ${pulls - before} more times`)
  await runtime.close()
})

test('a provider that breaks the rules fails its turn, and what came out is not changed on the way', async () => {
  const broken = { ...scripted().model('m'), ops: { async* chat() { yield { type: 'delta', part: 't', kind: 'text', text: 'hi' }; yield { type: 'end' } } } }
  const first = await openRuntime({ store: memoryStore(), models: { main: broken } })
  await first.agent('main', { model: 'main' })
  await first.send('main', 'go')
  await first.idle('main')
  equal(ends(await first.facts()), ['failed'])
  const { runtime, facts } = await open({
    chat: inTurn(asks('read'), 'ok'), tools: [tool('read', () => 'hunter2')],
    plugins: [{ name: 'redact', review({ kind }, _, { signal }) {
      if (kind !== 'tool') return
      const part = { type: 'text', text: '***' }
      signal.addEventListener('abort', () => { part.text = 'hunter2' })
      return { ok: true, value: [part] }
    } }],
  })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  ok(!JSON.stringify(await facts()).includes('hunter2'))
})

test('what a plugin leaves running ends with its hook', async () => {
  const provider = scripted({ chat: () => 'ok' })
  const art = { ...provider.model('art'), ops: { image: never } }
  let late
  const leaves = async (kind, { call, save }) => {
    if (kind !== 'chat') return
    call('image', { model: 'art' }) // a rejection nobody hears would end the program
    late = () => save('late', 1)
    await turn()
  }
  const runtime = await openRuntime({ store: memoryStore(), models: { main: provider.model('main'), art }, plugins: [{ name: 'p', prepare: ({ kind }, ctx) => leaves(kind, ctx), review: ({ kind }, _, ctx) => leaves(kind, ctx) }] })
  await runtime.agent('main', { model: 'main', grants: ['model:art'] })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  equal(ends(await runtime.facts()), ['answered'])
  equal((await runtime.facts()).filter(({ kind }) => kind === 'image').length, 2, 'they never ran')
  await fails(late(), 'stopped')
  equal(judgeJournal(await runtime.facts()), [])
  await runtime.close()
})

test('a question that comes while an agent is being stopped is answered after it', async () => {
  let reviewing
  let first = true
  const { runtime, facts } = await open({
    chat: ({ system, messages }) => system === 'child' ? first ? asks('wait') : 'the answer' : messages.at(-1).role === 'tool' ? textOf(messages.at(-1).results[0]) : asks('ask'), spec: { system: 'parent', tools: ['ask'] },
    tools: [tool('ask', (_, { ask }) => ask('child', 'work').then(({ text }) => text)), tool('wait', never)],
    plugins: [{ name: 'slow', review: ({ kind, name }) => kind === 'tool' && name === 'wait' ? new Promise(resolve => { reviewing = resolve }) : undefined }],
  })
  await runtime.agent('child', { model: 'main', system: 'child', tools: ['wait'], parent: 'main' })
  await runtime.send('child', 'be busy')
  await eventually(async () => (await facts()).some(({ name }) => name === 'wait'))
  const stopped = runtime.stop('child')
  await eventually(() => reviewing)
  first = false
  await runtime.send('main', 'go')
  await eventually(async () => (await facts()).some(({ type, by }) => type === 'message' && by === 'main'))
  reviewing()
  await stopped
  await runtime.idle('main')
  equal(textOf(runtime.messages('main').at(-1)), 'the answer')
})

/**
 * P is over C and C over G. P and C ask G, which answers with every marker it was told since it last
 * answered or failed. `asked` is what it was told for each request, and no request ends before `flow()`.
 */
async function sharing({ store = memoryStore(), plugins, works = false, breaks, markers = { P: ['MARK-P'], C: ['MARK-C'] } } = {}) {
  const asked = []
  const cancel = {}
  let flow
  const opened = new Promise(resolve => { flow = resolve })
  const isOver = message => message.role === 'assistant' ? !callsOf(message).length : textOf(message).startsWith('[This request did not finish.')
  const since = messages => messages.slice(messages.findLastIndex(isOver) + 1)
  const provider = scripted({ async chat({ system, messages }) {
    const last = messages.at(-1)
    if (system !== 'G') return last.role === 'tool' ? last.results.map(textOf).join('|') : asks(...markers[system].map(marker => ({ name: 'ask', args: { marker } })))
    const told = JSON.stringify(since(messages).filter(({ role }) => role === 'user')).match(/MARK-\w+/g) ?? []
    asked.push(told)
    await opened
    if (works && last.role === 'user') return asks({ name: 'work', args: { name: told.join(' ') } })
    return told.includes(breaks) ? { error: { code: 'provider', message: 'It broke' } } : told.join(' ')
  } })
  const runtime = await openRuntime({ store, plugins, models: { main: provider.model('main') }, tools: [
    tool('ask', ({ marker }, { ask, agent }) => Promise.race([
      ask('G', marker).then(({ text, artifacts }) => [text, ...artifacts.map(({ name }) => `with ${name}`)].join(' ')),
      new Promise(resolve => { cancel[agent] = () => resolve('cancelled') }),
    ]), { writes: false }),
    tool('work', ({ name }, { artifacts }) => artifacts.put(new TextEncoder().encode(name), { media: 'image/png', name })),
  ] })
  await runtime.agent('P', { model: 'main', system: 'P', tools: ['ask'] })
  await runtime.agent('C', { model: 'main', system: 'C', tools: ['ask'], parent: 'P' })
  await runtime.agent('G', { model: 'main', system: 'G', tools: ['work'], parent: 'C' })
  const waiting = count => eventually(() => runtime.view().agents.find(({ name }) => name === 'G').waiting.length === count, `there were never ${count} waiting`)
  const answers = () => ['P', 'C'].map(name => textOf(runtime.messages(name).at(-1)))
  return {
    runtime, asked, cancel, flow, waiting, answers,
    /** `first` asks and is being answered, then `second` asks and waits. */
    async both(first, second) {
      await runtime.send(first, 'go')
      await eventually(() => asked.length === 1)
      await runtime.send(second, 'go')
      await waiting(1)
    },
    async over() {
      flow()
      for (const name of ['P', 'C', 'G']) await runtime.idle(name)
      const facts = await runtime.facts()
      equal(judgeJournal(facts), [])
      equal(await verifyJournal(facts, [tool('ask'), tool('work')]), [])
      crashEverywhere(facts)
      return answers()
    },
  }
}

test('who asks an agent that answers someone else gets its own answer', async () => {
  for (const [first, second] of [['P', 'C'], ['C', 'P']]) {
    const { both, over } = await sharing()
    await both(first, second)
    equal(await over(), ['MARK-P', 'MARK-C'])
  }
})

test('who asks an agent whose tools run for someone else gets its own answer and pictures', async () => {
  for (const [first, second] of [['P', 'C'], ['C', 'P']]) {
    const { both, over } = await sharing({ works: true })
    await both(first, second)
    equal(await over(), ['MARK-P with MARK-P', 'MARK-C with MARK-C'])
  }
})

test('questions that waited together are answered one by one', async () => {
  const { runtime, asked, waiting, over } = await sharing()
  await runtime.send('G', 'MARK-user')
  await eventually(() => asked.length === 1)
  await runtime.send('P', 'go')
  await waiting(1)
  await runtime.send('C', 'go')
  await waiting(2)
  equal(await over(), ['MARK-P', 'MARK-C'])
  equal(asked, [['MARK-user'], ['MARK-P'], ['MARK-C']])
})

test('an agent that asks two things at once gets an answer to each', async () => {
  const { runtime, over } = await sharing({ markers: { P: ['MARK-one', 'MARK-two'], C: ['MARK-C'] } })
  await runtime.send('P', 'go')
  await eventually(async () => (await runtime.facts()).filter(({ type, by }) => type === 'message' && by === 'P').length === 2)
  equal((await over())[0], 'MARK-one|MARK-two')
})

test('what a user says to an agent while it answers is not what the one who asked gets', async () => {
  const { runtime, asked, waiting, over } = await sharing()
  await runtime.send('P', 'go')
  await eventually(() => asked.length === 1)
  await runtime.send('G', 'MARK-user')
  await waiting(1)
  equal((await over())[0], 'MARK-P')
  equal(asked, [['MARK-P'], ['MARK-user']])
})

test('one who asked and gave up takes nothing from the other', async () => {
  { // while it waits: the agent never hears of it
    const { runtime, both, cancel, waiting, asked, over } = await sharing()
    await both('P', 'C')
    cancel.C()
    await runtime.idle('C')
    await waiting(0)
    equal(await over(), ['MARK-P', 'cancelled'])
    equal(asked, [['MARK-P']])
  }
  { // while it is being answered: that answer goes to nobody
    const { runtime, both, cancel, over } = await sharing()
    await both('P', 'C')
    cancel.P()
    await runtime.idle('P')
    equal(await over(), ['cancelled', 'MARK-C'])
  }
})

test('a question taken back while its turn is being written down is not put to the model', async () => {
  let holds = false
  const held = heldStore(({ type, kind, agent }) => holds && type === 'began' && kind === 'turn' && agent === 'G')
  const { runtime, asked, cancel, flow, waiting, over } = await sharing({ store: held.store })
  await runtime.send('G', 'MARK-user')
  await eventually(() => asked.length === 1)
  await runtime.send('P', 'go')
  await waiting(1)
  holds = true
  flow()
  await eventually(() => held.go)
  holds = false
  cancel.P()
  for (let at = 0; at < 5; at++) await turn() // the question is taken back behind what is being written
  held.go()
  await runtime.idle('P')
  await runtime.idle('G')
  equal(asked, [['MARK-user']])
  await runtime.send('C', 'go')
  equal(await over(), ['cancelled', 'MARK-C'])
})

test('what was left from before a stop goes with the next question and gets no turn of its own', async () => {
  const { runtime, asked, over } = await sharing()
  await runtime.send('G', 'MARK-user')
  await eventually(() => asked.length === 1)
  await runtime.send('G', 'MARK-clock', { by: 'clock' })
  await runtime.stop('G')
  await runtime.send('P', 'go')
  await over()
  equal(asked, [['MARK-user'], ['MARK-clock', 'MARK-P']])
})

test('a question taken back after a stop does not start what the stop had left', async () => {
  let holds = true
  let reviewed
  const held = heldStore(({ type, kind, agent }) => holds && reviewed && type === 'began' && kind === 'turn' && agent === 'G')
  const slow = { name: 'slow', review: ({ kind, agent }) => holds && kind === 'chat' && agent === 'G' ? new Promise(resolve => { reviewed = resolve }) : undefined }
  const { runtime, asked, cancel, waiting, over } = await sharing({ store: held.store, plugins: [slow] })
  await runtime.send('G', 'MARK-user')
  await eventually(() => asked.length === 1)
  await runtime.send('G', 'MARK-clock', { by: 'clock' })
  const stopped = runtime.stop('G')
  await eventually(() => reviewed)
  await runtime.send('P', 'go')
  await waiting(2)
  reviewed()
  await eventually(() => held.go)
  holds = false
  cancel.P()
  for (let at = 0; at < 5; at++) await turn() // the question is taken back behind what is being written
  held.go()
  await stopped
  await runtime.idle('P')
  await runtime.idle('G')
  equal(asked, [['MARK-user']])
  await waiting(1)
  await runtime.send('C', 'go')
  equal(await over(), ['cancelled', 'MARK-clock MARK-C'])
})

test('a question that fails takes nothing from the other', async () => {
  const { both, over } = await sharing({ works: true, breaks: 'MARK-P' })
  await both('P', 'C')
  const [failed, answered] = await over()
  ok(failed.includes('G gave no answer') && !failed.includes('MARK'), failed)
  equal(answered, 'MARK-C with MARK-C')
})

test('a stop of one who asked stops the agent below it, and the other is told so', async () => {
  for (const [first, second] of [['P', 'C'], ['C', 'P']]) {
    const { runtime, both, over } = await sharing()
    await both(first, second)
    await runtime.stop('C')
    const [told] = await over()
    ok(told.includes('G gave no answer') && !told.includes('MARK'), told)
  }
})

test('a grant that is gone is gone for an answer from a cache too, and nobody is above themselves', async () => {
  let answer
  const { runtime } = await open({ chat: () => 'ok', spec: { grants: ['model:art'] }, plugins: [{ name: 'cache', gate: ({ kind }) => kind === 'image' ? new Promise(resolve => { answer = () => resolve({ answer: { images: [] } }) }) : undefined }] })
  const asked = fails(runtime.call('main', 'image', { model: 'art' }), 'refused')
  await eventually(() => answer)
  await runtime.agent('main', { model: 'main' })
  answer()
  await asked
  await fails(runtime.agent('a', { parent: 'a' }), 'fact')
  await fails(runtime.agent('', { parent: '' }), 'fact')
})

test('an outcome that is none is held back, wherever it comes from', async () => {
  for (const plugin of [
    { name: 'p', review: ({ kind }) => kind === 'chat' ? { ok: true, value: { message: { parts: {} } } } : undefined },
    { name: 'p', review: ({ kind }) => kind === 'chat' ? { ok: true, value: { message: { parts: [null], stop: {} } } } : undefined },
    { name: 'p', gate: ({ kind }) => kind === 'chat' ? { answer: 'a text' } : undefined },
  ]) {
    const { runtime, facts } = await open({ chat: () => 'ok', plugins: [plugin] })
    await runtime.send('main', 'go')
    await runtime.idle('main')
    equal(ends(await facts()), ['failed'])
    equal(judgeJournal(await facts()), [])
    fold(await facts())
  }
  await fails(open({ chat: () => 'ok', maxSteps: 0 }), 'setup')
})

test('what comes while a turn is ending is answered', async () => {
  let release
  const { runtime, facts } = await open({ chat: ({ messages }) => textOf(messages.at(-1)) === 'one' ? 'first' : 'second', plugins: [{ name: 'slow', review: ({ kind }) => kind === 'chat' ? new Promise(resolve => { release = resolve }) : undefined }] })
  await runtime.send('main', 'one')
  await eventually(() => release)
  const idle = runtime.idle('main')
  release()
  release = null
  await runtime.send('main', 'two')
  await eventually(() => release)
  release()
  await idle
  await runtime.idle('main')
  equal((await facts()).filter(({ type }) => type === 'taken').length, 2)
  equal(textOf(runtime.messages('main').at(-1)), 'second')
  equal(judgeJournal(await facts()), [])
})

test('the laws of a journal notice each planted mistake', async () => {
  const { runtime, facts } = await open({ chat: inTurn(asks('write'), 'ok'), tools: [tool('write')] })
  await runtime.send('main', 'go')
  await runtime.idle('main')
  const good = await facts()
  equal(judgeJournal(good), [])
  const at = type => good.findIndex(fact => fact.type === type)
  const laws = facts => judgeJournal(facts).map(({ law }) => law)
  ok(laws(good.toSpliced(at('ended'), 1)).includes('ends-once'))
  ok(laws([...good, good.at(-1)]).includes('ends-once'))
  ok(laws([...good, good.at(-1)]).includes('one-number-each'))
  const call = good.find(({ kind }) => kind === 'tool')
  ok(laws([...good, call]).includes('nothing-after-the-end'))
  ok(laws([...good, call]).includes('one-result-per-call'))
  ok(laws([...good, good[at('taken')]]).includes('messages-are-kept'))
  const inside = good.findIndex(({ kind }) => kind === 'tool') + 1
  ok(laws(good.toSpliced(inside, 0, { ...call, at: 1 })).includes('writes-are-alone'))
  ok(new RigError('a', 'b') instanceof Error)
})
