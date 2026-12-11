import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, ChevronDown, ChevronRight, ChevronUp, CircleDollarSign, Clock3, X } from 'lucide-react'
import { protocolsApi } from '@/api/client'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { OBSERVATION_LABELS } from '@/lib/measurementPlan'
import { nodeDisplayNames, type NamedNode } from '@/lib/nodeNames'
import { protocolRevisionQueryKey } from '@/lib/protocolGraph'
import { TERMINAL_RUN_STATUSES, nodeRunBadge } from '@/lib/protocolRun'
import type { EvaluationArtifact, MetricObservation } from '@/types/experiments'
import type { ProtocolGraph, SavedMemory, TestRun, TestRunResourceUsage } from '@/types/protocols'
import { ConversationTranscript } from './ConversationTranscript'
import { RunNodeIcon } from './RunNodeIcon'
import { SavedMemoryPanel } from './SavedMemoryPanel'
import { useDraggableOverlay } from './useDraggableOverlay'

function outcomeLabel(run: TestRun): string {
  if (run.status === 'finalizing') return 'Calculating metrics…'
  if (run.status === 'pending') return 'Queued'
  if (run.status === 'running') return 'Running'
  if (run.status === 'completed' && run.observations.some((item) => item.status !== 'measured')) return 'Partially evaluated'
  return { completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', limit_reached: 'Limit reached' }[run.status]
}

function formatDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Unknown'
  if (value < 60) return `${value.toFixed(value < 10 ? 1 : 0)} sec`
  return `${(value / 60).toFixed(1)} min`
}

function formatCost(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Unknown'
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(value)
}

function formatObservationValue(observation: MetricObservation): string {
  if (observation.status !== 'measured') return OBSERVATION_LABELS[observation.status]
  if (typeof observation.value === 'boolean') return observation.value ? 'Yes' : 'No'
  if (typeof observation.value === 'number') return new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(observation.value)
  if (typeof observation.value === 'string') return observation.value
  return JSON.stringify(observation.value)
}

function staleReason(reasons: TestRun['freshness']['reasons']): string {
  if (reasons.includes('canvas') && reasons.includes('measurement_plan')) return 'The canvas and measurement plan have changed since this Test Run.'
  if (reasons.includes('canvas')) return 'The canvas has changed since this Test Run.'
  return 'The measurement plan has changed since this Test Run.'
}

function ResourceGroup({ label, duration_seconds, cost_usd }: TestRunResourceUsage & { label: string }) {
  return (
    <div className="rounded-lg border bg-background/55 p-2.5">
      <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</p>
      <p className="flex items-center gap-1.5 text-xs"><Clock3 className="size-3.5 text-[color:var(--card-accent,var(--primary))]" /> {formatDuration(duration_seconds)}</p>
      <p className="mt-1 flex items-center gap-1.5 text-xs"><CircleDollarSign className="size-3.5 text-[color:var(--card-accent,var(--primary))]" /> {formatCost(cost_usd)}</p>
    </div>
  )
}

function ObservationCard({ observation, artifacts }: { observation: MetricObservation; artifacts: EvaluationArtifact[] }) {
  const isFailed = observation.status === 'failed' || observation.status === 'timed_out'
  const artifactCount = artifacts.filter((artifact) => artifact.producer.binding_id === observation.producer.binding_id).length
  return (
    <article className={`rounded-lg border p-3 ${isFailed ? 'border-destructive/35 bg-destructive/5' : 'bg-background/55'}`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-medium">{observation.metric_name}</p>
          <Badge variant="outline" className={isFailed ? 'mt-1 border-destructive/40 text-destructive' : 'mt-1'}>{OBSERVATION_LABELS[observation.status]}</Badge>
        </div>
        <pre className="max-w-[60%] overflow-auto font-mono text-xs font-semibold whitespace-pre-wrap break-words text-[color:var(--card-accent,var(--primary))]">{formatObservationValue(observation)}</pre>
      </div>
      {observation.error && <p className="mt-2 text-xs text-destructive">{observation.error}</p>}
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">Provenance and diagnostics</summary>
        <pre className="mt-2 max-h-40 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px] whitespace-pre-wrap">{JSON.stringify({ producer: observation.producer, inputs: observation.input_provenance }, null, 2)}</pre>
        {artifactCount > 0 && <p className="mt-2">{artifactCount} linked evaluation {artifactCount === 1 ? 'artifact' : 'artifacts'} shown below.</p>}
      </details>
    </article>
  )
}

const EXECUTABLE_NODE_TYPES = new Set(['agent', 'sub_agent', 'critic_gate', 'tool_step'])

interface TestRunResultsProps {
  run: TestRun
  onClose: () => void
  nodeNames?: Map<string, string>
  nodeTypes?: Map<string, string>
  revisionNodes?: readonly NamedNode[]
  title?: string
  // What kind of run this is (Test Run, node Play, cell run...), shown in the
  // header so two open panels can't be mistaken for the same run.
  kind?: string
}

export function ProtocolTestRunResults(props: Omit<TestRunResultsProps, 'revisionNodes'>) {
  const { run } = props
  const revisionId = run.protocol_revision_id ?? run.tested_published_revision?.id
  const missingConnections = run.memories?.some((memory) => !memory.connected_agent_labels?.length)
  const revision = useQuery({
    queryKey: protocolRevisionQueryKey(run.protocol_id, revisionId),
    queryFn: () => protocolsApi.getRevision(run.protocol_id, revisionId!),
    enabled: !!revisionId && (!run.execution_summary.nodes?.length || !!missingConnections),
  })
  const graph = revision.data?.graph
  const displayRun = graph && missingConnections
    ? { ...run, memories: withMemoryConnections(run.memories ?? [], graph) }
    : run
  return <TestRunResults {...props} run={displayRun} revisionNodes={graph?.nodes} />
}

function withMemoryConnections(memories: SavedMemory[], graph: ProtocolGraph): SavedMemory[] {
  const agentNames = nodeDisplayNames(graph.nodes.filter((node) => node.type === 'agent' || node.type === 'sub_agent'))
  const recipients = new Map<string, Map<string, string>>()
  for (const edge of graph.edges) {
    if (edge.targetHandle !== 'memory') continue
    const name = agentNames.get(edge.target)
    if (!name) continue
    const agents = recipients.get(edge.source) ?? new Map<string, string>()
    agents.set(edge.target, name)
    recipients.set(edge.source, agents)
  }
  return memories.map((memory) => {
    if (memory.connected_agent_labels?.length) return memory
    const agents = recipients.get(memory.node_id)
    return agents ? { ...memory, connected_agent_labels: [...agents.values()] } : memory
  })
}

export function TestRunResults({
  run,
  onClose,
  nodeNames = new Map(),
  nodeTypes = new Map(),
  revisionNodes,
  title = 'Test Run Results',
  kind = 'Test Run',
}: TestRunResultsProps) {
  const [nodeProgressCollapsed, setNodeProgressCollapsed] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const drag = useDraggableOverlay<HTMLDivElement>({ recomputeKey: collapsed })
  const running = !TERMINAL_RUN_STATUSES.has(run.status)
  const reportedNodes = run.execution_summary.nodes ?? []
  const testedNodes = reportedNodes.length > 0 ? reportedNodes.map(({ id, type, label }) => ({
    id, type: type ?? undefined, data: label ? { label } : undefined,
  })) : revisionNodes
  const names = testedNodes ? nodeDisplayNames(testedNodes) : nodeNames
  const types = testedNodes ? new Map(testedNodes.map((node) => [node.id, node.type])) : nodeTypes
  const orderedIds = [...types.keys()]
  const canvasOrder = new Map(orderedIds.map((id, index) => [id, index]))
  const nodeRuns = Object.entries(run.execution_summary.node_runs)
    .flatMap(([id, state]) => {
      const name = names.get(id)
      const type = types.get(id)
      if (!name || name === id || (type ? !EXECUTABLE_NODE_TYPES.has(type) : testedNodes)) return []
      return [{ id, state, type, name }]
    })
    .sort((left, right) => {
      const leftOrder = canvasOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER
      const rightOrder = canvasOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER
      return leftOrder - rightOrder || left.name.localeCompare(right.name)
    })
  const nodeRunGroups = [
    {
      label: 'Agents',
      entries: nodeRuns.filter(({ type }) => !type || type === 'agent' || type === 'sub_agent'),
    },
    { label: 'Tool steps', entries: nodeRuns.filter(({ type }) => type === 'tool_step') },
    { label: 'Critic gates', entries: nodeRuns.filter(({ type }) => type === 'critic_gate') },
  ].filter((group) => group.entries.length > 0)

  return (
    <Card ref={drag.panelRef} style={drag.style} aria-label={title} className="absolute right-3 bottom-3 z-10 max-h-[calc(100%-1.5rem)] w-[min(44rem,calc(100%-1.5rem))] shadow-xl" size="sm">
      <CardHeader
        className={`${collapsed ? '' : 'border-b'} cursor-move touch-none select-none`}
        aria-label={`Move ${title}`}
        {...drag.handleProps}
      >
        <CardTitle className="flex flex-wrap items-center gap-2">
          {title}
          {run.freshness.out_of_date && <Badge className="border-transparent bg-[color:var(--chart-4)]/15 text-[color:var(--chart-4)]">Out of date</Badge>}
        </CardTitle>
        <CardDescription>
          <span className={run.status === 'failed' ? 'text-destructive' : run.status === 'completed' ? 'text-[color:var(--chart-3)]' : 'text-[color:var(--card-accent,var(--primary))]'}>{outcomeLabel(run)}</span>
 · {kind} · <span className="font-mono">{shortRunId(run.id)}</span>
          {run.tested_published_revision && <> · Published revision {run.tested_published_revision.number}</>}
          {' · '}{formatRunTime(run.created_at)}
        </CardDescription>
        <CardAction>
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              aria-label={`${collapsed ? 'Restore' : 'Minimize'} ${title}`}
              aria-expanded={!collapsed}
              title={`${collapsed ? 'Restore' : 'Minimize'} ${title}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => {
                drag.preservePositionOnNextLayout()
                setCollapsed((value) => !value)
              }}
            >
              {collapsed ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
            </Button>
            <Button size="icon" variant="ghost" aria-label={`Close ${title}`} onPointerDown={(event) => event.stopPropagation()} onClick={onClose}><X className="size-4" /></Button>
          </div>
        </CardAction>
      </CardHeader>
      {!collapsed && <CardContent className="min-h-0 space-y-4 overflow-y-auto">
        {run.dataset_row && <p className="break-all font-mono text-xs">Source row {run.dataset_row.row_index + 1} · {run.dataset_row.dataset_id} · {run.dataset_row.raw_sha256}</p>}
        {run.freshness.out_of_date && (
          <div className="flex gap-2 rounded-lg border border-[color:var(--chart-4)]/40 bg-[color:var(--chart-4)]/5 p-3 text-xs text-[color:var(--chart-4)]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" /><div><p className="font-medium">Out of date</p><p>{staleReason(run.freshness.reasons)}</p></div>
          </div>
        )}
        {running && run.status !== 'finalizing' && <p className="text-sm text-muted-foreground">Task execution in progress…</p>}
        {run.status === 'finalizing' && <p className="text-sm text-[color:var(--card-accent,var(--primary))]">Task complete. Calculating metrics…</p>}
        {run.error && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">{run.error}</p>}

        {nodeRuns.length > 0 && (
          <section className="space-y-2" aria-label="Node progress">
            <button
              type="button"
              onClick={() => setNodeProgressCollapsed((collapsed) => !collapsed)}
              className="flex w-full items-center justify-between gap-2 rounded text-left hover:opacity-80"
              aria-expanded={!nodeProgressCollapsed}
            >
              <h3 className="text-sm font-medium">Node progress</h3>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{nodeRuns.length}</span>
                {nodeProgressCollapsed ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              </span>
            </button>
            <div className={nodeProgressCollapsed ? 'hidden' : 'space-y-3'}>
              {nodeRunGroups.map((group) => (
                <div key={group.label} className="space-y-1.5">
                  <h4 className="font-mono text-[10px] font-medium tracking-[0.14em] text-muted-foreground uppercase">{group.label}</h4>
                  {group.entries.map(({ id: nodeId, state: nodeRun, name, type }) => {
                    const badge = nodeRunBadge(nodeRun.status, Boolean(nodeRun.truncation), nodeRun.bypassed)
                    const label = type === 'sub_agent' && nodeRun.status === 'skipped'
                      ? (running ? 'Available' : 'Not invoked')
                      : badge?.label
                    return <details key={nodeId} className="rounded-lg border bg-background/45">
                      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
                        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground [[open]>&]:rotate-90" />
                        <RunNodeIcon type={type ?? 'agent'} />
                        <span className="min-w-0 break-words font-medium">{name}</span>
                        {badge && <Badge className={`ml-auto ${badge.className}`}>{label}</Badge>}
                      </summary>
                      <div className="border-t px-3 py-2 text-xs">{nodeRun.output_text ? <pre className="font-mono whitespace-pre-wrap">{nodeRun.output_text}</pre> : <p className="text-muted-foreground">No output recorded yet.</p>}{nodeRun.error && <p className="mt-2 text-destructive">{nodeRun.error}</p>}</div>
                    </details>
                  })}
                </div>
              ))}
            </div>
          </section>
        )}

        <SavedMemoryPanel key={run.id} memories={run.memories} />
        {run.conversation && <ConversationTranscript conversation={run.conversation} agentNames={names} agentTypes={types} />}
        {run.observations.length > 0 ? (
          <section className="space-y-2"><h3 className="text-sm font-medium">Metric observations</h3><div className="grid gap-2 sm:grid-cols-2">{run.observations.map((item) => <ObservationCard key={item.metric_id} observation={item} artifacts={run.artifacts} />)}</div></section>
        ) : TERMINAL_RUN_STATUSES.has(run.status) ? <p className="text-sm text-muted-foreground">No runtime metrics were declared.</p> : null}

        {run.artifacts.length > 0 && <details className="rounded-lg border bg-background/45"><summary className="cursor-pointer px-3 py-2 text-sm font-medium">Evaluation artifacts</summary><div className="space-y-2 border-t p-3">{run.artifacts.map((artifact) => <div key={`${artifact.artifact_key}-${artifact.attempt_id}`}><p className="text-xs font-medium">{artifact.artifact_key} <span className="font-normal text-muted-foreground">· producer {artifact.producer.binding_id}</span></p><pre className="mt-1 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px] whitespace-pre-wrap">{JSON.stringify(artifact.payload, null, 2)}</pre></div>)}</div></details>}

        <section className="space-y-2"><h3 className="text-sm font-medium">Resources</h3><div className="grid grid-cols-3 gap-2"><ResourceGroup label="Task" {...run.resources.task} /><ResourceGroup label="Evaluation" {...run.resources.evaluation} /><ResourceGroup label="Combined" {...run.resources.total} /></div><p className="text-[11px] text-muted-foreground">Unknown cost means the provider did not report pricing; it is never treated as zero.</p></section>
      </CardContent>}
    </Card>
  )
}

const shortRunId = (id: string) => id.slice(0, 8)

function formatRunTime(createdAt: string) {
  const timestamp = new Date(createdAt)
  return Number.isNaN(timestamp.valueOf()) ? createdAt : timestamp.toLocaleString()
}

// One line naming a run -- kind, short id, start time -- shared by the reopen
// button's tooltip and the panel header so both identify the run identically.
export function describeRun(kind: string, run: { id: string; created_at: string }) {
  return `${kind} · ${shortRunId(run.id)} · ${formatRunTime(run.created_at)}`
}

export function ReopenTestRunResultsButton({ onOpen, refresh, label = 'Test Run Results', detail }: { onOpen: () => void; refresh: () => void; label?: string; detail?: string }) {
  return <Button size="sm" variant="outline" onClick={() => { onOpen(); refresh() }} title={detail ? `${label}: ${detail}\nClick to reopen and refresh` : `Reopen and refresh ${label}`}>{label}</Button>
}
