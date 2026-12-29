/**
 * The two agents of the application with real models, small and paid: memory, a painted and a
 * changed picture, a stop, a restart from disk. Nothing starts it by itself.
 *
 *   RIG_LIVE_KEY_FILE=/path/to/key node scripts/live-crew.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crew } from '../app/crew.js'
import { interfaceTools } from '../src/app/supervisor.js'
import { directoryStore } from '../src/host/node-store.js'
import { authorized, bearer, judgeJournal, openai, openRuntime, verifyJournal } from '../src/index.js'

const key = (await readFile(process.env.RIG_LIVE_KEY_FILE, 'utf8')).trim()
const clean = value => String(value).split(key).join('<key>').replace(/\b(sk|ek)[-_][\w*.-]+/g, '<key>').slice(0, 600)
const folder = await mkdtemp(join(tmpdir(), 'szczja-live-'))
let calls = 0
const fetch = authorized((...args) => { if (++calls > 25) throw new Error('Too many calls for a smoke test'); return globalThis.fetch(...args) }, 'https://api.openai.com', bearer(key))
try {
  const open = async () => {
    const { models, tools, plugins, setup } = crew(openai({ fetch }), false)
    const all = [...tools, ...interfaceTools]
    const runtime = await openRuntime({ store: await directoryStore(folder), models, tools: all, plugins })
    await setup(runtime)
    return { runtime, all }
  }
  const { runtime, all } = await open()
  await runtime.send('lead', 'Have the painter paint our fox Lisa as a small flat icon, then have that same picture changed to a night scene. Then tell me in one sentence what her fur is like.')
  await runtime.idle('lead')
  const facts = await runtime.facts()
  const effects = facts.filter(({ type, kind }) => type === 'began' && kind !== 'turn').map(({ agent, kind, name, input }) => `${agent}:${kind}:${name}${input?.images ? ':edit' : ''}`)
  console.log('effects', effects.join(' '))
  console.log('ended', clean(JSON.stringify(facts.filter(({ type, of }) => type === 'ended' && facts[of - 1].kind === 'turn').map(({ of, outcome }) => [facts[of - 1].agent, outcome.error ?? 'answered']))))
  console.log('failed', clean(JSON.stringify(facts.filter(({ outcome }) => outcome && !outcome.ok).map(({ outcome }) => outcome.error))))
  console.log('answer', clean(runtime.view().agents[0].log.findLast(({ kind }) => kind === 'reply')?.message.parts.map(({ text }) => text).join('')))
  await runtime.send('lead', 'Count from 1 to 300 in words.')
  await new Promise(resolve => { const stop = runtime.watch(({ type }) => { if (type === 'delta') { stop(); resolve() } }) })
  await runtime.stop('lead')
  await runtime.close()

  const again = await open()
  await again.runtime.send('lead', 'Which animal did we paint? One word.')
  await again.runtime.idle('lead')
  const whole = await again.runtime.facts()
  console.log('after the restart', clean(again.runtime.messages('lead').at(-1).parts[0].text))
  console.log('laws broken', clean(JSON.stringify(judgeJournal(whole))), 'requests that differ', JSON.stringify(await verifyJournal(whole, again.all)), 'facts', whole.length, 'http calls', calls)
  await again.runtime.close()
} catch (error) { console.log('FAIL', clean(error.stack)); process.exitCode = 1 } finally { await rm(folder, { recursive: true, force: true }) }
