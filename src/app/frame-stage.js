/**
 * Runs each version in a sandboxed frame of its own. The frame has an opaque origin: it cannot reach
 * this page, its storage or its keys, and its own policy lets it connect to nothing. `page` is the
 * address of `frame.html`. This page's policy should have `frame-src 'self'`, so that a version
 * cannot leave for another site and take what it saw along.
 */
export function frameStage({ parent, page }) {
  return {
    async open({ files, port, live }) {
      const element = document.createElement('iframe')
      element.setAttribute('sandbox', 'allow-scripts allow-forms')
      element.title = live ? 'Interface' : 'Test of an interface'
      element.className = 'waiting' // it keeps its size: a hidden frame would lay out nothing
      element.inert = true
      const loaded = new Promise(resolve => { element.onload = resolve })
      element.src = page
      parent.append(element)
      const { port1: control, port2 } = new MessageChannel()
      const waiting = new Map()
      let asked = 0
      let ready
      let failed
      const frame = {
        ready: new Promise(resolve => { ready = resolve }),
        failed: new Promise(resolve => { failed = resolve }),
        show() { element.className = ''; element.inert = false },
        type: text => ask({ type: 'type', text }),
        text: () => ask({ type: 'text' }),
        close() { control.close(); element.remove() },
      }
      const ask = message => new Promise(resolve => {
        waiting.set(++asked, resolve)
        control.postMessage({ ...message, id: asked })
      })
      control.onmessage = ({ data }) => {
        if (data.type === 'ready') ready()
        else if (data.type === 'failed') failed(String(data.message).slice(0, 4000))
        else if (data.type === 'answer') { waiting.get(data.id)?.(data.value); waiting.delete(data.id) }
      }
      await loaded
      element.contentWindow.postMessage({ files }, '*', [port, port2]) // an opaque origin has no name
      return frame
    },
  }
}
