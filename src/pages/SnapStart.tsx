import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import type { SampleSheet, UploadResponse } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { ErrorState, Icon, Shimmer, useApi } from '../components/ui'
import { PROGRAM, fmtDow, fmtWhen } from '../format'
import { inspectSheetPhoto } from '../lib/photoCheck'
import { IS_DEMO } from '../mode'

function SampleSheetsSection({ busy, onCapture }: { busy: string | null; onCapture: (s: SampleSheet) => void }) {
  const samples = useApi(api.samples, [])
  return (
    <>
      <div className="head" style={{ marginTop: 30 }}><div><div className="title">No sheet handy? Use one of ours.</div><div className="sub">Real photos of sample sheets from this quarter.</div></div></div>
      {samples.error ? <div style={{ marginTop: 16 }}><ErrorState error={samples.error} onRetry={samples.reload} /></div> : (
        <div className="samples">
          {!samples.data && [0, 1, 2, 3].map((i) => <div key={i} className="sample"><Shimmer h={150} r={14} /><Shimmer h={14} w="70%" style={{ marginTop: 14 }} /><Shimmer h={12} w="50%" style={{ marginTop: 8 }} /></div>)}
          {samples.data?.map((s) => (
            <button key={s.key} type="button" className={`sample${s.recommended ? ' go' : ''}${busy === s.key ? ' busy' : ''}`} onClick={() => onCapture(s)} disabled={!!busy}>
              {s.recommended && <span className="pill blue tag">Start here</span>}
              {busy === s.key && <span className="pill dark tag"><span className="spin" style={{ width: 12, height: 12 }} />Opening</span>}
              <div className="pv"><img src={s.photo_url} alt={`Sign-in sheet, ${s.site}, ${fmtDow(s.held_at)}`} loading="lazy" /></div>
              <div className="t">{s.label || `${s.site} · ${PROGRAM[s.program] ?? s.program}`}</div>
              <div className="s">{fmtDow(s.held_at)} · {s.already_captured ? <span style={{ color: 'var(--good)' }}>captured</span> : 'not captured yet'}</div>
            </button>
          ))}
        </div>
      )}
      {samples.data && samples.data.length === 0 && <div className="sub" style={{ marginTop: 12 }}>No sample sheets are loaded.</div>}
    </>
  )
}

interface PendingPhoto {
  file: File
  qrPayload: string | null
  qualityWarning: string
  previewUrl: string
}

export default function SnapStart() {
  const nav = useNavigate()
  const { today } = useApp()
  const cameraInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  const [over, setOver] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [already, setAlready] = useState<{ r: UploadResponse; label: string } | null>(null)
  const [qrDetected, setQrDetected] = useState(false)
  const [pending, setPending] = useState<PendingPhoto | null>(null)

  useEffect(() => {
    return () => {
      if (pending?.previewUrl) URL.revokeObjectURL(pending.previewUrl)
    }
  }, [pending])

  const clearPending = () => {
    if (pending?.previewUrl) URL.revokeObjectURL(pending.previewUrl)
    setPending(null)
  }

  const handle = (r: UploadResponse, label: string) => {
    if (r.status === 'already_captured') { setAlready({ r, label }); setBusy(null); return }
    nav(`/snap/${r.session_id}`, {
      state: { photo_url: r.photo_url, upload_ms: r.upload_ms, qr_matched: Boolean(r.qr_matched) },
    })
  }

  const doUpload = async (file: File, qrPayload: string | null) => {
    setErr(null)
    setAlready(null)
    setQrDetected(Boolean(qrPayload))
    setBusy('upload')
    try {
      handle(await api.upload(file, qrPayload), 'This photo')
    } catch (e) {
      setErr(errMsg(e))
      setBusy(null)
    }
  }

  const selectFile = async (file: File | undefined) => {
    if (!file) return
    if (cameraInput.current) cameraInput.current.value = ''
    if (fileInput.current) fileInput.current.value = ''
    if (!file.type.startsWith('image/')) {
      setErr('That file is not a photo. Pick a JPG, PNG or HEIC image.')
      return
    }
    setErr(null)
    setAlready(null)
    clearPending()
    setQrDetected(false)
    setBusy('check')

    const check = await inspectSheetPhoto(file)
    if (check.qualityWarning) {
      setBusy(null)
      setQrDetected(Boolean(check.qrPayload))
      setPending({
        file,
        qrPayload: check.qrPayload,
        qualityWarning: check.qualityWarning,
        previewUrl: URL.createObjectURL(file),
      })
      return
    }

    await doUpload(file, check.qrPayload)
  }

  const capture = async (s: SampleSheet) => {
    setErr(null)
    setAlready(null)
    clearPending()
    setBusy(s.key)
    try {
      handle(await api.capture(s.key), `${s.site} · ${PROGRAM[s.program] ?? s.program}`)
    } catch (e) {
      setErr(errMsg(e))
      setBusy(null)
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    void selectFile(e.dataTransfer.files?.[0])
  }

  const retake = () => {
    clearPending()
    setQrDetected(false)
    cameraInput.current?.click()
  }

  const uploadAnyway = () => {
    if (!pending) return
    const { file, qrPayload } = pending
    clearPending()
    void doUpload(file, qrPayload)
  }

  return (
    <>
      <div
        className={`drop${over ? ' over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true) }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <div className="big">
          {busy === 'upload' || busy === 'check'
            ? <span className="spin" style={{ width: 34, height: 34, borderWidth: 3 }} />
            : <Icon name="cam" />}
        </div>
        <h1>
          {busy === 'check'
            ? 'Checking photo quality…'
            : busy === 'upload'
              ? 'Saving the photo…'
              : 'Take a photo of the sign-in sheet'}
        </h1>
        <div className="sub">On a phone this opens the camera. On a computer, drop a photo here.</div>
        {qrDetected && (
          <div style={{ marginTop: 14 }}>
            <span className="pill" style={{ color: 'var(--good)', background: 'rgba(47,163,107,.12)' }}>
              <Icon name="check" style={{ width: 14, height: 14, strokeWidth: 2.6 }} />Sheet QR detected
            </span>
          </div>
        )}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 26, flexWrap: 'wrap' }}>
          <label className="btn dark lg">
            <Icon name="cam" />Open camera
            <input
              ref={cameraInput}
              className="sr"
              type="file"
              accept="image/*"
              capture="environment"
              disabled={!!busy}
              onChange={(e) => void selectFile(e.target.files?.[0])}
            />
          </label>
          <label className="btn ghost lg">
            Choose a photo
            <input
              ref={fileInput}
              className="sr"
              type="file"
              accept="image/*"
              disabled={!!busy}
              onChange={(e) => void selectFile(e.target.files?.[0])}
            />
          </label>
        </div>
      </div>

      {pending && (
        <section className="card white snap-warn" role="alert" style={{ marginTop: 18 }}>
          <div className="snap-warn-thumb">
            <img src={pending.previewUrl} alt="Selected sheet preview" />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="pill" style={{ color: '#B86A1E', background: 'rgba(240,150,60,.14)', height: 26 }}>Quality check</span>
              {pending.qrPayload && (
                <span className="pill" style={{ color: 'var(--good)', background: 'rgba(47,163,107,.12)', height: 26 }}>
                  <Icon name="check" style={{ width: 13, height: 13, strokeWidth: 2.6 }} />Sheet QR detected
                </span>
              )}
            </div>
            <div className="title" style={{ marginTop: 8, fontSize: 20 }}>Photo may be hard to read</div>
            <p className="sub" style={{ marginTop: 4, fontSize: 15 }}>{pending.qualityWarning}</p>
            <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
              <button type="button" className="btn dark sm" onClick={retake}><Icon name="cam" />Retake photo</button>
              <button type="button" className="btn ghost sm" onClick={uploadAnyway}>Upload anyway</button>
            </div>
          </div>
        </section>
      )}

      {err && <div className="notice bad" role="alert" style={{ marginTop: 16 }}>{err}</div>}
      {already && (
        <div className="notice neutral" role="status" style={{ marginTop: 16 }}>
          <Icon name="info" />
          <span style={{ flex: 1, minWidth: 200 }}>{already.label}: this sheet was already captured{already.r.captured_at ? ` on ${fmtWhen(already.r.captured_at, today)}` : ''}. Nothing was added twice.</span>
          <Link className="btn ghost sm" to={`/report?ev=${encodeURIComponent(`session:${already.r.session_id}`)}`}>See it in the report</Link>
        </div>
      )}

      {!IS_DEMO && (
        <div className="snap-alts" style={{ marginTop: 22 }}>
          <Link to="/snap/print" className="card snap-alt">
            <span className="snap-alt-ic"><Icon name="sheet" /></span>
            <div style={{ minWidth: 0 }}>
              <div className="title" style={{ fontSize: 19 }}>Print a sign-in sheet</div>
              <div className="sub" style={{ marginTop: 2 }}>Pre-printed roster with a QR code so headers read automatically.</div>
            </div>
            <Icon name="arrow" className="snap-alt-arrow" />
          </Link>
          <Link to="/snap/manual" className="card snap-alt">
            <span className="snap-alt-ic"><Icon name="check" /></span>
            <div style={{ minWidth: 0 }}>
              <div className="title" style={{ fontSize: 19 }}>Take attendance without a photo</div>
              <div className="sub" style={{ marginTop: 2 }}>Tap names directly on your roster from a phone or computer.</div>
            </div>
            <Icon name="arrow" className="snap-alt-arrow" />
          </Link>
        </div>
      )}

      {IS_DEMO && <SampleSheetsSection busy={busy} onCapture={capture} />}
    </>
  )
}
