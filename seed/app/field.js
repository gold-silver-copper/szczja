// The light behind everything, and the logo: characters on a grid, by one formula for each state.
const { sin, atan2, hypot } = Math
const SHAPE = {
  idle: (x, y, r, p) => y / 7 + 3 * sin(x / 24 + p) + sin(y / 9 + x / 12 - p),
  thinking: (x, y, r, p) => 4 * atan2(y, x) - r / 4 + p,
  working: (x, y, r, p) => r / 4 - p,
  coding: (x, y, r, p) => y / 9 - p * (2 + sin(x)) + x * x,
}
const NAME = `
 █████  ██████   █████  ██████    ████   ████
██         ██   ██         ██       ██  ██  ██
 ████     ██    ██        ██        ██  ██████
    ██   ██     ██       ██     ██  ██  ██  ██
█████   ██████   █████  ██████   ████   ██  ██`.slice(1)

/** `born` scrambles it for a moment: a new version is coming up. */
export function light(field, logo, born) {
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  logo.textContent = NAME
  let t = born ? -25 : 0
  const draw = () => {
    if (document.hidden) return
    const state = document.body.dataset.state
    const shape = SHAPE[state] ?? SHAPE.idle
    const rows = 50 * innerHeight / innerWidth
    let all = ''
    for (let y = -rows; y < rows; y++, all += '\n') {
      for (let x = -84; x < 84; x++) all += '  .:+x#▓█'[8.9 * (.5 + .5 * sin(t < 0 ? x * y + t : shape(x, y, hypot(x, y), t / (state ? 15 : 32)))) ** 4 | 0]
    }
    field.textContent = all
    t = still.matches ? 0 : t + 1
  }
  draw()
  setInterval(draw, 66)
}
