import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import type {
  ManualAttendanceResponse,
  Mark,
  OrgSettingsResponse,
  RosterKidItem,
} from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Avatar, EmptyState, ErrorState, Icon, ShimmerCard } from '../components/ui'
import { PROGRAM, SEV, fmtDow, gradeLabel, initials, plural, secs } from '../format'
import { IS_DEMO } from '../mode'

export default function ManualAttendance() {
  const { today, toast, refreshCounts } = useApp()

  const [orgSettings, setOrgSettings] = useState<OrgSettingsResponse | null>(null)
  const [programId, setProgramId] = useState('')
  const [programText, setProgramText] = useState(IS_DEMO ? 'mentoring' : '')
  const [siteId, setSiteId] = useState('')
  const [siteText, setSiteText] = useState('')
  const [heldAt, setHeldAt] = useState(today)

  const [roster, setRoster] = useState<RosterKidItem[] | null>(null)
  const [rosterLoading, setRosterLoading] = useState(true)
  const [rosterErr, setRosterErr] = useState<unknown>(null)

  const [marks, setMarks] = useState<Record<number, Mark>>({})
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [done, setDone] = useState<ManualAttendanceResponse | null>(null)

  useEffect(() => {
    document.title = 'Take attendance · AttendClear'
  }, [])

  useEffect(() => {
    if (today && !heldAt) setHeldAt(today)
  }, [today, heldAt])

  useEffect(() => {
    if (IS_DEMO) return
    api.orgSettings().then((s) => {
      setOrgSettings(s)
      const firstProg = s.programs.find((p) => !p.archived_at)
      if (firstProg) setProgramId(String(firstProg.id))
    }, () => {})
  }, [])

  const activePrograms = useMemo(() => (orgSettings?.programs ?? []).filter((p) => !p.archived_at), [orgSettings])
  const activeSites = useMemo(() => (orgSettings?.sites ?? []).filter((s) => !s.archived_at), [orgSettings])

  const loadRoster = async (pid?: number, sid?: number) => {
    setRosterLoading(true)
    setRosterErr(null)
    try {
      const list = await api.sessionRoster({ program_id: pid, site_id: sid })
      setRoster(list)
      setMarks((prev) => {
        const next: Record<number, Mark> = {}
        for (const k of list) {
          if (prev[k.id]) next[k.id] = prev[k.id]
        }
        return next
      })
    } catch (e) {
      setRosterErr(e)
    } finally {
      setRosterLoading(false)
    }
  }

  useEffect(() => {
    const pid = programId ? Number(programId) : undefined
    const sid = siteId ? Number(siteId) : undefined
    void loadRoster(pid, sid)
  }, [programId, siteId])

  const setKidMark = (kidId: number, mark: Mark) => {
    setMarks((prev) => ({ ...prev, [kidId]: mark }))
  }

  const markAllHere = () => {
    if (!roster) return
    const next: Record<number, Mark> = {}
    for (const k of roster) next[k.id] = 'present'
    setMarks(next)
  }

  const counts = useMemo(() => {
    let present = 0
    let absent = 0
    let unclear = 0
    for (const m of Object.values(marks)) {
      if (m === 'present') present++
      else if (m === 'absent') absent++
      else unclear++
    }
    return { present, absent, unclear, total: present + absent + unclear }
  }, [marks])

  const save = async () => {
    if (!roster || counts.total === 0) return
    const selProg = activePrograms.find((p) => String(p.id) === programId)
    const selSite = activeSites.find((s) => String(s.id) === siteId)
    setSaving(true)
    setSaveErr(null)
    try {
      const rows = roster
        .filter((k) => Boolean(marks[k.id]))
        .map((k) => ({ kid_id: k.id, mark: marks[k.id] }))
      const res = await api.createManualSession({
        program_id: selProg?.id,
        program: selProg ? selProg.slug : (programText.trim() || roster[0]?.program || 'mentoring'),
        site_id: selSite?.id,
        site: selSite ? selSite.name : (siteText.trim() || roster[0]?.site || 'Main site'),
        held_at: heldAt,
        rows,
      })
      setDone(res)
      toast(`Saved attendance for ${plural(res.attendance_written, 'kid')}.`)
      refreshCounts()
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      setSaveErr(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  if (done) {
    const changes = [...done.followups.updated, ...done.followups.created]
    return (
      <>
        <div className="crumb">
          <Link to="/snap">Snap</Link> <span>›</span> <b style={{ color: 'var(--ink)' }}>Attendance saved</b>
        </div>
        <section className="card white" style={{ padding: 32, maxWidth: 760, margin: '0 auto' }}>
          <div className="trace" style={{ marginTop: 0 }}>
            <span className="c"><Icon name="check" style={{ width: 16, height: 16, strokeWidth: 2.6 }} /></span>
            <span><b>Attendance saved.</b> {plural(done.attendance_written, 'line')} recorded in {secs(done.ms)}.</span>
          </div>
          <h1 style={{ fontSize: 36, marginTop: 18 }}>Session recorded</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            {fmtDow(heldAt)} · {done.present} here, {done.absent} missed{done.unclear ? `, ${done.unclear} unclear` : ''}.
          </div>

          <div className="dq import-saved-stats" style={{ marginTop: 20 }}>
            <div><b className="num">{done.present}</b><span>Here</span></div>
            <div><b className="num">{done.absent}</b><span>Missed</span></div>
            <div><b className="num">{done.unclear}</b><span>Unclear</span></div>
            <div><b className="num">{changes.length}</b><span>Follow-up updates</span></div>
          </div>

          {changes.length > 0 && (
            <div style={{ marginTop: 20 }}>
              <div className="eyebrow">Follow-ups updated</div>
              <div style={{ marginTop: 8 }}>
                {done.followups.updated.map((c) => (
                  <Link key={`u-${c.followup_id}`} to={`/calls/${c.followup_id}`} className="setting-row">
                    <b>{c.kid_name}</b>
                    <span className="pill wash">{SEV[c.from]} to {SEV[c.to]}</span>
                  </Link>
                ))}
                {done.followups.created.map((c) => (
                  <Link key={`c-${c.followup_id}`} to={`/calls/${c.followup_id}`} className="setting-row">
                    <b>{c.kid_name}</b>
                    <span className="pill wash">Flagged: {SEV[c.severity]}</span>
                  </Link>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 24 }}>
            <Link className="btn dark" to="/today">Back to Today</Link>
            <Link className="btn ghost" to="/report">View report</Link>
            <button
              type="button"
              className="btn ghost"
              onClick={() => {
                setDone(null)
                setMarks({})
              }}
            >
              Take another session
            </button>
          </div>
        </section>
      </>
    )
  }

  return (
    <>
      <div className="crumb">
        <Link to="/snap">Snap</Link> <span>›</span> <b style={{ color: 'var(--ink)' }}>Take attendance</b>
      </div>

      <div className="tabs">
        <div>
          <h1>Take attendance</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            Tap names on your roster without taking a photo.
          </div>
        </div>
        <Link className="btn ghost sm" to="/snap">Back to Snap</Link>
      </div>

      <section className="card white" style={{ padding: 24, marginBottom: 18 }}>
        <div className="form-three">
          {!IS_DEMO && activePrograms.length > 0 ? (
            <label className="field">
              Program
              <select value={programId} onChange={(e) => setProgramId(e.target.value)}>
                <option value="">All programs</option>
                {activePrograms.map((p) => (
                  <option key={p.id} value={String(p.id)}>{p.name}</option>
                ))}
              </select>
            </label>
          ) : IS_DEMO ? (
            <label className="field">
              Program
              <select value={programText} onChange={(e) => setProgramText(e.target.value)}>
                {Object.entries(PROGRAM).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="field">
              Program
              <input value={programText} onChange={(e) => setProgramText(e.target.value)} placeholder="Mentoring" />
            </label>
          )}

          {!IS_DEMO && activeSites.length > 0 ? (
            <label className="field">
              Site
              <select value={siteId} onChange={(e) => setSiteId(e.target.value)}>
                <option value="">All sites</option>
                {activeSites.map((s) => (
                  <option key={s.id} value={String(s.id)}>{s.name}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="field">
              Site
              <input value={siteText} onChange={(e) => setSiteText(e.target.value)} placeholder="Community center" />
            </label>
          )}

          <label className="field">
            Session date
            <input type="date" value={heldAt} onChange={(e) => setHeldAt(e.target.value)} />
          </label>
        </div>
      </section>

      <section className="card white" style={{ padding: 24 }}>
        <div className="head" style={{ marginBottom: 12 }}>
          <div>
            <div className="title" style={{ fontSize: 20 }}>Roster</div>
            <div className="sub">
              {roster
                ? `${plural(roster.length, 'kid')} · ${counts.present} here, ${counts.absent} missed${counts.unclear ? `, ${counts.unclear} unclear` : ''}`
                : 'Loading active kids…'}
            </div>
          </div>
          {roster && roster.length > 0 && (
            <button type="button" className="btn ghost sm" onClick={markAllHere}>
              <Icon name="check" />Mark all here
            </button>
          )}
        </div>

        {rosterErr ? (
          <ErrorState
            error={rosterErr}
            onRetry={() => void loadRoster(programId ? Number(programId) : undefined, siteId ? Number(siteId) : undefined)}
            inCard={false}
          />
        ) : rosterLoading && !roster ? (
          <ShimmerCard className="" lines={5} />
        ) : !roster || roster.length === 0 ? (
          <EmptyState
            title="No active kids in this roster"
            text="Import your roster or choose another program or site above."
            action={<Link className="btn dark sm" to="/people/import">Import CSV</Link>}
          />
        ) : (
          <div className="manual-list">
            {roster.map((k) => {
              const cur = marks[k.id]
              const meta = [k.grade ? gradeLabel(k.grade) : '', k.school].filter(Boolean).join(' · ')
              return (
                <div key={k.id} className="manual-row">
                  <div className="manual-who">
                    <Avatar text={initials(k.name)} seed={k.id} size={40} />
                    <div style={{ minWidth: 0 }}>
                      <div className="n" style={{ fontWeight: 600 }}>{k.name}</div>
                      {meta && <div className="sub" style={{ fontSize: 13 }}>{meta}</div>}
                    </div>
                  </div>
                  <div className="manual-pills" role="group" aria-label={`Attendance for ${k.name}`}>
                    <button
                      type="button"
                      className={`mpill here${cur === 'present' ? ' on' : ''}`}
                      aria-pressed={cur === 'present'}
                      onClick={() => setKidMark(k.id, 'present')}
                    >
                      Here
                    </button>
                    <button
                      type="button"
                      className={`mpill missed${cur === 'absent' ? ' on' : ''}`}
                      aria-pressed={cur === 'absent'}
                      onClick={() => setKidMark(k.id, 'absent')}
                    >
                      Missed
                    </button>
                    <button
                      type="button"
                      className={`mpill unclear${cur === 'unclear' ? ' on' : ''}`}
                      aria-pressed={cur === 'unclear'}
                      onClick={() => setKidMark(k.id, 'unclear')}
                    >
                      Unclear
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {saveErr && <div className="notice bad" role="alert" style={{ marginTop: 16, marginBottom: 0 }}>{saveErr}</div>}

        {roster && roster.length > 0 && (
          <>
            <div className="divider" />
            <div className="setup-foot">
              <span className="sub" style={{ fontSize: 14 }}>
                {counts.total === 0
                  ? 'Tap at least one kid to save attendance.'
                  : `${counts.total} of ${roster.length} kids marked.`}
              </span>
              <button
                type="button"
                className="btn blue"
                disabled={saving || counts.total === 0}
                onClick={() => void save()}
              >
                {saving ? <><span className="spin" />Saving…</> : 'Save attendance'}
              </button>
            </div>
          </>
        )}
      </section>
    </>
  )
}
