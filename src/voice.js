import { RigError } from './errors.js'
import { Player } from './player.js'
import { systemClock } from './clock.js'
import { outlet } from './outlet.js'

/**
 * The rules of a voice call, with no I/O and no clock of its own. It is stepped with facts a wire
 * decoded and with what the application asks, and gives back frames to send and events to tell.
 * `laws.js` says what holds of the events whatever comes in.
 *
 * Three facts are kept apart for each reply: what was made, what arrived and what was heard. When
 * the person speaks over a reply, the provider is told to forget what they did not hear.
 */
export class VoiceCore {
  #wire; #player; #setup
  #ready = false
  #over = false
  #speaking = false
  /** A reply is wanted, and nothing asked the provider for it yet. */
  #owed = false
  /** The provider was asked for a reply that has not begun. */
  #asked = false
  /** { n, key, end: null or how it ended, cut: null or the ms that were heard, bytes, items, calls, text, settled } */
  #replies = []
  #frames = []
  #events = []

  constructor({ wire, player, setup }) {
    this.#wire = wire
    this.#player = player
    this.#setup = setup
  }

  /** Whether requests are taken. */
  get open() { return this.#ready && !this.#over }

  #tell(type, fields) { this.#events.push({ type, ...fields }) }
  #flush() {
    this.#settle()
    const out = { frames: this.#over ? [] : this.#frames, events: this.#events }
    this.#frames = []
    this.#events = []
    return out
  }
  #ms(bytes) { return this.#wire.output.ms(bytes) }

  /** The link is open. A wire that is greeted first sets up later. */
  opened() {
    if (!this.#wire.greets) this.#frames.push(...this.#wire.setup(this.#setup))
    return this.#flush()
  }

  /** A frame of the provider. */
  frame(data) {
    let facts
    try { facts = this.#wire.decode(data) } catch (error) { facts = [{ type: 'error', message: `A frame could not be read: ${error.message}` }] }
    for (const fact of facts) if (!this.#over) this.#take(fact)
    return this.#flush()
  }

  #take(fact) {
    if (fact.type === 'hello') return void this.#frames.push(...this.#wire.setup(this.#setup))
    if (fact.type === 'error') {
      if (fact.about === 'ask') this.#asked = false // or a refusal would silence the call for good
      if (fact.busy) { // the provider began a reply of its own first: ask again after it
        this.#owed = true
        return this.#ask()
      }
      this.#tell('error', { message: fact.message, code: fact.code })
      if (fact.fatal) this.#end(fact.message)
      return
    }
    if (fact.type === 'ready') {
      if (!this.#ready) this.#tell('ready')
      this.#ready = true
      return
    }
    if (!this.#ready) return
    const reply = this.#replies.find(({ key }) => key === fact.key)
    switch (fact.type) {
      case 'person.started':
        if (!this.#speaking) this.#tell('person.started', { item: fact.item })
        this.#speaking = true
        // The provider stops the reply it is making. What it had finished may still be playing here.
        for (const reply of this.#replies) if (this.#unheard(reply)) this.#cut(reply)
        break
      case 'person.stopped':
        this.#speaking = false
        if (this.#wire.answers(this.#setup)) this.#owed = false // its own answer covers what was owed
        this.#tell('person.stopped')
        this.#ask()
        break
      case 'heard':
        this.#tell('heard', { item: fact.item, text: fact.text, done: fact.done })
        break
      case 'reply.started': {
        if (reply) break
        const n = this.#replies.push({ n: this.#replies.length + 1, key: fact.key, end: null, cut: null, bytes: 0, items: [], calls: new Map(), text: '', settled: false })
        // What came to be owed after the request for this reply is not answered by it.
        if (this.#asked) this.#asked = false
        else this.#owed = false
        this.#tell('reply.started', { reply: n })
        break
      }
      case 'audio': {
        if (!reply || reply.end) break
        let item = reply.items.find(({ id }) => id === fact.item)
        if (!item) reply.items.push(item = { id: fact.item, at: reply.bytes, bytes: 0 })
        const at = this.#ms(reply.bytes)
        reply.bytes += fact.bytes.length
        item.bytes += fact.bytes.length
        if (reply.cut !== null) break // nobody hears it, and the provider must be told so
        const ms = this.#ms(reply.bytes) - at
        this.#player.play({ reply: reply.n, at, ms, data: fact.bytes, format: this.#wire.output })
        this.#tell('audio', { reply: reply.n, at, ms })
        break
      }
      case 'said':
        if (!reply || reply.settled) break
        reply.text = fact.done ? fact.text : reply.text + fact.text
        this.#tell('said', { reply: reply.n, text: fact.text, done: fact.done })
        break
      case 'call':
        // Told once its reply ended in order: until then the person may take back what they asked.
        if (reply && !reply.end && !reply.calls.has(fact.id)) reply.calls.set(fact.id, { name: fact.name, args: fact.args })
        break
      case 'reply.ended': {
        if (!reply || reply.end) break
        if (fact.status === 'cancelled' && reply.cut === null) this.#cut(reply)
        reply.end = reply.cut === null ? fact.status : 'cut'
        if (reply.cut !== null) this.#forget(reply) // the provider refuses it while it still writes the item
        this.#tell('reply.ended', { reply: reply.n, status: reply.end, ...fact.why && { why: fact.why } })
        if (reply.end !== 'completed') reply.calls.clear()
        for (const [call, { name, args }] of reply.calls) this.#tell('call', { reply: reply.n, call, name, args })
        if (fact.usage) this.#tell('usage', { usage: fact.usage })
        this.#ask()
        break
      }
      case 'truncated': this.#tell('truncated', { item: fact.item, ms: fact.ms }); break
      case 'ended': this.#end(fact.why)
    }
  }

  /** Whether the person has not heard all there is of it. One they heard to its end is never cut. */
  #unheard(reply) {
    return reply.cut === null && (!reply.end || this.#player.heard(reply.n) < this.#ms(reply.bytes) - 1) // clocks add up with an error
  }

  #cut(reply) {
    const of = this.#ms(reply.bytes)
    reply.cut = Math.floor(Math.min(this.#player.stop(reply.n), of))
    this.#tell('reply.cut', { reply: reply.n, ms: reply.cut, of })
    if (reply.end) this.#forget(reply)
  }

  /** Has the provider forget what was not heard. */
  #forget({ items, cut }) {
    for (const { id, at, bytes } of items) {
      const start = this.#ms(at)
      if (start + this.#ms(bytes) > cut) this.#frames.push(this.#wire.truncate(id, Math.max(0, Math.floor(cut - start))))
    }
  }

  #ask() {
    if (!this.#owed || this.#asked || this.#speaking || !this.open || this.#replies.some(({ end }) => !end)) return
    this.#owed = false
    this.#asked = true
    this.#frames.push(this.#wire.ask())
  }

  /** Tells each reply's outcome once: when it was heard to its end, or was cut. */
  #settle() {
    for (const reply of this.#replies) {
      const { n, text, end, cut, bytes } = reply
      if (reply.settled || !end || this.#unheard(reply)) continue
      reply.settled = true
      const of = this.#ms(bytes)
      this.#tell('reply.settled', { reply: n, text, status: cut === null ? end : 'cut', heard: cut ?? Math.min(of, this.#player.heard(n)), of })
    }
  }

  #end(why) {
    if (this.#over) return
    this.#over = true
    for (const reply of this.#replies) {
      if (this.#unheard(reply)) this.#cut(reply)
      this.#take({ type: 'reply.ended', key: reply.key, status: 'cancelled', why: 'the session ended' })
    }
    this.#settle()
    this.#tell('ended', { why })
  }

  #must() { if (!this.open) throw new RigError('not-open', this.#over ? 'The session is over' : 'The session is not ready') }

  // --- what the application asks

  /** Notices what was played meanwhile. Microphone sound does it too. */
  tick() { return this.#flush() }

  mic(bytes) {
    if (this.open) this.#frames.push(this.#wire.audio(bytes))
    return this.#flush()
  }

  /** Text from the person, answered once nobody speaks. */
  say(text) {
    this.#must()
    this.#frames.push(this.#wire.text(text))
    this.#owed = true
    this.#ask()
    return this.#flush()
  }

  /** Stops what is playing, as a button does. */
  interrupt() {
    this.#must()
    for (const reply of this.#replies) if (this.#unheard(reply)) {
      if (!reply.end) this.#frames.push(this.#wire.cancel(reply.key))
      this.#cut(reply)
    }
    return this.#flush()
  }

  /** The result of a call that was told. The model goes on once every call of that reply has one. */
  answer(n, call, output) {
    this.#must()
    const reply = this.#replies[n - 1]
    if (!reply?.end || !reply.calls.delete(call)) throw new RigError('call', `No open call ${call} in reply ${n}`)
    this.#frames.push(this.#wire.result(call, output))
    if (!reply.calls.size) this.#owed = true
    this.#ask()
    return this.#flush()
  }

  /** The link closed, or the application hung up. */
  end(why) {
    this.#end(why)
    return this.#flush()
  }
}

/** Sound waiting to be sent past this is late already, so newer sound is dropped instead of queued. */
const BACKLOG = 256 * 1024

/**
 * What a provider's `voice` operation returns: a live call in which `wire` speaks its dialect over
 * `link`. Sound goes in with `mic` while events come out of `listen`, held until someone does.
 *
 *   ready    resolves when the call can be spoken to, rejects if it ends before
 *   closed   resolves with why the call ended
 */
export function openVoice({ wire, link, setup, player, clock = systemClock, signal }) {
  const core = new VoiceCore({ wire, setup, player: player ?? new Player(clock.now) })
  const { tell, listen } = outlet({ hold: true })
  const ready = Promise.withResolvers()
  const closed = Promise.withResolvers()
  ready.promise.catch(() => {})

  const step = name => (...args) => {
    const { frames, events } = core[name](...args)
    for (const frame of frames) link.send(frame)
    for (const { type, why } of events) {
      if (type === 'ready') ready.resolve()
      if (type !== 'ended') continue
      ready.reject(new RigError('link', why))
      link.close()
      closed.resolve(why)
    }
    tell(...events) // all at once, or what a listener causes would come in between
  }
  const [frame, end, mic, tick] = ['frame', 'end', 'mic', 'tick'].map(step)
  const session = {
    ready: ready.promise, closed: closed.promise, listen, tick,
    /** Pieces of sound that were not sent. */
    dropped: 0,
    mic(bytes) {
      if (core.open && link.backlog() <= BACKLOG) return mic(bytes)
      session.dropped++
      tick()
    },
    say: step('say'), interrupt: step('interrupt'), answer: step('answer'),
    close: (why = 'hung up') => end(why),
  }
  signal?.addEventListener('abort', () => session.close(signal.reason?.message), { once: true })
  step('opened')()
  link.listen(({ type, data, why }) => { if (type === 'frame') frame(data); else end(why) })
  return session
}
