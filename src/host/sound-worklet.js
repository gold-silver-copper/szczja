/** Averages the device's samples down to the wanted rate and posts them as PCM, 100 ms at a time. */
registerProcessor('rig-mic', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate } }) {
    super()
    this.port.onmessage = ({ data }) => { this.out = data }
    this.step = rate / sampleRate
    this.samples = new Int16Array(Math.round(rate / 10))
    this.at = 0
    this.phase = 0
    this.sum = 0
    this.count = 0
  }
  process([[channel]]) {
    for (const sample of channel ?? []) {
      this.sum += sample
      this.count++
      this.phase += this.step
      if (this.phase < 1) continue
      this.phase -= 1
      this.samples[this.at++] = Math.max(-1, Math.min(1, this.sum / this.count)) * 32767
      this.sum = this.count = 0
      if (this.at < this.samples.length) continue
      this.out?.postMessage(this.samples.slice().buffer)
      this.at = 0
    }
    return true
  }
})

/** Plays each sound at its time and tells what time it is. One that comes late is joined where it should be by now. */
registerProcessor('rig-speaker', class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.sounds = new Map()
    this.told = -Infinity
    this.port.onmessage = ({ data: port }) => {
      this.out = port
      port.onmessage = ({ data: { start, stop, at, samples } }) => {
        if (stop !== undefined) this.sounds.delete(stop)
        else this.sounds.set(start, { from: Math.round(at / 1000 * sampleRate), samples })
      }
    }
  }
  process(_, [[channel]]) {
    for (const [id, { from, samples }] of this.sounds) {
      const first = currentFrame - from
      if (first >= samples.length) { this.sounds.delete(id); continue }
      for (let at = Math.max(0, -first); at < channel.length && first + at < samples.length; at++) channel[at] += samples[first + at] / 32768
    }
    if (this.out && currentFrame - this.told >= sampleRate / 50) {
      this.told = currentFrame
      this.out.postMessage(currentTime * 1000)
    }
    return true
  }
})
