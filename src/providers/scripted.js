import { RigError } from '../errors.js'
import { memoryLink } from '../link.js'
import { defineProvider } from '../model.js'
import { openVoice } from '../voice.js'
import { realtime } from './openai-realtime.js'
import { png } from './png.js'
import { scriptedCall } from './scripted-call.js'

const hash = text => { let sum = 2166136261; for (const char of text) sum = Math.imul(sum ^ char.codePointAt(0), 16777619) >>> 0; return sum }
const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const colour = text => { const sum = hash(text); return [sum & 255, (sum >> 8) & 255, (sum >> 16) & 255] }

/**
 * A provider that is no model. It answers from a script, always the same, and says `simulated`
 * wherever it is shown. Its images are real PNG files and its voice call goes through the real
 * OpenAI Realtime decoder, but nothing in it understands anything.
 *
 * `chat(request)` returns a text or `{ text?, reasoning?, calls?: [{ name, args }], stop?, error? }`.
 * `voice` is a list of turns, or a function that makes one: see `scriptedCall`.
 */
export function scripted({ id = 'scripted', chat = () => 'Hello.', voice = [], pause = async () => {}, artifacts } = {}) {
  let replies = 0
  return defineProvider({
    id, simulated: true, artifacts,
    ops: {
      async* chat(request, { signal }) {
        const made = await chat(request)
        const { text = '', reasoning, calls = [], stop, error } = typeof made === 'string' ? { text: made } : made
        const reply = ++replies
        if (reasoning) yield { type: 'delta', part: 'reasoning', kind: 'reasoning', text: reasoning }
        for (const piece of text.match(/\s*\S+\s*/g) ?? []) {
          await pause(signal)
          signal?.throwIfAborted()
          yield { type: 'delta', part: 'text', kind: 'text', text: piece }
        }
        for (const [at, { id = `call-${reply}-${at}`, name, args = {} }] of calls.entries()) {
          const whole = typeof args === 'string' ? args : JSON.stringify(args)
          const half = whole.length >> 1
          yield { type: 'delta', part: `call-${at}`, kind: 'call', id, name, text: whole.slice(0, half) }
          await pause(signal)
          yield { type: 'delta', part: `call-${at}`, kind: 'call', text: whole.slice(half) }
        }
        if (error) throw error instanceof Error ? error : new RigError('provider', error.message, error)
        const reason = stop ?? (calls.length ? 'calls' : 'stop')
        yield { type: 'end', stop: { reason, raw: reason }, usage: { input: 0, output: 0, cached: 0 } }
      },

      /** A framed square coloured by the prompt. An edit puts it inside a frame of its source's colour. */
      async image({ prompt, images = [] }, { artifacts, signal }) {
        await pause(signal)
        for (const ref of images) await artifacts.bytes(ref) // it must be there, as for a real edit
        const from = images.map(({ id }) => id)
        const inner = colour(prompt)
        const frame = from.length ? colour(from.join()) : [255, 255, 255]
        const bytes = png(48, 48, (x, y) => Math.min(x, y, 47 - x, 47 - y) < 8 ? frame : inner)
        return { images: [await artifacts.put(bytes, { media: 'image/png', from })] }
      },

      /** Counts words, so texts that share words are near. It knows no synonyms. */
      async embed({ input, dimensions = 128 }) {
        return {
          vectors: input.map(text => {
            const vector = Array(dimensions).fill(0)
            for (const word of words(text)) if (word.length > 2) vector[hash(word) % dimensions]++
            return vector
          }),
        }
      },

      /** A tone, 60 ms for each letter, as a WAV file. */
      async speak({ text }, { artifacts }) {
        const samples = Math.max(1, text.length) * 1440
        const bytes = new Uint8Array(44 + samples * 2)
        const view = new DataView(bytes.buffer)
        const mark = (at, value) => bytes.set(new TextEncoder().encode(value), at)
        mark(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); mark(8, 'WAVEfmt ')
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
        view.setUint32(24, 24000, true); view.setUint32(28, 48000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
        mark(36, 'data'); view.setUint32(40, samples * 2, true)
        for (let at = 0; at < samples; at++) view.setInt16(44 + at * 2, Math.sin(at / 24000 * 2 * Math.PI * 330) * 6000, true)
        return { audio: await artifacts.put(bytes, { media: 'audio/wav' }) }
      },

      async voice(setup, context) {
        const [mine, theirs] = memoryLink()
        const session = openVoice({ ...context, setup, wire: realtime(), link: mine })
        scriptedCall(theirs, typeof voice === 'function' ? voice(setup) : voice)
        return session
      },
    },
  })
}
