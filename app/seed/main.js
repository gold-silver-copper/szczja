// The interface. Agents may rewrite all of it. It draws the views it is sent and keeps nothing.
import { draw, element } from 'app/draw.js'
import { light } from 'app/field.js'
import { connect } from 'host/rpc.js'

const field = element('div', '')
field.id = 'field'
field.ariaHidden = 'true'
const name = element('pre', '')
name.id = 'name'
name.ariaHidden = 'true'
const page = document.createElement('main')
const team = element('aside', '')
const box = Object.assign(document.createElement('textarea'), { rows: 1, placeholder: 'What should I become?', ariaLabel: 'Message' })
const state = element('span', 'state')
const stop = Object.assign(element('button', '', 'Stop'), { type: 'button', hidden: true })
const send = element('button', 'send', 'Send ↵')
const form = element('form', '', box, element('p', '', state, stop, send))
const ideas = element('p', 'ideas', ...['Paint the fox', 'Make it violet'].map(idea => Object.assign(element('button', '', idea), { type: 'button', onclick() { box.value = idea; form.requestSubmit() } })))
document.body.append(field, name, page, team, form)
light(field, name)

let view = null
const addresses = new Map()
/** The address of an artifact, fetched once. */
const picture = ref => {
  if (!addresses.has(ref.id)) addresses.set(ref.id, agents.call('artifact', { id: ref.id }).then(bytes => URL.createObjectURL(new Blob([bytes], { type: ref.media }))))
  return addresses.get(ref.id)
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

/** What an agent does now, in a word, or nothing. A tool is told before the model that waits for it. */
const doing = ({ open }) => [['tool', 'working'], ['chat', 'thinking'], ['turn', 'thinking'], ['voice', 'call']].find(([kind]) => open.some(span => span.kind === kind))?.[1]

const members = new Map()
/** Another agent: one line that opens to all it said and did. */
function member(agent) {
  if (!members.has(agent.name)) {
    const node = element('details', 'step', element('summary', '', element('span', '', agent.name), element('span', 'about')), element('div', ''))
    node.ontoggle = show
    members.set(agent.name, node)
  }
  const node = members.get(agent.name)
  const now = doing(agent)
  node.dataset.state = now ? 'running' : 'done'
  node.querySelector('.about').textContent = now ?? 'done'
  node.lastChild.replaceChildren(...node.open ? draw(agent, picture) : [])
  return node
}

function show() {
  const lead = main()
  const isHome = !lead?.log.length && !lead?.waiting.length && !lead?.open.length
  const others = view.agents.filter(agent => agent !== lead)
  document.body.classList.toggle('home', isHome)
  const now = lead && doing(lead)
  if (now) document.body.dataset.state = now
  else delete document.body.dataset.state
  state.textContent = { working: 'working', thinking: 'thinking', call: 'on a call' }[now] ?? ''
  stop.hidden = !now || now === 'call'
  box.placeholder = isHome ? 'What should I become?' : 'Message'
  page.replaceChildren(...lead ? draw(lead, picture) : [])
  team.replaceChildren(...others.filter(({ log, waiting, open }) => log.length || waiting.length || open.length).map(member))
  if (isHome && others.length) form.after(ideas)
  else ideas.remove()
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
    const agent = view.agents.find(agent => agent.name === name)
    if (kind !== 'text' || !agent) return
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
  atEnd = true
  agents.call('send', { agent: main().name, text }).catch(error => { box.value = text; box.setCustomValidity(error.message); box.reportValidity(); box.setCustomValidity('') })
}
box.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit() }
}
stop.onclick = () => agents.call('stop', { agent: main().name }).then(back => { box.value = [...back, box.value].filter(Boolean).join('\n') })
box.focus()
