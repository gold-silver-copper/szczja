// BROWSER=chromium|firefox|webkit node test/browser.mjs   It needs Playwright; CI installs it.
import { mkdir } from 'node:fs/promises'
import * as playwright from 'playwright'
import { serve } from '../companion/serve.js'

const name = process.env.BROWSER ?? 'chromium'
const { origin, close } = await serve()
const browser = await playwright[name].launch()
const must = (holds, why) => { if (!holds) throw new Error(why) }
let page
try {
  page = await browser.newPage()
  page.on('console', message => console.log(`  ${message.text()}`))
  page.on('pageerror', error => console.log(`  page error: ${error.message}`))
  await page.goto(`${origin}/test/index.html`)
  await page.waitForFunction(() => globalThis.result, null, { timeout: 120000 })
  must((await page.evaluate(() => globalThis.result.failed)) === 0, 'The tests failed in the page')

  await page.goto(`${origin}/app/index.html`)
  const live = page.frameLocator('#stage iframe:not(.waiting)')
  const box = live.locator('textarea')
  await box.fill('Paint the fox')
  await box.press('Enter')
  await live.locator('img').first().waitFor()
  must(await live.locator('img').first().evaluate(async image => { await image.decode(); return image.naturalWidth === 48 }), 'The picture is not shown')
  console.log('ok   a picture is painted and shown')

  const inside = page.frames().find(frame => frame.url().endsWith('/frame.html'))
  const reach = await inside.evaluate(async origin => {
    const tried = {}
    const attempt = async (what, act) => { try { await act(); tried[what] = 'reached' } catch { tried[what] = 'closed' } }
    await attempt('parent', () => parent.document.title)
    await attempt('storage', () => localStorage.length)
    await attempt('database', () => new Promise((resolve, reject) => { const opening = indexedDB.open('szczja'); opening.onsuccess = resolve; opening.onerror = reject }))
    await attempt('network', () => fetch(origin))
    await attempt('other network', () => fetch('https://example.com', { mode: 'no-cors' }))
    return tried
  }, origin)
  must(Object.values(reach).every(value => value === 'closed'), `The frame reached out: ${JSON.stringify(reach)}`)
  console.log('ok   the interface reaches neither page, storage nor network')

  // A new interface during a call, by the agent, after the host asked.
  await page.locator('#talk').click()
  await page.locator('#speak').click()
  await live.getByText('Tell me a long story').waitFor()
  await box.fill('Make it violet')
  await box.press('Enter')
  await page.locator('#ask').getByRole('button', { name: 'Allow', exact: true }).click()
  // Asked from outside, since the frame that is asked may be the one that goes.
  let colour
  for (const end = Date.now() + 15000; colour !== 'rgb(102, 51, 153)' && Date.now() < end; await page.waitForTimeout(50)) {
    colour = await live.locator('body').evaluate(body => getComputedStyle(body).backgroundColor, null, { timeout: 2000 }).catch(() => undefined)
  }
  must(colour === 'rgb(102, 51, 153)', `The page is ${colour}`)
  // The same call goes on: the person speaks over the story, and the new interface shows it.
  await page.locator('#speak').click()
  await live.getByText('(cut after').first().waitFor()
  await live.getByText('Stop. Paint the fox instead.').waitFor()
  await live.getByText('The painter is done').waitFor()
  await page.locator('#hang').click()
  await page.locator('#talk').waitFor()
  await mkdir('shots', { recursive: true })
  await page.screenshot({ path: `shots/${name}.png` })
  console.log('ok   the agent replaced its interface during a call, which went on in the new one')

  await page.evaluate(() => { document.querySelector('#stage iframe').contentWindow.location = 'https://example.com/' }).catch(() => {})
  await page.waitForTimeout(1000)
  must(!page.frames().some(frame => frame.url().startsWith('https://example.com')), 'The frame left for another site')
  console.log('ok   the frame cannot leave for another site')

  await page.reload()
  await live.locator('img').first().waitFor()
  await live.getByText('The page is violet now.').waitFor()
  console.log('ok   a reload finds everything again')
} catch (error) {
  await mkdir('shots', { recursive: true })
  await page?.screenshot({ path: `shots/${name}-failed.png` }).catch(() => {})
  console.error(error)
  process.exitCode = 1
} finally { await browser.close(); await close() }
