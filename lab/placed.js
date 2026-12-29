/** A journal whose facts carry numbers, as one whose places are the numbers. */
export function placed(facts) {
  if (facts.every(({ n }) => n !== undefined)) return facts
  const place = new Map(facts.map((fact, index) => [fact.n ?? index + 1, index + 1]))
  const move = (fact, key) => fact[key] === undefined ? {} : { [key]: place.get(fact[key]) }
  return facts.map(fact => ({ ...fact, ...move(fact, 'of'), ...move(fact, 'parent'), ...move(fact, 'reply'), ...move(fact, 'turn'), ...fact.type === 'taken' || fact.type === 'recalled' ? move(fact, 'message') : {} }))
}
