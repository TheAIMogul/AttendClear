import type {
  WeekResponse, SampleSheet, UploadResponse, ReadResponse, ConfirmRequest, ConfirmResponse,
  CallsResponse, FollowupItem, Lang, KidListItem, KidDetail, FamilyListItem, FamilyDetail,
  MentorListItem, MentorDetail, SignupItem, SignupForm, SignupResult, ImportResult,
  ReportResponse, EvidenceResponse, Integration, SearchResult, AboutResponse,
  ScenarioResult, EditResponse, LiveSummary, Mark,
  AuthMeResponse, AuthSessionResponse, InvitePreviewResponse, InviteRole, TeamInvite, TeamResponse,
  OrgSettingsResponse, UpdateOrgSettingsRequest, ProgramItem, SiteItem,
  ColumnMapping, ImportPreviewResponse, ImportCommitResponse, ImportBatch, ImportUndoResponse,
  CreateKidRequest, CreateKidResponse, ExitKidRequest,
  PrintableSheet, CreatePrintableSheetRequest, WorkflowReadStartResponse, SheetStatusResponse,
  RosterKidItem, ManualAttendanceRequest, ManualAttendanceResponse,
  PublicConfigResponse, OrgBackupItem, OrgBackupResponse,
} from '../shared/types'

export class ApiError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  const init: RequestInit = { method, headers }
  if (body instanceof FormData) init.body = body
  else if (body !== undefined) {
    init.body = JSON.stringify(body)
    headers['content-type'] = 'application/json'
  }
  let res: Response
  try {
    res = await fetch(path, init)
  } catch {
    throw new ApiError('network', 'Could not reach the server. Check the connection and try again.', 0)
  }
  const text = await res.text()
  let data: unknown = null
  if (text) {
    try { data = JSON.parse(text) } catch { data = null }
  }
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string } } | null)?.error
    throw new ApiError(e?.code ?? `http_${res.status}`, e?.message ?? `The server answered ${res.status}.`, res.status)
  }
  if (data === null) throw new ApiError('bad_json', 'The server sent something we could not read.', res.status)
  return data as T
}

const get = <T,>(p: string) => req<T>('GET', p)
const post = <T,>(p: string, b?: unknown) => req<T>('POST', p, b ?? {})
const qs = (o: Record<string, string | undefined | null>) => {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v) u.set(k, v)
  const s = u.toString()
  return s ? `?${s}` : ''
}

export type TesterForm = {
  name: string; email: string; organization: string; role?: string; org_type?: string
  people_served?: string; phone?: string; notes?: string; website?: string
  turnstile_token?: string
}

export const api = {
  week: () => get<WeekResponse>('/api/week'),
  samples: () => get<SampleSheet[]>('/api/sheets/samples'),
  upload: (file: File, qrPayload?: string | null) => {
    const f = new FormData()
    f.append('photo', file)
    if (qrPayload) f.append('qr_payload', qrPayload)
    return post<UploadResponse>('/api/sheets/upload', f)
  },
  capture: (key: string) => post<UploadResponse>(`/api/sheets/samples/${encodeURIComponent(key)}/capture`),
  read: (id: number) => post<ReadResponse>(`/api/sheets/${id}/read`),
  confirm: (id: number, body: ConfirmRequest) => post<ConfirmResponse>(`/api/sheets/${id}/confirm`, body),

  calls: (status: string) => get<CallsResponse>(`/api/calls${qs({ status })}`),
  followup: (id: number) => get<FollowupItem>(`/api/followups/${id}`),
  send: (id: number, channel: 'whatsapp' | 'sms' | 'email') => post<FollowupItem>(`/api/followups/${id}/send`, { channel }),
  called: (id: number, note?: string) => post<FollowupItem>(`/api/followups/${id}/called`, note ? { note } : {}),
  notNeeded: (id: number) => post<FollowupItem>(`/api/followups/${id}/not-needed`),
  regenerate: (id: number, language?: Lang) => post<FollowupItem>(`/api/followups/${id}/regenerate`, language ? { language } : {}),
  replied: (id: number, body?: string) => post<FollowupItem>(`/api/followups/${id}/replied`, body ? { body } : {}),
  editDraft: (id: number, draft_text: string) => req<FollowupItem>('PATCH', `/api/followups/${id}`, { draft_text }),
  recordFamilyConsent: (familyId: number, body: { consent: boolean; method?: string }) =>
    post<FamilyDetail>(`/api/families/${familyId}/consent`, body),

  kids: (p: { q?: string; program?: string; site?: string; flag?: string }) => get<KidListItem[]>(`/api/kids${qs(p)}`),
  kid: (id: number) => get<KidDetail>(`/api/kids/${id}`),
  families: () => get<FamilyListItem[]>('/api/families'),
  family: (id: number) => get<FamilyDetail>(`/api/families/${id}`),
  mentors: () => get<MentorListItem[]>('/api/mentors'),
  mentor: (id: number) => get<MentorDetail>(`/api/mentors/${id}`),
  signups: () => get<SignupItem[]>('/api/signups'),
  signup: (form: SignupForm) => post<SignupResult>('/api/signups', form),
  joinTesters: (form: TesterForm) => post<{ ok: boolean; position: number; returning: boolean }>('/api/early-testers', form),
  testerCount: () => get<{ count: number }>('/api/early-testers/count'),
  importCsv: (file: File) => { const f = new FormData(); f.append('file', file); return post<ImportResult>('/api/import', f) },

  report: (p: { quarter?: string | null; start?: string | null; end?: string | null } = {}) =>
    get<ReportResponse>(`/api/report${qs({ quarter: p.quarter ?? undefined, start: p.start ?? undefined, end: p.end ?? undefined })}`),
  evidence: (ref: string, p: { quarter?: string | null; start?: string | null; end?: string | null } = {}) =>
    get<EvidenceResponse>(`/api/report/evidence/${encodeURIComponent(ref)}${qs({ quarter: p.quarter ?? undefined, start: p.start ?? undefined, end: p.end ?? undefined })}`),
  snapshot: (p: { quarter?: string | null; start?: string | null; end?: string | null } = {}) =>
    post<{ id: number; built_at: string }>('/api/report/snapshot', p),

  integrations: () => get<Integration[]>('/api/integrations'),
  integrationAction: (href: string) => post<{ message: string }>(href),
  search: (q: string) => get<SearchResult[]>(`/api/search${qs({ q })}`),
  about: () => get<AboutResponse>('/api/about'),
  reset: () => post<{ ok: true }>('/api/demo/reset'),

  scenarios: () => get<ScenarioResult[]>('/api/scenarios'),
  buildScenario: (prompt: string) => post<ScenarioResult>('/api/scenarios', { prompt }),

  // live edits: every edit answers with what else changed across the app
  live: () => get<LiveSummary>('/api/live'),
  patchAttendance: (attendanceId: number, mark: Mark) => req<EditResponse>('PATCH', `/api/attendance/${attendanceId}`, { mark }),
  patchKid: (id: number, body: { first_name?: string; last_name?: string; preferred_name?: string; grade?: string; school?: string; program?: string; program_id?: number; site?: string; site_id?: number; status?: string }) =>
    req<EditResponse>('PATCH', `/api/kids/${id}`, body),
  patchFamily: (id: number, body: { primary_contact_name?: string; household_name?: string; relationship?: string; phone?: string; email?: string; language?: Lang; neighborhood?: string }) =>
    req<EditResponse>('PATCH', `/api/families/${id}`, body),
  addToSession: (sessionId: number, kid_id: number, mark: Mark) => req<EditResponse>('PATCH', `/api/sessions/${sessionId}/attendance`, { kid_id, mark }),

  // auth & team
  authMe: () => get<AuthMeResponse>('/api/auth/me'),
  requestLink: (body: { email: string; org_name?: string; name?: string; turnstile_token?: string }) => post<{ ok: true; message: string }>('/api/auth/request-link', body),
  verifyLink: (token: string) => post<AuthSessionResponse>('/api/auth/verify', { token }),
  logout: () => post<{ ok: true }>('/api/auth/logout'),
  team: () => get<TeamResponse>('/api/org/team'),
  createInvite: (body: { email: string; role: InviteRole }) => post<TeamInvite>('/api/invites', body),
  revokeInvite: (id: number) => req<{ ok: true }>('DELETE', `/api/invites/${id}`),
  removeMember: (userId: number) => req<{ ok: true }>('DELETE', `/api/members/${userId}`),
  previewInvite: (token: string) => get<InvitePreviewResponse>(`/api/invites/preview${qs({ token })}`),
  acceptInvite: (body: { token: string; name?: string }) => post<AuthSessionResponse>('/api/invites/accept', body),

  // M4: org settings, programs & sites
  orgSettings: () => get<OrgSettingsResponse>('/api/org/settings'),
  updateOrgSettings: (body: UpdateOrgSettingsRequest) => req<OrgSettingsResponse>('PATCH', '/api/org/settings', body),
  createProgram: (body: { name: string; is_private?: boolean }) => post<ProgramItem>('/api/org/programs', body),
  updateProgram: (id: number, body: { name?: string; is_private?: boolean; archived?: boolean }) => req<ProgramItem>('PATCH', `/api/org/programs/${id}`, body),
  createSite: (body: { name: string; short_name?: string }) => post<SiteItem>('/api/org/sites', body),
  updateSite: (id: number, body: { name?: string; short_name?: string | null; archived?: boolean }) => req<SiteItem>('PATCH', `/api/org/sites/${id}`, body),

  // M4: CSV import with preview, duplicate detection & 24h undo
  previewImport: (body: { csv_text: string; filename?: string; mapping?: ColumnMapping }) => post<ImportPreviewResponse>('/api/imports/preview', body),
  commitImport: (body: { csv_text: string; filename?: string; mapping: ColumnMapping; skip_rows?: number[] }) => post<ImportCommitResponse>('/api/imports/commit', body),
  listImports: () => get<ImportBatch[]>('/api/imports'),
  undoImport: (batchId: number) => post<ImportUndoResponse>(`/api/imports/${batchId}/undo`),

  // M4: roster CRUD
  createKid: (body: CreateKidRequest) => post<CreateKidResponse>('/api/kids', body),
  exitKid: (id: number, body: ExitKidRequest = {}) => post<EditResponse>(`/api/kids/${id}/exit`, body),

  // M5: durable sheet read workflow, printable QR sheets & manual attendance
  startReadWorkflow: (id: number) => post<WorkflowReadStartResponse>(`/api/sheets/${id}/read-workflow`),
  sheetStatus: (id: number) => get<SheetStatusResponse>(`/api/sheets/${id}/status`),
  createPrintableSheet: (body: CreatePrintableSheetRequest) => post<PrintableSheet>('/api/sheets/printable', body),
  listPrintableSheets: () => get<PrintableSheet[]>('/api/sheets/printable'),
  getPrintableSheet: (id: number) => get<PrintableSheet>(`/api/sheets/printable/${id}`),
  sessionRoster: (p: { program_id?: number; site_id?: number } = {}) =>
    get<RosterKidItem[]>(`/api/sessions/roster${qs({ program_id: p.program_id ? String(p.program_id) : undefined, site_id: p.site_id ? String(p.site_id) : undefined })}`),
  createManualSession: (body: ManualAttendanceRequest) => post<ManualAttendanceResponse>('/api/sessions/manual', body),

  // M7: Turnstile public config, report PDF export & nightly backups
  publicConfig: () => get<PublicConfigResponse>('/api/config/public'),
  reportPdfUrl: (p: { quarter?: string | null; start?: string | null; end?: string | null } = {}) =>
    `/api/report/export.pdf${qs({ quarter: p.quarter ?? undefined, start: p.start ?? undefined, end: p.end ?? undefined })}`,
  listBackups: () => get<OrgBackupItem[]>('/api/org/backups'),
  runBackup: () => post<OrgBackupResponse>('/api/org/backup'),
}

let publicConfigPromise: Promise<PublicConfigResponse> | null = null
export function loadPublicConfig(): Promise<PublicConfigResponse> {
  if (!publicConfigPromise) {
    publicConfigPromise = api.publicConfig().catch(() => ({
      turnstile_site_key: null,
      allow_self_signup: false,
    }))
  }
  return publicConfigPromise
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return 'Something went wrong.'
}
