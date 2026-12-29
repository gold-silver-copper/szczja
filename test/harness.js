/** A test runner small enough to run the same in every runtime and in a page. */

/** JSON with sorted keys, so equal values have equal text. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item === undefined ? null : item)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const tests = []
export const test = (name, run) => { tests.push({ name, run }) }

export function ok(value, why = 'it does not hold') { if (!value) throw new Error(why) }
export function equal(is, should, why = 'they differ') {
  const [a, b] = [is, should].map(value => value === undefined ? 'undefined' : canonical(value))
  if (a !== b) throw new Error(`${why}\n     is ${a?.slice(0, 1500)}\n should ${b?.slice(0, 1500)}`)
}
export async function fails(work, code) {
  try { await (typeof work === 'function' ? work() : work) } catch (error) {
    if (code && error.code !== code) throw new Error(`It failed as ${error.code}, not ${code}: ${error.message}`)
    return error
  }
  throw new Error('It did not fail')
}

/** Lets everything that waits for no clock go on. */
export const turn = () => new Promise(resolve => setTimeout(resolve, 0))
export async function eventually(test, why = 'it never happened') {
  for (const end = Date.now() + 5000; Date.now() < end; await turn()) if (await test()) return
  throw new Error(why)
}

let load
/** A recorded tape, by name. */
export const fixture = name => load(name)

export async function run(loader, log = console.log) {
  load = loader
  let failed = 0
  for (const { name, run } of tests) {
    let timer
    try {
      await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(reject, 20000, new Error('It took more than 20 seconds')) })])
      log(`ok   ${name}`)
    } catch (error) { failed++; log(`FAIL ${name}\n${error?.stack ?? error}`) } finally { clearTimeout(timer) }
  }
  log(`${tests.length - failed} of ${tests.length} passed`)
  return { failed, count: tests.length }
}
