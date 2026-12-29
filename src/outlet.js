/**
 * Tells events to whoever listens, in order, also when a listener causes the next one. With `hold`,
 * what comes while nobody listens waits. `listen` returns a function that ends it.
 */
export function outlet({ hold = false } = {}) {
  const listeners = new Set()
  const waiting = []
  let telling = false
  function tell(...events) {
    waiting.push(...events)
    if (telling || (hold && !listeners.size)) return
    telling = true
    while (waiting.length) {
      const event = waiting.shift()
      for (const listener of [...listeners]) try { listener(event) } catch (error) { console.error(error) }
    }
    telling = false
  }
  return {
    tell,
    listen(listener) {
      listeners.add(listener)
      tell()
      return () => { listeners.delete(listener) }
    },
  }
}
