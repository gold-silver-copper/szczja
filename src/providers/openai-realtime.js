import { fromBase64, toBase64 } from '../bytes.js'
import { textOf } from '../content.js'

export const PCM_24K = { media: 'audio/pcm', rate: 24000, ms: bytes => bytes / 48 }

/**
 * The OpenAI Realtime dialect over a socket, sound inside the events. A wire only translates:
 * `decode` turns a frame into facts, the rest turn a request into frames. The rules are `VoiceCore`'s.
 */
export function realtime() {
  const frame = (type, fields) => JSON.stringify({ type, ...fields })
  let asked = 0
  const item = item => frame('conversation.item.create', { item })
  const detection = ({ extra }) => extra?.audio?.input?.turn_detection
  return {
    input: PCM_24K,
    output: PCM_24K,
    greets: true,

    setup({ instructions, voice, tools = [], history = [], transcriber = 'gpt-4o-mini-transcribe', extra = {} }) {
      const { audio, ...rest } = extra
      const format = { type: 'audio/pcm', rate: 24000 }
      const session = {
        type: 'realtime', output_modalities: ['audio'], instructions,
        audio: {
          input: { format, transcription: { model: transcriber }, turn_detection: { type: 'server_vad' }, ...audio?.input },
          output: { format, ...voice && { voice }, ...audio?.output },
        },
        tools: tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters })),
        ...rest,
      }
      return [frame('session.update', { session }), ...history.flatMap(message => {
        const text = textOf(message)
        return text ? [item({ type: 'message', role: message.role, content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text }] })] : []
      })]
    },

    /** Whether the provider answers by itself when the person stops. */
    answers: setup => detection(setup) !== null && detection(setup)?.create_response !== false,

    audio: bytes => frame('input_audio_buffer.append', { audio: toBase64(bytes) }),
    text: text => item({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
    result: (call_id, output) => item({ type: 'function_call_output', call_id, output }),
    ask: () => frame('response.create', { event_id: `ask-${++asked}` }),
    cancel: response_id => frame('response.cancel', { response_id }),
    truncate: (item_id, audio_end_ms) => frame('conversation.item.truncate', { item_id, content_index: 0, audio_end_ms }),

    decode(data) {
      const event = JSON.parse(data)
      const { response_id: key, item_id } = event
      switch (event.type) {
        case 'session.created': return [{ type: 'hello' }]
        case 'session.updated': return [{ type: 'ready' }]
        case 'input_audio_buffer.speech_started': return [{ type: 'person.started', item: item_id }]
        case 'input_audio_buffer.speech_stopped': return [{ type: 'person.stopped' }]
        case 'conversation.item.input_audio_transcription.delta': return [{ type: 'heard', item: item_id, text: event.delta ?? '', done: false }]
        case 'conversation.item.input_audio_transcription.completed': return [{ type: 'heard', item: item_id, text: event.transcript ?? '', done: true }]
        case 'conversation.item.input_audio_transcription.failed': return [
          { type: 'error', message: event.error?.message ?? 'The speech could not be transcribed', code: event.error?.code },
          { type: 'heard', item: item_id, text: '', done: true }, // nothing more will come of it
        ]
        case 'response.created': return [{ type: 'reply.started', key: event.response.id }]
        case 'response.output_audio.delta': return [{ type: 'audio', key, item: item_id, bytes: fromBase64(event.delta) }]
        case 'response.output_audio_transcript.delta':
        case 'response.output_text.delta': return [{ type: 'said', key, text: event.delta, done: false }]
        case 'response.output_audio_transcript.done': return [{ type: 'said', key, text: event.transcript, done: true }]
        case 'response.output_text.done': return [{ type: 'said', key, text: event.text, done: true }]
        case 'response.output_item.done':
          return event.item?.type === 'function_call' && event.item.status === 'completed'
            ? [{ type: 'call', key, id: event.item.call_id, name: event.item.name, args: event.item.arguments }] : []
        case 'response.done': {
          const { id, status, status_details, usage } = event.response
          return [{
            type: 'reply.ended', key: id, status, why: status_details?.reason ?? status_details?.error?.message,
            ...usage && { usage: { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0 } },
          }]
        }
        case 'conversation.item.truncated': return [{ type: 'truncated', item: item_id, ms: event.audio_end_ms }]
        case 'error': return [{
          type: 'error', message: event.error?.message ?? 'The provider refused a request', code: event.error?.code, fatal: event.error?.code === 'session_expired',
          ...event.error?.event_id?.startsWith('ask-') && { about: 'ask', busy: event.error.code === 'conversation_already_has_active_response' },
        }]
        default: return []
      }
    },
  }
}
