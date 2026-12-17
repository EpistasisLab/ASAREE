import type { Edge, Node } from '@xyflow/react'
import type { DesignFactor } from '@/types/experiments'
import type { ProtocolEdge, ProtocolNode } from '@/types/protocols'
import { DATASET_FACTOR_PATH } from '@/lib/datasetFactors'
import { graphWithFactorBaseline } from '@/lib/factorBindings'
import { KNOWLEDGE_FACTOR_PATH } from '@/lib/knowledgeFactors'
import { PERSONA_FACTOR_PATH } from '@/lib/personaFactors'
import { SCRIPT_FACTOR_PATH } from '@/lib/scriptFactors'
import { graphWithSharedFactor, type SharedFactorKind } from '@/lib/sharedFactors'
import { SKILL_FACTOR_PATH } from '@/lib/skillFactors'
import { SUB_AGENT_FACTOR_PATH } from '@/lib/subAgentFactors'
import { TOOL_FACTOR_PATH } from '@/lib/toolFactors'
import { MCP_TOOL_NODE_TYPES } from './mcpServerCatalog'
import { PATTERN_FACTOR_PATH } from './patternFactors'

// The canvas half of every factor change, as pure functions of the nodes. They
// are composed and applied only once the server has confirmed the result, so
// nothing here may depend on when it runs.
export type NodesUpdate = (nodes: Node[]) => Node[]

const bindingsOf = (node: Node) => (node.data.factor_bindings ?? {}) as Record<string, string>

export const withBinding = (nodeId: string, fieldPath: string, factorName: string, patch?: (data: Node['data']) => Node['data']): NodesUpdate =>
  (nodes) => nodes.map((node) => node.id === nodeId
    ? { ...node, data: { ...node.data, ...patch?.(node.data), factor_bindings: { ...bindingsOf(node), [fieldPath]: factorName } } }
    : node)

export const withoutBinding = (nodeId: string, fieldPath: string): NodesUpdate =>
  (nodes) => nodes.map((node) => node.id === nodeId
    ? { ...node, data: { ...node.data, factor_bindings: Object.fromEntries(Object.entries(bindingsOf(node)).filter(([path]) => path !== fieldPath)) } }
    : node)

// Legacy nodes omit these; a bound field has to be explicit, and stays in its
// current state rather than taking the factor's first (Disabled) level.
export const keepEnabled = (data: Node['data']) =>
  ({ config: { ...(data.config as object), enabled: (data.config as { enabled?: boolean } | undefined)?.enabled ?? true } })
export const keepActive = (data: Node['data']) => ({ active: data.active ?? true })

export const withRenamedFactor = (oldName: string, newName: string): NodesUpdate =>
  (nodes) => nodes.map((node) => Object.values(bindingsOf(node)).includes(oldName)
    ? { ...node, data: { ...node.data, factor_bindings: Object.fromEntries(Object.entries(bindingsOf(node)).map(([path, name]) => [path, name === oldName ? newName : name])) } }
    : node)

// A non-boolean factor's first level is its canvas baseline: every field it
// controls shows that value.
export const withBaseline = (factorName: string, baseline: unknown): NodesUpdate =>
  (nodes) => graphWithFactorBaseline({ nodes: nodes as unknown as ProtocolNode[], edges: [] }, factorName, baseline).nodes as unknown as Node[]

export const withSharedFactor = (nodeId: string, kind: SharedFactorKind, factor: DesignFactor, edges: Edge[]): NodesUpdate =>
  (nodes) => graphWithSharedFactor({ nodes: nodes as unknown as ProtocolNode[], edges: edges as unknown as ProtocolEdge[] }, nodeId, kind, factor).nodes as unknown as Node[]

// Sweeps every binding by factor NAME: a factor can be bound from more than one
// node or field. Nodes a connector factor was switching on and off go back to
// enabled.
export const withoutFactor = (factorName: string, edges: Edge[]): NodesUpdate => (nds) => {
  const knowledgeIds = new Set(edges.filter((edge) => edge.targetHandle === 'knowledge' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[KNOWLEDGE_FACTOR_PATH] === factorName).map((edge) => edge.source))
  const subAgentIds = new Set(edges.filter((edge) => edge.targetHandle === 'sub_agents' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[SUB_AGENT_FACTOR_PATH] === factorName).map((edge) => edge.source))
  const toolIds = new Set(edges.filter((edge) => edge.targetHandle === 'tool' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[TOOL_FACTOR_PATH] === factorName).map((edge) => edge.source).filter((id) => MCP_TOOL_NODE_TYPES.includes(nds.find((node) => node.id === id)?.type ?? '')))
  const scriptIds = new Set(edges.filter((edge) => edge.targetHandle === 'tool' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[SCRIPT_FACTOR_PATH] === factorName).map((edge) => edge.source).filter((id) => nds.find((node) => node.id === id)?.type === 'script'))
  const skillIds = new Set(edges.filter((edge) => edge.targetHandle === 'skill' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[SKILL_FACTOR_PATH] === factorName).map((edge) => edge.source))
  const personaIds = new Set(edges.filter((edge) => edge.targetHandle === 'persona' && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[PERSONA_FACTOR_PATH] === factorName).map((edge) => edge.source))
  const datasetIds = new Set(edges.filter((edge) => ['dataset', 'resource', 'tool'].includes(edge.targetHandle ?? '') && (nds.find((node) => node.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.[DATASET_FACTOR_PATH] === factorName).map((edge) => edge.source).filter((id) => nds.find((node) => node.id === id)?.type === 'dataset'))
  return nds.map((n) => {
    if (subAgentIds.has(n.id)) return { ...n, data: { ...n.data, active: true } }
    if (scriptIds.has(n.id) || toolIds.has(n.id) || skillIds.has(n.id) || personaIds.has(n.id) || datasetIds.has(n.id) || knowledgeIds.has(n.id)) return { ...n, data: { ...n.data, config: { ...(n.data.config as object), enabled: true } } }
    const bindings = n.data.factor_bindings as Record<string, string> | undefined
    if (!bindings || !Object.values(bindings).includes(factorName)) return n
    const next = Object.fromEntries(Object.entries(bindings).filter(([, name]) => name !== factorName))
    const data: Record<string, unknown> = { ...n.data, factor_bindings: next }
    if (bindings[KNOWLEDGE_FACTOR_PATH] === factorName) {
      delete data.knowledge_selection
      delete data.knowledge_factor_mode
    }
    if (bindings[SUB_AGENT_FACTOR_PATH] === factorName) {
      delete data.sub_agent_selection
      delete data.sub_agent_factor_mode
    }
    if (bindings[TOOL_FACTOR_PATH] === factorName) {
      delete data.tool_selection
      delete data.tool_factor_mode
    }
    if (bindings[SCRIPT_FACTOR_PATH] === factorName) {
      delete data.script_selection
      delete data.script_factor_mode
    }
    if (bindings[SKILL_FACTOR_PATH] === factorName) {
      delete data.skill_selection
      delete data.skill_factor_mode
    }
    if (bindings[PERSONA_FACTOR_PATH] === factorName) {
      delete data.persona_selection
      delete data.persona_factor_mode
    }
    if (bindings[DATASET_FACTOR_PATH] === factorName) {
      delete data.dataset_selection
      delete data.dataset_factor_mode
    }
    if (bindings[PATTERN_FACTOR_PATH] === factorName) delete data.pattern_override
    return { ...n, data }
  })
}
