import { BrainCircuit } from 'lucide-react'
import { nodeAccent } from '@/lib/nodeAccent'
import { memoryBehaviorLabels, memoryPresetLabels } from '@/lib/memoryFactors'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { EditableNodeTitle } from './EditableNodeTitle'
import { NodeInspectorDialog } from './NodeInspectorDialog'
import type { MemoryNodeData, ProtocolNode } from '@/types/protocols'

const ACCENT = nodeAccent('memory')

export function MemoryNodeInspector({ node, agentLabels, onChange, onDelete, onClose }: {
  node: ProtocolNode & { data: MemoryNodeData }
  agentLabels: string[]
  onChange: (nodeId: string, data: MemoryNodeData) => void
  onDelete: (nodeId: string) => void
  onClose: () => void
}) {
  const { data } = node
  const preset = data.config?.preset
  const bound = !!data.factor_bindings?.['config.preset']
  const behavior = data.factor_bindings?.['config.behavior'] ? data.config?.behavior : undefined
  const scope = agentLabels.length > 1 ? 'Shared by ' + agentLabels.join(', ') : agentLabels.length === 1 ? 'Private to ' + agentLabels[0] : 'Connect Memory to an Agent.'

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
        <p className="text-xs text-muted-foreground">
          {bound ? 'The Memory levels factor sets summary detail.' : !preset ? 'Select a summary preset to configure this Memory node.' : preset === 'short_summary' ? 'Up to 256 tokens for key facts, decisions, and tool outcomes.' : 'Up to 1,024 tokens, with more room for evidence and unresolved work.'}
        </p>
      </div>
    </NodeInspectorDialog>
  )
}
