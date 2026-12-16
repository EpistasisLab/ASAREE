import type { Edge } from '@xyflow/react'
import type { ProtocolGraph } from '@/types/protocols'

// Old graph spellings and their current names. The editable canvas persists the
// fix on its next autosave; the read-only canvas only applies it for display.
export const LEGACY_MODEL_NODE_TYPES: Record<string, string> = {
  llm_anthropic: 'model_anthropic',
  llm_openai: 'model_openai',
  llm_azure_foundry: 'model_azure_foundry',
  llm_openrouter: 'model_openrouter',
  llm_local: 'model_local',
}

export function migrateLegacyHandles(graph: ProtocolGraph): Edge[] {
  const datasetIds = new Set(graph.nodes.filter((n) => n.type === 'dataset').map((n) => n.id))
  return (graph.edges as Edge[]).map((e) => {
    if (e.targetHandle === 'ai' || e.targetHandle === 'llm' || e.sourceHandle === 'ai' || e.sourceHandle === 'llm') {
      return {
        ...e,
        sourceHandle: e.sourceHandle === 'ai' || e.sourceHandle === 'llm' ? 'model' : e.sourceHandle,
        targetHandle: e.targetHandle === 'ai' || e.targetHandle === 'llm' ? 'model' : e.targetHandle,
      }
    }
    if (e.targetHandle === 'resource' || (e.targetHandle === 'tool' && datasetIds.has(e.source))) {
      return { ...e, sourceHandle: 'dataset', targetHandle: 'dataset' }
    }
    return e
  })
}
