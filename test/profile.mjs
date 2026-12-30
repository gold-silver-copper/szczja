// For this sprint only: what about long code is slow, and in which browser.
import { readFile } from 'node:fs/promises'
import playwright from 'playwright'
import { serve } from './server.mjs'

const wishes = JSON.parse(await readFile(new URL('./fixtures/wishes.json', import.meta.url), 'utf8'))
const long = wishes[4].calls[1].code
const server = await serve()
const browser = await playwright[process.env.BROWSER].launch()
for (const [what, code] of [['a clock, 1249', wishes[3].calls[1].code], ['a search, first 2000', long.slice(0, 2000)], ['a search, first 4000', long.slice(0, 4000)], ['a search, 7840', long]]) {
  for (const place of ['open', 'closed']) {
    const page = await browser.newPage()
    await page.goto(`${server.origin}/szczja/seed/app/name.js`)
    const work = page.evaluate(async ({ code, place }) => {
      const { highlight } = await import('/szczja/seed/app/highlight.js')
      const times = {}
      const time = async (name, work) => { const began = performance.now(); await work(); times[name] = Math.round(performance.now() - began) }
      const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
      document.head.append(Object.assign(document.createElement('style'), { textContent: '::highlight(string) { color: red } ::highlight(name) { color: blue } ::highlight(keyword) { color: green } pre { white-space: pre-wrap }' }))
      const details = document.createElement('details')
      details.open = place === 'open'
      const node = document.createElement('code')
      node.textContent = code
      details.append(document.createElement('summary'), node)
      await time('plain', async () => { document.body.replaceChildren(details); await frame() })
      await time('colour', () => highlight(node, 'js'))
      times.ranges = [...CSS.highlights?.values() ?? []].reduce((sum, { size }) => sum + size, 0)
      await time('frame', frame)
      await time('text', () => document.body.innerText)
      await time('change', async () => { document.body.append('more'); await frame() })
      return times
    }, { code, place })
    const late = new Promise(resolve => setTimeout(resolve, 60000, 'more than 60 s'))
    console.log('PROFILE', process.env.BROWSER, what, place, JSON.stringify(await Promise.race([work.catch(String), late])))
    await Promise.race([page.close(), new Promise(resolve => setTimeout(resolve, 2000))])
  }
}
process.exit(0)
