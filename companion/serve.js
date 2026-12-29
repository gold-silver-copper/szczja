#!/usr/bin/env node
// Serves the application on this computer and lends it the keys in the environment.
// Runs in Node, Bun and Deno:  OPENAI_API_KEY=... node companion/serve.js [port]
import { createServer } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { ANTHROPIC, companion, OPENAI } from './handle.js'

const ROOT = await realpath(fileURLToPath(new URL('..', import.meta.url)))
/**
 * What only a header can say: who may show a page, that an interface is contained however it is
 * opened, and what the worker, which has the token, may talk to.
 */
const policy = (path, origin, stage) => ({
  '/app/index.html': `frame-ancestors 'none'; frame-src ${stage}`,
  '/app/frame.html': `sandbox allow-scripts allow-forms; frame-ancestors ${origin}`,
  '/app/worker.js': "default-src 'none'; script-src 'self'; connect-src 'self' wss://api.openai.com",
})[path] ?? "frame-ancestors 'none'"
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

/** Files the application is made of. Everything else in the folder is not served. */
export async function files(path, origin, stage) {
  if (path === '/') return new Response(null, { status: 302, headers: { location: '/app/index.html' } })
  if (!/^\/(app|src|test)\/[\w./-]+$/.test(path) || path.includes('..')) return
  const file = await realpath(join(ROOT, path)).catch(() => null)
  if (!file?.startsWith(ROOT + sep)) return
  const body = await readFile(file).catch(() => null)
  return body && new Response(body, { headers: { 'content-type': `${TYPES[extname(file)] ?? 'application/octet-stream'}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': policy(path, origin, stage) } })
}

/** Serves on 127.0.0.1 alone. Port 0 picks a free one. */
export async function serve({ port = 0, token = crypto.randomUUID(), upstreams = {}, fetch } = {}) {
  let handle
  const server = createServer(async (request, response) => {
    const gone = new AbortController()
    response.on('close', () => gone.abort())
    try {
      const answer = await handle(new Request(`http://${request.headers.host}${request.url}`, {
        method: request.method, headers: Object.entries(request.headers).filter(([, value]) => typeof value === 'string'), signal: gone.signal,
        ...!['GET', 'HEAD'].includes(request.method) && { body: Readable.toWeb(request), duplex: 'half' },
      }))
      response.writeHead(answer.status, Object.fromEntries(answer.headers))
      if (answer.body) await pipeline(Readable.fromWeb(answer.body), response)
      else response.end()
    } catch { if (!response.headersSent) response.writeHead(400); response.end() }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const stage = `http://localhost:${server.address().port}`
  handle = companion({ origin, stage, token, upstreams, files: path => files(path, origin, stage), fetch })
  return { origin, stage, token, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }) }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  const { OPENAI_API_KEY, ANTHROPIC_API_KEY } = process.env
  const { origin, token } = await serve({
    port: Number(process.argv[2]) || 7447,
    upstreams: { ...OPENAI_API_KEY && { openai: OPENAI(OPENAI_API_KEY) }, ...ANTHROPIC_API_KEY && { anthropic: ANTHROPIC(ANTHROPIC_API_KEY) } },
  })
  console.log(OPENAI_API_KEY ? `${origin}/app/index.html#token=${token}` : `${origin}/app/index.html  (simulated: there is no OPENAI_API_KEY)`)
}
