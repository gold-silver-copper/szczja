// The name, cut stitch by stitch like that of mogy.la: the same strokes on the same grid, and its A.
const BONE = '#e8e2d2', GOLD = '#dcba67'

export function cutName(canvas) {
  [canvas.width, canvas.height] = [89, 19]
  const pen = canvas.getContext('2d')
  let ink = GOLD
  const box = (x, y, w, h) => { pen.fillStyle = ink; pen.fillRect(x, y, w, h) }
  const stroke = (x, y, X, Y, w = 2, h = 2) => {
    const length = Math.max(Math.abs(X - x), Math.abs(Y - y), 1)
    for (let i = 0; i <= length; i++) box(Math.round(x + (X - x) * i / length), Math.round(y + (Y - y) * i / length), w, h)
  }
  const stem = (x, y, end) => { box(x, y, 3, end - y + 1); stroke(x - 1, y + 1, x + 2, y - 2, 2, 1); stroke(x - 1, end + 1, x + 2, end - 2, 2, 1) }
  const s = x => { // no thin line inside as the others have, or it would be a dollar
    box(x + 1, 4, 3, 5); stroke(x + 1, 4, x + 6, 1); stroke(x + 6, 1, x + 11, 4); box(x + 11, 4, 2, 3)
    stroke(x + 2, 8, x + 10, 10, 2, 3); box(x + 10, 10, 3, 5)
    stroke(x + 10, 14, x + 5, 17); stroke(x + 5, 17, x, 14); box(x, 12, 2, 3)
  }
  const z = x => {
    stroke(x, 5, x + 3, 2); stroke(x + 3, 2, x + 7, 3); stroke(x + 7, 3, x + 11, 1); stroke(x + 10, 3, x + 2, 14, 3, 1)
    stroke(x + 2, 9, x + 10, 9, 1, 1); stroke(x, 16, x + 3, 14); stroke(x + 3, 14, x + 8, 16); stroke(x + 8, 16, x + 12, 13)
  }
  const c = x => {
    box(x, 5, 3, 10); stroke(x, 5, x + 6, 1); stroke(x + 6, 1, x + 10, 4); box(x + 9, 4, 3, 3)
    stroke(x, 13, x + 5, 17); stroke(x + 5, 17, x + 10, 14); box(x + 4, 6, 1, 8)
  }
  const j = x => { stem(x + 7, 3, 13); stroke(x + 1, 4, x + 4, 2); stroke(x + 4, 2, x + 7, 3); stroke(x + 8, 13, x + 4, 17); stroke(x + 4, 17, x, 14) }
  const a = x => { stem(x + 1, 6, 16); stem(x + 9, 4, 16); stroke(x + 1, 5, x + 7, 1); stroke(x + 7, 1, x + 10, 4); stroke(x + 2, 11, x + 10, 8) }
  s(1); ink = BONE; z(17); c(33); z(47); j(62); a(75)
}
