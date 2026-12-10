import { useState } from 'react'
import { memoryBehaviorLevels } from '@/lib/memoryFactors'
import type { MemoryBehavior, MemoryNodeData, MemoryPreset, ProtocolGraph } from '@/types/protocols'

type Level = MemoryPreset | MemoryBehavior | boolean

export function useMemoryTestSelection(graph: ProtocolGraph | undefined) {
  const [choices, setChoices] = useState<Record<string, Level>>({})
  const connected = new Set(graph?.edges.filter((edge) => edge.targetHandle === 'memory').map((edge) => edge.source))
  const factors = new Map<string, { levels: Level[]; baseline: Level }>()
  for (const node of graph?.nodes ?? []) {
    if (node.type !== 'memory' || !connected.has(node.id)) continue
    const { config, factor_bindings: bindings } = node.data as MemoryNodeData
    if (!config?.preset) continue
    const toggle = bindings?.['config.enabled']
    const preset = bindings?.['config.preset']
    const behavior = bindings?.['config.behavior']
    if (toggle) factors.set(toggle, { levels: [false, true], baseline: config.enabled ?? true })
    if (preset) factors.set(preset, { levels: ['short_summary', 'summary'], baseline: config.preset })
    if (behavior && config.behavior) factors.set(behavior, { levels: memoryBehaviorLevels, baseline: config.behavior })
  }
  const selections = Object.fromEntries([...factors].map(([name, factor]) => [
    name, factor.levels.includes(choices[name]) ? choices[name] : factor.baseline,
  ]))
  return {
    factors, selections,
    options: factors.size ? { memory_selections: selections } : {},
    setChoice: (name: string, level: Level) => setChoices((current) => ({ ...current, [name]: level })),
  }
}
