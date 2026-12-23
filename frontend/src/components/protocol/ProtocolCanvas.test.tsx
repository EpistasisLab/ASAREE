import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRef } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { datasetsApi, experimentsApi, mcpServersApi, personasApi, protocolsApi, skillsApi } from '@/api/client'
import { protocolGraphQueryKey } from '@/lib/protocolGraph'
import type { FactorBindingDiscrepancy } from '@/lib/factorBindings'
import type { Experiment } from '@/types/experiments'
import {
  defaultAgentNodeData,
  defaultAnthropicModelNodeData,
  defaultCriticGateNodeData,
  defaultDatasetNodeData,
  defaultMemoryNodeData,
  defaultMcpToolNodeData,
  defaultOutputParserNodeData,
  defaultPersonaNodeData,
  defaultReasonActPatternNodeData,
  defaultScriptNodeData,
  type AgentNodeData,
  type Protocol,
  type ProtocolGraph,
  type ProtocolNode,
  type ProtocolRun,
  type TestRun,
} from '@/types/protocols'
import { ProtocolCanvas, type ProtocolCanvasHandle } from './ProtocolCanvas'

vi.mock('./PythonCodeEditor', () => ({
  PythonCodeEditor: ({ value }: { value: string }) => <textarea aria-label="Python code" value={value} readOnly />,
}))

function renderCanvas(
  graph: ProtocolGraph,
  experimentId: string | null = null,
  publishedRevision: number | null = null,
  canvasProps: {
    protocol?: Protocol
    regenerationRequired?: boolean
    unboundFactors?: string[]
    bindingDiscrepancies?: FactorBindingDiscrepancy[]
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const canvasRef = createRef<ProtocolCanvasHandle>()
  const result = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReactFlowProvider>
          <div style={{ width: 1000, height: 800 }}>
            <ProtocolCanvas
              ref={canvasRef}
              protocolId="protocol-1"
              experimentId={experimentId}
              initialGraph={graph}
              hasUnpublishedChanges={publishedRevision !== null}
              publishedRevision={publishedRevision}
              {...canvasProps}
            />
          </div>
        </ReactFlowProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { client, canvasRef, ...result }
}

function protocolRun(overrides: Partial<ProtocolRun> = {}): ProtocolRun {
  return {
    id: 'production-run',
    protocol_id: 'protocol-1',
    status: 'running',
    node_runs: {},
    conversation: null,
    error: null,
    replicate_label: 'replicate-1',
    replicate_result_id: 'replicate-result-1',
    factor_values: {},
    design_revision_id: 'design-revision-1',
    protocol_revision_id: 'protocol-revision-1',
    target_node_id: null,
    cancel_requested_at: null,
    created_at: '2026-10-01T12:00:00Z',
    updated_at: '2026-10-01T12:00:00Z',
    observations: [],
    artifacts: [],
    ...overrides,
  }
}

function protocolFixture(overrides: Partial<Protocol> = {}): Protocol {
  return {
    id: 'protocol-1',
    name: 'Protocol',
    description: null,
    experiment_id: 'experiment-1',
    graph: { nodes: [], edges: [] },
    published_revision_id: 'protocol-revision-1',
    published_revision: 1,
    has_unpublished_changes: false,
    created_at: '2026-10-01T12:00:00Z',
    updated_at: '2026-10-01T12:00:00Z',
    ...overrides,
  }
}

function testRun(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: 'test-run',
    protocol_id: 'protocol-1',
    status: 'completed',
    error: null,
    protocol_revision_id: 'protocol-revision-1',
    created_at: '2026-09-30T12:00:00Z',
    updated_at: '2026-09-30T12:01:00Z',
    observations: [],
    artifacts: [],
    conversation: null,
    tested_published_revision: null,
    freshness: { out_of_date: false, reasons: [] },
    resources: {
      task: { duration_seconds: null, cost_usd: null },
      evaluation: { duration_seconds: null, cost_usd: null },
      total: { duration_seconds: null, cost_usd: null },
    },
    execution_summary: {
      node_runs: {},
      started_at: null,
      completed_at: '2026-09-30T12:01:00Z',
      cancel_requested_at: null,
    },
    ...overrides,
  }
}

describe('ProtocolCanvas connector adds', () => {
  afterEach(() => vi.unstubAllGlobals())

  beforeEach(() => {
    vi.stubGlobal('DOMMatrixReadOnly', class {
      m22 = 1
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      toJSON: () => ({}),
    })
    vi.stubGlobal('ResizeObserver', class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe(target: Element) {
        this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    })
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([])
    vi.spyOn(protocolsApi, 'update').mockImplementation(async (_id, { graph }) => ({
      id: 'protocol-1',
      name: 'Protocol',
      description: null,
      experiment_id: null,
      graph: graph!,
      published_revision_id: null,
      published_revision: null,
      has_unpublished_changes: true,
      created_at: '',
      updated_at: '',
    }))
    // Stands in for the server applying a factor save as its two writes, in
    // one transaction, so the checks below can keep observing those writes.
    vi.spyOn(protocolsApi, 'saveFactors').mockImplementation(async (id, { factors, graph }) => {
      const fresh = await experimentsApi.get('experiment-1')
      const experiment = await experimentsApi.update('experiment-1', { design_spec: { ...fresh.design_spec, factors } })
      const protocol = await protocolsApi.update(id, { graph })
      return { protocol, experiment: experiment ?? fresh }
    })
  })

  it('adds a chosen persona through the filtered drawer and keeps its inspector read-only', async () => {
    vi.spyOn(personasApi, 'list').mockResolvedValue([])
    const { client } = renderCanvas({
      nodes: [{ id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') }],
      edges: [],
    })
    const agent = document.querySelector<HTMLElement>('[data-testid="rf__node-agent"]')!
    fireEvent.click(agent.querySelector<HTMLButtonElement>('button[aria-label="Add Persona"]')!)
    expect(screen.getByPlaceholderText('Search node types…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Skills/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Personas/ }))
    expect(screen.getByPlaceholderText('Search personas…')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Analyst/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add persona node' }))
    await waitFor(() => {
      const graph = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
      const persona = graph.nodes.find(node => node.type === 'persona')!
      expect(persona.data.config).toMatchObject({ persona_ids: ['01-analyst'], enabled: true })
      expect(graph.edges).toEqual([expect.objectContaining({ source: persona.id, target: 'agent', targetHandle: 'persona' })])
    })
    const inspector = await screen.findByRole('dialog')
    expect(within(inspector).getByRole('switch', { name: 'Enabled' })).toBeInTheDocument()
    expect(within(inspector).queryByRole('textbox', { name: 'Persona text' })).not.toBeInTheDocument()
    expect(within(inspector).queryByRole('button', { name: /Upload|Choose.*file|Manage personas/ })).not.toBeInTheDocument()
  })

  it('shows the bypass marker on the canvas Agent badge', async () => {
    const run = protocolRun({
      status: 'completed',
      node_runs: { observer: { status: 'completed', bypassed: true, output_text: 'Upstream answer' } },
    })
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([run])
    vi.spyOn(protocolsApi, 'getRun').mockResolvedValue(run)
    renderCanvas({
      nodes: [{ id: 'observer', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Observer') }],
      edges: [],
    })
    await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-testid="rf__node-observer"]')
      expect(node).not.toBeNull()
      expect(within(node!).getByText('Bypassed')).toBeInTheDocument()
    })
  })

  it('shows the bypass marker on a disabled Critic Gate badge', async () => {
    const run = protocolRun({
      status: 'completed',
      node_runs: { gate: { status: 'completed', bypassed: true, approved: null, output_text: 'READY' } },
    })
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([run])
    vi.spyOn(protocolsApi, 'getRun').mockResolvedValue(run)
    renderCanvas({
      nodes: [{ id: 'gate', type: 'critic_gate', position: { x: 100, y: 100 }, data: defaultCriticGateNodeData('Marker reviewer') }],
      edges: [],
    })
    await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-testid="rf__node-gate"]')
      expect(node).not.toBeNull()
      expect(within(node!).getByText('Bypassed')).toBeInTheDocument()
    })
  })

  it.each(['sub_agent_selection', 'sub_agent_toggle'] as const)('creates a %s Sub-Agent factor from the node hover menu and preserves connected nodes', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)
    vi.spyOn(skillsApi, 'list').mockResolvedValue([])
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        ...['a', 'b'].map((id) => ({ id, type: 'sub_agent', position: { x: 100, y: 0 }, data: { ...defaultAgentNodeData(`Worker ${id}`), active: false } })),
      ],
      edges: ['a', 'b'].map((id) => ({ id, source: id, target: 'agent', targetHandle: 'sub_agents' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'sub_agent_toggle' ? 'All sub-agents on/off' : 'Sub-Agent levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Sub-Agents', level_type: mode, levels: mode === 'sub_agent_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'sub_agent_toggle' ? ['All enabled', 'All disabled'] : ['Worker a', 'Worker b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ sub_agent_selection: 'Writer:Sub-Agents' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.sub_agent_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'sub_agent')).toHaveLength(2)
    })
  })

  it.each([
    { label: 'Memory on/off', type: 'boolean', path: 'config.enabled', levels: [false, true], defaultLabels: ['Disabled', 'Enabled'] },
    { label: 'Memory levels', type: 'string', path: 'config.preset', levels: ['short_summary', 'summary'], defaultLabels: ['Short summary', 'Summary'] },
  ])('creates $label with custom labels on a shared Memory node from its hover menu', async ({ label, type, path, levels, defaultLabels }) => {
    let experiment: Experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      experiment = { ...experiment, ...patch }
      return experiment
    })
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'a', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Researcher') },
        { id: 'b', type: 'agent', position: { x: 300, y: 200 }, data: defaultAgentNodeData('Reviewer') },
        { id: 'memory', type: 'memory', position: { x: 100, y: 0 }, data: defaultMemoryNodeData() },
      ],
      edges: ['a', 'b'].map((target) => ({ id: 'memory-' + target, source: 'memory', target, targetHandle: 'memory' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-memory"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Applies to Researcher, Reviewer')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Memory behavior' })).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: label }))
    if (path === 'config.enabled') expect(within(dialog).getByText(/Memory on summarizes older turns and saves findings/)).toBeInTheDocument()
    const labelInputs = within(dialog).getAllByRole('textbox', { name: /level \d+ label/i })
    expect(labelInputs.map((input) => (input as HTMLInputElement).value)).toEqual(defaultLabels)
    const saveButton = within(dialog).getByRole('button', { name: 'Save factor' })
    fireEvent.change(labelInputs[0], { target: { value: ' ' } })
    expect(saveButton).toBeDisabled()
    fireEvent.change(labelInputs[0], { target: { value: ` ${defaultLabels[1]} ` } })
    expect(saveButton).toBeDisabled()
    fireEvent.change(labelInputs[0], { target: { value: ' Custom baseline ' } })
    fireEvent.click(saveButton)
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({
      design_spec: expect.objectContaining({
        factors: [expect.objectContaining({ level_type: type, levels, level_labels: ['Custom baseline', ...defaultLabels.slice(1)] })],
      }),
    })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((item) => item.id === 'memory')?.data.factor_bindings?.[path]).toBeTruthy()
      expect(persisted?.nodes.find((item) => item.id === 'a')?.data.factor_bindings).toBeUndefined()
      expect(persisted?.nodes.find((item) => item.id === 'b')?.data.factor_bindings).toBeUndefined()
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(makeFactor!)
    const reopened = await screen.findByRole('dialog')
    expect(within(reopened).getByRole('textbox', { name: 'Level 1 label' })).toHaveValue('Custom baseline')
  })

  it('restores retired recent-turn settings and keeps the controls out of Memory and Reason + Act', async () => {
    const user = userEvent.setup()
    const roles = [
      { id: 'writer', label: 'Writer', enabled: true, window: 5 },
      { id: 'reviewer', label: 'Reviewer', enabled: true, window: null },
      { id: 'editor', label: 'Editor', enabled: false, window: 4 },
    ]
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'memory', type: 'memory', position: { x: 0, y: 0 }, data: defaultMemoryNodeData() },
        ...roles.flatMap<ProtocolNode>(({ id, label, enabled, window }) => [
          { id, type: 'agent', position: { x: 0, y: 0 }, data: defaultAgentNodeData(label) },
          { id: id + '-pattern', type: 'pattern_reason_act', position: { x: 0, y: 0 }, data: {
            ...defaultReasonActPatternNodeData(label + ' pattern'),
            config: { ...defaultReasonActPatternNodeData().config, include_scratchpad: enabled, scratchpad_window: window, observation_format: 'summarized' },
          } },
        ]),
      ],
      edges: roles.flatMap(({ id }) => [
        { id: id + '-memory', source: 'memory', target: id, targetHandle: 'memory' },
        { id: id + '-edge', source: id + '-pattern', target: id, targetHandle: 'architectural_pattern' },
      ]),
    }
    const { client } = renderCanvas(graph)

    fireEvent.doubleClick(screen.getByTestId('rf__node-memory'))
    const memory = within(await screen.findByRole('dialog'))
    expect(memory.getByText(/Up to one paragraph/)).toBeInTheDocument()
    await user.click(memory.getByRole('button', { name: 'Summary' }))
    expect(memory.getByText(/Up to four paragraphs/)).toBeInTheDocument()
    expect(memory.getByText('Shared memory · Writer, Reviewer, Editor')).toBeInTheDocument()
    expect(memory.queryByText(/recent turns|Reason \+ Act settings/i)).not.toBeInTheDocument()
    await user.click(memory.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.doubleClick(screen.getByTestId('rf__node-writer-pattern'))
    const pattern = within(await screen.findByRole('dialog', { name: 'Writer pattern' }))
    expect(pattern.queryByText(/advanced|recent turns/i)).not.toBeInTheDocument()
    fireEvent.change(pattern.getByRole('spinbutton', { name: 'Max iterations' }), { target: { value: '25' } })
    await user.click(pattern.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'writer-pattern')?.data.config).toMatchObject({
        max_iterations: 25, include_scratchpad: true, scratchpad_window: 5, observation_format: 'raw',
      })
      expect(persisted?.nodes.find((node) => node.id === 'reviewer-pattern')?.data.config).toMatchObject({
        include_scratchpad: true, scratchpad_window: 10,
      })
      expect(persisted?.nodes.find((node) => node.id === 'editor-pattern')?.data.config).toMatchObject({
        include_scratchpad: true, scratchpad_window: 10,
      })
    })
  })

  it('sends the selected Memory behavior in a published Test Run', async () => {
    const user = userEvent.setup()
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        { id: 'memory', type: 'memory', position: { x: 100, y: 0 }, data: {
          ...defaultMemoryNodeData(),
          config: { preset: 'summary', enabled: true, behavior: 'rolling_summary_and_sharing' },
          factor_bindings: { 'config.behavior': 'Memory behavior' },
        } },
      ],
      edges: [{ id: 'memory-agent', source: 'memory', target: 'agent', targetHandle: 'memory' }],
    }
    vi.spyOn(protocolsApi, 'get').mockResolvedValue({
      id: 'protocol-1', published_revision_id: 'revision-1', published_revision: 1, graph,
    } as Awaited<ReturnType<typeof protocolsApi.get>>)
    vi.spyOn(protocolsApi, 'getRevision').mockResolvedValue({
      id: 'revision-1', graph,
    } as Awaited<ReturnType<typeof protocolsApi.getRevision>>)
    const start = vi.spyOn(protocolsApi, 'testRun').mockResolvedValue(testRun())
    renderCanvas(graph, null, 1)

    await user.click(screen.getByRole('button', { name: 'Test Run' }))
    const published = await screen.findByText('Published Memory · run published v1')
    await user.click(within(published.parentElement!).getByRole('combobox', { name: 'Memory behavior' }))
    await user.click(await screen.findByRole('option', { name: 'Rolling summary only' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Test Run (published v1)' }))
    await waitFor(() => expect(start).toHaveBeenCalledWith('protocol-1', {
      memory_selections: { 'Memory behavior': 'rolling_summary' },
    }))
  })

  it.each(['skill_selection', 'skill_toggle'] as const)('creates a %s skill factor from a shared node and binds every connected Agent', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)
    vi.spyOn(skillsApi, 'list').mockResolvedValue([])
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        { id: 'other', type: 'agent', position: { x: 300, y: 200 }, data: defaultAgentNodeData('Other') },
        ...['a', 'b'].map((id) => ({ id, type: 'skill', position: { x: 100, y: 0 }, data: { label: `Skill ${id}`, config: { skill_id: id, skill_name: `Skill ${id}` } } })),
      ],
      edges: ['a', 'b'].flatMap((id) => ['agent', 'other'].map((target) => ({ id: `${id}-${target}`, source: id, target, targetHandle: 'skill' }))),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'skill_toggle' ? 'All skills on/off' : 'Skill levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Skills', level_type: mode, levels: mode === 'skill_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'skill_toggle' ? ['All enabled', 'All disabled'] : ['Skill a', 'Skill b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ skill_selection: 'Writer:Skills' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.skill_factor_mode).toBe(mode)
      expect(persisted?.nodes.find((node) => node.id === 'other')?.data.factor_bindings).toEqual({ skill_selection: 'Writer:Skills' })
      expect(persisted?.nodes.find((node) => node.id === 'other')?.data.skill_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'skill')).toHaveLength(2)
    })
  })

  it.each(['persona_selection', 'persona_toggle'] as const)('creates a %s persona factor from a shared node and binds every connected Agent', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)

    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        { id: 'other', type: 'agent', position: { x: 300, y: 200 }, data: defaultAgentNodeData('Other') },
        ...['a', 'b'].map((id) => ({ id, type: 'persona', position: { x: 100, y: 0 }, data: { label: `Persona ${id}`, config: { mode: 'library' as const, persona_id: id, persona_text: `Instructions ${id}`, persona_label: `Persona ${id}` } } })),
      ],
      edges: ['a', 'b'].flatMap((id) => ['agent', 'other'].map((target) => ({ id: `${id}-${target}`, source: id, target, targetHandle: 'persona' }))),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'persona_toggle' ? 'All personas on/off' : 'Persona levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Personas', level_type: mode, levels: mode === 'persona_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'persona_toggle' ? ['All enabled', 'All disabled'] : ['Persona a', 'Persona b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ persona_selection: 'Writer:Personas' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.persona_factor_mode).toBe(mode)
      expect(persisted?.nodes.find((node) => node.id === 'other')?.data.factor_bindings).toEqual({ persona_selection: 'Writer:Personas' })
      expect(persisted?.nodes.find((node) => node.id === 'other')?.data.persona_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'persona')).toHaveLength(2)
    })
  })

  it.each(['tool_selection', 'tool_toggle'] as const)('creates a %s tool factor from the node hover menu and preserves connected nodes', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)
    vi.spyOn(mcpServersApi, 'list').mockResolvedValue([])
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        ...['a', 'b'].map((id) => ({ id, type: 'mcp_tool', position: { x: 100, y: 0 }, data: { label: `Tool ${id}`, config: { server_id: id, server_name: `Server ${id}`, tool_names: ['run'] } } })),
      ],
      edges: ['a', 'b'].map((id) => ({ id, source: id, target: 'agent', targetHandle: 'tool' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'tool_toggle' ? 'All tools on/off' : 'Tool levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Tools', level_type: mode, levels: mode === 'tool_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'tool_toggle' ? ['All enabled', 'All disabled'] : ['Tool a', 'Tool b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ tool_selection: 'Writer:Tools' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.tool_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'mcp_tool')).toHaveLength(2)
    })
  })

  it.each(['script_selection', 'script_toggle'] as const)('creates a %s script factor from the node hover menu and preserves connected nodes', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        ...['a', 'b'].map((id) => ({ id, type: 'script', position: { x: 100, y: 0 }, data: { label: `Script ${id}`, config: { name: `Script ${id}`, language: 'python', code: 'print(1)'  } } })),
      ],
      edges: ['a', 'b'].map((id) => ({ id, source: id, target: 'agent', targetHandle: 'tool' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'script_toggle' ? 'All scripts on/off' : 'Script levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Scripts', level_type: mode, levels: mode === 'script_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'script_toggle' ? ['All enabled', 'All disabled'] : ['Script a', 'Script b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ script_selection: 'Writer:Scripts' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.script_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'script')).toHaveLength(2)
    })
  })

  it('creates and removes a whole-pattern factor from the Pattern toolbar, clearing every shared Agent override', async () => {
    let experiment: Experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      experiment = { ...experiment, ...patch }
      return experiment
    })
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        { id: 'other', type: 'agent', position: { x: 300, y: 200 }, data: defaultAgentNodeData('Other') },
        { id: 'pattern', type: 'pattern_reason_act', position: { x: 100, y: 0 }, data: defaultReasonActPatternNodeData() },
      ],
      edges: ['agent', 'other'].map((target) => ({ id: `pattern-${target}`, source: 'pattern', target, targetHandle: 'architectural_pattern' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const toolbar = () => document.querySelector<HTMLButtonElement>('[data-testid="rf__node-pattern"] button[aria-label="Make experimental factor"]')!
    fireEvent.click(toolbar())
    await screen.findByRole('dialog', { name: 'Pattern factor' })
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [expect.objectContaining({ name: 'Reason + Act:Pattern levels', level_type: 'pattern' })] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ pattern_override: 'Reason + Act:Pattern levels' })
      expect(persisted.nodes.find((node) => node.id === 'other')?.data.factor_bindings).toEqual({ pattern_override: 'Reason + Act:Pattern levels' })
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.pattern_override).toEqual({ execution_pattern: 'reason_act', pattern_params: { reason_act: graph.nodes.find((node) => node.id === 'pattern')!.data.config } })
      expect(persisted.nodes.find((node) => node.id === 'pattern')?.data.factor_bindings).toBeUndefined()
      expect(persisted.edges).toHaveLength(2)
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    fireEvent.click(toolbar())
    fireEvent.click(await screen.findByRole('button', { name: 'Remove factor' }))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({})
      expect(persisted.nodes.find((node) => node.id === 'other')?.data.factor_bindings).toEqual({})
      expect(persisted.nodes.find((node) => node.id === 'other')?.data.pattern_override).toBeUndefined()
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.pattern_override).toBeUndefined()
      expect(experiment.design_spec?.factors).toEqual([])
    })
  })

  it.each(['dataset_selection', 'dataset_toggle'] as const)('creates a %s dataset factor from the node hover menu and preserves connected nodes', async (mode) => {
    const experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue(experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockResolvedValue(experiment)
    vi.spyOn(datasetsApi, 'list').mockResolvedValue([])
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: defaultAgentNodeData('Writer') },
        ...['a', 'b'].map((id) => ({ id, type: 'dataset', position: { x: 100, y: 0 }, data: { label: `Dataset ${id}`, config: { dataset_id: id, dataset_name: `Dataset ${id}` } } })),
      ],
      edges: ['a', 'b'].map((id) => ({ id, source: id, target: 'agent', targetHandle: 'dataset' })),
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    const makeFactor = document.querySelector<HTMLButtonElement>('[data-testid="rf__node-a"] button[aria-label="Make experimental factor"]')
    expect(makeFactor).not.toBeNull()
    fireEvent.click(makeFactor!)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: mode === 'dataset_toggle' ? 'All datasets on/off' : 'Dataset levels' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [{ name: 'Writer:Datasets', level_type: mode, levels: mode === 'dataset_toggle' ? [['a', 'b'], []] : [['a'], ['b']], level_labels: mode === 'dataset_toggle' ? ['All enabled', 'All disabled'] : ['Dataset a', 'Dataset b'] }] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({ dataset_selection: 'Writer:Datasets' })
      expect(persisted?.nodes.find((node) => node.id === 'agent')?.data.dataset_factor_mode).toBe(mode)
      expect(persisted?.nodes.filter((node) => node.type === 'dataset')).toHaveLength(2)
    })
  })

  it.each(['dataset', 'resource', 'tool'])('removes a Dataset factor on %s without enabling unrelated Tools or Scripts', async (handle) => {
    let experiment: Experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [{ name: 'Datasets', level_type: 'dataset_toggle', levels: [['dataset-id'], []], level_labels: ['All enabled', 'All disabled'] }], metrics: [] },
      measurement_plan: null, dataset_ids: ['dataset-id'], dataset_id: 'dataset-id',
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
    vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      experiment = { ...experiment, ...patch }
      return experiment
    })
    vi.spyOn(datasetsApi, 'list').mockResolvedValue([])
    vi.spyOn(mcpServersApi, 'list').mockResolvedValue([])
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 100, y: 200 }, data: { ...defaultAgentNodeData('Writer'), dataset_selection: ['dataset-id'], dataset_factor_mode: 'dataset_toggle', factor_bindings: { dataset_selection: 'Datasets' } } },
        { id: 'dataset', type: 'dataset', position: { x: 100, y: 0 }, data: { ...defaultDatasetNodeData(), config: { dataset_id: 'dataset-id', dataset_name: 'Dataset', enabled: false } } },
        { id: 'tool', type: 'mcp_tool', position: { x: 300, y: 0 }, data: { label: 'Tool', config: { server_id: 'server', server_name: 'Server', tool_names: ['run'], enabled: false } } },
        { id: 'script', type: 'script', position: { x: 500, y: 0 }, data: { ...defaultScriptNodeData(), config: { name: 'Script', language: 'python', code: 'print(1)', enabled: false } } },
      ],
      edges: [
        { id: 'dataset-edge', source: 'dataset', target: 'agent', targetHandle: handle },
        ...['tool', 'script'].map((id) => ({ id: `${id}-edge`, source: id, target: 'agent', targetHandle: 'tool' })),
      ],
    }
    const { client } = renderCanvas(graph, 'experiment-1')
    await waitFor(() => expect(client.getQueryData<Experiment>(['experiments', 'experiment-1'])?.design_spec?.factors?.[0]?.name).toBe('Datasets'))
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-testid="rf__node-dataset"] button[aria-label="Make experimental factor"]')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove factor' }))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.factor_bindings).toEqual({})
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.dataset_selection).toBeUndefined()
      expect(persisted.nodes.find((node) => node.id === 'agent')?.data.dataset_factor_mode).toBeUndefined()
      expect(persisted.nodes.find((node) => node.id === 'dataset')?.data.config).toMatchObject({ enabled: true })
      for (const id of ['tool', 'script']) {
        expect(persisted.nodes.find((node) => node.id === id)?.data.config).toEqual(graph.nodes.find((node) => node.id === id)?.data.config)
      }
      expect(experiment.design_spec?.factors).toEqual([])
    })
  })

  it.each([null, 1])('selects a draft row for Publish & Test Run with published version %s', async publishedRevision => {
    const dataset = defaultDatasetNodeData()
    dataset.config.dataset_id = '11111111-1111-4111-8111-111111111111'
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Writer') },
        { id: 'dataset-1', type: 'dataset', position: { x: 100, y: 0 }, data: dataset },
      ],
      edges: [{ id: 'dataset-agent', source: 'dataset-1', sourceHandle: 'dataset', target: 'agent-1', targetHandle: 'dataset', data: { dataset_input: { mode: 'per_row', columns: ['question'] } } }],
    }
    const published = { id: 'protocol-1', published_revision_id: 'revision-1', published_revision: 1, graph }
    vi.spyOn(protocolsApi, 'get').mockResolvedValue({ ...published, published_revision_id: publishedRevision ? 'older-revision' : null, published_revision: publishedRevision } as Awaited<ReturnType<typeof protocolsApi.get>>)
    vi.spyOn(protocolsApi, 'publish').mockResolvedValue(published as Awaited<ReturnType<typeof protocolsApi.publish>>)
    vi.spyOn(protocolsApi, 'getRevision').mockImplementation(async (_id, revisionId) => ({ id: revisionId, graph: revisionId === 'older-revision' ? { ...graph, edges: graph.edges.map(edge => ({ ...edge, data: {} })) } : graph } as Awaited<ReturnType<typeof protocolsApi.getRevision>>))
    vi.spyOn(datasetsApi, 'getRowSchema').mockResolvedValue({ dataset_id: 'dataset-1', raw_sha256: 'hash', row_count: 8, columns: ['question'] })
    const start = vi.spyOn(protocolsApi, 'testRun').mockResolvedValue(testRun())
    vi.spyOn(protocolsApi, 'getRun').mockResolvedValue(protocolRun({ status: 'completed' }))
    renderCanvas(graph, null, publishedRevision)
    fireEvent.click(screen.getByRole('button', { name: 'Test Run' }))
    const row = await screen.findByRole('spinbutton', { name: 'Source row' })
    await waitFor(() => expect(row).toBeEnabled())
    fireEvent.change(row, { target: { value: '5' } })
    fireEvent.change(row, { target: { value: '9' } })
    expect(screen.getByRole('button', { name: 'Publish & Test Run' })).toBeDisabled()
    expect(start).not.toHaveBeenCalled()
    fireEvent.change(row, { target: { value: '5' } })
    expect(screen.getByRole('button', { name: 'Publish & Test Run' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Publish & Test Run' }))
    await waitFor(() => expect(start).toHaveBeenCalledWith('protocol-1', { row_index: 4 }))
  })

  it('keeps an output parser wired after adding it from the agent inspector and closing its inspector', async () => {
    const user = userEvent.setup()
    const agentData = defaultAgentNodeData('Writer')
    agentData.config.require_output_parser = true
    const { client } = renderCanvas({
      nodes: [{ id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: agentData }],
      edges: [],
    })

    fireEvent.doubleClick(await screen.findByText('Writer'))
    await user.click(await screen.findByRole('button', { name: 'Connect an Output Parser' }))
    await user.click(await screen.findByRole('button', { name: /^Output Parser Defines/ }))
    await user.click(await screen.findByRole('button', { name: 'Close' }))

    await waitFor(() => {
      const graph = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      const parser = graph?.nodes.find((node) => node.type === 'output_parser')
      expect(parser).toBeDefined()
      expect(graph?.edges).toContainEqual(expect.objectContaining({
        source: parser!.id,
        sourceHandle: 'output_parser',
        target: 'agent-1',
        targetHandle: 'output_parser',
      }))
    })

    const parserHandle = document.querySelector('[data-nodeid="agent-1"][data-handleid="output_parser"]')
    expect(parserHandle).toBeInTheDocument()
    expect(parserHandle).not.toHaveClass('!opacity-0')
  })

  it('keeps the parser endpoint registered while its unused affordance is hidden', async () => {
    const agentData = defaultAgentNodeData('Writer')
    renderCanvas({
      nodes: [{ id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: agentData }],
      edges: [],
    })

    const parserHandle = await waitFor(() => {
      const handle = document.querySelector('[data-nodeid="agent-1"][data-handleid="output_parser"]')
      expect(handle).toBeInTheDocument()
      return handle
    })
    expect(parserHandle).toHaveClass('!pointer-events-none', '!opacity-0')
    expect(screen.queryByText('Parser')).not.toBeInTheDocument()
  })

  it('makes occupied single-capacity connector handles non-connectable', async () => {
    const agentData = defaultAgentNodeData('Writer')
    agentData.config.require_output_parser = true
    renderCanvas({
      nodes: [
        { id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: agentData },
        { id: 'gate-1', type: 'critic_gate', position: { x: 400, y: 100 }, data: defaultCriticGateNodeData() },
        { id: 'model-1', type: 'model_anthropic', position: { x: 0, y: 0 }, data: defaultAnthropicModelNodeData() },
        { id: 'memory-1', type: 'memory', position: { x: 0, y: 0 }, data: defaultMemoryNodeData() },
        { id: 'pattern-1', type: 'pattern_reason_act', position: { x: 0, y: 0 }, data: defaultReasonActPatternNodeData() },
        { id: 'parser-1', type: 'output_parser', position: { x: 0, y: 0 }, data: defaultOutputParserNodeData() },
      ],
      edges: [
        { id: 'model-agent', source: 'model-1', sourceHandle: 'model', target: 'agent-1', targetHandle: 'model' },
        { id: 'model-gate', source: 'model-1', sourceHandle: 'model', target: 'gate-1', targetHandle: 'model' },
        { id: 'memory-agent', source: 'memory-1', sourceHandle: 'memory', target: 'agent-1', targetHandle: 'memory' },
        { id: 'pattern-agent', source: 'pattern-1', sourceHandle: 'architectural_pattern', target: 'agent-1', targetHandle: 'architectural_pattern' },
        { id: 'parser-agent', source: 'parser-1', sourceHandle: 'output_parser', target: 'agent-1', targetHandle: 'output_parser' },
      ],
    })

    await screen.findByText('Writer')
    for (const handleId of ['model', 'memory', 'architectural_pattern', 'output_parser']) {
      const handle = document.querySelector(`[data-nodeid="agent-1"][data-handleid="${handleId}"]`)
      expect(handle).toBeInTheDocument()
      expect(handle).not.toHaveClass('connectable')
    }
    expect(document.querySelector('[data-nodeid="gate-1"][data-handleid="model"]')).not.toHaveClass('connectable')
    expect(document.querySelector('[data-nodeid="model-1"][data-handleid="model"]')).toHaveClass('connectable')
  })

  it('draws Tool Step main-flow arrows under Sequential and Critic Gate strategies', async () => {
    const graph: ProtocolGraph = {
      nodes: [
        { id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Writer') },
        {
          id: 'tool-step-1',
          type: 'tool_step',
          position: { x: 400, y: 100 },
          data: { label: 'Fetch', config: { tool_name: '', arguments: {}, hash_checks: {}, timeout_seconds: null } },
        },
        { id: 'agent-2', type: 'agent', position: { x: 700, y: 100 }, data: defaultAgentNodeData('Reviewer') },
      ],
      edges: [
        { id: 'into-tool', source: 'agent-1', target: 'tool-step-1' },
        { id: 'out-of-tool', source: 'tool-step-1', target: 'agent-2' },
      ],
    }

    const sequential = renderCanvas(graph)
    await waitFor(() => expect(sequential.container.querySelector('.react-flow__arrowhead')).toBeInTheDocument())
    sequential.unmount()

    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [], coordination_strategy: { slug: 'critic_gate', params: {} } },
      measurement_plan: null, dataset_ids: [], dataset_id: null, locked_at: null,
      locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    })
    const critic = renderCanvas(graph, 'experiment-1')
    await waitFor(() => expect(critic.container.querySelector('.react-flow__arrowhead')).toBeInTheDocument())
  })

  it('adds a connector-only Sub-Agent from an Agent', async () => {
    const user = userEvent.setup()
    const { client } = renderCanvas({
      nodes: [{ id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Planner') }],
      edges: [],
    })

    fireEvent.click(await screen.findByTitle('Add Sub-Agents'))
    await user.click(await screen.findByRole('button', { name: /^Sub-Agent A delegated worker/ }))

    await waitFor(() => {
      const graph = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      const child = graph?.nodes.find((node) => node.type === 'sub_agent')
      const patternEdge = graph?.edges.find(
        (edge) => edge.target === child?.id && edge.targetHandle === 'architectural_pattern',
      )
      const pattern = graph?.nodes.find((node) => node.id === patternEdge?.source)
      expect(child).toBeDefined()
      expect(graph?.edges).toContainEqual(expect.objectContaining({
        source: child!.id,
        sourceHandle: 'sub_agents',
        target: 'agent-1',
        targetHandle: 'sub_agents',
      }))
      expect(child!.position.x).toBe(100)
      expect(child!.position.y).toBeGreaterThanOrEqual(400)
      expect(pattern).toBeDefined()
      expect(pattern!.position.x).toBeGreaterThanOrEqual(child!.position.x - 50)
      expect(pattern!.position.x).toBeLessThanOrEqual(child!.position.x + 50)
      expect(pattern!.position.y).toBeGreaterThan(100)
      expect(pattern!.position.y).toBeLessThan(child!.position.y)
    })

    expect(screen.getByText('Parent')).toBeInTheDocument()
    expect(screen.getAllByText('Sub-Agent').length).toBeGreaterThan(0)
    expect(screen.queryByText('Input')).not.toBeInTheDocument()
    expect(screen.getByText('Output')).toBeInTheDocument()
    expect(screen.queryByText('Nothing downstream — this is the final output.')).not.toBeInTheDocument()
  })

  it('does not expose custom metric controls in the Script inspector', async () => {
    const scriptData = defaultScriptNodeData('Score script')
    scriptData.config.code = 'def evaluate(output): return 1'
    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1',
      name: 'Experiment',
      description: null,
      hypothesis: null,
      design_type: 'factorial',
      task_brief: null,
      design_spec: {
        factors: [],
        metrics: [{ id: 'metric-1', name: 'Clarity', kind: 'custom', valueType: 'number', primary: false, direction: 'maximize', aggregation: 'mean' }],
      },
      measurement_plan: {
        metrics: [{ id: 'metric-1', name: 'Clarity', value_type: 'number', direction: 'maximize', aggregation: 'mean', primary: false }],
        producers: [{
          id: 'python-metric-1',
          producer_id: 'asaree.python_script',
          kind: 'reported',
          outputs: { value: 'metric-1' },
          artifacts: ['details'],
          config: { agent_node_id: 'agent-1', script_node_id: 'script-1' },
        }],
        inputs: [],
      },
      dataset_ids: [],
      dataset_id: null,
      locked_at: null,
      locked_protocol_revision_id: null,
      locked_design_spec: null,
      locked_measurement_plan: null,
      created_at: '',
      updated_at: '',
      archived_at: null,
    })
    renderCanvas({
      nodes: [
        { id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Writer') },
        { id: 'script-1', type: 'script', position: { x: 20, y: 100 }, data: scriptData },
      ],
      edges: [{ id: 'edge-1', source: 'script-1', sourceHandle: 'tool', target: 'agent-1', targetHandle: 'tool' }],
    }, 'experiment-1')

    expect(await screen.findByTitle('1 metric produced by this node')).toBeInTheDocument()
    fireEvent.doubleClick(await screen.findByText('Score script'))
    expect(screen.queryByText('Custom metric evaluator')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Metric: Clarity' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create (another )?metric/ })).not.toBeInTheDocument()
  })

  describe('node deletion', () => {
    function experimentWith(factors: NonNullable<Experiment['design_spec']>['factors']): Experiment {
      return {
        id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
        design_spec: { factors, metrics: [] },
        measurement_plan: null, dataset_ids: [], dataset_id: null, locked_at: null,
        locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
        created_at: '', updated_at: '', archived_at: null,
      }
    }

    function storeExperiment(experiment: Experiment) {
      let stored = experiment
      vi.spyOn(experimentsApi, 'get').mockImplementation(async () => stored)
      vi.spyOn(experimentsApi, 'update').mockImplementation(async (_, patch) => {
        stored = { ...stored, design_spec: patch.design_spec ?? stored.design_spec }
        return stored
      })
      vi.spyOn(experimentsApi, 'getDesignImpact').mockResolvedValue({ has_generated_design: false } as Awaited<ReturnType<typeof experimentsApi.getDesignImpact>>)
      return () => stored
    }

    const clickDelete = (nodeId: string) => {
      const button = document.querySelector<HTMLButtonElement>(`[data-testid="rf__node-${nodeId}"] button[aria-label="Delete"]`)
      expect(button).not.toBeNull()
      fireEvent.click(button!)
    }

    it.each([
      { type: 'skill', shared: false },
      { type: 'skill', shared: true },
      { type: 'memory', shared: false },
      { type: 'memory', shared: true },
    ] as const)('offers the factors a deleted $type node leaves unbound (shared: $shared)', async ({ type, shared }) => {
      const factorName = `${type} enabled`
      const unrelatedFactor = { name: 'Other factor', levels: [true, false], level_type: 'boolean' as const }
      const stored = storeExperiment(experimentWith([{ name: factorName, levels: [true, false], level_type: 'boolean' }, unrelatedFactor]))
      vi.spyOn(skillsApi, 'list').mockResolvedValue([])
      const { client } = renderCanvas({
        nodes: (shared ? ['a', 'b'] : ['a']).map((id) => ({
          id, type, position: { x: id === 'a' ? 100 : 300, y: 100 },
          data: {
            ...(type === 'memory' ? defaultMemoryNodeData() : { config: { skill_id: id, skill_name: `Skill ${id}`, enabled: true } }),
            label: `${type} ${id}`,
            factor_bindings: { 'config.enabled': factorName },
          },
        })),
        edges: [],
      }, 'experiment-1')

      await screen.findByText(`${type} a`)
      clickDelete('a')
      const confirmation = within(await screen.findByRole('dialog', { name: 'Delete this node?' }))
      if (shared) expect(confirmation.queryByRole('checkbox')).not.toBeInTheDocument()
      else expect(confirmation.getByRole('checkbox', { name: factorName })).toBeChecked()
      fireEvent.click(confirmation.getByRole('button', { name: 'Delete' }))

      await waitFor(() => expect(client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))?.nodes.some((node) => node.id === 'a')).toBe(false))
      expect(protocolsApi.saveFactors).toHaveBeenCalledTimes(1)
      expect(stored().design_spec?.factors).toEqual(shared ? [{ name: factorName, levels: [true, false], level_type: 'boolean' }, unrelatedFactor] : [unrelatedFactor])
    })

    it('keeps an unticked factor declared and keeps the node when the save fails', async () => {
      const factor = { name: 'Memory on', levels: [true, false], level_type: 'boolean' as const }
      const stored = storeExperiment(experimentWith([factor]))
      vi.mocked(protocolsApi.saveFactors).mockRejectedValueOnce(new Error('Server unavailable'))
      const { client } = renderCanvas({
        nodes: [{ id: 'memory', type: 'memory', position: { x: 0, y: 0 }, data: { ...defaultMemoryNodeData(), label: 'Memory', factor_bindings: { 'config.enabled': 'Memory on' } } }],
        edges: [],
      }, 'experiment-1')

      await screen.findByText('Memory')
      clickDelete('memory')
      const confirmation = within(await screen.findByRole('dialog', { name: 'Delete this node?' }))
      fireEvent.click(confirmation.getByRole('checkbox', { name: 'Memory on' }))
      fireEvent.click(confirmation.getByRole('button', { name: 'Delete' }))
      expect(await confirmation.findByRole('alert')).toHaveTextContent('Couldn’t delete. Server unavailable')
      expect(client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))?.nodes).toHaveLength(1)

      fireEvent.click(confirmation.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))?.nodes).toHaveLength(0))
      expect(stored().design_spec?.factors).toEqual([factor])
    })

    const memoryGraph = (): ProtocolGraph => ({
      nodes: [
        { id: 'agent', type: 'agent', position: { x: 300, y: 0 }, data: defaultAgentNodeData('Writer') },
        { id: 'memory', type: 'memory', position: { x: 0, y: 0 }, data: { ...defaultMemoryNodeData(), label: 'Notes', factor_bindings: { 'config.enabled': 'Memory on' } } },
      ],
      edges: [{ id: 'memory-agent', source: 'memory', target: 'agent', targetHandle: 'memory' }],
    })
    const memoryFactor = { name: 'Memory on', levels: [true, false], level_type: 'boolean' as const }
    const persistedGraph = (client: QueryClient) => client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!

    it.each(['button', 'shortcut'] as const)('undoes a deletion and its factors from the toast (%s)', async (via) => {
      const stored = storeExperiment(experimentWith([memoryFactor]))
      const { client } = renderCanvas(memoryGraph(), 'experiment-1')
      await screen.findByText('Notes')
      clickDelete('memory')
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this node?' })).getByRole('button', { name: 'Delete' }))
      const toast = await screen.findByRole('status')
      expect(toast).toHaveTextContent('Deleted “Notes” with 1 factor.')
      expect(stored().design_spec?.factors).toEqual([])

      if (via === 'button') fireEvent.click(within(toast).getByRole('button', { name: 'Undo' }))
      else fireEvent.keyDown(window, { key: 'z', ctrlKey: true })

      expect(await screen.findByText('Deletion undone.')).toBeInTheDocument()
      expect(persistedGraph(client).nodes.find((node) => node.id === 'memory')?.data.factor_bindings).toEqual({ 'config.enabled': 'Memory on' })
      expect(persistedGraph(client).edges.map((edge) => edge.id)).toEqual(['memory-agent'])
      expect(stored().design_spec?.factors).toEqual([memoryFactor])
      expect(protocolsApi.saveFactors).toHaveBeenCalledTimes(2)
    })

    it('asks for a new name when a restored factor’s name was taken since', async () => {
      const stored = storeExperiment(experimentWith([memoryFactor]))
      const { client } = renderCanvas(memoryGraph(), 'experiment-1')
      await screen.findByText('Notes')
      clickDelete('memory')
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this node?' })).getByRole('button', { name: 'Delete' }))
      await screen.findByRole('status')
      const replacement = { name: 'Memory on', levels: ['a', 'b'], level_type: 'string' as const }
      await act(async () => {
        await experimentsApi.update('experiment-1', { design_spec: { factors: [replacement], metrics: [] } })
        await client.invalidateQueries({ queryKey: ['experiments', 'experiment-1'] })
      })
      await waitFor(() => expect(client.getQueryData<Experiment>(['experiments', 'experiment-1'])?.design_spec?.factors).toEqual([replacement]))

      fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
      const clash = within(await screen.findByRole('dialog', { name: 'Rename restored factors' }))
      expect(clash.getByText('A factor named “Memory on” already exists.')).toBeInTheDocument()
      expect(clash.queryByRole('radio')).not.toBeInTheDocument()
      const name = clash.getByRole('textbox', { name: 'New name for Memory on' })
      fireEvent.change(name, { target: { value: 'Memory on' } })
      expect(clash.getByRole('alert')).toHaveTextContent('A factor with this name already exists.')
      fireEvent.change(name, { target: { value: 'Old memory' } })
      fireEvent.click(clash.getByRole('button', { name: 'Restore' }))

      expect(await screen.findByText('Deletion undone.')).toBeInTheDocument()
      expect(screen.getByText('Factor “Memory on” was restored as “Old memory”.')).toBeInTheDocument()
      expect(stored().design_spec?.factors).toEqual([{ ...memoryFactor, name: 'Old memory' }, replacement])
      expect(persistedGraph(client).nodes.find((node) => node.id === 'memory')?.data.factor_bindings).toEqual({ 'config.enabled': 'Old memory' })
    })

    it('asks for a new name when only the server knows the restored factor’s name is taken', async () => {
      const stored = storeExperiment(experimentWith([memoryFactor]))
      const { client } = renderCanvas(memoryGraph(), 'experiment-1')
      await screen.findByText('Notes')
      clickDelete('memory')
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete this node?' })).getByRole('button', { name: 'Delete' }))
      await screen.findByRole('status')
      // Taken elsewhere, without this canvas's factor list hearing of it.
      const replacement = { name: 'Memory on', levels: ['a', 'b'], level_type: 'string' as const }
      await experimentsApi.update('experiment-1', { design_spec: { factors: [replacement], metrics: [] } })
      vi.mocked(protocolsApi.saveFactors).mockClear()

      fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }))
      const clash = within(await screen.findByRole('dialog', { name: 'Rename restored factors' }))
      expect(protocolsApi.saveFactors).not.toHaveBeenCalled()
      const name = clash.getByRole('textbox', { name: 'New name for Memory on' })
      expect(name).toHaveValue('')
      fireEvent.change(name, { target: { value: 'Old memory' } })
      fireEvent.click(clash.getByRole('button', { name: 'Restore' }))

      expect(await screen.findByText('Deletion undone.')).toBeInTheDocument()
      expect(stored().design_spec?.factors).toEqual([{ ...memoryFactor, name: 'Old memory' }, replacement])
      expect(persistedGraph(client).nodes.find((node) => node.id === 'memory')?.data.factor_bindings).toEqual({ 'config.enabled': 'Old memory' })
    })

    it('takes an Agent’s pattern with it and offers only its unshared, non-Agent connectors', async () => {
      storeExperiment(experimentWith([]))
      const { client } = renderCanvas({
        nodes: [
          { id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Writer') },
          { id: 'agent-2', type: 'agent', position: { x: 400, y: 100 }, data: defaultAgentNodeData('Reviewer') },
          { id: 'sub-1', type: 'sub_agent', position: { x: 100, y: 300 }, data: { ...defaultAgentNodeData('Helper'), label: 'Helper' } },
          { id: 'model-1', type: 'model_anthropic', position: { x: 0, y: 0 }, data: { ...defaultAnthropicModelNodeData(), label: 'Shared model' } },
          { id: 'memory-1', type: 'memory', position: { x: 0, y: 400 }, data: { ...defaultMemoryNodeData(), label: 'Notes' } },
          { id: 'pattern-1', type: 'pattern_reason_act', position: { x: 0, y: 600 }, data: { ...defaultReasonActPatternNodeData(), label: 'Writer pattern' } },
        ],
        edges: [
          { id: 'model-agent', source: 'model-1', target: 'agent-1', targetHandle: 'model' },
          { id: 'model-agent2', source: 'model-1', target: 'agent-2', targetHandle: 'model' },
          { id: 'memory-agent', source: 'memory-1', target: 'agent-1', targetHandle: 'memory' },
          { id: 'pattern-agent', source: 'pattern-1', target: 'agent-1', targetHandle: 'architectural_pattern' },
          { id: 'sub-agent', source: 'sub-1', target: 'agent-1', targetHandle: 'sub_agents' },
          { id: 'flow', source: 'agent-1', target: 'agent-2' },
        ],
      }, 'experiment-1')

      await screen.findByText('Writer')
      clickDelete('agent-1')
      const confirmation = within(await screen.findByRole('dialog', { name: 'Delete this node?' }))
      const pattern = confirmation.getByRole('checkbox', { name: 'Writer pattern' })
      expect(pattern).toBeChecked()
      expect(pattern).toHaveAttribute('aria-disabled', 'true')
      const shared = confirmation.getByRole('checkbox', { name: /Shared model/ })
      expect(shared).not.toBeChecked()
      expect(shared).toHaveAttribute('aria-disabled', 'true')
      expect(confirmation.getByText('Also used by Reviewer')).toBeInTheDocument()
      expect(confirmation.queryByRole('checkbox', { name: /^(Helper|Reviewer)$/ })).not.toBeInTheDocument()
      expect(confirmation.getByRole('checkbox', { name: 'Notes' })).not.toBeChecked()
      fireEvent.click(confirmation.getByRole('checkbox', { name: 'Notes' }))
      fireEvent.click(confirmation.getByRole('button', { name: 'Delete' }))

      await waitFor(() => {
        const graph = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
        expect(graph.nodes.map((node) => node.id).sort()).toEqual(['agent-2', 'model-1', 'sub-1'])
        expect(graph.edges.map((edge) => edge.id)).toEqual(['model-agent2'])
      })
    })
  })

  it('opens a bound factor from the Script inspector', async () => {
    const user = userEvent.setup()
    const scriptData = defaultScriptNodeData('Score script')
    scriptData.factor_bindings = { config: 'Scoring variants' }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: {
        factors: [{ name: 'Scoring variants', levels: [scriptData.config], level_type: 'script_config' }],
        metrics: [],
      },
      measurement_plan: null, dataset_ids: [], dataset_id: null, locked_at: null,
      locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    })
    renderCanvas({
      nodes: [{ id: 'script-1', type: 'script', position: { x: 20, y: 100 }, data: scriptData }],
      edges: [],
    }, 'experiment-1')

    fireEvent.doubleClick(await screen.findByText('Score script'))
    const factorLink = await screen.findByText('Factor: Scoring variants')
    expect(factorLink.closest('button')).not.toBeNull()
    await user.click(factorLink)

    expect(await screen.findByRole('heading', { name: 'Scoring variants' })).toBeInTheDocument()
    expect(screen.getByText('Factor name')).toBeInTheDocument()
  })

  it('opens the hover-menu Model factor dialog at the selected field from Design', async () => {
    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [{ name: 'Temperature', level_type: 'number', levels: [0.1, 0.9], level_labels: ['cool', 'warm'] }] },
      measurement_plan: null, dataset_ids: [], dataset_id: null, locked_at: null,
      locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    })
    const { canvasRef, client } = renderCanvas({ nodes: [{
      id: 'model', type: 'model_anthropic', position: { x: 100, y: 100 },
      data: { ...defaultAnthropicModelNodeData(), factor_bindings: { 'config.temperature': 'Temperature' } },
    }], edges: [] }, 'experiment-1')
    await waitFor(() => expect(client.getQueryData<Experiment>(['experiments', 'experiment-1'])).toBeDefined())
    act(() => canvasRef.current!.editFactor('Temperature'))
    expect(await screen.findByRole('heading', { name: 'Model factor' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Temperature', pressed: true })).toBeInTheDocument()
    expect(screen.getByLabelText('Level 1 label')).toHaveValue('cool')
    expect(screen.getByLabelText('Level 2 value')).toHaveValue(0.9)
    expect(screen.queryByText('Changes save automatically.')).not.toBeInTheDocument()
  })

  it('moves Agent factor creation to the hover toolbar and saves a prompt baseline', async () => {
    const user = userEvent.setup()
    const experiment: Experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
    const save = vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      Object.assign(experiment, patch)
      return experiment
    })
    const { client } = renderCanvas({
      nodes: [{ id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: defaultAgentNodeData('Writer') }],
      edges: [],
    }, 'experiment-1')

    fireEvent.doubleClick(await screen.findByText('Writer'))
    expect(screen.getByText(/has moved to the node toolbar/)).toHaveTextContent('Hover over the Agent node')
    expect(screen.getByRole('img', { name: /Node toolbar preview/ })).toBeInTheDocument()
    // The inspector has no inline creation buttons.
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Make experimental factor' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByTitle('Make experimental factor'))
    expect(await screen.findByRole('heading', { name: 'Agent factor' })).toBeInTheDocument()
    expect(screen.queryByText('Bind to a field on the canvas')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Prompt levels' }))
    fireEvent.change(screen.getByLabelText('Level 1 prompt'), { target: { value: 'Baseline task' } })
    fireEvent.change(screen.getByLabelText('Level 2 prompt'), { target: { value: 'Alternate task' } })
    await user.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('experiment-1', expect.objectContaining({ design_spec: expect.objectContaining({ factors: [expect.objectContaining({ name: 'Writer:Prompt', levels: ['Baseline task', 'Alternate task'] })] }) })))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes[0].data.factor_bindings).toEqual({ 'config.prompt': 'Writer:Prompt' })
      expect((persisted?.nodes[0]?.data as AgentNodeData | undefined)?.config.prompt).toBe('Baseline task')
    })
    fireEvent.doubleClick(await screen.findByText('Writer'))
    await user.click(await screen.findByText('Factor: Writer › Prompt'))
    expect(await screen.findByRole('heading', { name: 'Agent factor' })).toBeInTheDocument()
    expect(screen.getByLabelText('Factor name')).toHaveValue('Writer › Prompt')
    await user.click(screen.getByRole('button', { name: 'This agent on/off' }))
    await user.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes[0].data.active).toBe(true)
      expect(persisted?.nodes[0].data.factor_bindings).toEqual({ 'config.prompt': 'Writer:Prompt', active: 'Writer:Enabled' })
    })
  })

  it('keeps an inactive Agent inactive when an on/off factor is created for it', async () => {
    const user = userEvent.setup()
    const experiment: Experiment = {
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    }
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
    vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      Object.assign(experiment, patch)
      return experiment
    })
    const { client } = renderCanvas({
      nodes: [{ id: 'agent-1', type: 'agent', position: { x: 100, y: 100 }, data: { ...defaultAgentNodeData('Writer'), active: false } }],
      edges: [],
    }, 'experiment-1')

    await screen.findByText('Writer')
    fireEvent.click(screen.getByTitle('Make experimental factor'))
    expect(await screen.findByRole('heading', { name: 'Agent factor' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'This agent on/off' }))
    await user.click(screen.getByRole('button', { name: 'Save factor' }))
    await waitFor(() => {
      const persisted = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))
      expect(persisted?.nodes[0].data.factor_bindings).toEqual({ active: 'Writer:Enabled' })
      expect(persisted?.nodes[0].data.active).toBe(false)
    })
  })

  const onOffNodes: { kind: string; type: string; data: ProtocolNode['data'] }[] = [
    { kind: 'skill', type: 'skill', data: { label: 'Subject', config: { skill_id: 'saved-skill', skill_name: 'Subject' } } },
    { kind: 'persona', type: 'persona', data: defaultPersonaNodeData('Subject') },
    { kind: 'tool', type: 'mcp_tool', data: defaultMcpToolNodeData('Subject') },
    { kind: 'script', type: 'script', data: defaultScriptNodeData('Subject') },
    { kind: 'dataset', type: 'dataset', data: defaultDatasetNodeData('Subject') },
    { kind: 'knowledge', type: 'okf_bundle', data: { label: 'Subject', config: {
      bundle_id: 'bundle', server_name: 'knowledge', bundle_path: '/bundle', bundle_label: 'Subject', tool_names: ['read_concept'],
    } } },
    { kind: 'sub-agent', type: 'sub_agent', data: defaultAgentNodeData('Subject') },
  ]

  it.each(onOffNodes.flatMap((node) => [true, false, undefined].map((enabled) => ({ ...node, enabled }))))(
    'preserves $kind state ($enabled) when creating and editing an individual on/off factor',
    async ({ kind, type, data, enabled }) => {
      const user = userEvent.setup()
      const experiment: Experiment = {
        id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
        design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
        locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
        created_at: '', updated_at: '', archived_at: null,
      }
      vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment)
      vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
        Object.assign(experiment, patch)
        return experiment
      })
      const fieldPath = kind === 'sub-agent' ? 'active' : 'config.enabled'
      const nodeData = structuredClone(data)
      if (kind === 'sub-agent') Object.assign(nodeData, { active: enabled })
      else Object.assign(nodeData.config, { enabled })
      const { client } = renderCanvas({
        nodes: [{ id: 'subject', type, position: { x: 100, y: 100 }, data: nodeData }],
        edges: [],
      }, 'experiment-1')
      await screen.findByText('Subject')
      const assertState = async (name: string) => {
        await waitFor(() => {
          const node = client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))?.nodes[0]
          expect(node?.data.factor_bindings).toEqual({ [fieldPath]: name })
          if (kind === 'sub-agent') expect(node?.data.active).toBe(enabled ?? true)
          else expect(node?.data.config).toMatchObject({ enabled: enabled ?? true })
        })
      }
      fireEvent.click(screen.getByTitle('Make experimental factor'))
      await user.click(await screen.findByRole('button', { name: `This ${kind} on/off` }))
      await user.click(screen.getByRole('button', { name: 'Save factor' }))
      await assertState('Subject:Enabled')

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      fireEvent.click(screen.getByTitle('Make experimental factor'))
      fireEvent.change(await screen.findByLabelText('Factor name'), { target: { value: 'Renamed enabled' } })
      await user.click(screen.getByRole('button', { name: 'Save factor' }))
      await assertState('Renamed enabled')
      expect(experiment.design_spec?.factors).toEqual([expect.objectContaining({
        name: 'Renamed enabled', levels: [false, true], level_type: 'boolean',
      })])
    },
  )

  it('keeps the Test Run label when a production replicate is running', async () => {
    const run = protocolRun()
    vi.mocked(protocolsApi.listRunHeads).mockResolvedValue([run])
    vi.spyOn(protocolsApi, 'getRun').mockResolvedValue(run)

    renderCanvas({ nodes: [], edges: [] })

    await screen.findByRole('button', { name: 'Stop' })
    expect(screen.getByRole('button', { name: 'Test Run' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Test Run running…' })).not.toBeInTheDocument()
  })

  it('shows an enabled Run experiment button next to Test Run', () => {
    renderCanvas({ nodes: [], edges: [] }, 'experiment-1', 1, { protocol: protocolFixture() })

    expect(screen.getByRole('button', { name: 'Run experiment' })).toBeEnabled()
  })

  it('disables Run experiment when the design needs regeneration', () => {
    renderCanvas({ nodes: [], edges: [] }, 'experiment-1', 1, { protocol: protocolFixture(), regenerationRequired: true })

    expect(screen.getByRole('button', { name: 'Run experiment' })).toBeDisabled()
  })

  it('stops the active production replicate instead of a completed Test Run', async () => {
    const user = userEvent.setup()
    const run = protocolRun()
    vi.mocked(protocolsApi.listRunHeads).mockResolvedValue([run])
    vi.spyOn(protocolsApi, 'getRun').mockResolvedValue(run)
    vi.spyOn(protocolsApi, 'getLatestTestRun').mockResolvedValue(testRun())
    const cancelRun = vi.spyOn(protocolsApi, 'cancelRun').mockResolvedValue({
      ...run,
      cancel_requested_at: '2026-10-01T12:00:30Z',
    })
    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1', name: 'Experiment', description: null, hypothesis: null, design_type: 'factorial', task_brief: null,
      design_spec: { factors: [], metrics: [] }, measurement_plan: null, dataset_ids: [], dataset_id: null,
      locked_at: null, locked_protocol_revision_id: null, locked_design_spec: null, locked_measurement_plan: null,
      created_at: '', updated_at: '', archived_at: null,
    })

    renderCanvas({ nodes: [], edges: [] }, 'experiment-1')

    await user.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(cancelRun).toHaveBeenCalledWith('protocol-1', 'production-run')
  })

})
