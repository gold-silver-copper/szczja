/**
 * What holds of every voice call and every journal, whatever happened in it. A law reads the record
 * alone and returns what broke it, or nothing. Run them on your own provider's calls.
 */
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1).get(key)

/** Judges the events of a voice session, in order. */
export function judgeVoice(events) {
  const broken = []
  const say = (at, law, why) => broken.push({ at, law, why })
  const replies = new Map()
  const calls = new Set()
  let ready = 0
  let last = 0
  let ended = false
  events.forEach((event, at) => {
    const { type } = event
    const reply = replies.get(event.reply)
    if (ended) say(at, 'one-end', `${type} came after the end`)
    if (type === 'ready' && ++ready > 1) say(at, 'ready-first', 'it was ready twice')
    if (!ready && !['ready', 'error', 'ended'].includes(type)) say(at, 'ready-first', `${type} came before it was ready`)
    if (event.reply !== undefined && type !== 'reply.started' && !reply) return say(at, 'sound-has-a-home', `${type} names reply ${event.reply}, which never began`)
    if (type === 'reply.started') {
      if (event.reply !== ++last) say(at, 'reply-closes', `reply ${event.reply} began, not ${last}`)
      replies.set(event.reply, { open: true, ms: 0, cut: false, settled: false })
    } else if (type === 'audio') {
      if (!reply.open) say(at, 'sound-has-a-home', 'sound came after its reply ended')
      if (reply.cut) say(at, 'cut-means-quiet', 'a reply that was cut gave more sound')
      if (Math.abs(event.at - reply.ms) > 0.01) say(at, 'sound-is-whole', `sound at ${event.at} ms follows ${reply.ms} ms`)
      reply.ms = event.at + event.ms
    } else if (type === 'reply.cut') {
      if (reply.cut) say(at, 'cut-means-quiet', 'a reply was cut twice')
      if (event.ms > reply.ms + 0.01 || event.ms < 0) say(at, 'cut-is-honest', `${event.ms} ms were heard of ${reply.ms} ms`)
      if (!reply.open && reply.ms && event.ms >= Math.floor(reply.ms) && reply.ms - event.ms < 0.01) say(at, 'no-false-cut', 'a reply was cut that was heard to its end')
      reply.cut = true
    } else if (type === 'reply.ended') {
      if (!reply.open) say(at, 'reply-closes', 'a reply ended twice')
      if (reply.cut !== (event.status === 'cut')) say(at, 'cut-is-honest', `a reply ended as ${event.status}`)
      reply.open = false
      reply.status = event.status
    } else if (type === 'call') {
      const id = `${event.reply}/${event.call}`
      if (calls.has(id)) say(at, 'call-once', `${id} was told twice`)
      if (reply.open || reply.status !== 'completed') say(at, 'call-once', `${id} was told of a reply that did not end in order`)
      calls.add(id)
    } else if (type === 'reply.settled') {
      if (reply.open || reply.settled) say(at, 'reply-closes', 'a reply settled twice or before its end')
      if (reply.cut !== (event.status === 'cut')) say(at, 'cut-is-honest', `a reply settled as ${event.status}`)
      reply.settled = true
    } else if (type === 'ended') {
      ended = true
      for (const [n, { open, settled }] of replies) if (open || !settled) say(at, 'reply-closes', `the call ended before reply ${n}`)
    }
  })
  return broken
}

/**
 * Judges the facts of a journal. It shares no code with the reducer that wrote them. With `whole`
 * nothing may be left open, as after a restart or once every agent is idle.
 */
export function judgeJournal(facts, { whole = true } = {}) {
  const broken = []
  const say = (at, law, why) => broken.push({ at, law, why })
  const spans = new Map()
  const slots = new Map()
  const used = new Map()
  const sent = new Set()
  let last = 0
  const within = n => [...spans].filter(([, { parent, open }]) => open && parent === n)
  facts.forEach((fact, at) => {
    const { n = at + 1, type, kind, parent, reply, writes, of, message } = fact
    if (!Number.isSafeInteger(n) || n <= last) say(at, 'one-number-each', `${n} came after ${last}`)
    last = Math.max(last, n)
    if (type === 'message') sent.add(n)
    if (type === 'began') {
      if (parent !== undefined && !spans.get(parent)?.open) say(at, 'nothing-after-the-end', `${n} is in ${parent}, which is not open`)
      if (reply !== undefined && count(slots, `${reply}/${fact.at}`) > 1) say(at, 'one-result-per-call', `call ${fact.at} of reply ${reply} was taken twice`)
      if (kind === 'tool' && !fact.outcome) for (const [other, one] of within(parent)) {
        if (one.kind === 'tool' && (one.writes || writes)) say(at, 'writes-are-alone', `${n} ran beside ${other}`)
      }
      spans.set(n, { kind, parent, writes, open: !fact.outcome })
    } else if (type === 'ended') {
      if (!spans.get(of)?.open) say(at, 'ends-once', `${of} ended and was not open`)
      for (const [inside] of within(of)) say(at, 'nothing-after-the-end', `${of} ended before ${inside}`)
      if (spans.has(of)) spans.get(of).open = false
    } else if (type === 'taken' || type === 'recalled') {
      if (!sent.has(message)) say(at, 'messages-are-kept', `message ${message} was never sent`)
      if (count(used, message) > 1) say(at, 'messages-are-kept', `message ${message} was used twice`)
    }
  })
  if (whole) for (const [n, { open }] of spans) if (open) say(facts.length, 'ends-once', `${n} never ended`)
  return broken
}
