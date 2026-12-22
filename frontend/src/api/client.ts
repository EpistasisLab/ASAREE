import type {
  ApiErrorDetail,
  LoginRequest,
  PasswordChangeRequest,
  RegisterRequest,
  TokenCreateRequest,
  TokenCreateResponse,
  TokenListResponse,
  TokenResponse,
  User,
  UserUpdate,
} from '@/types/auth'
import type { Agent } from '@/types/agents'
import type { Dataset } from '@/types/datasets'
import type {
  DeletionImpact,
  DesignImpact,
  DesignRevision,
  DesignSpec,
  Experiment,
  ExperimentResults,
  ExperimentRunResults,
  MeasurementCapabilities,
  MeasurementPlan,
  MetricRecommendationMetadata,
  MeasurementPlanValidationReport,
  Replicate,
  CellSummary,
  DesignFactor,
  Trial,
} from '@/types/experiments'
import type { LLMConnectionCheck, LLMProvider, LLMSetting, LLMSettingModelsResponse, ModelCapabilities, ModelMetadata, ResolvedSampling } from '@/types/llmSettings'
import type { McpOAuthAuthorization, McpServer } from '@/types/mcpServers'
import type { OkfBundle, OkfDocument } from '@/types/okf'
import type { CellRunBatch, DatasetRowSchema, PromptPreview, Protocol, ProtocolGraph, ProtocolRevision, ProtocolRun, TestRun } from '@/types/protocols'
import type { Run, RunStep } from '@/types/runs'
import type { Skill, SkillListResponse, SkillUrlPreview } from '@/types/skills'
import type { StatsAnalysis, StatsSource } from '@/types/stats'
import type { Persona } from '@/types/personas'
import type { PackageImport, PackageFile } from '@/types/packageImports'
import type { AttemptDetail, AttemptPage, CellMetricObservationPage, CursorPage, ExecutionCell, ExecutionSlot, ExecutionSummary, ExecutionTraceStep, ResultJob, UsageDistribution } from '@/types/executionResults'

const ACCESS_TOKEN_KEY = 'asaree_access_token'

export function getStoredAccessToken(): string | null {
  return localStorage.getItem(ACCESS_TOKEN_KEY)
}

export function setStoredAccessToken(token: string | null): void {
  if (token) localStorage.setItem(ACCESS_TOKEN_KEY, token)
  else localStorage.removeItem(ACCESS_TOKEN_KEY)
}

/** Thrown on any non-2xx response. `detail` is ASAREE's raw `detail` field —
 * either a plain string or the richer `{message, code, ...}` shape the auth
 * endpoints use for rate-limiting/invalid-credentials/etc. */
export class ApiError extends Error {
  status: number
  detail: string | ApiErrorDetail

  constructor(status: number, detail: string | ApiErrorDetail) {
    super(typeof detail === 'string' ? detail : detail.message)
    this.status = status
    this.detail = detail
  }

  get code(): string | undefined {
    return typeof this.detail === 'object' ? this.detail.code : undefined
  }

  get retryAfterSeconds(): number | undefined {
    return typeof this.detail === 'object' ? this.detail.retry_after_seconds : undefined
  }
}

let isRefreshing = false
let refreshPromise: Promise<boolean> | null = null

/** Exchanges the httpOnly refresh cookie for a new access token. De-duplicated
 * so concurrent 401s don't each fire their own refresh. */
async function tryRefreshToken(): Promise<boolean> {
  if (isRefreshing && refreshPromise) return refreshPromise

  isRefreshing = true
  refreshPromise = (async () => {
    try {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'include',
      })
      if (!res.ok) {
        setStoredAccessToken(null)
        return false
      }
      const data = (await res.json()) as TokenResponse
      setStoredAccessToken(data.access_token)
      return true
    } catch {
      return false
    } finally {
      isRefreshing = false
    }
  })()
  return refreshPromise
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  /** A plain object is JSON-encoded (the common case); pass a `FormData`
   * directly (e.g. datasetsApi.create's multipart upload) to send it
   * as-is -- fetch sets its own `multipart/form-data; boundary=...`
   * Content-Type for a FormData body, which a hardcoded `application/json`
   * header here would otherwise stomp. */
  body?: unknown
  /** Skip the silent-refresh-and-retry dance — used by the refresh call
   * itself, so a failing refresh can't recurse into refreshing again. */
  skipAuthRetry?: boolean
}

/** The shared fetch/auth/retry/error-mapping dance -- `request` (JSON) and
 * `requestBlob` (a file download) both build on this, differing only in how
 * they read the (already ok) response body. */
async function authedFetch(path: string, options: RequestOptions = {}): Promise<Response> {
  const { body, skipAuthRetry, headers, ...rest } = options
  const token = getStoredAccessToken()
  const isFormData = body instanceof FormData
  const isBlob = body instanceof Blob

  const doFetch = () =>
    fetch(`/api${path}`, {
      ...rest,
      credentials: 'include',
      headers: {
        ...(body !== undefined && !isFormData && !isBlob ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: isBlob ? body : isFormData ? (body as FormData) : body !== undefined ? JSON.stringify(body) : undefined,
    })

  let res = await doFetch()

  if (res.status === 401 && token && !skipAuthRetry) {
    const refreshed = await tryRefreshToken()
    if (refreshed) {
      res = await doFetch()
    }
  }

  if (!res.ok && res.status !== 304) {
    let detail: string | ApiErrorDetail = res.statusText
    try {
      const data = await res.json()
      if (data?.detail !== undefined) detail = data.detail
    } catch {
      // No JSON body (e.g. a 204-adjacent error, or a network-layer failure) — keep statusText.
    }
    throw new ApiError(res.status, detail)
  }

  return res
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await authedFetch(path, options)
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/** Same auth/retry/error handling as `request`, but for a non-JSON download
 * (e.g. a CSV export) -- returns the raw `Blob` for the caller to hand to
 * `URL.createObjectURL`. */
async function requestBlob(path: string, options: RequestOptions = {}): Promise<Blob> {
  const res = await authedFetch(path, options)
  return res.blob()
}

const importBase = '/experiment-package-imports'
export const packageImportsApi = {
  list: (experimentId?: string) => request<PackageImport[]>(`${importBase}${experimentId ? `?experiment_id=${experimentId}` : ''}`),
  create: (requestKey: string) => request<PackageImport>(importBase, { method: 'POST', body: { request_key: requestKey } }),
  upload: (id: string, file: File, signal?: AbortSignal) => request<PackageImport>(`${importBase}/${id}/upload`, { method: 'PUT', body: file, signal }),
  get: (id: string) => request<PackageImport>(`${importBase}/${id}`),
  command: (id: string, command: 'cancel' | 'retry') => request<PackageImport>(`${importBase}/${id}/${command}`, { method: 'POST' }),
  resolveResources: (id: string, choices: import('@/types/packageImports').ImportResourceChoice[]) => request<PackageImport>(`${importBase}/${id}/resolutions`, { method: 'POST', body: { choices } }),
  validateResourceNames: (id: string, choices: import('@/types/packageImports').ImportResourceChoice[], signal?: AbortSignal) =>
    request<{ errors: Record<string, string> }>(`${importBase}/${id}/validate-resource-names`, { method: 'POST', body: { choices }, signal }),
  comparePersona: (id: string, sourceId: string, candidateId: string, fingerprint: string, signal?: AbortSignal) =>
    request<import('@/types/packageImports').PersonaImportComparison>(`${importBase}/${id}/persona-comparison?${new URLSearchParams({ source_id: sourceId, candidate_id: candidateId, fingerprint })}`, { signal }),
  compareResource: (id: string, kind: Exclude<import('@/types/packageImports').ImportResourceConflict['kind'], 'persona'>,
    sourceId: string, candidateId: string, fingerprint: string, path?: string, signal?: AbortSignal) =>
    request<import('@/types/packageImports').ResourceImportComparison>(`${importBase}/${id}/resource-comparison?${new URLSearchParams({ kind, source_id: sourceId, candidate_id: candidateId, fingerprint, ...(path === undefined ? {} : { path }) })}`, { signal }),
  files: (id: string, offset = 0) => request<{ items: PackageFile[]; next_offset: number | null }>(`${importBase}/${id}/files?offset=${offset}`),
  source: (id: string, path?: string) => requestBlob(`${importBase}/${id}/source${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  readiness: (id: string) => request<import('@/types/packageImports').ImportReadiness>(`${importBase}/${id}/readiness`),
  selectConnection: (id: string, kind: 'mcp' | 'provider', sourceId: string, destinationId: string) => request<import('@/types/packageImports').ImportReadiness>(`${importBase}/${id}/connections`, { method: 'POST', body: { kind, source_id: sourceId, destination_id: destinationId } }),
}

export const authApi = {
  register: (data: RegisterRequest) => request<User>('/auth/register', { method: 'POST', body: data }),
  login: (data: LoginRequest) => request<TokenResponse>('/auth/login', { method: 'POST', body: data }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  getMe: () => request<User>('/auth/me'),
  updateMe: (data: UserUpdate) => request<User>('/auth/me', { method: 'PATCH', body: data }),
  changePassword: (data: PasswordChangeRequest) => request<void>('/auth/me/password', { method: 'POST', body: data }),
}

export const statsApi = {
  automatic: (experiment: string, version: string) => request<StatsAnalysis[]>(`/stats/${experiment}/automatic-analyses?protocol_revision_id=${encodeURIComponent(version)}`, {
    method: 'POST',
  }),
  report: async (experiment: string, id: string) => {
    const response = await authedFetch(`/stats/${experiment}/analyses/${id}/report`)
    const filename = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1]
      ?? 'statistics-report.html'
    return { blob: await response.blob(), filename }
  },
  source: (experiment: string, version?: string) => request<StatsSource>(`/stats/${experiment}/source${version ? `?protocol_revision_id=${encodeURIComponent(version)}` : ''}`),
  history: (experiment: string, version?: string) =>
    request<StatsAnalysis[]>(`/stats/${experiment}/analyses${version ? `?protocol_revision_id=${encodeURIComponent(version)}` : ''}`),
  get: (experiment: string, id: string) => request<StatsAnalysis>(`/stats/${experiment}/analyses/${id}`),
}

export const tokenApi = {
  list: (offset = 0, limit = 20) => request<TokenListResponse>(`/auth/me/tokens?offset=${offset}&limit=${limit}`),
  create: (data: TokenCreateRequest) => request<TokenCreateResponse>('/auth/me/tokens', { method: 'POST', body: data }),
  revoke: (id: string) => request<void>(`/auth/me/tokens/${id}`, { method: 'DELETE' }),
}

export interface ResultsScope {
  protocol_id?: string
  design_revision_id?: string
  protocol_revision_id?: string
}

export interface RowSelection { row_index?: number | null; sub_agent_selections?: Record<string, string>; script_selections?: Record<string, string>; tool_selections?: Record<string, string>; skill_selections?: Record<string, string>; persona_selections?: Record<string, string>; dataset_selections?: Record<string, string>; knowledge_selections?: Record<string, string>; memory_selections?: Record<string, boolean | string> }

function scopeQuery(scope?: ResultsScope): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(scope ?? {})) if (value !== undefined) params.set(key, value)
  return params.size ? `?${params}` : ''
}

function resultPageQuery(scope: ResultsScope, params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams(scopeQuery(scope).replace(/^\?/, ''))
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value))
  return query.size ? `?${query}` : ''
}

function rowSelection(options?: RowSelection): RowSelection | undefined {
  const index = options?.row_index
  if (index !== undefined && index !== null && (!Number.isInteger(index) || index < 0)) {
    throw new RangeError('Source row must be a nonnegative integer')
  }
  return options
}

export const experimentsApi = {
  getExecutionEvidence: (id: string, runId: string, scope: ResultsScope, document: string, offset: number, signal?: AbortSignal) =>
    request<{ text: string; next_offset: number | null }>(`/experiments/${id}/execution-results/attempts/${runId}/evidence${resultPageQuery(scope, { document, offset })}`, { signal }),
  getExecutionNodeText: (id: string, runId: string, nodeId: string, scope: ResultsScope, field: 'prompt' | 'output', offset: number, signal?: AbortSignal) =>
    request<{ text: string; next_offset: number | null }>(`/experiments/${id}/execution-results/attempts/${runId}/nodes/${encodeURIComponent(nodeId)}/text${resultPageQuery(scope, { field, offset })}`, { signal }),
  getExecutionTrace: (id: string, runId: string, nodeId: string, scope: ResultsScope, after: number, signal?: AbortSignal) =>
    request<{ items: ExecutionTraceStep[]; next_after: number | null }>(`/experiments/${id}/execution-results/attempts/${runId}/nodes/${encodeURIComponent(nodeId)}/trace${resultPageQuery(scope, { after })}`, { signal }),
  getExecutionStep: (id: string, runId: string, nodeId: string, stepId: string, scope: ResultsScope, offset: number, signal?: AbortSignal) =>
    request<{ text: string; next_offset: number | null }>(`/experiments/${id}/execution-results/attempts/${runId}/nodes/${encodeURIComponent(nodeId)}/trace/${stepId}${resultPageQuery(scope, { offset })}`, { signal }),
  createResultJob: (id: string, scope: ResultsScope, command: { kind: ResultJob['kind']; request_key: string; cell_id?: string; replicate_ids?: string[]; row_indices?: number[]; rerun_slot_ids?: string[]; rerun_completed?: boolean; format?: 'analysis_csv' | 'experiment_package'; include_results?: false }, signal?: AbortSignal) =>
    request<ResultJob>(`/experiments/${id}/execution-results/jobs${scopeQuery(scope)}`, { method: 'POST', body: command, signal }),
  getResultJob: (id: string, jobId: string, signal?: AbortSignal) =>
    request<ResultJob>(`/experiments/${id}/execution-results/jobs/${jobId}`, { signal }),
  confirmResultJob: (id: string, jobId: string) =>
    request<ResultJob>(`/experiments/${id}/execution-results/jobs/${jobId}/confirm`, { method: 'POST' }),
  cancelResultJob: (id: string, jobId: string, previewOnly = false) =>
    request<ResultJob>(`/experiments/${id}/execution-results/jobs/${jobId}/cancel${previewOnly ? '?preview_only=true' : ''}`, { method: 'POST' }),
  getExecutionSummary: async (id: string, scope: ResultsScope, signal?: AbortSignal, cached?: ExecutionSummary): Promise<ExecutionSummary> => {
    const res = await authedFetch(`/experiments/${id}/execution-results/summary${scopeQuery(scope)}`, {
      signal, headers: cached?.etag ? { 'If-None-Match': cached.etag } : undefined,
    })
    if (res.status === 304 && cached) return cached
    return { ...await res.json() as ExecutionSummary, etag: res.headers.get('ETag') ?? undefined }
  },
  getExecutionFactorOptions: (id: string, scope: ResultsScope, signal?: AbortSignal) =>
    request<{ factors: Record<string, unknown[]>; truncated: boolean }>(`/experiments/${id}/execution-results/factor-options${scopeQuery(scope)}`, { signal }),
  listExecutionCells: (id: string, scope: ResultsScope, params: Record<string, string | number | undefined> = {}, signal?: AbortSignal) =>
    request<CursorPage<ExecutionCell>>(`/experiments/${id}/execution-results/cells${resultPageQuery(scope, params)}`, { signal }),
  getCellMetricObservations: (id: string, scope: ResultsScope, metricKey: string, cellIds: string[], offset = 0, signal?: AbortSignal) =>
    request<CellMetricObservationPage>(`/experiments/${id}/execution-results/metric-observations${resultPageQuery(scope, {
      metric_key: metricKey, cell_ids: cellIds.join(','), offset,
    })}`, { signal }),
  listExecutions: (id: string, scope: ResultsScope, params: Record<string, string | number | undefined> = {}, signal?: AbortSignal) =>
    request<CursorPage<ExecutionSlot>>(`/experiments/${id}/execution-results/executions${resultPageQuery(scope, params)}`, { signal }),
  listExecutionAttempts: (id: string, slotId: string, scope: ResultsScope, cursor?: string, signal?: AbortSignal) =>
    request<AttemptPage>(`/experiments/${id}/execution-results/slots/${slotId}/attempts${resultPageQuery(scope, { cursor })}`, { signal }),
  getExecutionNeighbors: (id: string, slotId: string, scope: ResultsScope, signal?: AbortSignal) =>
    request<{ previous_slot_id: string | null; next_slot_id: string | null }>(`/experiments/${id}/execution-results/slots/${slotId}/neighbors${scopeQuery(scope)}`, { signal }),
  lookupExecution: (id: string, replicateLabel: string, scope: ResultsScope, signal?: AbortSignal) =>
    request<ExecutionSlot>(`/experiments/${id}/execution-results/lookup${resultPageQuery(scope, { replicate_label: replicateLabel })}`, { signal }),
  getExecutionCell: (id: string, scope: ResultsScope, selection: { cell_id?: string; cell_label?: string }, signal?: AbortSignal) =>
    request<ExecutionCell>(`/experiments/${id}/execution-results/cell${resultPageQuery(scope, selection)}`, { signal }),
  getUsageDistribution: (id: string, scope: ResultsScope, cellId: string, metric: UsageDistribution['metric'], signal?: AbortSignal) =>
    request<UsageDistribution>(`/experiments/${id}/execution-results/cell/usage-distribution${resultPageQuery(scope, { cell_id: cellId, metric })}`, { signal }),
  getExecutionAttempt: (id: string, runId: string, scope: ResultsScope, signal?: AbortSignal) =>
    request<AttemptDetail>(`/experiments/${id}/execution-results/attempts/${runId}${scopeQuery(scope)}`, { signal }),
  getExecutionConversation: (id: string, runId: string, scope: ResultsScope, offset = 0, signal?: AbortSignal) =>
    request<{ items: unknown[]; next_offset: number | null }>(`/experiments/${id}/execution-results/attempts/${runId}/conversation${resultPageQuery(scope, { offset })}`, { signal }),
  list: (opts?: { includeArchived?: boolean }) =>
    request<Experiment[]>(opts?.includeArchived ? '/experiments?include_archived=true' : '/experiments'),
  get: (id: string) => request<Experiment>(`/experiments/${id}`),
  validateMeasurementPlan: (id: string, data: { measurement_plan: MeasurementPlan | null; metrics: DesignSpec['metrics']; graph: ProtocolGraph }) =>
    request<MeasurementPlanValidationReport>(`/experiments/${id}/measurement-plan/validate`, { method: 'POST', body: data }),
  getMeasurementCapabilities: (id: string) =>
    request<MeasurementCapabilities>(`/experiments/${id}/measurement-capabilities`),
  // Omit `name` and the server allocates the next free "Untitled Experiment N"
  // atomically -- the one-click create in AppHeader relies on that, since a
  // name this client picks from a GET is a guess that another session (or an
  // archived experiment it can't see) can invalidate before the POST lands.
  create: (data: { name?: string; description?: string | null; measurement_plan?: MeasurementPlan | null }) =>
    request<Experiment>('/experiments', { method: 'POST', body: data }),
  // Creates both a fresh experiment and its linked canvas in one server-side
  // transaction.  Unlike the old canvas import, this never merges into the
  // experiment currently open in the browser.
  importDefinition: (data: {
    name: string
    description?: string | null
    hypothesis?: string | null
    design_type?: string
    task_brief?: Record<string, unknown> | null
    design_spec?: DesignSpec | null
    measurement_plan?: MeasurementPlan | null
    graph: ProtocolGraph
    published_graph?: ProtocolGraph | null
    protocol_description?: string | null
  }) => request<Experiment>('/experiments/import-definition', { method: 'POST', body: data }),
  update: (
    id: string,
    data: {
      name?: string
      description?: string | null
      hypothesis?: string | null
      design_spec?: DesignSpec | null
      measurement_plan?: MeasurementPlan | null
      measurement_validation_protocol_id?: string | null
      metric_recommendations?: MetricRecommendationMetadata | null
      // A timestamp to archive, null to restore. Refused while runs are active;
      // an archived experiment rejects every other change until restored.
      archived_at?: string | null
      // The experiment's whole attached-dataset list, in canvas wiring order
      // -- a full replacement, not a merge ([] detaches everything). Sent
      // whenever the canvas's set of Dataset nodes changes (ProtocolCanvas's
      // syncExperimentDatasets effect), so the nodes' own configs and the
      // experiment_datasets rows can't drift apart.
      dataset_ids?: string[]
      // The one-dataset shorthand, kept for callers written before the
      // connector was uncapped -- the server turns it into a single-element
      // dataset_ids (or [] for null). Prefer dataset_ids.
      dataset_id?: string | null
    },
  ) => request<Experiment>(`/experiments/${id}`, { method: 'PATCH', body: data }),
  lock: (id: string) => request<Experiment>(`/experiments/${id}/lock`, { method: 'POST' }),
  unlock: (id: string) => request<Experiment>(`/experiments/${id}/unlock`, { method: 'POST' }),
  // Permanent, with every version, run and result. Refused unless the
  // experiment is archived and has no active runs.
  remove: (id: string) => request<void>(`/experiments/${id}`, { method: 'DELETE' }),
  getDeletionImpact: (id: string) => request<DeletionImpact>(`/experiments/${id}/deletion-impact`),
  // The experiment's current design cells; pass a revisionId to read a
  // superseded revision's instead (the design-history drill-down).
  listReplicates: (id: string, revisionId?: string) =>
    request<Replicate[]>(revisionId ? `/experiments/${id}/replicates?revision_id=${revisionId}` : `/experiments/${id}/replicates`),
  // Per-cell aggregates for the Cells tab -- never one row per replicate, so it
  // stays small for designs with tens of thousands of replicates.
  listCellSummaries: (id: string, revisionId?: string) =>
    request<CellSummary[]>(revisionId ? `/experiments/${id}/cell-summaries?revision_id=${revisionId}` : `/experiments/${id}/cell-summaries`),
  // Every generation of this experiment's design, newest first -- the first
  // entry (superseded_at === null) is the current one.
  listDesignRevisions: (id: string) => request<DesignRevision[]>(`/experiments/${id}/design-revisions`),
  // Permanently deletes a superseded revision and every cell in it, results
  // included (409 on the current revision -- regenerate to replace that).
  deleteDesignRevision: (id: string, revisionId: string) =>
    request<void>(`/experiments/${id}/design-revisions/${revisionId}`, { method: 'DELETE' }),
  // Pure preview of the current declaration against the materialized design;
  // used to make an explicit regeneration decision before runs are allowed.
  getDesignImpact: (id: string) => request<DesignImpact>(`/experiments/${id}/design-impact`),
  // One row per replicate, one column per factor_values/metric_values key seen
  // anywhere in the experiment (see services.csv_export.replicates_to_csv) --
  // a Blob, not JSON, so callers hand it straight to URL.createObjectURL.
  downloadReplicatesCsv: (id: string) => requestBlob(`/experiments/${id}/replicates.csv`),
  downloadRunResultsCsv: (id: string, scope?: ResultsScope) => requestBlob(`/experiments/${id}/run-results.csv${scopeQuery(scope)}`),
  getRunResultsSchema: (id: string, scope?: ResultsScope) => request<Record<string, unknown>>(`/experiments/${id}/run-results.schema.json${scopeQuery(scope)}`),
  // Materializes one cell per combination and its replicate-result children.
  // declared factors, returning the current design's replicates. If the new design
  // isn't the same set of cells as the current one, the current design
  // revision is superseded and a new one opened -- results for surviving cell
  // labels carry forward, the rest stay in history (see
  // services.design_generation). Nothing is ever deleted here.
  generateDesign: (id: string, declaration?: { hypothesis?: string | null; design_spec?: DesignSpec | null; measurement_plan?: MeasurementPlan | null; measurement_validation_protocol_id?: string | null }) =>
    // The canvas re-reads cells/summaries afterwards, so skip the full replicate list (megabytes on large designs).
    request<void>(`/experiments/${id}/generate-design?include_replicates=false`, { method: 'POST', body: declaration }),
  // One row per replicate (a "trial"), not per ProtocolRun -- a replicate that's never
  // been run is still listed, with status "not_started" (see TrialResponse /
  // services.protocol_runs.list_experiment_trials).
  listTrials: (id: string) => request<Trial[]>(`/experiments/${id}/runs`),
  // Factorial analysis uses an explicit comparison metric and declared factors.
  getResults: (id: string, metric?: string) => request<ExperimentResults>(`/experiments/${id}/results${metric ? `?metric=${encodeURIComponent(metric)}` : ''}`),
  // A current-design scorecard and the per-cell/per-replicate evidence behind
  // it. Unlike getResults(), no balanced-factorial assumptions are required.
  getRunResults: (id: string, scope?: ResultsScope) => request<ExperimentRunResults>(`/experiments/${id}/run-results${scopeQuery(scope)}`),
}

export const protocolsApi = {
  create: (data: { name: string; description?: string | null; experiment_id?: string | null; graph?: ProtocolGraph }) =>
    request<Protocol>('/protocols', { method: 'POST', body: data }),
  get: (id: string) => request<Protocol>(`/protocols/${id}`),
  list: (experimentId?: string) =>
    request<Protocol[]>(experimentId ? `/protocols?experiment_id=${experimentId}` : '/protocols'),
  update: (id: string, data: { name?: string; description?: string | null; graph?: ProtocolGraph }) =>
    request<Protocol>(`/protocols/${id}`, { method: 'PATCH', body: data }),
  // The linked experiment's whole factor list and the graph with its bindings,
  // in one transaction: both are saved, or neither is.
  saveFactors: (id: string, data: { factors: DesignFactor[]; graph: ProtocolGraph }) =>
    request<{ protocol: Protocol; experiment: Experiment }>(`/protocols/${id}/factors`, { method: 'PUT', body: data }),
  publish: (id: string, annotations?: { name?: string | null; note?: string | null }) => request<Protocol>(`/protocols/${id}/publish`, { method: 'POST', body: annotations }),
  remove: (id: string) => request<void>(`/protocols/${id}`, { method: 'DELETE' }),
  // 422 if the graph is empty or has a cycle -- returns immediately with
  // status "pending"; poll getRun for progress. cellLabel runs that one
  // already-generated cell for real (its own factor_values substituted in)
  // instead of today's ad-hoc, un-substituted whole-graph run.
  run: (id: string, cellLabel?: string | null, options?: RowSelection) =>
    request<ProtocolRun>(`/protocols/${id}/runs`, { method: 'POST', body: { replicate_label: cellLabel ?? null, ...rowSelection(options) } }),
  testRun: (id: string, options?: RowSelection) => request<TestRun>(`/protocols/${id}/test-runs`, { method: 'POST', body: rowSelection(options) }),
  getLatestTestRun: (id: string) => request<TestRun>(`/protocols/${id}/test-runs/latest`),
  // The per-node Play icon -- 422 if the node has upstream input or isn't a
  // runnable Agent (see validate_single_node_runnable). Same polling shape
  // as a plain run (getRun), just with node_runs carrying only this one key.
  runNode: (id: string, nodeId: string, options?: RowSelection) => request<ProtocolRun>(`/protocols/${id}/nodes/${nodeId}/run`, { method: 'POST', body: rowSelection(options) }),
  // Read-only despite the POST: the graph goes in the body because the canvas
  // being previewed is the one on screen, including edits autosave hasn't
  // flushed yet. Creates no run of any kind. 422 for a node that isn't an
  // agent, since only an agent is ever given a prompt.
  promptPreview: (id: string, nodeId: string, graph: ProtocolGraph, options?: RowSelection) =>
    request<PromptPreview>(`/protocols/${id}/nodes/${nodeId}/prompt-preview`, { method: 'POST', body: { graph, ...rowSelection(options) } }),
  listRevisions: (id: string) => request<ProtocolRevision[]>(`/protocols/${id}/revisions`),
  getRevision: (id: string, revisionId: string) => request<ProtocolRevision>(`/protocols/${id}/revisions/${revisionId}`),
  updateRevision: (id: string, revisionId: string, annotations: { name?: string | null; note?: string | null }) => request<ProtocolRevision>(`/protocols/${id}/revisions/${revisionId}`, { method: 'PATCH', body: annotations }),
  getRun: (id: string, runId: string) => request<ProtocolRun>(`/protocols/${id}/runs/${runId}`),
  // Queued work is cancelled immediately. Active work raises
  // cancel_requested_at, which its executor honors at a safe interruption
  // point after retaining work that already completed.
  cancelRun: (id: string, runId: string) => request<ProtocolRun>(`/protocols/${id}/runs/${runId}/cancel`, { method: 'POST' }),
  listRuns: (id: string) => request<ProtocolRun[]>(`/protocols/${id}/runs`),
  listRunHeads: async (id: string) => (await request<CursorPage<{ id: string; status: string; created_at: string }>>(`/protocols/${id}/run-heads?limit=1`)).items,
  // "Run all cells" -- 422 if there's no linked experiment or the graph
  // doesn't have exactly one final node; fans out one ProtocolRun per pending
  // replicate. The optional list explicitly re-runs selected completed rows.
  runCells: (id: string, options?: { replicateLabels?: string[]; rerunReplicateLabels?: string[]; retry_row_result_ids?: string[]; row_indices?: number[] }) =>
    request<CellRunBatch>(`/protocols/${id}/cell-runs`, {
      method: 'POST',
      body: options
        ? {
            replicate_labels: options.replicateLabels,
            rerun_replicate_labels: options.retry_row_result_ids ? undefined : options.rerunReplicateLabels ?? [],
            retry_row_result_ids: options.retry_row_result_ids,
            row_indices: options.row_indices,
          }
        : undefined,
    }),
}

export const datasetsApi = {
  getRowSchema: (id: string) => request<DatasetRowSchema>(`/datasets/${id}/row-schema`),
  // Owner-scoped, same convention as mcpServersApi.list -- backs the canvas's
  // dataset browser (DatasetBrowserPanel) and the Dataset node inspector's
  // read-out of whichever dataset the node is bound to.
  list: () => request<Dataset[]>('/datasets'),
  get: (id: string) => request<Dataset>(`/datasets/${id}`),
  // POST /datasets is a multipart upload -- stores ONLY the raw file,
  // verbatim (services.datasets.create_dataset); it never splits it.
  // 409s if `name` is already taken. Splitting is one of the two separate
  // actions below, once the dataset exists.
  create: (data: { name: string; file: File; targetColumn?: string; description?: string; dictionaryJson?: string }) => {
    const form = new FormData()
    form.set('name', data.name)
    form.set('file', data.file)
    if (data.targetColumn) form.set('target_column', data.targetColumn)
    if (data.description) form.set('description', data.description)
    if (data.dictionaryJson) form.set('dictionary_json', data.dictionaryJson)
    return request<Dataset>('/datasets', { method: 'POST', body: form })
  },
  // ASAREE's own built-in split (group-aware GroupShuffleSplit when
  // groupColumn is given and present, else stratified train_test_split on
  // targetColumn) -- covers the common case. Safe to call again (e.g. a
  // different seed): overwrites whichever split currently exists rather
  // than accumulating one per call.
  quickSplit: (id: string, data: { targetColumn?: string; groupColumn?: string; testSize?: number; seed?: number }) => {
    const form = new FormData()
    if (data.targetColumn) form.set('target_column', data.targetColumn)
    if (data.groupColumn) form.set('group_column', data.groupColumn)
    if (data.testSize != null) form.set('test_size', String(data.testSize))
    if (data.seed != null) form.set('seed', String(data.seed))
    return request<Dataset>(`/datasets/${id}/split/quick`, { method: 'POST', body: form })
  },
  // Registers an already-split train/test pair computed however the user
  // needed (k-fold, time-based, a custom cohort rule, ...) -- ASAREE only
  // validates that both parse as tabular data, the same "bring your own
  // code" precedent the Script node already established for scoring.
  manualSplit: (id: string, data: { trainFile: File; testFile: File }) => {
    const form = new FormData()
    form.set('train_file', data.trainFile)
    form.set('test_file', data.testFile)
    return request<Dataset>(`/datasets/${id}/split/manual`, { method: 'POST', body: form })
  },
  // Drops the row AND the uploaded files (services.datasets.delete_dataset) --
  // irreversible, unlike okfApi.remove, which only forgets a registration.
  // Offered from DatasetBrowserPanel, the one place the whole library is
  // listed.
  remove: (id: string) => request<void>(`/datasets/${id}`, { method: 'DELETE' }),
}

export const agentsApi = {
  list: () => request<Agent[]>('/agents'),
}

export const runsApi = {
  // No server-side experiment_id filter exists yet (runs.py only filters by
  // agent_id) -- callers filter client-side on run_metadata.experiment_id.
  list: () => request<Run[]>('/runs'),
  // Owner-scoped, same as the list. Fetched per node run for `input` -- the
  // exact assembled prompt that agent was given, which is the one piece of
  // handoff evidence that isn't already on the polled node_runs blob.
  get: (runId: string) => request<Run>(`/runs/${runId}`),
  getSteps: (runId: string) => request<RunStep[]>(`/runs/${runId}/steps`),
}

export const mcpServersApi = {
  // The caller's own registered servers plus the deployment's built-in ones.
  list: () => request<McpServer[]>('/mcp-servers'),
  get: (id: string) => request<McpServer>(`/mcp-servers/${id}`),
  // Registers a connection the user typed in themselves -- backs the MCP
  // Client Tool node (ConnectMcpServerDialog). The response already carries
  // the discovered tools: core connects and lists them synchronously during
  // registration, so a 201 whose `status` is 'error' means "row saved, server
  // unreachable", not a failure to save. 409 on a duplicate `name`, 422 when
  // the stdio allowlist or the SSRF guard rejects it.
  create: (data: { name: string; transport: string; command?: string | null; url?: string | null; headers?: Record<string, string> | null; server_env?: Record<string, string> | null }) =>
    request<McpServer>('/mcp-servers', { method: 'POST', body: data }),
  update: (id: string, data: { headers?: Record<string, string> | null; server_env?: Record<string, string> | null }) =>
    request<McpServer>(`/mcp-servers/${id}`, { method: 'PATCH', body: data }),
  beginOAuth: (id: string, scope?: string | null) =>
    request<McpOAuthAuthorization>(`/mcp-servers/${id}/oauth/start`, { method: 'POST', body: { scope: scope || null } }),
  clearCredentials: (id: string, revoke = false) =>
    request<McpServer>(`/mcp-servers/${id}/credentials/clear`, { method: 'POST', body: { revoke } }),
  // Re-dials and re-discovers tools. The repair path for a server registered
  // while it happened to be down.
  reconnect: (id: string) => request<McpServer>(`/mcp-servers/${id}/reconnect`, { method: 'POST' }),
  // 409, naming the experiments, while a canvas or published version uses it.
  remove: (id: string) => request<void>(`/mcp-servers/${id}`, { method: 'DELETE' }),
}

export const personasApi = {
  list: () => request<Persona[]>('/personas'),
  create: (data: { prompt: string; name?: string; description?: string | null; traits?: Record<string, unknown> }) =>
    request<Persona>('/personas', { method: 'POST', body: data }),
  upload: (file: File) => {
    const form = new FormData()
    form.set('file', file)
    return request<Persona>('/personas/upload', { method: 'POST', body: form })
  },
  update: (id: string, data: { expected_revision: number; name?: string; prompt?: string; description?: string | null; traits?: Record<string, unknown> }) =>
    request<Persona>(`/personas/${id}`, { method: 'PATCH', body: data }),
  remove: (id: string) => request<void>(`/personas/${id}`, { method: 'DELETE' }),
}

export const skillsApi = {
  // The caller's own skills plus any global system skill -- GET /skills
  // returns {items,total}, unwrapped here so callers get a plain array like
  // datasetsApi.list()/mcpServersApi.list() do.
  list: () => request<SkillListResponse>('/skills').then((r) => r.items),
  get: (id: string) => request<Skill>(`/skills/${id}`),
  // A skill is registered by uploading it, not by filling in a form: the
  // document IS the skill (see SkillNodeData in types/protocols.ts), and its
  // frontmatter already carries the name/description. This is the single-file
  // shape, for a skill that bundles no reference files; createFromFolder
  // below is the directory shape. `name`/`description` are overrides for a
  // file whose frontmatter is missing or wrong -- omit them for the normal
  // path.
  create: (data: { file: File; name?: string; description?: string }) => {
    const form = new FormData()
    form.set('file', data.file)
    if (data.name) form.set('name', data.name)
    if (data.description) form.set('description', data.description)
    return request<Skill>('/skills/upload', { method: 'POST', body: form })
  },
  // The other upload shape: a whole skill *directory*, which is what the
  // Agent Skills format actually specifies -- code-simplification/SKILL.md
  // plus whatever level-3 reference files it bundles. Sent the same way
  // okfApi.createFromUpload sends a bundle, under each file's
  // webkitRelativePath, because that is the only thing a browser will say
  // about where a picked folder came from; the server strips the leading
  // folder segment. 422 if there's no SKILL.md, or if the folder carries a
  // script (no shell to run one in -- register an MCP server instead).
  createFromFolder: (files: File[]) => {
    const form = new FormData()
    for (const file of files) form.append('files', file, file.webkitRelativePath || file.name)
    return request<Skill>('/skills/upload-folder', { method: 'POST', body: form })
  },
  // The third acquisition shape: skills are *distributed* as GitHub repos, and
  // the `npx` installers in the wild do nothing but copy a repo's SKILL.md and
  // its bundled files somewhere an agent can see them -- which is what the
  // skill library already is. Two calls, not one, because a skills repo is
  // usually a collection of a dozen: preview lists what's in there, and each
  // ticked skill is its own createFromUrl. Both 422 on a non-GitHub host, a
  // repo with no SKILL.md anywhere, or a skill core refuses to parse.
  previewFromUrl: (url: string) => request<SkillUrlPreview>('/skills/from-url/preview', { method: 'POST', body: { url } }),
  // `subdirectory` is repo-relative and comes straight back from a preview
  // entry -- not something the caller composes. Registering N skills is N of
  // these, so one malformed skill in a repo fails alone instead of taking the
  // rest of the batch with it.
  createFromUrl: (url: string, subdirectory: string) =>
    request<Skill>('/skills/from-url', { method: 'POST', body: { url, subdirectory } }),
  // The stored skill rendered back out as a SKILL.md document, so what a
  // user uploaded is also what they can read back and re-upload.
  markdown: (id: string) => request<{ markdown: string }>(`/skills/${id}/markdown`),
  update: (id: string, data: { name?: string; description?: string; body?: string }) =>
    request<Skill>(`/skills/${id}`, { method: 'PATCH', body: data }),
  replaceFromFile: (id: string, file: File) => {
    const form = new FormData()
    form.set('file', file)
    return request<Skill>(`/skills/${id}/markdown`, { method: 'PUT', body: form })
  },
  // Replaces the whole directory, unlike replaceFromFile which only touches
  // the SKILL.md: a re-upload that drops FORMS.md drops it, rather than
  // leaving the skill holding a file its own instructions no longer mention.
  replaceFromFolder: (id: string, files: File[]) => {
    const form = new FormData()
    for (const file of files) form.append('files', file, file.webkitRelativePath || file.name)
    return request<Skill>(`/skills/${id}/folder`, { method: 'PUT', body: form })
  },
  // Soft-deletes server-side: an agent still holding this id keeps running,
  // just without the skill (Motoro's resolve_skills skips and logs it).
  remove: (id: string) => request<void>(`/skills/${id}`, { method: 'DELETE' }),
}

export const okfApi = {
  list: () => request<OkfBundle[]>('/okf/bundles'),
  // Uploads a folder the user picked with <input webkitdirectory>. Each file
  // is sent under its own `webkitRelativePath`, which is the ONLY thing a
  // browser will say about where it came from -- the server strips the
  // leading folder segment back off and uses it to name the storage.
  //
  // Spawns the OKF server during registration, so a folder it can't actually
  // serve 422s here rather than failing mid-run. Not idempotent: re-uploading
  // the same folder is a second bundle, since the first copy may have been
  // rewritten by an agent since.
  createFromUpload: (files: File[]) => {
    const form = new FormData()
    for (const file of files) form.append('files', file, file.webkitRelativePath || file.name)
    return request<OkfBundle>('/okf/bundles/upload', { method: 'POST', body: form })
  },
  // Re-discover the bundle server's tools, and clear a stale connection error.
  refresh: (id: string) => request<OkfBundle>(`/okf/bundles/${id}/refresh`, { method: 'POST' }),
  // Deletes the stored copy for an uploaded bundle (`uploaded: true`), and
  // only forgets the registration for one that points at a folder already on
  // the server. Check the flag before wording a confirmation.
  remove: (id: string) => request<void>(`/okf/bundles/${id}`, { method: 'DELETE' }),
  // The bundle server's own list_concepts output, verbatim, for the inspector's
  // preview -- what's in there is the server's answer, not one reconstructed
  // from a directory listing.
  concepts: (id: string) => request<{ is_error: boolean; content: string }>(`/okf/bundles/${id}/concepts`),

  // --- Uploaded single-concept documents (the other half of Knowledge) ---
  // Same relationship to bundles as skillsApi.create has to a form: the file
  // IS the document. ASAREE stores it server-side as a one-concept bundle, so
  // the response looks like a bundle's and the node it backs resolves through
  // the same path -- see OkfDocument in types/okf.ts.
  listDocuments: () => request<OkfDocument[]>('/okf/documents'),
  // 422 when the file isn't UTF-8, has no YAML frontmatter, or its
  // frontmatter has no `title` -- the checks live server-side (api/okf.py),
  // and RegisterOkfDocumentDialog only previews them.
  createDocument: (file: File) => {
    const form = new FormData()
    form.set('file', file)
    return request<OkfDocument>('/okf/documents', { method: 'POST', body: form })
  },
  refreshDocument: (id: string) => request<OkfDocument>(`/okf/documents/${id}/refresh`, { method: 'POST' }),
  // Genuinely destructive, unlike remove() above: this deletes the stored
  // file, which only ever existed inside ASAREE.
  removeDocument: (id: string) => request<void>(`/okf/documents/${id}`, { method: 'DELETE' }),
  // The stored concept's CURRENT text -- an agent may have rewritten it since
  // upload, which is the whole reason the inspector shows it.
  documentMarkdown: (id: string) => request<{ markdown: string }>(`/okf/documents/${id}/markdown`),
}

export const llmSettingsApi = {
  list: () => request<LLMSetting[]>('/llm-settings'),
  // PUT, not POST: one row per (user, provider) -- a second call for the
  // same provider replaces it, it doesn't create a second credential.
  upsert: (data: { provider: LLMProvider; api_key: string; api_base?: string | null; azure_project_endpoint?: string | null }) =>
    request<LLMSetting>('/llm-settings', { method: 'PUT', body: data }),
  remove: (provider: LLMProvider) => request<void>(`/llm-settings/${provider}`, { method: 'DELETE' }),
  // Discovery uses saved credentials; unavailable listings permit a typed ID.
  listModels: (provider: string) => request<LLMSettingModelsResponse>(`/llm-settings/${provider}/models`),
  modelCapabilities: (provider: string, model: string) =>
    request<ModelCapabilities>(`/llm-settings/${provider}/model-capabilities?${new URLSearchParams({ model })}`),
  sampling: (data: { capabilities?: ModelCapabilities; model_metadata?: ModelMetadata; model: string; temperature?: number | null; effort?: string | null }) =>
    request<ResolvedSampling>('/llm-settings/sampling', { method: 'POST', body: data }),
  // Zero-token liveness check against the stored credential -- a free
  // authenticated GET per provider, never an inference call. On demand only
  // (a button, not an on-render fetch): it's free in tokens but it's still
  // one outbound request per provider against a rate-limited endpoint.
  // 404s when no credential is saved for the provider.
  testConnection: (provider: LLMProvider) => request<LLMConnectionCheck>(`/llm-settings/${provider}/connection`),
}

export const versionApi = {
  // Unauthenticated, so the badge also renders on the login screen -- and it
  // goes through `request` anyway, which just means an Authorization header
  // rides along when there happens to be a token.
  get: () => request<{ version: string }>('/version'),
}

export { tryRefreshToken }
