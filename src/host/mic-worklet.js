registerProcessor('rig-mic', class extends AudioWorkletProcessor {
  #samples = new Int16Array(Math.round(sampleRate / 10))
  #at = 0
  process([[channel]]) {
    for (const sample of channel ?? []) {
      this.#samples[this.#at++] = Math.max(-1, Math.min(1, sample)) * 32767
      if (this.#at < this.#samples.length) continue
      const { buffer } = this.#samples
      this.port.postMessage(buffer.slice(0))
      this.#at = 0
    }
    return true
  }
})
