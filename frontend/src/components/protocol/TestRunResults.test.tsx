import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { protocolsApi } from '@/api/client'
import { defaultAgentNodeData, defaultMemoryNodeData } from '@/types/protocols'
import type { TestRun } from '@/types/protocols'
import { ProtocolTestRunResults, ReopenTestRunResultsButton, TestRunResults } from './TestRunResults'

const producer = { binding_id: 'runtime', producer_id: 'asaree.runtime', kind: 'runtime' as const, version: '1' }

function testRun(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: 'run-1',
    protocol_id: 'protocol-1',
    status: 'running',
    error: null,
    protocol_revision_id: 'revision-1',
    created_at: '2026-09-16T12:00:00Z',
    updated_at: '2026-09-16T12:00:01Z',
    observations: [],
    artifacts: [],
    conversation: null,
    tested_published_revision: { id: 'revision-1', number: 7, published_at: '2026-09-16T11:59:00Z' },
    freshness: { out_of_date: false, reasons: [] },
    resources: {
      task: { duration_seconds: null, cost_usd: null },
      evaluation: { duration_seconds: null, cost_usd: null },
      total: { duration_seconds: null, cost_usd: null },
    },
    execution_summary: {
      node_runs: { 'agent-1': { status: 'running', output_text: null } },
      started_at: '2026-09-16T12:00:00Z',
      completed_at: null,
      cancel_requested_at: null,
    },
    ...overrides,
  }
}

describe('TestRunResults', () => {
  it('shows saved contributions under the Memory and Agent names from the tested run', () => {
    render(<TestRunResults run={testRun({
      memories: [
        {
          node_id: 'memory-1', node_label: 'Published notes',
          connected_agent_labels: ['Published Analyst', 'Reviewer'],
          contributions: [{
            agent_run_id: 'agent-run-id', agent_label: 'Published Analyst', text: 'Found the baseline.',
            metadata: { output_tokens: 384, finish_reason: 'length' },
          }],
        },
        { node_id: 'memory-2', node_label: 'Spare notes', connected_agent_labels: ['Reviewer'], contributions: [] },
      ],
    })} nodeNames={new Map([['memory-1', 'Draft notes'], ['agent-1', 'Draft Analyst']])} onClose={vi.fn()} />)

    const memory = screen.getByRole('region', { name: 'Memory' })
    expect(within(memory).getByText('Shared with Published Analyst, Reviewer')).toBeVisible()
    expect(within(memory).getByText('Private to Reviewer')).toBeVisible()
    fireEvent.click(within(memory).getByText('Published notes'))
    const author = within(memory).getByText('Published Analyst')
    expect(author).toBeVisible()
    expect(author.closest('p')?.querySelector('.lucide-bot')).toBeInTheDocument()
    expect(within(memory).getByText('Found the baseline.')).toBeVisible()
    expect(within(memory).getByText('384 output tokens · Output limit reached')).toBeVisible()
    expect(memory).not.toHaveTextContent(/memory-1|agent-run-id|Draft/)
    fireEvent.click(within(memory).getByText('Spare notes'))
    expect(within(memory).getByText('No contributions recorded.')).toBeVisible()
  })

  it('distinguishes bypassed nodes from completed execution', () => {
    render(<TestRunResults run={testRun({
      status: 'completed',
      execution_summary: {
        node_runs: {
          active: { status: 'completed', output_text: 'Answer' },
          observer: { status: 'completed', bypassed: true, output_text: 'Answer' },
        },
        started_at: null, completed_at: null, cancel_requested_at: null,
      },
    })} nodeNames={new Map([['active', 'Analyst'], ['observer', 'Reviewer']])} onClose={vi.fn()} />)

    const progress = screen.getByRole('region', { name: 'Node progress' })
    expect(within(progress).getByText('Bypassed')).toBeInTheDocument()
    expect(within(progress).getByText('Done')).toBeInTheDocument()
  })

  it.each([
    ['completed', 'Completed'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
    ['limit_reached', 'Limit reached'],
  ] as const)('presents the %s terminal outcome in place', (status, label) => {
    render(<TestRunResults run={testRun({ status })} onClose={vi.fn()} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('shows live node and conversation progress in the Test Run workspace', () => {
    render(<TestRunResults run={testRun({
      conversation: {
        state: 'working', entry_agent_id: 'agent-1',
        messages: [{ message_id: 'message-1', sequence: 1, from_agent_id: 'user', to_agent_id: 'agent-1', parts: [{ kind: 'text', text: 'Analyze this.' }], created_at: '2026-09-16T12:00:00Z' }],
      },
    })} nodeNames={new Map([['agent-1', 'Analyst']])} onClose={vi.fn()} />)

    expect(screen.getByText('Task execution in progress…')).toBeInTheDocument()
    expect(screen.getByText('Analyst')).toBeInTheDocument()
    expect(screen.getByText('Agent conversation flow')).toBeInTheDocument()
    expect(screen.getByText('Analyze this.')).toBeInTheDocument()
  })

  it('minimizes and restores the agent conversation flow', async () => {
    const user = userEvent.setup()
    render(<TestRunResults run={testRun({
      conversation: {
        state: 'working', entry_agent_id: 'agent-1',
        messages: [{ message_id: 'message-1', sequence: 1, from_agent_id: 'user', to_agent_id: 'agent-1', parts: [{ kind: 'text', text: 'Analyze this.' }], created_at: '2026-09-16T12:00:00Z' }],
      },
    })} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Minimize Agent conversation flow' }))
    expect(screen.getByText('Analyze this.').closest('div')).toHaveClass('hidden')
    await user.click(screen.getByRole('button', { name: 'Restore Agent conversation flow' }))
    expect(screen.getByText('Analyze this.').closest('div')).not.toHaveClass('hidden')
  })

  it('orders executable nodes by the canvas and omits configuration-only nodes', () => {
    render(<TestRunResults run={testRun({
      execution_summary: {
        node_runs: {
          model: { status: 'completed', output_text: null },
          child: { status: 'skipped', output_text: null },
          parent: { status: 'running', output_text: null },
        },
        started_at: '2026-09-16T12:00:00Z', completed_at: null, cancel_requested_at: null,
      },
    })} nodeNames={new Map([['parent', 'Lead'], ['child', 'Researcher'], ['model', 'OpenAI']])} nodeTypes={new Map([['parent', 'agent'], ['child', 'sub_agent'], ['model', 'model_openai']])} onClose={vi.fn()} />)

    const progress = screen.getByRole('region', { name: 'Node progress' })
    expect(within(progress).getAllByText(/^(Lead|Researcher)$/).map((node) => node.textContent)).toEqual(['Lead', 'Researcher'])
    expect(within(progress).queryByText('OpenAI')).not.toBeInTheDocument()
    expect(within(progress).getByText('Available')).toBeInTheDocument()
  })

  it('names and groups nodes from the tested revision after the draft changes', () => {
    render(<TestRunResults run={testRun({
      execution_summary: {
        nodes: [
          { id: 'published-parent-id', type: 'agent', label: 'Original Lead' },
          { id: 'published-reviewer-id', type: 'sub_agent', label: 'Original Reviewer' },
          { id: 'published-tool-id', type: 'tool_step', label: 'Fetch report' },
          { id: 'published-model-id', type: 'model_openai', label: 'Published model' },
        ],
        node_runs: {
          'published-parent-id': { status: 'completed', output_text: null },
          'published-reviewer-id': { status: 'skipped', output_text: null },
          'published-tool-id': { status: 'completed', output_text: null },
          'published-model-id': { status: 'completed', output_text: null },
          'unknown-node-id': { status: 'completed', output_text: null },
        },
        started_at: null, completed_at: null, cancel_requested_at: null,
      },
    })} nodeNames={new Map([['published-parent-id', 'Renamed Lead']])} onClose={vi.fn()} />)

    const progress = within(screen.getByRole('region', { name: 'Node progress' }))
    expect(progress.getByText('Original Lead')).toBeInTheDocument()
    expect(progress.getByText('Original Reviewer')).toBeInTheDocument()
    expect(progress.getByText('Tool steps')).toBeInTheDocument()
    expect(progress.getByText('Fetch report')).toBeInTheDocument()
    expect(progress.queryByText('Other nodes')).not.toBeInTheDocument()
    expect(progress.queryByText(/Renamed Lead|Published model|published-.*-id|unknown-node-id/)).not.toBeInTheDocument()
  })

  it('loads the tested revision when the run response has no node metadata', async () => {
    const getRevision = vi.spyOn(protocolsApi, 'getRevision').mockResolvedValue({
      id: 'revision-1', protocol_id: 'protocol-1', revision: 1, published_at: '2026-09-16T12:00:00Z',
      graph: {
        nodes: [
          { id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: defaultAgentNodeData('Published agent') },
          { id: 'memory-node-id', type: 'memory', position: { x: 0, y: 0 }, data: defaultMemoryNodeData() },
        ],
        edges: [],
      },
    })
    try {
      const run = testRun()
      run.execution_summary.node_runs['memory-node-id'] = { status: 'completed', output_text: null }
      render(<QueryClientProvider client={new QueryClient()}>
        <ProtocolTestRunResults run={run} onClose={vi.fn()} />
      </QueryClientProvider>)
      const progress = within(await screen.findByRole('region', { name: 'Node progress' }))
      expect(progress.getByText('Published agent')).toBeInTheDocument()
      expect(progress.queryByText(/Memory|Canvas node|memory-node-id/)).not.toBeInTheDocument()
      expect(getRevision).toHaveBeenCalledWith('protocol-1', 'revision-1')
    } finally {
      getRevision.mockRestore()
    }
  })

  it('loads Memory connections from the tested revision when the result only has the saved notes', async () => {
    const getRevision = vi.spyOn(protocolsApi, 'getRevision').mockResolvedValue({
      id: 'revision-1', protocol_id: 'protocol-1', revision: 7, published_at: '2026-09-16T11:59:00Z',
      graph: {
        nodes: [
          { id: 'agent-1', type: 'agent', position: { x: 0, y: 0 }, data: defaultAgentNodeData('Published analyst') },
          { id: 'agent-2', type: 'agent', position: { x: 0, y: 0 }, data: defaultAgentNodeData('Published reviewer') },
          { id: 'private-notes', type: 'memory', position: { x: 0, y: 0 }, data: defaultMemoryNodeData() },
          { id: 'shared-notes', type: 'memory', position: { x: 0, y: 0 }, data: defaultMemoryNodeData() },
        ],
        edges: [
          { id: 'private-1', source: 'private-notes', target: 'agent-1', targetHandle: 'memory' },
          { id: 'shared-1', source: 'shared-notes', target: 'agent-1', targetHandle: 'memory' },
          { id: 'shared-2', source: 'shared-notes', target: 'agent-2', targetHandle: 'memory' },
        ],
      },
    })
    try {
      const run = testRun({
        memories: [
          { node_id: 'private-notes', node_label: 'Personal notes', contributions: [] },
          { node_id: 'shared-notes', node_label: 'Shared notes', contributions: [] },
        ],
      })
      run.execution_summary.nodes = [{ id: 'agent-1', type: 'agent', label: 'Published analyst' }]
      render(<QueryClientProvider client={new QueryClient()}>
        <ProtocolTestRunResults run={run} nodeNames={new Map([['agent-1', 'Draft analyst']])} onClose={vi.fn()} />
      </QueryClientProvider>)

      const memory = within(await screen.findByRole('region', { name: 'Memory' }))
      expect(await memory.findByText('Private to Published analyst')).toBeVisible()
      expect(memory.getByText('Shared with Published analyst, Published reviewer')).toBeVisible()
      expect(getRevision).toHaveBeenCalledWith('protocol-1', 'revision-1')
    } finally {
      getRevision.mockRestore()
    }
  })

  it('collapses node progress and calls an unused Sub-Agent not invoked after the run', async () => {
    const user = userEvent.setup()
    const nodeNames = new Map([['child', 'Researcher']])
    const nodeTypes = new Map([['child', 'sub_agent']])
    const execution_summary = {
      node_runs: { child: { status: 'skipped' as const, output_text: null } },
      started_at: '2026-09-16T12:00:00Z', completed_at: null, cancel_requested_at: null,
    }
    const { rerender } = render(<TestRunResults run={testRun({ execution_summary })} nodeNames={nodeNames} nodeTypes={nodeTypes} onClose={vi.fn()} />)

    const progressToggle = screen.getByRole('button', { name: /Node progress/ })
    await user.click(progressToggle)
    expect(progressToggle).toHaveAttribute('aria-expanded', 'false')

    rerender(<TestRunResults run={testRun({ status: 'completed', execution_summary: { ...execution_summary, completed_at: '2026-09-16T12:00:08Z' } })} nodeNames={nodeNames} nodeTypes={nodeTypes} onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Node progress/ }))
    expect(screen.getByText('Not invoked')).toBeInTheDocument()
  })

  it('shows a captured metric alongside downstream task progress', () => {
    render(<TestRunResults run={testRun({
      observations: [
        { metric_id: 'quality', metric_name: 'Quality', value_type: 'number', status: 'measured', value: 0.42, error: null, attempt_id: 'run-1', producer: { ...producer, binding_id: 'quality-from-agent-b' }, input_provenance: {} },
      ],
      execution_summary: {
        node_runs: {
          'agent-b': { status: 'completed', output_text: 'Intermediate answer' },
          'agent-c': { status: 'running', output_text: null },
        },
        started_at: '2026-09-16T12:00:00Z', completed_at: null, cancel_requested_at: null,
      },
    })} onClose={vi.fn()} />)

    expect(screen.getByText('Task execution in progress…')).toBeInTheDocument()
    expect(screen.getByText('Metric observations')).toBeInTheDocument()
    expect(screen.getByText('Quality')).toBeInTheDocument()
    expect(screen.getByText('0.42')).toBeInTheDocument()
  })

  it('shows an opaque reported tool result without scalar formatting', () => {
    render(<TestRunResults run={testRun({
      status: 'completed',
      observations: [
        {
          metric_id: 'report', metric_name: 'Reviewer report', value_type: 'number', status: 'measured',
          value: '{"labels":["safe","complete"]}', error: null, attempt_id: 'run-1',
          producer: { ...producer, binding_id: 'reported-tool' }, input_provenance: {},
        },
      ],
    })} onClose={vi.fn()} />)

    expect(screen.getByText('{"labels":["safe","complete"]}')).toBeInTheDocument()
  })

  it('transitions in place from metric calculation to a partial result with inspectable evidence', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<TestRunResults run={testRun({ status: 'finalizing' })} onClose={vi.fn()} />)
    expect(screen.getByText('Calculating metrics…')).toBeInTheDocument()

    rerender(<TestRunResults run={testRun({
      status: 'completed',
      observations: [
        { metric_id: 'cost', metric_name: 'Cost', value_type: 'number', status: 'measured', value: 1.25, error: null, attempt_id: 'run-1', producer, input_provenance: {} },
        { metric_id: 'quality', metric_name: 'Quality', value_type: 'number', status: 'failed', value: null, error: 'Evaluator crashed.', attempt_id: 'run-1', producer: { ...producer, binding_id: 'quality-tool', binding_config: { tool_name: 'score' } }, input_provenance: {} },
        { metric_id: 'slow', metric_name: 'Slow metric', value_type: 'number', status: 'timed_out', value: null, error: 'Administrative timeout.', attempt_id: 'run-1', producer, input_provenance: {} },
        { metric_id: 'stopped', metric_name: 'Stopped metric', value_type: 'number', status: 'cancelled', value: null, error: 'Evaluation was cancelled.', attempt_id: 'run-1', producer, input_provenance: {} },
      ],
      artifacts: [{ artifact_key: 'details', kind: 'diagnostics', payload: { rows: 12 }, attempt_id: 'run-1', producer: { ...producer, binding_id: 'quality-tool' }, input_provenance: {} }],
      execution_summary: { node_runs: { 'agent-1': { status: 'completed', output_text: 'Final answer' } }, started_at: '2026-09-16T12:00:00Z', completed_at: '2026-09-16T12:00:08Z', cancel_requested_at: null },
      resources: {
        task: { duration_seconds: 8, cost_usd: 1.25 },
        evaluation: { duration_seconds: 2, cost_usd: null },
        total: { duration_seconds: 10, cost_usd: null },
      },
    })} nodeNames={new Map([['agent-1', 'Analyst']])} onClose={vi.fn()} />)

    expect(screen.getByText('Partially evaluated')).toBeInTheDocument()
    expect(screen.getByText('Task')).toBeInTheDocument()
    expect(screen.getByText('Evaluation')).toBeInTheDocument()
    expect(screen.getByText('Combined')).toBeInTheDocument()
    expect(screen.getByText('8.0 sec')).toBeInTheDocument()
    expect(screen.getByText('2.0 sec')).toBeInTheDocument()
    expect(screen.getByText('10 sec')).toBeInTheDocument()
    expect(screen.getByText('$1.25')).toBeInTheDocument()
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(screen.getByText('Evaluator crashed.')).toBeInTheDocument()
    expect(screen.getAllByText('Timed out').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0)
    await user.click(screen.getByText('Analyst'))
    expect(screen.getByText('Final answer')).toBeInTheDocument()
    await user.click(screen.getAllByText('Provenance and diagnostics')[1])
    expect(screen.getByText('1 linked evaluation artifact shown below.')).toBeInTheDocument()
    await user.click(screen.getByText('Evaluation artifacts'))
    expect(screen.getByText(/producer quality-tool/)).toBeInTheDocument()
    expect(screen.getByText(/"rows": 12/)).toBeInTheDocument()
  })

  it('updates retained evidence when a later poll detects relevant edits', () => {
    const { rerender } = render(<TestRunResults run={testRun({ status: 'cancelled' })} onClose={vi.fn()} />)
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()

    rerender(<TestRunResults run={testRun({
      status: 'cancelled',
      freshness: { out_of_date: true, reasons: ['canvas', 'measurement_plan'] },
    })} onClose={vi.fn()} />)

    expect(screen.getByText('Cancelled')).toBeInTheDocument()
    expect(screen.getAllByText('Out of date')).toHaveLength(2)
    expect(screen.getByText(/canvas and measurement plan have changed/i)).toBeInTheDocument()
    expect(screen.getByText(/Published revision 7/)).toBeInTheDocument()
  })

  it('closes its window without changing the active Test Run', async () => {
    const close = vi.fn()
    const refresh = vi.fn()
    const user = userEvent.setup()
    function Workspace() {
      const [open, setOpen] = useState(true)
      return open
        ? <TestRunResults run={testRun()} onClose={() => { close(); setOpen(false) }} />
        : <ReopenTestRunResultsButton onOpen={() => setOpen(true)} refresh={refresh} />
    }
    render(<Workspace />)

    await user.click(screen.getByRole('button', { name: 'Close Test Run Results' }))
    expect(close).toHaveBeenCalledOnce()
    expect(screen.queryByLabelText('Test Run Results')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Test Run Results' }))
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.getByLabelText('Test Run Results')).toBeInTheDocument()
    expect(screen.getByText('Task execution in progress…')).toBeInTheDocument()
  })

  it('minimizes, restores, and moves the results window', async () => {
    const user = userEvent.setup()
    render(<TestRunResults run={testRun()} onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Minimize Test Run Results' }))
    expect(screen.queryByText('Task execution in progress…')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Restore Test Run Results' }))
    expect(screen.getByText('Task execution in progress…')).toBeInTheDocument()

    const panel = screen.getByLabelText('Test Run Results')
    const handle = screen.getByLabelText('Move Test Run Results')
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 140, clientY: 125 })
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(panel).toHaveStyle({ transform: 'translate3d(40px, 25px, 0)' })
  })

  it('keeps the drag header inside the canvas when a top-aligned minimized window is restored', async () => {
    const user = userEvent.setup()
    render(<TestRunResults run={testRun()} onClose={vi.fn()} />)
    const panel = screen.getByLabelText('Test Run Results')
    const handle = screen.getByLabelText('Move Test Run Results')
    const boundary = document.createElement('div')
    Object.defineProperty(panel, 'offsetParent', { configurable: true, get: () => boundary })
    boundary.getBoundingClientRect = () => ({
      x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}),
    }) as DOMRect
    panel.getBoundingClientRect = () => {
      const minimized = screen.queryByRole('button', { name: 'Restore Test Run Results' }) !== null
      const match = panel.style.transform.match(/translate3d\((-?\d+)px, (-?\d+)px/)
      const offsetX = Number(match?.[1] ?? 0)
      const offsetY = Number(match?.[2] ?? 0)
      const height = minimized ? 80 : 600
      const top = (minimized ? 720 : 200) + offsetY
      const left = 300 + offsetX
      return { x: left, y: top, top, left, right: left + 700, bottom: top + height, width: 700, height, toJSON: () => ({}) } as DOMRect
    }

    await user.click(screen.getByRole('button', { name: 'Minimize Test Run Results' }))
    await waitFor(() => expect(panel).toHaveStyle({ transform: 'translate3d(0px, -520px, 0)' }))
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 300, clientY: 200 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300, clientY: 0 })
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(panel).toHaveStyle({ transform: 'translate3d(0px, -720px, 0)' })
    await user.click(screen.getByRole('button', { name: 'Restore Test Run Results' }))

    await waitFor(() => expect(panel).toHaveStyle({ transform: 'translate3d(0px, -200px, 0)' }))
  })

  it('minimizes in place instead of dropping to the bottom anchor', async () => {
    const user = userEvent.setup()
    render(<TestRunResults run={testRun()} onClose={vi.fn()} />)
    const panel = screen.getByLabelText('Test Run Results')
    const boundary = document.createElement('div')
    Object.defineProperty(panel, 'offsetParent', { configurable: true, get: () => boundary })
    boundary.getBoundingClientRect = () => ({
      x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}),
    }) as DOMRect
    panel.getBoundingClientRect = () => {
      const minimized = screen.queryByRole('button', { name: 'Restore Test Run Results' }) !== null
      const match = panel.style.transform.match(/translate3d\((-?\d+)px, (-?\d+)px/)
      const offsetX = Number(match?.[1] ?? 0)
      const offsetY = Number(match?.[2] ?? 0)
      const height = minimized ? 80 : 600
      const top = (minimized ? 720 : 200) + offsetY
      const left = 300 + offsetX
      return { x: left, y: top, top, left, right: left + 700, bottom: top + height, width: 700, height, toJSON: () => ({}) } as DOMRect
    }

    await user.click(screen.getByRole('button', { name: 'Minimize Test Run Results' }))

    await waitFor(() => expect(panel).toHaveStyle({ transform: 'translate3d(0px, -520px, 0)' }))
  })
})
