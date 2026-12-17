import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRef } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, experimentsApi, protocolsApi } from '@/api/client'
import type { DesignFactor, Experiment } from '@/types/experiments'
import { defaultAgentNodeData, defaultCriticGateNodeData, type Protocol, type ProtocolGraph, type ProtocolNode } from '@/types/protocols'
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
let failGraph: number
let failDesign: (call: number) => boolean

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
    failGraph = 0
    failDesign = () => false
    let designCalls = 0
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
      if (!patch.design_spec) return experiment()
      requests.push('design')
      if (failDesign(++designCalls)) throw new ApiError(500, 'Design unavailable')
      design = patch.design_spec.factors ?? []
      return experiment()
    })
    vi.spyOn(protocolsApi, 'update').mockImplementation(async (_id, patch) => {
      requests.push('graph')
      if (failGraph-- > 0) throw new ApiError(500, 'Canvas unavailable')
      graph = patch.graph!
      return protocol()
    })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('closes only after both the design and the binding are confirmed', async () => {
    let confirm = () => {}
    vi.mocked(protocolsApi.update).mockImplementation((_id, patch) => new Promise((resolve) => {
      confirm = () => { graph = patch.graph!; resolve({ experiment_id: null } as unknown as Protocol) }
    }))
    renderCanvas([agent()])
    toolbar('agent')
    click('Save factor')
    await waitFor(() => expect(protocolsApi.update).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(names()).toHaveLength(1)
    await act(async () => confirm())
    await dialogGone()
    expect(bindings()).toEqual({ active: names()[0] })
  })

  it('puts the design back when the binding fails, and a retry succeeds', async () => {
    failGraph = 1
    renderCanvas([agent()])
    toolbar('agent')
    click('Save factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing was changed: Canvas unavailable')
    expect(names()).toEqual([])
    click('Save factor')
    await dialogGone()
    expect(requests).toEqual(['design', 'graph', 'design', 'design', 'graph'])
    expect(bindings()).toEqual({ active: names()[0] })
  })

  it.each([
    ['a new factor', async () => { renderCanvas([agent()], [other]); toolbar('agent') }, 2],
    ['a renamed factor', openExisting, 2],
  ])('finishes %s on retry even when it could not be undone', async (_label, open, total) => {
    await open()
    failGraph = 1
    failDesign = (call) => call === 2
    fireEvent.change(factorName(), { target: { value: 'Renamed' } })
    click('Save factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('not attached to the canvas yet')
    expect(names()).toContain('Renamed')
    // Even under another name: the half-saved one must not be left behind.
    fireEvent.change(factorName(), { target: { value: 'Final' } })
    click('Save factor')
    await dialogGone()
    expect(names()).toHaveLength(total)
    expect(names()).toEqual(expect.arrayContaining(['Final', 'Other']))
    expect(Object.values(bindings()!)).toEqual(['Final'])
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
    failGraph = 1
    await openExisting()
    click('Remove factor')
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing was changed')
    expect(names()).toEqual(['Prompts', 'Other'])
    click('Remove factor')
    await waitFor(() => expect(bindings()).toEqual({}))
    expect(names()).toEqual(['Other'])
  })

  it('creates a factor from inside an inspector and confirms its binding', async () => {
    failGraph = 1
    renderCanvas([gate])
    fireEvent.doubleClick(screen.getByTestId('rf__node-gate'))
    click('Make experimental factor')
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/nothing was changed/)).toBeInTheDocument()
    expect(names()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('button', { name: /^Factor:/ })).toBeInTheDocument()
    expect(bindings('gate')).toEqual({ 'config.enabled': names()[0] })
  })

  it('creates and deletes a factor for the Design tab', async () => {
    const { canvasRef: canvas } = renderCanvas([agent()])
    await act(() => canvas.current!.createFactor(existing, { nodeId: 'agent', fieldPath: 'config.prompt' }))
    expect(names()).toEqual(['Prompts'])
    expect(bindings()).toEqual({ 'config.prompt': 'Prompts' })
    await act(() => canvas.current!.deleteFactor('Prompts'))
    expect(names()).toEqual([])
    expect(bindings()).toEqual({})
  })
})
