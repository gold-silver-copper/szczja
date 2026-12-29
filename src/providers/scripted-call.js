import { fromBase64, toBase64 } from '../bytes.js'

const BYTES_PER_MS = 48
const CHUNK_MS = 200
const SILENCE_MS = 500

/** Sound of `ms` for a scripted person: loud enough to be speech, or silence. */
export function sound(ms, loud = true) {
  const samples = new Int16Array(ms * 24)
  if (loud) for (let at = 0; at < samples.length; at++) samples[at] = Math.sin(at / 8) * 8000
  return new Uint8Array(samples.buffer)
}

const isLoud = bytes => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 0; at + 1 < bytes.length; at += 2) if (Math.abs(view.getInt16(at, true)) > 1000) return true
  return false
}

/**
 * The other end of a Realtime call, in the order of events of a recorded one. It has no timer: its
 * clock is the sound it is sent, so the same sound always gives the same call. For each piece of
 * microphone sound it makes `pace` times as much speech, as a real one runs ahead of what is heard.
 *
 * Each turn is `{ hears, says?, ms?, calls?: [{ name, args }], then?: { says, ms? } }`. `then`
 * follows the results of `calls`; in its text `{result}` is what the tools answered.
 */
export function scriptedCall(link, turns, { pace = 4 } = {}) {
  const queue = [...turns]
  const items = new Map()
  let ids = 0
  let clock = 0
  let quiet = 0
  let speaking = null
  let active = null
  let turn = null
  let results = []
  let transcripts = []

  const id = kind => `${kind}_${++ids}`
  const send = (type, fields) => link.send(JSON.stringify({ type, event_id: id('event'), ...fields }))
  const refuse = (code, message, event_id) => send('error', { error: { type: 'invalid_request_error', code, message, event_id } })

  function respond(plan) {
    active = { id: id('resp'), item: id('item'), left: plan.says ? plan.ms ?? plan.says.length * 60 : 0, plan, sent: 0, output: [] }
    send('response.created', { response: { id: active.id, status: 'in_progress' } })
    if (plan.says) {
      items.set(active.item, 0)
      send('response.output_item.added', { response_id: active.id, item: { id: active.item, type: 'message', status: 'in_progress', role: 'assistant' } })
      send('response.output_audio_transcript.delta', { response_id: active.id, item_id: active.item, delta: plan.says })
    }
    for (const { name, args } of plan.calls ?? []) {
      const item = { id: id('item'), type: 'function_call', status: 'completed', call_id: id('call'), name, arguments: JSON.stringify(args ?? {}) }
      active.output.push(item)
      send('response.output_item.done', { response_id: active.id, item })
    }
    if (!active.left) finish('completed')
  }

  function speak(ms) {
    for (; active && ms > 0 && active.left > 0; ms -= CHUNK_MS) {
      const length = Math.min(CHUNK_MS, active.left)
      active.left -= length
      active.sent += length
      items.set(active.item, active.sent)
      send('response.output_audio.delta', { response_id: active.id, item_id: active.item, delta: toBase64(sound(length)) })
      if (!active.left) finish('completed')
    }
  }

  function finish(status, reason) {
    const { id, item, plan, output } = active
    if (plan.says) {
      send('response.output_audio.done', { response_id: id, item_id: item })
      send('response.output_audio_transcript.done', { response_id: id, item_id: item, transcript: plan.says })
      send('response.output_item.done', { response_id: id, item: { id: item, type: 'message', status: status === 'completed' ? status : 'incomplete', role: 'assistant' } })
    }
    active = null
    send('response.done', { response: { id, status, status_details: reason ? { type: status, reason } : null, output, usage: { input_tokens: 0, output_tokens: 0 } } })
  }

  function hear(bytes) {
    const ms = bytes.length / BYTES_PER_MS
    clock += ms
    if (isLoud(bytes)) {
      quiet = 0
      if (!speaking) {
        speaking = id('item')
        send('input_audio_buffer.speech_started', { audio_start_ms: clock - ms, item_id: speaking })
        if (active) finish('cancelled', 'turn_detected')
      }
    } else if (speaking && (quiet += ms) >= SILENCE_MS) {
      const item_id = speaking
      speaking = null
      send('input_audio_buffer.speech_stopped', { audio_end_ms: clock, item_id })
      send('input_audio_buffer.committed', { item_id })
      turn = queue.shift() ?? { hears: '(more)', says: 'My script is over.' }
      results = []
      respond(turn)
      // What was heard is told late, as the real one does: here once more sound came.
      transcripts.push({ item_id, transcript: turn.hears, wait: 3 })
    }
    speak(ms * pace)
    for (const one of transcripts) if (!one.wait--) send('conversation.item.input_audio_transcription.completed', { item_id: one.item_id, transcript: one.transcript })
    transcripts = transcripts.filter(({ wait }) => wait >= 0)
  }

  link.listen(({ type, data }) => {
    if (type === 'frame') {
      const event = JSON.parse(data)
      switch (event.type) {
        case 'session.update': return send('session.updated', { session: event.session })
        case 'input_audio_buffer.append': return hear(fromBase64(event.audio))
        case 'conversation.item.create':
          if (event.item.type === 'function_call_output') results.push(event.item.output)
          else if (event.item.role === 'user') turn = { then: { says: `You wrote: ${event.item.content[0].text}` } }
          return
        case 'response.create': {
          if (active) return refuse('conversation_already_has_active_response', 'Conversation already has an active response in progress', event.event_id)
          const { says = 'I have nothing to add.', ms } = turn?.then ?? {}
          return respond({ says: says.replace('{result}', () => results.join(' ')), ms })
        }
        case 'response.cancel': return active ? finish('cancelled', 'client_cancelled') : refuse('response_cancel_not_active', 'Cancellation failed: no active response found')
        case 'conversation.item.truncate': {
          const sent = items.get(event.item_id)
          if (sent === undefined) return refuse('item_truncate_invalid_item_id', 'There is no such item')
          if (event.audio_end_ms > sent) return refuse('invalid_value', `Audio content of ${sent}ms is already shorter than ${event.audio_end_ms}ms`)
          return send('conversation.item.truncated', { item_id: event.item_id, content_index: 0, audio_end_ms: event.audio_end_ms })
        }
      }
    }
  })
  send('session.created', { session: { type: 'realtime' } })
}
