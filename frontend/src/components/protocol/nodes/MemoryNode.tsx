import { nodeAccent } from '@/lib/nodeAccent'
import { useReactFlow, type NodeProps } from '@xyflow/react'
import { BrainCircuit } from 'lucide-react'
import type { MemoryNodeData } from '@/types/protocols'
import { boundFactorCount } from '../bindableFields'
import { CircleNode } from './CircleNode'
import { useProtocolCanvasActions } from '../ProtocolCanvasContext'

const ACCENT = nodeAccent('memory')

export function MemoryNode({ id, data, selected }: NodeProps & { data: MemoryNodeData }) {
  const { updateNodeData } = useReactFlow()
  const { requestMemoryFactor, experimentLocked } = useProtocolCanvasActions()
  const behaviorBound = !!data.factor_bindings?.['config.behavior']
  const enabled = behaviorBound ? data.config?.behavior !== 'scratchpad_only' : data.config?.enabled ?? true
  const controlled = behaviorBound || !!data.factor_bindings?.['config.preset']

  return (
    <CircleNode
      id={id}
      selected={selected}
      accent={ACCENT}
      icon={BrainCircuit}
      label={data.label}
      placeholder="Memory"
      handleId="memory"
      dashed={!data.config?.preset}
      factorCount={boundFactorCount(data)}
      onMakeFactor={!experimentLocked && requestMemoryFactor ? () => requestMemoryFactor(id) : undefined}
      dimmed={!enabled}
      isActive={enabled}
      onToggleActive={controlled ? undefined : () => updateNodeData(id, { config: { ...data.config, enabled: !enabled } })}
    />
  )
}
