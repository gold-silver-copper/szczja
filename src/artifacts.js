import { sha256, sniff } from './bytes.js'
import { RigError } from './errors.js'

const MEDIA = /^[a-z]+\/[a-z0-9.+-]+(;[a-z0-9=._ -]+)?$/i

/**
 * Typed bytes outside the conversation. A message holds only the reference:
 * `{ id, media, size, name?, from? }`, where `id` is the hash of the bytes and `from` the ids of
 * what it was made from. Equal bytes are stored once, and a journal stays small.
 */
export class Artifacts {
  #store
  constructor(store) { this.#store = store }

  async put(data, { media, name, from } = {}) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    const type = sniff(bytes) ?? media ?? 'application/octet-stream'
    if (!MEDIA.test(type)) throw new RigError('media', `Not a media type: ${type}`)
    const id = `sha256-${await sha256(bytes)}`
    await this.#store.set(`artifact:${id}`, bytes)
    return { id, media: type, size: bytes.length, ...name && { name }, ...from?.length && { from } }
  }

  async bytes({ id }) {
    const bytes = await this.#store.get(`artifact:${id}`)
    if (!bytes) throw new RigError('missing', `There is no artifact ${id}`)
    return bytes
  }
}
