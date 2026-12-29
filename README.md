# szczja

Models, voice and agents as plain ES modules. The same files run in browsers, Node, Bun and Deno,
with no build, no framework and no dependency. A successor in spirit to
[Rig](https://github.com/0xPlaygrounds/rig) and [szcz](https://github.com/gold-silver-copper/szcz), written anew.

Status: a first slice. Read [what is real](#what-is-real) before you rely on any of it.

## Models

```js
import { authorized, bearer, call, generate, openai, stream, textOf, user } from './src/index.js'

const ai = openai({ fetch: authorized(fetch, 'https://api.openai.com', bearer(key)) })
const chat = ai.model('gpt-4o-mini')

for await (const event of stream(chat, { messages: [user('Hello')] })) if (event.kind === 'text') show(event.text)

const { images: [picture] } = await call(ai.model('gpt-image-2'), 'image', { prompt: 'a red fox' })
const { images: [night] } = await call(ai.model('gpt-image-2'), 'image', { prompt: 'at night', images: [picture] })
const { message } = await generate(chat, { messages: [user('What is this?', night)] })
textOf(message)
```

`embed`, `speak` and `transcribe` are called like `image`. Pictures and sound are artifacts: a message
holds `{ id, media, size }`, and `ai.artifacts.bytes(picture)` gives the bytes. `extra` in a request is
merged over what is sent. `openai({ base, fetch })` speaks to Ollama, llama.cpp and others.

## Voice

```js
import { talk } from './src/index.js'

const session = await talk(ai.model('gpt-realtime-mini'), { instructions: 'Be brief.', tools }, { player })
session.listen(event => { if (event.type === 'call') session.answer(event.reply, event.call, run(event)) })
await session.ready
session.mic(pcm) // at any time, also while it speaks
```

When the person speaks over a reply it stops where it was heard, and the provider forgets the rest.
`openai` needs a `socket` for this; `scripts/live-smoke.mjs` shows one.

## Agents

```js
import { approval, memoryStore, openRuntime } from './src/index.js'

const runtime = await openRuntime({
  store: memoryStore(), models: { chat }, capabilities: { disk },
  tools: [{ name: 'save', description: 'Saves a note.', parameters, needs: ['disk'], run: ({ text }, { capability }) => capability('disk').write(text) }],
  plugins: [approval({ when: ({ name }) => name === 'save', ask })],
})
await runtime.agent('lead', { model: 'chat', tools: ['save'], grants: ['disk'] })
await runtime.send('lead', 'Remember the milk')
await runtime.idle('lead')
```

Everything an agent does is written to a journal: a tool's start before it runs, its result after.
After a crash nothing runs again by itself, and the model is told what may have happened. A tool may
change things unless it says `writes: false`. Stores: `memoryStore()`, `directoryStore(folder)` for
Node, Bun and Deno, `browserStore()` for IndexedDB.

## The application

```sh
node companion/serve.js                      # simulated, no key
OPENAI_API_KEY=... node companion/serve.js   # real
```

Two agents, a call, and an interface that an agent can rewrite while both go on. The interface runs in
a sandboxed frame that is given a port and no key; `DESIGN.md` says what that does not cover. The companion is optional and small: it holds the key and
passes on a short list of requests.

## What is real

| | Seen with the real provider | Shaped after a recording | Simulated only |
| --- | --- | --- | --- |
| OpenAI chat, tools, embeddings, image generation | yes | written | |
| Image editing, vision, speech, transcription | yes | | |
| Realtime voice, interruption, a tool in a call | yes, over a WebSocket | written | |
| Two agents, memory, stop, restart from disk | yes, in Node | | |
| A key behind the companion | yes, in Node | | |
| Claude chat | no | written | |
| Editing a picture through an agent | no | | yes |
| Replacing the interface during a call | no | | yes |
| Browser frame, microphone, loudspeaker | no | | no |

"Written" means that a test replays events in the shape and timing of a recorded call.
`node test/run.js` runs them, also with Bun and Deno, and `test/browser.mjs` runs them in a page.

[DESIGN.md](DESIGN.md) has the reasons and the known gaps.
