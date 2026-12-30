// The light behind everything, and the name in it: characters on a grid, by one formula for each state.
const { sin, atan2, hypot } = Math
const SHAPE = {
  idle: (x, y, r, p) => y / 7 + 3 * sin(x / 24 + p) + sin(y / 9 + x / 12 - p),
  thinking: (x, y, r, p) => 4 * atan2(y, x) - r / 4 + p,
  working: (x, y, r, p) => r / 4 - p,
  call: (x, y, r, p) => y / (5 + 4 * sin(x / 9 + p) * sin(x / 31 - p)),
}
const NAME = `
 █████  ██████   █████  ██████    ████   ████
██         ██   ██         ██       ██  ██  ██
 ████     ██    ██        ██        ██  ██████
    ██   ██     ██       ██     ██  ██  ██  ██
█████   ██████   █████  ██████   ████   ██  ██`.slice(1)

/** Draws into `field` for as long as the page is open, as `document.body.dataset.state` says. */
export function light(field, name) {
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  name.textContent = NAME
  let t = 0
  const draw = () => {
    if (document.hidden) return
    const { state } = document.body.dataset
    const shape = SHAPE[state] ?? SHAPE.idle
    const rows = Math.min(170, 50 * innerHeight / innerWidth)
    let all = ''
    for (let y = -rows; y < rows; y++, all += '\n') {
      for (let x = -84; x < 84; x++) all += '  .:+x#▓█'[8.9 * (.5 + .5 * sin(shape(x, y, hypot(x, y), t / (state ? 15 : 32)))) ** 4 | 0]
    }
    field.textContent = all
    t = still.matches ? 0 : t + 1
  }
  draw()
  setInterval(draw, 66)
}
