// A tree is a Map of path -> text. `work` is what the agent edits, `test` is a copy
// of it that is being tested, `live` is what runs, `seed` is what the site shipped. Snapshots are versions of `live`.
let opening
const open = () => opening ??= new Promise((resolve, reject) => {
  const request = indexedDB.open('szczja-pi', 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore('trees')
    request.result.createObjectStore('kv')
    request.result.createObjectStore('snapshots', { keyPath: 'id', autoIncrement: true })
  }
  request.onsuccess = () => {
    request.result.onversionchange = () => request.result.close() // another tab erases everything
    resolve(request.result)
  }
  request.onerror = () => reject(request.error)
})

const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

async function transact(names, mode, body) {
  const db = await open()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode)
    let result
    transaction.oncomplete = () => resolve(result)
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
    body(...names.map(name => transaction.objectStore(name))).then(
      value => { result = value },
      error => { reject(error); try { transaction.abort() } catch {} },
    )
  })
}
const everything = body => transact(['trees', 'snapshots', 'kv'], 'readwrite', body)

export const get = key => transact(['kv'], 'readonly', kv => done(kv.get(key)))
export const set = (key, value) => transact(['kv'], 'readwrite', kv => done(kv.put(value, key)))
export const remove = key => transact(['kv'], 'readwrite', kv => done(kv.delete(key)))
export const tree = name => transact(['trees'], 'readonly', trees => done(trees.get(name)))
export const replaceWork = next => transact(['trees'], 'readwrite', trees => done(trees.put(next, 'work')))

export const updateWork = change => transact(['trees'], 'readwrite', async trees => {
  const work = await done(trees.get('work'))
  const result = change(work)
  trees.put(work, 'work')
  return result
})

export const changes = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort()

/** Whether there is anything to run, whatever a broken version may have put there. */
export const sound = tree => tree instanceof Map && typeof tree.get('app/index.html') === 'string'

const KEEP = 40

/** Puts `files` under `names`, `live` among them, as a new version. */
async function enter(label, files, names, trees, snapshots, kv) {
  for (const name of names) trees.put(files, name)
  const before = await done(kv.get('head'))
  kv.put(await done(snapshots.add({ label, time: Date.now(), tree: files, before })), 'head')
  const ids = await done(snapshots.getAllKeys())
  // The first snapshot is the original, and always stays. So does the one to go back to.
  for (const old of ids.slice(1, Math.max(1, ids.length - KEEP + 1))) if (old !== before) snapshots.delete(old)
}

/** What the site ships: on the first visit, as an update, or to start over. With `work` only if that is still the draft. */
export const plant = (label, seed, work) => everything(async (trees, snapshots, kv) => {
  if (work && changes(work, await done(trees.get('work'))).length) throw new Error('The draft changed meanwhile.')
  await enter(label, seed, ['seed', 'live', 'work'], trees, snapshots, kv)
})

/** Copies the draft, or `tree`, to `test`: what is tested, and then promoted, whatever happens to the draft meanwhile. */
export const freeze = tree => transact(['trees', 'kv'], 'readwrite', async (trees, kv) => {
  const files = tree ?? await done(trees.get('work'))
  trees.put(files, 'test')
  return { files, head: await done(kv.get('head')) }
})

/**
 * Makes what `freeze` returned live, as a new version. Later edits stay in the draft. Refuses if another version went
 * live since, which this one would undo, or if it is not what `expected` says, if given: the text of each changed file.
 */
export const promote = (label, { files, head }, expected) => everything(async (trees, snapshots, kv) => {
  if (await done(kv.get('head')) !== head) throw new Error('Another version went live since the test. Look at the files again, then apply again.')
  const [live, work] = (await Promise.all(['live', 'work'].map(name => done(trees.get(name)))))
    .map((tree, i) => tree instanceof Map ? tree : new Map(i ? files : [])) // a broken version may have spoilt them
  const changed = changes(live, files)
  const strange = expected ? changed.filter(name => !expected.has(name) || expected.get(name) !== files.get(name)) : []
  if (strange.length) throw new Error(`The draft got changes that you did not make: ${strange.join(', ')}. Look at them, then apply again if they may go live too.`)
  // Where the draft is as the old version was, it has no edit of its own, and must not undo the new one later.
  for (const name of changed) if (work.get(name) === live.get(name)) files.has(name) ? work.set(name, files.get(name)) : work.delete(name)
  trees.put(work, 'work')
  await enter(label, files, ['live'], trees, snapshots, kv)
})

export const versions = () => transact(['snapshots', 'kv'], 'readonly', async (snapshots, kv) => {
  const [all, head] = [await done(snapshots.getAll()), await done(kv.get('head'))]
  return all.map(({ id, label, time }) => ({ id, label, time, current: id === head })).reverse()
})

export const restore = id => everything(async (trees, snapshots, kv) => {
  const { tree } = await done(snapshots.get(id))
  for (const name of ['live', 'work']) trees.put(tree, name)
  kv.put(id, 'head')
})

/**
 * Goes back from `failed` to the version before it, or to an older one if that is not sound. `work` keeps the broken
 * code, to be repaired. Nothing happens if something else is live by now, which `isLate` says.
 */
export const stepBack = failed => everything(async (trees, snapshots, kv) => {
  const all = await done(snapshots.getAll())
  const head = await done(kv.get('head'))
  if (head !== failed) return { isLate: true }
  const from = all.find(({ id }) => id === head)
  const older = all.filter(({ id, tree }) => id < from?.id && sound(tree))
  const to = older.find(({ id }) => id === from.before) ?? older.at(-1)
  if (!to) return null
  trees.put(to.tree, 'live')
  kv.put(to.id, 'head')
  return { from: from.label, to: to.label }
})

/** Deletes all of it, even if it cannot be opened any more. */
export async function erase() {
  (await opening?.catch(() => null))?.close()
  await done(indexedDB.deleteDatabase('szczja-pi'))
}

export function normalise(path) {
  const parts = String(path).split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..')) throw new Error(`Bad path: ${path}`)
  return parts.join('/')
}
