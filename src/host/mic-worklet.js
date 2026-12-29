/** Averages the device's samples down to the wanted rate and posts them as PCM, 100 ms at a time. */
registerProcessor('rig-mic', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate } }) {
    super()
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
      this.port.postMessage(this.samples.buffer.slice(0))
      this.at = 0
    }
    return true
  }
})
