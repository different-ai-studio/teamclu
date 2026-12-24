/** Extract readable text from an RTF document for in-app preview. */

const SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'footer',
  'headerl',
  'headerr',
  'footerl',
  'footerr',
  'footnote',
])

export function extractRtfText(source: string): string {
  const input = source.replace(/^\uFEFF/, '')
  if (!/^\{\\rtf/i.test(input.trimStart())) {
    throw new Error('Not an RTF document')
  }

  let i = 0
  let out = ''
  const stack: Array<{ skip: boolean }> = [{ skip: false }]

  const current = () => stack[stack.length - 1] ?? { skip: false }

  while (i < input.length) {
    const ch = input[i]
    if (ch === '{') {
      stack.push({ skip: current().skip })
      i++
      continue
    }
    if (ch === '}') {
      if (stack.length > 1) stack.pop()
      i++
      continue
    }
    if (ch === '\\') {
      i++
      if (i >= input.length) break
      const next = input[i]
      if (next === '\\' || next === '{' || next === '}') {
        if (!current().skip) out += next
        i++
        continue
      }
      if (next === "'") {
        const hex = input.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex) && !current().skip) {
          out += String.fromCharCode(parseInt(hex, 16))
        }
        i += 3
        continue
      }
      if (next === '*') {
        current().skip = true
        i++
        continue
      }
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(input.slice(i))
      if (!match) {
        i++
        continue
      }
      const word = match[1].toLowerCase()
      const arg = match[2] ? Number(match[2]) : null
      i += match[0].length
      if (SKIP_DESTINATIONS.has(word)) {
        current().skip = true
        continue
      }
      if (current().skip) continue
      if (word === 'par' || word === 'line') out += '\n'
      else if (word === 'tab') out += '\t'
      else if (word === 'u' && arg != null) {
        const code = arg < 0 ? arg + 65536 : arg
        out += String.fromCharCode(code)
        if (input[i] === '?') i++
      }
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (!current().skip) out += ch
    i++
  }

  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
