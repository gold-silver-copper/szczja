/**
 * One run in a process of its own: node lab/hundred.mjs <folder> <phase> <kernel> <faults> <agents> <seconds>
 * It writes what it sees to <folder>/progress.jsonl at once, since it may be stuck or killed at any moment.
 */
import { appendFileSync } from 'node:fs'
import { startWorker } from './worker.js'
import { world } from './world.js'

const [, , folder, phase, name, planted, count, seconds] = process.argv
const faults = planted.split('+')
const names = Array.from({ length: Number(count) }, (_, at) => `a${at}`)
const [kernel, ...flags] = name.split('+')
const iso = flags.includes('iso')
const view = flags.includes('each') ? 'each' : flags.includes('noui') ? 'none' : 'calm'
const shards = Number(/^shards(\d+)$/.exec(kernel)?.[1] ?? 0)
const say = value => appendFileSync(`${folder}/progress.jsonl`, `${JSON.stringify({ at: Date.now(), phase, ...value })}\n`)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const opened = performance.now()
process.on('unhandledRejection', error => say({ unhandled: String(error?.message ?? error) }))

let parts
let restarts = 0
if (!shards) {
  const one = await world({ kernel, iso, view, folder, names, faults })
  parts = [{ call: async (what, value) => one[what](value) }]
} else {
  /** A share of the agents in a worker, started again if it does not answer for a second and a half. */
  const shard = async at => {
    const mine = names.filter((_, index) => index % shards === at)
    const start = async () => {
      const worker = await startWorker(new URL('./shard.js', import.meta.url), {})
      await worker.call('open', { kernel: 'baseline', iso, view, folder, shard: `shard${at}`, names: mine, faults, locked: false })
      return worker
    }
    const part = { worker: await start(), busy: false }
    part.call = (what, value) => part.worker.call(what, value, { signal: AbortSignal.timeout(1500) })
    setInterval(async () => {
      if (part.busy) return
      part.busy = true
      try { await part.worker.call('ping', null, { signal: AbortSignal.timeout(1500) }) } catch {
        restarts++
        say({ restart: at })
        await part.worker.end()
        part.worker = await start()
        await part.worker.call('start')
      }
      part.busy = false
    }, 250)
    return part
  }
  parts = await Promise.all(Array.from({ length: shards }, (_, at) => shard(at)))
}
say({ opened: Math.round(performance.now() - opened) })

if (phase === 'again') {
  const facts = (await Promise.all(parts.map(part => part.call('facts'))))
  say({ facts })
  process.exit()
}
await Promise.all(parts.map(part => part.call('start')))
const until = Date.now() + Number(seconds) * 1000
const plantAt = Date.now() + 3000
let did = false
let stopped = false
while (Date.now() < until) {
  await wait(250)
  if (!did && Date.now() > plantAt) { did = true; say({ planted: true }); await Promise.all(parts.map(part => part.call('plant').catch(() => {}))) }
  if (did && !stopped && faults.includes('wait') && Date.now() > plantAt + 2000) {
    stopped = true
    for (const [at, part] of parts.entries()) if (!shards || 1 % shards === at) part.call('stop', 'a1').catch(() => {})
  }
  const reports = await Promise.all(parts.map(part => part.call('report').catch(() => null)))
  say({ rss: Math.round(process.memoryUsage().rss / 2 ** 20), restarts, reports })
}
say({ finished: true })
await wait(60_000) // whoever started this ends it with SIGKILL: a crash, always
