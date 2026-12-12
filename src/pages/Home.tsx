import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { api, errMsg, type TesterForm } from '../api'
import { useApp } from '../components/AppContext'
import { Brand } from '../components/Chrome'
import Turnstile from '../components/Turnstile'
import { Icon } from '../components/ui'

const DEMO_URL = 'https://demo.attendclear.com'

const EMPTY_FORM: TesterForm = {
  name: '',
  email: '',
  organization: '',
  role: '',
  org_type: 'youth',
  people_served: '',
  phone: '',
  notes: '',
  website: '',
}

const STEPS = [
  {
    num: '01',
    title: 'Print or snap',
    body: 'Print a roster sheet with a QR code, or snap any paper sign-in sheet from your phone. Take attendance by tapping names when you have no paper.',
  },
  {
    num: '02',
    title: 'Catch kids early',
    body: 'Two missed sessions put a family on your call list, with a warm check-in email drafted in English, Spanish, or Haitian Creole.',
  },
  {
    num: '03',
    title: 'Prove every number',
    body: 'Export a funder-ready quarterly PDF in one click, with every figure linked back to the attendance sheet it came from.',
  },
] as const

export default function Home() {
  const { auth } = useApp()
  const [f, setF] = useState<TesterForm>(EMPTY_FORM)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileReset, setTurnstileReset] = useState(0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<{ position: number; returning: boolean } | null>(null)

  const set = <K extends keyof TesterForm>(k: K, v: TesterForm[K]) => setF((p) => ({ ...p, [k]: v }))

  useEffect(() => {
    document.title = 'AttendClear · Attendance and family follow-ups for youth programs'
  }, [])

  const signedIn = auth.status === 'signed_in'

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      const res = await api.joinTesters({
        ...f,
        ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
      })
      setDone(res)
    } catch (x) {
      setErr(errMsg(x))
    } finally {
      setBusy(false)
      setTurnstileReset((n) => n + 1)
    }
  }

  return (
    <div className="home-page">
      <header className="home-top">
        <Brand to="/" />
        <nav className="home-nav" aria-label="Primary">
          <a href={DEMO_URL} target="_blank" rel="noreferrer">Live demo</a>
          <a href="#early-access">Early access</a>
          <Link className="btn dark sm" to={signedIn ? '/today' : '/signin'}>
            {signedIn ? 'Open app' : 'Sign in'}
          </Link>
        </nav>
      </header>

      <main className="home-wrap">
        <section className="home-hero">
          <div className="home-hero-copy">
            <span className="pill wash" style={{ height: 32, padding: '0 14px' }}>For youth programs</span>
            <h1>Paper sign-in sheets in. Family calls and funder reports out.</h1>
            <p className="home-lede">
              Snap a photo after each session. AttendClear reads every row, flags kids who start slipping, drafts check-ins in each family's language, and links every report number to its sheet.
            </p>
            <div className="home-ctas">
              <a className="btn dark lg" href={DEMO_URL} target="_blank" rel="noreferrer">
                Try the live demo
              </a>
              <Link className="btn ghost lg" to={signedIn ? '/today' : '/signin'}>
                {signedIn ? 'Open your workspace' : 'Sign in'}
              </Link>
            </div>
            <div className="home-trust">
              <span><Icon name="check" />QR roster sheets or phone tap</span>
              <span><Icon name="check" />English, Spanish, and Haitian Creole</span>
              <span><Icon name="check" />Every report figure linked to its photo</span>
            </div>
          </div>

          <aside className="card white home-preview" aria-label="Sample workflow preview">
            <div className="home-prev-head">
              <div>
                <div className="home-prev-org">Oakridge Youth</div>
                <div className="sub" style={{ fontSize: 13 }}>After-school mentoring · Wednesday</div>
              </div>
              <span className="pill wash">Sample</span>
            </div>

            <div className="home-prev-step">
              <div className="home-prev-label">
                <span className="home-prev-dot" />
                <span>01 · Sheet read from photo</span>
              </div>
              <div className="home-prev-rows">
                <div className="home-prev-row">
                  <span>Elena Morales</span>
                  <span className="home-prev-mark ok">Here</span>
                </div>
                <div className="home-prev-row">
                  <span>Devon Brooks</span>
                  <span className="home-prev-mark ok">Here</span>
                </div>
                <div className="home-prev-row">
                  <span>Mateo Cruz</span>
                  <span className="home-prev-mark miss">Missed 2</span>
                </div>
              </div>
            </div>

            <div className="home-prev-step">
              <div className="home-prev-label">
                <span className="home-prev-dot" />
                <span>02 · Check-in drafted in Spanish</span>
              </div>
              <div className="home-prev-draft">
                "Hola Carmen, extrañamos a Mateo esta semana en Oakridge Youth. ¿Todo bien en casa? Nos encantaría verlo el próximo miércoles."
              </div>
            </div>

            <div className="home-prev-foot">
              <div>
                <div className="home-prev-stat num">91%</div>
                <div className="sub" style={{ fontSize: 12.5 }}>Quarter attendance</div>
              </div>
              <div className="home-prev-trace">
                <Icon name="check" />
                <span>100% linked to sheet photos</span>
              </div>
            </div>
          </aside>
        </section>

        <section className="home-sec" aria-labelledby="how-heading">
          <div className="home-sec-head">
            <div className="eyebrow">How it works</div>
            <h2 id="how-heading">Three steps from clipboard to family support</h2>
          </div>
          <div className="home-steps">
            {STEPS.map((s) => (
              <article key={s.num} className="card white home-step">
                <div className="home-step-num num">{s.num}</div>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="home-sec" aria-labelledby="who-heading">
          <div className="card white home-who">
            <div>
              <div className="eyebrow">Built for youth-serving nonprofits</div>
              <h2 id="who-heading" style={{ marginTop: 6 }}>Mentoring, after-school, tutoring, and sports</h2>
              <p className="sub" style={{ fontSize: 16, marginTop: 10, lineHeight: 1.55 }}>
                AttendClear fits the way small teams actually run programs. Staff review every sheet reading and every message before it goes out. Each organization gets its own private workspace, one-click family unsubscribe, and nightly encrypted backups.
              </p>
            </div>
            <div className="home-who-points">
              <div className="kv"><span>Pricing model</span><b>Per program or site</b></div>
              <div className="kv"><span>Who can sponsor</span><b>Nonprofits and funders</b></div>
              <div className="kv"><span>Family outreach</span><b>Email now, text coming soon</b></div>
              <div className="kv"><span>Data ownership</span><b>Yours to export anytime</b></div>
            </div>
          </div>
        </section>

        <section id="early-access" className="home-sec" aria-labelledby="ea-heading">
          <div className="card white home-ea">
            {done ? (
              <div className="home-ea-done">
                <div className="trace" style={{ marginTop: 0 }}>
                  <span className="c"><Icon name="check" style={{ width: 16, height: 16, strokeWidth: 2.6 }} /></span>
                  <span><b>{done.returning ? 'Your request is updated.' : 'You are on the early access list.'}</b></span>
                </div>
                <h2 style={{ fontSize: 30, marginTop: 16 }}>
                  {done.position ? `Thanks! You are early tester #${done.position}.` : 'Thanks for reaching out.'}
                </h2>
                <p className="sub" style={{ fontSize: 16, marginTop: 8 }}>
                  We will email {f.email} soon to walk through your programs and print your first sign-in sheet with you.
                </p>
                <div style={{ marginTop: 20, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <a className="btn dark sm" href={DEMO_URL} target="_blank" rel="noreferrer">Try the live demo</a>
                  <button type="button" className="btn ghost sm" onClick={() => { setDone(null); setF(EMPTY_FORM) }}>Submit another organization</button>
                </div>
              </div>
            ) : (
              <>
                <div className="home-ea-intro">
                  <div className="eyebrow">Pilot program</div>
                  <h2 id="ea-heading" style={{ fontSize: 30, marginTop: 6 }}>Get early access</h2>
                  <p className="sub" style={{ fontSize: 16, marginTop: 10, lineHeight: 1.55 }}>
                    We are onboarding our first youth programs now. Early testers get free access, hands-on setup help, and a direct line to our team.
                  </p>
                  <div className="home-ea-perks">
                    <span><Icon name="check" />Free access throughout the pilot</span>
                    <span><Icon name="check" />We import your roster and print your first sheet with you</span>
                    <span><Icon name="check" />Private workspace with nightly backups</span>
                  </div>
                </div>

                <form className="home-ea-form" onSubmit={submit}>
                  <div className="form-two">
                    <label className="field">
                      Your name
                      <input required autoComplete="name" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Jordan Alvarez" />
                    </label>
                    <label className="field">
                      Work email
                      <input required type="email" autoComplete="email" value={f.email} onChange={(e) => set('email', e.target.value)} placeholder="you@organization.org" />
                    </label>
                  </div>
                  <div className="form-two">
                    <label className="field">
                      Organization
                      <input required autoComplete="organization" value={f.organization} onChange={(e) => set('organization', e.target.value)} placeholder="Miami Youth Collective" />
                    </label>
                    <label className="field">
                      Your role (optional)
                      <input autoComplete="organization-title" value={f.role} onChange={(e) => set('role', e.target.value)} placeholder="Program director" />
                    </label>
                  </div>
                  <div className="form-two">
                    <label className="field">
                      Youth served each week (optional)
                      <select value={f.people_served} onChange={(e) => set('people_served', e.target.value)}>
                        <option value="">Choose one</option>
                        <option value="1-50">Under 50</option>
                        <option value="50-200">50 to 200</option>
                        <option value="200-1000">200 to 1,000</option>
                        <option value="1000+">More than 1,000</option>
                      </select>
                    </label>
                    <label className="field">
                      Phone (optional)
                      <input type="tel" autoComplete="tel" value={f.phone} onChange={(e) => set('phone', e.target.value)} placeholder="(305) 555-0140" />
                    </label>
                  </div>
                  <label className="field">
                    How do you track attendance today? (optional)
                    <textarea rows={3} value={f.notes} onChange={(e) => set('notes', e.target.value)} placeholder="Paper sign-in sheets, spreadsheets, or another tool" />
                  </label>
                  <input className="hp" tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.website} onChange={(e) => set('website', e.target.value)} name="website" />
                  <div className="home-ea-submit">
                    <Turnstile action="early_access" onToken={setTurnstileToken} resetKey={turnstileReset} />
                    {err && <div className="notice bad" role="alert" style={{ margin: 0 }}>{err}</div>}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                      <button className="btn dark lg" type="submit" disabled={busy}>
                        {busy ? <><span className="spin" />Saving…</> : 'Request early access'}
                      </button>
                      <span className="sub" style={{ fontSize: 13 }}>We only use this to follow up about AttendClear. No spam.</span>
                    </div>
                  </div>
                </form>
              </>
            )}
          </div>
        </section>
      </main>

      <footer className="home-foot">
        <div className="home-foot-inner">
          <span style={{ fontWeight: 600, color: 'var(--ink)' }}>AttendClear</span>
          <a href={DEMO_URL} target="_blank" rel="noreferrer">Live demo</a>
          <Link to="/signin">Sign in</Link>
          <Link to="/privacy">Privacy Policy (Draft)</Link>
          <Link to="/terms">Terms of Service (Draft)</Link>
          <a href="mailto:hello@attendclear.com">hello@attendclear.com</a>
        </div>
      </footer>
    </div>
  )
}
