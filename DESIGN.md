# Design

Why szczja is built as it is, what it was compared with, and what is not known yet.
References read: Rig `be8f9036`, szcz `73a45a0`.

## The comparison

Three kernels were traced by hand through the same difficult cases, taken from Rig's kernel laws,
its restart tests, its recorded calls and szcz. Nothing was benchmarked.

- **A, stages.** Rig's kernel: effects are entities that move through seven stages until nothing moves.
- **B, a loop.** szcz: one async loop over a transcript that is saved as it grows.
- **C, a journal.** Facts folded by a pure reducer. A thin shell runs effects and writes them down.

| Case | A | B | C |
| --- | --- | --- | --- |
| Crash after a write began, before its result | A mark beside the conversation, reconciled at restart. With a database the mark may not have arrived yet | Lost: the call reads as "interrupted before it finished", also if it ran | `began` is awaited before the tool runs |
| Two calls of one reply with the same id | Solved by a position beside the id | Both take the first result | A result belongs to `(reply, place)`. The id is only sent back |
| Stop while a tool ignores it | Solved, with a frozen outcome and a drain | The loop waits for the tool | The effect settles now. What the tool does later has nowhere to go |
| An approval that waits across a restart | Solved by holds a plugin arms again | No gates | Not begun, so not in the journal: it did not run, and is asked again |
| A person speaks over a reply that has all arrived | In a separate voice machine | No voice | Made, arrived and heard are three facts |
| Interface replaced during a call | Not a case for a terminal | The page is replaced, so the call would end | The runtime owns the call, the interface owns a port |
| A plugin throws | Closes the stage for the pass | Not applicable | Closes the way for that effect |
| Changing the order of work | Any system in any stage | Edit the loop | Only prepare, gate and review |

C was chosen. It loses to A in the last row, and in letting a message leave running calls behind.
In return there is one path to reason about, and restart is the same code as running.

What would change this: a plugin that is needed and cannot be written with prepare, gate and review.

## One kind of thing

A turn, a request to a model, a tool, an operation and a voice call are all spans: `began`, then `ended`
with an outcome. Three rules replace what each of them used to track for itself.

- **A fact's number is its name.** There are no other numbers, so none can be used twice.
- **A span ends after every span in it.** Stopping, waiting for what a tool left behind, and closing
  after a crash are this rule.
- **A turn begins in the step that gave it something to do.** Nothing else starts one, so two cannot
  start and a stop cannot fall between.

A rule is a generator: up to its `yield` it judges a fact, after it the fact counts, and between them the fact
is written down. So nothing counts that is not on disk, and no rule can fail half way.

Each agent has a journal of its own, and one that they share says who there is, what they may do and what is
saved. Facts are numbered across all of them, so sorted by number they are one history. With one journal for
all, 100 agents waited for each other's writes, and a write that failed or hung stopped every one of them.
If the shared one cannot be written everyone stops, since nobody knows then who may do what.
Three things follow. A fact of one agent may depend on another's only if that one counts already, as a question
does on the agent it is for. An agent's journal waits while the agent is changed, so the numbers say which of
its requests came before. And a grant can go above it while the start of a tool is written, so that is looked at
again before the tool runs. An answer that a gate gave without running anything stands once it is written. A session from before has all its facts in the shared journal and goes on
from there. Opening it marks it, and a program from before then refuses it: without the mark it would show the old
part as if it were all, and write numbers that are taken.

Whether an agent is busy or on a call is read from the open spans and kept nowhere. Plugins still have
three hooks. One that wraps a span would be shorter, but a plugin listed after the approval could then
change what had been allowed.

## Decisions

1. **A credential belongs to a transport, not to a provider.** Providers are given `fetch` and
   `socket`. No code that can be edited is in a scope that holds a key.
2. **Three shapes of operation:** unary, stream, duplex. A new unary one, such as rerank or video, is
   a function and changes nothing else.
3. **Deltas are for showing.** Calls count only in the finished message, and a stream without its end
   is an error.
4. **Voice is a pure machine and a wire that only translates.** A simulated call is a fake server
   behind the real wire, so it tests the decoder too.
5. **A call's tools run once its reply ended in order.** Until then the person may take it back.
6. **The mutable interface runs in a frame of opaque origin** with a policy that connects to nothing.
   szcz runs it beside its keys and says so. Here the rehearsal guards against accidents and the
   frame contains, and the two do not depend on each other.
7. **Approvals and versions are drawn by the host page.** An interface that could draw them could
   also answer them.
8. **A new interface starts beside the old one.** Nothing has to be rolled back if it fails.
9. **No dependency and no build.** Interface files import each other as `app/<file>` through an import
   map, because a relative import has no base in a blob.

## Kept from Rig and szcz

The laws in `src/laws.js` are Rig's, in fewer words: a write runs once, results go in call order, a
turn ends once, no message is lost or doubled, nothing runs after a restart by itself, a cut is
honest, nothing heard to its end is cut, a tool answer goes once. From szcz: rehearse a conversation
before a version goes live, remember a test that never finished, one exact edit at a time.

Left out: steering that leaves running calls behind, compaction, forks, telemetry, provider
catalogues, background work, footprints finer than read or write.

## What real calls taught

- Transcripts of the person arrive after the answer to them, so the journal first had a call in the
  wrong order. The fake server now sends them late.
- A reply can be cut before any of it is heard. It is not in what a model reads later.
- An account need not have the model a tape was recorded with, and a refusal for that looks like any
  other. A test of a refusal has to read the reason.

## The page and its worker

`app/worker.js` holds the runtime, the journal, the calls and the token. The page holds what only a page
can: the frames, the sound devices and the user's answers. The runtime did not change for it.

- An interface talks to the worker through a port of its own. The page's channel is another one, so an
  interface cannot answer an approval, start a call or change a version.
- The worker's policy, sent as a header, lets it reach its own origin and OpenAI and nothing else.
- Sound goes between the worker and the audio thread. The audio thread tells the time, so `heard` stays
  true while the page is stuck.
- A mark in the page's storage stands while the page is open and seen. If the next start finds it, the last
  page froze or crashed, and the host asks whether to go back one version. It has to stand beforehand: a
  frozen page writes nothing, and in WebKit neither does its worker.
- The page says every second that it is alive. After two minutes of silence the worker hangs up.

`test/frozen.mjs` freezes the interface and then the page for four seconds each and prints how long each
thing had to wait. Timers and a simulated call went on in all three browsers, and sound in the two it was
tried in. These did not:

| While the page is frozen | Chromium 161 | Firefox 162 | WebKit 27.2 |
| --- | --- | --- | --- |
| Requests of the worker | go on | wait | wait |
| WebSocket of the worker | goes on | waits | goes on |
| Journal | goes on | goes on | waits |

An interface that freezes takes the page with it, unless it runs in a process of its own. The companion
therefore serves the frame from `localhost` and the page from `127.0.0.1`, which are two sites. Measured with
Firefox's own setting for isolation, which Playwright turns off: with one address everything of the
page waited 4 seconds, with two nothing waited more than 0.12. The Chromium and WebKit of the test keep both
in one process either way. In Chromium nothing of the worker waits. In WebKit a call goes on, and its tools
wait for the journal.

## A key without the companion

At an address that serves nothing else the page takes the user's own key. The page keeps it in the storage of that
address, for the tab or, if asked, for longer, and hands it to the worker, whose `fetch` carries it to OpenAI alone.
The interface has an opaque origin and a policy that connects to nothing, so it reaches neither. It can
still send messages in the user's name, and they cost money, so `app/purse.js` has the page ask after each hundred. This is weaker than the
companion: any script of the page's own files, and any browser extension that may read the page, could take the key. A
static host sends no header of ours, so the page looks itself whether another site shows it in a frame, and then takes
and uses no key. It must never share its address with another project, which would share its storage.

A sign-in with OpenRouter is an OAuth flow with PKCE that needs no server. The code that comes back is of use only
with a secret that never left the tab, and is taken only if the sign-in began there. What it gives is a key of the user's
account, kept as the other one. Only models that cost nothing are asked, so this key spends no money here, though it
could if it were stolen.

## What a reviewer found

An independent reading, before and after the first green run, found thirteen defects that no test
noticed, and one test that could not fail. The worst: `frame.html` trusted whoever embedded it, so
another website could have run code in the application's own origin. It now refuses to start unless it
is sandboxed, and the companion says so in a header. Each defect that can be tested has a test.

## Firefox and `outputLatency`

Firefox before 164 can lock its page for ever on Linux when asked for `AudioContext.outputLatency` while sound
starts ([bug 2087988](https://bugzilla.mozilla.org/show_bug.cgi?id=2087988)). In CI, sound code that asked hung in 23
of 112 trials and the same without the question in 0 of 56, so those versions are not asked. What was heard
is overstated there by the device's delay.

## Known gaps

- **A frozen page cannot hang up or answer.** Its call goes on in the worker, but the buttons are the page's.
  The call ends by itself after two minutes. What else stops with the page in which browser is below.
- **The frame's network is closed to fetch, sockets, navigation and pictures, but perhaps not to WebRTC.** The
  constructor is removed and the policy blocks it where a browser knows how, yet an empty frame inside the
  frame may bring it back. A hostile interface could send out what it is shown. It is shown no key.
- An interface can speak in the user's name. It can send what the user did not type.
- Plugins, and tools that are no `workerTool`, run in the runtime's realm. Grants keep honest code honest and
  contain nothing. A worker keeps a tool from holding up the others, but is no sandbox either.
- One client of one Realtime dialect. No WebRTC, no Gemini Live, no GPT Live.
- Speech is returned whole, not streamed. Tool arguments are not checked against their schema.
- A long history is sent whole: there is no compaction.
- Sound in the browser was run with fake devices only, and not in WebKit.
