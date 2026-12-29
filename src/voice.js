import { RigError } from './errors.js'
import { Player } from './player.js'
import { systemClock } from './clock.js'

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
    const out = { frames: this.#frames, events: this.#events }
    this.#frames = []
    this.#events = []
    return out
  }
  #ms(bytes) { return this.#wire.output.ms(bytes) }
  #reply(key) { return this.#replies.find(reply => reply.key === key) }

  /** The link is open. A wire that is greeted first sets up later. */
  opened() {
    if (!this.#wire.greets) this.#frames.push(...this.#wire.setup(this.#setup))
    return this.#flush()
  }

  /** A frame of the provider. */
  frame(data) {
    if (this.#over) return this.#flush()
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
      if (!this.#ready) { this.#ready = true; this.#tell('ready', {}) }
      return
    }
    if (!this.#ready) return
    const reply = fact.key === undefined ? undefined : this.#reply(fact.key)
    switch (fact.type) {
      case 'person.started':
        if (!this.#speaking) this.#tell('person.started', { item: fact.item })
        this.#speaking = true
        // The provider stops the reply it is making. What it had finished may still be playing here.
        for (const reply of this.#replies) if (this.#unheard(reply)) this.#cut(reply, false)
        break
      case 'person.stopped':
        this.#speaking = false
        if (this.#wire.answers(this.#setup)) this.#owed = false // its own answer covers what was owed
        this.#tell('person.stopped', {})
        this.#ask()
        break
      case 'heard':
        this.#tell('heard', { item: fact.item, text: fact.text, done: fact.done })
        break
      case 'reply.started': {
        if (reply) break
        const next = { n: this.#replies.length + 1, key: fact.key, open: true, cut: null, status: null, bytes: 0, items: [], calls: new Map(), text: '', forget: false, settled: false }
        this.#replies.push(next)
        // What came to be owed after the request for this reply is not answered by it.
        if (this.#asked) this.#asked = false
        else this.#owed = false
        this.#tell('reply.started', { reply: next.n })
        break
      }
      case 'audio': {
        if (!reply?.open) break
        let item = reply.items.find(({ id }) => id === fact.item)
        if (!item) reply.items.push(item = { id: fact.item, at: reply.bytes, bytes: 0 })
        const at = this.#ms(reply.bytes)
        reply.bytes += fact.bytes.length
        item.bytes += fact.bytes.length
        if (reply.cut) break // nobody hears it, and the provider must be told so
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
        // Held until its reply ended in order: the person may still take back what they asked.
        if (reply?.open && !reply.cut && !reply.calls.has(fact.id)) reply.calls.set(fact.id, { name: fact.name, args: fact.args, state: 'held' })
        break
      case 'reply.ended': {
        if (!reply?.open) break
        if (fact.status === 'cancelled' && !reply.cut) this.#cut(reply, false)
        reply.open = false
        reply.status = reply.cut ? 'cut' : fact.status
        if (reply.forget) this.#forget(reply)
        this.#tell('reply.ended', { reply: reply.n, status: reply.status, ...fact.why && { why: fact.why } })
        if (reply.status === 'completed') for (const [call, { name, args }] of reply.calls) {
          reply.calls.get(call).state = 'open'
          this.#tell('call', { reply: reply.n, call, name, args })
        } else reply.calls.clear()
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
    if (reply.cut) return false
    return reply.open || this.#player.heard(reply.n) < this.#ms(reply.bytes) - 1 // clocks add up with an error
  }

  #cut(reply, cancel) {
    const of = this.#ms(reply.bytes)
    const ms = Math.min(Math.floor(this.#player.stop(reply.n)), Math.floor(of))
    reply.cut = { ms }
    this.#tell('reply.cut', { reply: reply.n, ms, of })
    if (reply.open) {
      if (cancel) this.#frames.push(this.#wire.cancel(reply.key))
      reply.forget = true // the provider refuses it while it still writes the item
    } else this.#forget(reply)
  }

  #forget(reply) {
    reply.forget = false
    for (const { id, at, bytes } of reply.items) {
      const start = this.#ms(at)
      if (start + this.#ms(bytes) > reply.cut.ms) this.#frames.push(this.#wire.truncate(id, Math.max(0, Math.floor(reply.cut.ms - start))))
    }
  }

  #ask() {
    if (!this.#owed || this.#asked || this.#speaking || !this.open || this.#replies.some(({ open }) => open)) return
    this.#owed = false
    this.#asked = true
    this.#frames.push(this.#wire.ask())
  }

  /** Tells each reply's outcome once: when it was heard to its end, or was cut. */
  #settle() {
    for (const reply of this.#replies) {
      if (reply.settled || (!this.#over && (reply.open || this.#unheard(reply)))) continue
      reply.settled = true
      const of = this.#ms(reply.bytes)
      this.#tell('reply.settled', { reply: reply.n, text: reply.text, status: reply.cut ? 'cut' : reply.status, heard: reply.cut ? reply.cut.ms : Math.min(of, this.#player.heard(reply.n)), of })
    }
  }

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
    for (const reply of this.#replies) if (this.#unheard(reply)) this.#cut(reply, true)
    return this.#flush()
  }

  /** The result of a call. The model goes on once every call of that reply has one. */
  answer(n, call, output) {
    this.#must()
    const reply = this.#replies[n - 1]
    const asked = reply?.calls.get(call)
    if (asked?.state !== 'open') throw new RigError('call', `No open call ${call} in reply ${n}`)
    asked.state = 'answered'
    this.#frames.push(this.#wire.result(call, output))
    if ([...reply.calls.values()].every(({ state }) => state === 'answered')) {
      this.#owed = true
      this.#ask()
    }
    return this.#flush()
  }

  #must() { if (!this.open) throw new RigError('not-open', this.#over ? 'The session is over' : 'The session is not ready') }

  /** The link closed, or the application hung up. */
  end(why) {
    this.#end(why)
    return this.#flush()
  }

  #end(why) {
    if (this.#over) return
    for (const reply of this.#replies) {
      if (this.#unheard(reply)) {
        const of = this.#ms(reply.bytes)
        reply.cut = { ms: Math.min(Math.floor(this.#player.stop(reply.n)), Math.floor(of)) }
        this.#tell('reply.cut', { reply: reply.n, ms: reply.cut.ms, of })
      }
      if (reply.open) {
        reply.open = false
        reply.status = 'cut'
        this.#tell('reply.ended', { reply: reply.n, status: 'cut', why: 'the session ended' })
      }
    }
    this.#over = true
    this.#settle()
    this.#tell('ended', { why })
  }
}

/** Sound waiting to be sent past this is late already, so newer sound is dropped instead of queued. */
const BACKLOG = 256 * 1024

/** A live call: sound goes in with `mic` while events come out of `listen`. */
export class VoiceSession {
  #core; #link; #listeners = new Set()
  #telling = []
  #busy = false
  #note
  dropped = 0
  /** Resolves when the call can be spoken to, rejects if it ends before. */
  ready
  /** Resolves with why the call ended. */
  closed

  constructor({ core, link, signal }) {
    this.#core = core
    this.#link = link
    let ready, refuse, over
    this.ready = new Promise((resolve, reject) => { ready = resolve; refuse = reject })
    this.ready.catch(() => {})
    this.closed = new Promise(resolve => { over = resolve })
    this.#note = event => {
      if (event.type === 'ready') ready()
      if (event.type !== 'ended') return
      refuse(new RigError('link', event.why))
      link.close()
      over(event.why)
    }
    signal?.addEventListener('abort', () => this.close(signal.reason?.message), { once: true })
    this.#do(() => core.opened())
    link.listen({
      frame: data => this.#do(() => core.frame(data)),
      close: why => this.#do(() => core.end(why)),
    })
  }

  /** Calls `listener(event)` for each event from now on, the first one also for what came before. Returns a function that stops it. */
  listen(listener) {
    this.#listeners.add(listener)
    this.#hand()
    return () => { this.#listeners.delete(listener) }
  }

  /** Events are told in order, also when a listener acts on one. */
  #do(step) {
    const { frames, events } = step()
    for (const frame of frames) this.#link.send(frame)
    this.#telling.push(...events)
    events.forEach(this.#note)
    this.#hand()
  }

  #hand() {
    if (this.#busy || !this.#listeners.size) return
    this.#busy = true
    try {
      while (this.#telling.length) {
        const event = this.#telling.shift()
        for (const listener of [...this.#listeners]) try { listener(event) } catch (error) { console.error(error) }
      }
    } finally { this.#busy = false }
  }

  mic(bytes) {
    if (!this.#core.open || this.#link.backlog() > BACKLOG) { this.dropped++; return this.tick() }
    this.#do(() => this.#core.mic(bytes))
  }
  say(text) { this.#do(() => this.#core.say(text)) }
  interrupt() { this.#do(() => this.#core.interrupt()) }
  answer(reply, call, output) { this.#do(() => this.#core.answer(reply, call, output)) }
  tick() { this.#do(() => this.#core.tick()) }
  close(why = 'hung up') { this.#do(() => this.#core.end(why)) }
}

/** What a provider's `voice` operation returns: `wire` speaks its dialect over `link`. */
export function openVoice({ wire, link, setup, player, clock = systemClock, signal }) {
  return new VoiceSession({ core: new VoiceCore({ wire, setup, player: player ?? new Player(clock.now) }), link, signal })
}
