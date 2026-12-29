/** Server-sent events of a byte stream, as `{ event, data }`, whatever the chunks and line ends. */
export async function* sse(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let event = ''
  let data = []
  let over = false
  try {
    while (!over) {
      const { done, value } = await reader.read()
      over = done
      buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true })
      while (true) {
        const end = /\r\n|\n|\r/.exec(buffer)
        if (!end || (end[0] === '\r' && end.index === buffer.length - 1)) break // it may be half of \r\n
        const line = buffer.slice(0, end.index)
        buffer = buffer.slice(end.index + end[0].length)
        if (!line) {
          if (data.length) yield { event, data: data.join('\n') }
          event = ''
          data = []
          continue
        }
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        const content = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (field === 'data') data.push(content)
        else if (field === 'event') event = content
      }
    }
  } finally { reader.cancel().catch(() => {}) }
}
