import { RigError } from '../errors.js'

const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

/** A store in IndexedDB, one session writer at a time across tabs. */
export async function browserStore(name = 'rig') {
  const opening = indexedDB.open(name, 1)
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('values')
    opening.result.createObjectStore('logs', { autoIncrement: true }).createIndex('log', 'log')
  }
  const db = await done(opening)
  db.onversionchange = () => db.close()

  /** Resolves once the transaction is on disk, not when its request succeeded. */
  const write = (store, act) => new Promise((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite', { durability: 'strict' })
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('It was not written'))
    act(transaction.objectStore(store))
  })

  return {
    get: key => done(db.transaction('values').objectStore('values').get(key)),
    set: (key, value) => write('values', values => values.put(value, key)),
    delete: key => write('values', values => values.delete(key)),
    append: (log, record) => write('logs', logs => logs.add({ log, record })),
    read: async log => (await done(db.transaction('logs').objectStore('logs').index('log').getAll(log))).map(({ record }) => record),
    lock: key => new Promise((resolve, reject) => {
      navigator.locks.request(`${name}:${key}`, { ifAvailable: true }, held => {
        if (!held) return void reject(new RigError('busy', `${key} is open in another tab`))
        return new Promise(release => { resolve(async () => { release() }) })
      }).catch(reject)
    }),
  }
}
