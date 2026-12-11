import { useQuery } from '@tanstack/react-query'
import { BrainCircuit } from 'lucide-react'
import { ApiError, protocolsApi } from '@/api/client'
import { nodeAccent } from '@/lib/nodeAccent'
import { memoryBehaviorLabels, memoryPresetLabels } from '@/lib/memoryFactors'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { EditableNodeTitle } from './EditableNodeTitle'
import { NodeInspectorDialog } from './NodeInspectorDialog'
import type { MemoryNodeData, ProtocolNode } from '@/types/protocols'

const ACCENT = nodeAccent('memory')

export function MemoryNodeInspector({ node, recipients, onChange, onDelete, onClose }: {
  node: ProtocolNode & { data: MemoryNodeData }
  recipients: { id: string; label: string; recentTurns: string; openSettings?: () => void; settingsLabel?: string }[]
  onChange: (nodeId: string, data: MemoryNodeData) => void
  onDelete: (nodeId: string) => void
  onClose: () => void
}) {
  const { data } = node
  const preset = data.config?.preset
  const bound = !!data.factor_bindings?.['config.preset']
  const limits = useQuery({
    queryKey: ['protocols', 'memory-preset-limits'],
    queryFn: ({ signal }) => protocolsApi.getMemoryPresetLimits(signal),
    enabled: !!preset && !bound,
  })
  const limit = preset ? limits.data?.[preset] : undefined
  const limitText = limit === undefined ? undefined : `Up to ${limit.toLocaleString()} tokens`
  let summaryDescription = 'Select a summary preset to configure this Memory node.'
  if (bound) {
    summaryDescription = 'The Memory levels factor sets summary detail.'
  } else if (preset === 'short_summary') {
    summaryDescription = limitText ? `${limitText} for key facts, decisions, and tool outcomes.` : 'Keeps key facts, decisions, and tool outcomes.'
  } else if (preset === 'summary') {
    summaryDescription = limitText ? `${limitText}, with more room for evidence and unresolved work.` : 'Keeps more detail on evidence and unresolved work.'
  }
  const behavior = data.factor_bindings?.['config.behavior'] ? data.config?.behavior : undefined
  const scope = recipients.length > 1 ? 'Shared memory' : recipients.length === 1 ? 'Private memory' : 'Connect Memory to an Agent.'

  return (
    <NodeInspectorDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      accent={ACCENT}
      title={<>
        <BrainCircuit className="size-5" style={{ color: ACCENT }} />
        <EditableNodeTitle label={data.label} placeholder="Memory" onCommit={(label) => onChange(node.id, { ...data, label })} />
      </>}
      onDelete={() => onDelete(node.id)}
      onClose={onClose}
    >
      <p className="text-xs text-muted-foreground">{scope}</p>
      {recipients.length > 0 && <ul aria-label="Recent turns by Agent" className="space-y-2 rounded-lg border px-3 py-2">
        {recipients.map(({ id, label, recentTurns, openSettings, settingsLabel = 'Reason + Act settings' }) => <li key={id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-xs"><span className="font-medium">{label}</span> · {recentTurns}</span>
          {openSettings && <Button variant="link" size="sm" className="h-auto p-0 text-xs" aria-label={settingsLabel + ' for ' + label} onClick={openSettings}>{settingsLabel}</Button>}
        </li>)}
      </ul>}
      {behavior && <p className="text-xs text-muted-foreground">Default Test Run behavior is {memoryBehaviorLabels[behavior]}.</p>}
      <div className="space-y-2">
        <Label id="memory-summary-detail">Summary detail</Label>
        <div role="group" aria-labelledby="memory-summary-detail" className="flex flex-wrap gap-2">
          {(['short_summary', 'summary'] as const).map((value) => <Button
            key={value}
            size="sm"
            variant={preset === value ? 'default' : 'outline'}
            aria-pressed={preset === value}
            disabled={bound}
            onClick={() => onChange(node.id, { ...data, config: { ...data.config, preset: value } })}
          >{memoryPresetLabels[value]}</Button>)}
        </div>
        <p className="text-xs text-muted-foreground">{summaryDescription}</p>
        {preset && !bound && limit === undefined && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {limits.isFetching ? (
              <span role="status">Loading token limit…</span>
            ) : (
              <>
                <span role="status">Couldn’t load the token limit{limits.error instanceof ApiError ? ` (HTTP ${limits.error.status})` : ''}.</span>
                <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => void limits.refetch()}>Retry</Button>
              </>
            )}
          </div>
        )}
      </div>
    </NodeInspectorDialog>
  )
}
