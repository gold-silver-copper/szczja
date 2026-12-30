// Six wishes and what a real model did about them, step by step: Gemini Neon wrote fixtures/wishes.json from the
// prompt, the tool and the files as they were at d2d1135. Each is played as it was, and again with a slip that weaker
// models make. What counts is whether the wish came true on the page. The model never sees the results: only if it is
// told to apply does it do so.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { agentIn, atRest, connectTo, serve } from './server.mjs'

const WISHES = JSON.parse(await readFile(new URL('./fixtures/wishes.json', import.meta.url), 'utf8'))
const name = process.env.BROWSER ?? 'chromium'
let server, browser, context, page
before(async () => { server = await serve(); browser = await playwright[name].launch() })
after(async () => { await browser?.close(); server?.close() })
beforeEach(async () => { context = await browser.newContext({ viewport: { width: 1100, height: 760 } }); context.setDefaultTimeout(15000); page = await context.newPage(); server.mock.requests = [] })
afterEach(() => context.close())

const agent = () => agentIn(page)
const styleOf = (selector, name) => agent().locator(selector).first().evaluate((node, name) => getComputedStyle(node)[name], name)
/** Whether each wish came true. */
const CAME_TRUE = {
  1: ['orange answers', async () => assert.equal(await styleOf('.answer', 'color'), 'rgb(232, 132, 70)')],
  2: ['a button that copies the chat', async () => assert.ok(await agent().locator('#copy-chat').isVisible())],
  3: ['a clock', async () => assert.match(await agent().locator('#clock').textContent(), /\d:\d\d/)],
  4: ['a search with Ctrl+K', async () => { await agent().locator('#input').press('Control+k'); await agent().locator('#search-results a', { hasText: 'A wish' }).waitFor() }],
  5: ['a narrower column and a bigger font', async () => assert.deepEqual([await styleOf('html', 'fontSize'), await styleOf('body', 'maxWidth')], ['18px', '684px'])],
  6: ['another name', async () => assert.equal(await agent().locator('#name').evaluate(canvas => canvas.width), 58)],
}
const isApply = ({ code }) => /\bapply\(/.test(code)
const change = (calls, how) => calls.map(call => ({ ...call, code: how(call.code) }))
/** What a weaker model makes of the same steps: a list of replies, each with its calls. */
const SLIPS = {
  'as it was': calls => calls.map(call => [call]),
  'without apply': calls => calls.filter(call => !isApply(call)).map(call => [call]),
  'waiting for no change': calls => change(calls, code => code.replace(/^await (?=fs\.(edit|write)\(|apply\()/gm, '')).map(call => [call]),
  'with fences round the code': calls => change(calls, code => `\`\`\`js\n${code}\n\`\`\``).map(call => [call]),
  'all in one reply': calls => [calls],
}
for (const [number, { calls, answer }] of Object.entries(WISHES)) for (const [slip, play] of Object.entries(SLIPS)) {
  const [what, cameTrue] = CAME_TRUE[number]
  test(`${what}, ${slip}`, async () => {
    const replies = play(calls)
    let at = 0
    let applied = 0
    server.mock.think = messages => {
      if (at < replies.length) return { calls: replies[at++].map(call => ['js', call]) }
      const told = messages.slice(messages.findLastIndex(({ role }) => role === 'assistant') + 1).map(({ content }) => content).join('\n')
      if (/\bapply\b/.test(told) && !/went live/.test(told) && !applied++) return { calls: [['js', { note: 'Apply', code: "await apply('As told')" }]] }
      return { text: answer }
    }
    await page.goto(`${server.origin}/szczja/`)
    await agent().locator('#input').waitFor()
    await connectTo(server.origin, page)
    await agent().locator('#input').fill('A wish')
    await agent().getByRole('button', { name: 'Send' }).click()
    await atRest(page, server.mock, 'A wish - szczja')
    await cameTrue().catch(error => {
      const heard = server.mock.requests.at(-1).messages.slice(1).filter(({ role }) => role !== 'assistant').map(({ content }) => content.slice(-500))
      throw new Error(`${error.message}\nThe model was told:\n${heard.join('\n---\n')}`, { cause: error })
    })
  })
}
