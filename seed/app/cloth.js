// The needlework is that of mogy.la, and comes from there. Each chat is a seed, so each has a border of its own.
const SITE = 'https://mogy.la/needlework/'
const trim = document.getElementById('trim')
let sew = () => {}
new ResizeObserver(() => sew()).observe(trim)

/** Embroiders the page for one chat. Without a connection the cloth stays plain. */
export async function dress(id) {
  const seed = [...id].reduce((sum, letter) => Math.imul(sum ^ letter.codePointAt(0), 16777619) >>> 0, 2166136261)
  const mine = sew = () => {}
  const [{ border }, { weaveTowel }] = await Promise.all(['borders', 'towel'].map(name => import(`${SITE}${name}.js`)))
  if (mine !== sew) return // another chat was opened meanwhile
  sew = () => border(trim, seed, seed % 10 + 1)
  sew()
  weaveTowel(document.getElementById('towel'), seed)
}
