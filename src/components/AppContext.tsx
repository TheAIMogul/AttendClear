import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { AuthOrg, AuthUser, LiveSummary, Ripple, Role } from '../../shared/types'
import { api } from '../api'
import { IS_DEMO } from '../mode'
import { RippleProvider } from './Ripple'

export const DEMO_TODAY_FALLBACK = '2026-09-23'

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const DEFAULT_TODAY = IS_DEMO ? DEMO_TODAY_FALLBACK : localToday()

export interface AuthState {
  status: 'loading' | 'signed_out' | 'signed_in'
  user: AuthUser | null
  org: AuthOrg | null
  role: Role | null
}

interface Ctx {
  openCount: number | null
  live: LiveSummary | null
  /** increments whenever /api/live comes back different */
  liveTick: number
  /** increments when the Calls badge should bump / the Report item should glow */
  pulse: { calls: number; report: number }
  refreshCounts: () => void
  today: string
  toast: (msg: string) => void
  auth: AuthState
  refreshAuth: () => Promise<void>
  logout: () => Promise<void>
}

const DEMO_AUTH: AuthState = {
  status: 'signed_in',
  user: { id: 0, email: 'demo@attendclear.com', name: 'Marisol' },
  org: { id: 1, name: 'Tidepath Family Alliance', setup_completed_at: '2026-09-23' },
  role: 'owner',
}

const INITIAL_AUTH: AuthState = IS_DEMO
  ? DEMO_AUTH
  : { status: 'loading', user: null, org: null, role: null }

const AppCtx = createContext<Ctx>({
  openCount: null,
  live: null,
  liveTick: 0,
  pulse: { calls: 0, report: 0 },
  refreshCounts: () => {},
  today: DEFAULT_TODAY,
  toast: () => {},
  auth: INITIAL_AUTH,
  refreshAuth: async () => {},
  logout: async () => {},
})

const liveKey = (l: LiveSummary) => [l.calls_open, l.urgent, l.watch, l.attendance_rate, l.kids_served, l.hours, l.sheets, l.aliases, l.signups, l.last_signup?.id].join('|')
type SignupNote = NonNullable<LiveSummary['last_signup']>

export function AppProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>(INITIAL_AUTH)
  const [live, setLive] = useState<LiveSummary | null>(null)
  const [liveTick, setLiveTick] = useState(0)
  const [pulse, setPulse] = useState({ calls: 0, report: 0 })
  const [today, setToday] = useState(DEFAULT_TODAY)
  const [msg, setMsg] = useState<string | null>(null)
  const [note, setNote] = useState<SignupNote | null>(null)
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const prev = useRef<LiveSummary | null>(null)

  const refreshAuth = useCallback(async () => {
    if (IS_DEMO) return
    try {
      const me = await api.authMe()
      if (me.authenticated && me.user && me.org && me.role) {
        setAuth({ status: 'signed_in', user: me.user, org: me.org, role: me.role })
      } else {
        setAuth({ status: 'signed_out', user: null, org: null, role: null })
        setLive(null)
        prev.current = null
      }
    } catch {
      setAuth({ status: 'signed_out', user: null, org: null, role: null })
    }
  }, [])

  const logout = useCallback(async () => {
    if (IS_DEMO) return
    try { await api.logout() } catch { /* clear local state even if network fails */ }
    setAuth({ status: 'signed_out', user: null, org: null, role: null })
    setLive(null)
    prev.current = null
  }, [])

  useEffect(() => {
    if (!IS_DEMO) {
      let alive = true
      api.authMe().then(
        (me) => {
          if (!alive) return
          if (me.authenticated && me.user && me.org && me.role) {
            setAuth({ status: 'signed_in', user: me.user, org: me.org, role: me.role })
          } else {
            setAuth({ status: 'signed_out', user: null, org: null, role: null })
          }
        },
        () => {
          if (alive) setAuth({ status: 'signed_out', user: null, org: null, role: null })
        },
      )
      return () => { alive = false }
    }
    return undefined
  }, [])

  const signedIn = auth.status === 'signed_in'

  const refreshCounts = useCallback(() => {
    if (!signedIn) return
    api.live().then((l) => {
      const was = prev.current
      prev.current = l
      setLive(l)
      if (was && liveKey(was) !== liveKey(l)) {
        setLiveTick((t) => t + 1)
        if (was.calls_open !== l.calls_open || was.urgent !== l.urgent) setPulse((p) => ({ ...p, calls: p.calls + 1 }))
        if (l.last_signup && (!was.last_signup || l.last_signup.id > was.last_signup.id)) {
          setNote(l.last_signup)
          clearTimeout(noteTimer.current)
          noteTimer.current = setTimeout(() => setNote(null), 12000)
        }
      }
    }, () => {})
  }, [signedIn])

  useEffect(() => {
    if (!signedIn) return
    refreshCounts()
    api.about().then((a) => a.today && setToday(a.today.slice(0, 10)), () => {})
    // keep every screen live: new sign-ups, replies and edits from other devices show up within seconds
    const iv = setInterval(() => { if (document.visibilityState === 'visible') refreshCounts() }, 5000)
    return () => clearInterval(iv)
  }, [signedIn, refreshCounts])

  const toast = useCallback((m: string) => {
    setMsg(m)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setMsg(null), 3200)
  }, [])

  // after any live edit: bump the nav for the kinds that changed, then refetch the live numbers
  const onRipple = useCallback((changes: Ripple[]) => {
    const calls = changes.some((c) => c.kind === 'calls' || c.href.startsWith('/calls'))
    const report = changes.some((c) => c.kind === 'report')
    if (calls || report) setPulse((p) => ({ calls: p.calls + (calls ? 1 : 0), report: p.report + (report ? 1 : 0) }))
    refreshCounts()
  }, [refreshCounts])

  const value = useMemo<Ctx>(() => ({
    openCount: live ? live.calls_open : null,
    live,
    liveTick,
    pulse,
    refreshCounts,
    today,
    toast,
    auth,
    refreshAuth,
    logout,
  }), [live, liveTick, pulse, refreshCounts, today, toast, auth, refreshAuth, logout])

  return (
    <AppCtx.Provider value={value}>
      <RippleProvider onRipple={onRipple}>
        {children}
        {msg && <div className="toast" role="status">{msg}</div>}
        {note && (
          <div className="signup-note" role="status">
            <span className="sn-dot" />
            <div className="sn-body">
              <div className="sn-k">New sign-up · just now</div>
              <div className="sn-t">{note.kid || 'A new kid'}{note.guardian ? <> <span>from {note.guardian}</span></> : null}</div>
              <div className="sn-s">{note.status === 'linked' ? `Linked to the ${note.matched_to ?? 'existing family'}. No duplicate.` : note.status === 'review' ? 'Might be a family we know. Waiting for a quick look.' : 'New family created.'}</div>
            </div>
            <Link className="btn dark sm" to="/people?tab=signups" onClick={() => setNote(null)}>See it</Link>
            <button className="sn-x" aria-label="Dismiss" onClick={() => setNote(null)}>×</button>
          </div>
        )}
      </RippleProvider>
    </AppCtx.Provider>
  )
}

export const useApp = () => useContext(AppCtx)
