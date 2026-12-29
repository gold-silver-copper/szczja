// node test/run.js   bun test/run.js   deno run -A test/run.js
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { run } from './harness.js'
import './all.js'
import './host.test.js'

const { failed } = await run(async name => JSON.parse(await readFile(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')))
process.exit(failed ? 1 : 0)
