import { RigError } from './errors.js'

/**
 * A `fetch` that carries a credential, and only to `origin`. This is the one place a key is held:
 * give the result to a provider, and keep it out of anything that can be edited at run time.
 */
export function authorized(fetch, origin, headers) {
  const home = new URL(origin).origin
  return async (input, init = {}) => {
    const url = new URL(input)
    if (url.origin !== home) throw new RigError('origin', `This credential is for ${home}, not ${url.origin}`)
    const all = new Headers(init.headers)
    for (const [name, value] of Object.entries(typeof headers === 'function' ? await headers() : headers)) all.set(name, value)
    // A redirect could carry the credential elsewhere.
    return fetch(url, { ...init, headers: all, redirect: 'error' })
  }
}

export const bearer = key => ({ authorization: `Bearer ${key}` })

/** Sends JSON or a form and returns the response, or throws the provider's own words. */
export async function post(fetch, url, body, { signal, headers = {} } = {}) {
  const form = body instanceof FormData
  const response = await fetch(url, {
    method: 'POST', signal,
    headers: { ...!form && { 'content-type': 'application/json' }, ...headers },
    body: form ? body : JSON.stringify(body),
  })
  if (response.ok) return response
  const said = await response.text().catch(() => '')
  let error
  try { const value = JSON.parse(said); error = value.error ?? value } catch {}
  const wait = Number(response.headers.get('retry-after'))
  throw new RigError('provider', (typeof error === 'string' ? error : error?.message) || said.slice(0, 500) || `The provider answered ${response.status}`, {
    status: response.status,
    ...wait > 0 && { retryAfter: wait * 1000 },
  })
}

/** Whether sending the same request again can help. */
export const worthRetrying = error => [408, 409, 429, 500, 502, 503, 504, 529].includes(error?.status)
