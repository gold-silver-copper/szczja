/** What the program on main makes of a session that the new one opened, and whether a copy brings it back. Folders on a real disk. */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRuntime as marked } from '../src/agent/runtime.js'
import { directoryStore } from '../src/host/node-store.js'
import { scripted } from '../src/index.js'
import { openRuntime as before } from './before/runtime.js'
import { openRuntime as unmarked } from './unmarked/runtime.js'

const root = mkdtempSync(join(tmpdir(), 'down-'))
const must = (holds, why) => { if (!holds) { console.log(`DOWN FAIL ${why}`); process.exitCode = 1 } else console.log(`DOWN ok   ${why}`) }
const bytes = folder => JSON.stringify(readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name), 'base64')]))
const start = async (open, folder) => open({ store: await directoryStore(folder), models: { m: scripted({ chat: () => 'yes' }).model('m') } })
const said = runtime => JSON.stringify(runtime.messages('a'))
const say = async (runtime, text) => { await runtime.send('a', text); await runtime.idle('a') }
for (const [name, open] of Object.entries({ unmarked, marked })) {
  const [live, copy] = [join(root, name), join(root, `${name}-copy`)]
  let one = await start(before, live)
  await one.agent('a', { model: 'm' })
  await say(one, 'from the old program')
  const old = said(one)
  await one.close()
  cpSync(live, copy, { recursive: true })

  one = await start(open, live)
  must(said(one) === old, `${name}: the new program shows all of the old session`)
  await say(one, 'from the new program')
  await one.agent('a', { model: 'm' }) // as the application does at each start
  const all = said(one)
  await one.close()

  const disk = bytes(live)
  let back
  try { back = await start(before, live) } catch (error) { console.log(`DOWN      ${name}: the old program says: ${error.code}: ${error.message}`) }
  if (name === 'marked') {
    must(!back, 'marked: the old program refuses it')
    must(bytes(live) === disk, 'marked: and changes nothing by that')
    one = await start(open, live); must(said(one) === all, 'marked: the new program still has all of it'); await one.close()
  } else {
    console.log(`DOWN      unmarked: the old program ${back ? `opens it and ${said(back).includes('from the new program') ? 'shows all' : 'does not show what is new'}` : 'refuses it'}`)
    if (back) {
      await say(back, 'and the old one again'); await back.close()
      try { one = await start(open, live); console.log('DOWN      unmarked: then the new program opens it'); await one.close() } catch (error) { console.log(`DOWN      unmarked: then the new program refuses it: ${error.message}`) }
    }
  }
  rmSync(live, { recursive: true }); cpSync(copy, live, { recursive: true })
  one = await start(before, live); must(said(one) === old, `${name}: the copy put back opens in the old program as it was`)
  await say(one, 'and it goes on'); await one.close()
  one = await start(open, live); must(said(one).includes('and it goes on'), `${name}: and can be opened by the new one again`); await one.close()
}
// Only opened, nothing said.
const seen = join(root, 'seen')
let one = await start(before, seen); await one.agent('a', { model: 'm' }); await one.close()
one = await start(marked, seen); await one.close()
let refused = false
try { await start(before, seen) } catch { refused = true }
must(refused, 'marked: to open it once is enough for the old program to refuse it')
rmSync(root, { recursive: true, force: true })
process.exit()
