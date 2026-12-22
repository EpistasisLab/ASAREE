import type { Edge, Node } from '@xyflow/react'
import { CONNECTOR_HANDLES } from '@/lib/coordinationStrategy'
import { reconcileFactorBaselines } from '@/lib/factorBindings'
import { toPersistedGraph } from '@/lib/protocolGraph'
import type { DesignFactor } from '@/types/experiments'
import { PATTERN_NODE_TYPES } from './connectionValidation'
import { withoutFactor, type NodesUpdate } from './factorNodeUpdates'

export type EdgesUpdate = (edges: Edge[]) => Edge[]

// Other Agents are never offered for deletion alongside a node: each brings its
// own connectors, and removing one is a decision of its own.
const AGENT_NODE_TYPES = new Set(['agent', 'sub_agent'])

const bindingsOf = (node: Node) => (node.data.factor_bindings ?? {}) as Record<string, string>
const labelOf = (node: Node | undefined) => String((node?.data as { label?: unknown } | undefined)?.label || 'Untitled node')

export interface SharedNode {
  node: Node
  alsoUsedBy: string[]
}

// What a deletion takes with it, one hop out: the connector nodes plugged into
// the nodes being deleted.
// - required: cannot exist without them (an Agent's execution pattern).
// - optional: connected to nothing else, so the user may remove them too.
// - shared: still connected elsewhere; shown for context, never removed.
export interface RelatedNodes {
  required: Node[]
  optional: Node[]
  shared: SharedNode[]
}

export function relatedNodes(nodes: Node[], edges: Edge[], deletingIds: ReadonlySet<string>): RelatedNodes {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const candidateIds: string[] = []
  for (const edge of edges) {
    if (!deletingIds.has(edge.target) || deletingIds.has(edge.source) || !CONNECTOR_HANDLES.has(edge.targetHandle ?? '')) continue
    const source = byId.get(edge.source)
    if (!source || AGENT_NODE_TYPES.has(source.type ?? '') || candidateIds.includes(source.id)) continue
    candidateIds.push(source.id)
  }

  const related: RelatedNodes = { required: [], optional: [], shared: [] }
  for (const id of candidateIds) {
    const node = byId.get(id)!
    const elsewhere = [...new Set(edges
      .filter((edge) => edge.source === id || edge.target === id)
      .map((edge) => (edge.source === id ? edge.target : edge.source))
      .filter((other) => !deletingIds.has(other)))]
    if (elsewhere.length) related.shared.push({ node, alsoUsedBy: elsewhere.map((other) => labelOf(byId.get(other))) })
    else if (PATTERN_NODE_TYPES.includes(node.type ?? '')) related.required.push(node)
    else related.optional.push(node)
  }
  return related
}

// Declared factors whose last binding is on a node being removed. Factors still
// bound on a remaining node stay; they are not the deletion's to remove.
export function orphanedFactorNames(nodes: Node[], removedIds: ReadonlySet<string>, declared: DesignFactor[]): string[] {
  const declaredNames = new Set(declared.map((factor) => factor.name))
  const remaining = new Set(nodes.filter((node) => !removedIds.has(node.id)).flatMap((node) => Object.values(bindingsOf(node))))
  const orphaned: string[] = []
  for (const node of nodes) {
    if (!removedIds.has(node.id)) continue
    for (const name of Object.values(bindingsOf(node))) {
      if (declaredNames.has(name) && !remaining.has(name) && !orphaned.includes(name)) orphaned.push(name)
    }
  }
  return orphaned
}

// The canvas half of a deletion. Removed factors are detached first, while the
// nodes they switched on and off are still connected to their owner, so those
// that stay go back to enabled -- the same as removing the factor from its
// dialog.
export function graphWithoutNodes(removedIds: ReadonlySet<string>, factorNames: string[], edgesBefore: Edge[]): { nodes: NodesUpdate; edges: EdgesUpdate } {
  return {
    nodes: (nodes) => factorNames
      .reduce((current, name) => withoutFactor(name, edgesBefore)(current), nodes)
      .filter((node) => !removedIds.has(node.id)),
    edges: (edges) => edges.filter((edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target)),
  }
}

// The design half: removed factors go, and the factors that pick from connected
// nodes (tool, skill, persona selections...) lose the levels for nodes that are
// gone -- written in the same save, instead of by the canvas's background level
// update afterwards.
export function factorsAfterDeletion(declared: DesignFactor[], factorNames: string[], nodesAfter: Node[], edgesAfter: Edge[]): DesignFactor[] {
  const kept = declared.filter((factor) => !factorNames.includes(factor.name))
  return reconcileFactorBaselines({ factors: kept }, toPersistedGraph(nodesAfter, edgesAfter))
}

// Selection factors that lose levels because a node they pick from is going.
export function factorsLosingLevels(before: DesignFactor[], after: DesignFactor[]): { name: string; lost: number }[] {
  return after.flatMap((factor) => {
    const previous = before.find((candidate) => candidate.name === factor.name)
    const lost = previous ? previous.levels.length - factor.levels.length : 0
    return lost > 0 ? [{ name: factor.name, lost }] : []
  })
}

// Everything needed to put a deletion back: the nodes and edges as they were,
// the factors it removed (with their place in the design), and the factors it
// rewrote, both before and as rewritten -- a rewritten factor the user has
// since changed is theirs, not the deletion's.
export interface DeletionRecord {
  nodes: Node[]
  edges: Edge[]
  removedFactors: { factor: DesignFactor; index: number }[]
  rewrittenFactors: { before: DesignFactor; after: DesignFactor }[]
}

export function deletionRecord(nodes: Node[], edges: Edge[], removedIds: ReadonlySet<string>, declaredBefore: DesignFactor[], declaredAfter: DesignFactor[]): DeletionRecord {
  const afterByName = new Map(declaredAfter.map((factor) => [factor.name, factor]))
  return {
    nodes: nodes.filter((node) => removedIds.has(node.id)),
    edges: edges.filter((edge) => removedIds.has(edge.source) || removedIds.has(edge.target)),
    removedFactors: declaredBefore.flatMap((factor, index) => (afterByName.has(factor.name) ? [] : [{ factor, index }])),
    rewrittenFactors: declaredBefore.flatMap((before) => {
      const after = afterByName.get(before.name)
      return after && JSON.stringify(after) !== JSON.stringify(before) ? [{ before, after }] : []
    }),
  }
}

// Names for the datasets a canvas runs against, from its Dataset nodes and
// the levels of its dataset factors.
export function datasetNamesById(nodes: Node[], factors: DesignFactor[]): Map<string, string> {
  const names = new Map<string, string>()
  const add = (value: unknown) => {
    const { dataset_id: id, dataset_name: name } = (value ?? {}) as { dataset_id?: unknown; dataset_name?: unknown }
    if (typeof id === 'string' && typeof name === 'string' && name && !names.has(id)) names.set(id, name)
  }
  for (const node of nodes) if (node.type === 'dataset') add(node.data.config)
  for (const factor of factors) if (factor.level_type === 'dataset_config') factor.levels.forEach(add)
  return names
}
