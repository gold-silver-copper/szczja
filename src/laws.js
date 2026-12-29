/**
 * What holds of every voice call and every journal, whatever happened in it. A law reads the record
 * alone and returns what broke it, or nothing. Run them on your own provider's calls.
 */
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1).get(key)

/** Judges the events of a `VoiceSession`, in order. */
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
  const effects = new Map()
  const slots = new Map()
  const turns = new Map()
  const accepted = new Set()
  const gone = new Map()
  let highest = 0
  facts.forEach((fact, at) => {
    const { type, effect, turn } = fact
    if (type === 'effect.started' || type === 'effect.refused') {
      if (!(effect > highest)) say(at, 'runs-once', `effect ${effect} came again`)
      highest = Math.max(highest, effect)
      if (turn !== undefined && turns.get(turn)?.open !== true) say(at, 'nothing-after-the-end', `effect ${effect} belongs to turn ${turn}, which is not open`)
      if (fact.at !== undefined && turn !== undefined && count(slots, `${fact.reply}/${fact.at}`) > 1) say(at, 'one-result-per-call', `call ${fact.at} of reply ${fact.reply} was taken twice`)
      const group = turn ?? (fact.voice && `voice ${fact.voice.id}`)
      effects.set(effect, { open: type === 'effect.started', turn, group, writes: fact.writes })
      if (type === 'effect.started' && fact.kind === 'tool') for (const [other, one] of effects) {
        if (other !== effect && one.open && one.tool && group !== undefined && one.group === group && (one.writes || fact.writes)) say(at, 'writes-are-alone', `effect ${effect} ran beside ${other}`)
      }
      effects.get(effect).tool = fact.kind === 'tool'
    } else if (type === 'effect.settled') {
      if (!effects.get(effect)?.open) say(at, 'settles-once', `effect ${effect} settled without running`)
      else effects.get(effect).open = false
    } else if (type === 'turn.started') {
      if (turns.has(turn)) say(at, 'turn-ends-once', `turn ${turn} began twice`)
      turns.set(turn, { open: true })
    } else if (type === 'turn.ended') {
      if (!turns.get(turn)?.open) say(at, 'turn-ends-once', `turn ${turn} ended twice`)
      turns.set(turn, { open: false })
      for (const [id, one] of effects) if (one.open && one.turn === turn) say(at, 'nothing-after-the-end', `turn ${turn} ended before effect ${id}`)
    } else if (type === 'message.accepted') accepted.add(fact.id)
    else if (type === 'message.taken' || type === 'message.recalled') {
      if (!accepted.has(fact.id)) say(at, 'messages-are-kept', `message ${fact.id} was never sent`)
      if (count(gone, fact.id) > 1) say(at, 'messages-are-kept', `message ${fact.id} was used twice`)
    }
  })
  if (whole) {
    for (const [id, { open }] of effects) if (open) say(facts.length, 'settles-once', `effect ${id} never settled`)
    for (const [id, { open }] of turns) if (open) say(facts.length, 'turn-ends-once', `turn ${id} never ended`)
  }
  return broken
}
