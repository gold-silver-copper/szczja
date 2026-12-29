import { connect } from '../host/rpc.js'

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
      const [ready, failed] = [Promise.withResolvers(), Promise.withResolvers()]
      const { port1, port2 } = new MessageChannel()
      const inside = connect(port1, { ready: () => ready.resolve(), failed: message => failed.resolve(String(message).slice(0, 4000)) })
      const rpc = await (await fetch(new URL('../host/rpc.js', import.meta.url))).text()
      await loaded
      element.contentWindow.postMessage({ files, rpc }, '*', [port, port2]) // an opaque origin has no name
      return {
        ready: ready.promise, failed: failed.promise,
        show() { element.className = ''; element.inert = false },
        type: text => inside.call('type', text),
        text: () => inside.call('text'),
        close() { port1.close(); element.remove() },
      }
    },
  }
}
