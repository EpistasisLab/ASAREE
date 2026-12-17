import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRef } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, experimentsApi, protocolsApi } from '@/api/client'
import { protocolGraphQueryKey } from '@/lib/protocolGraph'
import type { Experiment } from '@/types/experiments'
import {
  defaultAgentNodeData,
  defaultCriticGateNodeData,
  defaultReasonActPatternNodeData,
  defaultScriptNodeData,
  type Protocol,
  type ProtocolGraph,
  type ProtocolNode,
} from '@/types/protocols'
import { ProtocolCanvas, type ProtocolCanvasHandle } from './ProtocolCanvas'
import { AUTOSAVE_DELAY_MS } from './useGraphPersistence'

vi.mock('./PythonCodeEditor', () => ({
  PythonCodeEditor: ({ value }: { value: string }) => <textarea aria-label="Python code" value={value} readOnly />,
}))

function saved(graph: ProtocolGraph): Protocol {
  return {
    id: 'protocol-1', name: 'Protocol', description: null, experiment_id: null, graph,
    published_revision_id: null, published_revision: null, has_unpublished_changes: true, created_at: '', updated_at: '',
  }
}

// A PATCH the test answers by hand, so "in flight" is a state it can inspect.
function deferredUpdates() {
  const calls: { graph: ProtocolGraph; succeed: () => void; fail: (error: Error) => void }[] = []
  vi.mocked(protocolsApi.update).mockImplementation((_id, { graph }) => new Promise((resolve, reject) => {
    calls.push({ graph: graph!, succeed: () => resolve(saved(graph!)), fail: reject })
  }))
  return calls
}

const gate = (): ProtocolNode => ({ id: 'gate', type: 'critic_gate', position: { x: 100, y: 100 }, data: defaultCriticGateNodeData('Reviewer') })

function renderCanvas(nodes: ProtocolNode[], { experimentId = null, locked = false }: { experimentId?: string | null; locked?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const canvasRef = createRef<ProtocolCanvasHandle>()
  const graph: ProtocolGraph = { nodes, edges: [] }
  const ui = (experimentLocked: boolean) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReactFlowProvider>
          <ProtocolCanvas ref={canvasRef} protocolId="protocol-1" experimentId={experimentId} initialGraph={graph}
            hasUnpublishedChanges={false} publishedRevision={null} experimentLocked={experimentLocked} />
        </ReactFlowProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
  const result = render(ui(locked))
  return {
    ...result,
    canvasRef,
    setLocked: (next: boolean) => result.rerender(ui(next)),
    liveConfig: (id: string) => client.getQueryData<ProtocolGraph>(protocolGraphQueryKey('protocol-1'))!
      .nodes.find((node) => node.id === id)!.data.config as Record<string, unknown>,
  }
}

const open = (id: string) => fireEvent.doubleClick(screen.getByTestId(`rf__node-${id}`))
const goal = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Review instructions' })
const editGoal = (value: string) => fireEvent.change(goal(), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const inspectorClosed = () => expect(screen.queryByRole('textbox', { name: 'Review instructions' })).not.toBeInTheDocument()

describe('node inspector Save and Cancel', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([])
    vi.spyOn(protocolsApi, 'get').mockImplementation(async () => saved({ nodes: [], edges: [] }))
    vi.spyOn(protocolsApi, 'update').mockImplementation(async (_id, { graph }) => saved(graph!))
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('issues no request for edits until Save, however long the user waits', async () => {
    const { liveConfig } = renderCanvas([gate()])
    open('gate')
    editGoal('Check the math')
    await settle(AUTOSAVE_DELAY_MS * 5)
    expect(protocolsApi.update).not.toHaveBeenCalled()
    expect(liveConfig('gate').goal).not.toBe('Check the math')
  })

  it('discards on Cancel without saving, including after unmount', async () => {
    const { unmount } = renderCanvas([gate()])
    open('gate')
    const original = goal().value
    editGoal('Check the math')
    click('Cancel')
    inspectorClosed()
    open('gate')
    expect(goal()).toHaveValue(original)
    editGoal('Again')
    unmount()
    await settle(AUTOSAVE_DELAY_MS * 2)
    expect(protocolsApi.update).not.toHaveBeenCalled()
  })

  it('saves the latest draft once and closes only after the server confirms', async () => {
    const calls = deferredUpdates()
    const { liveConfig } = renderCanvas([gate()])
    open('gate')
    editGoal('First')
    editGoal('Final')
    const save = screen.getByRole('button', { name: 'Save' })
    fireEvent.click(save)
    fireEvent.click(save)
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    fireEvent.keyDown(goal(), { key: 'Escape' })
    await settle(AUTOSAVE_DELAY_MS * 2)
    expect(goal()).toBeInTheDocument()
    expect(liveConfig('gate').goal).not.toBe('Final')

    calls[0].succeed()
    await settle(AUTOSAVE_DELAY_MS * 2)
    inspectorClosed()
    expect(liveConfig('gate').goal).toBe('Final')
    expect(calls).toHaveLength(1)
    expect(calls[0].graph.nodes[0].data.config).toMatchObject({ goal: 'Final' })
  })

  it('keeps the draft on failure, never autosaves it, and retries', async () => {
    vi.mocked(protocolsApi.update).mockRejectedValueOnce(new ApiError(500, 'Server unavailable'))
    const { liveConfig } = renderCanvas([gate()])
    open('gate')
    editGoal('Keep me')
    click('Save')
    await settle(AUTOSAVE_DELAY_MS * 2)
    expect(screen.getByRole('alert')).toHaveTextContent('Server unavailable')
    expect(goal()).toHaveValue('Keep me')
    expect(liveConfig('gate').goal).not.toBe('Keep me')
    expect(protocolsApi.update).toHaveBeenCalledTimes(1)

    click('Save')
    await settle()
    inspectorClosed()
    expect(liveConfig('gate').goal).toBe('Keep me')
  })

  it('queues Save behind an autosave already in flight', async () => {
    const calls = deferredUpdates()
    const { canvasRef } = renderCanvas([gate()])
    act(() => canvasRef.current!.bindFactor('gate', 'config.enabled', 'Critic on'))
    await settle(AUTOSAVE_DELAY_MS)
    expect(calls).toHaveLength(1)
    open('gate')
    editGoal('After autosave')
    click('Save')
    await settle()
    expect(calls).toHaveLength(1)
    calls[0].succeed()
    await settle()
    expect(calls).toHaveLength(2)
    expect(calls[1].graph.nodes[0].data).toMatchObject({
      config: { goal: 'After autosave' }, factor_bindings: { 'config.enabled': 'Critic on' },
    })
  })

  it('does not let a canvas change made during Save put the old node back', async () => {
    const calls = deferredUpdates()
    const { canvasRef } = renderCanvas([gate()])
    open('gate')
    editGoal('Saved')
    click('Save')
    act(() => canvasRef.current!.bindFactor('gate', 'config.enabled', 'Critic on'))
    await settle(AUTOSAVE_DELAY_MS)
    calls[0].succeed()
    await settle(AUTOSAVE_DELAY_MS)
    expect(calls).toHaveLength(2)
    expect(calls[1].graph.nodes[0].data).toMatchObject({
      config: { goal: 'Saved' }, factor_bindings: { 'config.enabled': 'Critic on' },
    })
  })

  it('closes directly when clean and asks first when dirty', async () => {
    renderCanvas([gate()])
    open('gate')
    click('Close')
    inspectorClosed()

    open('gate')
    editGoal('Unsaved')
    fireEvent.keyDown(goal(), { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Save your changes?' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Save your changes?' }), { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog', { name: 'Save your changes?' })).not.toBeInTheDocument()
    expect(goal()).toHaveValue('Unsaved')
    click('Close')
    click('Discard changes')
    inspectorClosed()
    await settle(AUTOSAVE_DELAY_MS * 2)
    expect(protocolsApi.update).not.toHaveBeenCalled()
  })

  it('shows Save and Cancel only while there are edits', () => {
    renderCanvas([gate()])
    open('gate')
    const original = goal().value
    const buttons = () => ['Save', 'Cancel'].map((name) => screen.queryByRole('button', { name }) !== null)
    expect(buttons()).toEqual([false, false])
    editGoal('Changed')
    expect(buttons()).toEqual([true, true])
    editGoal(original)
    expect(buttons()).toEqual([false, false])
  })

  it('counts a rename as an edit while it is being typed, and Escape undoes only the rename', () => {
    renderCanvas([gate()])
    open('gate')
    click('Reviewer')
    const title = screen.getByDisplayValue('Reviewer')
    fireEvent.change(title, { target: { value: 'Judge' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    fireEvent.keyDown(title, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reviewer' })).toBeInTheDocument()
    expect(goal()).toBeInTheDocument()
  })

  it('saves from the close prompt, returning to the editor if that fails', async () => {
    vi.mocked(protocolsApi.update).mockRejectedValueOnce(new ApiError(500, 'Server unavailable'))
    const { liveConfig } = renderCanvas([gate()])
    open('gate')
    editGoal('From prompt')
    click('Close')
    click('Save & Close')
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('Server unavailable')
    expect(goal()).toHaveValue('From prompt')

    click('Close')
    click('Save & Close')
    await settle()
    inspectorClosed()
    expect(liveConfig('gate').goal).toBe('From prompt')
  })

  it('blocks an out-of-range value but lets an incomplete node be saved', async () => {
    renderCanvas([{ id: 'pattern', type: 'pattern_reason_act', position: { x: 0, y: 0 }, data: defaultReasonActPatternNodeData('Loop') }])
    open('pattern')
    const iterations = screen.getByRole('spinbutton', { name: 'Max iterations' })
    fireEvent.change(iterations, { target: { value: '-2' } })
    click('Save')
    expect(screen.getByRole('alert')).toHaveTextContent('Max iterations must be at least 1.')
    expect(protocolsApi.update).not.toHaveBeenCalled()

    fireEvent.change(iterations, { target: { value: '' } })
    click('Save')
    expect(screen.getByRole('dialog', { name: 'Required fields are empty' })).toBeInTheDocument()
    click('Save anyway')
    await settle()
    expect(vi.mocked(protocolsApi.update).mock.calls[0][1].graph!.nodes[0].data.config).toMatchObject({ max_iterations: null })
  })

  it('warns on browser unload only while there is something to lose', async () => {
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    const calls = deferredUpdates()
    renderCanvas([gate()])
    open('gate')
    expect(unload()).toBe(false)
    editGoal('Unsaved')
    expect(unload()).toBe(true)
    click('Save')
    expect(unload()).toBe(true)
    calls[0].succeed()
    await settle()
    expect(unload()).toBe(false)
  })

  it('saves before continuing to an action that leaves the inspector', async () => {
    const data = defaultAgentNodeData('Writer')
    renderCanvas([{ id: 'agent', type: 'agent', position: { x: 0, y: 0 }, data }])
    open('agent')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Require specific output format' }))
    click('Connect an Output Parser')
    expect(protocolsApi.update).not.toHaveBeenCalled()
    click('Save & Continue')
    await settle()
    expect(vi.mocked(protocolsApi.update).mock.calls[0][1].graph!.nodes[0].data.config).toMatchObject({ require_output_parser: true })
    expect(screen.getByPlaceholderText('Search node types…')).toBeInTheDocument()
  })

  it('asks before a factor badge replaces a dirty inspector', async () => {
    const data = { ...defaultScriptNodeData('Score'), factor_bindings: { config: 'Variants' } }
    vi.spyOn(experimentsApi, 'get').mockResolvedValue({
      id: 'experiment-1', name: 'Experiment', design_spec: { factors: [{ name: 'Variants', levels: [data.config, data.config], level_type: 'script_config' }], metrics: [] },
      measurement_plan: null, dataset_ids: [], locked_at: null,
    } as unknown as Experiment)
    renderCanvas([{ id: 'script', type: 'script', position: { x: 0, y: 0 }, data }], { experimentId: 'experiment-1' })
    await settle()
    open('script')
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'renamed' } })
    click('Factor: Variants')
    expect(screen.queryByRole('heading', { name: 'Variants' })).not.toBeInTheDocument()
    const prompt = within(screen.getByRole('dialog', { name: 'Save your changes?' }))
    fireEvent.click(prompt.getByRole('button', { name: 'Discard changes' }))
    await settle()
    expect(screen.getByRole('heading', { name: 'Variants' })).toBeInTheDocument()
  })

  it('keeps a dirty inspector open when the experiment is locked under it', async () => {
    const { setLocked } = renderCanvas([gate()])
    open('gate')
    editGoal('Unsaved')
    setLocked(true)
    click('Save')
    expect(screen.getByRole('alert')).toHaveTextContent('Unlock the experiment before saving changes.')
    expect(goal()).toHaveValue('Unsaved')
    expect(protocolsApi.update).not.toHaveBeenCalled()
  })
})
