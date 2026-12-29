/**
 * Tells whether the page behind a worker still answers. The page calls `beat` every second, and the
 * worker calls `tick` as often. Silence is counted in ticks and not by the clock, so a computer that
 * slept is not taken for a page that froze. A hidden page is slow by right and is not judged.
 */
export class PageWatch {
  #silent = 0
  #hidden = false
  frozen = false
  constructor({ after = 5, froze, thawed }) { Object.assign(this, { after, froze, thawed }) }

  /** Ticks since the page last answered. */
  get silent() { return this.#silent }

  beat({ hidden = false } = {}) {
    this.#silent = 0
    this.#hidden = hidden
    if (this.frozen) { this.frozen = false; this.thawed() }
  }

  tick() {
    this.#silent++
    if (this.#silent === this.after && !this.#hidden) { this.frozen = true; this.froze() }
  }
}
