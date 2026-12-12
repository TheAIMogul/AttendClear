import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import QRCode from 'qrcode'
import type { OrgSettingsResponse, PrintableSheet } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Icon, ShimmerCard, useApi } from '../components/ui'
import { PROGRAM, fmtDow, fmtFull, fmtWhen, plural } from '../format'
import { IS_DEMO } from '../mode'

function QrVector({ value }: { value: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    QRCode.toString(value, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#0B0C10', light: '#FFFFFF' } })
      .then((svg) => {
        if (alive) setSrc(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
      })
      .catch(() => {
        if (alive) setSrc(null)
      })
    return () => { alive = false }
  }, [value])

  if (!src) return <div className="psheet-qr-box" aria-hidden="true" />
  return <img src={src} alt="Session QR code" className="psheet-qr-img" />
}

export default function PrintSheet() {
  const { today, toast } = useApp()
  const recent = useApi(api.listPrintableSheets, [])
  const [orgSettings, setOrgSettings] = useState<OrgSettingsResponse | null>(null)

  const [programId, setProgramId] = useState('')
  const [programText, setProgramText] = useState(IS_DEMO ? 'mentoring' : '')
  const [siteId, setSiteId] = useState('')
  const [siteText, setSiteText] = useState('')
  const [heldAt, setHeldAt] = useState(today)
  const [facilitator, setFacilitator] = useState('')
  const [blankRows, setBlankRows] = useState(6)

  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [sheet, setSheet] = useState<PrintableSheet | null>(null)

  useEffect(() => {
    document.title = 'Print sheet · AttendClear'
  }, [])

  useEffect(() => {
    if (today && !heldAt) setHeldAt(today)
  }, [today, heldAt])

  useEffect(() => {
    if (IS_DEMO) return
    api.orgSettings().then((s) => {
      setOrgSettings(s)
      const firstProg = s.programs.find((p) => !p.archived_at)
      const firstSite = s.sites.find((x) => !x.archived_at)
      if (firstProg) setProgramId(String(firstProg.id))
      if (firstSite) setSiteId(String(firstSite.id))
    }, () => {})
  }, [])

  const activePrograms = useMemo(() => (orgSettings?.programs ?? []).filter((p) => !p.archived_at), [orgSettings])
  const activeSites = useMemo(() => (orgSettings?.sites ?? []).filter((s) => !s.archived_at), [orgSettings])

  const progLabel = (slug: string) => {
    const found = orgSettings?.programs.find((p) => p.slug === slug || p.name === slug)
    return found?.name ?? PROGRAM[slug] ?? slug
  }

  const createSheet = async (e: FormEvent) => {
    e.preventDefault()
    if (!heldAt) {
      setErr('Pick a session date.')
      return
    }
    const selProg = activePrograms.find((p) => String(p.id) === programId)
    const selSite = activeSites.find((s) => String(s.id) === siteId)
    if (!selProg && !programText.trim()) {
      setErr('Choose or enter a program.')
      return
    }
    setBusy(true)
    setErr(null)
    try {
      const created = await api.createPrintableSheet({
        program_id: selProg?.id,
        program: selProg ? selProg.slug : programText.trim(),
        site_id: selSite?.id,
        site: selSite ? selSite.name : (siteText.trim() || undefined),
        held_at: heldAt,
        facilitator_name: facilitator.trim() || undefined,
        blank_rows: Math.max(0, Math.min(20, Number(blankRows) || 0)),
      })
      setSheet(created)
      toast('Printable sheet ready.')
      recent.reload(true)
    } catch (x) {
      setErr(errMsg(x))
    } finally {
      setBusy(false)
    }
  }

  const allLines = useMemo(() => {
    if (!sheet) return []
    const lines: { index: number; name: string; walkin: boolean }[] = sheet.rows.map((r) => ({
      index: r.row_index,
      name: r.name,
      walkin: false,
    }))
    const start = lines.length + 1
    for (let i = 0; i < sheet.blank_rows; i++) {
      lines.push({ index: start + i, name: '', walkin: true })
    }
    return lines
  }, [sheet])

  return (
    <div className={sheet ? 'print-sheet-page' : undefined}>
      <div className="crumb noprint">
        <Link to="/snap">Snap</Link> <span>›</span> <b style={{ color: 'var(--ink)' }}>Print sign-in sheet</b>
      </div>

      <div className="tabs noprint">
        <div>
          <h1>Print a sign-in sheet</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            Each sheet pre-prints your roster and adds a QR code so program, site, and date read automatically.
          </div>
        </div>
        <Link className="btn ghost sm" to="/snap">Back to Snap</Link>
      </div>

      <section className="card white noprint" style={{ padding: 28 }}>
        <form onSubmit={createSheet} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="form-two">
            {!IS_DEMO && activePrograms.length > 0 ? (
              <label className="field">
                Program
                <select value={programId} onChange={(e) => setProgramId(e.target.value)}>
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
                <input required value={programText} onChange={(e) => setProgramText(e.target.value)} placeholder="Mentoring" />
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
                <input value={siteText} onChange={(e) => setSiteText(e.target.value)} placeholder="Community center or school" />
              </label>
            )}
          </div>

          <div className="form-three">
            <label className="field">
              Session date
              <input required type="date" value={heldAt} onChange={(e) => setHeldAt(e.target.value)} />
            </label>
            <label className="field">
              Leader or mentor (optional)
              <input value={facilitator} onChange={(e) => setFacilitator(e.target.value)} placeholder="Leave blank to write by hand" />
            </label>
            <label className="field">
              Blank walk-in rows
              <input
                type="number"
                min={0}
                max={20}
                value={blankRows}
                onChange={(e) => setBlankRows(Number(e.target.value))}
              />
            </label>
          </div>

          {err && <div className="notice bad" role="alert" style={{ marginBottom: 0 }}>{err}</div>}

          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
            <button type="submit" className="btn dark" disabled={busy}>
              {busy ? <><span className="spin" />Creating sheet…</> : <><Icon name="sheet" />Create printable sheet</>}
            </button>
            {sheet && (
              <button type="button" className="btn blue" onClick={() => window.print()}>
                Print or save PDF
              </button>
            )}
          </div>
        </form>
      </section>

      {sheet && (
        <div className="psheet-shell">
          <div className="head noprint" style={{ margin: '22px 0 12px' }}>
            <div>
              <div className="title" style={{ fontSize: 19 }}>Print preview</div>
              <div className="sub">
                {progLabel(sheet.program)}{sheet.site ? ` · ${sheet.site}` : ''} · {fmtDow(sheet.held_at)} · {plural(sheet.rows.length, 'enrolled kid')} and {plural(sheet.blank_rows, 'walk-in row')}
              </div>
            </div>
            <button type="button" className="btn blue sm" onClick={() => window.print()}>
              Print or save PDF
            </button>
          </div>

          <article className="psheet" aria-label="Printable sign-in sheet">
            <header className="psheet-head">
              <div className="psheet-meta">
                <div className="psheet-org">{sheet.org_name}</div>
                <h2 className="psheet-title">Attendance Sign-In Sheet</h2>
                <div className="psheet-fields">
                  <div><span>Program</span><b>{progLabel(sheet.program)}</b></div>
                  <div><span>Site</span><b>{sheet.site || 'All sites'}</b></div>
                  <div><span>Date</span><b>{fmtFull(sheet.held_at) || sheet.held_at}</b></div>
                  <div>
                    <span>Mentor / Facilitator</span>
                    <b>{sheet.facilitator_name || <span className="psheet-blank-line" />}</b>
                  </div>
                </div>
              </div>
              <div className="psheet-qr">
                <QrVector value={sheet.qr_payload} />
                <div className="psheet-code">{sheet.code}</div>
              </div>
            </header>

            <table className="psheet-table">
              <thead>
                <tr>
                  <th className="psheet-col-num">#</th>
                  <th className="psheet-col-name">NAME</th>
                  <th className="psheet-col-here">HERE ✓</th>
                </tr>
              </thead>
              <tbody>
                {allLines.map((line) => (
                  <tr key={line.index} className={line.walkin ? 'walkin' : undefined}>
                    <td className="psheet-col-num num">{line.index}</td>
                    <td className="psheet-col-name">{line.name}</td>
                    <td className="psheet-col-here"><span className="psheet-box" aria-hidden="true" /></td>
                  </tr>
                ))}
              </tbody>
            </table>

            <footer className="psheet-foot">
              <span>Check the HERE box for every student present. Write walk-in names on the blank lines below.</span>
              <span className="psheet-foot-code">{sheet.code}</span>
            </footer>
          </article>
        </div>
      )}

      <section className="card noprint" style={{ marginTop: 22 }}>
        <div className="head">
          <div>
            <div className="title" style={{ fontSize: 19 }}>Recent sheets</div>
            <div className="sub">Reopen any sheet to print another copy.</div>
          </div>
          {recent.data && <span className="pill">{plural(recent.data.length, 'sheet')}</span>}
        </div>

        {recent.error ? (
          <ErrorState error={recent.error} onRetry={recent.reload} inCard={false} />
        ) : !recent.data ? (
          <ShimmerCard className="" lines={3} />
        ) : recent.data.length === 0 ? (
          <div className="sub" style={{ padding: '14px 0' }}>No printable sheets created yet.</div>
        ) : (
          <div style={{ marginTop: 8 }}>
            {recent.data.map((s) => (
              <div key={s.id} className="setting-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {progLabel(s.program)}{s.site ? ` · ${s.site}` : ''} · {fmtDow(s.held_at)}
                  </div>
                  <div className="sub" style={{ fontSize: 13 }}>
                    Code {s.code} · {plural(s.rows.length, 'name')} · created {fmtWhen(s.created_at, today)}
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn ${sheet?.id === s.id ? 'dark' : 'ghost'} sm`}
                  onClick={() => {
                    setSheet(s)
                    window.scrollTo({ top: 0, behavior: 'smooth' })
                  }}
                >
                  {sheet?.id === s.id ? 'Viewing' : 'Open sheet'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
