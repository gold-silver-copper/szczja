/**
 * A stage without a page, for every runtime: `main.js` runs as a function with `host`, `ready` and
 * `screen`, where it puts its `text` and how to `type`. It contains nothing.
 */
export function fakeStage() {
  const frames = []
  return {
    frames,
    get shown() { return frames.filter(({ open, live, visible }) => open && live && visible) },
    async open({ files, port, live }) {
      let ready
      let failed
      const screen = { text: '', type: null }
      const frame = {
        live, screen, files, open: true, visible: false,
        ready: new Promise(resolve => { ready = resolve }),
        failed: new Promise(resolve => { failed = resolve }),
        show() { frame.visible = true },
        async type(text) { if (!screen.type) return false; screen.type(text); return true },
        async text() { return screen.text },
        close() { frame.open = false; port.close() },
      }
      frames.push(frame)
      try { new Function('host', 'ready', 'screen', files['main.js'])(port, ready, screen) } catch (error) { failed(error.message) }
      return frame
    },
  }
}

export const GOOD = `
let agent
host.onmessage = ({ data }) => {
  if (data.name !== 'view') return
  agent = data.value.agents[0].name
  screen.view = data.value
  screen.text = JSON.stringify(data.value)
  ready()
}
screen.type = text => host.postMessage({ id: 1, name: 'send', value: { agent, text } })
`
