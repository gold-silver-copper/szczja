// Another tab changes the draft while it is tested. The version under test stops at two gates, so each order of events
// is made and not hoped for: it loads one.js, waits, loads two.js, says what it got, waits, and is ready.
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { agentIn, serve } from './server.mjs'

const name = process.env.BROWSER ?? 'chromium'
let server, browser, context, page, one, two
before(async () => { server = await serve(); browser = await playwright[name].launch() })
after(async () => { await browser?.close(); server?.close() })
afterEach(() => context.close())

const GATED = `
const first = (await import('./one.js')).default
await parent.gate?.(kernel.mode, 'first')
const second = (await import('./two.js')).default
parent.got[kernel.mode] = first + second
await parent.gate?.(kernel.mode, 'second')
kernel.ready()
`
const kernelOf = page => page.evaluateHandle(() => window.szczja.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow))
beforeEach(async () => {
  context = await browser.newContext()
  context.setDefaultTimeout(20000)
  page = await context.newPage()
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.addInitScript(() => { window.got = {} })
    await tab.goto(`${server.origin}/szczja/`)
    await agentIn(tab).locator('#input').waitFor()
  }
  one = await kernelOf(page)
  two = await kernelOf(other)
  await page.evaluate(() => {
    window.gates = {}
    window.gate = (mode, name) => mode === 'probe' && new Promise(open => { window.gates[name] = open })
  })
  await one.evaluate((kernel, code) => kernel.fs.edit('app/main.js', '\nkernel.ready()\n', code), GATED)
  await put('A', 'A')
})
const text = letter => letter === '!' ? "throw new Error('two.js is broken')" : `export default '${letter}'`
const put = (first, second) => two.evaluate(async (kernel, [first, second]) => { await kernel.fs.write('app/one.js', first); await kernel.fs.write('app/two.js', second) }, [text(first), text(second)])

/** Tests the draft in one tab. The other does `first` between the two modules, and `second` before the test is over. */
async function testWhile(first, second = () => {}) {
  await page.evaluate(kernel => { window.verdict = undefined; kernel.check().then(problem => { window.verdict = problem ?? 'passed' }) }, one)
  for (const [gate, work] of [['first', first], ['second', second]]) {
    await page.waitForFunction(gate => window.gates[gate] || window.verdict, gate)
    if (await page.evaluate(() => window.verdict)) break
    await work()
    await page.evaluate(gate => window.gates[gate](), gate)
  }
  await page.waitForFunction(() => window.verdict)
  return page.evaluate(() => ({ verdict: window.verdict, tested: window.got.probe }))
}
/** Publishes what passed. Returns what runs then, or why nothing new does. */
const ship = () => page.evaluate(kernel => kernel.commit('Mine').then(() => ({ ran: window.got.live }), error => ({ refused: error.message })), one)
const changed = () => two.evaluate(kernel => kernel.fs.changed())
const say = (what, ...facts) => console.log('RACE', what, JSON.stringify(facts))

test('A, B, A: what ships is what was tested', async () => {
  const { verdict, tested } = await testWhile(() => put('B', 'B'), () => put('A', 'A'))
  const shipped = verdict === 'passed' ? await ship() : {}
  say('A-B-A', { verdict: verdict.slice(0, 90), tested, ...shipped })
  assert.equal(shipped.ran, 'AA')
  assert.equal(tested, 'AA', 'it runs other code than was tested')
})
test('A, B, A: a tree that never existed is not tested', async () => {
  const { tested } = await testWhile(() => put('B', 'B'), () => put('A', 'A'))
  assert.ok(['AA', 'BB'].includes(tested), `one.js and two.js were ${tested}, and never at the same time`)
})
test('a broken draft does not pass because another tab mended it for a moment', async () => {
  await put('A', '!')
  const { verdict, tested } = await testWhile(() => put('A', 'B'), () => put('A', '!'))
  const shipped = verdict === 'passed' ? await ship() : {}
  say('broken', { verdict: verdict.slice(0, 90), tested, ...shipped })
  assert.notEqual(verdict, 'passed')
})
test('a good draft lands although another tab breaks it for a moment', async () => {
  const { verdict } = await testWhile(() => put('A', '!'), () => put('A', 'A'))
  say('good', { verdict: verdict.slice(0, 90) })
  assert.equal(verdict, 'passed')
})
test('a draft that is edited during its test lands, and the edit stays in the draft', async () => {
  const { verdict, tested } = await testWhile(() => {}, () => two.evaluate(async kernel => {
    await kernel.fs.write('app/theirs.js', '// theirs')
    await kernel.fs.write('app/two.js', "export default 'C'")
  }))
  const shipped = verdict === 'passed' ? await ship() : {}
  const left = await changed()
  say('late edit', { verdict: verdict.slice(0, 90), tested, ...shipped, left })
  assert.equal(await two.evaluate(kernel => kernel.fs.read('app/two.js')), "export default 'C'", 'the edit is lost')
  assert.equal(shipped.ran, 'AA', 'it did not land')
  assert.deepEqual(left, ['app/theirs.js', 'app/two.js'])
})
test('a draft that is thrown away during its test does not undo the version later', async () => {
  const { verdict } = await testWhile(() => {}, () => two.evaluate(kernel => kernel.fs.revert()))
  const shipped = verdict === 'passed' ? await ship() : {}
  say('revert', { verdict: verdict.slice(0, 90), ...shipped, left: await changed() })
  assert.equal(shipped.ran, 'AA')
  assert.deepEqual(await changed(), [])
})
test('a version that went live since the test is not undone', async () => {
  const passes = kernel => kernel.check()
  await page.evaluate(() => { window.gate = undefined })
  assert.equal(await one.evaluate(passes), null)
  await two.evaluate(kernel => kernel.fs.write('app/theirs.js', '// theirs'))
  assert.equal(await two.evaluate(passes), null)
  await two.evaluate(kernel => kernel.commit('Theirs'))
  const { refused } = await ship()
  assert.ok(refused, 'it went live')
  assert.deepEqual(await changed(), [])
})
test('a version that starts while another tab publishes is not a mixture of both', async () => {
  await page.evaluate(() => { window.gate = undefined })
  assert.equal(await one.evaluate(kernel => kernel.check()), null)
  await page.evaluate(kernel => {
    window.gates = {}
    window.gate = (mode, name) => mode === 'live' && new Promise(open => { window.gates[name] = open })
    window.shipped = kernel.commit('Mine').then(() => window.got.live, String)
  }, one)
  await page.waitForFunction(() => window.gates.first)
  await put('B', 'B')
  assert.equal(await two.evaluate(kernel => kernel.check()), null)
  await two.evaluate(kernel => kernel.commit('Theirs'))
  await page.evaluate(() => window.gates.first())
  await page.waitForFunction(() => window.gates.second)
  await page.evaluate(() => window.gates.second())
  const ran = await page.evaluate(() => window.shipped)
  say('start', { ran })
  assert.equal(ran, 'AA')
  await page.evaluate(() => { window.gate = undefined })
  await page.reload()
  await agentIn(page).locator('#input').waitFor()
  assert.equal(await page.evaluate(() => window.got.live), 'BB', 'the newest version is what a reload starts')
})
