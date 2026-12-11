import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import { runAttemptCount, summarizeRun, summarizeRunMemory } from './runSummary'

const nodes = [
  { id: 'agent-a', type: 'agent', data: { label: 'Writer' } },
  { id: 'agent-b', type: 'agent', data: { label: 'Reviewer' } },
  { id: 'tool-a', type: 'mcp_tool', data: { label: 'Scores', config: { server_id: 'server-1', server_name: 'Quality server', tool_names: ['score'], enabled: true } } },
] as unknown as Node[]

const edges = [
  { id: 'tool-agent-a', source: 'tool-a', target: 'agent-a', targetHandle: 'tool' },
] as Edge[]

describe('run summary', () => {
  it('reports connected execution resources and the selected replicate count', () => {
    const scope = { type: 'selected-cells', cellCount: 2, replicateCount: 8, pendingReplicateCount: 3, rerunReplicateCount: 2 } as const
    const summary = summarizeRun(nodes, edges, scope)

    expect(runAttemptCount(scope)).toBe(5)
    expect(summary.toolServers).toEqual(['Quality server'])
  })

  it('only includes resources attached to a node-scoped run', () => {
    const summary = summarizeRun(nodes, edges, { type: 'node', nodeId: 'agent-b', label: 'Reviewer' })
    expect(summary.toolServers).toEqual([])
  })

  it('lists connected configured Memory once and accounts for preview and cell toggles', () => {
    const memoryNodes: Node[] = [
      { id: 'shared', type: 'memory', position: { x: 0, y: 0 }, data: { label: 'Shared notes', config: { preset: 'summary' } } },
      { id: 'toggle', type: 'memory', position: { x: 0, y: 0 }, data: {
        label: 'Optional notes', config: { preset: 'short_summary', enabled: false }, factor_bindings: { 'config.enabled': 'Toggle' },
      } },
      { id: 'unwired', type: 'memory', position: { x: 0, y: 0 }, data: { label: 'Unwired notes', config: { preset: 'summary' } } },
      { id: 'legacy', type: 'memory', position: { x: 0, y: 0 }, data: { label: 'Unconfigured notes', config: {} } },
    ]
    const graphNodes = [...nodes, ...memoryNodes]
    const graphEdges: Edge[] = [
      { id: 'sa', source: 'shared', target: 'agent-a', targetHandle: 'memory' },
      { id: 'sb', source: 'shared', target: 'agent-b', targetHandle: 'memory' },
      { id: 'ta', source: 'toggle', target: 'agent-a', targetHandle: 'memory' },
      { id: 'la', source: 'legacy', target: 'agent-a', targetHandle: 'memory' },
    ]
    expect(summarizeRunMemory(graphNodes, graphEdges, { type: 'graph' })).toEqual(['Shared notes'])
    expect(summarizeRunMemory(graphNodes, graphEdges, { type: 'graph' }, { Toggle: true })).toEqual(['Shared notes', 'Optional notes'])
    expect(summarizeRunMemory(graphNodes, graphEdges, { type: 'replicate', label: 'Replicate 1' })).toEqual(['Shared notes', 'Optional notes (varies by cell)'])
    expect(summarizeRunMemory(graphNodes, graphEdges, { type: 'node', nodeId: 'agent-b', label: 'Reviewer' }, { Toggle: true })).toEqual(['Shared notes'])
  })
})
