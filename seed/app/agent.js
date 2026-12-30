import { CUT_OFF, stream } from './ai.js'
import { takeBack } from './tool.js'
import { compact, isFull, measure, statedLimit, TOO_LONG, visible, WINDOW } from './compact.js'

/** Gives every tool call a result, so an interrupted chat can go on. */
export function repair(transcript) {
  const answered = new Set(transcript.filter(entry => entry.role === 'tool').map(entry => entry.id))
  return transcript.flatMap(entry => entry.role !== 'assistant' ? [entry] : [entry,
    ...entry.calls.filter(call => !answered.has(call.id)).map(({ id, name }) => ({ role: 'tool', id, name, text: 'Interrupted before it finished.' }))])
}

/** Corrects a chat whose last applied version did not go live after all. Returns the files that it would have changed. */
export function notLive({ transcript }) {
  const entry = transcript.findLast(({ files }) => files)
  if (!entry) return []
  const { files } = entry
  delete entry.files
  entry.text = takeBack(entry.text)
  return files
}

/**
 * Runs until the model stops calling tools. `chat` is `{ transcript, queue, resume }`
 * and is saved as it grows, with `drafted`, the files it changed that may not be live. A tool may return `{ text, after }`: `after` replaces
 * this page, so everything is saved first and the next page resumes the chat.
 */
export async function run({ chat, llm, model, effort, window = WINDOW, system, tools, context, signal, save, on, maxTurns = 60 }) {
  chat.resume = false
  chat.drafted ??= []
  chat.transcript = repair(chat.transcript)
  await save() // first, so that a crash here cannot resume again and again
  const touch = async name => { if (!chat.drafted.includes(name)) { chat.drafted.push(name); await save() } }
  const add = async entry => { chat.transcript.push(entry); on.entry?.(entry); await save() }

  const overhead = measure(system + JSON.stringify(tools))
  const onWait = seconds => on.state?.('waiting', `(it is busy, trying again in ${seconds}s)`)
  const shrink = async () => {
    on.state?.('writing', 'a summary of the earlier messages')
    const done = await compact({ chat, llm, model, window, signal, onWait })
    if (done) { await save(); on.redraw?.() }
    return done
  }
  let refused = false // the last request was too long
  let wasCutOff = false

  for (let turn = 0; turn < maxTurns; turn++) {
    while (chat.queue.length) await add({ role: 'user', text: chat.queue.shift() })
    if (isFull(chat.transcript, window, overhead)) await shrink()
    let message
    let partial = ''
    let thought = ''
    let written = 0
    let [began, thoughtFor] = [performance.now(), 0]
    on.state?.('waiting')
    try {
      for await (const part of stream({ llm, model, effort, system, tools, transcript: visible(chat.transcript), signal, onWait })) {
        if (part.message) message = part.message
        else if (part.thinking) { thought += part.thinking; on.state?.('thinking'); on.thinking?.(part.thinking) }
        else {
          thoughtFor ||= performance.now() - began
          if (part.text) { partial += part.text; on.state?.('writing'); on.writing?.(part.text) }
          else if (part.code != null) { written += part.code.length; on.state?.('coding', written > 200 ? `(${written.toLocaleString()} characters)` : '') }
        }
      }
    } catch (error) {
      if (!refused && !partial && TOO_LONG.test(`${error.code} ${error.message}`)) {
        refused = true
        window = Math.min(window, statedLimit(error.message) ?? window)
        if (await shrink()) continue
      }
      if (partial) await add({ role: 'assistant', text: partial, calls: [], stopped: true })
      if (error.code === CUT_OFF && !wasCutOff) {
        wasCutOff = true
        await add({ role: 'user', text: '[kernel] Your reply was cut off before it was complete, so none of its steps ran. Go on in smaller ones.' })
        continue
      }
      throw error
    }
    refused = false
    if (thought.trim()) message.thought = { text: thought.trim(), ms: Math.round(thoughtFor || performance.now() - began) }
    if (message.text.trim() || message.calls.length) await add(message) // providers refuse an empty one
    if (!message.calls.length) {
      if (chat.queue.length) continue
      const left = chat.drafted.length ? (await context.kernel.fs.changed()).filter(name => chat.drafted.includes(name)) : []
      const isHalf = chat.transcript.findLast(({ role }) => role === 'tool')?.error
      chat.drafted = [] // it is told once
      if (!left.length) return save()
      await add({ role: 'user', text: `[kernel] ${isHalf ? 'Your last step failed, so your change may be incomplete. ' : ''}What you changed is only in your draft (${left.join(', ')}), and the user still sees the old page. If they want it now, ${isHalf ? 'finish it and then ' : ''}call await apply(note). If they wanted to wait, or it cannot be done, say plainly that it is not live.` })
      continue
    }

    let after = null
    let hasFailed = false
    for (const call of message.calls) {
      const entry = { role: 'tool', id: call.id, name: call.name }
      if (after) entry.text = 'Skipped: the page is being replaced by the new version. Call this again.'
      else {
        signal?.throwIfAborted()
        on.running?.(call.id)
        on.state?.('working', call.name)
        const started = performance.now()
        // As many characters as the model reads tokens are about a quarter of its memory.
        const result = await runTool(tools, call, { ...context, signal, touch, most: window, refuse: hasFailed && 'An earlier step of this reply failed. Read what went wrong and mend it, then call apply.' })
        entry.text = result.text
        entry.ms = Math.round(performance.now() - started)
        if (result.error) entry.error = hasFailed = true
        after = result.after ?? null
        if (result.files) entry.files = result.files
      }
      await add(entry)
    }
    if (after) {
      signal?.throwIfAborted()
      chat.resume = true
      chat.drafted = []
      await save()
      try { return await after() } catch (error) {
        chat.resume = false
        chat.drafted = notLive(chat)
        on.redraw?.()
        await add({ role: 'user', text: `[kernel] The new version did not go live: ${error.message}` })
      }
    }
  }
  throw new Error(`Stopped after ${maxTurns} steps. Send a message to continue.`)
}

async function runTool(tools, { name, args }, context) {
  const tool = tools.find(candidate => candidate.name === name)
  if (!tool) return { text: `There is no tool called ${name}`, error: true }
  let given
  try { given = JSON.parse(args || '{}') } catch { return { text: 'The arguments were not whole JSON. Send the call again.', error: true } }
  return tool.run(Object(given), context)
}
