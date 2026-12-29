/** Puts the candidate kernel in place of the baseline, so the existing tests judge it. For CI only. */
import { readFileSync, writeFileSync } from 'node:fs'
const candidate = process.argv[2]
for (const name of ['runtime', 'state', 'project', 'plugins']) writeFileSync(`src/agent/${name}.js`, readFileSync(`lab/${candidate}/${name}.js`, 'utf8').replaceAll("'../../src/", "'../"))

// Only what the tests know of the layout: a fact has its number in it, and an agent a journal of its own.
const patch = (file, pairs) => {
  let text = readFileSync(file, 'utf8')
  for (const [from, to] of pairs) { if (!text.includes(from)) throw new Error(`${file} has no ${from}`); text = text.replaceAll(from, to) }
  writeFileSync(file, text)
}
if (candidate === 'pure') patch('test/agent.test.js', [
  ["import { judge } from", "import { evolve } from"],
  ['    const state = fold(before)', '    let state = fold(before)'],
  ['for (const fact of after) judge(state, fact)()', 'for (const fact of after) state = evolve(state, fact)'],
])
if (['fixed', 'derived'].includes(candidate)) { }
if (candidate === 'lanes') patch('test/agent.test.js', [
  ['for (const fact of after) judge(state, fact)()', 'after.forEach((fact, at) => judge(state, fact = after[at] = { ...fact, n: state.n + 1 })())'],
  ["(await store.read('journal:main')).at(-1)", "(await store.read('journal:main:main')).at(-1)"],
  ["for (const fact of await store.read('journal:main')) await copy.append('journal:main', fact)", "await copy.set('agents:main', await store.get('agents:main'))\n  for (const fact of await store.read('journal:main:main')) await copy.append('journal:main:main', fact)"],
])
