import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { Link } from 'react-router'
import type {
  ColumnMapping,
  ImportBatch,
  ImportCommitResponse,
  ImportField,
  ImportPreviewResponse,
  ImportPreviewRow,
  ImportUndoResponse,
} from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Icon, ShimmerCard, useApi } from '../components/ui'
import { LANG_SHORT, fmtWhen, plural } from '../format'

const FIELD_GROUPS: {
  title: string
  fields: { key: ImportField; label: string; hint?: string }[]
}[] = [
  {
    title: 'Kid',
    fields: [
      { key: 'kid_name', label: 'Kid full name', hint: 'Use if first and last name are in one column' },
      { key: 'kid_first', label: 'Kid first name' },
      { key: 'kid_last', label: 'Kid last name' },
      { key: 'school', label: 'School' },
      { key: 'grade', label: 'Grade' },
    ],
  },
  {
    title: 'Guardian and contact',
    fields: [
      { key: 'guardian_name', label: 'Guardian full name', hint: 'Use if first and last name are in one column' },
      { key: 'guardian_first', label: 'Guardian first name' },
      { key: 'guardian_last', label: 'Guardian last name' },
      { key: 'guardian_email', label: 'Guardian email', hint: 'Required to send family messages' },
      { key: 'guardian_phone', label: 'Guardian phone' },
      { key: 'language', label: 'Language' },
    ],
  },
  {
    title: 'Program placement',
    fields: [
      { key: 'program', label: 'Program' },
      { key: 'site', label: 'Site' },
    ],
  },
]

type RowFilter = 'all' | 'new' | 'linked' | 'duplicate' | 'missing_email' | 'invalid'

function RowStatusPill({ row }: { row: ImportPreviewRow }) {
  if (row.status === 'new') {
    return <span className="pill wash" style={{ height: 26 }}>New</span>
  }
  if (row.status === 'linked') {
    return <span className="pill" style={{ color: 'var(--good)', background: 'rgba(47,163,107,.12)', height: 26 }}>Linked family</span>
  }
  if (row.status === 'duplicate') {
    return <span className="pill" style={{ color: '#B86A1E', background: 'rgba(240,150,60,.14)', height: 26 }}>Duplicate</span>
  }
  return <span className="pill" style={{ color: 'var(--urgent)', background: 'rgba(229,72,77,.10)', height: 26 }}>Needs fix</span>
}

function BatchHistory({
  batches,
  today,
  undoingId,
  onUndo,
  onReload,
  error,
}: {
  batches: ImportBatch[] | null
  today: string
  undoingId: number | null
  onUndo: (id: number) => void
  onReload: () => void
  error: unknown
}) {
  if (error) return <ErrorState error={error} onRetry={onReload} />
  if (!batches) return <ShimmerCard className="card" lines={3} />
  if (batches.length === 0) return null

  return (
    <section className="card" style={{ marginTop: 18 }}>
      <div className="head">
        <div>
          <div className="title" style={{ fontSize: 19 }}>Recent imports</div>
          <div className="sub">Any import can be undone within 24 hours.</div>
        </div>
        <span className="pill">{plural(batches.length, 'import')}</span>
      </div>
      <div style={{ marginTop: 10 }}>
        {batches.map((b) => (
          <div key={b.id} className="setting-row">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{b.filename}</div>
              <div className="sub" style={{ fontSize: 13 }}>
                {fmtWhen(b.created_at, today)} · {plural(b.kids_created, 'kid')} · {plural(b.families_created, 'new family', 'new families')}
                {b.linked_count > 0 ? ` · ${b.linked_count} linked` : ''}
                {b.missing_email_count > 0 ? ` · ${b.missing_email_count} without email` : ''}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {b.undone_at ? (
                <span className="pill ghost">Undone</span>
              ) : b.can_undo ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={undoingId === b.id}
                  onClick={() => onUndo(b.id)}
                >
                  {undoingId === b.id ? <><span className="spin dk" />Undoing…</> : 'Undo this import'}
                </button>
              ) : (
                <span className="pill ghost">24h window ended</span>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export default function RosterImport() {
  const { today, toast, refreshCounts } = useApp()
  const batches = useApi(api.listImports, [])

  const fileInput = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
  const [dragOver, setDragOver] = useState(false)

  const [filename, setFilename] = useState('')
  const [csvText, setCsvText] = useState('')
  const [mapping, setMapping] = useState<ColumnMapping>({})
  const [mappingDirty, setMappingDirty] = useState(false)
  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null)
  const [skipRows, setSkipRows] = useState<Set<number>>(new Set())
  const [rowFilter, setRowFilter] = useState<RowFilter>('all')

  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const [saved, setSaved] = useState<ImportCommitResponse | null>(null)
  const [undoneResult, setUndoneResult] = useState<ImportUndoResponse | null>(null)
  const [undoingId, setUndoingId] = useState<number | null>(null)

  useEffect(() => {
    document.title = 'Import roster · AttendClear'
  }, [])

  const applyPreview = (res: ImportPreviewResponse) => {
    setPreview(res)
    setMapping(res.mapping)
    setMappingDirty(false)
    const defaultSkips = new Set<number>()
    for (const r of res.rows) {
      if (r.status === 'duplicate') defaultSkips.add(r.row)
    }
    setSkipRows(defaultSkips)
    setRowFilter('all')
  }

  const handleFile = async (file: File | undefined) => {
    if (!file) return
    setErr(null)
    setBusy(true)
    try {
      const text = await file.text()
      if (!text.trim()) {
        setErr('That file is empty. Choose a CSV file with at least one header row and one data row.')
        setBusy(false)
        return
      }
      setFilename(file.name)
      setCsvText(text)
      const res = await api.previewImport({ csv_text: text, filename: file.name })
      applyPreview(res)
      setSaved(null)
      setUndoneResult(null)
      setStep(2)
    } catch (e) {
      setErr(errMsg(e))
    } finally {
      setBusy(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const f = e.dataTransfer.files?.[0]
    if (f) void handleFile(f)
  }

  const updateField = (field: ImportField, value: string) => {
    setMapping((prev) => ({ ...prev, [field]: value || null }))
    setMappingDirty(true)
  }

  const refreshPreview = async (advanceToStep3 = false) => {
    if (!csvText) return
    setBusy(true)
    setErr(null)
    try {
      const res = await api.previewImport({ csv_text: csvText, filename, mapping })
      applyPreview(res)
      if (advanceToStep3) setStep(3)
    } catch (e) {
      setErr(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const toggleSkip = (rowNum: number) => {
    setSkipRows((prev) => {
      const next = new Set(prev)
      if (next.has(rowNum)) next.delete(rowNum)
      else next.add(rowNum)
      return next
    })
  }

  const rowsToImportCount = useMemo(() => {
    if (!preview) return 0
    return preview.rows.filter((r) => r.status !== 'invalid' && !skipRows.has(r.row)).length
  }, [preview, skipRows])

  const filteredRows = useMemo(() => {
    if (!preview) return []
    return preview.rows.filter((r) => {
      if (rowFilter === 'all') return true
      if (rowFilter === 'missing_email') return r.missing_email
      return r.status === rowFilter
    })
  }, [preview, rowFilter])

  const commit = async () => {
    if (!preview || !csvText) return
    setBusy(true)
    setErr(null)
    try {
      const res = await api.commitImport({
        csv_text: csvText,
        filename: preview.filename,
        mapping,
        skip_rows: Array.from(skipRows),
      })
      setSaved(res)
      setUndoneResult(null)
      setStep(4)
      toast(`Saved ${plural(res.kids_created, 'kid')} to your roster.`)
      refreshCounts()
      batches.reload(true)
    } catch (e) {
      setErr(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const undoBatch = async (batchId: number) => {
    setUndoingId(batchId)
    setErr(null)
    try {
      const res = await api.undoImport(batchId)
      if (saved && saved.batch_id === batchId) {
        setUndoneResult(res)
      }
      toast(`Removed ${plural(res.removed.kids, 'kid')} and ${plural(res.removed.families, 'family', 'families')}.`)
      refreshCounts()
      batches.reload(true)
    } catch (e) {
      setErr(errMsg(e))
      toast(errMsg(e))
    } finally {
      setUndoingId(null)
    }
  }

  const resetWizard = () => {
    setStep(1)
    setFilename('')
    setCsvText('')
    setMapping({})
    setMappingDirty(false)
    setPreview(null)
    setSkipRows(new Set())
    setSaved(null)
    setUndoneResult(null)
    setErr(null)
  }

  const stepLabels = ['Upload CSV', 'Match columns', 'Preview and duplicates', 'Saved'] as const

  return (
    <>
      <div className="crumb">
        <Link to="/people">People</Link> <span>›</span> <b style={{ color: 'var(--ink)' }}>Import roster</b>
      </div>

      <div className="tabs">
        <div>
          <h1>Import roster</h1>
          <div className="sub" style={{ fontSize: 16, marginTop: 4 }}>
            Upload a CSV spreadsheet. We match columns, flag duplicates, and let you undo within 24 hours.
          </div>
        </div>
        <Link className="btn ghost sm" to="/people">Back to People</Link>
      </div>

      <div className="pipe" aria-label="Import steps">
        {stepLabels.map((label, idx) => {
          const n = idx + 1
          const done = n < step
          const now = n === step
          return (
            <div key={label} className={`step${now ? ' now' : done ? '' : ' wait'}`}>
              <span className="c">{done ? <Icon name="check" /> : n}</span>
              {label}
            </div>
          )
        })}
      </div>

      {err && <div className="notice bad" role="alert">{err}</div>}

      {step === 1 && (
        <section
          className={`drop${dragOver ? ' over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          <div className="big"><Icon name="upload" /></div>
          <h1>Drop your roster CSV here</h1>
          <div className="sub">Any column order works. You will check column matching and duplicates before anything is saved.</div>
          <div style={{ marginTop: 26, display: 'flex', justifyContent: 'center', gap: 12, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn dark lg"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
            >
              {busy ? <><span className="spin" />Reading file…</> : <><Icon name="upload" />Choose a CSV file</>}
            </button>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".csv,text/csv"
            className="sr"
            aria-label="Choose a CSV file"
            onChange={(e) => void handleFile(e.target.files?.[0])}
          />
        </section>
      )}

      {step === 2 && preview && (
        <section className="card white" style={{ padding: 28 }}>
          <div className="head">
            <div>
              <div className="title">Match your spreadsheet columns</div>
              <div className="sub" style={{ marginTop: 2 }}>
                {preview.filename} · {plural(preview.total_rows, 'row')} · {plural(preview.headers.length, 'column')} detected.
              </div>
            </div>
            <button type="button" className="btn ghost sm" onClick={resetWizard}>Choose another file</button>
          </div>

          <div style={{ marginTop: 22, display: 'flex', flexDirection: 'column', gap: 22 }}>
            {FIELD_GROUPS.map((group) => (
              <div key={group.title}>
                <div className="eyebrow" style={{ marginBottom: 10 }}>{group.title}</div>
                <div className="import-map">
                  {group.fields.map((f) => (
                    <label key={f.key} className="field">
                      <span>{f.label}</span>
                      <select
                        value={mapping[f.key] ?? ''}
                        onChange={(e) => updateField(f.key, e.target.value)}
                      >
                        <option value="">Not in this file</option>
                        {preview.headers.map((h) => (
                          <option key={h} value={h}>{h}</option>
                        ))}
                      </select>
                      {f.hint && <span className="sub" style={{ fontSize: 12, fontWeight: 400 }}>{f.hint}</span>}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="divider" />

          <div className="setup-foot">
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => void refreshPreview(false)}
            >
              {busy ? <><span className="spin dk" />Refreshing…</> : 'Refresh preview'}
            </button>
            <button
              type="button"
              className="btn dark"
              disabled={busy}
              onClick={() => (mappingDirty ? void refreshPreview(true) : setStep(3))}
            >
              {busy ? <><span className="spin" />Checking rows…</> : 'Preview rows and duplicates'}
            </button>
          </div>
        </section>
      )}

      {step === 3 && preview && (
        <section className="card white" style={{ padding: 28 }}>
          <div className="head">
            <div>
              <div className="title">Preview before saving</div>
              <div className="sub" style={{ marginTop: 2 }}>
                {preview.filename} · Duplicates are checked to skip by default. Uncheck a row if you still want to add it.
              </div>
            </div>
            <button type="button" className="btn ghost sm" onClick={() => setStep(2)}>Adjust columns</button>
          </div>

          <div className="dq import-stats" style={{ marginTop: 18 }}>
            <div><b className="num">{preview.total_rows}</b><span>Total rows</span></div>
            <div><b className="num">{preview.counts.new_kids}</b><span>New kids</span></div>
            <div><b className="num">{preview.counts.new_families}</b><span>New families</span></div>
            <div><b className="num">{preview.counts.linked_families}</b><span>Linked families</span></div>
            <div><b className="num">{preview.counts.duplicates}</b><span>Duplicates flagged</span></div>
          </div>

          {preview.missing_email_count > 0 && (
            <div className="notice" role="status" style={{ marginTop: 16, marginBottom: 0 }}>
              <Icon name="info" />
              <span>
                <b>{plural(preview.missing_email_count, 'family', 'families')}</b> {preview.missing_email_count === 1 ? 'does' : 'do'} not have an email address. Email is required to send family messages.
              </span>
            </div>
          )}

          {preview.counts.invalid > 0 && (
            <div className="notice bad" role="status" style={{ marginTop: 12, marginBottom: 0 }}>
              <Icon name="info" />
              <span>{plural(preview.counts.invalid, 'row')} cannot be saved because a kid name is missing.</span>
            </div>
          )}

          <div className="filters" role="group" aria-label="Filter preview rows" style={{ marginTop: 16 }}>
            <button type="button" className={`pill${rowFilter === 'all' ? ' on' : ''}`} onClick={() => setRowFilter('all')}>
              All ({preview.rows.length})
            </button>
            <button type="button" className={`pill${rowFilter === 'new' ? ' on' : ''}`} onClick={() => setRowFilter('new')}>
              New ({preview.counts.new_kids})
            </button>
            <button type="button" className={`pill${rowFilter === 'linked' ? ' on' : ''}`} onClick={() => setRowFilter('linked')}>
              Linked ({preview.counts.linked_families})
            </button>
            <button type="button" className={`pill${rowFilter === 'duplicate' ? ' on' : ''}`} onClick={() => setRowFilter('duplicate')}>
              Duplicates ({preview.counts.duplicates})
            </button>
            {preview.missing_email_count > 0 && (
              <button type="button" className={`pill${rowFilter === 'missing_email' ? ' on' : ''}`} onClick={() => setRowFilter('missing_email')}>
                Missing email ({preview.missing_email_count})
              </button>
            )}
            {preview.counts.invalid > 0 && (
              <button type="button" className={`pill${rowFilter === 'invalid' ? ' on' : ''}`} onClick={() => setRowFilter('invalid')}>
                Needs fix ({preview.counts.invalid})
              </button>
            )}
          </div>

          <div className="tablewrap import-table-scroll" style={{ marginTop: 14 }}>
            <table className="hours">
              <thead>
                <tr>
                  <th style={{ width: 56 }}>Skip</th>
                  <th style={{ width: 52 }}>Row</th>
                  <th>Kid</th>
                  <th>Guardian</th>
                  <th>Email</th>
                  <th>Program and site</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((r) => {
                  const isInvalid = r.status === 'invalid'
                  const skipped = isInvalid || skipRows.has(r.row)
                  const kidFull = `${r.kid_first} ${r.kid_last}`.trim()
                  const guardianFull = `${r.guardian_first} ${r.guardian_last}`.trim()
                  return (
                    <tr key={r.row} className={skipped ? 'dupe' : undefined}>
                      <td>
                        <input
                          type="checkbox"
                          checked={skipped}
                          disabled={isInvalid}
                          aria-label={`Skip row ${r.row}`}
                          onChange={() => toggleSkip(r.row)}
                        />
                      </td>
                      <td className="num" style={{ textAlign: 'left' }}>{r.row}</td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{kidFull || 'Missing name'}</div>
                        {(r.grade || r.school) && (
                          <div className="sub" style={{ fontSize: 12.5 }}>
                            {[r.grade, r.school].filter(Boolean).join(' · ')}
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{guardianFull || 'Not listed'} <span className="lang">{LANG_SHORT[r.language] ?? r.language.toUpperCase()}</span></div>
                        {r.guardian_phone && <div className="sub" style={{ fontSize: 12.5 }}>{r.guardian_phone}</div>}
                      </td>
                      <td>
                        {r.guardian_email
                          ? <span>{r.guardian_email}</span>
                          : <span style={{ color: '#B86A1E', fontSize: 13, fontWeight: 500 }}>No email</span>}
                      </td>
                      <td>
                        <div>{r.program || 'Not set'}</div>
                        {r.site && <div className="sub" style={{ fontSize: 12.5 }}>{r.site}</div>}
                      </td>
                      <td>
                        <RowStatusPill row={r} />
                        {r.status === 'linked' && r.matched_family_name && (
                          <div className="sub" style={{ fontSize: 12, marginTop: 4 }}>Matched {r.matched_family_name}</div>
                        )}
                        {r.status === 'duplicate' && (
                          <div className="sub" style={{ fontSize: 12, marginTop: 4 }}>
                            {r.matched_kid_name ? `Matches ${r.matched_kid_name}` : (r.note || 'Already in roster')}
                          </div>
                        )}
                        {r.status === 'invalid' && r.note && (
                          <div className="sub" style={{ fontSize: 12, marginTop: 4 }}>{r.note}</div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="divider" />

          <div className="setup-foot">
            <button type="button" className="btn ghost" onClick={() => setStep(2)} disabled={busy}>
              Back to columns
            </button>
            <button
              type="button"
              className="btn blue"
              disabled={busy || rowsToImportCount === 0}
              onClick={() => void commit()}
            >
              {busy ? <><span className="spin" />Saving roster…</> : `Save roster (${plural(rowsToImportCount, 'row')})`}
            </button>
          </div>
        </section>
      )}

      {step === 4 && saved && (
        <section className="card white" style={{ padding: 32 }}>
          <div className="head">
            <div>
              <div className="eyebrow">{undoneResult ? 'Import undone' : 'Import saved'}</div>
              <h2 style={{ fontSize: 32, marginTop: 4 }}>
                {undoneResult ? 'This import has been undone.' : `${plural(saved.kids_created, 'kid')} added to your roster.`}
              </h2>
            </div>
            {!undoneResult && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={undoingId === saved.batch_id}
                onClick={() => void undoBatch(saved.batch_id)}
              >
                {undoingId === saved.batch_id ? <><span className="spin dk" />Undoing…</> : 'Undo this import'}
              </button>
            )}
          </div>

          {!undoneResult ? (
            <>
              <div className="dq import-saved-stats" style={{ marginTop: 20 }}>
                <div><b className="num">{saved.kids_created}</b><span>Kids added</span></div>
                <div><b className="num">{saved.families_created}</b><span>New families</span></div>
                <div><b className="num">{saved.linked_count}</b><span>Linked families</span></div>
                <div><b className="num">{saved.skipped_count}</b><span>Skipped rows</span></div>
              </div>

              {saved.missing_email_count > 0 && (
                <div className="notice" style={{ marginTop: 16, marginBottom: 0 }}>
                  <Icon name="info" />
                  <span>
                    {plural(saved.missing_email_count, 'family', 'families')} {saved.missing_email_count === 1 ? 'does' : 'do'} not have an email address yet. You can add email addresses anytime on each family page.
                  </span>
                </div>
              )}

              <div className="sub" style={{ fontSize: 14, marginTop: 14 }}>
                You can undo this import for 24 hours. Any kid who already has attendance recorded will be kept.
              </div>
            </>
          ) : (
            <div className="notice good" style={{ marginTop: 18, marginBottom: 0 }}>
              <Icon name="check" />
              <span>
                Removed {plural(undoneResult.removed.kids, 'kid')}, {plural(undoneResult.removed.families, 'family', 'families')}, and {plural(undoneResult.removed.signups, 'sign-up')}.
                {undoneResult.kept_kids_with_attendance > 0
                  ? ` Kept ${plural(undoneResult.kept_kids_with_attendance, 'kid')} with recorded attendance.`
                  : ''}
              </span>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 24 }}>
            <Link className="btn dark" to="/people?tab=kids">View kids roster</Link>
            <button type="button" className="btn ghost" onClick={resetWizard}>Import another CSV</button>
          </div>
        </section>
      )}

      <BatchHistory
        batches={batches.data}
        today={today}
        undoingId={undoingId}
        onUndo={(id) => void undoBatch(id)}
        onReload={() => batches.reload()}
        error={batches.error}
      />
    </>
  )
}
