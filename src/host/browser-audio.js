import { RigError } from '../errors.js'
import { Player } from '../player.js'

/**
 * How long after its time a sound comes out, in seconds. Firefox before 164 is not asked: on Linux the
 * question can block its page for ever (bugzilla.mozilla.org/show_bug.cgi?id=2087988).
 */
const blocks = /Firefox\/(\d+)/.exec(globalThis.navigator?.userAgent)?.[1] < 164
const latencyOf = context => (blocks ? 0 : context.outputLatency) || context.baseLatency || 0

/** Starts a context. Where there is no sound device a browser may never say so, and just wait. */
async function startSound(context, ms = 5000) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(reject, ms, new RigError('sound', 'The sound device did not start')) })
  try { await Promise.race([context.resume(), late]) } finally { clearTimeout(timer) }
}

/**
 * Opens the microphone and the loudspeaker in a page and gives a port for each, to be used here or
 * posted to a worker: `{ mic, speaker, latency, close }`. Sound then goes between the port's holder
 * and the audio thread, and this page is not on its way. Both are PCM at `rate`.
 */
export async function openSound({ rate = 24000 } = {}) {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  const input = new AudioContext() // at the device's rate: not every browser takes a microphone at another
  const output = new AudioContext({ sampleRate: rate })
  const close = () => {
    for (const track of media.getTracks()) track.stop()
    for (const context of [input, output]) context.close().catch(() => {}) // one that never started may never close
  }
  try {
    const node = async (context, name, options) => {
      await context.audioWorklet.addModule(new URL('./sound-worklet.js', import.meta.url))
      const { port1, port2 } = new MessageChannel()
      const node = new AudioWorkletNode(context, name, options)
      node.port.postMessage(port2, [port2])
      return [node, port1]
    }
    const [reads, mic] = await node(input, 'rig-mic', { numberOfOutputs: 0, processorOptions: { rate } })
    const [plays, speaker] = await node(output, 'rig-speaker', { numberOfInputs: 0, outputChannelCount: [1] })
    input.createMediaStreamSource(media).connect(reads)
    plays.connect(output.destination)
    await Promise.all([startSound(input), startSound(output)])
    return { mic, speaker, latency: latencyOf(output) * 1000, close }
  } catch (error) { close(); throw error }
}

/** A device that says nothing for this long is not taken to have played more. */
const TRUST_MS = 200

/**
 * Plays a call on the `speaker` of `openSound`, from any thread. Its clock is the device's: the audio
 * thread tells its time and it is carried on for a moment, so `heard` is right to a few milliseconds.
 * Wait for `ready` before a call.
 */
export class PortPlayer extends Player {
  #port; #latency
  #ids = 0
  constructor(port, latency = 0) {
    let told
    let best = 0
    super(() => {
      if (told) best = Math.max(best, told.time + Math.min(performance.now() - told.at, TRUST_MS) - latency)
      return best
    }, 60)
    this.#port = port
    this.#latency = latency
    this.ready = new Promise(resolve => {
      port.onmessage = ({ data: time }) => { told = { time, at: performance.now() }; resolve() }
    })
  }
  started(sound) {
    sound.id = ++this.#ids
    const { buffer, byteOffset, byteLength } = sound.data
    const samples = new Int16Array(buffer.slice(byteOffset, byteOffset + (byteLength & ~1)))
    this.#port.postMessage({ start: sound.id, at: sound.start + this.#latency, samples }, [samples.buffer])
  }
  stopped(sound) { this.#port.postMessage({ stop: sound.id }) }
}
