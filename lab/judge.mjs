/** Starts runs, watches them from outside, kills them, starts them again and judges what is left. */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judgeJournal } from '../src/laws.js'

const SECONDS = 9
const [, , out = 'lab-result.json', only] = process.argv
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : []
const at = (sorted, share) => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]) : null

async function child(args, ms, done) {
  const run = spawn(process.execPath, ['--max-old-space-size=2048', new URL('./hundred.mjs', import.meta.url).pathname, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
  let said = ''
  run.stderr.on('data', data => { said = (said + data).slice(-1500) })
  let gone = false
  run.on('exit', () => { gone = true })
  for (const end = Date.now() + ms; Date.now() < end && !gone && !done(); await wait(100));
  const inTime = done()
  run.kill('SIGKILL')
  while (!gone) await wait(20)
  return { inTime, said }
}

/** A journal whose facts carry numbers, as one whose places are the numbers. */
function placed(facts) {
  const place = new Map(facts.map((fact, index) => [fact.n ?? index + 1, index + 1]))
  const move = (fact, key) => fact[key] === undefined ? {} : { [key]: place.get(fact[key]) }
  return facts.map(fact => ({ ...fact, ...move(fact, 'of'), ...move(fact, 'parent'), ...move(fact, 'reply'), ...move(fact, 'turn'), ...fact.type === 'taken' || fact.type === 'recalled' ? move(fact, 'message') : {} }))
}

async function one(kernel, faults, agents = 100) {
  const folder = mkdtempSync(join(tmpdir(), 'lab-'))
  const progress = join(folder, 'progress.jsonl')
  try {
    const first = await child([folder, 'run', kernel, faults, agents, SECONDS], (SECONDS + 25) * 1000, () => {
      const all = lines(progress)
      if (all.some(({ finished }) => finished)) return true
      // Nothing for four seconds after it had begun: it is stuck, and nobody inside can say so.
      return all.some(({ planted }) => planted) && Date.now() - all.at(-1).at > 4000
    })
    const seen = lines(progress)
    const opened = seen.find(({ opened }) => opened)
    const planted = seen.find(({ planted }) => planted)?.at
    if (!planted) return { kernel, faults, agents, broken: first.said || 'it never got going' }
    const turns = seen.flatMap(({ reports = [] }) => reports.flatMap(report => report?.turns ?? []))
    const acknowledged = seen.flatMap(({ reports = [] }) => reports.flatMap(report => report?.acknowledged ?? []))
    const last = seen.findLast(({ reports }) => reports)
    const bystander = ({ agent }) => Number(agent.slice(1)) > 4
    const end = planted + (SECONDS - 3) * 1000
    const before = turns.filter(turn => bystander(turn) && turn.at <= planted)
    const after = turns.filter(turn => bystander(turn) && turn.at > planted)
    const late = after.filter(turn => turn.at > end - 2500)
    const ms = after.map(turn => turn.ms).sort((a, b) => a - b)
    const parts = (last?.reports ?? []).filter(Boolean)
    const pick = (key, join) => parts.map(({ seen }) => seen[key]).filter(value => value !== null && value !== 0).reduce(join, 0)

    // Again, from what is on disk.
    const again = await child([folder, 'again', kernel, 'none', agents, 0], 25_000, () => lines(progress).some(({ facts }) => facts))
    const back = lines(progress).find(({ facts }) => facts)?.facts
    const noted = existsSync(`${folder}/effects.txt`) ? readFileSync(`${folder}/effects.txt`, 'utf8').split('\n').filter(Boolean) : []
    const kept = new Set((back ?? []).flat().filter(({ type }) => type === 'message').map(({ parts }) => parts[0].text))
    return {
      kernel, faults, agents,
      finished: seen.some(({ finished }) => finished), restarts: last?.restarts ?? 0, rss: Math.max(...seen.map(({ rss }) => rss ?? 0)), openMs: opened?.opened,
      before: Math.round(before.length / 3), after: Math.round(after.length / (SECONDS - 3)),
      aliveAtEnd: new Set(late.map(({ agent }) => agent)).size, of: agents - 5,
      p50: at(ms, 0.5), p99: at(ms, 0.99), max: at(ms, 1),
      voiceGapMs: Math.round(pick('voiceGap', Math.max)), audio: pick('audio', (a, b) => a + b), swaps: pick('swaps', (a, b) => a + b), stopMs: parts.map(({ seen }) => seen.stopMs).find(value => value !== null) ?? null,
      errors: Object.keys(Object.assign({}, ...parts.map(({ errors }) => errors))).length,
      unhandled: seen.filter(({ unhandled }) => unhandled).length,
      reopened: Boolean(back), reopenMs: lines(progress).find(({ phase, opened }) => phase === 'again' && opened)?.opened ?? null, reopenSaid: back ? undefined : again.said.slice(-400),
      facts: (back ?? []).flat().length, broken: (back ?? []).flatMap(facts => judgeJournal(placed(facts))).slice(0, 3).map(({ law, why }) => `${law}: ${why}`),
      doneTwice: noted.length - new Set(noted).size, lost: back ? acknowledged.filter(id => !kept.has(id)).length : null,
    }
  } finally { rmSync(folder, { recursive: true, force: true }) }
}

const KERNELS = ['baseline', 'baseline+iso', 'shared', 'lanes', 'lanes+iso', 'shards8']
const FAULTS = ['none', 'loop', 'wait', 'fail', 'stall', 'loop+wait+fail', 'loop+wait+stall']
const plan = only ? [only.split(' ')] : [
  ...FAULTS.flatMap(faults => KERNELS.map(kernel => [kernel, faults])),
  ['shards100', 'none'], ['shards100', 'loop+wait+fail'], ['baseline', 'none', 10], ['lanes', 'none', 10], ['baseline', 'none', 400], ['lanes', 'none', 400],
]
const results = []
for (const [kernel, faults, agents] of plan) {
  const result = await one(kernel, faults, Number(agents ?? 100))
  results.push(result)
  console.log('RESULT', JSON.stringify(result))
  writeFileSync(out, JSON.stringify(results))
}
