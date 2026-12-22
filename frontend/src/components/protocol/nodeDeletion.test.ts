import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import type { DesignFactor } from '@/types/experiments'
import {
  datasetNamesById,
  deletionRecord,
  factorsAfterDeletion,
  factorsLosingLevels,
  graphWithoutNodes,
  orphanedFactorNames,
  relatedNodes,
} from './nodeDeletion'

const node = (id: string, type: string, data: Record<string, unknown> = {}): Node =>
  ({ id, type, position: { x: 0, y: 0 }, data: { label: id, ...data } })
const edge = (source: string, target: string, targetHandle?: string): Edge =>
  ({ id: `${source}-${target}`, source, target, targetHandle })

describe('relatedNodes', () => {
  const nodes = [
    node('writer', 'agent'), node('reviewer', 'agent'), node('helper', 'sub_agent'),
    node('own-model', 'model_anthropic'), node('shared-memory', 'memory'),
    node('writer-pattern', 'pattern_reason_act'), node('shared-pattern', 'pattern_reason_act'),
    node('gate', 'critic_gate'),
  ]
  const edges = [
    edge('own-model', 'writer', 'model'),
    edge('shared-memory', 'writer', 'memory'), edge('shared-memory', 'reviewer', 'memory'),
    edge('writer-pattern', 'writer', 'architectural_pattern'),
    edge('helper', 'writer', 'sub_agents'),
    edge('writer', 'gate'),
  ]

  it('sorts one-hop connectors into required, optional and shared, and never offers Agents or main-flow nodes', () => {
    const related = relatedNodes(nodes, edges, new Set(['writer']))
    expect(related.required.map((n) => n.id)).toEqual(['writer-pattern'])
    expect(related.optional.map((n) => n.id)).toEqual(['own-model'])
    expect(related.shared).toEqual([{ node: nodes[4], alsoUsedBy: ['reviewer'] }])
  })

  it('treats a connector shared only among the deleted nodes as theirs, and keeps a pattern another Agent uses', () => {
    const shared = [...edges, edge('shared-pattern', 'writer', 'architectural_pattern'), edge('shared-pattern', 'reviewer', 'architectural_pattern')]
    const related = relatedNodes(nodes, shared, new Set(['writer', 'reviewer']))
    expect(related.optional.map((n) => n.id)).toEqual(['own-model', 'shared-memory'])
    expect(related.required.map((n) => n.id)).toEqual(['writer-pattern', 'shared-pattern'])
    expect(relatedNodes(nodes, shared, new Set(['writer'])).shared.map(({ node }) => node.id)).toEqual(['shared-memory', 'shared-pattern'])
  })
})

describe('orphanedFactorNames', () => {
  it('lists declared factors whose every binding is on a removed node', () => {
    const nodes = [
      node('a', 'memory', { factor_bindings: { 'config.enabled': 'Only A', 'config.preset': 'Shared' } }),
      node('b', 'memory', { factor_bindings: { 'config.preset': 'Shared', 'config.behavior': 'Undeclared' } }),
    ]
    const declared = ['Only A', 'Shared'].map((name) => ({ name, levels: [], level_type: 'boolean' }) as DesignFactor)
    expect(orphanedFactorNames(nodes, new Set(['a']), declared)).toEqual(['Only A'])
    expect(orphanedFactorNames(nodes, new Set(['a', 'b']), declared)).toEqual(['Only A', 'Shared'])
  })
})

describe('deleting from a tool-selection agent', () => {
  const nodes = [
    node('agent', 'agent', { tool_selection: ['a'], factor_bindings: { tool_selection: 'Tools' } }),
    ...['a', 'b'].map((id) => node(id, 'mcp_tool', { config: { server_id: id, tool_names: ['run'], enabled: id === 'a' } })),
  ]
  const edges = ['a', 'b'].map((id) => edge(id, 'agent', 'tool'))
  const tools: DesignFactor = { name: 'Tools', level_type: 'tool_selection', levels: [['b'], ['a']], level_labels: ['Custom B', 'Custom A'] }
  const other: DesignFactor = { name: 'Other', level_type: 'boolean', levels: [true, false] }

  it('re-enables the connectors a removed factor was switching, then drops the nodes and their edges', () => {
    const update = graphWithoutNodes(new Set(['agent']), ['Tools'], edges)
    expect(update.nodes(nodes).map((n) => [n.id, (n.data.config as { enabled: boolean }).enabled])).toEqual([['a', true], ['b', true]])
    expect(update.edges(edges)).toEqual([])
  })

  it('drops the level for a removed tool in the same factor write, keeping the others’ order and labels', () => {
    const update = graphWithoutNodes(new Set(['b']), [], edges)
    const after = factorsAfterDeletion([other, tools], [], update.nodes(nodes), update.edges(edges))
    expect(after).toEqual([other, { ...tools, levels: [['a']], level_labels: ['Custom A'] }])
    expect(factorsLosingLevels([other, tools], after)).toEqual([{ name: 'Tools', lost: 1 }])
  })

  it('records what the deletion removed and rewrote', () => {
    const before = [other, tools]
    const update = graphWithoutNodes(new Set(['agent', 'a']), ['Other'], edges)
    const after = factorsAfterDeletion(before, ['Other'], update.nodes(nodes), update.edges(edges))
    const record = deletionRecord(nodes, edges, new Set(['agent', 'a']), before, after)
    expect(record.nodes.map((n) => n.id)).toEqual(['agent', 'a'])
    expect(record.edges.map((e) => e.id)).toEqual(['a-agent', 'b-agent'])
    expect(record.removedFactors).toEqual([{ factor: other, index: 0 }])
    expect(record.rewrittenFactors).toEqual([])
  })
})

describe('datasetNamesById', () => {
  it('names datasets from Dataset nodes and dataset factor levels', () => {
    const nodes = [node('d', 'dataset', { config: { dataset_id: 'ds-1', dataset_name: 'Questions', enabled: true } })]
    const factor: DesignFactor = { name: 'Data', level_type: 'dataset_config', levels: [{ dataset_id: 'ds-2', dataset_name: 'Answers' }] }
    expect([...datasetNamesById(nodes, [factor])]).toEqual([['ds-1', 'Questions'], ['ds-2', 'Answers']])
  })
})
