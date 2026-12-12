import { useEffect, useRef, useState } from 'react'
import { api } from '../api'

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string
      action?: string
      theme?: 'light' | 'dark' | 'auto'
      appearance?: 'always' | 'execute' | 'interaction-only'
      callback?: (token: string) => void
      'expired-callback'?: () => void
      'error-callback'?: () => void
    },
  ) => string
  reset: (widgetId?: string) => void
  remove: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

let configPromise: Promise<string | null> | null = null
function loadSiteKey(): Promise<string | null> {
  if (!configPromise) {
    configPromise = api.publicConfig().then(
      (c) => c.turnstile_site_key || null,
      () => null,
    )
  }
  return configPromise
}

let scriptPromise: Promise<TurnstileApi | null> | null = null
function loadTurnstileScript(): Promise<TurnstileApi | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(null)
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (!scriptPromise) {
    scriptPromise = new Promise<TurnstileApi | null>((resolve) => {
      const existing = document.querySelector<HTMLScriptElement>('script[data-turnstile="1"]')
      const done = () => resolve(window.turnstile ?? null)
      if (existing) {
        if (window.turnstile) { done(); return }
        existing.addEventListener('load', done, { once: true })
        existing.addEventListener('error', () => resolve(null), { once: true })
        return
      }
      const s = document.createElement('script')
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      s.async = true
      s.defer = true
      s.dataset.turnstile = '1'
      s.onload = done
      s.onerror = () => resolve(null)
      document.head.appendChild(s)
    })
  }
  return scriptPromise
}

export default function Turnstile({
  action,
  onToken,
  resetKey = 0,
}: {
  action: string
  onToken: (token: string | null) => void
  resetKey?: number
}) {
  const [siteKey, setSiteKey] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const onTokenRef = useRef(onToken)
  onTokenRef.current = onToken

  useEffect(() => {
    let alive = true
    void loadSiteKey().then((k) => {
      if (alive) setSiteKey(k)
    })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!siteKey) return
    let alive = true
    void loadTurnstileScript().then((ts) => {
      if (!alive) return
      if (!ts || !containerRef.current) {
        setFailed(true)
        return
      }
      setFailed(false)
      if (widgetIdRef.current) {
        try { ts.remove(widgetIdRef.current) } catch { /* ignore */ }
        widgetIdRef.current = null
      }
      widgetIdRef.current = ts.render(containerRef.current, {
        sitekey: siteKey,
        action,
        theme: 'light',
        appearance: 'interaction-only',
        callback: (token) => {
          setFailed(false)
          onTokenRef.current(token)
        },
        'expired-callback': () => onTokenRef.current(null),
        'error-callback': () => {
          onTokenRef.current(null)
          setFailed(true)
        },
      })
    })
    return () => {
      alive = false
      if (widgetIdRef.current && window.turnstile) {
        try { window.turnstile.remove(widgetIdRef.current) } catch { /* ignore */ }
        widgetIdRef.current = null
      }
    }
  }, [siteKey, action])

  useEffect(() => {
    if (!resetKey || !widgetIdRef.current || !window.turnstile) return
    onTokenRef.current(null)
    try { window.turnstile.reset(widgetIdRef.current) } catch { /* ignore */ }
  }, [resetKey])

  if (!siteKey || failed) return null
  return <div ref={containerRef} className="turnstile-box" />
}
