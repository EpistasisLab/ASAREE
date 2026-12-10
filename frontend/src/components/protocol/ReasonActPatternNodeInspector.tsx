import { Repeat2, Split, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { nodeAccent } from '@/lib/nodeAccent'
import { isUnderIterated } from '@/lib/reasonActIterations'
import { observationFormatLabels, observationFormats } from '@/lib/reasonActSettings'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { NodeInspectorDialog } from './NodeInspectorDialog'
import type { ReasonActPatternConfig, ReasonActPatternNodeData, ProtocolNode } from '@/types/protocols'

const ACCENT = nodeAccent('pattern_reason_act')

// Fields mirror Motoro's own ReasonActPattern.configuration_schema
// (engine/patterns/builtin/reason_act.py) exactly, and ARE wired to a real
// run: protocol_execution.py's _resolve_pattern_config reads this wired
// pattern node's own (already factor-patched) data.config into a real
// Motoro PatternConfig, passed straight into create_agent/update_agent
// -- editing max_iterations/observation_format/etc. here changes execution.
// Each field is also factor-bindable, so varying e.g. max_iterations across
// cells works the same way any other field-level binding does.
// No Delete button in the header -- an agent's execution pattern must
// never go to zero (see ProtocolCanvas.tsx's nonDeletablePatternNodeIds),
// so this node is only ever removed by swapping it for a different one
// (the node's own canvas hover toolbar), never a bare delete.
export function ReasonActPatternNodeInspector({
  node,
  suggestedIterations,
  truncatedAt,
  onChange,
  onClose,
}: {
  node: (ProtocolNode & { data: ReasonActPatternNodeData }) | null
  // What the driven agent's wiring implies (lib/reasonActIterations.ts), or
  // null when this pattern drives no agent yet.
  suggestedIterations: number | null
  // The cap the last run actually died at, when it did -- evidence rather than
  // estimate, so the hint below cites it instead of the wiring.
  truncatedAt: number | null
  onChange: (nodeId: string, data: ReasonActPatternNodeData) => void
  onClose: () => void
}) {
  // Shown instead of closing outright when a required field (see
  // ReasonActPatternNode.tsx's matching warning-triangle check) is still
  // empty -- lets the user close anyway rather than trapping them in the
  // inspector, but makes sure they saw it first.
  const [pendingCloseWarning, setPendingCloseWarning] = useState(false)

  if (!node) return null
  const data = node.data
  const config = data.config

  // Only ever offered as a raise. Going below what the wiring needs truncates
  // the run into a payload of nulls that still reports as completed, while
  // going above it costs nothing -- the loop stops when the agent answers --
  // so there is no symmetric "you set this too high" to warn about.
  const underIterated = isUnderIterated(config.max_iterations, suggestedIterations)

  const missingFields: string[] = []
  if (config.max_iterations == null) missingFields.push('Max iterations')
  const recentTurnsEnabled = config.include_scratchpad ?? true
  if (recentTurnsEnabled && config.scratchpad_window == null) missingFields.push('Recent turns')

  function requestClose() {
    if (missingFields.length > 0) {
      setPendingCloseWarning(true)
      return
    }
    onClose()
  }

  function patchConfig(patch: Partial<ReasonActPatternConfig>) {
    onChange(node!.id, { ...data, config: { ...config, ...patch } })
  }

  return (
    <NodeInspectorDialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose()
      }}
      accent={ACCENT}
      title={
        <>
          <Repeat2 className="size-5" style={{ color: ACCENT }} />
          <DialogTitle className="text-lg font-semibold">{data.label || 'Reason + Act'}</DialogTitle>
        </>
      }
      onClose={requestClose}
    >
      <div className="rounded-lg border px-3 py-2"><p className="text-xs text-muted-foreground"><span className="font-medium text-chart-2">Make factor</span> has moved to the node toolbar. Hover over the Pattern node and click the <Split className="inline size-3 align-text-bottom text-chart-2" aria-hidden="true" /> icon. <span className="ml-4 inline-flex flex-col gap-1 align-middle"><span className="text-[10px]">Toolbar preview</span><span role="img" aria-label="Node toolbar preview: swap pattern and Make factor (the branching icon on the right)" className="inline-flex items-center gap-3"><RefreshCw className="size-3" /><Split className="size-3 text-chart-2" /></span></span></p></div>
      <div className="grid grid-cols-1 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="reason-act-max-iterations" className="flex items-center gap-1.5">
            Max iterations
          </Label>
          <Input
            id="reason-act-max-iterations"
            type="number"
            min="1"
            value={config.max_iterations ?? ''}
            onChange={(e) => patchConfig({ max_iterations: e.target.value === '' ? null : Number(e.target.value) })}
          />
          {underIterated && (
            <p className="text-xs text-[color:var(--chart-4)]">
              {truncatedAt != null
                ? `The last run stopped at ${truncatedAt} with its answer unwritten, so at least ${suggestedIterations} — `
                : `This agent's wiring suggests at least ${suggestedIterations} — `}
              each tool call costs an iteration, and a run that hits the cap stops mid-work.{' '}
              <button
                type="button"
                className="underline underline-offset-2 hover:no-underline"
                onClick={() => patchConfig({ max_iterations: suggestedIterations })}
              >
                Use {suggestedIterations}
              </button>
            </p>
          )}
        </div>
      </div>

      <section aria-labelledby="reason-act-recent-turns-label" className="space-y-3 rounded-lg border px-3 py-3">
        <div className="space-y-1.5">
          <Label id="reason-act-recent-turns-label" htmlFor="reason-act-scratchpad-window">Recent turns</Label>
          <p id="reason-act-recent-turns-description" className="text-xs text-muted-foreground">
            {recentTurnsEnabled ? 'How many of the Agent’s latest turns and tool results stay visible to the model.' : 'Recent turns are off. Turn them on in Advanced to keep prior tool results available.'}
          </p>
          {recentTurnsEnabled && <Input
            id="reason-act-scratchpad-window"
            aria-describedby="reason-act-recent-turns-description"
            type="number"
            min="1"
            value={config.scratchpad_window ?? ''}
            onChange={(e) => patchConfig({ scratchpad_window: e.target.value === '' ? null : Number(e.target.value) })}
          />}
        </div>
        <details className="border-t pt-2">
          <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
          <div className="mt-3 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <Label htmlFor="reason-act-scratchpad">Keep recent turns</Label>
                <p id="reason-act-keep-turns-description" className="text-xs text-muted-foreground">
                  Memory requires recent turns. Turning them off removes earlier tool results from later model calls and can cause repeated calls.
                </p>
              </div>
              <Switch
                id="reason-act-scratchpad"
                aria-describedby="reason-act-keep-turns-description"
                checked={recentTurnsEnabled}
                onCheckedChange={(checked) => patchConfig({ include_scratchpad: checked })}
              />
            </div>
            <div className="space-y-1.5">
              <Label id="reason-act-tool-result-detail">Tool result detail</Label>
              <Select value={config.observation_format ?? 'raw'} onValueChange={(value) => {
                if (value) patchConfig({ observation_format: value })
              }}>
                <SelectTrigger aria-labelledby="reason-act-tool-result-detail" className="w-full">
                  <SelectValue>{(value: ReasonActPatternConfig['observation_format']) => observationFormatLabels[value]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {observationFormats.map((format) => (
                    <SelectItem key={format} value={format}>{observationFormatLabels[format]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Truncated keeps the beginning of long tool results, up to the server’s character limit.</p>
            </div>
          </div>
        </details>
      </section>

      <Dialog open={pendingCloseWarning} onOpenChange={(open) => !open && setPendingCloseWarning(false)}>
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Required fields are empty</DialogTitle>
            <DialogDescription>
              {missingFields.join(' and ')} {missingFields.length === 1 ? 'is' : 'are'} required for this pattern to run. You can close and fill{' '}
              {missingFields.length === 1 ? 'it' : 'them'} in later, but the node will stay flagged until you do.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingCloseWarning(false)}>
              Go back
            </Button>
            <Button onClick={onClose}>Close anyway</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NodeInspectorDialog>
  )
}
