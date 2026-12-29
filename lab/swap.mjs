/** Puts the candidate kernel in place of the baseline, so the existing tests judge it. For CI only. */
import { readFileSync, writeFileSync } from 'node:fs'
for (const name of ['runtime', 'state', 'project', 'plugins']) writeFileSync(`src/agent/${name}.js`, readFileSync(`lab/lanes/${name}.js`, 'utf8').replaceAll("'../../src/", "'../"))
