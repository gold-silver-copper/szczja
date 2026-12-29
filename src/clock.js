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

/** `work`, or a rejection as soon as `signal` aborts. The work itself may go on. */
export async function until(signal, work) {
  if (!signal) return work
  const { promise, reject } = Promise.withResolvers()
  const cut = () => reject(signal.reason)
  if (signal.aborted) cut()
  else signal.addEventListener('abort', cut, { once: true })
  try { return await Promise.race([promise, work]) } finally { signal.removeEventListener('abort', cut) }
}

/** Returns a function that runs what it is given one after the other, whatever became of the one before. */
export function oneByOne() {
  let last = Promise.resolve()
  return work => {
    const run = last.then(work)
    last = run.catch(() => {})
    return run
  }
}
