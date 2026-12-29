/** `work`, or a rejection as soon as `signal` aborts. The work itself may go on. */
export async function until(signal, work) {
  if (!signal) return work
  const { promise, reject } = Promise.withResolvers()
  const cut = () => reject(signal.reason)
  if (signal.aborted) cut()
  else signal.addEventListener('abort', cut, { once: true })
  try { return await Promise.race([promise, work]) } finally { signal.removeEventListener('abort', cut) }
}

/** `work`, or an error that says `why` once it took `ms`. The work itself may go on. */
export async function within(ms, work, why) {
  const { promise, reject } = Promise.withResolvers()
  const timer = setTimeout(reject, ms, new Error(why))
  try { return await Promise.race([promise, work]) } finally { clearTimeout(timer) }
}

export async function sleep(ms, signal) {
  const { promise, resolve } = Promise.withResolvers()
  const timer = setTimeout(resolve, ms)
  try { await until(signal, promise) } finally { clearTimeout(timer) }
}

/**
 * Returns a function to await in a loop that may never have to wait. Once the loop has kept the thread for
 * `ms`, everything else gets its turn first. A loop that waits by itself is hardly held up.
 */
export function breather(ms = 8) {
  let since
  return async signal => {
    if (since === undefined) { since = performance.now(); setTimeout(() => { since = undefined }) } // late if nothing else can run
    else if (performance.now() - since > ms) await sleep(0, signal)
  }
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
