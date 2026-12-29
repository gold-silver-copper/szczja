import { world } from './world.js'
export function main() {
  let here
  return {
    async open(options) { here = await world(options) },
    ping: () => Date.now(),
    start: () => here.start(), plant: () => here.plant(), stop: name => here.stop(name), report: () => here.report(),
    facts: () => here.facts(),
  }
}
