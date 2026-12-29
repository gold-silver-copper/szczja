/**
 * The one privileged part, and an optional one. It holds keys and lends a page single requests, never
 * the keys. It is a function from `Request` to `Response`, so any runtime can serve it.
 *
 *   upstreams: { openai: { origin, headers, allow: ['POST /v1/chat/completions', ...] } }
 *   GET /...                        what `files(path)` returns
 *   POST /x/<upstream>/<path>       one allowed request, with the credential added
 *
 * `stage` is a second origin that gives `/app/frame.html` and nothing else. To a browser it is another
 * site, so it may run the interface in a process of its own.
 *
 * A caller needs the token and must be a page of `origin`. The token reaches the page in the fragment
 * of its address, which no server and no log sees. An interface in its sandboxed frame has the origin
 * `null` and is refused. Another program of the same user could still read the token.
 */
const LIMIT = 32 * 1024 * 1024
const PASSED = ['content-type', 'accept', 'anthropic-version']

export function companion({ origin, stage, token, upstreams, files = async () => undefined, fetch = globalThis.fetch }) {
  const no = (status, message) => Response.json({ error: { message } }, { status })
  return async request => {
    const url = new URL(request.url)
    const framed = url.origin === stage && request.method === 'GET' && url.pathname === '/app/frame.html'
    if (url.origin !== origin && !framed) return no(421, 'This address is not served here') // a name someone pointed at this machine
    if (!url.pathname.startsWith('/x/')) {
      if (request.method !== 'GET') return no(405, 'Only GET')
      return await files(decodeURIComponent(url.pathname)) ?? no(404, 'There is no such file')
    }
    if (request.headers.get('origin') !== origin || request.headers.get('x-rig-token') !== token) return no(403, 'Not allowed')
    const [, , name, ...rest] = url.pathname.split('/')
    const upstream = Object.hasOwn(upstreams, name) && upstreams[name]
    const path = `/${rest.join('/')}`
    if (!upstream || url.search || !upstream.allow.includes(`${request.method} ${path}`)) return no(403, `${request.method} ${path} is not allowed`)
    if (Number(request.headers.get('content-length')) > LIMIT) return no(413, 'That is too large')
    const body = await request.arrayBuffer()
    if (body.byteLength > LIMIT) return no(413, 'That is too large')
    const headers = new Headers(upstream.headers)
    for (const header of PASSED) if (request.headers.has(header)) headers.set(header, request.headers.get(header))
    let answer
    try { answer = await fetch(new URL(path, upstream.origin), { method: request.method, headers, body, redirect: 'error', signal: request.signal }) } catch { return no(502, `${name} could not be reached`) }
    const kept = new Headers({ 'cache-control': 'no-store' })
    for (const header of ['content-type', 'retry-after']) if (answer.headers.has(header)) kept.set(header, answer.headers.get(header))
    return new Response(answer.body, { status: answer.status, headers: kept })
  }
}

export const OPENAI = key => ({
  origin: 'https://api.openai.com',
  headers: { authorization: `Bearer ${key}` },
  allow: ['chat/completions', 'images/generations', 'images/edits', 'embeddings', 'audio/speech', 'audio/transcriptions', 'realtime/client_secrets'].map(path => `POST /v1/${path}`),
})
export const ANTHROPIC = key => ({ origin: 'https://api.anthropic.com', headers: { 'x-api-key': key }, allow: ['POST /v1/messages'] })
