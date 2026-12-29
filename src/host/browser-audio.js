import { RigError } from '../errors.js'
import { Player } from '../player.js'

/**
 * How long after its time a sound comes out, in seconds. Firefox before 164 is not asked: on Linux the
 * question can block its page for ever (bugzilla.mozilla.org/show_bug.cgi?id=2087988).
 */
const blocks = /Firefox\/(\d+)/.exec(globalThis.navigator?.userAgent)?.[1] < 164
const latencyOf = context => (blocks ? 0 : context.outputLatency) || context.baseLatency || 0

/** Starts a context. Where there is no sound device a browser may never say so, and just wait. */
export async function startSound(context, ms = 5000) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(reject, ms, new RigError('sound', 'The sound device did not start')) })
  try { await Promise.race([context.resume(), late]) } finally { clearTimeout(timer) }
}

/** Plays a call through an `AudioContext`. Its clock is the device's, so `heard` is what came out. */
export class SpeakerPlayer extends Player {
  #context
  constructor(context) {
    super(() => Math.max(0, context.currentTime - latencyOf(context)) * 1000)
    this.#context = context
  }
  started(sound) {
    const samples = new Int16Array(sound.data.buffer, sound.data.byteOffset, sound.data.byteLength >> 1)
    const buffer = this.#context.createBuffer(1, samples.length, sound.format.rate)
    buffer.getChannelData(0).set(Float32Array.from(samples, sample => sample / 32768))
    sound.node = this.#context.createBufferSource()
    sound.node.buffer = buffer
    sound.node.connect(this.#context.destination)
    sound.node.start(Math.max(this.#context.currentTime, sound.start / 1000 + latencyOf(this.#context)))
  }
  stopped(sound) { sound.node?.stop() }
}

/** Sends the microphone to `use(bytes)` in pieces of 100 ms, PCM at `rate`. Returns a function that ends it. */
export async function microphone(use, { rate = 24000 } = {}) {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  const context = new AudioContext() // at the device's rate: not every browser takes a microphone at another
  const stop = () => {
    for (const track of media.getTracks()) track.stop()
    context.close().catch(() => {}) // one that never started may never close
  }
  try {
    await context.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url))
    const worklet = new AudioWorkletNode(context, 'rig-mic', { numberOfOutputs: 0, processorOptions: { rate } })
    worklet.port.onmessage = ({ data }) => use(new Uint8Array(data))
    context.createMediaStreamSource(media).connect(worklet)
    await startSound(context)
    return stop
  } catch (error) { stop(); throw error }
}
