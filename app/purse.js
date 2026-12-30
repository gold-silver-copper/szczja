/** What a request counts for, roughly by its price. Any other is worth one. */
const WEIGHT = { '/v1/models': 0, '/v1/embeddings': 0.1, '/v1/images/generations': 10, '/v1/images/edits': 10, '/v1/realtime/client_secrets': 10 }
export const ROUND = 100

/**
 * A `fetch` for the user's own key. An interface that an agent changed can send messages in the user's
 * name, and each costs money. So after every ROUND it asks `allow()`, which is the page's and no
 * interface's, and after a no nothing is sent any more until the application is started again. What a
 * provider says goes on without the key, should it repeat it in a refusal or in the middle of a stream.
 */
export function purse({ fetch, key, allow }) {
  let left = ROUND
  let asking = null
  let isOver = false
  return async (url, init) => {
    init?.signal?.throwIfAborted()
    const weight = WEIGHT[new URL(url).pathname] ?? 1
    while (weight && left < weight && !isOver) {
      asking ??= Promise.resolve(allow()).then(yes => { if (yes === true) left += ROUND; else isOver = true }, () => { isOver = true }).finally(() => { asking = null })
      await asking
    }
    if (weight && isOver) throw new Error('You allowed no more requests to OpenAI. Reload the page to go on.')
    init?.signal?.throwIfAborted()
    left -= weight
    const response = await fetch(url, init)
    if (response.ok) {
      if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) return response
      return new Response(response.body.pipeThrough(new TextDecoderStream()).pipeThrough(byLine(line => line.replaceAll(key, '(the key)'))).pipeThrough(new TextEncoderStream()), response)
    }
    const said = (await response.text()).replaceAll(key, '(the key)').replace(/\bsk-[\w*.-]{6,}/g, '(the key)')
    const headers = new Headers({ 'content-type': response.headers.get('content-type') ?? 'text/plain' })
    if (response.headers.has('retry-after')) headers.set('retry-after', response.headers.get('retry-after'))
    return new Response(said, { status: response.status, headers })
  }
}

/** Changes a stream of text line by line, so that nothing is missed that comes in two pieces. */
function byLine(change) {
  let rest = ''
  return new TransformStream({
    transform(text, out) {
      const at = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1
      if (!at) { rest += text; return }
      out.enqueue(change(rest + text.slice(0, at)))
      rest = text.slice(at)
    },
    flush(out) { if (rest) out.enqueue(change(rest)) },
  })
}
