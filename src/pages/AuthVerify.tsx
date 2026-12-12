import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Brand } from '../components/Chrome'

export default function AuthVerify() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const { refreshAuth } = useApp()
  const token = params.get('token') || ''
  const [err, setErr] = useState<string | null>(token ? null : 'This sign-in link is missing a token.')
  const ran = useRef(false)

  useEffect(() => {
    document.title = 'Signing in · AttendClear'
    if (!token || ran.current) return
    ran.current = true
    api.verifyLink(token).then(
      async () => {
        await refreshAuth()
        nav('/today', { replace: true })
      },
      (e) => setErr(errMsg(e)),
    )
  }, [token, refreshAuth, nav])

  return (
    <div>
      <div className="wtop"><Brand to="/signin" /></div>
      <div className="signup" style={{ maxWidth: 460 }}>
        <section className="card white" style={{ padding: 32 }}>
          {err ? (
            <>
              <div className="eyebrow">Sign-in link</div>
              <h1 style={{ fontSize: 28, marginTop: 8, lineHeight: 1.15 }}>We could not sign you in.</h1>
              <p className="sub" style={{ fontSize: 16, marginTop: 10 }}>{err}</p>
              <div style={{ marginTop: 22 }}>
                <Link className="btn dark sm" to="/signin">Request a new link</Link>
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <span className="spin dk" />
              <div>
                <div style={{ fontWeight: 600 }}>Signing you in…</div>
                <div className="sub" style={{ fontSize: 14, marginTop: 2 }}>Confirming your one-time link.</div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
