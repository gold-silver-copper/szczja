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
import { call } from './src/index.js'

const session = await call(ai.model('gpt-realtime-mini'), 'voice', { instructions: 'Be brief.', tools }, { player })
session.listen(event => { if (event.type === 'call') session.answer(event.reply, event.call, run(event)) })
await session.ready
session.mic(pcm) // at any time, also while it speaks
```

When the person speaks over a reply it stops where it was heard, and the provider forgets the rest.
`fetch` asks for a secret that is good for this call alone, and only that reaches the socket.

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

A tool shares its thread with every agent, so one that never stops would stop them all. `workerTool` from
`./src/host/worker-tool.js` gives a tool a worker of its own that is ended when it is stopped or late:

```js
workerTool({ name: 'count', description, parameters, module: new URL('./count.js', import.meta.url), ms: 10_000 })
```

## The application

```sh
node companion/serve.js                      # simulated, no key
OPENAI_API_KEY=... node companion/serve.js   # real
```

Two agents, a call, and an interface that an agent can rewrite while both go on. The interface runs in
a sandboxed frame that is given a port and no key; `DESIGN.md` says what that does not cover. The companion is optional and small: it holds the key and
passes on a short list of requests.

The simulated application also runs from any static host, in any folder: serve `app/` and `src/` beside each
other and open `app/index.html`. It takes no key there and keeps nothing: a reload begins
anew, since every page of that host shares its storage. Real models and a lasting conversation need
the companion, or an address that serves nothing else. <https://szczja.mogy.la> is one: there you can sign in
with OpenRouter to talk to free models, or give your own OpenAI key, which pictures and calls need. That browser keeps
both and sends each only to whom it is for. For an address of your own, change `isOurs` in `app/host.js`.

## What is real

| | Seen with the real provider | In CI |
| --- | --- | --- |
| OpenAI chat, tools, embeddings, image generation | yes, in Node | shaped after recordings |
| Image editing | yes, in Node | against a made-up reply |
| Vision, speech, transcription | yes, in Node | no |
| Realtime voice, interruption, a tool in a call | yes, over a WebSocket in Node | shaped after a recording, and simulated |
| Two agents, memory, stop, restart | yes, in Node | simulated |
| A key behind the companion | yes, in Node | with a made-up provider |
| Claude chat | no | shaped after recordings |
| Editing a picture through an agent | no | simulated |
| An agent replaces the interface during a call | no | simulated, in browsers |
| The sandbox of the interface | | in browsers |
| Agents and a call while the page is frozen | no | simulated; in Firefox and WebKit some things wait, see DESIGN.md |
| Microphone and loudspeaker in a page | no | fake devices, not in WebKit |

The real calls were a few small ones, made by hand with the scripts in `scripts/` and not repeated after
later fixes. CI has no key and calls no model. "Shaped after a recording" means that a test replays events in
the order and timing of a real call with made-up contents.

`node test/run.js` runs the tests, also with Bun and Deno, and `test/browser.mjs` runs them in a page.

[DESIGN.md](DESIGN.md) has the reasons and the known gaps.

MIT licensed. The test fixtures are shaped after recordings in Rig, see `test/fixtures/README.md`.
