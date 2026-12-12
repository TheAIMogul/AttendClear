import { useEffect, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Brand } from '../components/Chrome'
import { Icon } from '../components/ui'

const DEMO_URL = 'https://demo.attendclear.com'

function LegalShell({
  title,
  docTitle,
  updated,
  children,
}: {
  title: string
  docTitle: string
  updated: string
  children: ReactNode
}) {
  useEffect(() => {
    document.title = `${title} · AttendClear`
    window.scrollTo(0, 0)
  }, [title])

  return (
    <div className="home-page">
      <header className="home-top">
        <Brand to="/" />
        <nav className="home-nav" aria-label="Legal navigation">
          <Link to="/">Home</Link>
          <Link to="/privacy">Privacy</Link>
          <Link to="/terms">Terms</Link>
          <Link className="btn dark sm" to="/signin">Sign in</Link>
        </nav>
      </header>

      <main className="home-wrap" style={{ maxWidth: 860 }}>
        <div className="notice" role="note" style={{ marginBottom: 18 }}>
          <Icon name="info" />
          <span>
            <b>DRAFT FOR LEGAL REVIEW (NOT LEGAL ADVICE):</b> This document is a plain-English working draft prepared for review by a qualified attorney. "AttendClear" is used here as a temporary entity name ([COMPANY NAME] placeholder) until the legal owner is finalized. Attorney review and entity confirmation are required before collecting real family or children's data.
          </span>
        </div>

        <article className="card white legal-doc">
          <div className="eyebrow">Working draft</div>
          <h1 style={{ fontSize: 36, marginTop: 6 }}>{docTitle}</h1>
          <div className="legal-meta">
            <div><span>Last updated</span><b>{updated}</b></div>
            <div><span>Operator (temporary name)</span><b>AttendClear ([COMPANY NAME], [LEGAL ENTITY ADDRESS])</b></div>
            <div><span>Contact</span><b><a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a></b></div>
          </div>
          <div className="divider" />
          {children}
        </article>
      </main>

      <footer className="home-foot">
        <div className="home-foot-inner">
          <Link to="/">Home</Link>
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

export function PrivacyPage() {
  return (
    <LegalShell
      title="Privacy Policy (Draft)"
      docTitle="AttendClear Privacy Policy (DRAFT)"
      updated="December 12, 2026 (Draft)"
    >
      <h2>1. Who this policy is for</h2>
      <p>
        AttendClear helps youth programs (such as mentoring, after-school, tutoring, and sports nonprofits) record attendance from paper sign-in sheets, follow up with families when a young person misses sessions, and prepare grant reports for funders.
      </p>
      <p>
        This policy explains what information AttendClear collects, how we use it, who helps us process it, and what choices nonprofits, staff, and families have.
      </p>
      <p>AttendClear acts in two roles:</p>
      <ol>
        <li><b>As a service provider (processor) for youth programs:</b> When a nonprofit uses AttendClear to manage its roster, sign-in sheets, and family messages, the nonprofit controls that data. We process it only to run the service for that nonprofit.</li>
        <li><b>As the operator of our website and staff accounts:</b> When you visit attendclear.com, join our early-access list, or sign in as nonprofit staff, we handle your account and site information as described below.</li>
      </ol>

      <h2>2. Information we collect</h2>
      <h3>Information from youth-program staff</h3>
      <ul>
        <li><b>Account details:</b> Your name, work email address, organization name, role (owner or staff), and sign-in session records.</li>
        <li><b>Organization settings:</b> Program names, site names, time zone, fiscal year start month, and optional office phone number.</li>
      </ul>
      <h3>Information about youth and families (entered by nonprofits or guardians)</h3>
      <ul>
        <li><b>Youth roster details:</b> Child's name (and preferred name or sheet spellings), program, site, school, grade, mentor assignment, and attendance marks (present, absent, unclear).</li>
        <li><b>Parent or guardian details:</b> Guardian name, relationship to the child, email address, phone number, preferred language (English, Spanish, or Haitian Creole), household name, and communication consent or opt-out status.</li>
        <li><b>Attendance sheet photos:</b> Photos of paper sign-in sheets uploaded by program staff so AttendClear can read attendance marks and show photo proof in reports.</li>
        <li><b>Follow-up messages and replies:</b> Email follow-ups sent by staff through AttendClear, delivery status, and email replies sent back by parents or guardians.</li>
      </ul>
      <h3>Information from website visitors and early-access sign-ups</h3>
      <ul>
        <li><b>Early-access requests:</b> Your name, email address, organization name, and any note you submit on attendclear.com.</li>
        <li><b>Security and operational logs:</b> IP address, browser type, request timestamps, and bot-protection checks (Cloudflare Turnstile) used to stop spam, abuse, and unauthorized access.</li>
      </ul>

      <h2>3. Children's privacy (COPPA) and school records (FERPA)</h2>
      <h3>Children under 13</h3>
      <p>
        AttendClear is built for adult nonprofit staff and adult parents or guardians. Children under 13 do not create accounts or use AttendClear directly.
      </p>
      <p>
        Youth programs that enter information about children confirm that they have the right to collect and manage that information (including parent or guardian consent where required). If a parent or guardian believes a child under 13 submitted information directly to AttendClear without permission, please contact <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a> and we will work with the youth program to review and delete it promptly.
      </p>
      <h3>Working with schools (FERPA)</h3>
      <p>
        Some youth programs operate inside schools or receive student records covered by the Family Educational Rights and Privacy Act (FERPA). When a nonprofit or school partner uses AttendClear with student education records:
      </p>
      <ul>
        <li>AttendClear uses those records only to deliver attendance tracking, family outreach, and program reporting for that organization.</li>
        <li>AttendClear never sells student or family data, never uses it for advertising, and never uses it to train AI models.</li>
        <li>Access to every organization's records is strictly separated on our servers so one organization can never view another organization's families, youth, or sheet photos.</li>
        <li>Additional FERPA terms are included in our Nonprofit Data Processing Agreement (available on request at hello@attendclear.com).</li>
      </ul>

      <h2>4. How we use information</h2>
      <p>We use the information we collect only to:</p>
      <ul>
        <li>Authenticate staff with one-time email sign-in links and keep accounts secure.</li>
        <li>Print session sign-in sheets, read uploaded sheet photos, match handwritten names to the organization's roster, and save confirmed attendance.</li>
        <li>Identify missed-session patterns and draft plain-language follow-up messages in the family's preferred language for staff to review before sending.</li>
        <li>Send family follow-up emails on the youth program's behalf, process instant unsubscribes, and attach family replies to the right record.</li>
        <li>Compute program reports and exportable PDF or CSV files with provenance links to the confirming sheet photos.</li>
        <li>Create nightly encrypted backups, fix errors, prevent fraud or abuse, and meet legal obligations.</li>
      </ul>
      <p>We do <b>not</b> sell personal information, rent contact lists, or serve third-party ads.</p>

      <h2>5. Mobile messaging and phone number privacy</h2>
      <p>
        During the initial pilot, AttendClear sends family follow-ups by email only. When text messaging (SMS) becomes available:
      </p>
      <ul>
        <li>Families will only receive text messages after clear opt-in consent is recorded.</li>
        <li>Every text message will support immediate opt-out by replying STOP.</li>
        <li><b>No mobile information (including phone numbers and SMS opt-in consent records) will be shared with third parties or affiliates for marketing or promotional purposes.</b> Information sharing with subcontractors that help deliver the service (such as our cloud host or messaging carrier) is permitted strictly to deliver those messages.</li>
      </ul>

      <h2>6. Service providers (subprocessors) and AI data handling</h2>
      <p>
        We rely on a small set of infrastructure and AI providers to run AttendClear. We send each provider only the minimum fields needed for its step.
      </p>
      <div className="tablewrap">
        <table className="hours legal-table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>What they do</th>
              <th>Data training and retention terms (verified Dec 12, 2026)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><b>Cloudflare, Inc.</b></td>
              <td>Application hosting (Workers), database (D1), private photo and backup storage (R2), background queues and workflows, bot protection (Turnstile), transactional email delivery and reply routing (Email Service), and Workers AI (vision reading of sheet photos).</td>
              <td><b>Workers AI:</b> Zero data retention for standard inference requests and no model training on customer content. Photos and databases remain in private AttendClear storage scoped per organization.</td>
            </tr>
            <tr>
              <td><b>OpenAI, L.L.C.</b></td>
              <td>Commercial API Platform used to match uncertain handwritten names to roster candidates and to draft family follow-up messages in English, Spanish, or Haitian Creole.</td>
              <td><b>No model training by default</b> on API inputs and outputs. AttendClear sets <code>store: false</code> on Responses API calls so OpenAI does not keep application-state copies. Standard API abuse-monitoring logs may be retained by OpenAI for up to 30 days (unless Zero Data Retention is approved and enabled). We minimize fields sent per call.</td>
            </tr>
            <tr>
              <td><b>Twilio Inc. (future, post-pilot)</b></td>
              <td>SMS text delivery and inbound text replies, only after SMS is enabled for an organization.</td>
              <td>Not active during the email-only pilot. Will be updated in our subprocessor list before SMS goes live.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2>7. Security</h2>
      <p>We protect family and youth records with technical and operational safeguards, including:</p>
      <ul>
        <li>Strict server-side organization isolation (organization ID derived from the signed-in session, never trusted from the browser).</li>
        <li>Private sheet photo storage in Cloudflare R2 served only after checking organization membership (never public links).</li>
        <li>Passwordless sign-in links that expire after 15 minutes and HttpOnly, Secure, SameSite=Lax session cookies that can be revoked on sign-out.</li>
        <li>Encryption in transit (TLS) and encryption at rest provided by Cloudflare and OpenAI.</li>
        <li>Rate limits, bot protection (Turnstile), and web application firewall protections on public forms and authentication routes.</li>
      </ul>
      <p>
        No online system is 100% immune from risk. If we learn of a security breach affecting personal data, we will notify affected nonprofits promptly in line with our Data Processing Agreement and applicable law.
      </p>

      <h2>8. Retention, export, and deletion</h2>
      <ul>
        <li><b>Active organization data:</b> Attendance records, rosters, messages, and sheet photos are kept while the nonprofit's account is active, or according to the nonprofit's retention instructions.</li>
        <li><b>Nightly backups:</b> Automated backups are stored privately in Cloudflare R2 for disaster recovery and deleted on a rolling schedule ([RETENTION WINDOW, e.g. 30 days]).</li>
        <li><b>Exporting data:</b> Organization owners can request or download a full export of their organization's records (structured JSON/CSV and sheet photos) at any time.</li>
        <li><b>Deleting data:</b> Organization owners can ask us to delete specific records or close and delete their entire organization by emailing <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a>. Live database records and R2 sheet photos are removed within [30 days], and remaining backup copies expire automatically on the rolling backup schedule.</li>
        <li><b>Family email unsubscribe:</b> Every family follow-up email includes an instant one-click unsubscribe link. Once unsubscribed, AttendClear stops sending follow-up emails to that address immediately.</li>
        <li><b>Parent or guardian privacy requests:</b> Parents and guardians who want to inspect, correct, or delete their family's record should contact their youth program directly. If a family contacts AttendClear at <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a>, we will coordinate with the youth program to fulfill the request.</li>
      </ul>

      <h2>9. Cookies</h2>
      <p>
        AttendClear uses only essential cookies needed to keep staff signed in and security checks (Cloudflare Turnstile) on public forms. We do not use third-party advertising cookies or cross-site trackers.
      </p>

      <h2>10. Changes to this policy</h2>
      <p>
        If we make material changes to this policy, we will update the date at the top of this page and notify organization owners by email before significant changes take effect.
      </p>

      <h2>11. Contact us</h2>
      <p>
        Questions or privacy requests: <b>AttendClear ([COMPANY NAME])</b>, <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a>, [LEGAL ENTITY ADDRESS].
      </p>
    </LegalShell>
  )
}

export function TermsPage() {
  return (
    <LegalShell
      title="Terms of Service (Draft)"
      docTitle="AttendClear Terms of Service (DRAFT)"
      updated="December 12, 2026 (Draft)"
    >
      <h2>1. Agreement to these terms</h2>
      <p>
        These Terms of Service ("Terms") govern your access to and use of AttendClear at attendclear.com and related services (the "Service").
      </p>
      <p>
        By creating an organization account, accepting a staff invite, or using AttendClear on behalf of a nonprofit, school partner, or funder ("Organization"), you agree to these Terms and confirm that you have authority to bind your Organization.
      </p>
      <p>
        If you are using AttendClear's public demonstration site (demo.attendclear.com), the demo uses fictional sample data only. Do not enter real personal information about children or families into the public demo.
      </p>

      <h2>2. What AttendClear provides</h2>
      <p>AttendClear provides software for youth-serving nonprofits to:</p>
      <ul>
        <li>Print session attendance sheets with roster names and session QR codes.</li>
        <li>Photograph completed sheets and convert handwriting into draft attendance records for staff review.</li>
        <li>Track missed sessions, draft multilingual family check-in emails, send approved emails, and log family replies.</li>
        <li>Generate program attendance and grant reports with links back to the confirming sheet photos.</li>
      </ul>
      <h3>Human review is required</h3>
      <p>
        AttendClear uses automated reading and AI tools to save staff time, not to replace human judgment. Staff must review and confirm every sheet reading, name match, and drafted family message before saving attendance or sending outreach. AttendClear is not an emergency, child-welfare reporting, medical, or legal compliance service.
      </p>

      <h2>3. Accounts and security</h2>
      <ul>
        <li><b>Staff accounts:</b> Access is granted via emailed one-time sign-in links. Organization owners manage staff memberships and roles.</li>
        <li><b>Your responsibility:</b> Keep your email account secure, remove staff who leave your Organization promptly, and tell us right away at <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a> if you suspect unauthorized access.</li>
        <li><b>No sharing across organizations:</b> Each Organization receives its own isolated workspace. You may not attempt to access another Organization's data, bypass security controls, or overload the Service.</li>
      </ul>

      <h2>4. Your Organization's data and responsibilities</h2>
      <h3>You own your data</h3>
      <p>
        Your Organization retains all ownership rights to the rosters, attendance records, sheet photos, notes, and messages you put into AttendClear ("Customer Data"). You grant AttendClear a limited license to host, process, transmit, and back up Customer Data solely to provide and improve the reliability of the Service for you.
      </p>
      <h3>Permissions and family consent</h3>
      <p>Because youth programs handle information about children and families, your Organization is responsible for:</p>
      <ol>
        <li>Having lawful permission and any required parent, guardian, or school authorization before uploading youth or family records into AttendClear.</li>
        <li>Recording and honoring guardian communication preferences and consent before sending emails (or future text messages).</li>
        <li>Respecting instant opt-outs and never re-subscribing a family that has unsubscribed unless that guardian explicitly opts back in.</li>
        <li>Complying with applicable privacy laws, including COPPA (where applicable) and FERPA if you operate in partnership with schools.</li>
      </ol>
      <h3>Data Processing Agreement</h3>
      <p>
        Our handling of personal data on your Organization's behalf, including children's records, FERPA provisions, AI subprocessors, security, export, and deletion, is governed by the AttendClear Nonprofit Data Processing Agreement, which forms part of these Terms when accepted by your Organization.
      </p>

      <h2>5. Acceptable use</h2>
      <p>You agree not to use AttendClear to:</p>
      <ul>
        <li>Send spam, marketing blasts, political solicitations, or messages to people who did not enroll with or consent to hear from your program.</li>
        <li>Upload unlawful, harmful, or deceptive content, or test security vulnerabilities without our written permission.</li>
        <li>Reverse engineer, scrape, or resell the Service without written agreement.</li>
        <li>Enter sensitive government IDs (such as Social Security numbers), financial account numbers, or medical diagnoses that are not needed for youth-program attendance and family check-ins.</li>
      </ul>
      <p>
        We may suspend or restrict access if an account violates these rules, threatens email deliverability, or puts families' data at risk.
      </p>

      <h2>6. Pilot access, pricing, and billing</h2>
      <ul>
        <li><b>Pilot period:</b> During the initial pilot phase, selected nonprofits use AttendClear under the pilot terms agreed with AttendClear ([PILOT FEE / FREE PILOT TERMS]).</li>
        <li><b>Paid plans (when launched):</b> Paid plans are priced per program or per site, paid either by the nonprofit directly or by a sponsoring funder. Pricing, billing cycles, and cancellation terms will be shown clearly before any charge is incurred. We will never start charging a pilot Organization without advance written agreement.</li>
      </ul>

      <h2>7. Data export, termination, and deletion</h2>
      <ul>
        <li><b>Ending use:</b> Your Organization may stop using AttendClear at any time and request a full export or deletion of your Customer Data by contacting <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a>.</li>
        <li><b>What happens at termination:</b> Upon request or account closure, we will provide an export of your records (JSON/CSV and sheet photos) for [30 days] and then permanently delete live records and sheet photos within [30 days]. Encrypted disaster-recovery backups expire automatically on their rolling schedule ([e.g. 30 days]).</li>
        <li><b>Our right to suspend or close:</b> We may suspend or end access for material breach of these Terms or non-payment (for paid plans) after reasonable notice, except where immediate suspension is needed to protect security or prevent abuse.</li>
      </ul>

      <h2>8. Service availability and changes</h2>
      <p>
        We work to keep AttendClear reliable and backed up nightly, but we cannot guarantee uninterrupted or error-free operation. We may update features, AI models, or technical infrastructure over time, and will give reasonable advance notice before removing a core feature that pilot or paying Organizations rely on.
      </p>

      <h2>9. Disclaimers and limitation of liability</h2>
      <p>To the fullest extent permitted by law:</p>
      <ul>
        <li>The Service is provided "as is" and "as available," without implied warranties of merchantability, fitness for a particular purpose, or non-infringement.</li>
        <li>AttendClear is not liable for indirect, incidental, special, consequential, or punitive damages, or for lost grants, lost data, or missed communications resulting from unreviewed AI drafts or third-party email or carrier delivery failures.</li>
        <li>AttendClear's total combined liability for any claim arising out of these Terms or the Service will not exceed the greater of (a) the fees your Organization paid AttendClear in the 12 months before the claim or (b) $100 ([ATTORNEY TO REVIEW CAP]).</li>
      </ul>

      <h2>10. Governing law and disputes</h2>
      <p>
        These Terms are governed by the laws of [STATE, e.g. the State of Florida], without regard to conflict-of-law rules. Before filing any formal legal claim, both sides agree to contact the other in writing (<a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a> for AttendClear) and try in good faith to resolve the issue within 30 days.
      </p>

      <h2>11. Changes to these terms</h2>
      <p>
        We may update these Terms from time to time. For material changes affecting active Organizations, we will email organization owners at least [30 days] before the updated Terms take effect.
      </p>

      <h2>12. Contact</h2>
      <p>
        Questions about these Terms: <b>AttendClear ([COMPANY NAME])</b>, <a className="link" href="mailto:hello@attendclear.com">hello@attendclear.com</a>, [LEGAL ENTITY ADDRESS].
      </p>
    </LegalShell>
  )
}
