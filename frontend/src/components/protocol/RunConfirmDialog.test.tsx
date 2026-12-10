import { QueryClient } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { protocolRevisionQueryKey } from '@/lib/protocolGraph'
import { RunConfirmDialog } from './RunConfirmDialog'

describe('RunConfirmDialog', () => {
  it('shows the published canvas version in the run summary', () => {
    render(
      <RunConfirmDialog
        scope={{ type: 'replicate', label: 'Replicate 1' }}
        nodes={[]}
        edges={[]}
        queryClient={new QueryClient()}
        publishedRevision={7}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.getByText('Experiment version:')).toBeInTheDocument()
    expect(screen.getByText('Published v7')).toBeInTheDocument()
  })

  it.each([
    { type: 'graph' },
    { type: 'selected-cells', cellCount: 1, replicateCount: 1, pendingReplicateCount: 1, rerunReplicateCount: 0 },
  ] as const)('lists published and draft Memory separately for $type confirmation', (scope) => {
    const queryClient = new QueryClient()
    const agent = { id: 'agent', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Writer' } }
    const memory = { id: 'memory', type: 'memory', position: { x: 0, y: 0 },
      data: { label: 'Published notes', config: { preset: 'summary' } } }
    const edges = [{ id: 'wire', source: 'memory', target: 'agent', targetHandle: 'memory' }]
    queryClient.setQueryData(protocolRevisionQueryKey('protocol', 'revision'), { graph: { nodes: [agent, memory], edges } })
    render(<RunConfirmDialog
      scope={scope}
      nodes={[agent, { ...memory, data: { ...memory.data, label: 'Draft notes' } }]}
      edges={edges}
      queryClient={queryClient}
      protocolId="protocol"
      publishedRevisionId="revision"
      publishedRevision={1}
      hasUnpublishedChanges
      onPublishAndRun={vi.fn()}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
    />)

    expect(screen.getByText('Published Memory:').nextElementSibling).toHaveTextContent('Published notes')
    expect(screen.getByText('Draft Memory:').nextElementSibling).toHaveTextContent('Draft notes')
  })

  it('warns that a re-run will hit the same iteration limit', () => {
    render(
      <RunConfirmDialog
        scope={{ type: 'replicate', label: 'Replicate 1' }}
        nodes={[]}
        edges={[]}
        queryClient={new QueryClient()}
        truncationNotice="This replicate stopped at the iteration limit."
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.getByText('Iteration limit reached last time')).toBeInTheDocument()
  })

  it('names the node whose cap ran out when the caller has the run', () => {
    const pattern = {
      id: 'pattern-1',
      type: 'pattern_reason_act',
      position: { x: 0, y: 0 },
      data: { label: 'Reason + Act', config: { max_iterations: 15, include_scratchpad: false } },
    }
    render(
      <RunConfirmDialog
        scope={{ type: 'graph' }}
        nodes={[pattern, { id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Analyst' } }]}
        edges={[{ id: 'e1', source: 'pattern-1', target: 'agent-1', targetHandle: 'architectural_pattern' }]}
        queryClient={new QueryClient()}
        truncatedCaps={new Map([['pattern-1', 15]])}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.getByText(/The last run stopped at this iteration limit \(15\)/)).toBeInTheDocument()
  })

  it('drops that finding once the cap is above what failed', () => {
    const pattern = {
      id: 'pattern-1',
      type: 'pattern_reason_act',
      position: { x: 0, y: 0 },
      data: { label: 'Reason + Act', config: { max_iterations: 40, include_scratchpad: false } },
    }
    render(
      <RunConfirmDialog
        scope={{ type: 'graph' }}
        nodes={[pattern, { id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Analyst' } }]}
        edges={[{ id: 'e1', source: 'pattern-1', target: 'agent-1', targetHandle: 'architectural_pattern' }]}
        queryClient={new QueryClient()}
        truncatedCaps={new Map([['pattern-1', 15]])}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.queryByText(/stopped at this iteration limit/)).not.toBeInTheDocument()
  })

  it('offers only publish-and-run for a canvas that was never published', () => {
    render(
      <RunConfirmDialog
        scope={{ type: 'replicate', label: 'Replicate 1' }}
        nodes={[]}
        edges={[]}
        queryClient={new QueryClient()}
        publishedRevision={null}
        onPublishAndRun={vi.fn()}
        confirmLabel="Run replicate"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.getByText('Experiment has not been published')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Publish & Run replicate' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /published v/ })).not.toBeInTheDocument()
  })

  it('names the chosen action on both publish choices', () => {
    render(
      <RunConfirmDialog
        scope={{ type: 'replicate', label: 'Replicate 1' }}
        nodes={[]}
        edges={[]}
        queryClient={new QueryClient()}
        hasUnpublishedChanges
        publishedRevision={3}
        onPublishAndRun={vi.fn()}
        confirmLabel="Run all cells"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: 'Run all cells (published v3)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Publish & Run all cells' })).toBeInTheDocument()
  })
})
