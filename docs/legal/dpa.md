# AttendClear Nonprofit Data Processing Agreement (DRAFT)

> **DRAFT NOTICE (NOT LEGAL ADVICE):** This Data Processing Agreement ("DPA") is a plain-English working draft prepared for review by a qualified attorney. "AttendClear" is used here as a temporary entity name (`[COMPANY NAME]` placeholder) until the legal entity is finalized. Do not execute this draft or ingest real children's or family data until an attorney has reviewed and finalized it.

**Version:** Draft 1.0 (December 12, 2026)  
**Processor (temporary name):** AttendClear (`[COMPANY NAME]`, `[LEGAL ENTITY ADDRESS]`, `hello@attendclear.com`)  
**Controller ("Customer"):** `[NONPROFIT / SCHOOL PARTNER LEGAL NAME]`

---

## 1. Purpose and roles

Customer is a youth-serving nonprofit or educational organization that uses AttendClear to track program attendance, follow up with parents and guardians, and generate grant reports.

For all personal data about youth, families, mentors, and staff that Customer uploads, captures, or generates in AttendClear ("Customer Personal Data"):
- **Customer is the Data Controller** (and, where applicable under FERPA, the Educational Agency/Institution or its authorized partner). Customer decides what data to enter, what messages to send, and when to export or delete records.
- **AttendClear is the Data Processor (Service Provider).** AttendClear processes Customer Personal Data only on Customer's documented instructions to deliver the AttendClear service and as required by law.

---

## 2. Scope of data processed

- **Data subjects:** Youth participants (including minors under 18 and under 13), parents and legal guardians, program mentors/facilitators, and Customer staff.
- **Categories of data:** Names and written sheet spellings, grade and school (optional), program and site enrollment, attendance records and photos of paper sign-in sheets, guardian contact information (name, relationship, email address, phone number, preferred language), email consent/opt-out records, and follow-up message threads.
- **Sensitive data excluded:** Customer agrees not to enter Social Security numbers, government ID numbers, financial/payment account details, or clinical medical records into AttendClear.
- **Duration:** For the term of Customer's use of AttendClear, plus the post-termination export and deletion window in Section 8.

---

## 3. Strict use limits and no-training commitment

AttendClear will:
1. Process Customer Personal Data **only** to provide, maintain, secure, and support the Service for Customer.
2. **Never sell** Customer Personal Data or share it for cross-context behavioral advertising or marketing.
3. **Never use** Customer Personal Data (including youth names, sheet photos, attendance history, or family messages) to train or fine-tune foundation AI models.
4. Keep Customer Personal Data logically isolated from every other organization using server-side organization scoping (`org_id` bound to authenticated sessions) and private per-organization photo storage paths (`org/<orgId>/...`).
5. Ensure that every person authorized by AttendClear to access Customer Personal Data is bound by confidentiality obligations and accesses data only when necessary for support, security, or legal compliance.

---

## 4. Children's data and FERPA addendum (school partnerships)

### Children's data (COPPA context)
AttendClear does not knowingly collect personal data directly from children under 13. Customer confirms that it has obtained any required parent or guardian notices, permissions, or consents before uploading youth or guardian information into AttendClear. AttendClear will assist Customer promptly in honoring any parent or guardian request to inspect, correct, or delete a child's record.

### FERPA (when Customer works with schools or handles Education Records)
To the extent Customer Personal Data includes "Education Records" or personally identifiable information ("PII") from Education Records subject to the Family Educational Rights and Privacy Act (20 U.S.C. § 1232g; 34 CFR Part 99) ("FERPA"):

1. **Authorized purpose only:** Where Customer is a school or district (or passes school-provided Education Records to AttendClear as a permitted partner), AttendClear acts as a "School Official" (34 CFR § 99.31(a)(1)) or authorized service provider performing an institutional service under Customer's direct control with respect to the use and maintenance of Education Records.
2. **No unauthorized redisclosure:** AttendClear will not redisclose Education Records to any third party except (a) to approved subprocessors bound by equivalent confidentiality and use limits listed in Section 5, (b) as explicitly directed by Customer (for example, sending a family follow-up email or exporting a report), or (c) as required by law (with advance notice to Customer where legally permitted).
3. **No commercial use or profiling:** AttendClear will never use Education Records for targeted advertising, student profiling unrelated to Customer's youth program, or AI model training.
4. **Return or destruction:** Upon Customer's written request or termination of the Service, AttendClear will return (export) and permanently delete Education Records in accordance with Section 8.

---

## 5. Authorized subprocessors (including AI providers)

Customer authorizes AttendClear to use the following subprocessors to deliver the Service. AttendClear maintains data protection terms with each subprocessor and sends each AI subprocessor only the minimum fields required for that operation.

| Subprocessor | Role in AttendClear | Data sent | AI training & retention posture (verified Dec 12, 2026) |
|---|---|---|---|
| **Cloudflare, Inc.** (USA / Global edge) | Cloud hosting (Workers), database (D1), private photo and backup storage (R2), background queues and workflows, bot protection (Turnstile), transactional email delivery & reply routing (Email Service), and **Workers AI** (vision OCR of sign-in sheet photos). | All Customer Personal Data stored in AttendClear; sheet photo images processed via Workers AI. | Workers AI: **Zero data retention** for standard inference requests; **no model training** on Customer Content. Storage in D1 and R2 is private and controlled by AttendClear. |
| **OpenAI, L.L.C.** (USA) | Commercial API Platform for (a) matching uncertain handwritten sheet names to candidate roster entries (`POST /v1/decisions`), (b) scoring follow-up urgency from attendance patterns without child names (`POST /v1/decisions`), and (c) drafting family follow-up messages (`POST /v1/responses`). | Minimal task-specific fields only (no full rosters when a single child's facts suffice; no child names in urgency scoring). | **No model training by default** on API traffic. AttendClear sets `store: false` on Responses API requests so OpenAI does not keep application-state copies. OpenAI retains standard API abuse-monitoring logs for up to **30 days** unless Zero Data Retention (ZDR) is enabled. OpenAI maintains SOC 2 Type 2 certification and offers a commercial DPA. |
| **Twilio Inc.** *(Future, post-pilot only)* | SMS delivery and inbound parent text replies (only if Customer later enables SMS). | Guardian phone number and approved SMS message text. | **Not active during email-only pilot.** AttendClear will notify Customer before activating Twilio for Customer's workspace. |

### Subprocessor changes
AttendClear will notify Customer owners by email at least **30 days** before adding or replacing a subprocessor that handles Customer Personal Data. Customer may object in writing within 14 days; if the parties cannot resolve the objection, Customer may terminate the Service and export/delete its data without penalty.

---

## 6. Technical and organizational security measures

AttendClear maintains safeguards appropriate to youth and family data:
- **Access control & tenant isolation:** Every authenticated request resolves `org_id` server-side from an `HttpOnly`, `Secure`, `SameSite=Lax` session cookie. No route accepts a client-supplied organization ID. Role-based permissions separate `owner` and `staff` actions.
- **Private media:** Sheet photos live in a private R2 bucket under `org/<orgId>/...` and are streamed only after verifying organization membership.
- **Encryption:** TLS 1.2+ in transit for all web, API, and email-provider connections; encryption at rest across Cloudflare D1/R2 and OpenAI systems.
- **Abuse & edge defenses:** Rate limits on authentication and public forms, Cloudflare Turnstile bot protection, and Cloudflare WAF protections.
- **Backups & recovery:** Automated nightly exports of each organization's data to private R2 storage, with periodic restore verification.
- **Human-in-the-loop controls:** AI outputs (sheet readings and family drafts) require explicit staff confirmation before saving attendance or sending emails.

---

## 7. Security incident notification

If AttendClear confirms a personal data breach affecting Customer Personal Data, AttendClear will:
1. Notify Customer's organization owner(s) by email without undue delay, and no later than **72 hours** after confirmation (or shorter if required by applicable state student-privacy law).
2. Share the nature of the incident, categories of affected records, steps taken to contain it, and recommended actions for Customer.
3. Cooperate reasonably with Customer's investigation and any required notifications to families, schools, or regulators.

---

## 8. Data retention, export, and deletion

- **Retention during service:** AttendClear retains Customer Personal Data while Customer's account is active, or for any shorter photo retention window configured by Customer when available.
- **Full export:** At any time during the term and for **30 days** after termination, Customer owners may request or download a complete export of Customer Personal Data (structured JSON/CSV records plus uploaded sheet photos).
- **Permanent deletion:** Upon Customer's written deletion request to `hello@attendclear.com` (or via self-serve deletion tools), AttendClear will permanently delete Customer's live database rows and R2 sheet photos within **30 days** and confirm deletion in writing.
- **Backups:** Encrypted disaster-recovery backups containing deleted records are overwritten or expired automatically within `[30 days]` and are isolated from active use during that window.
- **Subprocessor transient logs:** Standard OpenAI API abuse-monitoring logs expire automatically within 30 days per OpenAI's API data controls (or 0 days if Zero Data Retention is active).

---

## 9. Guardian rights and assistance

AttendClear will promptly forward to Customer any privacy, correction, opt-out, or deletion request received directly from a parent, guardian, or student, and will provide reasonable technical help so Customer can respond within statutory timelines. Instant email unsubscribes are enforced automatically by the Service.

---

## 10. General terms

- **Order of precedence:** If this DPA conflicts with the AttendClear Terms of Service regarding personal data protection, this DPA controls.
- **Attorney review:** This draft must be reviewed and finalized by legal counsel with AttendClear's final legal entity name (`[COMPANY NAME]`) before execution.

---

## Signatures (DRAFT, DO NOT SIGN UNTIL FINALIZED)

| AttendClear (`[COMPANY NAME]`) | Customer (`[ORGANIZATION NAME]`) |
|---|---|
| Signature: ___________________________ | Signature: ___________________________ |
| Name: `[AUTHORIZED SIGNER]` | Name: _______________________________ |
| Title: `[TITLE]` | Title: _______________________________ |
| Date: ________________________________ | Date: ________________________________ |
