import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { SUPPORTED_LANGUAGES } from '../../shared/languages'
import type { FamilyDetail as FD, Lang, OrgSettingsResponse, Ripple } from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Lightbox } from '../components/Photo'
import { InlineEdit, useFlash, useRipple } from '../components/Ripple'
import { Avatar, ErrorState, Icon, Seg, ShimmerCard, useApi, type IconName } from '../components/ui'
import { LANG_NAME, PROGRAM, SEV, firstName, fmtDay, gradeLabel, initials, prob, word } from '../format'
import { IS_DEMO } from '../mode'

const SRC_ICON: Record<FD['sources'][number]['kind'], IconName> = { form: 'form', sheet: 'sheet', text: 'text' }
const FU_DOT: Record<string, string> = { urgent: 'r', call: 'o', watch: '', fine: 'g' }

function Flow({ n }: { n: number }) {
  const ys = Array.from({ length: n }, (_, i) => ((i + 0.5) * 300) / n)
  const d = ys.map((y) => (Math.abs(y - 150) < 1 ? `M0 ${y} L110 150` : `M0 ${y} C60 ${y},50 150,110 150`)).join(' ')
  return (
    <svg className="flow" viewBox="0 0 110 300" preserveAspectRatio="none" aria-hidden="true">
      <path d={d} stroke="rgba(77,107,254,.6)" strokeWidth="2" fill="none" strokeDasharray="4 5" />
    </svg>
  )
}

function contactTitle(kind: string): string {
  if (kind === 'call') return 'Called the family'
  if (kind === 'reply' || kind === 'email_reply') return 'Family replied'
  if (kind === 'email') return 'Email sent'
  return 'Note'
}

export default function FamilyDetail() {
  const { id } = useParams()
  const f = useApi(() => api.family(Number(id)), [id])
  const { toast } = useApp()
  const [orgSettings, setOrgSettings] = useState<OrgSettingsResponse | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const [consentBusy, setConsentBusy] = useState(false)
  const [consentErr, setConsentErr] = useState<string | null>(null)
  const { run } = useRipple()
  const { flash, cls } = useFlash()

  useEffect(() => {
    if (IS_DEMO) return
    api.orgSettings().then(setOrgSettings, () => {})
  }, [])

  const progLabel = useCallback((slug: string) => {
    const found = orgSettings?.programs.find((p) => p.slug === slug || p.name === slug)
    return found?.name ?? PROGRAM[slug] ?? slug
  }, [orgSettings])

  if (f.error) return <ErrorState error={f.error} onRetry={f.reload} />
  if (!f.data) return <><div className="crumb">People › Families</div><ShimmerCard className="card" lines={6} tall /></>
  const d = f.data
  const n = d.sources.length
  const src = open !== null ? d.sources[open] : null
  const short = d.household_name.replace(/\s+family$/i, '')
  const openFollowup = d.followups.find((x) => x.status === 'open' || x.status === 'sent')

  /** optimistic edit → PATCH → ripple → quiet refetch */
  const save = (body: Parameters<typeof api.patchFamily>[1], optimistic: Partial<FD>, keys: string[], extra: Ripple[] = []) => {
    const prev = d
    f.setData({ ...d, ...optimistic })
    void run(() => api.patchFamily(d.id, body), { extra }).then((res) => {
      if (!res) { f.setData(prev); return }
      flash(keys)
      api.family(d.id).then((x) => f.setData(x), () => {})
    })
  }
  const setLang = (l: Lang) => {
    if (l === d.language) return
    const extra: Ripple[] = openFollowup
      ? [{ kind: 'calls', label: 'Open draft rewritten', from: '', to: `${firstName(openFollowup.kid_name)}'s message`, href: `/calls/${openFollowup.id}` }]
      : []
    save({ language: l }, { language: l }, ['lang'], extra)
  }

  const updateConsent = async (consent: boolean) => {
    setConsentBusy(true)
    setConsentErr(null)
    try {
      const updated = await api.recordFamilyConsent(d.id, { consent, method: 'staff_recorded' })
      f.setData(updated)
      flash(['consent'])
      toast(consent ? 'Email consent recorded.' : 'Family opted out of emails.')
    } catch (e) {
      setConsentErr(errMsg(e))
    } finally {
      setConsentBusy(false)
    }
  }

  const hasEmail = Boolean(d.email && d.email.trim())
  const isUnsubscribed = Boolean(d.email_unsubscribed_at)

  return (
    <>
      <div className="crumb"><Link to="/people">People</Link> <span>›</span> <Link to="/people?tab=families">Families</Link> <span>›</span> <b style={{ color: 'var(--ink)' }}>{short}</b></div>
      <section className="card">
        <div className="head" style={{ alignItems: 'flex-start' }}>
          <div>
            <h1 style={{ fontSize: 40 }}>{n > 1 ? `One family, found in ${word(n, true)} places.` : 'One family, one record.'}</h1>
            <div className="sub" style={{ fontSize: 17, marginTop: 6 }}>{n > 1 ? 'Nobody typed this family twice. AttendClear connected the spellings.' : 'Every mention of this family points here.'}</div>
          </div>
        </div>
        <div className="merge">
          <div className="srcs">
            {d.sources.map((s, i) => {
              const inner = (
                <>
                  <span className="ic"><Icon name={SRC_ICON[s.kind] ?? 'sheet'} /></span>
                  <div style={{ minWidth: 0 }}><div className="k">{s.label} · {fmtDay(s.date)}</div><div className={`v${s.kind === 'sheet' ? ' hand' : ''}`}>{s.raw_text}</div></div>
                  <div className="p">{s.first ? <>First seen<small>original</small></> : <>{prob(s.probability)}<small>same person</small></>}</div>
                </>
              )
              return s.photo_url
                ? <button key={i} type="button" className="srccard" onClick={() => setOpen(i)} aria-label={`Open the ${s.label} photo`}>{inner}</button>
                : <div key={i} className="srccard">{inner}</div>
            })}
          </div>
          <Flow n={Math.max(1, n)} />
          <div className="one">
            <div className="av">{initials(d.guardian_name)}</div>
            <h2>{/family$/i.test(d.household_name) ? d.household_name : `${d.household_name} family`}</h2>
            <div className="m">{[firstName(d.guardian_name), LANG_NAME[d.language], d.neighborhood].filter(Boolean).join(' · ')}<br />{n} {n === 1 ? 'spelling' : 'spellings'}, 1 record</div>
            <div className="kids">
              {d.kids.map((k) => (
                <Link key={k.id} to={`/people/kids/${k.id}`} className="kid"><b>{firstName(k.name)}</b>{[k.grade ? gradeLabel(k.grade).replace(' grade', '') : '', k.school].filter(Boolean).join(' · ')}</Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      <div className="bento" style={{ marginTop: 18 }}>
        {d.school_changes.map((c, i) => (
          <section key={i} className="card s7">
            <div className="head"><div className="title">{firstName(c.kid_name)} changed schools</div><span className="pill wash">Counted once in the report</span></div>
            <div className="hist">
              <div className="school"><small>Until {fmtDay(c.changed_at)}</small><b>{c.from_school}</b></div>
              <div style={{ textAlign: 'center', color: 'var(--ink-4)', fontSize: 22 }}>→</div>
              <div className="school" style={{ background: '#fff', boxShadow: '0 0 0 2px var(--blue) inset' }}><small>Since {fmtDay(c.changed_at)}</small><b>{c.to_school}</b></div>
            </div>
            {c.note && <div className="sub" style={{ marginTop: 14 }}>{c.note}</div>}
          </section>
        ))}
        <section className={`card ${d.school_changes.length ? 's5' : 's7'}`}>
          <div className="title">Follow-ups and replies</div>
          <div className="events">
            {d.followups.length === 0 && d.contacts.length === 0 && <div className="sub">No follow-ups for this family.</div>}
            {d.followups.map((x) => (
              <Link key={`f${x.id}`} to={`/calls/${x.id}`} className="ev"><span className={`d ${FU_DOT[x.severity] ?? ''}`} /><div className="t">{firstName(x.kid_name)} · {SEV[x.severity]}<span>{x.summary}</span></div><span className="w">{fmtDay(x.date)}</span></Link>
            ))}
            {d.contacts.map((c, i) => (
              <div key={`c${i}`} className="ev"><span className="d g" /><div className="t">{contactTitle(c.kind)}<span>{c.body}</span></div><span className="w">{fmtDay(c.date)}</span></div>
            ))}
          </div>
        </section>
        <section className={`card ${d.school_changes.length ? 's12' : 's5'}`}>
          <div className="head"><div className="title">Contact</div><span className="pill wash" style={{ height: 26, fontSize: 12 }}>Tap to edit</span></div>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', marginTop: 14 }}>
            <Avatar text={initials(d.guardian_name)} seed={d.id + 4} />
            <div style={{ minWidth: 0 }}>
              <InlineEdit as="b" value={d.guardian_name} label="Guardian name" className={cls('name')} onSave={(v) => save({ primary_contact_name: v }, { guardian_name: v }, ['name'])} />
              <div className="sub">{[d.relationship, LANG_NAME[d.language]].filter(Boolean).join(' · ')}</div>
            </div>
          </div>
          <div className="divider" />
          <div className="head">
            <span className="sub">Household</span>
            <InlineEdit
              as="b"
              value={d.household_name}
              label="Household name"
              className={cls('household')}
              onSave={(v) => save({ household_name: v }, { household_name: v }, ['household'])}
            />
          </div>
          <div className="head" style={{ marginTop: 10 }}>
            <span className="sub">Email</span>
            <InlineEdit
              as="b"
              value={d.email ?? ''}
              placeholder="parent@example.com"
              label="Email"
              className={cls('email')}
              onSave={(v) => save({ email: v }, { email: v }, ['email'])}
              display={d.email ? <b>{d.email}</b> : <span className="sub">Add email</span>}
            />
          </div>
          {!d.email && (
            <div className="sub" style={{ fontSize: 12.5, marginTop: 4, textAlign: 'right', color: '#B86A1E' }}>
              Email is required to send family messages.
            </div>
          )}
          <div className="head" style={{ marginTop: 10 }}><span className="sub">Phone</span>
            <InlineEdit
              as="b"
              value={d.phone}
              placeholder="(305) 555-0192"
              label="Phone"
              className={`num ${cls('phone') ?? ''}`.trim()}
              onSave={(v) => save({ phone: v }, { phone: v }, ['phone'])}
              display={d.phone ? <a className="num" style={{ fontWeight: 700 }} href={`tel:${d.phone.replace(/[^\d+]/g, '')}`}>{d.phone}</a> : <span className="sub">Add phone</span>}
            />
          </div>
          <div className="head" style={{ marginTop: 10 }}><span className="sub">Message language</span>
            <span className={cls('lang')}>
              <Seg<Lang>
                label="Message language"
                value={d.language}
                onChange={setLang}
                options={SUPPORTED_LANGUAGES.map((l) => ({ value: l.code as Lang, label: l.short }))}
              />
            </span>
          </div>
          {openFollowup && <div className="sub" style={{ fontSize: 12.5, marginTop: 6, textAlign: 'right' }}>Changing the language rewrites {firstName(openFollowup.kid_name)}'s open draft.</div>}
          {d.address && <div className="head" style={{ marginTop: 10 }}><span className="sub">Address</span><b style={{ textAlign: 'right' }}>{d.address}</b></div>}
          <div className="head" style={{ marginTop: 10 }}><span className="sub">Kids</span><b style={{ textAlign: 'right' }}>{d.kids.map((k) => `${firstName(k.name)} (${progLabel(k.program)})`).join(', ')}</b></div>
        </section>

        {!IS_DEMO && (
          <section className={`card white s12 ${cls('consent') ?? ''}`.trim()}>
            <div className="head">
              <div>
                <div className="title" style={{ fontSize: 19 }}>Email preferences and consent</div>
                <div className="sub" style={{ marginTop: 2 }}>
                  Every email includes a one-click unsubscribe link. Unsubscribed families are never emailed.
                </div>
              </div>
              {!hasEmail ? (
                <span className="pill call-them">No email on file</span>
              ) : isUnsubscribed ? (
                <span className="pill unsub">Unsubscribed</span>
              ) : (
                <span className="pill good-soft">Subscribed</span>
              )}
            </div>

            <div className="divider" style={{ margin: '14px 0' }} />

            <div className="head" style={{ flexWrap: 'wrap', gap: 12 }}>
              <div className="sub" style={{ fontSize: 14, color: 'var(--ink-2)' }}>
                {!hasEmail ? (
                  'Add an email address in Contact above to enable follow-up emails.'
                ) : isUnsubscribed ? (
                  <>Unsubscribed on <b>{fmtDay(d.email_unsubscribed_at)}</b>. Only re-subscribe if the guardian asked to receive emails again.</>
                ) : d.email_consent_at ? (
                  <>
                    Consent recorded on <b>{fmtDay(d.email_consent_at)}</b>
                    {d.email_consent_method ? ` · ${d.email_consent_method.replace(/_/g, ' ')}` : ''}
                    {d.email_consent_by ? ` · by ${d.email_consent_by}` : ''}.
                  </>
                ) : (
                  'No consent record yet. Record consent when the family agrees to email check-ins.'
                )}
              </div>

              {hasEmail && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {(isUnsubscribed || !d.email_consent_at) && (
                    <button
                      type="button"
                      className="btn dark sm"
                      disabled={consentBusy}
                      onClick={() => void updateConsent(true)}
                    >
                      {consentBusy ? <span className="spin" /> : null}Record email consent
                    </button>
                  )}
                  {!isUnsubscribed && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={consentBusy}
                      onClick={() => void updateConsent(false)}
                    >
                      Opt out of emails
                    </button>
                  )}
                </div>
              )}
            </div>

            {consentErr && <div className="notice bad" role="alert" style={{ marginTop: 12, marginBottom: 0 }}>{consentErr}</div>}
          </section>
        )}
      </div>

      {src && src.photo_url && (
        <Lightbox src={src.photo_url} alt={`${src.label}, ${fmtDay(src.date)}`} bbox={src.bbox} title={`${src.label} · ${fmtDay(src.date)}`}
          caption={<>Written as <b style={{ color: 'var(--ink)' }}>{src.raw_text}</b>{src.probability !== null ? ` · ${prob(src.probability)} same person` : ''}</>} onClose={() => setOpen(null)} />
      )}
    </>
  )
}
