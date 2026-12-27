import { lazy, useMemo, useState, type ComponentType } from 'react'

type Chunk = { file: string; css?: string[] }
type Module<Props extends object> = { default: ComponentType<Props> }

function ensureStyles(url: URL): Promise<void> | void {
  // Even a 503 may leave an empty sheet in document.styleSheets.
  for (const sheet of Array.from(document.styleSheets)) {
    if (!sheet.href || !sheet.href.startsWith(url.origin + url.pathname)) continue
    if (sheet.cssRules.length) return
  }
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = url.href
    link.onload = () => resolve()
    link.onerror = () => {
      link.remove()
      reject(new Error('Stylesheet unavailable'))
    }
    document.head.append(link)
  })
}

// A failed native import can remain in the browser's module map for the
// whole tab. Only consult the build manifest when recovering. Never load a
// component from a newer build into a running gallery.
async function retryImport<T>(entry: string, attempt: number): Promise<T> {
  const response = await fetch('/manifest.json', { cache: 'no-cache' })
  if (!response.ok) throw new Error('Build manifest unavailable')
  const files: Record<string, Chunk> = await response.json()
  const shell = files['src/app/AppShell.tsx']
  const chunk = files[entry]
  if (!chunk || !shell || new URL(shell.file, response.url).href !== import.meta.url) {
    throw new Error('The gallery version changed')
  }
  function asset(file: string) {
    const url = new URL(file, response.url)
    if (url.origin !== location.origin || !url.pathname.startsWith('/assets/')) {
      throw new Error('Unexpected build asset')
    }
    url.searchParams.set('retry', String(attempt))
    return url
  }
  // A failed stylesheet also rejects the original Vite import. Wait until
  // all styles are present before allowing a tool to replace its fallback.
  await Promise.all((chunk.css ?? []).map(file => ensureStyles(asset(file))))
  const url = asset(chunk.file)
  return import(/* @vite-ignore */ url.href)
}

export function reviewTool<Props extends object>(entry: string, fetchTool: () => Promise<Module<Props>>) {
  let failures = 0
  let request: Promise<Module<Props>> | undefined
  let resolved: ComponentType<Props> | undefined

  function load() {
    if (request) return request
    const result = failures && !import.meta.env.DEV
      ? retryImport<Module<Props>>(entry, failures)
      : fetchTool()
    request = result.then(module => {
      resolved = module.default
      return module
    }, error => {
      request = undefined
      failures++
      throw error
    })
    return request
  }

  function useTool() {
    const [attempt, setAttempt] = useState(0)
    // React.lazy also caches rejections. Replace only the failed instance.
    const Tool = useMemo(() => resolved ?? lazy(load), [attempt])
    const onRetry = () => setAttempt(previous => previous + 1)
    return { Tool, attempt, onRetry }
  }

  function prefetch() {
    if (!failures && !request) void load().catch(() => undefined)
  }

  return { useTool, prefetch }
}
