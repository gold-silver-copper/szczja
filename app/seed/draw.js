const element = (name, className, ...children) => {
  const node = document.createElement(name)
  node.className = className
  node.append(...children)
  return node
}

const part = (value, picture) => {
  if (value.type === 'text') return element('p', '', value.text)
  if (value.type === 'call') return element('p', 'call', `${value.name}(${value.args})`)
  if (value.type !== 'image') return ''
  const image = Object.assign(document.createElement('img'), { alt: value.artifact.name ?? 'A picture' })
  picture(value.artifact).then(address => { image.src = address })
  return image
}

const entry = (value, picture) => {
  const parts = values => values.map(value => part(value, picture))
  switch (value.kind) {
    case 'message': return element('article', value.by === 'user' ? 'user' : 'agent', ...parts(value.parts))
    case 'reply': return element('article', 'reply', ...parts(value.message.parts), ...value.results.flatMap(result => result?.ok ? parts(result.value) : result ? [element('p', 'error', result.error.message)] : []))
    case 'heard': return element('article', 'user voice', value.text)
    case 'said': return element('article', 'reply voice', value.text, value.cut ? ` … (cut after ${(value.heard / 1000).toFixed(1)} s)` : '')
    case 'call': return element('article', 'call', `${value.name}: `, ...value.outcome?.ok ? parts(value.outcome.value) : [value.outcome?.error.message ?? 'running'])
    case 'ended': return value.outcome.ok ? '' : element('p', 'error', value.outcome.error.message)
    default: return ''
  }
}

/** One agent as a section. `picture(ref)` resolves to the address of an image. */
export function draw(agent, picture) {
  const { name, model, simulated, log, waiting, partial, open } = agent
  const now = kind => open.some(span => span.kind === kind)
  return element('section', '',
    element('h2', '', `${name} · ${model ?? 'voice only'}${simulated ? ' · simulated' : ''}${now('turn') ? ' · working' : ''}${now('voice') ? ' · on a call' : ''}`),
    ...log.map(value => entry(value, picture)),
    ...partial ? [element('article', 'reply', ...partial.parts.map(value => part(value, picture)))] : [],
    ...waiting.map(({ parts }) => element('article', 'user waiting', ...parts.map(value => part(value, picture)))))
}
