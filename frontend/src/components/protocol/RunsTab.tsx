import { displayFactorName } from '@/lib/factorLabels'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Edge, Node } from '@xyflow/react'
import { AlertTriangle, LoaderCircle, Square } from 'lucide-react'
import { ApiError, experimentsApi, protocolsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { factorBindingDiscrepancies, type FactorBindingDiscrepancy } from '@/lib/factorBindings'
import { useBatchPreview, useResultJob } from '@/lib/resultJobs'
import { ResultJobProgress } from './ResultJobProgress'
import { executionKeys, useExecutionSummary } from '@/lib/executionQueries'
import { protocolForExperimentQueryKey, protocolGraphQueryKey, toPersistedGraph } from '@/lib/protocolGraph'
import type { Experiment } from '@/types/experiments'
import type { Protocol } from '@/types/protocols'
import type { ExecutionSlot } from '@/types/executionResults'
import { ExecutionBrowser, ExecutionRows } from './ExecutionBrowser'
import { runsAgainOnlyOnRequest } from '@/lib/protocolRun'
import { newRequestKey } from '@/lib/requestKey'
import { RunConfirmDialog } from './RunConfirmDialog'
import { ReplicateRunAction } from './CellPresentation'
import type { ResultsSelection } from './ResultsTab'

export function RunAllCellsButton({ protocol, experimentId, regenerationRequired, unboundFactors, bindingDiscrepancies, label = 'Run all cells', dialogTitle, compact = false, cellId }: {
  protocol: Protocol | undefined; experimentId: string; regenerationRequired: boolean; unboundFactors: string[]
  bindingDiscrepancies: FactorBindingDiscrepancy[]; label?: string; dialogTitle?: string; compact?: boolean
  cellId?: string
}) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [lock, setLock] = useState(false)
  const [reruns, setReruns] = useState<Set<string>>(() => new Set())
  const [rerunAll, setRerunAll] = useState(false)
  const [runPublishedRevision, setRunPublishedRevision] = useState<string>()
  const publishRunRequested = useRef(false)
  const scope = { protocol_id: protocol?.id, protocol_revision_id: protocol?.published_revision_id ?? undefined }
  const [confirmedId, setConfirmedId] = useState<string>()
  const preview = useBatchPreview(experimentId, scope, { cell_id: cellId, rerun_slot_ids: [...reruns], rerun_completed: rerunAll }, open)
  const summary = useExecutionSummary(experimentId, scope, open && !!protocol)
  const experiment = useQuery({ queryKey: ['experiments', experimentId], queryFn: () => experimentsApi.get(experimentId), enabled: open })
  const run = useMutation({
    mutationFn: async (jobId: string) => {
      if (lock && !experiment.data?.locked_at) await experimentsApi.lock(experimentId)
      return experimentsApi.confirmResultJob(experimentId, jobId)
    },
    onSuccess: job => { setConfirmedId(job.id); setOpen(false); void client.invalidateQueries({ queryKey: ['experiments', experimentId] }) },
  })
  const { mutate: confirmRun } = run
  const publish = useMutation({ mutationFn: async () => {
    const live = client.getQueryData<{ nodes: Node[]; edges: Edge[] }>(protocolGraphQueryKey(protocol!.id))
    if (live) await protocolsApi.update(protocol!.id, { graph: toPersistedGraph(live.nodes, live.edges) })
    return protocolsApi.publish(protocol!.id)
  }, onSuccess: published => {
    client.setQueryData(protocolForExperimentQueryKey(experimentId), published)
    void client.invalidateQueries({ queryKey: executionKeys.root(experimentId) })
    // Continue the requested run only once this publication's sealed plan is ready.
    setReruns(new Set())
    if (publishRunRequested.current) setRunPublishedRevision(published.published_revision_id ?? undefined)
  } })
  useEffect(() => {
    if (!open || !runPublishedRevision || protocol?.published_revision_id !== runPublishedRevision
      || preview.data?.protocol_revision_id !== runPublishedRevision || preview.data.status !== 'awaiting_confirmation') return
    setRunPublishedRevision(undefined)
    publishRunRequested.current = false
    if ((preview.data.progress.planned ?? 0) > 0) confirmRun(preview.data.id)
  }, [open, runPublishedRevision, protocol?.published_revision_id, preview.data, confirmRun])
  const blocked = !protocol || regenerationRequired || unboundFactors.length > 0 || bindingDiscrepancies.length > 0
  const pending = preview.data?.progress.planned ?? 0
  return <><Button size={compact ? 'xs' : 'sm'} disabled={blocked} onClick={() => { setOpen(true); publishRunRequested.current = false; setRunPublishedRevision(undefined); setReruns(new Set()); setLock(false) }}>{label}</Button>
    <ResultJobProgress experimentId={experimentId} jobId={confirmedId} />
    {open && protocol && <RunConfirmDialog scope={{ type: 'selected-cells', title: dialogTitle,
      cellCount: preview.data?.progress.cell_count ?? 0, replicateCount: preview.data?.progress.replicate_count ?? 0,
      pendingReplicateCount: summary.data?.unit === 'row' ? 0 : pending, rerunReplicateCount: reruns.size }}
      nodes={protocol.graph.nodes as unknown as Node[]} edges={protocol.graph.edges as Edge[]} queryClient={client}
      onCancel={() => { setOpen(false); publishRunRequested.current = false; setRunPublishedRevision(undefined) }} onConfirm={() => confirmRun(preview.data!.id)}
      hasUnpublishedChanges={protocol.has_unpublished_changes} publishedRevision={protocol.published_revision}
      protocolId={protocol.id} publishedRevisionId={protocol.published_revision_id}
      onPublishAndRun={() => { publishRunRequested.current = true; publish.mutate() }} isPublishing={publish.isPending} publishError={publish.error?.message}
      publishDisabled={publish.isPending || run.isPending || !!runPublishedRevision}
      confirmLabel={label} confirmDisabled={preview.data?.status !== 'awaiting_confirmation' || !pending || run.isPending || publish.isPending || !!runPublishedRevision}
      isConfirming={run.isPending} confirmError={run.error?.message}
      additionalContent={<div className="space-y-3">
        {preview.data?.status !== 'awaiting_confirmation' && <p role="status" className="text-xs">Preparing batch preview… {preview.data?.progress.scanned ?? 0} {summary.data?.unit === 'row' ? 'rows' : 'replicates'} checked.</p>}
        {(preview.error || preview.data?.error) && <p role="alert" className="text-xs text-destructive">{preview.error?.message ?? preview.data?.error}</p>}
        {preview.data?.status === 'awaiting_confirmation' && <p className="font-mono text-xs">{pending} run attempts will be queued.</p>}
        {summary.error && <p role="alert" className="text-xs text-destructive">{summary.error.message}</p>}
        {summary.data?.unit === 'row' && <p className="font-mono text-xs">{summary.data.expected ?? '?'} expected rows across {summary.data.replicate_count ?? 0} replicates.</p>}
        {!experiment.data?.locked_at && <label className="flex items-center gap-2 text-xs"><Checkbox checked={lock} onCheckedChange={checked => setLock(checked === true)} />Lock experiment before running</label>}
        <p className="text-xs text-muted-foreground">Completed {summary.data?.unit === 'row' ? 'rows' : 'replicates'}, including ones that hit their iteration limit, are skipped unless selected to run again.</p>
        <label className="flex items-center gap-2 text-xs"><Checkbox checked={rerunAll} onCheckedChange={checked => setRerunAll(checked === true)} />Run all completed {summary.data?.unit === 'row' ? 'rows' : 'replicates'} again (including iteration-limited)</label>
        <ExecutionRows key={`${summary.data?.scope_key}:${summary.data?.source_row_count}`} experimentId={experimentId} scope={scope} cellId={cellId} summary={summary.data} onSelect={() => {}} actions={row => runsAgainOnlyOnRequest(row.status) && <Checkbox aria-label={`Run replicate ${row.replicate_number} again`} checked={reruns.has(row.slot_id)} disabled={rerunAll || !reruns.has(row.slot_id) && reruns.size >= 100} onCheckedChange={checked => setReruns(current => { const next = new Set(current); if (checked) next.add(row.slot_id); else next.delete(row.slot_id); return next })} />} />
      </div>} />}
  </>
}

// Keep visible attempts current while cancellation winds down, including after
// the cancellation job has finished issuing its requests.
function useStoppingRefresh(experimentId: string, stopping: boolean) {
  const client = useQueryClient()
  useEffect(() => {
    if (!stopping) return
    const refresh = () => { void client.invalidateQueries({ queryKey: executionKeys.root(experimentId) }, { cancelRefetch: false }) }
    refresh()
    const interval = window.setInterval(refresh, 1000)
    return () => window.clearInterval(interval)
  }, [client, experimentId, stopping])
}

function StopRunsButton({
  protocol,
  experimentId,
  runIds,
  all = false,
}: {
  protocol: Protocol | undefined
  experimentId: string
  runIds: Array<string | null | undefined>
  all?: boolean
}) {
  const queryClient = useQueryClient()
  const uniqueRunIds = [...new Set(runIds.filter((id): id is string => !!id))]
  const stopMutation = useMutation({
    mutationFn: () => Promise.all(uniqueRunIds.map((runId) => protocolsApi.cancelRun(protocol!.id, runId))),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: executionKeys.root(experimentId) })
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId, 'runs'] })
      queryClient.invalidateQueries({ queryKey: ['protocols', protocol!.id, 'runs'] })
    },
  })
  const stopping = stopMutation.isPending || stopMutation.isSuccess
  useStoppingRefresh(experimentId, stopping)

  if (!protocol || uniqueRunIds.length === 0) return null
  const label = all || uniqueRunIds.length > 1 ? 'Stop all' : 'Stop'
  return <>
    <Button
      variant="outline"
      size="xs"
      className="h-5 border-destructive/40 px-1.5 text-[0.65rem] text-destructive hover:bg-destructive/10 hover:text-destructive"
      disabled={stopping}
      aria-busy={stopping}
      title={stopping ? 'Cancellation requested. Active work is winding down.' : undefined}
      onClick={() => stopMutation.mutate()}
    >
      {stopping ? <LoaderCircle aria-hidden="true" className="size-3 animate-spin" /> : <Square className="size-3" />} <span role={stopping ? 'status' : undefined}>{stopping ? 'Stopping…' : label}</span>
    </Button>
    {stopMutation.error && <p role="alert" className="text-xs text-destructive">{stopMutation.error.message}</p>}
  </>
}

// A deliberate one-replicate run is different from the batch's resume
// behavior: selecting Run here means run this exact replicate, even if it
// already has a result. The confirmation makes that cost-bearing choice
// explicit before the request reaches the executor.
function RunReplicateButton({
  protocol,
  experimentId,
  replicateLabel,
  replicateNumber,
  hasCompletedRun,
  truncated = false,
  activeRunId,
  regenerationRequired,
  unboundFactors,
  bindingDiscrepancies,
  row,
}: {
  protocol: Protocol | undefined
  experimentId: string
  replicateLabel: string
  replicateNumber: number
  hasCompletedRun: boolean
  // This replicate's last attempt ran out of iterations -- worth saying before
  // a re-run at the unchanged cap repeats it. See RunAllCellsButton's own.
  truncated?: boolean
  activeRunId: string | null
  regenerationRequired: boolean
  unboundFactors: string[]
  bindingDiscrepancies: FactorBindingDiscrepancy[]
  row?: ExecutionSlot
}) {
  const queryClient = useQueryClient()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [confirmedId, setConfirmedId] = useState<string>()
  const preview = useBatchPreview(experimentId,
    { protocol_id: protocol?.id, protocol_revision_id: protocol?.published_revision_id ?? undefined },
    { replicate_ids: row ? [row.replicate_id] : undefined,
      row_indices: row?.row_index != null ? [row.row_index] : undefined,
      rerun_slot_ids: hasCompletedRun && row ? [row.slot_id] : [] }, dialogOpen && !!row)
  const runMutation = useMutation({
    mutationFn: async () => {
      if (row) return experimentsApi.confirmResultJob(experimentId, preview.data!.id)
      await protocolsApi.run(protocol!.id, replicateLabel)
    },
    onSuccess: job => {
      if (job) setConfirmedId(job.id)
      queryClient.invalidateQueries({ queryKey: executionKeys.root(experimentId) })
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId, 'replicates'] })
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId, 'runs'] })
      queryClient.invalidateQueries({ queryKey: ['protocols', protocol!.id, 'runs'] })
      setDialogOpen(false)
    },
  })
  const publishAndRunMutation = useMutation({
    mutationFn: async () => {
      const live = queryClient.getQueryData<{ nodes: Node[]; edges: Edge[] }>(protocolGraphQueryKey(protocol!.id))
      if (live) await protocolsApi.update(protocol!.id, { graph: toPersistedGraph(live.nodes, live.edges) })
      return protocolsApi.publish(protocol!.id)
    },
    onSuccess: (published) => {
      queryClient.invalidateQueries({ queryKey: ['protocols', protocol!.id, 'revisions'] })
      queryClient.setQueryData(protocolForExperimentQueryKey(experimentId), published)
    },
  })
  const runBlocked = !protocol || regenerationRequired || unboundFactors.length > 0 || bindingDiscrepancies.length > 0
  const blockedTitle = regenerationRequired
    ? 'Design changed — review and regenerate before running this replicate.'
    : unboundFactors.length > 0
      ? `Rebind or remove: ${unboundFactors.map(displayFactorName).join(', ')}.`
      : bindingDiscrepancies.length > 0
        ? 'Canvas values and generated factor levels disagree. Resolve the warning in Runs before starting.'
        : undefined
  const errorMessage = runMutation.error instanceof ApiError && typeof runMutation.error.detail === 'string'
    ? runMutation.error.detail
    : runMutation.isError
      ? 'Could not start this replicate.'
      : null
  const actionLabel = hasCompletedRun ? 'Re-run' : 'Run'

  return (
    <>
      <span title={blockedTitle}>
        <ReplicateRunAction
          disabled={runBlocked || !!activeRunId}
          onClick={() => setDialogOpen(true)}
          label={`${actionLabel} replicate ${replicateNumber}`}
          title={activeRunId ? 'This replicate is already running.' : `${actionLabel} replicate`}
        >
          {actionLabel}
        </ReplicateRunAction>
      </span>
      <ResultJobProgress experimentId={experimentId} jobId={confirmedId} />
      {dialogOpen && protocol && (
        <RunConfirmDialog
          scope={{ type: 'replicate', label: `Replicate ${replicateNumber}`, title: `${actionLabel} replicate?` }}
          nodes={protocol.graph.nodes as unknown as Node[]}
          edges={protocol.graph.edges as Edge[]}
          queryClient={queryClient}
          truncationNotice={
            truncated
              ? 'This replicate stopped at the iteration limit and came back unscored. Unless you raise Max iterations on the Reason + Act node first, this run will hit the same limit.'
              : null
          }
          onCancel={() => setDialogOpen(false)}
          onConfirm={() => runMutation.mutate()}
          hasUnpublishedChanges={protocol.has_unpublished_changes}
          publishedRevision={protocol.published_revision}
          protocolId={protocol.id}
          publishedRevisionId={protocol.published_revision_id}
          isPublishing={publishAndRunMutation.isPending}
          publishError={
            publishAndRunMutation.error instanceof ApiError && typeof publishAndRunMutation.error.detail === 'string'
              ? publishAndRunMutation.error.detail
              : publishAndRunMutation.isError
                ? 'Could not publish the latest canvas.'
                : null
          }
          onPublishAndRun={() => publishAndRunMutation.mutate()}
          publishDisabled={publishAndRunMutation.isPending || runMutation.isPending}
          publishLabel={row ? 'Publish & prepare preview' : undefined}
          confirmLabel={`${actionLabel} replicate`}
          confirmDisabled={!!row && (preview.data?.status !== 'awaiting_confirmation' || !preview.data.progress.planned)}
          additionalContent={row && <p className="text-xs">{preview.data?.status === 'awaiting_confirmation' ? `${preview.data.progress.planned ?? 0} run attempts will be queued.` : preview.data?.error ?? preview.error?.message ?? 'Preparing batch preview…'}</p>}
          isConfirming={runMutation.isPending}
          confirmError={errorMessage}
        />
      )}
      {activeRunId && <StopRunsButton key={activeRunId} protocol={protocol} experimentId={experimentId} runIds={[activeRunId]} />}
    </>
  )
}

function allExecutionsFinished(counts: Record<string, number> | undefined, total: number | null | undefined) {
  return !!total && ['completed', 'failed', 'cancelled', 'limit_reached', 'scoring_failed']
    .reduce((finished, status) => finished + (counts?.[status] ?? 0), 0) >= total
}

export function RunsTab({ experimentId, designSpec, protocol, regenerationRequired, unboundFactors, onViewResult, onViewRowResult, onSelectResult }: {
  experimentId: string; designSpec: Experiment['design_spec']; protocol: Protocol | undefined
  regenerationRequired: boolean; unboundFactors: string[]; onViewResult: (label: string) => void
  onViewRowResult?: (id: string) => void; onSelectResult?: (selection: ResultsSelection) => void
}) {
  const discrepancies = factorBindingDiscrepancies(designSpec, protocol?.graph)
  const scope = { protocol_id: protocol?.id, protocol_revision_id: protocol?.published_revision_id ?? undefined }
  // Same query (and cache entry) the browser below already polls.
  const summary = useExecutionSummary(experimentId, scope, !!protocol)
  return <>
    {discrepancies.length > 0 && <div role="alert" className="m-3 flex gap-2 rounded border border-[color:var(--chart-4)]/50 p-3 text-xs"><AlertTriangle className="size-4" /><div><p className="font-medium">Canvas and generated runs disagree</p>{discrepancies.map(issue => <p key={`${issue.nodeId}:${issue.fieldPath}`}>{issue.nodeLabel} · {displayFactorName(issue.factorName)}: {issue.reason}</p>)}</div></div>}
    {/* Publishing resets the version browser below. Keep the batch controller
        outside that reset so its publish-and-run request survives publication. */}
    <div className="flex flex-wrap items-center justify-end gap-2 px-3 pt-3">
      <span className="text-xs text-muted-foreground">Total cells: <span className="font-mono tabular-nums">{summary.data?.cell_count?.toLocaleString() ?? '—'}</span></span>
      <RunAllCellsButton protocol={protocol} experimentId={experimentId}
        label={summary.data?.ready && allExecutionsFinished(summary.data.counts, summary.data.expected ?? summary.data.total) ? 'Re-run all cells' : 'Run all cells'}
        regenerationRequired={regenerationRequired} unboundFactors={unboundFactors} bindingDiscrepancies={discrepancies} />
    </div>
    <ExecutionBrowser key={JSON.stringify(scope)} experimentId={experimentId} scope={scope} mode="runs"
      onSelect={selection => {
        if (onSelectResult) onSelectResult(selection)
        else if (selection.type === 'row') onViewRowResult?.(selection.rowResultId)
        else if (selection.type === 'replicate') onViewResult(selection.replicateLabel)
      }}
      controls={<StopAllButton protocol={protocol} experimentId={experimentId} active={!!summary.data?.has_active} />}
      cellActions={cell => <><RunAllCellsButton protocol={protocol} experimentId={experimentId} cellId={cell.cell_id}
        label={allExecutionsFinished(cell.counts, cell.total) ? 'Re-run cell' : 'Run cell'}
        compact regenerationRequired={regenerationRequired} unboundFactors={unboundFactors} bindingDiscrepancies={discrepancies} /><StopAllButton protocol={protocol} experimentId={experimentId} cellId={cell.cell_id} active={ACTIVE_STATUSES.some(status => (cell.counts?.[status] ?? 0) > 0)} /></>}
      actions={row => <RunReplicateButton row={row} protocol={protocol} experimentId={experimentId} replicateLabel={row.replicate_label} replicateNumber={row.replicate_number}
        hasCompletedRun={runsAgainOnlyOnRequest(row.status)} truncated={row.result.truncated}
        activeRunId={['pending','running','finalizing'].includes(row.status) ? row.run_id : null}
        regenerationRequired={regenerationRequired} unboundFactors={unboundFactors} bindingDiscrepancies={discrepancies} />}
    />
  </>
}

const ACTIVE_STATUSES = ['pending', 'running', 'finalizing']

// Only while something can actually be stopped, like StopRunsButton for a single
// replicate. Once clicked it stays up so the cancellation's progress is visible.
function StopAllButton({ protocol, experimentId, cellId, active }: { protocol?: Protocol; experimentId: string; cellId?: string; active: boolean }) {
  const [jobId, setJobId] = useState<string>()
  const [stopping, setStopping] = useState(false)
  const job = useResultJob(experimentId, jobId)
  const stop = useMutation({ mutationFn: () => experimentsApi.createResultJob(experimentId,
    { protocol_id: protocol?.id, protocol_revision_id: protocol?.published_revision_id ?? undefined },
    { kind: 'cancel', cell_id: cellId, request_key: newRequestKey() }),
    onMutate: () => { setStopping(true); setJobId(undefined) },
    onSuccess: job => setJobId(job.id),
    onError: () => setStopping(false),
  })
  useEffect(() => {
    if (job.data && (['failed', 'cancelled', 'expired'].includes(job.data.status)
      || job.data.status === 'completed' && !active)) setStopping(false)
  }, [job.data, active])
  useStoppingRefresh(experimentId, stopping)
  if (!active && !jobId && !stop.isPending) return null
  return <><Button variant="destructive" size="xs" disabled={!protocol || stopping || !active} aria-busy={stopping} onClick={() => stop.mutate()}>
    {stopping ? <LoaderCircle aria-hidden="true" className="size-3 animate-spin" /> : <Square className="size-3" />}{stopping ? cellId ? 'Stopping cell…' : 'Stopping all…' : cellId ? 'Stop cell' : 'Stop all'}</Button>
    {stopping && <p role="status" className="text-xs text-muted-foreground">Stopping… queued attempts are being cancelled; active work is winding down.</p>}
    <ResultJobProgress experimentId={experimentId} jobId={jobId} />
    {stop.error && <p role="alert" className="text-xs text-destructive">{stop.error.message}</p>}</>
}
