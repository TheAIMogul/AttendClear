import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import type { InvitePreviewResponse } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Brand } from '../components/Chrome'
import { Shimmer } from '../components/ui'

export default function AcceptInvite() {
  const [params] = useSearchParams()
  const nav = useNavigate()
  const { refreshAuth } = useApp()
  const token = params.get('token') || ''
  const [preview, setPreview] = useState<InvitePreviewResponse | null>(token ? null : { valid: false })
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    document.title = 'Accept invite · AttendClear'
    if (!token) return
    let alive = true
    api.previewInvite(token).then(
      (r) => { if (alive) setPreview(r) },
      (e) => { if (alive) { setPreview({ valid: false }); setErr(errMsg(e)) } },
    )
    return () => { alive = false }
  }, [token])

  const accept = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await api.acceptInvite({ token, name: name.trim() || undefined })
      await refreshAuth()
      nav('/today', { replace: true })
    } catch (x) {
      setErr(errMsg(x))
      setBusy(false)
    }
  }

  return (
    <div>
      <div className="wtop"><Brand to="/signin" /></div>
      <div className="signup" style={{ maxWidth: 480 }}>
        <section className="card white" style={{ padding: 32 }}>
          {!preview ? (
            <div>
              <Shimmer h={14} w="40%" />
              <Shimmer h={28} w="80%" style={{ marginTop: 14 }} />
              <Shimmer h={16} w="90%" style={{ marginTop: 12 }} />
            </div>
          ) : !preview.valid ? (
            <>
              <div className="eyebrow">Team invite</div>
              <h1 style={{ fontSize: 28, marginTop: 8, lineHeight: 1.15 }}>This invite is no longer valid.</h1>
              <p className="sub" style={{ fontSize: 16, marginTop: 10 }}>
                {err || 'The invite link has expired, been canceled, or already been used. Ask your organization owner to send a fresh invite.'}
              </p>
              <div style={{ marginTop: 22 }}>
                <Link className="btn dark sm" to="/signin">Go to sign in</Link>
              </div>
            </>
          ) : (
            <>
              <div className="eyebrow">Team invite</div>
              <h1 style={{ fontSize: 30, marginTop: 8, lineHeight: 1.15 }}>Join {preview.org_name}</h1>
              <p className="sub" style={{ fontSize: 16, marginTop: 10 }}>
                You were invited as {preview.role === 'owner' ? 'an owner' : 'a staff member'} with <b>{preview.email}</b>.
              </p>
              <form onSubmit={accept} style={{ marginTop: 24 }}>
                <label className="field">
                  Your name
                  <input
                    autoComplete="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Optional"
                  />
                </label>
                {err && <div className="notice bad" role="alert" style={{ margin: '12px 0' }}>{err}</div>}
                <button className="btn dark lg" type="submit" disabled={busy} style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}>
                  {busy ? <><span className="spin" />Joining…</> : 'Accept invite and sign in'}
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
