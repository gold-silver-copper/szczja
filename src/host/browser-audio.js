import { Player } from '../player.js'

/** Plays a call through an `AudioContext`. Its clock is the device's, so `heard` is what came out. */
export class SpeakerPlayer extends Player {
  #context
  constructor(context) {
    super(() => Math.max(0, context.currentTime - (context.outputLatency || 0)) * 1000)
    this.#context = context
  }
  started(sound) {
    const samples = new Int16Array(sound.data.buffer, sound.data.byteOffset, sound.data.byteLength >> 1)
    const buffer = this.#context.createBuffer(1, samples.length, sound.format.rate)
    buffer.getChannelData(0).set(Float32Array.from(samples, sample => sample / 32768))
    sound.node = this.#context.createBufferSource()
    sound.node.buffer = buffer
    sound.node.connect(this.#context.destination)
    sound.node.start(Math.max(this.#context.currentTime, sound.start / 1000 + (this.#context.outputLatency || 0)))
  }
  stopped(sound) { sound.node?.stop() }
}

/** Sends the microphone to `use(bytes)` in pieces of 100 ms, PCM at the context's rate. Returns a stop. */
export async function microphone(context, use) {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  await context.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url))
  const source = context.createMediaStreamSource(media)
  const worklet = new AudioWorkletNode(context, 'rig-mic', { numberOfOutputs: 0 })
  worklet.port.onmessage = ({ data }) => use(new Uint8Array(data))
  source.connect(worklet)
  return () => { source.disconnect(); worklet.port.close(); for (const track of media.getTracks()) track.stop() }
}
