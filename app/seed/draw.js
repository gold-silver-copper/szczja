// Turns what an agent said and did into nodes. Nothing here is ever read as HTML.
export const element = (name, className, ...children) => {
  const node = document.createElement(name)
  node.className = className
  node.append(...children)
  return node
}

const inline = text => text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map(piece => /^\*\*[^*]/.test(piece) && piece.length > 4 ? element('strong', '', piece.slice(2, -2)) : /^`[^`]/.test(piece) && piece.length > 2 ? element('code', '', piece.slice(1, -1)) : piece)

/** The Markdown that models write, or as much as has come of it: code, headings, lists and emphasis. */
function prose(text) {
  return text.split(/^ *```/m).flatMap((part, at) => {
    if (at % 2) return [element('pre', 'code', part.replace(/^[^\n]*\n?/, '').trimEnd())] // its first line names the language
    return part.split(/\n{2,}/).filter(block => block.trim()).flatMap(block => {
      const out = []
      let lines = []
      const flush = () => { if (lines.length) out.push(element('p', '', ...inline(lines.join('\n')))); lines = [] }
      for (const line of block.replace(/^\n+|\s+$/g, '').split('\n')) {
        const [, mark, item] = /^ *([-*]|\d+[.)]) +(.*)/.exec(line) ?? []
        const heading = /^#{1,6} +(.*)/.exec(line)?.[1]
        if (mark === undefined && heading === undefined) { lines.push(line); continue }
        flush()
        out.push(mark === undefined ? element('h3', '', ...inline(heading)) : element('p', 'item', element('span', 'mark', /\d/.test(mark) ? mark : '·'), element('span', '', ...inline(item))))
      }
      flush()
      return out
    })
  })
}

function image(ref, picture) {
  const node = Object.assign(document.createElement('img'), { alt: ref.name ?? 'A picture' })
  picture(ref).then(address => { node.src = address })
  return node
}
const images = (parts, picture) => parts.filter(({ type }) => type === 'image').map(({ artifact }) => image(artifact, picture))
const words = parts => parts.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n')
const read = args => { try { return JSON.parse(args) } catch { return {} } }

/** A tool that was used: one line that opens, and under it the pictures it gave. */
function step(name, args, outcome, picture) {
  const about = Object.values(args ?? {}).find(value => typeof value === 'string' && !value.startsWith('sha256-')) ?? ''
  const said = outcome?.ok ? words(outcome.value) : ''
  const node = element('details', 'step', element('summary', '', element('span', '', name.replaceAll('_', ' ')), element('span', 'about', about)),
    element('pre', 'code', [JSON.stringify(args ?? {}, null, 2), said].filter(Boolean).join('\n\n')))
  node.dataset.state = outcome ? outcome.ok ? 'done' : 'failed' : 'running'
  return [node, ...outcome?.ok ? images(outcome.value, picture) : outcome ? [element('p', 'error', outcome.error.message)] : []]
}

function entry(value, picture) {
  switch (value.kind) {
    case 'message': return [element('h2', value.by === 'user' ? '' : 'agent', words(value.parts)), ...images(value.parts, picture)]
    case 'reply': {
      const calls = value.message.parts.filter(({ type }) => type === 'call')
      return [...prose(words(value.message.parts)), ...value.stopped ? [] : calls.flatMap(({ name, args }, at) => step(name, read(args), value.results[at], picture))]
    }
    case 'heard': return [element('h2', 'voice', value.text)]
    case 'said': return [element('p', 'voice', value.text, value.cut ? element('span', 'note', ` … (cut after ${(value.heard / 1000).toFixed(1)} s)`) : '')]
    case 'call': return step(value.name, value.input?.args, value.outcome, picture)
    case 'ended': return value.outcome.ok || value.outcome.error.code === 'recalled' ? [] : [element('p', 'error', value.outcome.error.message)]
    default: return []
  }
}

const drawn = new Map()
/** The nodes of one agent. What did not change keeps its node, so a picture stays loaded and an open step open. */
export function draw({ name, log, waiting, partial }, picture) {
  const nodes = log.flatMap(value => {
    const key = `${name}/${value.kind}/${value.n}`
    const text = JSON.stringify(value)
    if (drawn.get(key)?.text !== text) drawn.set(key, { text, nodes: entry(value, picture) })
    return drawn.get(key).nodes
  })
  const live = partial ? prose(partial.parts.filter(({ type }) => type === 'text').map(({ text }) => text).join('')) : []
  live.at(-1)?.classList.add('live')
  return [...nodes, ...live, ...waiting.map(({ parts }) => element('h2', 'waiting', words(parts)))]
}
