import { authorized, bearer, openai } from '../src/index.js'
import { purse } from './purse.js'

const HOME = 'https://openrouter.ai'
const ANY = 'openrouter/free'
const soon = () => AbortSignal.timeout(10_000)
/** Which free models to ask first, by what they were good at when this was written. */
const PREFER = [/\/glm/, /nemotron.*ultra/, /intellect/, /gemma.*31b/]

/** Which models to ask, in order: the best two free ones that use tools, then whichever free one is there. */
export function choose(list) {
  const isFree = ({ id, pricing, supported_parameters: can }) => /^[^~].*:free$/.test(id) && Number(pricing?.prompt) === 0 && Number(pricing?.completion) === 0 && can?.includes('tools')
  const free = list.filter(isFree).map(({ id }) => id)
  const best = PREFER.flatMap(like => free.find(id => like.test(id)) ?? [])
  return [...new Set(best)].slice(0, 2).concat(ANY)
}

/** Changes the code with which the user came back from the sign-in for a key of theirs. */
export async function exchange({ fetch, code, verifier }) {
  const answer = await fetch(`${HOME}/api/v1/auth/keys`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: soon(),
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
  })
  const { key } = await answer.json().catch(() => ({}))
  if (!answer.ok || typeof key !== 'string') throw new Error(`OpenRouter did not complete the sign-in (${answer.status}). Try it again.`)
  return key
}

/**
 * A chat model that costs nothing, for a user who signed in with OpenRouter. `left({ remaining, limit })`
 * is told at the start and after each request how many the user has for today.
 */
export async function freeChat({ fetch, key, left = () => {} }) {
  // It asks for no money, but a key is kept out of what is said here too.
  const send = purse({ key, fetch: authorized(fetch, HOME, bearer(key)), allow: () => true })
  let timer
  // OpenRouter counts late, so what was asked since is counted here. It begins anew each day, by the clock of UTC.
  let used = 0
  let limit
  let day
  const tell = () => { if (limit !== undefined) left({ limit, remaining: Math.max(0, limit - used) }) }
  const today = () => { const now = new Date().toISOString().slice(0, 10); if (now !== day) [day, used] = [now, 0] }
  const count = async () => {
    const answer = await send(`${HOME}/api/v1/key`, { signal: soon() }).catch(() => null) // it is only a count
    if (answer?.status === 401) throw new Error('OpenRouter does not know this sign-in any more. Sign out under "Account", then sign in again.')
    const { data } = await answer?.json().catch(() => ({})) ?? {}
    const known = data?.free_model_daily_requests
    today()
    if (known) { limit = known.limit; used = Math.max(used, known.used); tell() }
  }
  const counted = async (...request) => {
    today()
    used++
    tell()
    try { return await send(...request) } finally { clearTimeout(timer); timer = setTimeout(() => count().catch(() => {}), 1500) }
  }
  await count()
  const list = await fetch(`${HOME}/api/v1/models`, { signal: soon() }).then(answer => answer.json()).catch(() => null)
  const models = choose(list?.data ?? [])
  const model = openai({ id: 'openrouter', base: `${HOME}/api/v1/`, fetch: counted }).model(models[0])
  return { ...model, ops: { chat: (request, context) => model.ops.chat({ ...request, extra: { ...request.extra, models } }, context) } }
}
