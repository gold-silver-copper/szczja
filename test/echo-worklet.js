registerProcessor('echo', class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.port.onmessage = ({ data: port }) => { port.onmessage = ({ data }) => port.postMessage(data) }
  }
  process() { return true }
})
