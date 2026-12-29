// BROWSER=chromium|firefox|webkit node test/frozen.mjs
// Freezes the interface, then the whole page, for four seconds each, and says what went on.
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import * as playwright from 'playwright'
import { serve } from '../companion/serve.js'

const FREEZE_MS = 4000
const name = process.env.BROWSER ?? 'chromium'
const watchdog = setTimeout(() => { console.error('Stuck'); process.exit(1) }, 100000)

/** Sends every short text frame back. */
const echo = createServer()
echo.on('upgrade', ({ headers }, socket) => {
  const accept = createHash('sha1').update(`${headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  socket.on('error', () => {})
  let held = Buffer.alloc(0)
  socket.on('data', data => {
    held = Buffer.concat([held, data])
    while (held.length >= 6 && held.length >= 6 + (held[1] & 127)) {
      const size = held[1] & 127
      const text = held.subarray(6, 6 + size).map((byte, at) => byte ^ held[2 + at % 4])
      if ((held[0] & 15) === 1) socket.write(Buffer.concat([Buffer.of(0x81, size), text]))
      held = held.subarray(6 + size)
    }
  })
})
await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve))

const { origin, close } = await serve()
const browser = await playwright[name].launch({
  chromium: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] },
  firefox: { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'permissions.default.microphone': 1, 'media.autoplay.default': 0 } },
}[name])
try {
  const page = await browser.newPage()
  page.on('console', message => console.log(`  ${message.text()}`))
  page.on('pageerror', error => console.log(`  page error: ${error.message}`))
  await page.goto(`${origin}/test/frozen.html`)
  await page.locator('button').click()
  await page.waitForFunction(() => globalThis.experiment)
  const result = await page.evaluate(([socket, ms]) => globalThis.experiment(socket, ms), [`ws://127.0.0.1:${echo.address().port}`, FREEZE_MS])
  console.log(`longest wait in ms, while each was frozen for ${FREEZE_MS} ms in ${name} ${browser.version()}`)
  console.table({ 'interface frozen': result.interface, 'page frozen': result.page })
  console.log(JSON.stringify({ call: result.call, why: result.why }))
  const must = (holds, why) => { if (!holds) throw new Error(why) }
  must(result.page.page > FREEZE_MS * 0.9, 'The page was not frozen, so nothing was shown')
  for (const frozen of ['interface', 'page']) for (const probe of ['timer', 'journal', 'call']) must(result[frozen][probe] < 1000, `${probe} waited ${result[frozen][probe]} ms while the ${frozen} was frozen`)
  must(!result.call.laws.length && result.call.cut, `The call did not go on in order: ${JSON.stringify(result.call)}`)
  console.log('ok   timers, the journal and a call go on while the page is frozen')
} catch (error) { console.error(error); process.exitCode = 1 } finally { clearTimeout(watchdog); await browser.close(); await close(); echo.closeAllConnections(); echo.close() }
