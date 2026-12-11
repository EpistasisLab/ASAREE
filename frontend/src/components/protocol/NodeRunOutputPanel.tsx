import { Fragment, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { runsApi } from '@/api/client'
import { nodeRunBadge } from '@/lib/protocolRun'
import { referenceLabel } from '@/lib/promptReferences'
import { cn, hashToChartHue } from '@/lib/utils'
import type { NodeRunState } from '@/types/protocols'
import type { RunStep } from '@/types/runs'
import { TraceActivityIcons } from './TraceActivityIcons'

function toolCallSummary(toolCall: Record<string, unknown> | null): string | null {
  if (!toolCall) return null
  const name = toolCall.tool_name ?? toolCall.name
  return typeof name === 'string' ? `Tool: ${name}` : 'Tool call'
}

function StepRow({ step }: { step: RunStep }) {
  const [expanded, setExpanded] = useState(false)
  const accent = hashToChartHue(step.phase)
  const preview = toolCallSummary(step.tool_call) ?? (typeof step.output === 'string' ? step.output : null)
  const hasError = step.tool_call?.success === false
    || (typeof step.output === 'object' && step.output !== null && 'error' in step.output && step.output.error != null)

  return (
    <div className="rounded-lg border bg-background/50">
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left"
      >
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span
          className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium uppercase tracking-wide"
          style={{ backgroundColor: `color-mix(in oklch, ${accent}, transparent 85%)`, color: accent }}
        >
          {step.phase}
        </span>
        <TraceActivityIcons hasModelCall={!!step.llm_call} hasToolCall={!!step.tool_call} hasError={hasError} />
        {preview && <span className="truncate text-xs text-muted-foreground">{preview}</span>}
      </button>
      {expanded && (
        <div className="space-y-2 border-t px-3 py-2 font-mono text-xs">
          {([
            ['Input', step.input],
            ['Tool call', step.tool_call],
            ['LLM call', step.llm_call],
            ['Output', step.output],
          ] as const).map(
            ([heading, value]) =>
              value != null && (
                <div key={heading}>
                  <p className="mb-1 text-muted-foreground">{heading}</p>
                  <pre className="overflow-x-auto rounded bg-muted p-2 whitespace-pre-wrap">{JSON.stringify(value, null, 2)}</pre>
                </div>
              ),
          )}
        </div>
      )}
    </div>
  )
}

// This trace is shared by the live node inspector and the immutable
// experiment-result inspector. Both surfaces point at the same AgentRun, so
// keeping the fetch and presentation here prevents their views of an agent's
// SRPA loop from drifting apart.
export function RunStepTrace({ runId }: { runId: string }) {
  const [stepsOpen, setStepsOpen] = useState(false)
  const stepsQuery = useQuery({
    queryKey: ['runs', runId, 'steps'],
    queryFn: () => runsApi.getSteps(runId),
    enabled: stepsOpen,
  })
  const steps = stepsQuery.data ?? []
  const iterations = new Map<number, RunStep[]>()
  for (const step of steps) {
    const bucket = iterations.get(step.iteration) ?? []
    bucket.push(step)
    iterations.set(step.iteration, bucket)
  }

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setStepsOpen((open) => !open)}
        className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={stepsOpen}
      >
        {stepsOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        Steps (Sense / Reason / Plan / Act)
      </button>
      {stepsOpen &&
        (stepsQuery.isLoading ? (
          <p className="text-xs text-muted-foreground">Loading steps…</p>
        ) : steps.length === 0 ? (
          <p className="text-xs text-muted-foreground">No step trace recorded for this run.</p>
        ) : (
          <div className="space-y-3">
            {[...iterations.entries()]
              .sort(([a], [b]) => a - b)
              .map(([iteration, iterationSteps]) => (
                <div key={iteration} className="space-y-1.5">
                  <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Iteration {iteration}</p>
                  <div className="space-y-1">
                    {iterationSteps
                      .sort((a, b) => a.sequence - b.sequence)
                      .map((step) => (
                        <StepRow key={step.id} step={step} />
                      ))}
                  </div>
                </div>
              ))}
          </div>
        ))}
    </div>
  )
}

// What this agent was actually given, on a run that already happened.
//
// This is the answer to "did the handoff occur?" -- the question the whole
// design-time preview cannot settle, because a placeholder proves nothing about
// a real run. The stored prompt has the sender's actual output inside it or it
// does not, and that is the end of the argument; nobody needs to echo a token
// through a prompt to find out.
//
// Nothing new is persisted: `_run_agent_node` already passes the assembled
// prompt as the run's `user_input`, so this is a read. Lazy for the same reason
// as the step trace -- most opens only want the output.
//
// Shared by the live node inspector and the immutable result inspector, so the
// two can't drift on what "received" means.
export function ReceivedPromptPanel({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false)
  const runQuery = useQuery({
    queryKey: ['runs', runId],
    queryFn: () => runsApi.get(runId),
    enabled: open,
  })

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        Prompt this agent received
      </button>
      {open &&
        (runQuery.isLoading ? (
          <p className="text-xs text-muted-foreground">Loading prompt…</p>
        ) : runQuery.isError ? (
          <p className="text-xs text-muted-foreground">Could not load the prompt for this run.</p>
        ) : runQuery.data?.input ? (
          // Text, never markdown or HTML: this string
          // contains whatever the upstream model emitted, so it is untrusted
          // input being read verbatim by a human.
          <pre className="max-h-64 overflow-auto rounded border bg-background/70 p-2 font-mono text-[11px] whitespace-pre-wrap break-words">
            {runQuery.data.input}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">No prompt was recorded for this run.</p>
        ))}
    </div>
  )
}

// A reference that resolved to nothing, named.
//
// Not an error: an agent that correctly produced nothing is a legitimate
// result. But the prompt above it just has a gap where that output should be,
// which reads as an agent that was never told anything, and only this says
// otherwise. Shared so the live inspector and the immutable result timeline
// word it identically; both pass names, having resolved ids their own way.
export function UnresolvedReferencesNote({ names }: { names: string[] }) {
  const unique = [...new Set(names)]
  if (unique.length === 0) return null
  return (
    <p className="rounded-lg border border-[color:var(--chart-4)]/40 bg-[color:var(--chart-4)]/5 p-3 text-xs text-[color:var(--chart-4)]">
      This prompt referenced {unique.join(', ')}, which produced no output — so the reference resolved to nothing and
      left a gap in the prompt.
    </p>
  )
}

// The loop ran out of iterations before the agent answered.
//
// Not an error, and not a failure the run itself reports: Motoro keeps
// whatever the last Act produced and still marks the run `completed`, so
// without this the output below looks like a considered answer when it is
// really a tool result the agent never got to write up. Says what to do about
// it, because the fix is one number in the Reason + Act inspector.
export function TruncationNote({ truncation }: { truncation: NodeRunState['truncation'] }) {
  if (!truncation) return null
  const cap = truncation.max_iterations
  return (
    <p className="rounded-lg border border-[color:var(--chart-4)]/40 bg-[color:var(--chart-4)]/5 p-3 text-xs text-[color:var(--chart-4)]">
      This agent was stopped by its iteration limit{cap ? ` of ${cap}` : ''} rather than finishing — the output below is
      whatever its last step returned, not an answer it wrote. Raise <span className="font-mono">Max iterations</span> on
      the Reason + Act node and run it again.
    </p>
  )
}

// What the Output Parser pulled out of the answer above, if one was wired.
//
// Below the output, never in place of it: the free text is what the agent
// wrote, and this is a second, post-hoc reading of it. `font-mono` key=value
// because these are typed values a consumer binds to, not prose.
//
// The caveats are the visible half of "best effort". Motoro's extractor returns
// `(None, caveats)` rather than raising, so a failed extraction is otherwise
// indistinguishable from never having wired a parser -- and the user has no
// other way to find out that the field their next agent references came back
// empty on purpose.
function ExtractedFieldsPanel({
  payload,
  caveats,
}: {
  payload?: Record<string, unknown> | null
  caveats?: string[]
}) {
  const entries = Object.entries(payload ?? {})
  if (entries.length === 0 && !caveats?.length) return null
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">Extracted fields</p>
      {entries.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border bg-muted/30 p-3 font-mono text-xs">
          {entries.map(([key, value]) => (
            <Fragment key={key}>
              <dt className="text-[color:var(--primary)]">{key}</dt>
              <dd className="min-w-0 break-all whitespace-pre-wrap text-muted-foreground">
                {typeof value === 'string' ? value : JSON.stringify(value)}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {caveats?.length ? (
        <ul className="space-y-1 rounded-lg border border-[color:var(--chart-4)]/40 bg-[color:var(--chart-4)]/5 p-3 text-xs text-[color:var(--chart-4)]">
          {caveats.map((caveat) => (
            <li key={caveat}>{caveat}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

// The one piece of ARES's Run Detail page worth reusing here: real
// observability into what an agent actually did (its Sense/Reason/Plan/Act
// loop), not a wholesale port of that page. Zero new backend work --
// Motoro already persists this per-run (RunStep), and ASAREE's own
// GET /runs/{id}/steps already exposes it; this is purely a new frontend
// view over data that already exists. Steps are fetched lazily (only once
// expanded), since most inspector opens just want the final output/error,
// already available from the same polled node_runs blob the canvas badge
// uses -- no separate request needed for that part.
export function NodeRunOutputPanel({
  nodeRun,
  referenceNames = {},
  showReceivedPrompt = true,
  resizableOutput = false,
}: {
  nodeRun: NodeRunState | undefined
  // Node id -> display name, for naming a reference that resolved empty. The
  // live node run records ids; the caller already has the same name table the
  // reference picker uses, so the two surfaces call the same node the same
  // thing. An id with no entry falls back to itself rather than disappearing.
  referenceNames?: Record<string, string>
  // False where the surrounding layout already has a dedicated Input pane (the
  // Agent inspector) -- what an agent was handed is input, and showing it in
  // both columns would say the split means less than it does.
  showReceivedPrompt?: boolean
  // Agent and Sub-Agent inspectors give the final answer its own draggable
  // viewport, matching the resize affordance on their prompt textareas.
  resizableOutput?: boolean
}) {
  const badge = nodeRunBadge(nodeRun?.status, Boolean(nodeRun?.truncation), nodeRun?.bypassed)
  const unresolved = nodeRun?.unresolved_references ?? []

  if (!nodeRun) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        This node hasn't run yet -- click Run on the canvas to see its output here.
      </p>
    )
  }

  // Critic Gate only -- `approved` only exists at all on a gate's own
  // NodeRunState (see the type comment), so its presence (even as `null`)
  // is what distinguishes a gate's run from a plain agent's.
  const isGateRun = nodeRun.approved !== undefined

  return (
    <div className="space-y-4">
      {badge && (
        <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${badge.className}`}>{badge.label}</span>
      )}

      {isGateRun && (
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Verdict</p>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {nodeRun.approved === true && <span className="font-medium text-[color:var(--chart-3)]">Approved</span>}
            {nodeRun.approved === false && <span className="font-medium text-destructive">Rejected</span>}
            {nodeRun.approved == null && nodeRun.forced && (
              <span className="font-medium text-[color:var(--chart-4)]">Forced accept -- revisions exhausted</span>
            )}
            {nodeRun.approved == null && !nodeRun.forced && (
              <span className="font-medium text-muted-foreground">Gate disabled -- passed through, no review</span>
            )}
            {typeof nodeRun.revisions_used === 'number' && (
              <span className="text-muted-foreground">
                {nodeRun.revisions_used} revision{nodeRun.revisions_used === 1 ? '' : 's'}
              </span>
            )}
          </div>
          {nodeRun.feedback && (
            <p className="rounded-lg border bg-muted/30 p-3 text-sm whitespace-pre-wrap">{nodeRun.feedback}</p>
          )}
        </div>
      )}

      {/* Received before produced, so the panel reads as the handoff it was. */}
      {showReceivedPrompt && nodeRun.run_id && <ReceivedPromptPanel runId={nodeRun.run_id} />}
      {showReceivedPrompt && (
        <UnresolvedReferencesNote names={unresolved.map((ref) => referenceLabel(ref, referenceNames))} />
      )}

      <TruncationNote truncation={nodeRun.truncation} />

      {nodeRun.error ? (
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Error</p>
          <p className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm whitespace-pre-wrap text-destructive">
            {nodeRun.error}
          </p>
        </div>
      ) : nodeRun.output_text ? (
        <div className="space-y-1.5">
          {/* For a gate this is the upstream worker's approved output passed
              through, not text the critic itself wrote -- the Verdict block
              above is the critic's own contribution. */}
          <p className="text-sm font-medium">{isGateRun ? 'Passed-through output' : 'Output'}</p>
          <p
            className={cn(
              'overflow-auto rounded-lg border bg-muted/30 p-3 text-sm whitespace-pre-wrap',
              resizableOutput ? 'h-64 min-h-24 resize-y' : 'max-h-64',
            )}
            title={resizableOutput ? 'Drag the lower-right corner to resize the output' : undefined}
          >
            {nodeRun.output_text}
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No output yet.</p>
      )}

      <ExtractedFieldsPanel payload={nodeRun.payload} caveats={nodeRun.caveats} />

      {nodeRun.run_id && <RunStepTrace runId={nodeRun.run_id} />}
    </div>
  )
}
