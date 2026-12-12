import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { OrgBackupItem, OrgSettingsResponse, ProgramItem, SiteItem, TeamMember } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Icon, ShimmerCard } from '../components/ui'
import { fmtWhen } from '../format'
import { IS_DEMO } from '../mode'
import { MONTHS, TIME_ZONES } from './Setup'

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', staff: 'Staff', mentor: 'Mentor' }

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export default function Settings() {
  const { auth, refreshAuth, toast, today } = useApp()

  const [data, setData] = useState<OrgSettingsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<unknown>(null)

  // Org form
  const [orgName, setOrgName] = useState('')
  const [timeZone, setTimeZone] = useState('America/New_York')
  const [fiscalMonth, setFiscalMonth] = useState(7)
  const [officePhone, setOfficePhone] = useState('')
  const [savingOrg, setSavingOrg] = useState(false)
  const [orgErr, setOrgErr] = useState<string | null>(null)

  // Programs
  const [newProg, setNewProg] = useState('')
  const [addingProg, setAddingProg] = useState(false)
  const [progErr, setProgErr] = useState<string | null>(null)
  const [editProgId, setEditProgId] = useState<number | null>(null)
  const [editProgName, setEditProgName] = useState('')
  const [progBusyId, setProgBusyId] = useState<number | null>(null)

  // Sites
  const [newSiteName, setNewSiteName] = useState('')
  const [newSiteShort, setNewSiteShort] = useState('')
  const [addingSite, setAddingSite] = useState(false)
  const [siteErr, setSiteErr] = useState<string | null>(null)
  const [editSiteId, setEditSiteId] = useState<number | null>(null)
  const [editSiteName, setEditSiteName] = useState('')
  const [editSiteShort, setEditSiteShort] = useState('')
  const [siteBusyId, setSiteBusyId] = useState<number | null>(null)

  // Backups (owner-only in product mode)
  const [backups, setBackups] = useState<OrgBackupItem[] | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupErr, setBackupErr] = useState<string | null>(null)

  // Team members (product mode)
  const [members, setMembers] = useState<TeamMember[] | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null)
  const [removingId, setRemovingId] = useState<number | null>(null)
  const [memberErr, setMemberErr] = useState<string | null>(null)

  useEffect(() => {
    document.title = 'Settings · AttendClear'
  }, [])

  const loadBackups = async () => {
    if (IS_DEMO) return
    try {
      const list = await api.listBackups()
      setBackups(list)
    } catch {
      setBackups([])
    }
  }

  const loadTeam = async () => {
    if (IS_DEMO) return
    try {
      const t = await api.team()
      setMembers(t.members)
    } catch {
      setMembers([])
    }
  }

  const load = async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const res = await api.orgSettings()
      setData(res)
      setOrgName(res.org.name)
      setTimeZone(res.org.time_zone || 'America/New_York')
      setFiscalMonth(res.org.fiscal_year_start_month || 7)
      setOfficePhone(res.org.office_phone || '')
      if (!IS_DEMO) {
        void loadTeam()
        if (res.role === 'owner') void loadBackups()
      }
    } catch (err) {
      setLoadErr(err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const runBackupNow = async () => {
    setBackupBusy(true)
    setBackupErr(null)
    try {
      await api.runBackup()
      await loadBackups()
      toast('Backup saved.')
    } catch (err) {
      setBackupErr(errMsg(err))
    } finally {
      setBackupBusy(false)
    }
  }

  const removeTeamMember = async (userId: number) => {
    setRemovingId(userId)
    setMemberErr(null)
    try {
      await api.removeMember(userId)
      setConfirmRemoveId(null)
      if (auth.status === 'signed_in' && auth.user?.id === userId) {
        await refreshAuth()
        return
      }
      toast('Team member removed and signed out.')
      await loadTeam()
    } catch (err) {
      setMemberErr(errMsg(err))
    } finally {
      setRemovingId(null)
    }
  }

  if (loadErr) return <ErrorState error={loadErr} onRetry={() => void load()} />
  if (loading || !data) {
    return (
      <>
        <ShimmerCard className="card white" lines={4} />
        <ShimmerCard className="card white" lines={4} />
      </>
    )
  }

  const isOwner = data.role === 'owner'
  const tzOptions = TIME_ZONES.some((t) => t.value === timeZone)
    ? TIME_ZONES
    : [{ value: timeZone, label: timeZone }, ...TIME_ZONES]

  const saveOrg = async (e: FormEvent) => {
    e.preventDefault()
    if (!isOwner) return
    if (!orgName.trim()) {
      setOrgErr('Enter your organization name.')
      return
    }
    setSavingOrg(true)
    setOrgErr(null)
    try {
      const res = await api.updateOrgSettings({
        name: orgName.trim(),
        time_zone: timeZone,
        fiscal_year_start_month: fiscalMonth,
        office_phone: officePhone.trim() || null,
      })
      setData(res)
      await refreshAuth()
      toast('Organization settings saved.')
    } catch (err) {
      setOrgErr(errMsg(err))
    } finally {
      setSavingOrg(false)
    }
  }

  const addProgram = async (e: FormEvent) => {
    e.preventDefault()
    if (!isOwner || !newProg.trim()) return
    setAddingProg(true)
    setProgErr(null)
    try {
      const created = await api.createProgram({ name: newProg.trim() })
      setData((prev) => prev ? {
        ...prev,
        programs: prev.programs.some((p) => p.id === created.id)
          ? prev.programs.map((p) => (p.id === created.id ? created : p))
          : [...prev.programs, created],
      } : prev)
      setNewProg('')
      toast('Program added.')
    } catch (err) {
      setProgErr(errMsg(err))
    } finally {
      setAddingProg(false)
    }
  }

  const startEditProgram = (p: ProgramItem) => {
    setEditProgId(p.id)
    setEditProgName(p.name)
    setProgErr(null)
  }

  const saveProgramRename = async (p: ProgramItem) => {
    const clean = editProgName.trim()
    if (!clean) return
    setProgBusyId(p.id)
    setProgErr(null)
    try {
      const updated = await api.updateProgram(p.id, { name: clean })
      setData((prev) => prev ? { ...prev, programs: prev.programs.map((x) => (x.id === updated.id ? updated : x)) } : prev)
      setEditProgId(null)
      toast('Program renamed.')
    } catch (err) {
      setProgErr(errMsg(err))
    } finally {
      setProgBusyId(null)
    }
  }

  const toggleArchiveProgram = async (p: ProgramItem) => {
    setProgBusyId(p.id)
    setProgErr(null)
    try {
      const updated = await api.updateProgram(p.id, { archived: !p.archived_at })
      setData((prev) => prev ? { ...prev, programs: prev.programs.map((x) => (x.id === updated.id ? updated : x)) } : prev)
      toast(updated.archived_at ? 'Program archived.' : 'Program restored.')
    } catch (err) {
      setProgErr(errMsg(err))
    } finally {
      setProgBusyId(null)
    }
  }

  const addSite = async (e: FormEvent) => {
    e.preventDefault()
    if (!isOwner || !newSiteName.trim()) return
    setAddingSite(true)
    setSiteErr(null)
    try {
      const created = await api.createSite({
        name: newSiteName.trim(),
        short_name: newSiteShort.trim() || undefined,
      })
      setData((prev) => prev ? {
        ...prev,
        sites: prev.sites.some((s) => s.id === created.id)
          ? prev.sites.map((s) => (s.id === created.id ? created : s))
          : [...prev.sites, created],
      } : prev)
      setNewSiteName('')
      setNewSiteShort('')
      toast('Site added.')
    } catch (err) {
      setSiteErr(errMsg(err))
    } finally {
      setAddingSite(false)
    }
  }

  const startEditSite = (s: SiteItem) => {
    setEditSiteId(s.id)
    setEditSiteName(s.name)
    setEditSiteShort(s.short_name || '')
    setSiteErr(null)
  }

  const saveSiteRename = async (s: SiteItem) => {
    const clean = editSiteName.trim()
    if (!clean) return
    setSiteBusyId(s.id)
    setSiteErr(null)
    try {
      const updated = await api.updateSite(s.id, {
        name: clean,
        short_name: editSiteShort.trim() || null,
      })
      setData((prev) => prev ? { ...prev, sites: prev.sites.map((x) => (x.id === updated.id ? updated : x)) } : prev)
      setEditSiteId(null)
      toast('Site updated.')
    } catch (err) {
      setSiteErr(errMsg(err))
    } finally {
      setSiteBusyId(null)
    }
  }

  const toggleArchiveSite = async (s: SiteItem) => {
    setSiteBusyId(s.id)
    setSiteErr(null)
    try {
      const updated = await api.updateSite(s.id, { archived: !s.archived_at })
      setData((prev) => prev ? { ...prev, sites: prev.sites.map((x) => (x.id === updated.id ? updated : x)) } : prev)
      toast(updated.archived_at ? 'Site archived.' : 'Site restored.')
    } catch (err) {
      setSiteErr(errMsg(err))
    } finally {
      setSiteBusyId(null)
    }
  }

  const activePrograms = data.programs.filter((p) => !p.archived_at)
  const archivedPrograms = data.programs.filter((p) => !!p.archived_at)
  const activeSites = data.sites.filter((s) => !s.archived_at)
  const archivedSites = data.sites.filter((s) => !!s.archived_at)

  return (
    <>
      <div className="tabs">
        <div>
          <div className="eyebrow">{data.org.name}</div>
          <h1 style={{ marginTop: 4 }}>Settings</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            Manage your organization profile, programs, and sites.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {(IS_DEMO || isOwner) && <Link className="btn ghost sm" to="/people/import"><Icon name="upload" />Import CSV</Link>}
          <Link className="btn dark sm" to="/team"><Icon name="people" />Team and invites</Link>
        </div>
      </div>

      {!isOwner && (
        <div className="notice neutral" role="status">
          <Icon name="info" />
          <span>Organization owners can edit these settings. You have read-only access as a staff member.</span>
        </div>
      )}

      <div className="bento">
        <section className="card white s12">
          <div className="title" style={{ fontSize: 20 }}>Organization details</div>
          <div className="sub" style={{ marginTop: 4 }}>
            Used on attendance sheets, reports, and outgoing family emails.
          </div>
          <form onSubmit={saveOrg} style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 700 }}>
            <label className="field">
              Organization name
              <input
                required
                disabled={!isOwner}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
              />
            </label>
            <div className="form-two">
              <label className="field">
                Time zone
                <select disabled={!isOwner} value={timeZone} onChange={(e) => setTimeZone(e.target.value)}>
                  {tzOptions.map((tz) => (
                    <option key={tz.value} value={tz.value}>{tz.label}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                Fiscal year starts in
                <select disabled={!isOwner} value={fiscalMonth} onChange={(e) => setFiscalMonth(Number(e.target.value))}>
                  {MONTHS.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              Office phone (optional)
              <input
                type="tel"
                disabled={!isOwner}
                value={officePhone}
                onChange={(e) => setOfficePhone(e.target.value)}
                placeholder="(305) 555-0140"
              />
            </label>
            {orgErr && <div className="notice bad" role="alert" style={{ marginBottom: 0 }}>{orgErr}</div>}
            {isOwner && (
              <div>
                <button type="submit" className="btn dark sm" disabled={savingOrg}>
                  {savingOrg ? <><span className="spin" />Saving…</> : 'Save changes'}
                </button>
              </div>
            )}
          </form>
        </section>

        <section className="card white s6">
          <div className="head">
            <div>
              <div className="title" style={{ fontSize: 20 }}>Programs</div>
              <div className="sub" style={{ marginTop: 2 }}>Youth programs you track attendance for.</div>
            </div>
            <span className="pill">{activePrograms.length} active</span>
          </div>

          {isOwner && (
            <form onSubmit={addProgram} className="inline-add" style={{ marginTop: 16 }}>
              <label className="field" style={{ flex: 1 }}>
                <span className="sr">New program name</span>
                <input
                  value={newProg}
                  onChange={(e) => setNewProg(e.target.value)}
                  placeholder="Add a program"
                />
              </label>
              <button type="submit" className="btn dark sm" disabled={addingProg || !newProg.trim()} style={{ height: 48 }}>
                {addingProg ? <span className="spin" /> : 'Add'}
              </button>
            </form>
          )}

          {progErr && <div className="notice bad" role="alert" style={{ marginTop: 12, marginBottom: 0 }}>{progErr}</div>}

          <div style={{ marginTop: 14 }}>
            {activePrograms.length === 0 && (
              <div className="sub" style={{ padding: '12px 0' }}>No active programs yet.</div>
            )}
            {activePrograms.map((p) => (
              <div key={p.id} className="setting-row">
                {editProgId === p.id ? (
                  <div className="inline-add" style={{ width: '100%' }}>
                    <label className="field" style={{ flex: 1 }}>
                      <span className="sr">Program name</span>
                      <input
                        autoFocus
                        value={editProgName}
                        onChange={(e) => setEditProgName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); void saveProgramRename(p) }
                          if (e.key === 'Escape') setEditProgId(null)
                        }}
                      />
                    </label>
                    <button type="button" className="btn dark sm" disabled={progBusyId === p.id} onClick={() => void saveProgramRename(p)}>Save</button>
                    <button type="button" className="btn ghost sm" onClick={() => setEditProgId(null)}>Cancel</button>
                  </div>
                ) : (
                  <>
                    <div>
                      <b>{p.name}</b>
                      <div className="sub" style={{ fontSize: 12.5 }}>{p.slug}</div>
                    </div>
                    {isOwner && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="btn ghost sm" onClick={() => startEditProgram(p)}>Rename</button>
                        <button type="button" className="btn ghost sm" disabled={progBusyId === p.id} onClick={() => void toggleArchiveProgram(p)}>Archive</button>
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
          </div>

          {archivedPrograms.length > 0 && (
            <>
              <div className="divider" />
              <div className="eyebrow">Archived ({archivedPrograms.length})</div>
              <div style={{ marginTop: 6 }}>
                {archivedPrograms.map((p) => (
                  <div key={p.id} className="setting-row">
                    <span className="sub">{p.name}</span>
                    {isOwner && (
                      <button type="button" className="btn ghost sm" disabled={progBusyId === p.id} onClick={() => void toggleArchiveProgram(p)}>
                        Restore
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </section>

        <section className="card white s6">
          <div className="head">
            <div>
              <div className="title" style={{ fontSize: 20 }}>Sites</div>
              <div className="sub" style={{ marginTop: 2 }}>Schools and centers where sessions meet.</div>
            </div>
            <span className="pill">{activeSites.length} active</span>
          </div>

          {isOwner && (
            <form onSubmit={addSite} style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="form-two">
                <label className="field">
                  <span className="sr">Site name</span>
                  <input
                    value={newSiteName}
                    onChange={(e) => setNewSiteName(e.target.value)}
                    placeholder="Site name"
                  />
                </label>
                <label className="field">
                  <span className="sr">Short label</span>
                  <input
                    value={newSiteShort}
                    onChange={(e) => setNewSiteShort(e.target.value)}
                    placeholder="Short label (optional)"
                  />
                </label>
              </div>
              <div>
                <button type="submit" className="btn dark sm" disabled={addingSite || !newSiteName.trim()}>
                  {addingSite ? <span className="spin" /> : 'Add site'}
                </button>
              </div>
            </form>
          )}

          {siteErr && <div className="notice bad" role="alert" style={{ marginTop: 12, marginBottom: 0 }}>{siteErr}</div>}

          <div style={{ marginTop: 14 }}>
            {activeSites.length === 0 && (
              <div className="sub" style={{ padding: '12px 0' }}>No active sites yet.</div>
            )}
            {activeSites.map((s) => (
              <div key={s.id} className="setting-row">
                {editSiteId === s.id ? (
                  <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="form-two">
                      <label className="field">
                        Site name
                        <input autoFocus value={editSiteName} onChange={(e) => setEditSiteName(e.target.value)} />
                      </label>
                      <label className="field">
                        Short label
                        <input value={editSiteShort} onChange={(e) => setEditSiteShort(e.target.value)} />
                      </label>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className="btn dark sm" disabled={siteBusyId === s.id} onClick={() => void saveSiteRename(s)}>Save</button>
                      <button type="button" className="btn ghost sm" onClick={() => setEditSiteId(null)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div>
                      <b>{s.name}</b>
                      {s.short_name && <div className="sub" style={{ fontSize: 12.5 }}>Short label: {s.short_name}</div>}
                    </div>
                    {isOwner && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="btn ghost sm" onClick={() => startEditSite(s)}>Rename</button>
                        <button type="button" className="btn ghost sm" disabled={siteBusyId === s.id} onClick={() => void toggleArchiveSite(s)}>Archive</button>
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
          </div>

          {archivedSites.length > 0 && (
            <>
              <div className="divider" />
              <div className="eyebrow">Archived ({archivedSites.length})</div>
              <div style={{ marginTop: 6 }}>
                {archivedSites.map((s) => (
                  <div key={s.id} className="setting-row">
                    <span className="sub">{s.name}</span>
                    {isOwner && (
                      <button type="button" className="btn ghost sm" disabled={siteBusyId === s.id} onClick={() => void toggleArchiveSite(s)}>
                        Restore
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </section>

        {!IS_DEMO && isOwner && (
          <section className="card white s12">
            <div className="head">
              <div>
                <div className="title" style={{ fontSize: 20 }}>Data backups</div>
                <div className="sub" style={{ marginTop: 2 }}>
                  AttendClear exports a full copy of your organization's data every night.
                </div>
              </div>
              <button
                type="button"
                className="btn dark sm"
                disabled={backupBusy}
                onClick={() => void runBackupNow()}
              >
                {backupBusy ? <><span className="spin" />Backing up…</> : 'Back up now'}
              </button>
            </div>

            {backupErr && <div className="notice bad" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>{backupErr}</div>}

            <div style={{ marginTop: 14 }}>
              {backups === null ? (
                <div className="sub" style={{ padding: '10px 0' }}>Loading recent backups…</div>
              ) : backups.length === 0 ? (
                <div className="sub" style={{ padding: '10px 0' }}>
                  No backups saved yet. Click Back up now to export your first copy.
                </div>
              ) : (
                backups.slice(0, 10).map((b) => {
                  const fileName = b.key.split('/').pop() || b.key
                  return (
                    <div key={b.key} className="setting-row">
                      <div>
                        <b>{fileName}</b>
                        <div className="sub" style={{ fontSize: 13 }}>{fmtWhen(b.uploaded, today)}</div>
                      </div>
                      <span className="pill ghost num">{formatBytes(b.size)}</span>
                    </div>
                  )
                })
              )}
            </div>
          </section>
        )}

        <section className="card white s12">
          <div className="head">
            <div>
              <div className="title" style={{ fontSize: 19 }}>Team and invites</div>
              <div className="sub" style={{ marginTop: 2 }}>Manage staff access, remove departed members, or send new invitations.</div>
            </div>
            <Link className="btn ghost sm" to="/team">Open team settings</Link>
          </div>
          {!IS_DEMO && (
            <div style={{ marginTop: 14 }}>
              {memberErr && <div className="notice bad" role="alert" style={{ marginBottom: 10 }}>{memberErr}</div>}
              {members === null ? (
                <div className="sub" style={{ padding: '8px 0' }}>Loading team members…</div>
              ) : members.length === 0 ? (
                <div className="sub" style={{ padding: '8px 0' }}>No team members found.</div>
              ) : (() => {
                const ownerCount = members.filter((m) => m.role === 'owner').length
                const myUserId = auth.status === 'signed_in' ? auth.user?.id : null
                return members.map((m) => {
                  const isLastOwner = m.role === 'owner' && ownerCount <= 1
                  const canRemove = isOwner && !isLastOwner
                  const confirming = confirmRemoveId === m.id
                  return (
                    <div key={m.id} className="setting-row" style={{ gap: 12 }}>
                      <div>
                        <b>
                          {m.name || m.email}
                          {myUserId === m.id && <span className="sub" style={{ fontWeight: 400, marginLeft: 6 }}>(You)</span>}
                        </b>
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
                              onClick={() => void removeTeamMember(m.id)}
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
                })
              })()}
            </div>
          )}
        </section>
      </div>
    </>
  )
}
