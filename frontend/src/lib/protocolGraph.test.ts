import { describe, expect, it } from 'vitest'
import { mergeProtocolSaveIntoCache, serializeProtocolGraph } from './protocolGraph'
import { defaultAgentNodeData, type Protocol } from '@/types/protocols'

function protocol(revision: number, graphLabel: string): Protocol {
  return {
    id: 'protocol-1',
    name: 'Protocol',
    description: null,
    experiment_id: 'experiment-1',
    graph: { nodes: [{ id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: defaultAgentNodeData(graphLabel) }], edges: [] },
    published_revision_id: `revision-${revision}`,
    published_revision: revision,
    has_unpublished_changes: false,
    created_at: '',
    updated_at: '',
  }
}

describe('mergeProtocolSaveIntoCache', () => {
  it('does not let a late autosave response downgrade the published canvas version', () => {
    const published = protocol(2, 'new canvas')
    const lateAutosave = { ...protocol(1, 'new canvas'), has_unpublished_changes: true }

    expect(mergeProtocolSaveIntoCache(published, lateAutosave)).toMatchObject({
      published_revision_id: 'revision-2',
      published_revision: 2,
      has_unpublished_changes: false,
    })
  })

  it('preserves published status when a late save differs only in JSON key order', () => {
    const published = protocol(2, 'same canvas')
    const lateSave = { ...protocol(1, 'same canvas'), has_unpublished_changes: true }
    lateSave.graph = JSON.parse(JSON.stringify(lateSave.graph, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value))
    expect(mergeProtocolSaveIntoCache(published, lateSave).has_unpublished_changes).toBe(false)
    lateSave.graph.nodes[0].data.label = 'An actual edit'
    expect(mergeProtocolSaveIntoCache(published, lateSave).has_unpublished_changes).toBe(true)
  })
})

it('keeps authored node and array order significant when comparing graphs', () => {
  const graph = protocol(1, 'First').graph
  graph.nodes.push({ ...graph.nodes[0], id: 'second', data: defaultAgentNodeData('Second') })
  expect(serializeProtocolGraph(graph)).not.toBe(serializeProtocolGraph({ ...graph, nodes: [...graph.nodes].reverse() }))
})

it('preserves dataset input and unrelated metadata through canvas serialization', async () => {
  const { toPersistedGraph } = await import('./protocolGraph')
  const graph = toPersistedGraph([], [{ id: 'edge', source: 'd', target: 'a', targetHandle: 'dataset', data: { directedFlow: false, custom: 'keep', dataset_input: { mode: 'per_row', columns: ['question'] } } }])
  expect(graph.edges[0].data).toEqual({ custom: 'keep', dataset_input: { mode: 'per_row', columns: ['question'] } })
  expect(JSON.parse(JSON.stringify(graph))).toEqual(graph)
})
