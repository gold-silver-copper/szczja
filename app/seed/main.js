// The interface. Agents may rewrite all of it. It draws the views it is sent and keeps nothing.
import { draw } from 'app/draw.js'
import { connect } from 'host/rpc.js'

const page = document.createElement('main')
const form = document.createElement('form')
const box = Object.assign(document.createElement('textarea'), { rows: 2, placeholder: 'Message', ariaLabel: 'Message' })
const send = Object.assign(document.createElement('button'), { textContent: 'Send' })
const stop = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Stop' })
form.append(box, send, stop)
document.body.append(page, form)

let view = null
const images = new Map()
/** The address of an artifact, fetched once. */
const picture = ref => {
  if (!images.has(ref.id)) images.set(ref.id, agents.call('artifact', { id: ref.id }).then(bytes => URL.createObjectURL(new Blob([bytes], { type: ref.media }))))
  return images.get(ref.id)
}

const main = () => view?.agents.find(({ parent }) => !parent)

/** Whether the end is in view. It stays there, also when a picture arrives later and makes room for itself. */
let atEnd = true
let place = 0
const stay = () => { if (atEnd) { page.scrollTop = page.scrollHeight; place = page.scrollTop } }
page.addEventListener('scroll', () => { // it comes late, and a page that grew meanwhile was not scrolled
  if (page.scrollHeight - page.scrollTop - page.clientHeight < 80) atEnd = true
  else if (page.scrollTop < place) atEnd = false
  place = page.scrollTop
})
page.addEventListener('load', stay, true)

function show() {
  page.replaceChildren(...view.agents.toReversed().map(agent => draw(agent, picture))) // the one you talk to is next to the box
  stay()
}

const agents = connect(host, {
  view(next) {
    const first = !view
    view = next
    show()
    if (first) ready()
  },
  /** A piece of a reply that is being written. The next view has it too. */
  delta({ agent: name, effect, kind, text }) {
    if (kind !== 'text') return
    const agent = view.agents.find(agent => agent.name === name)
    if (agent.partial?.effect !== effect) agent.partial = { effect, parts: [] }
    const last = agent.partial.parts.at(-1)
    if (last?.type === 'text') last.text += text
    else agent.partial.parts.push({ type: 'text', text })
    show()
  },
})

form.onsubmit = event => {
  event.preventDefault()
  const text = box.value
  if (!text.trim() || !main()) return
  box.value = ''
  agents.call('send', { agent: main().name, text }).catch(error => { box.value = text; box.setCustomValidity(error.message); box.reportValidity(); box.setCustomValidity('') })
}
box.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit() }
}
stop.onclick = () => agents.call('stop', { agent: main().name }).then(back => { box.value = [...back, box.value].filter(Boolean).join('\n') })
