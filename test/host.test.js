// What needs a computer and not a page: the folder store and the companion.
import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { companion } from '../companion/handle.js'
import { serve } from '../companion/serve.js'
import { directoryStore } from '../src/host/node-store.js'
import { openRuntime, scripted } from '../src/index.js'
import { equal, fails, ok, test } from './harness.js'

async function inFolder(work) {
  const folder = await mkdtemp(join(tmpdir(), 'szczja-'))
  try { await work(folder) } finally { await rm(folder, { recursive: true, force: true }) }
}

test('a folder keeps values, bytes and a journal', () => inFolder(async folder => {
  const store = await directoryStore(folder)
  await store.set('../a', { b: 'é' })
  await store.set('bytes', Uint8Array.of(0, 1, 255))
  await store.append('log', { n: 1 })
  const next = await directoryStore(folder)
  equal(await next.get('../a'), { b: 'é' })
  equal([...await next.get('bytes')], [0, 1, 255])
  equal(await next.read('log'), [{ n: 1 }])
  equal(await next.get('nothing'), undefined)
}))

test('a journal can be read while it is written', () => inFolder(async folder => {
  const store = await directoryStore(folder)
  const all = Array.from({ length: 40 }, (_, n) => ({ n, text: 'x'.repeat(5000) }))
  let busy = true
  const writing = (async () => { for (const one of all) await store.append('log', one) })().finally(() => { busy = false })
  while (busy) { const seen = await store.read('log'); equal(seen, all.slice(0, seen.length)) }
  await writing
  equal(await store.read('log'), all)
}))

test('a line that a crash cut short is set aside, and a second writer is noticed', () => inFolder(async folder => {
  const store = await directoryStore(folder)
  await store.append('log', { n: 1 })
  const [file] = await readdir(folder)
  await appendFile(join(folder, file), '{"n":2')
  const next = await directoryStore(folder)
  equal(await next.read('log'), [{ n: 1 }])
  await next.append('log', { n: 3 })
  equal(await next.read('log'), [{ n: 1 }, { n: 3 }])
  await fails(store.append('log', { n: 4 }), 'busy')
}))

test('one process at a time, and the lock of a dead one is taken over', () => inFolder(async folder => {
  const store = await directoryStore(folder)
  const release = await store.lock('session')
  await fails(store.lock('session'), 'busy')
  const [file] = await readdir(folder)
  await writeFile(join(folder, file), '99999999')
  await (await store.lock('session'))()
  equal(await readdir(folder), [])
  await release()
}))

test('a session goes on from a folder', () => inFolder(async folder => {
  const open = async () => openRuntime({ store: await directoryStore(folder), models: { main: scripted().model('m') } })
  const runtime = await open()
  await runtime.agent('main', { model: 'main' })
  await runtime.send('main', 'hi')
  await runtime.idle('main')
  const before = runtime.view()
  await runtime.close()
  const again = await open()
  equal(again.view(), before)
  await again.close()
}))

test('the companion lends one request to its own page, and the key to nobody', async () => {
  const seen = []
  const origin = 'http://127.0.0.1:1'
  const handle = companion({
    origin, token: 't', upstreams: { ai: { origin: 'https://ai.example', headers: { authorization: 'key' }, allow: ['POST /v1/chat'] } },
    fetch: async (url, init) => { seen.push([url.href, init.headers.get('authorization'), init.headers.get('cookie')]); return new Response('fine', { headers: { 'content-type': 'text/plain', 'set-cookie': 'a=b' } }) },
  })
  const ask = (path, { headers, method = 'POST', at = origin } = {}) => handle(new Request(at + path, { method, headers: { origin, 'x-rig-token': 't', cookie: 'c=d', ...headers }, ...method === 'POST' && { body: '{}' } }))
  const answer = await ask('/x/ai/v1/chat')
  equal([answer.status, await answer.text(), answer.headers.get('set-cookie')], [200, 'fine', null])
  for (const [path, options] of [
    ['/x/ai/v1/files'], ['/x/ai/v1/chat?x=1'], ['/x/other/v1/chat'], ['/x/ai/v1/chat', { method: 'GET' }], ['/x/ai/v1/../v1/files'], ['/x/ai//v1/chat'],
    ['/x/ai/v1/chat', { headers: { 'x-rig-token': 'u' } }], ['/x/ai/v1/chat', { headers: { origin: 'null' } }], ['/x/ai/v1/chat', { headers: { origin: 'https://evil.example' } }],
    ['/x/ai/v1/chat', { at: 'http://evil.example' }],
  ]) ok([403, 421].includes((await ask(path, options)).status), `${path} ${JSON.stringify(options)} was let through`)
  equal(seen, [['https://ai.example/v1/chat', 'key', null]])
})

test('the server gives the application and nothing else of the folder', async () => {
  const { origin, stage, close } = await serve()
  try {
    ok((await (await fetch(`${origin}/`)).text()).includes('<title>szczja</title>'))
    const policy = async path => (await fetch(origin + path)).headers.get('content-security-policy')
    ok((await policy('/app/frame.html')).startsWith('sandbox allow-scripts'), 'another site could run code here')
    ok((await policy('/app/frame.html')).endsWith(`frame-ancestors ${origin}`))
    const { port } = new URL(origin)
    const at = (host, path) => new Promise((resolve, reject) => { get({ host: '127.0.0.1', port, path, headers: { host } }, answer => { answer.resume(); resolve(answer.statusCode) }).on('error', reject) })
    equal([await at(new URL(stage).host, '/app/frame.html'), await at(new URL(stage).host, '/app/index.html'), await at(new URL(stage).host, '/src/index.js'), await at('evil.example', '/app/frame.html')], [200, 421, 421, 421], 'the second address gives more than the frame')
    ok((await policy('/app/worker.js')).includes("connect-src 'self' wss://api.openai.com"), 'the worker, which has the token, may talk to anyone')
    equal(await policy('/app/index.html'), `frame-ancestors 'none'; frame-src ${stage}`)
    equal((await fetch(`${origin}/src/index.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8')
    for (const path of ['/package.json', '/.git/config', '/app/%2e%2e/package.json', '/companion/serve.js', '/app/nothing.js']) equal((await fetch(origin + path)).status, 404, path)
  } finally { await close() }
})
