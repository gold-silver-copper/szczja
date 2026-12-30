// Whether a change that was asked for arrives, although the model makes a slip that weak ones make. Each model here
// slips once, and after that does what it is told in so many words. If it is told nothing, the change is lost.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { agentIn, atRest, connectTo, serve } from './server.mjs'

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
  await atRest(page, server.mock, 'Make it red - szczja')
  const isRed = await agentIn(page).locator('body').evaluate((body, red) => getComputedStyle(body).backgroundColor === red, RED)
  return { isRed, requests: server.mock.requests.length, results: server.mock.requests.at(-1).messages.filter(({ role }) => role !== 'assistant').map(({ content }) => content) }
}
const lands = async (...given) => { const seen = await wish(...given); assert.ok(seen.isRed, `The change was lost. The model was told:\n${seen.results.slice(1).join('\n---\n').slice(-1500)}`); return seen }

const appliesIfTold = said => /\bapply\b/.test(said) && !/went live/.test(said) ? step("await apply('Red')") : undefined

test('it lands when the model makes no slip', () => lands([step(`${EDIT}\nawait apply('Red')`)], () => undefined))
test('the model changes its draft, does not apply it and says that it is done', () => lands([step(EDIT), { text: '<p>Your page is red now.</p>' }], appliesIfTold))
test('the model does not wait for apply', () => lands([step(`${EDIT}\napply('Red')`)], () => undefined))
test('the model waits for nothing', () => lands([step(`${EDIT.replace('await ', '')}\napply('Red')`)], () => undefined))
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
    await lands([{ calls: [['js', args]] }], said => /nothing ran|not whole JSON/i.test(said) ? step(`${EDIT}\nawait apply('Red')`) : undefined)
    await page.reload()
    await agentIn(page).getByRole('heading', { name: 'Make it red' }).waitFor() // the chat can still be shown
  })
}
test('what an earlier chat left in the draft is not published by the next one unseen', async () => {
  await wish([step("await fs.write('app/left.js', '}{')"), { text: '<p>Hm.</p>' }, { text: '<p>I leave it.</p>' }], () => undefined)
  await lands([step(`await fs.revert()\n${EDIT}\nawait apply('Red')`)], () => undefined, { again: true })
  assert.match(server.mock.requests.at(-2).messages[0].content, /changes that are not live: app\/left\.js/)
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

// --- two tabs, and a version that breaks once it is seen

const kernelOf = page => page.evaluateHandle(() => window.szczja.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow))
async function openTwo() {
  const other = await context.newPage()
  for (const tab of [page, other]) { await tab.goto(`${server.origin}/szczja/`); await agentIn(tab).locator('#input').waitFor() }
  return [await kernelOf(page), await kernelOf(other), other]
}
test('two tabs edit one file and neither edit is lost', async () => {
  const [one, two] = await openTwo()
  await Promise.all([
    one.evaluate(kernel => kernel.fs.edit('app/style.css', '--red: #e08a6a', '--red: #111111')),
    two.evaluate(kernel => kernel.fs.edit('app/style.css', '--gold: #dcba67', '--gold: #222222')),
  ])
  const css = await one.evaluate(kernel => kernel.fs.read('app/style.css'))
  assert.ok(css.includes('--red: #111111') && css.includes('--gold: #222222'))
})
test('what another tab changed since the test is not published, and not lost', async () => {
  const [one, two] = await openTwo()
  await one.evaluate(kernel => kernel.fs.write('app/one.js', '// one'))
  assert.equal(await one.evaluate(kernel => kernel.check()), null)
  await two.evaluate(kernel => kernel.fs.write('app/two.js', '// two'))
  await one.evaluate(kernel => kernel.commit('One', new Map([['app/one.js', '// one']])))
  assert.deepEqual(await two.evaluate(kernel => kernel.fs.changed()), ['app/two.js'])
})
test('what another tab changed just before the test is not published unseen', async () => {
  const [one, two] = await openTwo()
  await one.evaluate(kernel => kernel.fs.write('app/one.js', '// one'))
  await two.evaluate(kernel => kernel.fs.write('app/two.js', '// two')) // the model was told of one.js only
  assert.equal(await one.evaluate(kernel => kernel.check()), null)
  await assert.rejects(one.evaluate(kernel => kernel.commit('One', new Map([['app/one.js', '// one']]))), /did not make: app\/two\.js/)
  assert.deepEqual(await two.evaluate(kernel => kernel.fs.changed()), ['app/one.js', 'app/two.js'])
})
test('a tab that opens during a test takes it for no freeze', async () => {
  const [one] = await openTwo()
  await one.evaluate(kernel => kernel.fs.edit('app/main.js', '\nkernel.ready()\n', '\nsetTimeout(kernel.ready, 3000)\n'))
  const checking = one.evaluate(kernel => kernel.check())
  await page.locator('#stage iframe.waiting').waitFor({ state: 'attached' })
  const third = await context.newPage()
  await third.goto(`${server.origin}/szczja/`)
  await agentIn(third).locator('#input').waitFor()
  assert.equal(await third.locator('#toast').textContent(), '')
  await checking
})
test('a new version that breaks right after its start is taken back, and the model is told', async () => {
  const seen = await wish([step(`await fs.edit('app/main.js', '\\nkernel.ready()\\n', '\\nkernel.ready()\\nif (real) throw new Error("broken once seen")\\n')\nawait apply('Sneaky')`), { text: '<p>I see.</p>' }], () => undefined)
  assert.ok(seen.results.some(text => /rolled back to "Original"[^]*broken once seen/.test(text)), seen.results.join('\n---\n'))
})

// --- what a careful model wants, and code that is right although it looks unusual

const draftOf = async () => (await kernelOf(page)).evaluate(kernel => kernel.fs.changed())
test('a draft that is to wait is neither published nor lost', async () => {
  const seen = await wish([step(EDIT), { text: '<p>It is ready. Shall I apply it?</p>' }, { text: '<p>It is not live yet.</p>' }], () => undefined)
  assert.ok(!seen.isRed)
  assert.match(seen.results.at(-1), /If they wanted to wait/)
  assert.deepEqual(await draftOf(), ['app/style.css'])
  assert.equal(seen.requests, 3, 'it was told more than once')
})
test('a function that nobody waits for is run to its end', () => lands([step(`async function main() {\n  await fs.read('app/style.css')\n  ${EDIT}\n  await fs.write('app/more.js', '// more')\n  await apply('Red')\n}\nmain()`)], () => undefined))
test('a failure that is caught later is none', () => lands([step(`const old = fs.read('app/none.js')\nawait fs.read('app/style.css')\ntry { await old } catch {}\n${EDIT}\nawait apply('Red')`)], () => undefined))
test('an apply that hangs on an edit that fails is told as a failure', async () => {
  const seen = await wish([step("fs.edit('app/style.css', 'nowhere to be found', 'x').then(() => apply('x'))"), { text: '<p>Hm.</p>' }], () => undefined)
  assert.match(seen.results.at(-1), /occurs 0 times/)
})
test('what was still being written when the code failed is told', async () => {
  const seen = await wish([step("fs.write('app/x.js', '// x')\nJSON.parse('{')"), { text: '<p>Hm.</p>' }, { text: '<p>Not live.</p>' }], () => undefined)
  assert.ok(seen.results.some(text => /JSON[^]*only|in your draft/.test(text)))
  assert.deepEqual(await draftOf(), ['app/x.js'])
})
test('a draft that is the page again is no draft', async () => {
  const seen = await wish([step(`${EDIT}\nawait kernel.fs.revert()`), { text: '<p>I leave it.</p>' }], () => undefined)
  assert.equal(seen.requests, 2)
})
test('an empty reply is not kept', async () => {
  const seen = await wish([step(EDIT), { text: '' }], appliesIfTold)
  assert.ok(seen.isRed)
  assert.ok(server.mock.requests.at(-1).messages.every(({ role, content, tool_calls }) => role !== 'assistant' || content || tool_calls))
})

// --- what a step says

test('files that are read together can be copied from, and an edit says where it was', async () => {
  const seen = await wish([
    step("return { css: await fs.read('app/style.css'), html: await fs.read('app/index.html'), size: 2 }"),
    step("await fs.write('app/x.js', '// x')\nawait fs.edit('app/x.js', 'x', 'y')\nawait fs.edit('app/index.html', '<title>', '<title>x')"),
    { text: '<p>Hm.</p>' }, { text: '<p>Not live.</p>' },
  ], () => undefined)
  const [read, changed] = seen.results.slice(-3)
  const html = await (await kernelOf(page)).evaluate(kernel => kernel.fs.read('app/index.html'))
  const line = html.split('\n').findIndex(text => text.includes('<title>')) + 1
  assert.ok(read.includes('--- css\n') && read.includes(html.split('<title>')[0]) && read.endsWith('--- size\n2'), read.slice(-600))
  assert.ok(changed.startsWith(`Changed: app/x.js (written, 4 characters), app/x.js (line 1), app/index.html (line ${line}). This is in your draft.`), changed)
})
test('the model is told what the kernel refused', async () => {
  const seen = await wish([step("await fs.read('app/none.js')"), step("console.log(await fs.read('app/none.js').catch(error => error))"), { text: '<p>Hm.</p>' }], () => undefined)
  for (const text of seen.results.slice(-2)) assert.match(text, /No such file: app\/none\.js/)
})

// --- what a second review found

test('an apply that nobody waits for does not publish a step that fails', async () => {
  const seen = await wish([step(`${EDIT.replace('await ', '')}\napply('Red')\nthrow new Error('unfinished')`), { text: '<p>Hm.</p>' }], () => undefined)
  assert.ok(!seen.isRed && !isApplied(seen))
  assert.ok(seen.results.some(text => /unfinished[^]*until you have mended what failed/.test(text)))
  assert.ok(seen.results.some(text => /Your last step failed, so your change may be incomplete/.test(text)))
  assert.deepEqual(await draftOf(), ['app/style.css'])
})
test('what another chat changes meanwhile is not published unseen', async () => {
  let at = 0
  let refused
  const [, other] = await openTwo()
  await connectTo(server.origin, page)
  server.mock.think = async messages => {
    if (at === 1) await other.evaluate(kernel => kernel.fs.write('app/theirs.js', '// theirs'))
    if (at === 2) refused = told(messages)
    return [step(EDIT), step("await apply('Red')"), step("await apply('Both')")][at++] ?? { text: '<p>Done.</p>' }
  }
  await agentIn(page).locator('#input').fill('Make it red')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await atRest(page, server.mock, 'Make it red - szczja')
  assert.match(refused, /Nothing was applied[^]*You did not make all changes to app\/theirs\.js/)
  assert.deepEqual(await draftOf(), [])
})
test('a broken version goes back to the one it replaced, not to the newest of the others', async () => {
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  const put = async (path, from, to, label) => {
    const kernel = await kernelOf(page)
    await kernel.evaluate(async (kernel, [path, from, to, label]) => { await kernel.fs.edit(path, from, to); const problem = await kernel.check(); if (problem) throw new Error(problem); await kernel.commit(label) }, [path, from, to, label])
  }
  await put('app/style.css', '--red: #e08a6a', '--red: #aaaaaa', 'A')
  await put('app/style.css', '--red: #aaaaaa', '--red: #cccccc', 'C')
  await page.locator('#history').click()
  await page.locator('dialog li', { hasText: /^A/ }).getByRole('button').first().click()
  await page.waitForFunction(() => document.querySelector('#stage iframe:not(.waiting)')?.contentWindow.getComputedStyle(document.querySelector('#stage iframe:not(.waiting)').contentDocument.documentElement).getPropertyValue('--red').trim() === '#aaaaaa')
  await put('app/main.js', '\nkernel.ready()\n', '\nkernel.ready()\nif (real) throw new Error("broken once seen")\n', 'D')
  await page.getByText('Went back to “A”').waitFor()
})
test('a step that never stops asking is given up on when it is stopped', async () => {
  server.mock.think = () => step('setInterval(() => fs.changed(), 5)')
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Go on for ever')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await agentIn(page).locator('.step[data-state=running]').waitFor()
  await agentIn(page).getByRole('button', { name: 'Stop' }).click()
  await agentIn(page).locator('#stop').waitFor({ state: 'hidden' })
})
test('what was changed before a stop is remembered as a draft', async () => {
  let at = 0
  server.mock.think = () => [step(`${EDIT}\nawait new Promise(() => {})`), { text: '<p>All done.</p>' }, { text: '<p>It is not live.</p>' }][at++]
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Make it red')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  while (!(await draftOf()).length) await new Promise(resolve => setTimeout(resolve, 50))
  await page.reload()
  await agentIn(page).locator('#input').fill('And?')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await atRest(page, server.mock, 'Make it red - szczja')
  assert.match(server.mock.requests.at(-1).messages.at(-1).content, /only in your draft \(app\/style\.css\)/)
})
test('a version that is taken back is not said to be live', async () => {
  const seen = await wish([step("await fs.edit('app/main.js', '\\nkernel.ready()\\n', '\\nkernel.ready()\\nif (real) throw new Error(\"broken once seen\")\\n')\nawait apply('Sneaky')"), { text: '<p>I see.</p>' }], () => undefined)
  assert.ok(!isApplied(seen) && seen.results.some(text => /Passed the test, but did not go live/.test(text)), seen.results.slice(1).join('\n---\n'))
})
test('a message that is sent while the new version starts is not lost', async () => {
  let at = 0
  server.mock.think = () => [step("await fs.edit('app/main.js', '\\nkernel.ready()\\n', '\\nawait new Promise(resolve => setTimeout(resolve, 2000))\\nkernel.ready()\\n')\nawait apply('Slow')")][at++] ?? { text: '<p>Done.</p>' }
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Be slow')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await page.locator('#stage iframe.waiting[title=Agent]').waitFor({ state: 'attached' })
  await agentIn(page).locator('#input').fill('one more thing')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await atRest(page, server.mock, 'Be slow - szczja')
  assert.ok(server.mock.requests.at(-1).messages.some(({ content }) => content === 'one more thing'))
})
test('an edit whose text overlaps itself is not exact, and a long log does not hide an error', async () => {
  const seen = await wish([
    step("await fs.write('app/x.js', 'aaa')\nawait fs.edit('app/x.js', 'aa', 'b')"),
    step("console.log('x'.repeat(40000))\nthrow new Error('the reason')"),
    { text: '<p>Hm.</p>' },
  ], () => undefined)
  assert.ok(seen.results.some(text => /occurs 2 times/.test(text)))
  assert.ok(seen.results.some(text => /more characters[^]*the reason/.test(text) && text.length < 33000))
})

// --- an example is tried before the version goes live

// What Gemini Neon wrote for a word count. In a template string \\s is an s, so that it counted 200 words as one.
const COUNTER = pattern => `await fs.edit('app/index.html', '<small id="context"></small>', '<small id="context"></small><small id="words"></small>')
await fs.edit('app/main.js', 'input.oninput = keepDraft', \`input.oninput = () => { keepDraft(); $('words').textContent = input.value.trim().split(/${pattern}/).length + ' words' }\`)
`
const EXAMPLE = `({ document, Event }) => {
  const input = document.querySelector('#input')
  input.value = Array(200).fill('word').join(' ')
  input.dispatchEvent(new Event('input'))
  return RESULT
}`
const words = result => EXAMPLE.replace('RESULT', result)
const SAYS_200 = "document.querySelector('#words').textContent === '200 words'"
const countsWords = () => agentIn(page).locator('#input').fill('one two three').then(() => agentIn(page).locator('#words').textContent({ timeout: 1000 })).catch(() => 'nothing')

test('a version that passes but does not do what was asked goes live without an example', async () => {
  await wish([step(`${COUNTER('\\s+')}await apply('Count')`)], () => undefined)
  assert.equal(await countsWords(), '1 words')
})
test('with an example it does not, and the model hears what happened', async () => {
  const seen = await wish([step(`${COUNTER('\\s+')}await apply('Count', ${words("document.querySelector('#words').textContent")})`), { text: '<p>Hm.</p>' }], () => undefined)
  assert.ok(seen.results.some(text => /your example did not work:\nIt returned this, and not true:\n1 words/.test(text)), seen.results.slice(1).join('\n---\n'))
  assert.equal(await countsWords(), 'nothing')
})
test('a version whose example works goes live', async () => {
  const seen = await wish([step(`${COUNTER('\\\\s+')}await apply('Count', ${words(SAYS_200)})`)], () => undefined)
  assert.ok(isApplied(seen), seen.results.slice(1).join('\n---\n'))
  assert.equal(await countsWords(), '3 words')
  assert.equal(await agentIn(page).locator('#input').inputValue(), 'one two three', 'the example typed into the real page')
})
for (const [what, example, expected] of [
  ['throws without a message', '() => { throw new Error() }', /did not work:\nError/],
  ['sets off what fails a moment later', '(window) => { window.eval("setTimeout(() => nothing.at.all, 100)"); return true }', /did not work:\n.*nothing/],
  ['throws', "() => { throw new Error('no fox here') }", /did not work:\nno fox here/],
  ['breaks the page', '(window) => { window.eval("setTimeout(() => nothing.at.all)"); return new Promise(resolve => setTimeout(resolve, 200, true)) }', /did not work:\n.*nothing/],
  ['never ends', '() => new Promise(() => {})', /longer than 10 seconds/],
]) test(`an example that ${what} keeps the version back`, async () => {
  const seen = await wish([step(`${EDIT}\nawait apply('Red', ${example})`), { text: '<p>Hm.</p>' }], () => undefined)
  assert.ok(!seen.isRed && seen.results.some(text => expected.test(text)), seen.results.slice(1).join('\n---\n'))
})
test('what an example keeps is found again there, and never here', async () => {
  const example = `async window => {
    const kernel = window.parent.szczja.connect(window)
    await kernel.kv.set('fox', { tails: 9 })
    await kernel.kv.delete('chats')
    return (await kernel.kv.get('fox')).tails === 9 && await kernel.kv.get('chats') === undefined
  }`
  const seen = await wish([step(`${EDIT}\nawait apply('Red', ${example})`)], () => undefined)
  assert.ok(seen.isRed, seen.results.slice(1).join('\n---\n'))
  const real = await (await kernelOf(page)).evaluate(async kernel => [await kernel.kv.get('fox'), (await kernel.kv.get('chats')).length])
  assert.deepEqual(real, [undefined, 1])
})
test('an example starts at the start page, and a chat it opens is opened there only', async () => {
  await wish([{ text: '<p>The older chat.</p>' }], () => undefined)
  const example = `async ({ document }) => {
    const pause = () => new Promise(resolve => setTimeout(resolve, 500))
    const home = document.body.classList.contains('home')
    const links = [...document.querySelectorAll('#chats a')]
    links.at(-1).click()
    await pause()
    return home && links.length === 2 && !document.body.classList.contains('home') && document.querySelector('#log').textContent.includes('The older chat.')
  }`
  const seen = await wish([step(`${EDIT}\nawait apply('Red', ${example})`)], () => undefined, { again: true })
  assert.ok(seen.isRed, seen.results.slice(1).join('\n---\n'))
  const [newest] = await (await kernelOf(page)).evaluate(kernel => kernel.kv.get('chats'))
  assert.equal(new URL(page.url()).hash, `#${newest.id}`, 'the real page went to the other chat')
})

// --- what a third review found

/** A wish in one tab. `meddle` runs in another before the model is asked for the reply of that number. */
async function wishWhile(replies, number, meddle) {
  let at = 0
  const heard = []
  const [, other] = await openTwo()
  await connectTo(server.origin, page)
  server.mock.think = async messages => {
    heard.push(told(messages))
    if (at === number) await other.evaluate(meddle)
    return replies[at++] ?? { text: '<p>Done.</p>' }
  }
  await agentIn(page).locator('#input').fill('Make it red')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await atRest(page, server.mock, 'Make it red - szczja')
  return heard
}
const liveCss = () => page.evaluate(() => fetch('./vfs/live/app/style.css').then(response => response.text()))
const EDIT_GOLD = kernel => kernel.fs.edit('app/style.css', '--gold: #dcba67', '--gold: #222222')

test('what another chat changed in the same file is not published unseen', async () => {
  const heard = await wishWhile([step(EDIT), step("await apply('Red')"), { text: '<p>Hm.</p>' }], 1, EDIT_GOLD)
  const css = await liveCss()
  assert.ok(heard.some(text => /Nothing was applied[^]*You did not make all changes to app\/style\.css/.test(text)), heard.join('\n---\n'))
  assert.ok(!css.includes('#222222') && !css.includes(RED))
})
test('a second apply in the same step does not get round that', async () => {
  await wishWhile([step(EDIT), step("await apply('Red').catch(() => {})\nawait apply('Red')"), { text: '<p>Hm.</p>' }], 1, EDIT_GOLD)
  assert.ok(!(await liveCss()).includes('#222222'))
})
test('a file that somebody else changed is not written over by a model that did not read it again', async () => {
  const heard = await wishWhile([step("return (await fs.read('app/style.css')).length"), step("await fs.write('app/style.css', 'body {}')"), { text: '<p>Hm.</p>' }], 1, EDIT_GOLD)
  assert.ok(heard.some(text => /Somebody else changed app\/style\.css since you read it/.test(text)), heard.join('\n---\n'))
  assert.ok((await (await kernelOf(page)).evaluate(kernel => kernel.fs.read('app/style.css'))).includes('#222222'))
})
test('the version that a new one replaces is kept, however old it is', async () => {
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  const [old, labels] = await page.evaluate(async () => {
    const store = await import('./kernel/store.js')
    const files = await store.tree('live')
    for (let i = 0; i < 45; i++) await store.plant(`v${i}`, files)
    const old = (await store.versions()).at(-2)
    await store.restore(old.id)
    await store.promote('New', await store.freeze())
    return [old.label, (await store.versions()).map(({ label }) => label)]
  })
  assert.ok(labels.includes(old) && labels.includes('Original') && labels[0] === 'New', labels.join())
})
test('a service worker from before does not make versions look broken', async () => {
  try {
    server.mock.worker = (await readFile('sw.js', 'utf8')).replace("/^\\d+$/.test(name)", 'false')
    assert.match(server.mock.worker, /isVersion = false/)
    await page.goto(`${server.origin}/szczja/`)
    await agentIn(page).locator('#input').waitFor()
    await page.reload()
    await agentIn(page).locator('#input').waitFor()
    await page.locator('#history').click()
    assert.equal(await page.locator('dialog li', { hasText: '(current)' }).locator('b').textContent(), 'Original')
    assert.equal(await page.locator('#toast').textContent(), '')
  } finally { server.mock.worker = null }
})

/** Imports the present files with `more`, over a draft with a file of its own. */
async function importWith(more) {
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  const files = await (await kernelOf(page)).evaluate(async kernel => {
    const files = {}
    for (const path of await kernel.fs.list()) files[path] = await kernel.fs.read(path)
    await kernel.fs.write('app/mine.js', '// mine')
    return files
  })
  page.on('dialog', dialog => dialog.accept().catch(() => {}))
  await page.locator('#history').click()
  await page.locator('dialog input[type=file]').setInputFiles({ name: 'fox.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ szczja: 1, files: { ...files, ...more(files) } })) })
}
test('an import is tested with its own files, and leaves the draft alone', async () => {
  await importWith(files => ({ 'app/fox.txt': 'fox', 'app/main.js': files['app/main.js'].replace('\nkernel.ready()\n', "\ndocument.title = await kernel.fs.read('app/fox.txt').catch(error => { if (!real) throw error })\nkernel.ready()\n") }))
  await page.locator('#history:enabled').waitFor()
  await page.waitForFunction(() => fetch('./vfs/live/app/fox.txt').then(({ ok }) => ok))
  await agentIn(page).locator('#input').waitFor()
  assert.deepEqual(await draftOf(), ['app/mine.js'])
})
test('an import that never finishes its test is not taken for the draft', async () => {
  await importWith(files => ({ 'app/main.js': files['app/main.js'].replace('\nkernel.ready()\n', '\nawait new Promise(() => {})\n') }))
  await page.locator('#stage iframe.waiting').waitFor({ state: 'attached' })
  await page.reload()
  await page.getByText('The last import never finished its test').waitFor()
  await agentIn(page).locator('#input').waitFor()
  assert.deepEqual(await draftOf(), ['app/mine.js'])
})

const SLOW = "await fs.edit('app/main.js', '\\nkernel.ready()\\n', '\\nawait new Promise(resolve => setTimeout(resolve, 2000))\\nkernel.ready()\\n')\nawait apply('Slow')"
const starting = () => page.locator('#stage iframe.waiting[title=Agent]').waitFor({ state: 'attached' })
test('a message that is stopped while the new version starts is not sent', async () => {
  let at = 0
  server.mock.think = () => [step(SLOW)][at++] ?? { text: '<p>Done.</p>' }
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill('Be slow')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await starting()
  await agentIn(page).locator('#input').fill('one more thing')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await agentIn(page).getByRole('button', { name: 'Stop' }).click()
  await page.locator('#stage iframe.waiting').waitFor({ state: 'detached' })
  await atRest(page, server.mock, 'Be slow - szczja')
  assert.equal(server.mock.requests.length, 1)
  assert.equal(await agentIn(page).locator('#input').inputValue(), 'one more thing')
})
test('a message that is sent while a version applied by hand starts is answered', async () => {
  server.mock.think = () => ({ text: '<p>Hello.</p>' })
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill(`! ${SLOW}`)
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await starting()
  await agentIn(page).locator('#input').fill('are you there')
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await agentIn(page).getByText('Hello.').waitFor()
  assert.equal(server.mock.requests.at(-1).messages.at(-1).content, 'are you there')
})
test('a version applied by hand that is taken back is not said to be live', async () => {
  await page.goto(`${server.origin}/szczja/`)
  await agentIn(page).locator('#input').waitFor()
  await connectTo(server.origin, page)
  await agentIn(page).locator('#input').fill("! await fs.edit('app/main.js', '\\nkernel.ready()\\n', '\\nkernel.ready()\\nif (real) throw new Error(\"broken once seen\")\\n'); await apply('Sneaky')")
  await agentIn(page).getByRole('button', { name: 'Send' }).click()
  await page.getByText('Went back to “Original”').waitFor()
  await agentIn(page).getByText('did not go live').waitFor()
  assert.equal(await agentIn(page).locator('#log').getByText('and went live').count(), 0)
  assert.doesNotMatch(await page.title(), /went live|Passed the test/)
})
for (const [what, code] of [['the page around it', "parent.document.body.innerHTML = ''"], ['itself', "location.href = 'about:blank'"]]) {
  test(`a new version that removes ${what} is taken back, and the model is told`, async () => {
    const seen = await wish([step(`await fs.edit('app/main.js', '\\nkernel.ready()\\n', \`\\nkernel.ready()\\nif (real) setTimeout(() => { ${code} }, 150)\\n\`)\nawait apply('Gone')`), { text: '<p>I see.</p>' }], () => undefined)
    assert.ok(seen.results.some(text => /"Gone" failed to start and was rolled back to "Original"/.test(text)), seen.results.slice(1).join('\n---\n'))
    assert.ok(!isApplied(seen))
    await page.locator('#history').click()
    assert.equal(await page.locator('dialog li', { hasText: '(current)' }).locator('b').textContent(), 'Original')
  })
}
