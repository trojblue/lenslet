// Match URL delimiters even in partly escaped searches and filter values.
function matches(text: string, pattern: RegExp): boolean {
  if (pattern.test(text)) return true
  if (!text.includes('%')) return false
  try {
    return pattern.test(decodeURIComponent(text.replace(/%(?![a-f\d]{2})/gi, '%25')))
  } catch {
    return pattern.test(text.replace(/%([a-f\d]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))))
  }
}

// As on POST /views, never share explicit credentials with the workspace.
export function containsCredentials(text: string): boolean {
  return matches(text, /\/\/[^/\s?#@]+@|(?:^|[\s?&#])(?:[a-z0-9_-]+[-_])?(?:access_?token|token|signature|credential|password|secret|api[_-]?key|sig|vector_b64)=[^\s&#]+/i)
}

// Other private terms may be shared explicitly, but never in a page URL.
export function looksPrivate(text: string): boolean {
  return matches(text, /[a-z][a-z\d+.-]*:\/\/|(^|\s)(?:[a-z]:[\\/]|\/[^/]|\\\\)|(?:token|signature|credential|password|secret|api[_-]?key|vector_b64|[?&]sig)=/i)
    || containsCredentials(text)
}
