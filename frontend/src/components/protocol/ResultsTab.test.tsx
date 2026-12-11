import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { experimentsApi } from '@/api/client'
import { executionKeys } from '@/lib/executionQueries'
import type { AttemptDetail, AttemptPage, ExecutionCell, ExecutionSlot, ExecutionSummary } from '@/types/executionResults'
import type { Experiment, MetricObservation } from '@/types/experiments'
import { ResultsInspectorPanel, ResultsTab, type ResultsSelection } from './ResultsTab'
import { ExecutionBrowser, ExecutionRows } from './ExecutionBrowser'

vi.mock('@/api/client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/api/client')>()
  return { ...actual, experimentsApi: { ...actual.experimentsApi,
    getExecutionSummary: vi.fn(), listExecutionCells: vi.fn(), listExecutions: vi.fn(), getExecutionFactorOptions: vi.fn(),
    getCellMetricObservations: vi.fn(),
    getExecutionNodeText: vi.fn(), getExecutionTrace: vi.fn(),
    listExecutionAttempts: vi.fn(), getExecutionAttempt: vi.fn(), getRunResults: vi.fn(), getExecutionCell: vi.fn(), getExecutionNeighbors: vi.fn(), getUsageDistribution: vi.fn(),
  } }
})
vi.mock('./NodeRunOutputPanel', () => ({ ReceivedPromptPanel: () => null, RunStepTrace: () => null, UnresolvedReferencesNote: () => null }))

const experiment = { id: 'experiment', name: 'Measurements', design_spec: { metrics: [] } } as unknown as Experiment
const summary: ExecutionSummary = {
  scope_key: 'scope', unit: 'replicate', ready: true, protocol_id: 'protocol', protocol_revision_id: 'v1', design_revision_id: 'design',
  generation: 1, change_id: 1, refreshing: false, updated_at: '', counts: { completed: 15786 }, total: 15786,
  has_active: false, design_spec: null, metric_types: { duration_seconds: 'number' }, metric_aggregations: { duration_seconds: 'mean' },
  metric_directions: { duration_seconds: 'minimize' }, primary_metric: 'duration_seconds', primary_metric_direction: 'minimize',
}
const cell: ExecutionCell = { cell_id: 'cell-1', cell_number: 1, cell_label: 'model=a', factor_values: { model: 'a' },
  replicate_count: 15786, total: 15786, counts: { completed: 15786 }, metric_values: { duration_seconds: 65 } }
const slot: ExecutionSlot = { slot_id: 'slot-1', cell_id: 'cell-1', cell_label: 'model=a', factor_values: { model: 'a' },
  replicate_id: 'parent-1', replicate_label: 'replicate-1', replicate_number: 1, row_result_id: null, row_index: null,
  dataset_id: null, raw_sha256: null, run_id: 'run-1', status: 'completed', updated_at: '', error: null, result: {}, usage: null }
const detail: AttemptDetail = { run_id: 'run-1', status: 'completed', error: null, started_at: '', completed_at: '',
  protocol_revision_id: 'v1', dataset_row: null, node_runs: {}, node_labels: {},
  usage: { cost_usd: 0.0123, total_tokens: 200, input_tokens: 100, output_tokens: 100, duration_seconds: 65, agent_run_count: 1 },
  attempt_result: { measurement: { observations: [], artifacts: [] } } }

function mount(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>), client }
}
beforeEach(() => {
  vi.mocked(experimentsApi.getUsageDistribution).mockResolvedValue({ metric: 'total_tokens', unit: 'replicate', completed_count: 0,
    count: 0, minimum: null, maximum: null, median: null, p25: null, p75: null, bins: [] })
  vi.mocked(experimentsApi.getExecutionFactorOptions).mockResolvedValue({ factors: { model: ['a', 'b'] }, truncated: false })
  vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue(summary)
  vi.mocked(experimentsApi.listExecutionCells).mockResolvedValue({ items: [cell], next_cursor: null })
  vi.mocked(experimentsApi.listExecutions).mockResolvedValue({ items: [slot], next_cursor: null })
  vi.mocked(experimentsApi.listExecutionAttempts).mockResolvedValue({ slot, items: [{ run_id: 'run-1', status: 'completed',
    created_at: '', completed_at: '', error: null, current: true, result: {}, usage: null }], next_cursor: null })
  vi.mocked(experimentsApi.getExecutionCell).mockResolvedValue(cell)
  vi.mocked(experimentsApi.getExecutionNeighbors).mockResolvedValue({ previous_slot_id: null, next_slot_id: null })
  vi.mocked(experimentsApi.getExecutionAttempt).mockResolvedValue(detail)
})
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers() })

describe('bounded Results reads', () => {
  it('shows the recorded node and trace activities in replicate details', async () => {
    vi.mocked(experimentsApi.getExecutionAttempt).mockResolvedValue({
      ...detail,
      node_labels: { agent: 'Researcher', tools: 'Fetch report' },
      node_types: { agent: 'agent', tools: 'tool_step' },
      node_runs: {
        agent: { status: 'completed', run_id: 'agent-run', output_text: null },
        tools: { status: 'completed', output_text: 'Report fetched' },
      },
    })
    vi.mocked(experimentsApi.getExecutionNodeText).mockResolvedValue({ text: 'Review the report', next_offset: null })
    vi.mocked(experimentsApi.getExecutionTrace).mockResolvedValue({
      items: [
        { id: 'sense', sequence: 0, iteration: 0, phase: 'sense', preview: null },
        { id: 'decide', sequence: 1, iteration: 0, phase: 'reason', preview: null, has_model_call: true },
        { id: 'act', sequence: 2, iteration: 0, phase: 'act', preview: null, has_tool_call: true, has_error: true },
      ],
      next_after: null,
    })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'execution', slotId: 'slot-1', scope: {} }} onClose={vi.fn()} />)

    expect((await screen.findByRole('button', { name: /Researcher/ })).querySelector('.lucide-bot')).not.toBeNull()
    expect(screen.getByRole('button', { name: /Fetch report/ }).querySelector('.lucide-cog')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View trace' }))
    const reason = within(await screen.findByRole('button', { name: /Step 1 · reason/ }))
    const act = within(screen.getByRole('button', { name: /Step 2 · act/ }))
    expect(reason.getByRole('img', { name: 'Model call' })).toBeInTheDocument()
    expect(act.getByRole('img', { name: 'Tool call' })).toBeInTheDocument()
    expect(act.getByRole('img', { name: 'Error' })).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /Step 0 · sense/ })).queryByRole('img')).not.toBeInTheDocument()
  })

  it('shows the failed node and underlying cause on a Runs replicate row', async () => {
    vi.mocked(experimentsApi.listExecutions).mockResolvedValue({ items: [{
      ...slot, status: 'failed', error: 'Scoring stage failed: Workspace not initialized.\nReviewer failed: Provider quota exceeded.',
    }], next_cursor: null })
    mount(<ExecutionRows experimentId="experiment" scope={{}} mode="runs" onSelect={vi.fn()} />)
    const failure = await screen.findByText(/Scoring stage failed: Workspace not initialized/)
    expect(failure).toHaveTextContent('Reviewer failed: Provider quota exceeded.')
  })

  it('uses the same compact cell list for numeric and nonnumeric reports', async () => {
    const select = vi.fn()
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary,
      metric_labels: { hash: 'Prompt SHA-256', errors: 'Tool error rate' },
      metric_types: { errors: 'number' }, metric_aggregations: { errors: 'mean' },
    })
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} versionId="v1" onSelectResult={select} />)
    const picker = await screen.findByRole('combobox', { name: 'Metric by cell' })
    fireEvent.change(picker, { target: { value: 'metric:hash' } })
    const list = within(screen.getByRole('list', { name: 'Cells' }))
    fireEvent.click(list.getByRole('button', { name: /Cell 1: model = a/ }))
    expect(select).toHaveBeenLastCalledWith({ type: 'cell', cellId: cell.cell_id, cellLabel: cell.cell_label,
      scope: { protocol_id: undefined, protocol_revision_id: 'v1' } })
    fireEvent.change(picker, { target: { value: 'metric:errors' } })
    fireEvent.click(list.getByRole('button', { name: /Cell 1: model = a/ }))
    expect(select).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Open Cell 1 details' }))
    expect(select.mock.calls[2]).toEqual(select.mock.calls[1])
    expect(screen.queryByRole('table', { name: 'Cells' })).not.toBeInTheDocument()
    expect(experimentsApi.getCellMetricObservations).not.toHaveBeenCalled()
  })

  it('clears the selected chart bar when the cell inspector closes', async () => {
    function ResultsWithInspector() {
      const [selection, setSelection] = useState<ResultsSelection | null>(null)
      return <>
        <ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment}
          onSelectResult={setSelection} selectedCellId={selection?.type === 'cell' ? selection.cellId ?? null : null} />
        <ResultsInspectorPanel experimentId="experiment" experiment={experiment} selection={selection} onClose={() => setSelection(null)} />
      </>
    }
    mount(<ResultsWithInspector />)
    const bar = await screen.findByRole('button', { name: 'Open Cell 1 details' })
    fireEvent.click(bar)
    const inspector = await screen.findByRole('complementary', { name: 'Cell result details' })
    expect(bar).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(inspector).getByRole('button', { name: 'Close cell' }))
    expect(screen.queryByRole('complementary', { name: 'Cell result details' })).not.toBeInTheDocument()
    expect(bar).toHaveAttribute('aria-pressed', 'false')
  })

  it.each(['completed', 'running'] as const)('aligns %s usage observations by producer output and preserves reported values', async status => {
    const observations: MetricObservation[] = [
      { id: 'price', name: 'Provider price', value: 0.1234 },
      { id: 'elapsed', name: 'Wall clock', value: 65 },
      { id: 'count', name: 'Token count', value: 12500 },
    ].map(item => ({ metric_id: item.id, metric_name: item.name, value: item.value,
      status: 'measured', error: null, attempt_id: 'run-1', input_provenance: {},
      producer: { binding_id: 'runtime', producer_id: 'asaree.runtime', kind: 'runtime', version: '1' },
    }))
    observations.push({ metric_id: 'report', metric_name: 'Duration', value: 'custom duration report',
      status: 'measured', error: null, attempt_id: 'run-1', input_provenance: {},
      producer: { binding_id: 'reported', producer_id: 'asaree.agent_output', kind: 'reported', version: '1' },
    })
    const withPlan: Experiment = { ...experiment, measurement_plan: {
      metrics: observations.map(item => ({ id: item.metric_id, name: item.metric_name })), inputs: [],
      producers: [{ id: 'runtime', producer_id: 'asaree.runtime', kind: 'runtime',
        outputs: { cost_usd: 'price', duration_seconds: 'elapsed', total_tokens: 'count' }, artifacts: [], config: {} },
      { id: 'reported', producer_id: 'asaree.agent_output', kind: 'reported', outputs: { text: 'report' }, artifacts: [], config: {} }],
    } }
    vi.mocked(experimentsApi.getExecutionAttempt).mockResolvedValue({ ...detail, status,
      attempt_result: { measurement: { observations, artifacts: [] } },
    })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={withPlan}
      selection={{ type: 'execution', slotId: 'slot-1', scope: {} }} onClose={vi.fn()} />)
    const region = await screen.findByRole('region', { name: 'Measurement observations' })
    const cards = within(region)
    expect(Array.from(region.querySelectorAll('pre')).map(item => item.textContent))
      .toEqual(['12.5K', '$0.12', '1.1 min', 'custom duration report'])
    expect(cards.getByText(status === 'completed' ? 'Total tokens' : 'Tokens so far')).toBeInTheDocument()
    expect(cards.getByText(status === 'completed' ? 'Final cost' : 'Cost so far')).toBeInTheDocument()
    expect(cards.getByText(status === 'completed' ? 'Total execution time' : 'Accumulated execution time')).toBeInTheDocument()
    expect(cards.getByText('Duration')).toBeInTheDocument()
    expect(cards.getAllByText('asaree.runtime · v1')).toHaveLength(3)
    expect(cards.getByText('asaree.agent_output · v1')).toBeInTheDocument()
  })

  it('combines replicate search with histogram ranges across server pages and preserves search in details', async () => {
    vi.mocked(experimentsApi.getUsageDistribution).mockResolvedValue({ metric: 'total_tokens', unit: 'replicate',
      completed_count: 11, count: 11, minimum: 0, maximum: 200, median: 80, p25: 40, p75: 100,
      bins: [{ lower: 0, upper: 100, count: 10, upper_inclusive: false }, { lower: 100, upper: 200, count: 1, upper_inclusive: true }],
    })
    vi.mocked(experimentsApi.listExecutions).mockImplementation(async (_id, _scope, params) => {
      if (params?.usage_metric || params?.execution_search) return { items: [slot], total: 1, next_cursor: null }
      return { items: Array.from({ length: params?.cursor ? 1 : 10 }, (_, index) => ({ ...slot,
        slot_id: `slot-${params?.cursor ? 11 : index + 1}`, replicate_number: params?.cursor ? 11 : index + 1,
      })), total: 11, next_cursor: params?.cursor ? null : 'page-2' }
    })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: {} }} onClose={vi.fn()} />)
    await screen.findByText('Showing 1–10 of 11 replicates')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Showing 11–11 of 11 replicates')
    fireEvent.click(screen.getByRole('button', { name: '0 ≤ value < 100: 10 replicates' }))
    await screen.findByText('Showing 1–1 of 1 replicates')
    expect(experimentsApi.listExecutions).toHaveBeenLastCalledWith('experiment', {}, expect.objectContaining({
      cursor: undefined, usage_metric: 'total_tokens', usage_min: 0, usage_max: 100, usage_upper_inclusive: 'false',
    }), expect.any(AbortSignal))
    expect(screen.queryByRole('combobox', { name: 'Replicate sort' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Replicate status' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search replicates' }), { target: { value: 'replicate 11' } })
    await waitFor(() => expect(experimentsApi.listExecutions).toHaveBeenLastCalledWith('experiment', {}, expect.objectContaining({
      cursor: undefined, execution_search: 'replicate 11', usage_metric: 'total_tokens',
    }), expect.any(AbortSignal)))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search replicates' }), { target: { value: 'replicate 1' } })
    await waitFor(() => expect(experimentsApi.listExecutions).toHaveBeenLastCalledWith('experiment', {}, expect.objectContaining({
      cursor: undefined, execution_search: 'replicate 1', usage_metric: 'total_tokens',
    }), expect.any(AbortSignal)))
    fireEvent.click(screen.getByText('Replicate 1').closest('button')!)
    await screen.findByRole('heading', { name: 'Replicate 1 details' })
    fireEvent.click(screen.getByRole('button', { name: 'Back to cell' }))
    expect(screen.getByRole('searchbox', { name: 'Search replicates' })).toHaveValue('replicate 1')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await screen.findByText('Showing 1–10 of 11 replicates')
    expect(screen.getByRole('searchbox', { name: 'Search replicates' })).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Clear range' })).not.toBeInTheDocument()
  })

  it('switches cell bars and list usage between latest and all attempts', async () => {
    const latest = { cost_usd: 0.02, total_tokens: 200, duration_seconds: 60, input_tokens: null, output_tokens: null, agent_run_count: null }
    const all = { ...latest, total_tokens: 500, cost_usd: 0.05, duration_seconds: 120 }
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, metric_labels: {}, usage: latest, all_attempt_usage: all })
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(async (_id, _scope, params) => ({
      items: [{ ...cell, cell_number: 1, usage: latest, ...(params?.include_all_attempt_usage ? { all_attempt_usage: all } : {}) }],
      next_cursor: null, total: 1,
    }))
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    const latestButton = await screen.findByRole('button', { name: 'Latest attempts' })
    expect(latestButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /^Show .* by cell$/ })).not.toBeInTheDocument()
    expect(await screen.findByRole('img', { name: 'Cell 1: 200' })).toBeInTheDocument()
    const table = within(screen.getByRole('list', { name: 'Cells' }))
    expect(table.getByText('Tokens:')).toBeInTheDocument()
    expect(table.getByText('200')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'All attempts' }))
    expect(await screen.findByRole('img', { name: 'Cell 1: 500' })).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Cells' })).getByText('500')).toBeInTheDocument()
    expect(screen.getByText('Includes previous attempts and retries.')).toBeInTheDocument()
    expect(screen.getByText('Cells 1–1 of 1')).toBeInTheDocument()
    fireEvent.click(latestButton)
    expect(await screen.findByRole('img', { name: 'Cell 1: 200' })).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Cells' })).getByText('200')).toBeInTheDocument()
  })

  it.each(['runs', 'results'] as const)('expands a %s cell and opens the inspector only in Results', async mode => {
    const select = vi.fn()
    mount(<ExecutionBrowser experimentId="experiment" scope={{ protocol_revision_id: 'v1' }} mode={mode} onSelect={select} />)
    const toggle = await screen.findByRole('button', { name: /model = a|^Cell 1$/ })
    expect(within(toggle).getByText('Cell 1:')).toBeInTheDocument()
    if (mode === 'runs') expect(within(toggle).queryByText('15786 replicates')).not.toBeInTheDocument()
    else expect(within(toggle).getByText('15786 replicates')).toBeInTheDocument()
    expect(screen.getByText('15786 replicates')).toBeInTheDocument()
    fireEvent.click(toggle)
    if (mode === 'results') {
      expect(toggle).not.toHaveAttribute('aria-expanded')
      expect(select).toHaveBeenCalledWith({ type: 'cell', cellId: 'cell-1', cellLabel: 'model=a', scope: { protocol_revision_id: 'v1' } })
      expect(experimentsApi.listExecutions).not.toHaveBeenCalled()
    } else {
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(select).not.toHaveBeenCalled()
      expect(await screen.findByText('Replicate 1')).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: 'View results' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    if (mode === 'runs') expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(select).toHaveBeenCalledTimes(mode === 'results' ? 2 : 0)
  })

  it('shows replicate progress in the Results list and opens details', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, cell_count: 1,
      cell_result_counts: { ready: 0, needs_attention: 1, awaiting_results: 0 } })
    vi.mocked(experimentsApi.listExecutionCells).mockResolvedValue({ items: [{ ...cell, result_status: 'needs_attention' }], total: 1, next_cursor: null })
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode="results" onSelect={vi.fn()} />)
    const cellToggle = await screen.findByRole('button', { name: /model = a|^Cell 1$/ })
    expect(screen.getByText('15,786/15,786')).toBeInTheDocument()
    expect(within(cellToggle).queryByRole('button')).not.toBeInTheDocument()
    fireEvent.click(cellToggle)
    expect(experimentsApi.listExecutions).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Filter cells by Total cells' })).not.toBeInTheDocument()
    expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: undefined, status: undefined }, expect.any(AbortSignal))
  })

  it('shows cell measurements as dashboard cards with friendly labels and formatted values', async () => {
    vi.mocked(experimentsApi.getExecutionCell).mockResolvedValue({ ...cell, metric_values: {
      cost_usd: 0.1234, total_tokens: 12500, duration_seconds: 65, reported_auc: 0.9723,
    } })
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary,
      metric_labels: { reported_auc: 'ROC AUC' }, metric_aggregations: { cost_usd: 'sum', reported_auc: 'mean' } })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', cellLabel: 'model=a', scope: {} }} onClose={vi.fn()} />)
    const dashboard = within(await screen.findByRole('region', { name: 'Cell measurements' }))
    await waitFor(() => expect(dashboard.getByText('ROC AUC')).toBeInTheDocument())
    expect(dashboard.getByText('Final cost')).toBeInTheDocument()
    expect(dashboard.getByText('$0.12')).toBeInTheDocument()
    expect(dashboard.getByText('Total tokens')).toBeInTheDocument()
    expect(dashboard.getByText('12.5K')).toHaveAttribute('title', '12,500 tokens')
    expect(dashboard.getByText('1.1 min')).toBeInTheDocument()
    expect(Array.from(screen.getByRole('region', { name: 'Cell measurements' }).querySelectorAll('dt')).map(item => item.textContent))
      .toEqual(['Total tokens', 'Final cost', 'Total execution time', 'ROC AUC'])
    expect(dashboard.getByText('0.9723')).toBeInTheDocument()
    expect(dashboard.getByText('Total')).toBeInTheDocument()
    expect(dashboard.getByText('Average')).toBeInTheDocument()
    expect(dashboard.queryByText('cost_usd')).not.toBeInTheDocument()
    expect(await screen.findByText('Replicate 1')).toBeInTheDocument()
  })

  it('keeps measurements and usage in the details view instead of Results replicate rows', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, design_spec: { metrics: [
      { id: 'runtime-cost', name: 'Cost', kind: 'runtime', catalogKey: 'cost_usd' },
      { id: 'runtime-duration', name: 'Duration', kind: 'runtime', catalogKey: 'duration_seconds' },
      { id: 'runtime-tokens', name: 'Total tokens', kind: 'runtime', catalogKey: 'total_tokens' },
    ] } })
    vi.mocked(experimentsApi.listExecutions).mockResolvedValue({ items: [{ ...slot, usage: detail.usage,
      result: { observations: [
        { metric_id: 'roc', metric_name: 'ROC AUC', preview: '0.97', status: 'measured', preview_truncated: false },
        { metric_id: 'runtime-cost', metric_name: 'Cost', preview: '0.0123', status: 'measured', preview_truncated: false },
        { metric_id: 'runtime-duration', metric_name: 'Duration', preview: '65', status: 'measured', preview_truncated: false },
        { metric_id: 'runtime-tokens', metric_name: 'Total tokens', preview: '200', status: 'measured', preview_truncated: false },
      ] } }], next_cursor: null })
    const select = vi.fn()
    mount(<ExecutionRows experimentId="experiment" scope={{}} cellId="cell-1" summary={summary} onSelect={select} />)
    const row = (await screen.findByText('Replicate 1')).closest('button')!
    expect(within(row).queryByText('ROC AUC: 0.97')).not.toBeInTheDocument()
    expect(within(row).getByText('Completed')).toBeInTheDocument()
    expect(within(row).queryByText(/Cost:|Duration:|Total tokens:|\$0\.01|200 tokens/)).not.toBeInTheDocument()
    fireEvent.click(row)
    expect(select).toHaveBeenCalledWith({ type: 'execution', slotId: 'slot-1', scope: {} })
  })

  it('keeps Results search, usage, status badges and export without execution tiles', async () => {
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    await screen.findByRole('button', { name: /model = a|^Cell 1$/ })
    expect(screen.queryByRole('heading', { name: 'Current results' })).not.toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Usage by attempt scope' })).not.toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Run status counts' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Filter by All' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Cell status counts')).not.toBeInTheDocument()
    expect(screen.queryByText('15786/15786 complete')).not.toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Cells' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'model' } })
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', expect.anything(),
      { cursor: undefined, limit: 10, search: 'model', status: undefined }, expect.any(AbortSignal)))
    fireEvent.click(await screen.findByRole('button', { name: /model = a|^Cell 1$/ }))
    expect(experimentsApi.listExecutions).not.toHaveBeenCalled()
  })

  it('keeps per-status counts in Runs and grays out those excluded by the global filter', async () => {
    const mode = 'runs'
    vi.mocked(experimentsApi.listExecutionCells).mockResolvedValue({ items: [{ ...cell, result_status: 'needs_attention', counts: { cancelled: 2, failed: 3 } }], next_cursor: null })
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    await screen.findByLabelText('Cell status counts')
    expect(screen.queryByText('Needs attention')).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Filter by Cancelled' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      expect.objectContaining({ status: 'cancelled' }), expect.any(AbortSignal)))
    const counts = within(await screen.findByLabelText('Cell status counts'))
    expect(counts.getByText('3 Failed')).toHaveClass('text-muted-foreground', 'opacity-50')
    expect(counts.getByText('2 Cancelled')).not.toHaveClass('text-muted-foreground')
    fireEvent.click(screen.getByRole('button', { name: 'Filter by All' }))
    expect(screen.getByRole('button', { name: 'Filter by All' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(within(screen.getByLabelText('Cell status counts')).getByText('3 Failed')).toHaveClass('text-destructive', 'opacity-70'))
  })

  it('reports every execution status in the Runs summary', async () => {
    const mode = 'runs'
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, total: 576,
      counts: { completed: 26, running: 1, pending: 2, failed: 5, not_started: 533, finalizing: 3, cancelled: 4, limit_reached: 2 } })
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'Filter by All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('26/576 replicates complete')).not.toBeInTheDocument()
    const tiles = within(screen.getByRole('list', { name: 'Run status counts' })).getAllByRole('listitem')
    expect(tiles).toHaveLength(8)
    expect(screen.queryByRole('button', { name: 'Filter by Finalizing' })).not.toBeInTheDocument()
    for (const [status, count] of [['All', 576], ['Not started', 533], ['Queued', 2], ['Running', 4], ['Completed', 26], ['Failed', 5], ['Cancelled', 4], ['Hit iteration limit', 2]] as const) {
      const tile = tiles.find(tile => within(tile).queryByText(status))!
      expect(within(tile).getByText(count.toLocaleString())).toBeInTheDocument()
    }
  })

  it.each(['runs', 'results'] as const)('shows Refresh only after a failed load or refresh in %s', async mode => {
    const { client } = mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    await screen.findByRole('button', { name: /model = a|^Cell 1$/ })
    expect(screen.queryByRole('button', { name: 'View results' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument()

    vi.mocked(experimentsApi.listExecutionCells).mockRejectedValue(new Error('Cells unavailable'))
    await act(async () => { await client.invalidateQueries({ queryKey: executionKeys.root('experiment') }) })
    expect(await screen.findByText('Refresh failed; showing the last loaded cells.')).toBeInTheDocument()
    vi.mocked(experimentsApi.listExecutionCells).mockResolvedValue({ items: [cell], next_cursor: null })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument())
  })

  it('offers Refresh when execution rows fail to load and hides it after recovery', async () => {
    vi.mocked(experimentsApi.listExecutions).mockRejectedValue(new Error('Executions unavailable'))
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode="runs" onSelect={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /model = a|^Cell 1$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Executions unavailable')
    vi.mocked(experimentsApi.listExecutions).mockResolvedValue({ items: [slot], next_cursor: null })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText('Replicate 1')
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument()
  })

  it('renders cells independently of summary preparation and fetches records only on expansion', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, ready: false })
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    expect(await screen.findByText(/Preparing the version summary/)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /model = a|^Cell 1$/ })).toBeInTheDocument()
    expect(experimentsApi.listExecutions).not.toHaveBeenCalled()
    expect(experimentsApi.getRunResults).not.toHaveBeenCalled()
    expect(experimentsApi.getExecutionAttempt).not.toHaveBeenCalled()
  })

  it('uses fixed ordering without primary-metric controls and preserves maximize/export', async () => {
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    const header = within(screen.getByRole('group', { name: 'Results actions' }))
    expect(header.getByRole('button', { name: 'Maximize Results' })).toBeInTheDocument()
    expect(header.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Maximize Results' }))
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.body.style.overflow).not.toBe('hidden')
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Choose comparison metric' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Sort cells' })).not.toBeInTheDocument()
    expect(experimentsApi.listExecutionCells).toHaveBeenCalledWith('experiment', expect.anything(),
      { cursor: undefined, limit: 10, search: undefined, status: undefined }, expect.any(AbortSignal))
  })

  it('combines search and status across pages in Runs', async () => {
    const mode = 'runs'
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(async (_id, _scope, params) => ({
      items: [{ ...cell, cell_id: params?.cursor ? 'cell-2' : 'cell-1' }], next_cursor: params?.cursor ? null : 'page-2',
    }))
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'model' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Filter by Failed' }))
    expect(screen.getByRole('button', { name: 'Filter by Failed' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(experimentsApi.getExecutionFactorOptions).not.toHaveBeenCalled()
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: 'model', status: 'failed' }, expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      expect.objectContaining({ cursor: 'page-2', search: 'model', status: 'failed' }), expect.any(AbortSignal)))
    fireEvent.click(await screen.findByRole('button', { name: /model = a|^Cell 1$/ }))
    await screen.findByText('Replicate 1')
    expect(screen.queryByRole('button', { name: /View result/ })).not.toBeInTheDocument()
    expect(experimentsApi.listExecutions).toHaveBeenLastCalledWith('experiment', {},
      expect.objectContaining({ cell_id: 'cell-2', cursor: undefined, search: 'model', status: 'failed' }), expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: 'Filter by All' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: 'model', status: undefined }, expect.any(AbortSignal)))
    expect(screen.getByRole('searchbox')).toHaveValue('model')
    expect(screen.getByRole('button', { name: 'Filter by All' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: undefined, status: undefined }, expect.any(AbortSignal)))
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Filter by Failed' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: 'Previous' }).every(button => button.hasAttribute('disabled'))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Filter by Failed' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: undefined, status: 'failed' }, expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Filter by Failed' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      { cursor: undefined, limit: 10, search: undefined, status: undefined }, expect.any(AbortSignal)))
  })

  it('paginates execution records on the server', async () => {
    vi.mocked(experimentsApi.listExecutions).mockImplementation(async (_id, _scope, params) =>
      ({ items: Array.from({ length: params?.cursor ? 3 : 10 }, (_, index) => {
        const number = (params?.cursor ? 11 : 1) + index
        return { ...slot, slot_id: `slot-${number}`, replicate_number: number }
      }), total: 13, next_cursor: params?.cursor ? null : 'page-2' }))
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: {} }} onClose={vi.fn()} />)
    await screen.findByText('Replicate 1')
    expect(screen.getByText('Showing 1–10 of 13 replicates')).toBeInTheDocument()
    const next = await screen.findAllByRole('button', { name: 'Next' })
    fireEvent.click(next.find(button => !button.hasAttribute('disabled'))!)
    expect(await screen.findByText('Replicate 11')).toBeInTheDocument()
    expect(screen.getByText('Showing 11–13 of 13 replicates')).toBeInTheDocument()
    expect(experimentsApi.listExecutions).toHaveBeenCalledWith('experiment', expect.anything(),
      expect.objectContaining({ cell_id: 'cell-1', cursor: 'page-2', limit: 10 }), expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('Showing 1–10 of 13 replicates')).toBeInTheDocument()
  })

  it.each(['runs', 'results'] as const)('shows record ranges for ten-cell pages in %s', async mode => {
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(async (_id, _scope, params) => ({
      items: Array.from({ length: params?.cursor ? 2 : 10 }, (_, index) => ({ ...cell, cell_id: `cell-${params?.cursor ?? 'first'}-${index}` })),
      total: 12,
      next_cursor: params?.cursor ? null : 'page-2',
    }))
    mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    expect(await screen.findByText('Showing 1–10 of 12 cells')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Showing 11–12 of 12 cells')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('Showing 1–10 of 12 cells')).toBeInTheDocument()
  })

  it('keeps the current cell visible while previous/next loads its replacement', async () => {
    let resolveNext!: (value: ExecutionCell) => void
    const pendingCell = new Promise<ExecutionCell>(resolve => { resolveNext = resolve })
    vi.mocked(experimentsApi.getExecutionCell).mockImplementation(async (_id, _scope, selection) =>
      selection.cell_id === 'cell-2' ? pendingCell : { ...cell, next_cell_id: 'cell-2' })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: {} }} onClose={vi.fn()} />)
    await screen.findByText('Cell 1')
    const panel = screen.getByRole('complementary', { name: 'Cell result details' })
    const next = screen.getByRole('button', { name: 'Next cell' })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    expect(panel).toBeInTheDocument()
    expect(within(panel).getByText('Cell 1')).toBeInTheDocument()
    expect(next).toBeDisabled()
    await act(async () => resolveNext({ ...cell, cell_id: 'cell-2', cell_number: 2, previous_cell_id: 'cell-1' }))
    await screen.findByText('Cell 2')
  })

  it('navigates cell details with icon buttons and resets the replicate list for each cell', async () => {
    vi.mocked(experimentsApi.getExecutionCell).mockImplementation(async (_id, _scope, selection) =>
      selection.cell_id === 'cell-2'
        ? { ...cell, cell_id: 'cell-2', cell_number: 2, factor_values: { model: 'b' }, previous_cell_id: 'cell-1', next_cell_id: null }
        : { ...cell, previous_cell_id: null, next_cell_id: 'cell-2' })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: { protocol_revision_id: 'v1' } }} onClose={vi.fn()} />)
    expect(await screen.findByText('Cell 1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous cell' })).toBeDisabled()
    const next = screen.getByRole('button', { name: 'Next cell' })
    expect(next).not.toHaveTextContent('Next')
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    expect(await screen.findByText('Cell 2')).toBeInTheDocument()
    expect(screen.getByText('model = b')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next cell' })).toBeDisabled()
    await waitFor(() => expect(experimentsApi.listExecutions).toHaveBeenCalledWith('experiment',
      { protocol_revision_id: 'v1' }, expect.objectContaining({ cell_id: 'cell-2', cursor: undefined }), expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Previous cell' }))
    expect(await screen.findByText('Cell 1')).toBeInTheDocument()
  })

  it('keeps replicate details visible while the next replicate loads', async () => {
    let resolveNext!: (value: AttemptPage) => void
    const pendingAttempt = new Promise<AttemptPage>(resolve => { resolveNext = resolve })
    vi.mocked(experimentsApi.listExecutionAttempts).mockImplementation(async (_id, slotId) =>
      slotId === 'slot-2' ? pendingAttempt : { slot, items: [], next_cursor: null })
    vi.mocked(experimentsApi.getExecutionNeighbors).mockResolvedValue({ previous_slot_id: null, next_slot_id: 'slot-2' })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: {} }} onClose={vi.fn()} />)
    fireEvent.click((await screen.findByText('Replicate 1')).closest('button')!)
    await screen.findByRole('heading', { name: 'Replicate 1 details' })
    const inspector = screen.getByRole('complementary', { name: 'Result details' })
    const next = screen.getByRole('button', { name: 'Next replicate' })
    await waitFor(() => expect(next).toBeEnabled())
    fireEvent.click(next)
    expect(inspector).toBeInTheDocument()
    expect(within(inspector).getByRole('heading', { name: 'Replicate 1 details' })).toBeInTheDocument()
    expect(next).toBeDisabled()
    await act(async () => resolveNext({ slot: { ...slot, slot_id: 'slot-2', replicate_number: 2, run_id: 'run-2' },
      items: [], next_cursor: null }))
    await screen.findByRole('heading', { name: 'Replicate 2 details' })
  })

  it('steps between replicate details across pages and returns to the same list position', async () => {
    const makeSlot = (number: number) => ({ ...slot, slot_id: `slot-${number}`, replicate_number: number, run_id: `run-${number}` })
    vi.mocked(experimentsApi.listExecutions).mockImplementation(async (_id, _scope, params) => ({
      items: Array.from({ length: params?.cursor ? 3 : 10 }, (_, index) => makeSlot((params?.cursor ? 11 : 1) + index)),
      total: 13, next_cursor: params?.cursor ? null : 'page-2',
    }))
    vi.mocked(experimentsApi.listExecutionAttempts).mockImplementation(async (_id, slotId) => ({
      slot: makeSlot(Number(slotId.split('-')[1])), items: [], next_cursor: null,
    }))
    vi.mocked(experimentsApi.getExecutionNeighbors).mockImplementation(async (_id, slotId) => {
      const number = Number(slotId.split('-')[1])
      return { previous_slot_id: number > 1 ? `slot-${number - 1}` : null, next_slot_id: number < 13 ? `slot-${number + 1}` : null }
    })
    const close = vi.fn()
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: { protocol_revision_id: 'v1' } }} onClose={close} />)
    await screen.findByText('Showing 1–10 of 13 replicates')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Showing 11–13 of 13 replicates')
    const list = screen.getByRole('complementary', { name: 'Cell result details' })
    list.scrollTop = 350
    fireEvent.click(screen.getByText('Replicate 11').closest('button')!)
    await screen.findByRole('heading', { name: 'Replicate 11 details' })
    expect(within(list).getByText('Replicate 11').closest('button')).toHaveAttribute('aria-current', 'true')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next replicate' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Next replicate' }))
    await screen.findByRole('heading', { name: 'Replicate 12 details' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Previous replicate' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Previous replicate' }))
    await screen.findByRole('heading', { name: 'Replicate 11 details' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Previous replicate' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Previous replicate' }))
    await screen.findByRole('heading', { name: 'Replicate 10 details' })
    await waitFor(() => expect(experimentsApi.getExecutionNeighbors).toHaveBeenCalledWith('experiment', 'slot-10',
      { protocol_revision_id: 'v1' }, expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Back to cell' }))
    expect(list).toBeVisible()
    expect(list.scrollTop).toBe(350)
    expect(within(list).getByText('Showing 11–13 of 13 replicates')).toBeInTheDocument()
    expect(experimentsApi.listExecutions).toHaveBeenCalledTimes(2)
    fireEvent.click(within(list).getByText('Replicate 11').closest('button')!)
    await screen.findByRole('heading', { name: 'Replicate 11 details' })
    fireEvent.click(screen.getByRole('button', { name: 'Close replicate' }))
    expect(screen.queryByRole('complementary', { name: 'Result details' })).not.toBeInTheDocument()
    expect(within(list).getByText('Showing 11–13 of 13 replicates')).toBeInTheDocument()
    expect(within(list).getByText('Replicate 11').closest('button')).not.toHaveAttribute('aria-current')
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close cell' }))
    expect(close).toHaveBeenCalledOnce()
  })

  it('labels per-row executions by source row and only inspects attempted slots', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, unit: 'row', primary_metric: null })
    vi.mocked(experimentsApi.listExecutions).mockResolvedValue({ items: [
      { ...slot, row_result_id: 'slot-1', row_index: 0 },
      { ...slot, slot_id: 'unplanned:parent-1:1', replicate_number: 2, row_index: 1, run_id: null, status: 'not_started' },
    ], next_cursor: null })
    const select = vi.fn()
    mount(<ExecutionRows experimentId="experiment" scope={{}} cellId="cell-1" summary={{ ...summary, unit: 'row' }} onSelect={select} />)
    expect(await screen.findByText(/Source row 1/)).toBeInTheDocument()
    expect(screen.getByText(/Source row 2/).closest('button')).toBeDisabled()
    fireEvent.click(screen.getByText(/Source row 1/).closest('button')!)
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution', slotId: 'slot-1' }))
  })

  it('fetches the selected attempt independently of the experiment list', async () => {
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'execution', slotId: 'slot-1', scope: { protocol_revision_id: 'v1' } }} onClose={vi.fn()} />)
    expect(await screen.findByText('Agent calls:')).toHaveTextContent('Agent calls: 1')
    expect(screen.queryByRole('heading', { name: 'Usage' })).not.toBeInTheDocument()
    expect(await screen.findByText('Cell 1:')).toBeInTheDocument()
    expect(screen.getByText('model = a', { exact: false })).toHaveTextContent('Cell 1: model = a')
    expect(screen.getByRole('heading', { name: 'Replicate 1 details' })).toBeInTheDocument()
    expect(screen.queryByText('1.1 min')).not.toBeInTheDocument()
    expect(experimentsApi.getExecutionAttempt).toHaveBeenCalledWith('experiment', 'run-1',
      { protocol_revision_id: 'v1' }, expect.any(AbortSignal))
    expect(experimentsApi.getRunResults).not.toHaveBeenCalled()
    expect(experimentsApi.listExecutions).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
  })

  it('shows saved Memory for the selected Attempt with readable names', async () => {
    const current = { run_id: 'run-1', status: 'completed', created_at: '2026-01-01T00:00:00Z',
      completed_at: null, error: null, current: true, result: {}, usage: null }
    vi.mocked(experimentsApi.listExecutionAttempts).mockResolvedValue({
      slot, items: [current, { ...current, run_id: 'run-0', current: false }], next_cursor: null,
    })
    vi.mocked(experimentsApi.getExecutionAttempt).mockImplementation(async (_experiment, runId) => ({
      ...detail, run_id: runId, memories: [{
        node_id: 'memory-internal-id',
        node_label: 'Research notes',
        contributions: [{
          agent_run_id: 'agent-run-internal-id',
          agent_label: 'Researcher',
          text: runId === current.run_id ? 'Current finding' : 'Prior finding',
        }],
      }],
    }))
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'execution', slotId: 'slot-1', scope: { protocol_revision_id: 'v1' } }} onClose={vi.fn()} />)

    const memory = await screen.findByRole('region', { name: 'Memory' })
    fireEvent.click(within(memory).getByText('Research notes'))
    expect(within(memory).getByText('Researcher')).toBeVisible()
    expect(within(memory).getByText('Current finding')).toBeVisible()
    expect(memory).not.toHaveTextContent(/internal-id|Prior finding/)

    fireEvent.click(screen.getByRole('button', { name: /completed · prior/ }))
    const priorMemory = await screen.findByRole('region', { name: 'Memory' })
    fireEvent.click(within(priorMemory).getByText('Research notes'))
    expect(within(priorMemory).getByText('Prior finding')).toBeVisible()
    expect(priorMemory).not.toHaveTextContent('Current finding')
  })

  it('preserves row pages on refresh and resets them when the source count becomes available', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, unit: 'row' })
    vi.mocked(experimentsApi.listExecutions).mockImplementation(async (_id, _scope, params) => ({
      items: [{ ...slot, replicate_number: params?.cursor ? 2 : 1 }], next_cursor: params?.cursor ? null : 'rows-page-2',
    }))
    const { client } = mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment}
      selection={{ type: 'cell', cellId: 'cell-1', scope: {} }} onClose={vi.fn()} />)
    await screen.findByText('Replicate 1')
    fireEvent.click(screen.getAllByRole('button', { name: 'Next' }).find(button => !button.hasAttribute('disabled'))!)
    await screen.findByText('Replicate 2')
    await act(async () => {
      client.setQueryData(executionKeys.summary('experiment', {}), { ...summary, unit: 'row', generation: 2 })
    })
    expect(screen.getByText('Replicate 2')).toBeInTheDocument()
    await act(async () => {
      client.setQueryData(executionKeys.summary('experiment', {}), { ...summary, unit: 'row', generation: 3, source_row_count: 3 })
    })
    await screen.findByText('Replicate 1')
    expect(experimentsApi.listExecutions).toHaveBeenLastCalledWith('experiment', {},
      expect.objectContaining({ cursor: undefined }), expect.any(AbortSignal))
  })

  it('preserves measured-null versus unavailable reported values and provenance', async () => {
    vi.mocked(experimentsApi.getExecutionAttempt).mockResolvedValue({ ...detail, attempt_result: { measurement: { observations: [
      { metric_id: 'report', metric_name: 'Report', status: 'measured', value: null, error: null, attempt_id: 'run-1',
        producer: { binding_id: 'reported', producer_id: 'asaree.agent_output', kind: 'reported', version: '1' }, input_provenance: {} },
      { metric_id: 'absent', metric_name: 'Absent', status: 'unavailable', value: null, error: 'Agent did not complete', attempt_id: 'run-1',
        producer: { binding_id: 'reported', producer_id: 'asaree.agent_output', kind: 'reported', version: '1' }, input_provenance: {} },
    ], artifacts: [] } } })
    mount(<ResultsInspectorPanel experimentId="experiment" experiment={experiment} selection={{ type: 'execution', slotId: 'slot-1', scope: {} }} onClose={vi.fn()} />)
    expect(await screen.findByText('Report')).toBeInTheDocument()
    expect(screen.getByText('null')).toBeInTheDocument()
    expect(screen.getByText('Agent did not complete')).toBeInTheDocument()
    expect(screen.getAllByText('asaree.agent_output · v1')).toHaveLength(2)
  })

  it('stops polling settled experiments', async () => {
    vi.useFakeTimers()
    mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    const calls = vi.mocked(experimentsApi.getExecutionSummary).mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(experimentsApi.getExecutionSummary).toHaveBeenCalledTimes(calls)
  })

  it('aborts abandoned list requests', async () => {
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(() => new Promise(() => {}))
    const view = mount(<ResultsTab experimentId="experiment" experimentName="Measurements" experiment={experiment} onSelectResult={vi.fn()} />)
    const signal = vi.mocked(experimentsApi.listExecutionCells).mock.calls[0][3]!
    view.unmount()
    expect(signal.aborted).toBe(true)
  })
})

describe('cell pagination during summary refreshes', () => {
  const page = (number: number) => ({
    items: [{ ...cell, cell_id: `cell-${number}`, cell_number: number, cell_label: `page-${number}`, factor_values: { page: number } }],
    next_cursor: number < 3 ? `page-${number + 1}` : null,
  })

  it.each([
    { mode: 'runs' as const, primary_metric: null },
    { mode: 'results' as const, primary_metric: null },
    { mode: 'results' as const, primary_metric: 'duration_seconds' },
  ])('keeps the last $mode page and its history after a progress refresh (metric=$primary_metric)', async ({ mode, primary_metric }) => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, primary_metric })
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(async (_id, _scope, params) =>
      page(params?.cursor === 'page-3' ? 3 : params?.cursor === 'page-2' ? 2 : 1))
    const { client } = mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode={mode} onSelect={vi.fn()} />)
    await screen.findByRole('button', { name: /page = 1|^Cell 1$/ })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('button', { name: /page = 2|^Cell 2$/ })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('button', { name: /page = 3|^Cell 3$/ })
    vi.mocked(experimentsApi.listExecutionCells).mockClear()

    await act(async () => {
      client.setQueryData(executionKeys.summary('experiment', {}), { ...summary, primary_metric, generation: 2 })
    })

    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenCalled())
    expect(vi.mocked(experimentsApi.listExecutionCells).mock.calls.every(call => call[2]?.cursor === 'page-3')).toBe(true)
    expect(screen.getByRole('button', { name: /page = 3|^Cell 3$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByRole('button', { name: /page = 2|^Cell 2$/ })).toBeInTheDocument()
  })

  it('does not cancel last-page navigation when a new generation arrives mid-request', async () => {
    vi.mocked(experimentsApi.getExecutionSummary).mockResolvedValue({ ...summary, primary_metric: null })
    let finishLastPage!: (value: ReturnType<typeof page>) => void
    const lastPage = new Promise<ReturnType<typeof page>>(resolve => { finishLastPage = resolve })
    vi.mocked(experimentsApi.listExecutionCells).mockImplementation(async (_id, _scope, params) =>
      params?.cursor === 'page-3' ? lastPage : page(params?.cursor === 'page-2' ? 2 : 1))
    const { client } = mount(<ExecutionBrowser experimentId="experiment" scope={{}} mode="runs" onSelect={vi.fn()} />)
    await screen.findByRole('button', { name: /page = 1|^Cell 1$/ })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('button', { name: /page = 2|^Cell 2$/ })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(experimentsApi.listExecutionCells).toHaveBeenLastCalledWith('experiment', {},
      expect.objectContaining({ cursor: 'page-3' }), expect.any(AbortSignal)))

    await act(async () => {
      client.setQueryData(executionKeys.summary('experiment', {}), { ...summary, primary_metric: null, generation: 2 })
      finishLastPage(page(3))
    })

    expect(await screen.findByRole('button', { name: /page = 3|^Cell 3$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
  })

})
