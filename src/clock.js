import { stopped } from './errors.js'

/** Time as a capability: everything that waits or stamps takes one of these. */
export const systemClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => { signal?.removeEventListener('abort', cut); resolve() }, ms)
    const cut = () => { clearTimeout(timer); reject(signal.reason) }
    signal?.addEventListener('abort', cut, { once: true })
  }),
}

/** A clock that moves only when told, for tests and deterministic demos. */
export class ManualClock {
  #now
  #waiting = []
  constructor(now = 0) { this.#now = now }
  now = () => this.#now
  sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    this.#waiting.push({ at: this.#now + ms, resolve })
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  advance(ms) {
    this.#now += ms
    const due = this.#waiting.filter(({ at }) => at <= this.#now).sort((a, b) => a.at - b.at)
    this.#waiting = this.#waiting.filter(({ at }) => at > this.#now)
    for (const { resolve } of due) resolve()
  }
}

/** `work`, or a rejection as soon as `signal` aborts. The work itself may go on. */
export function until(signal, work) {
  if (!signal) return Promise.resolve(work)
  return new Promise((resolve, reject) => {
    const cut = () => reject(signal.reason ?? stopped('it was stopped'))
    if (signal.aborted) { Promise.resolve(work).catch(() => {}); return cut() }
    signal.addEventListener('abort', cut, { once: true })
    Promise.resolve(work).then(resolve, reject).finally(() => signal.removeEventListener('abort', cut))
  })
}
