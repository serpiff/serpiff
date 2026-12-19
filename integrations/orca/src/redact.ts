// Text that may come from a child process (stderr, `orca`'s error messages) can hold a URL with the
// serpiff start token. Everything that reaches an error message, the log or the text shown goes through
// `redact` (text of unknown content) or `scrub` (known token values only).

const MAX_LENGTH = 300
// What can be in a URL, as ASCII only: text after it (Japanese, say) is not part of the URL.
const URL_CHARS = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]*"

/** Replaces known token values, and their URL-encoded forms, with `<hidden>`. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret === '') continue
    for (const form of new Set([secret, encodeURIComponent(secret), encodeURI(secret)])) {
      out = out.split(form).join('<hidden>')
    }
  }
  return out
}

export function redact(text: string, secrets: readonly string[] = []): string {
  const cleaned = scrub(text, secrets)
    // Any URL, whatever the scheme: its query holds the token.
    .replace(new RegExp(`\\b[a-zA-Z][a-zA-Z0-9+.-]*://${URL_CHARS}`, 'g'), '<url>')
    // `127.0.0.1:3939/?token=…` without a scheme.
    .replace(new RegExp(`\\b(?:127\\.0\\.0\\.1|localhost)(?::\\d+)?${URL_CHARS}`, 'g'), '<url>')
    // JSON: {"token":"…"}
    .replace(/("[A-Za-z0-9_-]*token"\s*:\s*)"[^"]*"/gi, '$1"<hidden>"')
    // token=…, start_token=…, token%3D… (not `token: …`, which is ordinary prose: "GitHub token: not found.")
    .replace(/([A-Za-z0-9_-]*token)(?:\s*=\s*|%3[Dd])[^\s&"']+/gi, '$1=<hidden>')
    .replace(/(--?token|\bbearer)\s+\S+/gi, '$1 <hidden>')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > MAX_LENGTH ? `${cleaned.slice(0, MAX_LENGTH)}...` : cleaned
}
