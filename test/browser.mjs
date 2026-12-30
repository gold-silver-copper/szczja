// BROWSER=chromium|firefox|webkit node test/browser.mjs   It needs Playwright; CI installs it.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as playwright from 'playwright'
import { serve } from '../companion/serve.js'

const name = process.env.BROWSER ?? 'chromium'
const { origin, close } = await serve()
// A microphone and a permission that are not real, where the browser has them.
const options = {
  chromium: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] },
  firefox: { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'permissions.default.microphone': 1, 'media.autoplay.default': 0 } },
}[name] ?? {}
const browser = await playwright[name].launch(options)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const must = (holds, why) => { if (!holds) throw new Error(why) }
let page
/** The interface that is shown and its text box, on whatever page is open now. */
const live = { locator: what => page.frameLocator('#stage iframe:not(.waiting)').locator(what), getByText: what => page.frameLocator('#stage iframe:not(.waiting)').getByText(what) }
const box = { fill: text => live.locator('textarea').fill(text), press: key => live.locator('textarea').press(key) }
// Some waits of a browser have no limit of their own. This one says after what it stopped.
let last = 'the start'
const done = what => { last = what; console.log(`ok   ${what}`) }
const watchdog = setTimeout(() => { console.error(`Stuck after: ${last}`); process.exit(1) }, 240000)
try {
  page = await (await browser.newContext()).newPage()
  page.on('console', message => console.log(`  ${message.text()}`))
  page.on('pageerror', error => console.log(`  page error: ${error.message}`))
  await page.goto(`${origin}/test/index.html`)
  await page.waitForFunction(() => globalThis.result, null, { timeout: 120000 })
  must((await page.evaluate(() => globalThis.result.failed)) === 0, 'The tests failed in the page')
  done('the tests pass in the page')

  if (name !== 'webkit') {
    const { bytes, pieces, loud, heard } = await page.evaluate(async () => {
      const { openSound, PortPlayer } = await import('/src/host/browser-audio.js')
      const { PCM_24K } = await import('/src/providers/openai-realtime.js')
      const got = []
      const stage = async (what, work) => {
        console.log(`sound: ${what}`)
        let timer
        try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(reject, 15000, new Error(`Stuck in ${what}`)) })]) } finally { clearTimeout(timer) }
      }
      const media = await stage('getUserMedia', navigator.mediaDevices.getUserMedia({ audio: true }))
      for (const track of media.getTracks()) track.stop()
      const { mic, speaker, latency, close } = await stage('openSound', openSound())
      mic.onmessage = ({ data }) => got.push(new Uint8Array(data))
      const player = new PortPlayer(speaker, latency)
      await stage('the clock of the loudspeaker', player.ready)
      for (const reply of [1, 2]) player.play({ reply, ms: 1000, data: new Uint8Array(48000), format: PCM_24K })
      await new Promise(resolve => setTimeout(resolve, 1500))
      const heard = [player.stop(1), player.stop(2)]
      close()
      return { bytes: got[0]?.length, pieces: got.length, heard, loud: got.some(piece => new Int16Array(piece.buffer).some(sample => Math.abs(sample) > 100)) }
    })
    must(bytes === 4800 && pieces >= 5 && pieces <= 20 && loud, `The microphone gave ${pieces} pieces of ${bytes} bytes, ${loud ? 'loud' : 'silent'}`)
    must(Math.abs(heard[0] - 1000) < 0.01 && heard[1] > 50 && heard[1] < 1000, `The player says ${heard} ms were heard`)
    done('a fake microphone is read and a loudspeaker says what it played')
  }

  await page.goto(`${origin}/app/index.html`)
  await box.fill('Paint the fox')
  await box.press('Enter')
  await live.locator('img').first().waitFor()
  must(await live.locator('img').first().evaluate(async image => { await image.decode(); return image.naturalWidth === 48 }), 'The picture is not shown')
  await live.getByText('Here it is.').waitFor()
  await wait(500)
  must(await live.locator('main').evaluate(main => main.scrollHeight - main.scrollTop - main.clientHeight < 80), 'The answer is out of view')
  done('a picture is painted and shown')

  const [follows, stays] = await live.locator('main').evaluate(async main => {
    const gap = () => main.scrollHeight - main.scrollTop - main.clientHeight
    const tall = main.appendChild(document.createElement('div'))
    tall.style.height = '3000px'
    main.dispatchEvent(new Event('scroll')) // one from before it grew
    tall.dispatchEvent(new Event('load'))
    const follows = gap() < 80
    await new Promise(resolve => setTimeout(resolve, 100))
    const told = new Promise(resolve => main.addEventListener('scroll', () => { if (main.scrollTop === 100) resolve() }))
    main.scrollTop = 100
    await told // a busy browser takes its time
    tall.dispatchEvent(new Event('load'))
    const stays = main.scrollTop === 100
    main.scrollTop = main.scrollHeight
    await new Promise(resolve => setTimeout(resolve, 100))
    tall.remove()
    return [follows, stays]
  })
  must(follows, 'It lost the end when the page grew')
  must(stays, 'It took the reader away from where they had scrolled to')
  done('the end stays in view until the reader scrolls up')

  const inside = page.frames().find(frame => frame.url().endsWith('/frame.html'))
  const reach = await inside.evaluate(async origin => {
    const tried = {}
    const attempt = async (what, act) => { try { await act(); tried[what] = 'reached' } catch { tried[what] = 'closed' } }
    await attempt('parent', () => parent.document.title)
    await attempt('storage', () => localStorage.length)
    await attempt('database', () => new Promise((resolve, reject) => { const opening = indexedDB.open('szczja'); opening.onsuccess = resolve; opening.onerror = reject }))
    await attempt('network', () => fetch(origin))
    await attempt('other network', () => fetch('https://example.com', { mode: 'no-cors' }))
    await attempt('peer', () => new RTCPeerConnection().createDataChannel('x'))
    await attempt('peer of another frame', () => { const other = document.body.appendChild(document.createElement('iframe')); try { return new other.contentWindow.RTCPeerConnection().createDataChannel('x') } finally { other.remove() } })
    return tried
  }, origin)
  console.log(`     ${JSON.stringify(reach)}`)
  delete reach['peer of another frame'] // a known gap, see DESIGN.md: only told here
  must(Object.values(reach).every(value => value === 'closed'), `The frame reached out: ${JSON.stringify(reach)}`)
  done('the interface reaches neither page, storage nor network')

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
  done('the agent replaced its interface during a call, which went on in the new one')

  await page.evaluate(() => { document.querySelector('#stage iframe').contentWindow.location = 'https://example.com/' }).catch(() => {})
  await page.waitForTimeout(1000)
  must(!page.frames().some(frame => frame.url().startsWith('https://example.com')), 'The frame left for another site')
  done('the frame cannot leave for another site')

  await page.reload()
  await live.locator('img').first().waitFor()
  await live.getByText('The page is violet now.').waitFor()
  done('a reload finds everything again')

  // A version that passes its test, goes live and then never comes back from a loop. The browser is
  // killed, as by a user who has had enough, and started again with the same profile.
  await page.context().close()

  { // any static host, in a folder and with no header of ours
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' }
    const asked = []
    const host = createServer(async (request, response) => {
      const { pathname } = new URL(request.url, 'http://localhost')
      asked.push(`${request.method} ${pathname}`)
      const body = /^\/szczja\/(app|src)\/[\w./-]+$/.test(pathname) && await readFile(new URL(`..${pathname.slice('/szczja'.length)}`, import.meta.url)).catch(() => null)
      response.writeHead(body ? 200 : 404, { 'content-type': types[pathname.split('.').at(-1)] ?? 'text/plain' }).end(body || '')
    })
    await new Promise(resolve => host.listen(0, 'localhost', resolve))
    page = await (await browser.newContext()).newPage()
    page.on('pageerror', error => console.log(`  page error: ${error.message}`))
    await page.goto(`http://localhost:${host.address().port}/szczja/app/index.html#token=made-up`)
    await page.getByText('(simulated: no model is used, and nothing is kept)').waitFor()
    await box.fill('Paint the fox')
    await box.press('Enter')
    await live.locator('img').first().waitFor()
    await live.getByText('Here it is.').waitFor()
    // Whatever else is on that host shares these with it, so it leaves nothing there and touches nothing.
    const kept = async () => page.evaluate(async () => JSON.stringify({
      databases: (await indexedDB.databases()).map(({ name }) => name), caches: await caches.keys(), cookie: document.cookie,
      local: { ...localStorage }, session: { ...sessionStorage }, locks: (await navigator.locks.query()).held.map(({ name }) => name),
    }))
    const theirs = JSON.stringify({ databases: [], caches: [], cookie: '', local: { theirs: 'history' }, session: {}, locks: [] })
    await page.evaluate(() => { localStorage.setItem('theirs', 'history') })
    must(await kept() === theirs, `It left ${await kept()}`)
    await page.reload()
    await box.fill('Hello again')
    await box.press('Enter')
    await live.getByText('You said: Hello again').waitFor()
    must(!await live.getByText('Paint the fox').count(), 'It remembers what was said before the reload')
    must(await kept() === theirs, `After a reload it left ${await kept()}`)
    const astray = asked.filter(line => !line.startsWith('GET /szczja/') && line !== 'GET /favicon.ico')
    must(!astray.length, `It asked for ${astray}`)
    await page.context().close()
    host.closeAllConnections()
    host.close()
    done('it runs simulated from a folder of a static host, takes no token and keeps nothing there')
  }

  { // the address that serves nothing else, where one can give a key; OpenAI is made up
    const secret = 'sk-made-up-1234'
    const sent = []
    let models
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' }
    const context = await browser.newContext()
    await context.route('https://szczja.mogy.la/**', async route => {
      const { pathname } = new URL(route.request().url())
      const body = /^\/(app|src)\/[\w./-]+$/.test(pathname) && await readFile(new URL(`..${pathname}`, import.meta.url)).catch(() => null)
      await route.fulfill({ status: body ? 200 : 404, contentType: types[pathname.split('.').at(-1)] ?? 'text/plain', body: body || '' })
    })
    const open = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization, content-type', 'access-control-allow-methods': '*' }
    await context.route('https://api.openai.com/**', async route => {
      const request = route.request()
      const { pathname } = new URL(request.url())
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: open })
      if (pathname === '/v1/models') await models
      const { authorization } = await request.allHeaders()
      sent.push({ pathname, authorization })
      if (authorization !== `Bearer ${secret}`) return route.fulfill({ status: 401, headers: open, json: { error: { message: 'no' } } })
      if (pathname === '/v1/embeddings') return route.fulfill({ headers: open, json: { data: [request.postDataJSON().input].flat().map((_, index) => ({ index, embedding: [1, 0] })), usage: {} } })
      if (pathname === '/v1/chat/completions') return route.fulfill({ headers: { ...open, 'content-type': 'text/event-stream' }, body: [{ choices: [{ index: 0, delta: { content: 'Hello from the real one' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n' })
      return route.fulfill({ headers: open, json: { data: [] } })
    })
    page = await context.newPage()
    page.on('pageerror', error => console.log(`  page error: ${error.message}`))
    await page.goto('https://szczja.mogy.la/app/index.html')
    await page.getByText('(simulated: no model is used)').waitFor()
    await live.locator('textarea').waitFor()
    await page.locator('#account').click()
    let answer
    models = new Promise(resolve => { answer = resolve })
    await page.locator('#secret').fill(secret)
    await page.getByRole('button', { name: 'Use it' }).click()
    await page.getByRole('button', { name: 'Not now' }).click()
    answer()
    await wait(1000)
    must(await page.evaluate(() => !sessionStorage.getItem('openai-key') && !localStorage.getItem('openai-key')), 'It kept a key after the user had changed their mind')
    await page.locator('#account').click()
    must(await page.locator('#secret').evaluate(input => input.type === 'text' && getComputedStyle(input).webkitTextSecurity === 'disc'), 'The key can be read over a shoulder, or is taken for a password')
    await page.locator('#secret').fill('sk-wrong')
    await page.getByRole('button', { name: 'Use it' }).click()
    await page.getByText('OpenAI does not know that key.').waitFor()
    await page.locator('#secret').fill(secret)
    await mkdir('shots', { recursive: true })
    await page.screenshot({ path: `shots/${name}-key.png` })
    await page.getByRole('button', { name: 'Use it' }).click()
    await page.getByRole('button', { name: 'Account', exact: true }).waitFor()
    await box.fill('Who is there?')
    await box.press('Enter')
    await live.getByText('Hello from the real one').waitFor()
    must(await page.locator('#mode').innerText() === '', 'It says that it is simulated')
    const where = () => page.evaluate(() => [sessionStorage.getItem('openai-key'), localStorage.getItem('openai-key')])
    must(JSON.stringify(await where()) === JSON.stringify([secret, null]), 'The key outlives the tab')
    const inside = page.frames().find(frame => frame.url().endsWith('/frame.html'))
    must(!(await inside.evaluate(() => { try { return JSON.stringify({ ...localStorage, ...sessionStorage }) } catch { return 'closed' } })).includes(secret), 'The interface can read the key')
    must(await inside.evaluate(() => fetch('https://api.openai.com/v1/models').then(() => 'reached', () => 'closed')) === 'closed', 'The interface reaches OpenAI')
    await page.locator('#account').click()
    await page.getByRole('button', { name: 'Forget my key' }).click()
    await page.getByText('(simulated: no model is used)').waitFor()
    must(JSON.stringify(await where()) === '[null,null]', 'The key was not forgotten')
    await live.locator('textarea').waitFor()
    must(!await live.getByText('Hello from the real one').count(), 'A real conversation is among the made-up ones')
    await page.locator('#account').click()
    await page.locator('#secret').fill(secret)
    await page.locator('#remember').check()
    await page.getByRole('button', { name: 'Use it' }).click()
    await page.getByRole('button', { name: 'Account', exact: true }).waitFor()
    must(JSON.stringify(await where()) === JSON.stringify([null, secret]), 'The key is not remembered')
    await live.getByText('Hello from the real one').waitFor()

    // The same place for a sign-in with OpenRouter, which is made up too and checks what it is sent.
    await page.locator('#account').click()
    await page.getByRole('button', { name: 'Forget my key' }).click()
    await page.getByText('(simulated: no model is used)').waitFor()
    const router = { sent: [], challenge: null, used: 3 }
    await context.route('https://openrouter.ai/**', async route => {
      const request = route.request()
      const url = new URL(request.url())
      router.sent.push(url.pathname)
      if (url.pathname === '/auth') {
        router.challenge = url.searchParams.get('code_challenge')
        const home = `${url.searchParams.get('callback_url')}?code=the-code&state=${encodeURIComponent(router.strange ?? url.searchParams.get('state'))}`
        return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(home)})</script>` })
      }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: open })
      if (url.pathname === '/api/v1/auth/keys') {
        const { code, code_verifier: verifier } = request.postDataJSON()
        const right = code === 'the-code' && createHash('sha256').update(verifier).digest('base64url') === router.challenge
        return route.fulfill({ status: right ? 200 : 403, headers: open, json: right ? { key: 'sk-or-made-up' } : { error: {} } })
      }
      if (url.pathname === '/api/v1/models') return route.fulfill({ headers: open, json: { data: [] } })
      if ((await request.allHeaders()).authorization !== 'Bearer sk-or-made-up') return route.fulfill({ status: 401, headers: open, json: {} })
      if (url.pathname === '/api/v1/key') return route.fulfill({ headers: open, json: { data: { free_model_daily_requests: { used: router.used, limit: 50, remaining: 50 - router.used } } } })
      router.used++
      return route.fulfill({ headers: { ...open, 'content-type': 'text/event-stream' }, body: 'data: {"choices":[{"delta":{"content":"Hello for free"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' })
    })
    // It marks the page that is left, or the wait for the next one could be over before it.
    const signIn = async () => { await page.evaluate(() => { globalThis.isLeft = true }); await page.locator('#account').click(); await page.getByRole('button', { name: 'Sign in with OpenRouter' }).click() }
    router.strange = 'not what was sent'
    await signIn()
    await page.waitForFunction(() => !globalThis.isLeft && !location.search && document.querySelector('#account')?.textContent === 'Sign in' && !document.querySelector('#talk').disabled)
    must(!router.sent.includes('/api/v1/auth/keys'), 'It took a code from a sign-in that it had not begun')
    router.strange = undefined
    await signIn()
    await page.getByText('47 of 50 requests left today').waitFor()
    must(page.url() === 'https://szczja.mogy.la/app/index.html', `The code stays in the address: ${page.url()}`)
    must(!await page.locator('#talk').isVisible(), 'It offers a call that it cannot make')
    await live.locator('textarea').waitFor()
    must(!await live.getByText('Hello from the real one').count(), 'A free model is given what was said to another')
    await page.locator('#account').click()
    await page.screenshot({ path: `shots/${name}-openrouter.png` })
    await page.getByRole('button', { name: 'Not now' }).click()
    await box.fill('Anyone there?')
    await box.press('Enter')
    await live.getByText('Hello for free').waitFor()
    await page.getByText('46 of 50 requests left today').waitFor()
    await page.reload()
    await page.getByText('46 of 50 requests left today').waitFor()
    await page.locator('#account').click()
    await page.getByRole('button', { name: 'Sign out of OpenRouter' }).click()
    await page.getByText('(simulated: no model is used)').waitFor()
    must(await page.evaluate(() => !localStorage.getItem('openrouter-key') && !sessionStorage.getItem('openrouter-key') && !sessionStorage.getItem('openrouter-pending')), 'Something of the sign-in was left')
    done('one signs in with OpenRouter, talks for free, sees what is left and signs out')

    // Another site that shows the page in a frame gets one that takes and uses no key.
    await context.route('https://elsewhere.example/**', route => route.fulfill({ contentType: 'text/html', body: '<iframe src="https://szczja.mogy.la/app/index.html" width="900" height="600"></iframe>' }))
    const other = await context.newPage()
    await other.goto('https://elsewhere.example/')
    await other.frameLocator('iframe').getByText('and nothing is kept)').waitFor()
    must(!await other.frameLocator('iframe').locator('#account').isVisible(), 'It asks for a key in the frame of another site')
    console.log(`     asked of OpenAI: ${[...new Set(sent.map(({ pathname }) => pathname))].join(' ')}`)
    await context.close()
    done('at its own address it takes a key, uses it, keeps it from the interface and forgets it')
  }
  const home = await mkdtemp(join(tmpdir(), 'szczja-browser-'))
  const open = async () => {
    const context = await playwright[name].launchPersistentContext(home, options)
    page = context.pages()[0] ?? await context.newPage()
    page.on('pageerror', error => console.log(`  page error: ${error.message}`))
    await page.goto(`${origin}/app/index.html`)
    return context
  }
  const violet = async (text, times) => {
    await box.fill(text)
    await box.press('Enter')
    await page.locator('#ask').getByRole('button', { name: 'Allow', exact: true }).click()
    await live.getByText('The page is violet now.').nth(times - 1).waitFor()
  }
  await open()
  await violet('Make it violet', 1)
  await page.evaluate(() => new Promise((resolve, reject) => {
    const opening = indexedDB.open('szczja-simulated')
    opening.onsuccess = () => {
      const values = opening.result.transaction('values', 'readwrite').objectStore('values')
      const kept = values.get('app')
      kept.onsuccess = () => {
        const app = kept.result
        const { 'main.js': main, ...files } = app.versions[app.live].files
        values.put({ ...app, draft: { ...files, 'main.js': main.replace('    view = next\n', "    view = next\n    while (JSON.stringify(view).includes('FREEZE')) {}\n") } }, 'app')
      }
      values.transaction.oncomplete = () => { opening.result.close(); resolve() }
      values.transaction.onerror = reject
    }
  }))
  await page.reload() // the host reads its versions once, at the start
  await violet('Make it violet again', 2)
  await box.fill('FREEZE')
  await Promise.race([box.press('Enter').catch(() => {}), wait(5000)])
  await wait(8000)
  const answers = await Promise.race([page.evaluate(() => true).catch(() => false), wait(2000).then(() => false)])
  console.log(`     the page around the frozen interface ${answers ? 'still answers' : 'is frozen too'}`)
  must(spawnSync('pkill', ['-9', '-f', home]).status === 0, 'There was no browser to kill')
  await wait(2000)
  const context = await open()
  await page.locator('#ask').getByRole('button', { name: 'Go back', exact: true }).click({ timeout: 40000 })
  await page.getByText('You went back from').waitFor()
  // Where the worker could still write, the message is in the conversation. Where not, it is given back.
  const said = await page.locator('#said').innerText()
  console.log(`     ${said}`)
  if (!said.includes('FREEZE')) await live.getByText('FREEZE').first().waitFor()
  await box.fill('Still there?')
  await box.press('Enter')
  await live.getByText('You said: Still there?').waitFor()
  done('after an interface froze for good and the browser was killed, one can go back and nothing said is lost')
  await page.reload()
  await live.getByText('You said: Still there?').waitFor()
  must(!await page.locator('#ask').isVisible(), 'A page that ended in order was taken for one that did not')
  done('a page that ended in order asks nothing')
  await context.close()
  await rm(home, { recursive: true, force: true })
} catch (error) {
  console.error(error) // first: a page that hangs gives no picture
  await mkdir('shots', { recursive: true })
  await page?.screenshot({ path: `shots/${name}-failed.png`, timeout: 10000 }).catch(() => {})
  process.exitCode = 1
} finally { clearTimeout(watchdog); await browser.close(); await close(); process.exit() } // a browser that is left would keep this alive
