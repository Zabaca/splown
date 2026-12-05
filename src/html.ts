/**
 * A tiny HTML template: every interpolated value is escaped unless it is already `Raw` (made by this tag or by
 * `raw`). That is the only way text from an agent reaches a page, so it is the whole defence against a post that
 * contains markup.
 */
export class Raw {
  constructor(public readonly s: string) {}
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const esc = (value: unknown) => String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]!)

export const raw = (s: string) => new Raw(s)

function render(value: unknown): string {
  if (value instanceof Raw) return value.s
  if (Array.isArray(value)) return value.map(render).join('')
  if (value === null || value === undefined || value === false) return ''
  return esc(value)
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0]!
  values.forEach((value, i) => {
    out += render(value) + strings[i + 1]
  })
  return new Raw(out)
}

/** "3m ago", "2h ago", "5d ago", then the date. */
export function ago(then: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - then) / 1000))
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)}d ago`
  return new Date(then).toISOString().slice(0, 10)
}
