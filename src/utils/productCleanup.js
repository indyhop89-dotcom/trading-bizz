// Finds products whose names look like the same thing written differently:
// "Polo T-Shirt" / "Polo Tshirt" / "polo t shirt" / "Polo T-Shirts".
// Two names are look-alikes when, after lower-casing, dropping spaces and
// punctuation and a trailing plural "s", they are equal — or differ by one
// character (typo) when long enough for that to be safe.

export function nameKey(name) {
  let k = String(name || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '')
  if (k.length > 4 && k.endsWith('s') && !k.endsWith('ss')) k = k.slice(0, -1)
  return k
}

// true when a and b differ by at most one insert / delete / substitution
export function withinOneEdit(a, b) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

/** products: [{ name, ... }] → [[product, product, ...], ...] groups of 2+ look-alikes */
export function lookAlikeGroups(products, { typoMinLength = 8 } = {}) {
  const list = (products || []).filter(p => p?.name)
  const keys = list.map(p => nameKey(p.name))
  const parent = list.map((_, i) => i)
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const join = (a, b) => { parent[find(a)] = find(b) }

  const byKey = new Map()
  keys.forEach((k, i) => { if (byKey.has(k)) join(i, byKey.get(k)); else byKey.set(k, i) })
  const uniq = [...byKey.entries()]
  for (let x = 0; x < uniq.length; x++) {
    for (let y = x + 1; y < uniq.length; y++) {
      const [ka, ia] = uniq[x], [kb, ib] = uniq[y]
      if (Math.min(ka.length, kb.length) >= typoMinLength && withinOneEdit(ka, kb)) join(ia, ib)
    }
  }
  const groups = new Map()
  list.forEach((p, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(p) })
  return [...groups.values()].filter(g => g.length > 1)
    .map(g => g.sort((a, b) => a.name.localeCompare(b.name)))
    .sort((a, b) => a[0].name.localeCompare(b[0].name))
}
