export function run({ what, text }) {
  if (what === 'loop') while (true) {}
  if (what === 'throw') throw new Error('it went wrong')
  if (what === 'odd') return () => {}
  return [text, { type: 'text', text: 'and more' }]
}
