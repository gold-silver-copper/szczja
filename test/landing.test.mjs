// Whether a change that was asked for arrives, although the model makes a slip that weak ones make. Each model here
// slips once, and after that does what it is told in so many words. If it is told nothing, the change is lost.
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { agentIn, connectTo, serve } from './server.mjs'

const name = process.env.BROWSER ?? 'chromium'
const RED = 'rgb(1, 2, 3)'
const EDIT = `await fs.edit('app/style.css', '* { box-sizing: border-box; }', '* { box-sizing: border-box; }\\nbody { background-color: ${RED}; }')`
let server, browser, context, page
before(async () => { server = await serve(); browser = await playwright[name].launch() })
after(async () => { await browser?.close(); server?.close() })
beforeEach(async () => { context = await browser.newContext({ viewport: { width: 1100, height: 760 } }); context.setDefaultTimeout(20000); page = await context.newPage(); server.mock.requests = [] })
afterEach(() => context.close())

const step = code => ({ calls: [['js', { note: 'A step', code }]] })
/** What the model was told since it last spoke. */
const told = messages => messages.slice(messages.findLastIndex(({ role }) => role === 'assistant') + 1).map(({ content }) => content).join('\n')

/** Asks for a red page. `first` are the steps of the model, and `repair` answers what it is told, or gives nothing. */
async function wish(first, repair, { again = false } = {}) {
  let at = 0
  server.mock.think = messages => first[at++] ?? repair(told(messages)) ?? { text: '<p>All done.</p>' }
  await page.goto(`${server.origin}/szczja/`)
  await page.waitForFunction(() => document.title === 'szczja')
  await agentIn(page).locator('#input').waitFor()
  if (!again) await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Make it red')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await page.waitForFunction(() => document.title === 'Make it red - szczja', null, { timeout: 40000 })
  const isRed = await agentIn(page).locator('body').evaluate((body, red) => getComputedStyle(body).backgroundColor === red, RED)
  return { isRed, requests: server.mock.requests.length, results: server.mock.requests.at(-1).messages.filter(({ role }) => role !== 'assistant').map(({ content }) => content) }
}
const lands = async (...given) => { const seen = await wish(...given); assert.ok(seen.isRed, `The change was lost. The model was told:\n${seen.results.slice(1).join('\n---\n').slice(-1500)}`); return seen }

const appliesIfTold = said => /\bapply\b/.test(said) && !/went live/.test(said) ? step("await apply('Red')") : undefined

test('it lands when the model makes no slip', () => lands([step(`${EDIT}\nawait apply('Red')`)], () => undefined))
test('the model changes its draft, does not apply it and says that it is done', () => lands([step(EDIT), { text: '<p>Your page is red now.</p>' }], appliesIfTold))
test('the model does not wait for apply', () => lands([step(`${EDIT}\napply('Red')`)], appliesIfTold))
test('the model waits for nothing', () => lands([step(`${EDIT.replace('await ', '')}\napply('Red')`)], appliesIfTold))
test('the model does something after apply in the same step', () => lands([step(`${EDIT}\nawait apply('Red')\nreturn 'done'`)], () => undefined))
test('the model fences its code', () => lands([step('```js\n' + `${EDIT}\nawait apply('Red')` + '\n```')], () => undefined))
test('the model gets the white space of an edit wrong', () => lands([step(EDIT.replace("'* { box-sizing: border-box; }'", "'* {  box-sizing: border-box;  }'") + "\nawait apply('Red')")], said => /\* \{ box-sizing: border-box; \}/.test(said) ? step(`${EDIT}\nawait apply('Red')`) : undefined))

const both = (...codes) => ({ calls: codes.map(code => ['js', { note: 'A step', code }]) })
const isApplied = ({ results }) => results.some(text => /went live/.test(text))

test('a step fails and the model applies in the same reply', async () => {
  // Half of what was wanted must not go live before the model could see that the rest is missing.
  const seen = await lands([both(EDIT.replace(RED, 'rgb(9, 9, 9)'), "await fs.edit('app/main.js', 'nowhere to be found', 'x')", "await apply('Half')")], said => /nothing was applied/i.test(said) ? step(`await fs.edit('app/style.css', 'rgb(9, 9, 9)', '${RED}')\nawait apply('Whole')`) : undefined)
  assert.equal(seen.results.filter(text => /went live/.test(text)).length, 1)
})
test('a step fails after its apply', async () => {
  const seen = await wish([step(`${EDIT}\nawait apply('Red')\nthrow new Error('oops')`), { text: '<p>Hm.</p>' }, { text: '<p>I leave it.</p>' }], () => undefined)
  assert.ok(!seen.isRed && !isApplied(seen), 'it went live, or the model was told so')
})
test('the model changes something after it applied', () => lands([step(`${EDIT.replace(RED, 'red')}\nawait apply('Red')\nawait fs.edit('app/style.css', 'background-color: red', 'background-color: ${RED}')`)], appliesIfTold))
test('the reply is cut off', () => lands([{ ...step(`${EDIT}\nawait apply('Red')`), finish: 'length' }], said => /cut off/.test(said) ? step(`${EDIT}\nawait apply('Red')`) : undefined))
for (const [what, args] of Object.entries({ null: 'null', 'an empty object': '{}', 'a text': '"await apply()"', 'broken JSON': '{"code": "' })) {
  test(`the arguments are ${what}`, async () => {
    await lands([{ calls: [['js', args]] }], said => /nothing ran|no object|not whole JSON/i.test(said) ? step(`${EDIT}\nawait apply('Red')`) : undefined)
    await page.reload()
    await agentIn(page).getByRole('heading', { name: 'Make it red' }).waitFor() // the chat can still be shown
  })
}
test('what an earlier chat left in the draft is not published by the next one unseen', async () => {
  await wish([step("await fs.write('app/left.js', '}{')"), { text: '<p>Hm.</p>' }, { text: '<p>I leave it.</p>' }], () => undefined)
  await lands([step(`await fs.revert()\n${EDIT}\nawait apply('Red')`)], () => undefined, { again: true })
  assert.match(server.mock.requests.at(-2).messages[0].content, /from before that never went live: app\/left\.js/)
})
test('what is stopped changes nothing any more', async () => {
  server.mock.think = () => step(`await new Promise(resolve => setTimeout(resolve, 1500))\n${EDIT}`)
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Make it red')
  await page.keyboard.press('Enter')
  await agentIn(page).getByText('Running').waitFor()
  await page.keyboard.press('Escape')
  await new Promise(resolve => setTimeout(resolve, 2500))
  const changed = await page.evaluate(() => window.szczja.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow).fs.changed())
  assert.deepEqual(changed, [])
})
test('what the user applies by hand goes live', async () => {
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').fill(`! ${EDIT}; await apply('Mine')`)
  await agentIn(page).locator('#input').press('Enter')
  await page.waitForFunction(red => { const frame = document.querySelector('#stage iframe:not(.waiting)'); return frame && getComputedStyle(frame.contentDocument.body).backgroundColor === red }, RED)
})
