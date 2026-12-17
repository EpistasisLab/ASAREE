import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { experimentsApi } from '@/api/client'
import { METRIC_CATALOG } from '@/lib/metricCatalog'
import type { DesignMetric, MeasurementPlan, MetricRecommendationMetadata } from '@/types/experiments'
import type { ProtocolGraph } from '@/types/protocols'
import { MetricsEditor } from './MetricsEditor'

function renderEditor(graph: ProtocolGraph) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MetricsEditor
        experimentId="experiment-1"
        metrics={[]}
        measurementPlan={null}
        graph={graph}
        onChange={vi.fn()}
      />
    </QueryClientProvider>,
  )
}

describe('built-in metric canvas availability', () => {
  beforeEach(() => {
    vi.spyOn(experimentsApi, 'getMeasurementCapabilities').mockResolvedValue({
      outputs: { 'asaree.runtime': METRIC_CATALOG.map((entry) => entry.key) },
    })
    vi.spyOn(experimentsApi, 'validateMeasurementPlan').mockResolvedValue({ valid: true, issues: [] })
  })

  it('disables critic and tool metrics when the canvas cannot produce them', async () => {
    const user = userEvent.setup()
    const graph = {
      nodes: [
        { id: 'writer', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Writer', active: true, config: {} } },
        { id: 'empty-tools', type: 'mcp_tool', position: { x: 0, y: 0 }, data: { label: 'Empty tools', config: { server_id: 'server-1', tool_names: [], enabled: true } } },
        { id: 'disabled-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Disabled script', config: { code: 'print(1)', enabled: false } } },
      ],
      edges: [
        { id: 'tools-writer', source: 'empty-tools', target: 'writer', targetHandle: 'tool' },
        { id: 'script-writer', source: 'disabled-script', target: 'writer', targetHandle: 'tool' },
      ],
    } as unknown as ProtocolGraph
    renderEditor(graph)

    await user.click(screen.getByRole('button', { name: 'Add metrics' }))
    await waitFor(() => expect(screen.getByText('Built-in metrics loaded.')).toBeInTheDocument())

    for (const name of ['Critic approvals', 'Critic rejections']) {
      const checkbox = screen.getByRole('checkbox', { name: new RegExp(`^${name}`) })
      expect(checkbox).toHaveAttribute('aria-disabled', 'true')
      expect(checkbox).toHaveAccessibleDescription('Add a Critic Gate to the canvas to use this metric.')
    }
    for (const name of ['Tool calls', 'Tool error rate']) {
      const checkbox = screen.getByRole('checkbox', { name: new RegExp(`^${name}`) })
      expect(checkbox).toHaveAttribute('aria-disabled', 'true')
      expect(checkbox).toHaveAccessibleDescription('Connect an enabled, configured tool to an active Agent to use this metric.')
    }
  })

  it('enables critic and tool metrics when valid canvas nodes are present', async () => {
    const user = userEvent.setup()
    const graph = {
      nodes: [
        { id: 'writer', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Writer', active: true, config: {} } },
        { id: 'tools', type: 'mcp_tool', position: { x: 0, y: 0 }, data: { label: 'Tools', config: { server_id: 'server-1', tool_names: ['search'], enabled: true } } },
        { id: 'critic', type: 'critic_gate', position: { x: 0, y: 0 }, data: { label: 'Critic', config: { enabled: true } } },
      ],
      edges: [{ id: 'tools-writer', source: 'tools', target: 'writer', targetHandle: 'tool' }],
    } as unknown as ProtocolGraph
    renderEditor(graph)

    await user.click(screen.getByRole('button', { name: 'Add metrics' }))
    await waitFor(() => expect(screen.getByText('Built-in metrics loaded.')).toBeInTheDocument())

    for (const name of ['Critic approvals', 'Critic rejections', 'Tool calls', 'Tool error rate']) {
      expect(screen.getByRole('checkbox', { name: new RegExp(`^${name}`) })).not.toHaveAttribute('aria-disabled', 'true')
    }
  })

  it('defaults existing experiments to available metrics, preserves opt-outs, and reselects after availability returns', async () => {
    const user = userEvent.setup()
    const costMetric: DesignMetric = {
      id: 'metric-cost',
      catalogKey: 'cost_usd',
      name: 'Cost',
      description: 'Estimated provider cost for the run.',
      kind: 'runtime',
      valueType: 'number',
      direction: 'minimize',
      aggregation: 'sum',
      primary: false,
      unit: 'USD',
    }
    const measurementPlan: MeasurementPlan = {
      metrics: [{ id: costMetric.id!, name: costMetric.name, value_type: 'number', direction: 'minimize', aggregation: 'sum', primary: false }],
      producers: [{ id: 'runtime', producer_id: 'asaree.runtime', kind: 'runtime', outputs: { cost_usd: costMetric.id! }, artifacts: [], config: {} }],
      inputs: [],
    }
    const graphWithTool = {
      nodes: [
        { id: 'writer', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Writer', active: true, config: {} } },
        { id: 'tools', type: 'mcp_tool', position: { x: 0, y: 0 }, data: { label: 'Tools', config: { server_id: 'server-1', tool_names: ['search'], enabled: true } } },
        { id: 'critic', type: 'critic_gate', position: { x: 0, y: 0 }, data: { label: 'Critic', config: {} } },
      ],
      edges: [{ id: 'tools-writer', source: 'tools', target: 'writer', targetHandle: 'tool' }],
    } as unknown as ProtocolGraph
    const saved = vi.fn()

    function Harness() {
      const [graph, setGraph] = useState<ProtocolGraph>(graphWithTool)
      const [metrics, setMetrics] = useState<DesignMetric[]>([costMetric])
      const [plan, setPlan] = useState<MeasurementPlan | null>(measurementPlan)
      const [recommendations, setRecommendations] = useState<MetricRecommendationMetadata | null>(null)
      return <>
        <button type="button" onClick={() => setGraph({ nodes: [], edges: [] } as ProtocolGraph)}>Remove tool node</button>
        <button type="button" onClick={() => setGraph(graphWithTool)}>Restore nodes</button>
        <MetricsEditor
          experimentId="experiment-1"
          metrics={metrics}
          measurementPlan={plan}
          metricRecommendations={recommendations}
          graph={graph}
          onChange={vi.fn()}
          onApplyMetrics={async (nextMetrics, nextPlan, nextRecommendations) => {
            saved(nextMetrics, nextPlan, nextRecommendations)
            setMetrics(nextMetrics)
            setPlan(nextPlan)
            setRecommendations(nextRecommendations ?? null)
          }}
        />
      </>
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)
    await user.click(screen.getByRole('button', { name: 'Manage metrics' }))
    await waitFor(() => expect(screen.getByText('Built-in metrics loaded.')).toBeInTheDocument())

    const saveButton = () => screen.queryByRole('button', { name: 'Save' })
    const toolCalls = screen.getByRole('checkbox', { name: /^Tool calls/ })
    expect(toolCalls).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Critic approvals/ })).toBeChecked()

    // The selection follows the canvas while the dialog is open. That is not
    // the user's edit: it neither saves nor offers to.
    fireEvent.click(screen.getByRole('button', { name: 'Remove tool node', hidden: true }))
    await waitFor(() => expect(toolCalls).toHaveAttribute('aria-disabled', 'true'))
    expect(toolCalls).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Critic approvals/ })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Restore nodes', hidden: true }))
    await waitFor(() => expect(toolCalls).toBeChecked())
    expect(screen.getByRole('checkbox', { name: /^Critic approvals/ })).toBeChecked()
    expect(saveButton()).not.toBeInTheDocument()
    expect(saved).not.toHaveBeenCalled()

    await user.click(toolCalls)
    await user.click(saveButton()!)
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
    const selectedPlan = saved.mock.lastCall?.[1] as MeasurementPlan | undefined
    expect(selectedPlan?.producers[0]?.outputs).toHaveProperty('critic_approvals')
    expect(selectedPlan?.producers[0]?.outputs).not.toHaveProperty('tool_calls')
    expect(saved.mock.lastCall?.[2]).toMatchObject({ intentionally_removed_keys: ['tool_calls'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Manage metrics' }))
    expect(screen.getByRole('checkbox', { name: /^Tool calls/ })).not.toBeChecked()

    // Availability is also reconciled while the dialog is closed.
    await user.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove tool node' }))
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'Restore nodes' }))
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(3))
    await user.click(screen.getByRole('button', { name: 'Manage metrics' }))
    expect(screen.getByRole('checkbox', { name: /^Tool calls/ })).toBeChecked()
  }, 10_000)

  it('restores saved manual opt-outs and leaves unsupported built-ins unchecked', async () => {
    vi.mocked(experimentsApi.getMeasurementCapabilities).mockResolvedValue({
      outputs: { 'asaree.runtime': ['cost_usd', 'duration_seconds'] },
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><MetricsEditor
      experimentId="experiment-1"
      metrics={[]}
      measurementPlan={null}
      metricRecommendations={{ applied_version: 1, dismissed_version: null, intentionally_removed_keys: ['cost_usd'] }}
      graph={{ nodes: [], edges: [] } as ProtocolGraph}
      onChange={vi.fn()}
    /></QueryClientProvider>)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add metrics' }))
    await waitFor(() => expect(screen.getByText('Built-in metrics loaded.')).toBeInTheDocument())
    expect(screen.getByRole('checkbox', { name: /^Cost/ })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Duration/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Total tokens/ })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Total tokens/ })).toHaveAttribute('aria-disabled', 'true')
  })
})
