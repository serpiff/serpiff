// Text from a child process or an exception can hold a URL with serpiff's launch token. Every
// piece of such text goes through `redact` (a copy of the Orca plugin's, design.md §35).
const MAX_LENGTH = 300
// What can be in a URL, as ASCII only: text after it (Japanese, say) is not part of the URL.
const URL_CHARS = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]*"

// Replaces known token values, and their URL-encoded forms, with `<hidden>`.
export const scrub = (text: string, secrets: readonly string[]): string => {
  let out = text
  for (const secret of secrets) {
    if (secret === '') continue
    for (const form of new Set([secret, encodeURIComponent(secret), encodeURI(secret)])) {
      out = out.split(form).join('<hidden>')
    }
  }
  return out
}

// One line: URLs first (so no piece of one is left), then the known tokens and the token patterns.
const redactLine = (line: string, secrets: readonly string[]): string => {
  const cleaned = scrub(
    // A URL to the local serpiff (any scheme, or none: `127.0.0.1:3939/?token=...`). Other links, a GitHub
    // one for example, stay.
    line.replace(
      new RegExp(`(?:\\b[a-zA-Z][a-zA-Z0-9+.-]*://)?\\b(?:127\\.0\\.0\\.1|localhost)(?::\\d+)?${URL_CHARS}`, 'g'),
      '<url>',
    ),
    secrets,
  )
    // JSON: {"token":"..."}
    .replace(/("[A-Za-z0-9_-]*token"\s*:\s*)"[^"]*"/gi, '$1"<hidden>"')
    // token=..., start_token=..., token%3D...
    .replace(/([A-Za-z0-9_-]*token)(?:\s*=\s*|%3[Dd])[^\s&"']+/gi, '$1=<hidden>')
    .replace(/(--?token|\bbearer)\s+\S+/gi, '$1 <hidden>')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > MAX_LENGTH ? `${cleaned.slice(0, MAX_LENGTH)}...` : cleaned
}

// Line by line: serp's notes of several lines stay lines; the space is packed and the limit applies per line.
export const redact = (text: string, secrets: readonly string[] = []): string =>
  text
    .split(/\r?\n/)
    .map(line => redactLine(line, secrets))
    .filter(line => line !== '')
    .join('\n')
