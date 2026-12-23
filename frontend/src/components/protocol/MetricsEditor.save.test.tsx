import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { experimentsApi } from '@/api/client'
import { METRIC_CATALOG } from '@/lib/metricCatalog'
import type { DesignMetric, MeasurementPlan } from '@/types/experiments'
import type { ProtocolGraph } from '@/types/protocols'
import { MetricsEditor } from './MetricsEditor'

const EMPTY_GRAPH = { nodes: [], edges: [] } as ProtocolGraph

function renderEditor(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

describe('MetricsEditor saving', () => {
  beforeEach(() => {
    vi.spyOn(experimentsApi, 'getMeasurementCapabilities').mockResolvedValue({
      outputs: {
        'asaree.runtime': METRIC_CATALOG.filter((entry) => entry.kind === 'runtime').map((entry) => entry.key),
      },
    })
  })

  it('selects every producible built-in by default and disables contextual metrics without eligible nodes', async () => {
    const user = userEvent.setup()
    renderEditor(<MetricsEditor experimentId="experiment-1" metrics={[]} measurementPlan={null} graph={EMPTY_GRAPH} onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Add metrics' }))
    const dialog = await screen.findByRole('dialog', { name: 'Manage metrics' })
    const contextual = new Set(['tool_calls', 'tool_error_rate', 'critic_approvals', 'critic_rejections', 'critic_invocations', 'critic_rejections_partial', 'critic_rejections_full', 'revision_rounds'])
    for (const entry of METRIC_CATALOG.filter((candidate) => candidate.kind === 'runtime')) {
      const checkbox = within(dialog).getByRole('checkbox', { name: new RegExp(`^${entry.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) })
      if (contextual.has(entry.key)) expect(checkbox).not.toBeChecked()
      else expect(checkbox).toBeChecked()
    }
    expect(within(dialog).getByRole('checkbox', { name: /^Tool calls/ })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('checkbox', { name: /^Tool error rate/ })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('checkbox', { name: /^Critic approvals/ })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('checkbox', { name: /^Critic rejections/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('enables tool metrics when a tool node is on the canvas', async () => {
    const user = userEvent.setup()
    const graph = {
      nodes: [
        { id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Agent', active: true } },
        { id: 'tool-1', type: 'mcp_tool', position: { x: 0, y: 0 }, data: { label: 'Tools', config: { server_id: 'server-1', tool_names: ['search'], enabled: true } } },
      ],
      edges: [{ id: 'tool-agent', source: 'tool-1', target: 'agent-1', targetHandle: 'tool' }],
    } as unknown as ProtocolGraph
    renderEditor(<MetricsEditor experimentId="experiment-1" metrics={[]} measurementPlan={null} graph={graph} onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Add metrics' }))
    const dialog = await screen.findByRole('dialog', { name: 'Manage metrics' })
    expect(within(dialog).getByRole('checkbox', { name: /^Tool calls/ })).not.toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('checkbox', { name: /^Tool error rate/ })).not.toHaveAttribute('aria-disabled', 'true')
  })

  const agentGraph = {
    nodes: [{ id: 'agent', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'Judge' } }],
    edges: [],
  } as unknown as ProtocolGraph

  // Starts with the automatic selection already saved, so every later call is
  // something a test did.
  async function openSettled(apply: (metrics: DesignMetric[], plan: MeasurementPlan | null) => void | Promise<void> = () => undefined) {
    const user = userEvent.setup()
    const saved = vi.fn(apply)
    function Harness() {
      const [metrics, setMetrics] = useState<DesignMetric[]>([])
      const [plan, setPlan] = useState<MeasurementPlan | null>(null)
      return <MetricsEditor
        experimentId="experiment-1"
        metrics={metrics}
        measurementPlan={plan}
        graph={agentGraph}
        onChange={vi.fn()}
        onApplyMetrics={async (nextMetrics, nextPlan) => {
          await saved(nextMetrics, nextPlan)
          setMetrics(nextMetrics)
          setPlan(nextPlan)
        }}
      />
    }
    const view = renderEditor(<Harness />)
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await user.click(await screen.findByRole('button', { name: 'Manage metrics' }))
    await screen.findByRole('dialog', { name: 'Manage metrics' })
    saved.mockClear()
    return { user, saved, ...view }
  }
  const cost = () => screen.getByRole('checkbox', { name: /^Cost/ })
  const button = (name: string) => screen.queryByRole('button', { name })
  async function addCustomMetric(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(button('Create custom metric')!)
    await user.click(screen.getByRole('combobox', { name: 'Metric node' }))
    await user.click(screen.getByRole('option', { name: 'Judge, Agent' }))
    await user.type(screen.getByRole('textbox', { name: 'Metric name' }), name)
    await user.click(button('Add custom metric')!)
  }
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 1000)))

  it('saves only on Save, and offers it only while there are changes', async () => {
    const { user, saved } = await openSettled()
    expect(button('Save')).not.toBeInTheDocument()
    await user.click(cost())
    expect(button('Save')).toBeEnabled()
    await user.click(cost())
    expect(button('Save')).not.toBeInTheDocument()
    await user.click(cost())
    await pause()
    expect(saved).not.toHaveBeenCalled()

    await user.click(button('Save')!)
    await closed()
    expect(saved).toHaveBeenCalledTimes(1)
    await user.click(button('Manage metrics')!)
    expect(cost()).not.toBeChecked()
  })

  it('discards changes on Cancel, or from the close prompt', async () => {
    const { user, saved } = await openSettled()
    await user.click(cost())
    await user.click(button('Cancel')!)
    await closed()
    await user.click(button('Manage metrics')!)
    expect(cost()).toBeChecked()
    await user.click(cost())
    await user.click(button('Close')!)
    expect(await screen.findByRole('dialog', { name: 'Save your changes?' })).toHaveTextContent('unsaved changes to your metrics')
    await user.click(button('Discard changes')!)
    await closed()
    await pause()
    expect(saved).not.toHaveBeenCalled()
  })

  it('keeps the changes when saving fails, and retries', async () => {
    let offline = false
    const { user, saved } = await openSettled(() => { if (offline) throw new Error('Server unavailable') })
    offline = true
    await user.click(cost())
    await user.click(button('Save')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(cost()).not.toBeChecked()
    offline = false
    await user.click(button('Save')!)
    await closed()
    expect(saved).toHaveBeenCalledTimes(2)
  })

  it('adds custom metrics to the draft and saves them together with the rest', async () => {
    const { user, saved } = await openSettled()
    await addCustomMetric(user, 'Quality')
    await addCustomMetric(user, 'Tone')
    await user.click(cost())
    await pause()
    expect(saved).not.toHaveBeenCalled()

    await user.click(button('Delete Tone')!)
    await user.click(button('Delete')!)
    await user.click(button('Save')!)
    await closed()
    expect(saved).toHaveBeenCalledTimes(1)
    const [metrics, plan] = saved.mock.lastCall!
    expect(metrics.filter((metric) => metric.kind === 'custom').map((metric) => metric.name)).toEqual(['Quality'])
    expect(metrics.some((metric) => metric.catalogKey === 'cost_usd')).toBe(false)
    expect(plan!.producers.filter((producer) => producer.producer_id !== 'asaree.runtime')).toHaveLength(1)
  })

  it('keeps a custom metric that was added elsewhere while the dialog was open', async () => {
    const user = userEvent.setup()
    const saved = vi.fn().mockResolvedValue(undefined)
    const custom = (name: string): DesignMetric => ({ id: name, name, kind: 'custom' })
    const ui = (metrics: DesignMetric[]) => <QueryClientProvider client={client}>
      <MetricsEditor experimentId="experiment-1" metrics={metrics} measurementPlan={null} graph={agentGraph} onChange={vi.fn()} onApplyMetrics={saved} />
    </QueryClientProvider>
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender } = render(ui([custom('Mine'), custom('Old')]))
    await user.click(button('Manage metrics')!)
    await screen.findByText('Built-in metrics loaded.')
    await user.click(button('Delete Old')!)
    await user.click(button('Delete')!)
    rerender(ui([custom('Mine'), custom('Old'), custom('From notebook')]))
    await user.click(button('Save')!)
    await closed()
    const names = (saved.mock.calls[0][0] as DesignMetric[]).filter((metric) => metric.kind === 'custom').map((metric) => metric.name)
    expect(names).toEqual(['Mine', 'From notebook'])
  })

  it('waits for an unfinished custom metric before saving', async () => {
    const { user } = await openSettled()
    await user.click(button('Create custom metric')!)
    expect(button('Save')).not.toBeInTheDocument()
    await user.click(screen.getByRole('combobox', { name: 'Metric node' }))
    await user.click(screen.getByRole('option', { name: 'Judge, Agent' }))
    expect(button('Save')).toBeDisabled()
    expect(screen.getByText('Add or cancel the custom metric to continue.')).toBeInTheDocument()
    await user.click(button('Cancel custom metric')!)
    expect(button('Save')).not.toBeInTheDocument()
  })

  it('waits for an automatic selection already being saved', async () => {
    const user = userEvent.setup()
    let finish = () => {}
    const saved = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    renderEditor(<MetricsEditor experimentId="experiment-1" metrics={[]} measurementPlan={null} graph={agentGraph} onChange={vi.fn()} onApplyMetrics={saved} />)
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await user.click(button('Add metrics')!)
    await user.click(cost())
    expect(button('Save')).toBeDisabled()
    await act(async () => finish())
    expect(button('Save')).toBeEnabled()
  })
})
