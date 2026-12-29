/**
 * What a person hears. Sound arrives faster than it is played, so "sent" and "heard" are different
 * facts, and only this knows the second. Sound waits for what came before it, plays in real time
 * and stops where its reply is cut.
 *
 * A session needs `play({ reply, ms, data, format })`, `heard(reply)` and `stop(reply)`, both in
 * milliseconds. This one keeps the times and makes no sound; an audio device extends it. `lead` is how
 * long before its time a device must be told of a sound.
 */
export class Player {
  #sounds = []
  #lead
  constructor(now, lead = 0) {
    this.now = now
    this.#lead = lead
  }

  play({ reply, ms, ...rest }) {
    const start = Math.max(this.now() + this.#lead, this.#sounds.at(-1)?.end ?? 0)
    const sound = { ...rest, reply, start, end: start + ms }
    this.#sounds.push(sound)
    this.started(sound)
  }

  heard(reply) {
    const now = this.now()
    return this.#sounds.filter(sound => sound.reply === reply).reduce((sum, { start, end }) => sum + Math.max(0, Math.min(now, end) - start), 0)
  }

  /** Stops `reply` and returns how much of it was heard. What waited behind it moves up. */
  stop(reply) {
    const now = this.now()
    let free = now
    this.#sounds = this.#sounds.filter(sound => {
      if (sound.end <= now) return true
      if (sound.reply === reply) {
        this.stopped(sound)
        sound.end = now
        return sound.start < now
      }
      if (sound.start >= now && sound.start !== free) {
        this.stopped(sound)
        sound.end = free + (sound.end - sound.start)
        sound.start = free
        this.started(sound)
      }
      free = sound.end
      return true
    })
    return this.heard(reply)
  }

  /** For a device: `sound` begins at `sound.start` by its clock. */
  started() {}
  /** For a device: `sound` must fall silent now. */
  stopped() {}
}
