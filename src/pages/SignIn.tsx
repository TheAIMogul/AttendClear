import { useEffect, useState, type FormEvent } from 'react'
import { Link, Navigate } from 'react-router'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Brand } from '../components/Chrome'
import Turnstile from '../components/Turnstile'
import { Icon } from '../components/ui'

export default function SignIn() {
  const { auth } = useApp()
  const [mode, setMode] = useState<'signin' | 'create'>('signin')
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [orgName, setOrgName] = useState('')
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileReset, setTurnstileReset] = useState(0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [sent, setSent] = useState<string | null>(null)

  useEffect(() => {
    document.title = mode === 'create' ? 'Create organization · AttendClear' : 'Sign in · AttendClear'
  }, [mode])

  if (auth.status === 'signed_in') return <Navigate to="/today" replace />

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      const res = await api.requestLink({
        email: email.trim(),
        ...(mode === 'create' ? { org_name: orgName.trim(), name: name.trim() } : {}),
        ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
      })
      setSent(res.message)
    } catch (x) {
      setErr(errMsg(x))
    } finally {
      setBusy(false)
      setTurnstileReset((n) => n + 1)
    }
  }

  return (
    <div>
      <div className="wtop"><Brand to="/signin" /></div>
      <div className="signup" style={{ maxWidth: 480 }}>
        {sent ? (
          <section className="card white" style={{ padding: 32 }}>
            <div className="trace" style={{ marginTop: 0 }}>
              <span className="c"><Icon name="check" style={{ width: 16, height: 16, strokeWidth: 2.6 }} /></span>
              <span><b>Check your inbox</b></span>
            </div>
            <h1 style={{ fontSize: 30, marginTop: 18, lineHeight: 1.15 }}>We sent a sign-in link.</h1>
            <p className="sub" style={{ fontSize: 16, marginTop: 10 }}>{sent} The link works once and expires in 15 minutes.</p>
            <div style={{ marginTop: 22 }}>
              <button type="button" className="btn ghost sm" onClick={() => { setSent(null); setErr(null) }}>Use a different email</button>
            </div>
          </section>
        ) : (
          <section className="card white" style={{ padding: 32 }}>
            <div className="eyebrow">{mode === 'create' ? 'New organization' : 'Staff sign-in'}</div>
            <h1 style={{ fontSize: 32, lineHeight: 1.12, marginTop: 8 }}>
              {mode === 'create' ? 'Start with your program' : 'Sign in to AttendClear'}
            </h1>
            <p className="sub" style={{ fontSize: 16, marginTop: 10 }}>
              {mode === 'create'
                ? 'Enter your details and we will email a one-time link to create your workspace.'
                : 'Enter your work email and we will send you a one-time sign-in link. No password needed.'}
            </p>
            <form onSubmit={submit} style={{ marginTop: 24 }}>
              <label className="field">
                Work email
                <input
                  required
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@organization.org"
                />
              </label>
              {mode === 'create' && (
                <>
                  <label className="field">
                    Organization name
                    <input
                      required
                      autoComplete="organization"
                      value={orgName}
                      onChange={(e) => setOrgName(e.target.value)}
                      placeholder="Miami Youth Collective"
                    />
                  </label>
                  <label className="field">
                    Your name
                    <input
                      autoComplete="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Optional"
                    />
                  </label>
                </>
              )}
              <Turnstile action="signin_link" onToken={setTurnstileToken} resetKey={turnstileReset} />
              {err && <div className="notice bad" role="alert" style={{ margin: '12px 0' }}>{err}</div>}
              <button className="btn dark lg" type="submit" disabled={busy} style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}>
                {busy ? <><span className="spin" />Sending link…</> : 'Email me a sign-in link'}
              </button>
            </form>
            <div className="divider" style={{ margin: '22px 0 16px' }} />
            <div className="sub" style={{ fontSize: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <span>{mode === 'create' ? 'Already have an account?' : 'Setting up a new program?'}</span>
              <button
                type="button"
                className="link"
                style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', font: 'inherit' }}
                onClick={() => { setMode(mode === 'create' ? 'signin' : 'create'); setErr(null) }}
              >
                {mode === 'create' ? 'Sign in instead' : 'Create an organization'}
              </button>
            </div>
          </section>
        )}
        <div className="pagefoot" style={{ marginTop: 22 }}>
          <Link className="link" to="/">Home</Link>
          <Link className="link" to="/privacy">Privacy</Link>
          <Link className="link" to="/terms">Terms</Link>
        </div>
      </div>
    </div>
  )
}
