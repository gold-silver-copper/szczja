// The interface. Agents may rewrite all of it. It draws the views it is sent and keeps nothing.
import { draw } from 'app/draw.js'

const page = document.createElement('main')
const form = document.createElement('form')
const box = Object.assign(document.createElement('textarea'), { rows: 2, placeholder: 'Message', ariaLabel: 'Message' })
const send = Object.assign(document.createElement('button'), { textContent: 'Send' })
const stop = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Stop' })
form.append(box, send, stop)
document.body.append(page, form)

let view = null
const waiting = new Map()
let asked = 0

/** Asks the host for something and resolves with its answer. */
function ask(message) {
  return new Promise((resolve, reject) => {
    waiting.set(++asked, { resolve, reject })
    host.postMessage({ ...message, request: asked })
  })
}
const images = new Map()
/** The address of an artifact, fetched once. */
const picture = ref => {
  if (!images.has(ref.id)) images.set(ref.id, ask({ type: 'artifact', id: ref.id }).then(bytes => URL.createObjectURL(new Blob([bytes], { type: ref.media }))))
  return images.get(ref.id)
}

const main = () => view?.agents.find(({ parent }) => !parent)

function show() {
  const end = page.scrollHeight - page.scrollTop - page.clientHeight < 80
  page.replaceChildren(...view.agents.map(agent => draw(agent, picture)))
  if (end) page.scrollTop = page.scrollHeight
}

host.onmessage = ({ data }) => {
  if (data.type === 'reply') {
    const { resolve, reject } = waiting.get(data.request) ?? {}
    waiting.delete(data.request)
    if (data.error) reject?.(new Error(data.error)); else resolve?.(data.value)
  } else if (data.type === 'view') {
    const first = !view
    view = data.view
    show()
    if (first) ready()
  } else if (data.type === 'delta' && view) {
    const agent = view.agents.find(({ name }) => name === data.agent)
    if (agent.partial?.effect !== data.effect) agent.partial = { effect: data.effect, parts: [] }
    const last = agent.partial.parts.at(-1)
    if (data.kind === 'text' && last?.type === 'text') last.text += data.text
    else if (data.kind === 'text') agent.partial.parts.push({ type: 'text', text: data.text })
    show()
  }
}

form.onsubmit = event => {
  event.preventDefault()
  const text = box.value
  if (!text.trim() || !main()) return
  box.value = ''
  ask({ type: 'send', agent: main().name, text }).catch(error => { box.value = text; box.setCustomValidity(error.message); box.reportValidity(); box.setCustomValidity('') })
}
box.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit() }
}
stop.onclick = () => ask({ type: 'stop', agent: main().name }).then(back => { box.value = [...back, box.value].filter(Boolean).join('\n') })
