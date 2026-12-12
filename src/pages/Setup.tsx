import { useEffect, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import type { InviteRole, ProgramItem, SiteItem, TeamInvite } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Icon, ShimmerCard } from '../components/ui'

export const TIME_ZONES: { value: string; label: string }[] = [
  { value: 'America/New_York', label: 'Eastern Time (New York, Miami)' },
  { value: 'America/Chicago', label: 'Central Time (Chicago, Dallas)' },
  { value: 'America/Denver', label: 'Mountain Time (Denver)' },
  { value: 'America/Phoenix', label: 'Arizona (Phoenix)' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (Los Angeles, Seattle)' },
  { value: 'America/Anchorage', label: 'Alaska (Anchorage)' },
  { value: 'Pacific/Honolulu', label: 'Hawaii (Honolulu)' },
  { value: 'America/Puerto_Rico', label: 'Atlantic Time (Puerto Rico)' },
]

export const MONTHS: { value: number; label: string }[] = [
  { value: 1, label: 'January' },
  { value: 2, label: 'February' },
  { value: 3, label: 'March' },
  { value: 4, label: 'April' },
  { value: 5, label: 'May' },
  { value: 6, label: 'June' },
  { value: 7, label: 'July' },
  { value: 8, label: 'August' },
  { value: 9, label: 'September' },
  { value: 10, label: 'October' },
  { value: 11, label: 'November' },
  { value: 12, label: 'December' },
]

const PROGRAM_SUGGESTIONS = [
  'Mentoring',
  'After-school tutoring',
  'Workshops',
  'Sports',
  'Art club',
  'Homework help',
  'Leadership',
]

const STEP_LABELS = ['Organization', 'Programs', 'Sites', 'Invite team'] as const

export default function Setup() {
  const nav = useNavigate()
  const { auth, refreshAuth, toast } = useApp()

  const [step, setStep] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<unknown>(null)

  // Step 1: org details
  const [orgName, setOrgName] = useState('')
  const [timeZone, setTimeZone] = useState('America/New_York')
  const [fiscalMonth, setFiscalMonth] = useState(7)
  const [officePhone, setOfficePhone] = useState('')
  const [savingOrg, setSavingOrg] = useState(false)
  const [orgErr, setOrgErr] = useState<string | null>(null)

  // Step 2: programs
  const [programs, setPrograms] = useState<ProgramItem[]>([])
  const [newProgram, setNewProgram] = useState('')
  const [addingProg, setAddingProg] = useState(false)
  const [progBusyId, setProgBusyId] = useState<number | null>(null)
  const [progErr, setProgErr] = useState<string | null>(null)

  // Step 3: sites
  const [sites, setSites] = useState<SiteItem[]>([])
  const [newSiteName, setNewSiteName] = useState('')
  const [newSiteShort, setNewSiteShort] = useState('')
  const [addingSite, setAddingSite] = useState(false)
  const [siteBusyId, setSiteBusyId] = useState<number | null>(null)
  const [siteErr, setSiteErr] = useState<string | null>(null)

  // Step 4: team invites
  const [invites, setInvites] = useState<TeamInvite[]>([])
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<InviteRole>('staff')
  const [sendingInvite, setSendingInvite] = useState(false)
  const [inviteErr, setInviteErr] = useState<string | null>(null)

  // Finish / skip
  const [finishing, setFinishing] = useState(false)
  const [finishErr, setFinishErr] = useState<string | null>(null)

  const isOwner = auth.role === 'owner'

  useEffect(() => {
    document.title = 'Setup · AttendClear'
  }, [])

  const loadAll = async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const [settings, teamData] = await Promise.all([
        api.orgSettings(),
        api.team().catch(() => null),
      ])
      setOrgName(settings.org.name)
      setTimeZone(settings.org.time_zone || 'America/New_York')
      setFiscalMonth(settings.org.fiscal_year_start_month || 7)
      setOfficePhone(settings.org.office_phone || '')
      setPrograms(settings.programs)
      setSites(settings.sites)
      if (teamData) setInvites(teamData.invites)
    } catch (e) {
      setLoadErr(e)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadAll()
  }, [])

  const tzOptions = TIME_ZONES.some((t) => t.value === timeZone)
    ? TIME_ZONES
    : [{ value: timeZone, label: timeZone }, ...TIME_ZONES]

  const activePrograms = programs.filter((p) => !p.archived_at)
  const activeSites = sites.filter((s) => !s.archived_at)

  const saveStep1 = async (e: FormEvent) => {
    e.preventDefault()
    if (!orgName.trim()) {
      setOrgErr('Enter your organization name.')
      return
    }
    setSavingOrg(true)
    setOrgErr(null)
    try {
      const updated = await api.updateOrgSettings({
        name: orgName.trim(),
        time_zone: timeZone,
        fiscal_year_start_month: fiscalMonth,
        office_phone: officePhone.trim() || null,
      })
      setOrgName(updated.org.name)
      await refreshAuth()
      setStep(1)
    } catch (err) {
      setOrgErr(errMsg(err))
    } finally {
      setSavingOrg(false)
    }
  }

  const addProgramByName = async (name: string) => {
    const clean = name.trim()
    if (!clean) return
    setAddingProg(true)
    setProgErr(null)
    try {
      const created = await api.createProgram({ name: clean })
      setPrograms((prev) => {
        const exists = prev.some((p) => p.id === created.id)
        return exists ? prev.map((p) => (p.id === created.id ? created : p)) : [...prev, created]
      })
      setNewProgram('')
    } catch (err) {
      setProgErr(errMsg(err))
    } finally {
      setAddingProg(false)
    }
  }

  const handleAddProgram = (e: FormEvent) => {
    e.preventDefault()
    void addProgramByName(newProgram)
  }

  const toggleArchiveProgram = async (p: ProgramItem) => {
    setProgBusyId(p.id)
    setProgErr(null)
    try {
      const updated = await api.updateProgram(p.id, { archived: !p.archived_at })
      setPrograms((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
    } catch (err) {
      setProgErr(errMsg(err))
    } finally {
      setProgBusyId(null)
    }
  }

  const handleAddSite = async (e: FormEvent) => {
    e.preventDefault()
    const clean = newSiteName.trim()
    if (!clean) return
    setAddingSite(true)
    setSiteErr(null)
    try {
      const created = await api.createSite({
        name: clean,
        short_name: newSiteShort.trim() || undefined,
      })
      setSites((prev) => {
        const exists = prev.some((s) => s.id === created.id)
        return exists ? prev.map((s) => (s.id === created.id ? created : s)) : [...prev, created]
      })
      setNewSiteName('')
      setNewSiteShort('')
    } catch (err) {
      setSiteErr(errMsg(err))
    } finally {
      setAddingSite(false)
    }
  }

  const toggleArchiveSite = async (s: SiteItem) => {
    setSiteBusyId(s.id)
    setSiteErr(null)
    try {
      const updated = await api.updateSite(s.id, { archived: !s.archived_at })
      setSites((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
    } catch (err) {
      setSiteErr(errMsg(err))
    } finally {
      setSiteBusyId(null)
    }
  }

  const handleSendInvite = async (e: FormEvent) => {
    e.preventDefault()
    if (!inviteEmail.trim()) return
    setSendingInvite(true)
    setInviteErr(null)
    try {
      const created = await api.createInvite({ email: inviteEmail.trim(), role: inviteRole })
      setInvites((prev) => [created, ...prev])
      setInviteEmail('')
      toast('Invite email sent.')
    } catch (err) {
      setInviteErr(errMsg(err))
    } finally {
      setSendingInvite(false)
    }
  }

  const finishSetup = async (destination: '/today' | '/people/import' = '/today') => {
    setFinishing(true)
    setFinishErr(null)
    try {
      if (isOwner) {
        await api.updateOrgSettings({ complete_setup: true })
        await refreshAuth()
      }
      toast('Setup complete.')
      nav(destination, { replace: true })
    } catch (err) {
      setFinishErr(errMsg(err))
      setFinishing(false)
    }
  }

  const skipForNow = async () => {
    setFinishing(true)
    setFinishErr(null)
    try {
      if (isOwner) {
        await api.updateOrgSettings({ complete_setup: true })
        await refreshAuth()
      }
      nav('/today', { replace: true })
    } catch (err) {
      setFinishErr(errMsg(err))
      setFinishing(false)
    }
  }

  if (loadErr) return <ErrorState error={loadErr} onRetry={() => void loadAll()} />
  if (loading) {
    return (
      <div className="setup-wrap">
        <ShimmerCard className="card white" lines={5} tall />
      </div>
    )
  }

  if (!isOwner) {
    return (
      <div className="setup-wrap">
        <section className="card white" style={{ padding: 32 }}>
          <div className="eyebrow">Organization setup</div>
          <h1 style={{ fontSize: 32, marginTop: 6 }}>Almost ready</h1>
          <p className="sub" style={{ fontSize: 16, marginTop: 8 }}>
            An organization owner can finish setting up programs and sites in Settings. You can go straight to Today.
          </p>
          <div style={{ marginTop: 22 }}>
            <button type="button" className="btn dark" onClick={() => nav('/today', { replace: true })}>
              Go to Today
            </button>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className="setup-wrap">
      <div className="head" style={{ marginBottom: 18 }}>
        <div>
          <div className="eyebrow">Welcome to AttendClear</div>
          <h1 style={{ fontSize: 36, marginTop: 4 }}>Set up your organization</h1>
        </div>
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => void skipForNow()}
          disabled={finishing}
        >
          Skip for now
        </button>
      </div>

      <div className="pipe setup-steps" aria-label="Setup steps">
        {STEP_LABELS.map((label, idx) => {
          const done = idx < step
          const now = idx === step
          return (
            <button
              key={label}
              type="button"
              className={`step${now ? ' now' : done ? '' : ' wait'}`}
              onClick={() => setStep(idx)}
              aria-current={now ? 'step' : undefined}
            >
              <span className="c">
                {done ? <Icon name="check" /> : idx + 1}
              </span>
              {label}
            </button>
          )
        })}
      </div>

      {finishErr && <div className="notice bad" role="alert">{finishErr}</div>}

      {step === 0 && (
        <section className="card white" style={{ padding: 32 }}>
          <div className="title">Organization details</div>
          <div className="sub" style={{ marginTop: 4 }}>
            This sets your local clock for daily sheets, your fiscal calendar for reports, and your display name on family messages.
          </div>

          <form onSubmit={saveStep1} style={{ marginTop: 22, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <label className="field">
              Organization name
              <input
                required
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                placeholder="Miami Youth Collective"
              />
            </label>

            <div className="form-two">
              <label className="field">
                Time zone
                <select value={timeZone} onChange={(e) => setTimeZone(e.target.value)}>
                  {tzOptions.map((tz) => (
                    <option key={tz.value} value={tz.value}>{tz.label}</option>
                  ))}
                </select>
              </label>

              <label className="field">
                Fiscal year starts in
                <select value={fiscalMonth} onChange={(e) => setFiscalMonth(Number(e.target.value))}>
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
                value={officePhone}
                onChange={(e) => setOfficePhone(e.target.value)}
                placeholder="(305) 555-0140"
              />
            </label>

            {orgErr && <div className="notice bad" role="alert" style={{ marginBottom: 0 }}>{orgErr}</div>}

            <div className="setup-foot">
              <span className="sub" style={{ fontSize: 13 }}>Step 1 of 4. You can change any of these later in Settings.</span>
              <button type="submit" className="btn dark" disabled={savingOrg}>
                {savingOrg ? <><span className="spin" />Saving…</> : 'Save and continue'}
              </button>
            </div>
          </form>
        </section>
      )}

      {step === 1 && (
        <section className="card white" style={{ padding: 32 }}>
          <div className="title">Add your programs</div>
          <div className="sub" style={{ marginTop: 4 }}>
            Tap a common youth program or type your own. Kids and attendance sheets are grouped by program.
          </div>

          <div className="chip-grid" style={{ marginTop: 18 }}>
            {PROGRAM_SUGGESTIONS.map((name) => {
              const alreadyAdded = activePrograms.some((p) => p.name.toLowerCase() === name.toLowerCase())
              return (
                <button
                  key={name}
                  type="button"
                  className={`pill${alreadyAdded ? ' wash' : ' ghost'}`}
                  disabled={alreadyAdded || addingProg}
                  onClick={() => void addProgramByName(name)}
                  style={{ height: 36, padding: '0 14px' }}
                >
                  {alreadyAdded ? <Icon name="check" style={{ width: 14, height: 14 }} /> : '+'} {name}
                </button>
              )
            })}
          </div>

          <form onSubmit={handleAddProgram} className="inline-add" style={{ marginTop: 18 }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="sr">Program name</span>
              <input
                value={newProgram}
                onChange={(e) => setNewProgram(e.target.value)}
                placeholder="Type a program name, like Robotics or Soccer"
              />
            </label>
            <button type="submit" className="btn dark" disabled={addingProg || !newProgram.trim()}>
              {addingProg ? <span className="spin" /> : 'Add program'}
            </button>
          </form>

          {progErr && <div className="notice bad" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>{progErr}</div>}

          <div className="divider" />

          <div className="eyebrow">Your programs ({activePrograms.length})</div>
          {programs.length === 0 ? (
            <div className="sub" style={{ padding: '14px 0' }}>
              No programs added yet. Add at least one now, or add them later in Settings.
            </div>
          ) : (
            <div style={{ marginTop: 8 }}>
              {programs.map((p) => (
                <div key={p.id} className="setting-row">
                  <div>
                    <b style={{ opacity: p.archived_at ? 0.5 : 1 }}>{p.name}</b>
                    {p.archived_at && <span className="pill ghost" style={{ marginLeft: 8, height: 24, fontSize: 12 }}>Archived</span>}
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={progBusyId === p.id}
                    onClick={() => void toggleArchiveProgram(p)}
                  >
                    {p.archived_at ? 'Restore' : 'Remove'}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="setup-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(0)}>Back</button>
            <button type="button" className="btn dark" onClick={() => setStep(2)}>Continue</button>
          </div>
        </section>
      )}

      {step === 2 && (
        <section className="card white" style={{ padding: 32 }}>
          <div className="title">Add your sites</div>
          <div className="sub" style={{ marginTop: 4 }}>
            Where do sessions happen? Add each school, community center, or office.
          </div>

          <form onSubmit={handleAddSite} style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-two">
              <label className="field">
                Site name
                <input
                  value={newSiteName}
                  onChange={(e) => setNewSiteName(e.target.value)}
                  placeholder="Citrus Grove Middle School"
                />
              </label>
              <label className="field">
                Short label (optional)
                <input
                  value={newSiteShort}
                  onChange={(e) => setNewSiteShort(e.target.value)}
                  placeholder="Citrus Grove"
                />
              </label>
            </div>
            <div>
              <button type="submit" className="btn dark sm" disabled={addingSite || !newSiteName.trim()}>
                {addingSite ? <><span className="spin" />Adding…</> : 'Add site'}
              </button>
            </div>
          </form>

          {siteErr && <div className="notice bad" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>{siteErr}</div>}

          <div className="divider" />

          <div className="eyebrow">Your sites ({activeSites.length})</div>
          {sites.length === 0 ? (
            <div className="sub" style={{ padding: '14px 0' }}>
              No sites added yet. You can add them now or let your CSV roster import create them automatically.
            </div>
          ) : (
            <div style={{ marginTop: 8 }}>
              {sites.map((s) => (
                <div key={s.id} className="setting-row">
                  <div>
                    <b style={{ opacity: s.archived_at ? 0.5 : 1 }}>{s.name}</b>
                    {s.short_name && <span className="sub" style={{ marginLeft: 8, fontSize: 13 }}>Short: {s.short_name}</span>}
                    {s.archived_at && <span className="pill ghost" style={{ marginLeft: 8, height: 24, fontSize: 12 }}>Archived</span>}
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={siteBusyId === s.id}
                    onClick={() => void toggleArchiveSite(s)}
                  >
                    {s.archived_at ? 'Restore' : 'Remove'}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="setup-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(1)}>Back</button>
            <button type="button" className="btn dark" onClick={() => setStep(3)}>Continue</button>
          </div>
        </section>
      )}

      {step === 3 && (
        <section className="card white" style={{ padding: 32 }}>
          <div className="title">Invite your team</div>
          <div className="sub" style={{ marginTop: 4 }}>
            Invite program staff who capture attendance or follow up with families. This step is optional.
          </div>

          <form onSubmit={handleSendInvite} style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-two">
              <label className="field">
                Work email
                <input
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="staff@organization.org"
                />
              </label>
              <label className="field">
                Role
                <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as InviteRole)}>
                  <option value="staff">Staff</option>
                  <option value="owner">Owner</option>
                </select>
              </label>
            </div>
            {inviteErr && <div className="notice bad" role="alert" style={{ marginBottom: 0 }}>{inviteErr}</div>}
            <div>
              <button type="submit" className="btn ghost sm" disabled={sendingInvite || !inviteEmail.trim()}>
                {sendingInvite ? <><span className="spin dk" />Sending…</> : 'Send invite'}
              </button>
            </div>
          </form>

          {invites.length > 0 && (
            <>
              <div className="divider" />
              <div className="eyebrow">Pending invites ({invites.length})</div>
              <div style={{ marginTop: 8 }}>
                {invites.map((inv) => (
                  <div key={inv.id} className="setting-row">
                    <span>{inv.email}</span>
                    <span className="pill ghost" style={{ height: 26, textTransform: 'capitalize' }}>{inv.role}</span>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="divider" />

          <div className="setup-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(2)} disabled={finishing}>Back</button>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn ghost"
                disabled={finishing}
                onClick={() => void finishSetup('/people/import')}
              >
                Finish and import CSV
              </button>
              <button
                type="button"
                className="btn blue"
                disabled={finishing}
                onClick={() => void finishSetup('/today')}
              >
                {finishing ? <><span className="spin" />Finishing…</> : 'Finish setup'}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
