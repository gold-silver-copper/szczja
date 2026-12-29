export function run({ what, text }) {
  if (what === 'loop') while (true) {}
  if (what === 'beat') {
    const channel = new BroadcastChannel('worker-tool')
    setInterval(() => channel.postMessage('beat'), 5)
    return new Promise(() => {})
  }
  if (what === 'throw') throw new Error('it went wrong')
  if (what === 'odd') return () => {}
  return [text, { type: 'text', text: 'and more' }]
}
