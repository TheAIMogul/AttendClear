import { useEffect, useState, type FormEvent } from 'react'
import type { InviteRole } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Shimmer, useApi } from '../components/ui'

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', staff: 'Staff', mentor: 'Mentor' }

export default function Team() {
  const { auth, refreshAuth, toast } = useApp()
  const team = useApi(api.team, [])
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<InviteRole>('staff')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<number | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null)
  const [removingId, setRemovingId] = useState<number | null>(null)

  useEffect(() => { document.title = 'Team · AttendClear' }, [])

  const invite = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await api.createInvite({ email: email.trim(), role })
      setEmail('')
      toast('Invite email sent.')
      team.reload(true)
    } catch (x) {
      setErr(errMsg(x))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (id: number) => {
    setRevoking(id)
    try {
      await api.revokeInvite(id)
      toast('Invite canceled.')
      team.reload(true)
    } catch (x) {
      toast(errMsg(x))
    } finally {
      setRevoking(null)
    }
  }

  const remove = async (userId: number) => {
    setRemovingId(userId)
    try {
      await api.removeMember(userId)
      setConfirmRemoveId(null)
      if (auth.status === 'signed_in' && auth.user?.id === userId) {
        await refreshAuth()
        return
      }
      toast('Team member removed and signed out.')
      team.reload(true)
    } catch (x) {
      toast(errMsg(x))
    } finally {
      setRemovingId(null)
    }
  }

  if (team.error) return <ErrorState error={team.error} onRetry={team.reload} />
  if (!team.data) {
    return (
      <section className="card white" style={{ padding: 28 }}>
        <Shimmer h={20} w="35%" />
        <Shimmer h={16} w="60%" style={{ marginTop: 12 }} />
        <Shimmer h={48} style={{ marginTop: 24 }} />
      </section>
    )
  }

  const { org, role: myRole, members, invites } = team.data
  const isOwner = myRole === 'owner'
  const ownerCount = members.filter((m) => m.role === 'owner').length
  const myUserId = auth.status === 'signed_in' ? auth.user?.id : null

  return (
    <>
      <div className="tabs">
        <div>
          <div className="eyebrow">{org.name}</div>
          <h1 style={{ marginTop: 6 }}>Team and invites</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            People who can sign in to {org.name} and manage attendance, follow-ups, and reports.
          </div>
        </div>
      </div>

      <section className="card white" style={{ padding: 24 }}>
        <div className="title" style={{ fontSize: 18 }}>Team members</div>
        <div style={{ marginTop: 14 }}>
          {members.map((m) => {
            const isLastOwner = m.role === 'owner' && ownerCount <= 1
            const canRemove = isOwner && !isLastOwner
            const confirming = confirmRemoveId === m.id
            return (
              <div key={m.id} className="kv" style={{ alignItems: 'center', padding: '12px 0', gap: 12 }}>
                <div>
                  <div style={{ fontWeight: 600 }}>
                    {m.name || m.email}
                    {myUserId === m.id && <span className="sub" style={{ fontWeight: 400, marginLeft: 6 }}>(You)</span>}
                  </div>
                  {m.name && <div className="sub" style={{ fontSize: 13 }}>{m.email}</div>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <span className="pill ghost">{ROLE_LABEL[m.role] ?? m.role}</span>
                  {canRemove && (confirming ? (
                    <>
                      <button
                        type="button"
                        className="btn dark sm"
                        disabled={removingId === m.id}
                        onClick={() => void remove(m.id)}
                      >
                        {removingId === m.id ? 'Removing…' : 'Confirm remove'}
                      </button>
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={removingId === m.id}
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => setConfirmRemoveId(m.id)}
                    >
                      Remove
                    </button>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {isOwner && (
        <section className="card white" style={{ padding: 24, marginTop: 20 }}>
          <div className="title" style={{ fontSize: 18 }}>Invite a team member</div>
          <div className="sub" style={{ fontSize: 14, marginTop: 4 }}>
            They will get an email with a link that works for 7 days.
          </div>
          <form onSubmit={invite} style={{ marginTop: 18 }}>
            <div className="two">
              <label className="field">
                Work email
                <input
                  required
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="staff@organization.org"
                />
              </label>
              <label className="field">
                Role
                <select value={role} onChange={(e) => setRole(e.target.value as InviteRole)}>
                  <option value="staff">Staff</option>
                  <option value="owner">Owner</option>
                </select>
              </label>
            </div>
            {err && <div className="notice bad" role="alert" style={{ margin: '10px 0' }}>{err}</div>}
            <button className="btn dark sm" type="submit" disabled={busy} style={{ marginTop: 8 }}>
              {busy ? <><span className="spin" />Sending…</> : 'Send invite'}
            </button>
          </form>

          {invites.length > 0 && (
            <>
              <div className="divider" style={{ margin: '24px 0 16px' }} />
              <div className="title" style={{ fontSize: 16 }}>Pending invites</div>
              <div style={{ marginTop: 10 }}>
                {invites.map((inv) => (
                  <div key={inv.id} className="kv" style={{ alignItems: 'center', padding: '10px 0' }}>
                    <div>
                      <div style={{ fontWeight: 500 }}>{inv.email}</div>
                      <div className="sub" style={{ fontSize: 13 }}>{ROLE_LABEL[inv.role] ?? inv.role}</div>
                    </div>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={revoking === inv.id}
                      onClick={() => revoke(inv.id)}
                    >
                      {revoking === inv.id ? 'Canceling…' : 'Cancel'}
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}
    </>
  )
}
