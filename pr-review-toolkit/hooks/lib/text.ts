// Review text as the pane draws it and posting sends it. Surfaces refuse a whole tree
// over a stray control character (a Text or Markdown takes tab and newline only), and PR
// text routinely carries \r\n. Bidirectional controls go too, so review text cannot
// reorder what the pane shows; line and paragraph separators become newlines. Drafts are
// stored through it (drafting.ts cleanDrafts), so the preview and the post are the same
// text. Idempotent: what one pass leaves holds no \r, control or bidi character.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g
const BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g
export function clean(value: unknown): string {
  return String(value ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(CONTROL, ' ').replace(BIDI, '')
}

// HTML comments are template instructions and bot markers, never shown on
// GitHub. Only closed comments go: an unclosed opener is usually the tag named
// in inline code, and stripping to the end would delete everything after it.
export function stripHtmlComments(text: unknown): string {
  return String(text || '').replace(/<!--[\s\S]*?-->/g, '')
}

// Only trailing whitespace and extra blank lines go: indentation carries
// meaning in code samples, YAML, and nested lists.
export function collapseWhitespace(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function capText(text: string, limit: number, noun: string): string {
  if (text.length <= limit) return text
  return text.slice(0, limit) + ' [' + noun + ' truncated: ' + (text.length - limit) + ' more chars]'
}

