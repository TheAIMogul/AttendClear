import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { SUPPORTED_LANGUAGES } from '../../shared/languages'
import type {
  FamilyListItem,
  ImportResult,
  KidListItem,
  Lang,
  OrgSettingsResponse,
  ProgramItem,
  SignupItem,
  SiteItem,
} from '../../shared/types'
import { api, errMsg } from '../api'
import { useApp } from '../components/AppContext'
import { Modal } from '../components/Photo'
import { Avatar, EmptyState, ErrorState, Icon, Seg, SevPill, Shimmer, Strip, useApi, useDebounced } from '../components/ui'
import { LANG_NAME, LANG_SHORT, PROGRAM, fmtDay, fmtWhen, gradeLabel, hrs, initials, pct, plural, prob } from '../format'
import { IS_DEMO } from '../mode'

type Tab = 'kids' | 'families' | 'mentors' | 'signups'

function ListSkeleton() {
  return (
    <div className="list plist">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="li"><Shimmer h={44} w={44} r={22} /><div><Shimmer h={15} w="40%" /><Shimmer h={12} w="60%" style={{ marginTop: 8 }} /></div><Shimmer h={14} w={60} /></div>
      ))}
    </div>
  )
}

/* ---------------- add kid modal ---------------- */
function AddKidModal({
  programs,
  sites,
  onClose,
  onCreated,
}: {
  programs: ProgramItem[]
  sites: SiteItem[]
  onClose: () => void
  onCreated: () => void
}) {
  const { toast, refreshCounts } = useApp()
  const activePrograms = useMemo(() => programs.filter((p) => !p.archived_at), [programs])
  const activeSites = useMemo(() => sites.filter((s) => !s.archived_at), [sites])

  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [preferredName, setPreferredName] = useState('')
  const [grade, setGrade] = useState('')
  const [school, setSchool] = useState('')

  const [programId, setProgramId] = useState<string>(() => (activePrograms[0] ? String(activePrograms[0].id) : ''))
  const [programText, setProgramText] = useState<string>(() => (IS_DEMO ? 'mentoring' : ''))
  const [siteId, setSiteId] = useState<string>(() => (activeSites[0] ? String(activeSites[0].id) : ''))
  const [siteText, setSiteText] = useState('')

  const [familyMode, setFamilyMode] = useState<'new' | 'existing'>('new')
  const [families, setFamilies] = useState<FamilyListItem[]>([])
  const [familyId, setFamilyId] = useState('')

  const [guardianName, setGuardianName] = useState('')
  const [householdName, setHouseholdName] = useState('')
  const [relationship, setRelationship] = useState('Guardian')
  const [guardianEmail, setGuardianEmail] = useState('')
  const [guardianPhone, setGuardianPhone] = useState('')
  const [language, setLanguage] = useState<Lang>('en')

  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    api.families().then((list) => {
      setFamilies(list)
      if (list[0]) setFamilyId(String(list[0].id))
    }, () => {})
  }, [])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!firstName.trim() || !lastName.trim()) {
      setErr('Enter the kid first and last name.')
      return
    }
    if (familyMode === 'existing' && !familyId) {
      setErr('Choose an existing family or switch to a new family.')
      return
    }
    if (familyMode === 'new' && !guardianName.trim()) {
      setErr('Enter the guardian name.')
      return
    }

    setBusy(true)
    setErr(null)
    try {
      const selectedProg = activePrograms.find((p) => String(p.id) === programId)
      const selectedSite = activeSites.find((s) => String(s.id) === siteId)

      await api.createKid({
        first_name: firstName.trim(),
        last_name: lastName.trim(),
        preferred_name: preferredName.trim() || undefined,
        grade: grade.trim() || undefined,
        school: school.trim() || undefined,
        program_id: !IS_DEMO && selectedProg ? selectedProg.id : undefined,
        program: !IS_DEMO && selectedProg ? selectedProg.slug : (programText.trim() || undefined),
        site_id: !IS_DEMO && selectedSite ? selectedSite.id : undefined,
        site: !IS_DEMO && selectedSite ? selectedSite.name : (siteText.trim() || undefined),
        ...(familyMode === 'existing'
          ? { family_id: Number(familyId) }
          : {
              guardian_name: guardianName.trim(),
              household_name: householdName.trim() || undefined,
              relationship: relationship.trim() || undefined,
              guardian_email: guardianEmail.trim() || undefined,
              guardian_phone: guardianPhone.trim() || undefined,
              language,
            }),
      })
      toast(`${firstName.trim()} ${lastName.trim()} added to the roster.`)
      refreshCounts()
      onCreated()
      onClose()
    } catch (x) {
      setErr(errMsg(x))
      setBusy(false)
    }
  }

  return (
    <Modal onClose={() => !busy && onClose()} label="Add a kid">
      <div className="eyebrow">Roster</div>
      <div className="title" style={{ marginTop: 2 }}>Add a kid</div>
      <div className="sub" style={{ marginTop: 4 }}>Add a child and connect them to a new or existing family.</div>

      <form onSubmit={submit} className="modal-form" style={{ marginTop: 18 }}>
        <div className="form-two">
          <label className="field">
            First name
            <input required autoFocus value={firstName} onChange={(e) => setFirstName(e.target.value)} placeholder="Sofia" />
          </label>
          <label className="field">
            Last name
            <input required value={lastName} onChange={(e) => setLastName(e.target.value)} placeholder="Morales" />
          </label>
        </div>

        <div className="form-two">
          <label className="field">
            Nickname (optional)
            <input value={preferredName} onChange={(e) => setPreferredName(e.target.value)} placeholder="Sofi" />
          </label>
          <label className="field">
            Grade
            <input value={grade} onChange={(e) => setGrade(e.target.value)} placeholder="6" />
          </label>
        </div>

        <label className="field">
          School
          <input value={school} onChange={(e) => setSchool(e.target.value)} placeholder="Citrus Grove Middle School" />
        </label>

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
              <input value={programText} onChange={(e) => setProgramText(e.target.value)} placeholder="Mentoring" />
            </label>
          )}

          {!IS_DEMO && activeSites.length > 0 ? (
            <label className="field">
              Site
              <select value={siteId} onChange={(e) => setSiteId(e.target.value)}>
                {activeSites.map((s) => (
                  <option key={s.id} value={String(s.id)}>{s.name}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="field">
              Site
              <input value={siteText} onChange={(e) => setSiteText(e.target.value)} placeholder="Main center" />
            </label>
          )}
        </div>

        <div className="divider" style={{ margin: '6px 0' }} />

        <div className="head">
          <div style={{ fontWeight: 600, fontSize: 15 }}>Family</div>
          {families.length > 0 && (
            <Seg<'new' | 'existing'>
              label="Family choice"
              value={familyMode}
              onChange={setFamilyMode}
              options={[
                { value: 'new', label: 'New family' },
                { value: 'existing', label: 'Existing family' },
              ]}
            />
          )}
        </div>

        {familyMode === 'existing' ? (
          <label className="field">
            Select family
            <select value={familyId} onChange={(e) => setFamilyId(e.target.value)}>
              {families.map((f) => (
                <option key={f.id} value={String(f.id)}>
                  {f.household_name} ({f.guardian_name})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <>
            <div className="form-two">
              <label className="field">
                Guardian name
                <input required value={guardianName} onChange={(e) => setGuardianName(e.target.value)} placeholder="Elena Morales" />
              </label>
              <label className="field">
                Relationship
                <input value={relationship} onChange={(e) => setRelationship(e.target.value)} placeholder="Mother" />
              </label>
            </div>
            <div className="form-two">
              <label className="field">
                Guardian email
                <input type="email" value={guardianEmail} onChange={(e) => setGuardianEmail(e.target.value)} placeholder="parent@example.com" />
              </label>
              <label className="field">
                Guardian phone
                <input type="tel" value={guardianPhone} onChange={(e) => setGuardianPhone(e.target.value)} placeholder="(305) 555-0192" />
              </label>
            </div>
            <div className="form-two">
              <label className="field">
                Message language
                <select value={language} onChange={(e) => setLanguage(e.target.value as Lang)}>
                  {SUPPORTED_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>{l.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                Household name (optional)
                <input value={householdName} onChange={(e) => setHouseholdName(e.target.value)} placeholder="Morales family" />
              </label>
            </div>
            {!guardianEmail.trim() && (
              <div className="sub" style={{ fontSize: 13 }}>
                Email is optional here, but required later to send follow-up messages.
              </div>
            )}
          </>
        )}

        {err && <div className="notice bad" role="alert" style={{ marginBottom: 0 }}>{err}</div>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 6 }}>
          <button type="button" className="btn ghost sm" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn dark sm" disabled={busy}>
            {busy ? <><span className="spin" />Saving…</> : 'Add kid'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

/* ---------------- kids ---------------- */
function Kids({
  orgSettings,
  onOpenAdd,
  reloadKey,
}: {
  orgSettings: OrgSettingsResponse | null
  onOpenAdd: () => void
  reloadKey: number
}) {
  const [sp, setSp] = useSearchParams()
  const [q, setQ] = useState(sp.get('q') ?? '')
  const dq = useDebounced(q.trim(), 250)
  const program = sp.get('program') ?? ''
  const site = sp.get('site') ?? ''
  const flag = sp.get('flag') ?? ''
  const [kidSites, setKidSites] = useState<string[]>([])
  const [kidProgs, setKidProgs] = useState<string[]>([])
  const kids = useApi(() => api.kids({ q: dq, program, site, flag }), [dq, program, site, flag, reloadKey])
  const hasFilters = !!(dq || program || site || flag)

  useEffect(() => {
    api.kids({}).then((all: KidListItem[]) => {
      setKidSites([...new Set(all.map((k) => k.site))].filter(Boolean).sort())
      setKidProgs([...new Set(all.map((k) => k.program))].filter(Boolean).sort())
    }, () => {})
  }, [reloadKey])

  const programNameMap = useMemo(() => {
    const map: Record<string, string> = {}
    for (const [k, v] of Object.entries(PROGRAM)) {
      map[k.toLowerCase()] = v
      map[v.toLowerCase()] = v
    }
    if (orgSettings) {
      for (const p of orgSettings.programs) {
        map[p.slug.toLowerCase()] = p.name
        map[p.name.toLowerCase()] = p.name
      }
    }
    return map
  }, [orgSettings])

  const programFilters = useMemo(() => {
    if (IS_DEMO) {
      return Object.entries(PROGRAM).map(([slug, label]) => ({ slug, label }))
    }
    const items: { slug: string; label: string }[] = []
    const seen = new Set<string>()
    for (const p of orgSettings?.programs ?? []) {
      if (p.archived_at) continue
      const sk = p.slug.trim().toLowerCase()
      const nk = p.name.trim().toLowerCase()
      if (!seen.has(sk) && !seen.has(nk)) {
        seen.add(sk)
        seen.add(nk)
        items.push({ slug: p.slug, label: p.name })
      }
    }
    for (const slug of kidProgs) {
      const sk = slug.trim().toLowerCase()
      const label = programNameMap[sk] ?? slug
      const nk = label.trim().toLowerCase()
      if (!seen.has(sk) && !seen.has(nk)) {
        seen.add(sk)
        seen.add(nk)
        items.push({ slug, label })
      }
    }
    return items
  }, [orgSettings, kidProgs, programNameMap])

  const siteFilters = useMemo(() => {
    if (IS_DEMO) return kidSites
    const seen = new Set<string>()
    const out: string[] = []
    for (const s of orgSettings?.sites ?? []) {
      if (s.archived_at) continue
      if (!seen.has(s.name)) {
        seen.add(s.name)
        out.push(s.name)
      }
    }
    for (const s of kidSites) {
      if (!seen.has(s)) {
        seen.add(s)
        out.push(s)
      }
    }
    return out
  }, [orgSettings, kidSites])

  const setParam = (k: string, v: string) => {
    const n = new URLSearchParams(sp)
    if (v) n.set(k, v); else n.delete(k)
    setSp(n, { replace: true })
  }

  return (
    <section className="card">
      <div className="searchbox">
        <Icon name="search" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={IS_DEMO ? 'Search any spelling, like Dariel Rmz' : 'Search kids by name, school, or spelling'}
          aria-label="Search kids"
        />
        {kids.loading && <span className="spin dk" />}
      </div>
      <div className="filters" role="group" aria-label="Filters">
        <button className={`pill${!program ? ' on' : ''}`} onClick={() => setParam('program', '')}>All programs</button>
        {programFilters.map((p) => (
          <button key={p.slug} className={`pill${program === p.slug ? ' on' : ''}`} aria-pressed={program === p.slug} onClick={() => setParam('program', program === p.slug ? '' : p.slug)}>{p.label}</button>
        ))}
        {siteFilters.length > 0 && <span style={{ width: 1, height: 22, background: 'var(--line)' }} />}
        {siteFilters.map((s) => (
          <button key={s} className={`pill${site === s ? ' on' : ''}`} aria-pressed={site === s} onClick={() => setParam('site', site === s ? '' : s)}>{s}</button>
        ))}
        <span style={{ width: 1, height: 22, background: 'var(--line)' }} />
        <button className={`pill${flag === 'call' ? ' on' : ''}`} aria-pressed={flag === 'call'} onClick={() => setParam('flag', flag === 'call' ? '' : 'call')}><span className="sev u" />Needs a call</button>
      </div>
      <div style={{ marginTop: 10 }}>
        {kids.error ? <ErrorState error={kids.error} onRetry={kids.reload} inCard={false} />
          : !kids.data ? <ListSkeleton />
          : kids.data.length === 0 ? (
            hasFilters ? (
              <EmptyState text={dq ? `Nobody matches "${dq}".` : 'No kids match these filters.'} action={<button className="btn ghost sm" onClick={() => { setQ(''); setSp({ tab: 'kids' }, { replace: true }) }}>Clear filters</button>} />
            ) : (
              <EmptyState
                title="No kids in your roster yet"
                text="Import a CSV spreadsheet of enrolled families or add your first kid directly."
                action={(
                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                    <Link className="btn dark sm" to="/people/import"><Icon name="upload" />Import CSV</Link>
                    <button type="button" className="btn ghost sm" onClick={onOpenAdd}>Add a kid</button>
                  </div>
                )}
              />
            )
          ) : (
            <div className="list plist">
              <div className="sub" style={{ fontSize: 13, padding: '4px 10px' }}>{plural(kids.data.length, 'kid')}</div>
              {kids.data.map((k) => {
                const progText = programNameMap[k.program.trim().toLowerCase()] ?? k.program
                const metaParts = [
                  k.grade ? gradeLabel(k.grade) : '',
                  k.school,
                  progText,
                  k.mentor ? `mentor ${k.mentor}` : '',
                  k.status === 'changed_school' ? 'changed schools' : k.status === 'exited' ? 'exited' : '',
                ].filter(Boolean)
                return (
                  <Link key={k.id} to={`/people/kids/${k.id}`} className="li">
                    <Avatar text={k.initials} seed={k.id} />
                    <div style={{ minWidth: 0 }}>
                      <div className="n">{k.name} <span className="lang">{LANG_SHORT[k.language] ?? k.language.toUpperCase()}</span></div>
                      <div className="r">{metaParts.join(' · ')}</div>
                      {k.matched_alias && <div className="matchedas">matched: {k.matched_alias}</div>}
                      <Strip dots={k.strip} />
                    </div>
                    <div className="side">
                      <b className="num">{pct(k.rate)}</b>
                      <span>{k.last_seen ? `last here ${fmtDay(k.last_seen)}` : 'not seen yet'}</span>
                      <SevPill severity={k.severity && k.severity !== 'fine' ? k.severity : null} />
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
      </div>
    </section>
  )
}

/* ---------------- families ---------------- */
function Families({ reloadKey }: { reloadKey: number }) {
  const fams = useApi(api.families, [reloadKey])
  if (fams.error) return <ErrorState error={fams.error} onRetry={fams.reload} />
  return (
    <section className="card">
      {!fams.data ? <ListSkeleton /> : fams.data.length === 0 ? (
        <EmptyState
          title="No families yet"
          text="Import a roster spreadsheet to add families and guardians with their preferred language."
          action={<Link className="btn dark sm" to={IS_DEMO ? '/signup' : '/people/import'}>{IS_DEMO ? 'Sign up a family' : 'Import CSV'}</Link>}
        />
      ) : (
        <div className="list plist">
          {fams.data.map((f) => (
            <Link key={f.id} to={`/people/families/${f.id}`} className="li">
              <Avatar text={initials(f.guardian_name)} seed={f.id + 2} />
              <div style={{ minWidth: 0 }}>
                <div className="n">{f.household_name} <span className="lang">{LANG_SHORT[f.language] ?? f.language.toUpperCase()}</span></div>
                <div className="r">{f.guardian_name} · {f.kids.join(', ') || 'no kids yet'}</div>
              </div>
              <div className="side">
                {f.alias_count > 1 && <span className="pill wash" style={{ height: 26 }}>{f.alias_count} spellings, 1 record</span>}
                {f.open_followup && <span className="pill" style={{ color: 'var(--urgent)', background: 'rgba(229,72,77,.10)', height: 26 }}>Call open</span>}
                <span>{f.phone}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  )
}

/* ---------------- mentors ---------------- */
function Mentors() {
  const ms = useApi(api.mentors, [])
  if (ms.error) return <ErrorState error={ms.error} onRetry={ms.reload} />
  const total = ms.data?.reduce((a, m) => a + m.hours, 0) ?? 0
  const dupes = ms.data?.reduce((a, m) => a + m.dupes, 0) ?? 0
  return (
    <section className="card">
      {ms.data && ms.data.length > 0 && (
        <div className="head" style={{ padding: '0 10px 8px' }}>
          <span className="sub">{plural(ms.data.length, 'mentor')} · {hrs(total)} hours this quarter</span>
          {dupes > 0 && <span className="pill wash">{plural(dupes, 'double report')} counted once</span>}
        </div>
      )}
      {!ms.data ? <ListSkeleton /> : ms.data.length === 0 ? (
        <EmptyState
          title="No mentors yet"
          text="Mentors and volunteer hours appear here once sessions are captured."
          action={<Link className="btn dark sm" to="/snap">Snap a sheet</Link>}
        />
      ) : (
        <div className="list plist">
          {ms.data.map((m) => (
            <Link key={m.id} to={`/people/mentors/${m.id}`} className="li">
              <Avatar text={m.initials} seed={m.id + 1} />
              <div style={{ minWidth: 0 }}>
                <div className="n">{m.name}</div>
                <div className="r">{m.kids.length ? `Mentors ${m.kids.map((k) => k.name.split(' ')[0]).join(', ')}` : 'No kids matched yet'} · {plural(m.sessions, 'session')}</div>
              </div>
              <div className="side">
                <b className="num">{hrs(m.hours)} h</b>
                {m.dupes > 0 && <span className="pill wash" style={{ height: 24, fontSize: 12 }}>Reported twice, counted once</span>}
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  )
}

/* ---------------- sign-ups ---------------- */
function StatusPill({ s, p, to }: { s: SignupItem['status']; p: number | null; to: string | null }) {
  if (s === 'linked') return <span className="pill" style={{ color: 'var(--good)', background: 'rgba(47,163,107,.12)', height: 26 }}>Linked{to ? ` to ${to}` : ''}{p !== null ? ` · ${prob(p)}` : ''}</span>
  if (s === 'new') return <span className="pill wash" style={{ height: 26 }}>New family</span>
  return <span className="pill" style={{ color: '#B86A1E', background: 'rgba(240,150,60,.14)', height: 26 }}>Check this{p !== null ? ` · ${prob(p)}` : ''}</span>
}

function Signups() {
  const { today, liveTick } = useApp()
  const list = useApi(api.signups, [])
  const seen = useRef<number | null>(null)
  const [fresh, setFresh] = useState<Set<number>>(new Set())
  useEffect(() => { if (liveTick) list.reload(true) }, [liveTick]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!list.data?.length) return
    const max = Math.max(...list.data.map((s) => s.id))
    if (seen.current !== null && max > seen.current) {
      const ids = new Set(list.data.filter((s) => s.id > (seen.current ?? 0)).map((s) => s.id))
      setFresh(ids)
      setTimeout(() => setFresh(new Set()), 6000)
    }
    seen.current = max
  }, [list.data])
  const file = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<ImportResult | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const doImport = async (f: File | undefined) => {
    if (!f) return
    setBusy(true); setErr(null); setRes(null)
    try { setRes(await api.importCsv(f)); list.reload(true) } catch (e) { setErr(errMsg(e)) } finally { setBusy(false); if (file.current) file.current.value = '' }
  }
  return (
    <>
      <section className="card" style={{ marginBottom: 18 }}>
        <div className="head">
          <div><div className="title">Bring your lists</div><div className="sub">Drop in a program spreadsheet or a form export. Families we already know are linked, not added twice.</div></div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {IS_DEMO ? (
              <>
                <button className="btn dark sm" onClick={() => file.current?.click()} disabled={busy}>{busy ? <span className="spin" /> : <Icon name="upload" />}Import a spreadsheet (CSV)</button>
                <Link className="btn ghost sm" to="/signup">Open the public sign-up form</Link>
              </>
            ) : (
              <Link className="btn dark sm" to="/people/import"><Icon name="upload" />Import a spreadsheet (CSV)</Link>
            )}
          </div>
          {IS_DEMO && <input ref={file} type="file" accept=".csv,text/csv" className="sr" onChange={(e) => doImport(e.target.files?.[0])} aria-label="CSV file" />}
        </div>
        {err && <div className="notice bad" style={{ marginTop: 14, marginBottom: 0 }}>{err}</div>}
        {res && (
          <div style={{ marginTop: 16 }}>
            <div className="dq" style={{ gridTemplateColumns: 'repeat(4,minmax(0,1fr))' }}>
              <div><b className="num">{res.rows}</b><span>Rows read</span></div>
              <div><b className="num">{res.linked}</b><span>Linked to a family we know</span></div>
              <div><b className="num">{res.created}</b><span>New families</span></div>
              <div><b className="num">{res.review}</b><span>Need a look</span></div>
            </div>
            <div className="tablewrap">
              <table className="hours">
                <thead><tr><th>Row</th><th>Kid</th><th>Guardian</th><th>Result</th></tr></thead>
                <tbody>
                  {res.results.map((r) => (
                    <tr key={r.row}><td className="num" style={{ textAlign: 'left' }}>{r.row}</td><td>{r.kid}</td><td>{r.guardian}</td><td><StatusPill s={r.status} p={r.probability} to={r.matched_to} /></td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
      <section className="card">
        <div className="head"><div className="title" style={{ fontSize: 19 }}>Sign-ups</div><span className="pill live-pill"><span className="sn-dot sm" />Updates live</span></div>
        {list.error ? <ErrorState error={list.error} onRetry={list.reload} inCard={false} /> : !list.data ? <ListSkeleton /> : list.data.length === 0 ? (
          <EmptyState
            title="No sign-ups yet"
            text={IS_DEMO ? 'No sign-ups yet.' : 'Import a CSV spreadsheet to bring in your families and kids with column matching and duplicate checks.'}
            action={IS_DEMO
              ? <Link className="btn dark sm" to="/signup">Open the sign-up form</Link>
              : <Link className="btn dark sm" to="/people/import">Open CSV import</Link>}
          />
        ) : (
          <div className="list plist">
            {list.data.map((s) => {
              const to = s.kid_id ? `/people/kids/${s.kid_id}` : s.family_id ? `/people/families/${s.family_id}` : null
              const body = (
                <>
                  <Avatar text={initials(s.guardian)} seed={s.id} />
                  <div style={{ minWidth: 0 }}>
                    <div className="n">{s.kid} {s.language && <span className="lang">{LANG_SHORT[s.language]}</span>}</div>
                    <div className="r">{s.guardian}{s.phone ? ` · ${s.phone}` : ''} · {s.source} · {fmtWhen(s.received_at, today)}</div>
                  </div>
                  <div className="side"><StatusPill s={s.status} p={s.resolve_probability} to={s.matched_to} />{s.language && <span>{LANG_NAME[s.language]}</span>}</div>
                </>
              )
              const cls = `li${fresh.has(s.id) ? ' fresh' : ''}`
              return to ? <Link key={s.id} to={to} className={cls}>{body}</Link> : <div key={s.id} className={cls}>{body}</div>
            })}
          </div>
        )}
      </section>
    </>
  )
}

export default function People() {
  const [sp, setSp] = useSearchParams()
  const tab = (['kids', 'families', 'mentors', 'signups'].includes(sp.get('tab') ?? '') ? sp.get('tab') : 'kids') as Tab
  const [orgSettings, setOrgSettings] = useState<OrgSettingsResponse | null>(null)
  const [showAddKid, setShowAddKid] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (IS_DEMO) return
    api.orgSettings().then(setOrgSettings, () => {})
  }, [])

  return (
    <>
      <div className="crumb">People</div>
      <div className="tabs">
        <h1>{{ kids: 'Kids', families: 'Families', mentors: 'Mentors', signups: 'Sign-ups' }[tab]}</h1>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          {!IS_DEMO && (
            <>
              <button type="button" className="btn dark sm" onClick={() => setShowAddKid(true)}>Add a kid</button>
              <Link className="btn ghost sm" to="/people/import"><Icon name="upload" />Import CSV</Link>
            </>
          )}
          <Seg<Tab> label="People" value={tab} onChange={(t) => setSp({ tab: t })} options={[
            { value: 'kids', label: 'Kids' }, { value: 'families', label: 'Families' }, { value: 'mentors', label: 'Mentors' }, { value: 'signups', label: 'Sign-ups' },
          ]} />
        </div>
      </div>
      {tab === 'kids' && <Kids orgSettings={orgSettings} onOpenAdd={() => setShowAddKid(true)} reloadKey={reloadKey} />}
      {tab === 'families' && <Families reloadKey={reloadKey} />}
      {tab === 'mentors' && <Mentors />}
      {tab === 'signups' && <Signups />}

      {showAddKid && (
        <AddKidModal
          programs={orgSettings?.programs ?? []}
          sites={orgSettings?.sites ?? []}
          onClose={() => setShowAddKid(false)}
          onCreated={() => setReloadKey((n) => n + 1)}
        />
      )}
    </>
  )
}
