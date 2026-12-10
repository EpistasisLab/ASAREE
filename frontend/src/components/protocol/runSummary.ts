import type { Edge, Node } from '@xyflow/react'
import { memoryBehaviorFactorPath } from '@/lib/memoryFactors'
import { nodeDisplayNames } from '@/lib/nodeNames'
import type {
  DatasetNodeData,
  ModelNodeData,
  McpToolNodeData,
  MemoryNodeData,
  OkfBundleNodeData,
  OkfDocumentNodeData,
  SkillNodeData,
} from '@/types/protocols'

type MemorySelections = Record<string, boolean | string>

// Plain duplicate of ProtocolCanvas.tsx's own MODEL_NODE_TYPES rather than a
// shared import -- same reasoning as nodeConfigIssues.ts's own comment:
// keeps this module from being coupled to that component's internals.
const MODEL_NODE_TYPES = new Set([
  'model_anthropic',
  'model_openai',
  'model_azure_foundry',
  'model_openrouter',
  'model_local',
])
// Ditto for the MCP-tool family (mcpServerCatalog.ts's MCP_TOOL_NODE_TYPES)
// -- every type in it carries the same config, so a run summary reads the
// server name off any of them identically.
const MCP_TOOL_NODE_TYPES = ['mcp_tool', 'mcp_scikit_learn', 'mcp_client_tool']
// "llm" and "resource" are the pre-rename spellings of "model" and "dataset"
// (see migrateLegacyHandles in ProtocolCanvas.tsx) -- kept here, as in that
// file's CONNECTOR_HANDLES, so this stays a question of "is this a connector
// edge at all" rather than one that silently answers no for a graph that
// hasn't been normalised yet.
const DEPENDENCY_HANDLES = new Set([
  'model',
  'ai',
  'llm',
  'tool',
  'memory',
  'architectural_pattern',
  'skill',
  'dataset',
  'resource',
  'knowledge',
  'output_parser',
])

export type RunScope =
  | { type: 'graph' }
  | { type: 'replicate'; label: string; title?: string }
  | { type: 'all-cells'; cellCount: number; replicateCount: number; pendingReplicateCount: number }
  | {
      type: 'selected-cells'
      cellCount: number
      replicateCount: number
      pendingReplicateCount: number
      rerunReplicateCount: number
      title?: string
    }
  | { type: 'node'; nodeId: string; label: string }

export interface RunSummary {
  agentCount: number
  criticGateCount: number
  datasets: string[]
  models: string[]
  toolServers: string[]
  skills: string[]
  // Bundles and uploaded documents together -- the confirm dialog asks "what
  // knowledge does this run get", and which kind of node supplied it doesn't
  // change the answer.
  knowledgeSources: string[]
}

// Builds a plain-language summary of what a Run click will actually
// execute -- shown in RunConfirmDialog before any real (billable) LLM call
// fires. For scope "graph"/"replicate"/"all-cells" every node on the canvas participates
// (a replicate run is the same graph, just with factor_values substituted); for
// scope "node" (the per-node Play icon) only that node's own directly-wired
// dependencies count, mirroring the one-level connector traversal
// services.protocol_execution's _resolve_model_config/_resolve_tool_config/
// _resolve_dataset_configs do server-side -- kept as a client-side duplicate
// for the same reason nodeConfigIssues.ts already is.
export function summarizeRun(nodes: Node[], edges: Edge[], scope: RunScope): RunSummary {
  const relevantNodes = scope.type === 'node' ? nodesWiredTo(nodes, edges, scope.nodeId) : nodes

  const datasets = uniq(
    relevantNodes
      .filter((n) => n.type === 'dataset')
      .map((n) => (n.data as DatasetNodeData).config?.dataset_name)
      .filter((name): name is string => !!name),
  )
  // Disabled skill nodes are dropped here, matching _resolve_skill_config's
  // own `enabled is False` skip -- an off skill genuinely doesn't reach the
  // run, so listing it would overstate what's about to happen. (Datasets
  // above don't filter the same way: `enabled` there only skips a prompt
  // block, and the dataset stays attached to the experiment either way.)
  const skills = uniq(
    relevantNodes
      .filter((n) => n.type === 'skill')
      .map((n) => (n.data as SkillNodeData).config)
      .filter((config) => config?.enabled ?? true)
      .map((config) => config?.skill_name)
      .filter((name): name is string => !!name),
  )
  // Same `enabled` filter and same reason as skills: off knowledge never
  // reaches the agent's allow-list (_resolve_knowledge_config skips it).
  // Labelled by folder / concept title, not by the generated okf-bundle-<hash>
  // or okf-doc-<hash> server name -- those are what the user recognises.
  const knowledgeSources = uniq(
    relevantNodes
      .filter((n) => n.type === 'okf_bundle' || n.type === 'okf_document')
      .map((n) =>
        n.type === 'okf_bundle'
          ? (() => {
              const config = (n.data as OkfBundleNodeData).config
              return { config, label: config?.bundle_label ?? config?.bundle_path ?? config?.server_name }
            })()
          : (() => {
              const config = (n.data as OkfDocumentNodeData).config
              return { config, label: config?.document_title ?? config?.document_path ?? config?.server_name }
            })(),
      )
      .filter(({ config }) => (config?.enabled ?? true) && !!config?.server_name)
      .map(({ label }) => label)
      .filter((name): name is string => !!name),
  )
  const models = uniq(
    relevantNodes
      .filter((n) => MODEL_NODE_TYPES.has(n.type ?? ''))
      .map((n) => {
        const config = (n.data as ModelNodeData).config
        return config?.model ? `${config.provider}/${config.model}` : null
      })
      .filter((m): m is string => !!m),
  )
  const toolServers = uniq(
    relevantNodes
      .filter((n) => MCP_TOOL_NODE_TYPES.includes(n.type ?? ''))
      .map((n) => (n.data as McpToolNodeData).config)
      .filter((config) => (config?.enabled ?? true) && (config?.tool_names?.length ?? 0) > 0)
      .map((config) => config.server_name)
      .filter((name): name is string => !!name),
  )
  return {
    agentCount: relevantNodes.filter((n) => n.type === 'agent').length,
    // A per-node run never includes a critic gate (only "agent" nodes ever
    // get the per-node Play icon -- see ProtocolCanvas.tsx's canRunAlone).
    criticGateCount: scope.type === 'node' ? 0 : relevantNodes.filter((n) => n.type === 'critic_gate').length,
    datasets,
    models,
    toolServers,
    skills,
    knowledgeSources,
  }
}

export function runAttemptCount(scope: RunScope): number {
  if (scope.type === 'all-cells') return scope.pendingReplicateCount
  if (scope.type === 'selected-cells') return scope.pendingReplicateCount + scope.rerunReplicateCount
  return 1
}

export function summarizeRunMemory(
  nodes: Node[], edges: Edge[], scope: RunScope, selections: MemorySelections = {},
): string[] {
  const usesCellLevels = scope.type === 'replicate' || scope.type === 'all-cells' || scope.type === 'selected-cells'
  const agents = new Set(nodes
    .filter((node) => (node.type === 'agent' || node.type === 'sub_agent') && (scope.type !== 'node' || node.id === scope.nodeId))
    .map((node) => node.id))
  const connected = new Set(edges
    .filter((edge) => edge.targetHandle === 'memory' && agents.has(edge.target))
    .map((edge) => edge.source))
  const memoryNodes = nodes.filter((node) => node.type === 'memory' && connected.has(node.id))
  const names = nodeDisplayNames(memoryNodes)

  return memoryNodes.flatMap((node) => {
    const { config, factor_bindings: bindings } = node.data as MemoryNodeData
    if (!config?.preset) return []
    const name = names.get(node.id) ?? 'Memory'
    const toggle = bindings?.['config.enabled']
    const behavior = bindings?.[memoryBehaviorFactorPath]
    if (usesCellLevels && (toggle || behavior)) return [`${name} (varies by cell)`]
    const behaviorLevel = behavior ? selections[behavior] ?? config.behavior : undefined
    const enabled = behavior
      ? behaviorLevel === 'rolling_summary' || behaviorLevel === 'rolling_summary_and_sharing'
      : (toggle ? selections[toggle] ?? config.enabled : config.enabled) !== false
    return enabled ? [name] : []
  })
}

function nodesWiredTo(nodes: Node[], edges: Edge[], targetId: string): Node[] {
  const ids = new Set([targetId, ...edges.filter((e) => e.target === targetId && DEPENDENCY_HANDLES.has(e.targetHandle ?? '')).map((e) => e.source)])
  return nodes.filter((n) => ids.has(n.id))
}

function uniq(values: string[]): string[] {
  return [...new Set(values)]
}
