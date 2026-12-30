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
async function wish(first, repair) {
  let at = 0
  server.mock.think = messages => first[at++] ?? repair(told(messages)) ?? { text: '<p>All done.</p>' }
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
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
