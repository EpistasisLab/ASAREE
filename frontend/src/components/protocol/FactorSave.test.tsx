import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRef } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, experimentsApi, protocolsApi } from '@/api/client'
import type { DesignFactor, Experiment } from '@/types/experiments'
import { defaultAgentNodeData, defaultCriticGateNodeData, defaultOutputParserNodeData, type Protocol, type ProtocolGraph, type ProtocolNode } from '@/types/protocols'
import { ProtocolCanvas, type ProtocolCanvasHandle } from './ProtocolCanvas'

vi.mock('./PythonCodeEditor', () => ({ PythonCodeEditor: () => null }))

const existing: DesignFactor = { name: 'Prompts', level_type: 'text', levels: ['Original', 'Alternate'], level_labels: ['a', 'b'] }
const other: DesignFactor = { name: 'Other', level_type: 'string', levels: ['x', 'y'], level_labels: ['x', 'y'] }

const agent = (bindings: Record<string, string> = {}): ProtocolNode => {
  const data = defaultAgentNodeData('Writer')
  data.config.prompt = 'Original'
  data.factor_bindings = bindings
  return { id: 'agent', type: 'agent', position: { x: 0, y: 0 }, data }
}
const gate: ProtocolNode = { id: 'gate', type: 'critic_gate', position: { x: 0, y: 200 }, data: defaultCriticGateNodeData('Reviewer') }

// The two documents a factor lives in, as the server holds them.
let design: DesignFactor[]
let graph: ProtocolGraph
let requests: string[]
let failSave: number

function renderCanvas(nodes: ProtocolNode[], factors: DesignFactor[] = []) {
  design = factors
  graph = { nodes, edges: [] }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const canvasRef = createRef<ProtocolCanvasHandle>()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReactFlowProvider>
          <ProtocolCanvas ref={canvasRef} protocolId="protocol-1" experimentId="experiment-1" initialGraph={graph} hasUnpublishedChanges={false} publishedRevision={null} />
        </ReactFlowProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { canvasRef, client }
}

const bindings = (id = 'agent') => graph.nodes.find((node) => node.id === id)!.data.factor_bindings
const names = () => design.map((factor) => factor.name)
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const toolbar = (id: string) => fireEvent.click(screen.getByTestId(`rf__node-${id}`).querySelector('button[aria-label="Make experimental factor"]')!)
const factorName = () => screen.getByLabelText('Factor name')
const dialogGone = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
async function openExisting() {
  const { canvasRef, client } = renderCanvas([agent({ 'config.prompt': 'Prompts' })], [existing, other])
  // The canvas has to have rendered the loaded factors, not just requested them.
  await waitFor(() => expect(client.getQueryData(['experiments', 'experiment-1'])).toBeDefined())
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
  act(() => canvasRef.current!.editFactor('Prompts'))
  await screen.findByRole('dialog', { name: 'Agent factor' })
}

describe('saving a factor', () => {
  beforeEach(() => {
    requests = []
    failSave = 0
    vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const experiment = () => ({
      id: 'experiment-1', name: 'Experiment', design_spec: { factors: design, metrics: [] },
      measurement_plan: null, dataset_ids: [], locked_at: null,
    }) as unknown as Experiment
    const protocol = () => ({ id: 'protocol-1', name: 'Protocol', experiment_id: null, graph }) as unknown as Protocol
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([])
    vi.spyOn(protocolsApi, 'get').mockImplementation(async () => protocol())
    vi.spyOn(experimentsApi, 'get').mockImplementation(async () => experiment())
    vi.spyOn(experimentsApi, 'update').mockImplementation(async (_id, patch) => {
      if (patch.design_spec) requests.push('design only')
      return experiment()
    })
    vi.spyOn(protocolsApi, 'update').mockImplementation(async (_id, patch) => {
      requests.push('graph only')
      graph = patch.graph!
      return protocol()
    })
    // Like the server: one transaction, so both change or neither does.
    vi.spyOn(protocolsApi, 'saveFactors').mockImplementation(async (_id, body) => {
      requests.push('factors')
      if (failSave-- > 0) throw new ApiError(500, 'Server unavailable')
      design = body.factors
      graph = body.graph
      return { protocol: protocol(), experiment: experiment() }
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('saves the declaration and the binding in one request, and closes once it is confirmed', async () => {
    let confirm = () => {}
    vi.mocked(protocolsApi.saveFactors).mockImplementation((_id, body) => new Promise((resolve) => {
      confirm = () => { design = body.factors; graph = body.graph; resolve({ protocol: { experiment_id: null } as unknown as Protocol, experiment: { id: 'experiment-1' } as Experiment }) }
    }))
    renderCanvas([agent()])
    toolbar('agent')
    click('Save factor')
    await waitFor(() => expect(protocolsApi.saveFactors).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    const [, body] = vi.mocked(protocolsApi.saveFactors).mock.calls[0]
    expect(body.factors.map((factor) => factor.name)).toHaveLength(1)
    expect(body.graph.nodes[0].data.factor_bindings).toEqual({ active: body.factors[0].name })
    await act(async () => confirm())
    await dialogGone()
    expect(bindings()).toEqual({ active: names()[0] })
  })

  it('changes nothing when the save fails, and a retry succeeds', async () => {
    failSave = 1
    renderCanvas([agent()], [other])
    toolbar('agent')
    click('Save factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(names()).toEqual(['Other'])
    expect(bindings()).toEqual({})
    click('Save factor')
    await dialogGone()
    expect(names()).toHaveLength(2)
    expect(bindings()).toEqual({ active: names()[1] })
    expect(requests).toEqual(['factors', 'factors'])
  })

  it('keeps a factor in place when it is renamed, and still refuses a taken name', async () => {
    await openExisting()
    fireEvent.change(factorName(), { target: { value: 'Other' } })
    click('Save factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('A factor with this name already exists.')
    expect(requests).toEqual([])
    fireEvent.change(factorName(), { target: { value: 'Tone' } })
    click('Save factor')
    await dialogGone()
    expect(names()).toEqual(['Tone', 'Other'])
    expect(bindings()).toEqual({ 'config.prompt': 'Tone' })
  })

  it('offers Save and Cancel only when there is something to save', async () => {
    const buttons = () => ['Save factor', 'Cancel'].map((name) => screen.queryByRole('button', { name }) !== null)
    await openExisting()
    expect(buttons()).toEqual([false, false])
    fireEvent.change(factorName(), { target: { value: 'Tone' } })
    expect(buttons()).toEqual([true, true])
    fireEvent.change(factorName(), { target: { value: 'Prompts' } })
    expect(buttons()).toEqual([false, false])
    // A factor type that is not in use yet is a new factor, ready to save.
    click('System prompt levels')
    expect(buttons()).toEqual([true, true])
  })

  it('asks before closing with edits, and discards without saving', async () => {
    await openExisting()
    click('Close')
    await dialogGone()
    cleanup()
    await openExisting()
    fireEvent.change(factorName(), { target: { value: 'Tone' } })
    fireEvent.keyDown(factorName(), { key: 'Escape' })
    expect(await screen.findByRole('dialog', { name: 'Save your changes?' })).toBeInTheDocument()
    click('Discard changes')
    await dialogGone()
    expect(requests).toEqual([])
  })

  it('removes the declaration and the binding together', async () => {
    failSave = 1
    await openExisting()
    click('Remove factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(names()).toEqual(['Prompts', 'Other'])
    expect(bindings()).toEqual({ 'config.prompt': 'Prompts' })
    click('Remove factor')
    await waitFor(() => expect(bindings()).toEqual({}))
    expect(names()).toEqual(['Other'])
  })

  it.each([
    ['critic_gate', gate, 'Critic Gate factor', 'This critic gate on/off'],
    ['output_parser', { id: 'parser', type: 'output_parser', position: { x: 0, y: 200 }, data: defaultOutputParserNodeData('Parser') } as ProtocolNode, 'Output Parser factor', 'This output parser on/off'],
  ] as const)('gives a %s on/off factor the same dialog as other nodes', async (_type, node, title, option) => {
    renderCanvas([node])
    toolbar(node.id)
    expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: option })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Level 1 label')).toHaveValue('Disabled')
    // A new factor can be saved as suggested.
    click('Save factor')
    await dialogGone()
    expect(bindings(node.id)).toEqual({ 'config.enabled': names()[0] })
    expect(requests).toEqual(['factors'])

    // Opened again from the inspector: nothing to save until something changes.
    fireEvent.doubleClick(screen.getByTestId(`rf__node-${node.id}`))
    fireEvent.click(await screen.findByRole('button', { name: /^Factor:/ }))
    expect(await screen.findByRole('dialog', { name: title })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save factor' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Level 2 label'), { target: { value: 'On' } })
    click('Save factor')
    await dialogGone()
    expect(design[0].level_labels).toEqual(['Disabled', 'On'])

    toolbar(node.id)
    click('Remove factor')
    await dialogGone()
    expect(names()).toEqual([])
    expect(bindings(node.id)).toEqual({})
  })

  it('refuses a save that fails, leaving the switch unbound', async () => {
    failSave = 1
    renderCanvas([gate])
    toolbar('gate')
    click('Save factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(names()).toEqual([])
    expect(bindings('gate') ?? {}).toEqual({})
    expect(screen.getByRole('dialog', { name: 'Critic Gate factor' })).toBeInTheDocument()
  })

  it('creates and deletes a factor for the Design tab', async () => {
    const { canvasRef: canvas } = renderCanvas([agent()])
    await act(() => canvas.current!.createFactor(existing, { nodeId: 'agent', fieldPath: 'config.prompt' }))
    expect(names()).toEqual(['Prompts'])
    expect(bindings()).toEqual({ 'config.prompt': 'Prompts' })
    await act(() => canvas.current!.deleteFactor('Prompts'))
    expect(names()).toEqual([])
    expect(bindings()).toEqual({})
    expect(requests).toEqual(['factors', 'factors'])
  })
})
