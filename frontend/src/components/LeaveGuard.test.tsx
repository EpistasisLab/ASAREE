import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, authApi, protocolsApi, setStoredAccessToken } from '@/api/client'
import { AppHeader } from '@/components/AppHeader'
import { LeaveGuardProvider } from '@/components/LeaveGuardProvider'
import { FactorEditorDialog } from '@/components/protocol/FactorEditorDialog'
import { ProtocolCanvas } from '@/components/protocol/ProtocolCanvas'
import { AuthProvider } from '@/contexts/AuthContext'
import { appRoutes } from '@/routes'
import type { User } from '@/types/auth'
import { defaultCriticGateNodeData, defaultReasonActPatternNodeData, type Protocol, type ProtocolGraph, type ProtocolNode } from '@/types/protocols'

vi.mock('@/components/protocol/PythonCodeEditor', () => ({ PythonCodeEditor: () => null }))

const saved = (graph: ProtocolGraph): Protocol => ({
  id: 'protocol-1', name: 'Protocol', description: null, experiment_id: null, graph,
  published_revision_id: null, published_revision: null, has_unpublished_changes: true, created_at: '', updated_at: '',
})
const gate: ProtocolNode = { id: 'gate', type: 'critic_gate', position: { x: 0, y: 0 }, data: defaultCriticGateNodeData('Reviewer') }
const pattern: ProtocolNode = { id: 'pattern', type: 'pattern_reason_act', position: { x: 0, y: 0 }, data: defaultReasonActPatternNodeData('Loop') }

function renderPage() {
  const router = createMemoryRouter([{
    path: '*',
    element: (
      <AuthProvider>
        <LeaveGuardProvider>
          <Routes>
            <Route path="/canvas" element={<>
              <AppHeader />
              <ReactFlowProvider>
                <ProtocolCanvas protocolId="protocol-1" experimentId={null} initialGraph={{ nodes: [gate, pattern], edges: [] }}
                  hasUnpublishedChanges={false} publishedRevision={null} />
              </ReactFlowProvider>
            </>} />
            <Route path="*" element={<p>Elsewhere</p>} />
          </Routes>
        </LeaveGuardProvider>
      </AuthProvider>
    ),
  }], { initialEntries: ['/first', '/second', '/canvas'], initialIndex: 2 })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

const back = (router: ReturnType<typeof renderPage>) => act(() => router.navigate(-1))
const goal = () => screen.getByRole('textbox', { name: 'Review instructions' })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name, hidden: true }))
function editGate(value = 'Unsaved') {
  fireEvent.doubleClick(screen.getByTestId('rf__node-gate'))
  fireEvent.change(goal(), { target: { value } })
}
const prompt = () => screen.findByRole('dialog', { name: 'Save your changes?' })

describe('leaving a page with unsaved edits', () => {
  beforeEach(() => {
    vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.spyOn(protocolsApi, 'listRunHeads').mockResolvedValue([])
    vi.spyOn(protocolsApi, 'get').mockResolvedValue(saved({ nodes: [], edges: [] }))
    vi.spyOn(protocolsApi, 'update').mockImplementation(async (_id, { graph }) => saved(graph!))
    vi.spyOn(authApi, 'getMe').mockResolvedValue({ id: 'user', display_name: 'User' } as unknown as User)
    vi.spyOn(authApi, 'logout').mockResolvedValue(undefined)
    setStoredAccessToken('token')
  })
  afterEach(() => {
    cleanup()
    setStoredAccessToken(null)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('goes back without asking when nothing is unsaved', async () => {
    const router = renderPage()
    fireEvent.doubleClick(screen.getByTestId('rf__node-gate'))
    await back(router)
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
  })

  it('stays with the edits when the prompt is dismissed, and asks again next time', async () => {
    const router = renderPage()
    editGate()
    await back(router)
    fireEvent.keyDown(await prompt(), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save your changes?' })).not.toBeInTheDocument())
    expect(goal()).toHaveValue('Unsaved')
    expect(router.state.location.pathname).toBe('/canvas')
    await back(router)
    expect(await prompt()).toBeInTheDocument()
  })

  it('discards and leaves without saving', async () => {
    const router = renderPage()
    editGate()
    await back(router)
    await prompt()
    click('Discard changes')
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/second')
    expect(protocolsApi.update).not.toHaveBeenCalled()
  })

  it('saves, then leaves', async () => {
    const router = renderPage()
    editGate('Keep this')
    await back(router)
    await prompt()
    click('Save & Continue')
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
    expect(protocolsApi.update).toHaveBeenCalledTimes(1)
    expect(vi.mocked(protocolsApi.update).mock.calls[0][1].graph!.nodes[0].data.config).toMatchObject({ goal: 'Keep this' })
  })

  it('stays when that save fails', async () => {
    vi.mocked(protocolsApi.update).mockRejectedValue(new ApiError(500, 'Server unavailable'))
    const router = renderPage()
    editGate()
    await back(router)
    await prompt()
    click('Save & Continue')
    expect(await screen.findByText(/Server unavailable/)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/canvas')
    expect(goal()).toHaveValue('Unsaved')
  })

  it('warns about empty required fields before saving and leaving', async () => {
    const router = renderPage()
    fireEvent.doubleClick(screen.getByTestId('rf__node-pattern'))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Max iterations' }), { target: { value: '' } })
    await back(router)
    await prompt()
    click('Save & Continue')
    expect(await screen.findByRole('dialog', { name: 'Required fields are empty' })).toBeInTheDocument()
    expect(protocolsApi.update).not.toHaveBeenCalled()
    click('Save anyway')
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
    expect(protocolsApi.update).toHaveBeenCalledTimes(1)
  })

  it('answers only the latest of two Back presses', async () => {
    const router = renderPage()
    editGate()
    await back(router)
    await prompt()
    await act(() => router.navigate(-2))
    await prompt()
    click('Discard changes')
    await waitFor(() => expect(router.state.location.pathname).toBe('/first'))
  })

  it('waits for a save already running', async () => {
    let finish = () => {}
    vi.mocked(protocolsApi.update).mockImplementation((_id, { graph }) => new Promise((resolve) => { finish = () => resolve(saved(graph!)) }))
    const router = renderPage()
    editGate()
    click('Save')
    await back(router)
    expect(router.state.location.pathname).toBe('/canvas')
    expect(screen.queryByRole('dialog', { name: 'Save your changes?' })).not.toBeInTheDocument()
    await act(async () => finish())
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
  })

  it('does not stop search-param changes on the same page', async () => {
    const router = renderPage()
    editGate()
    await act(() => router.navigate('/canvas?panel=design'))
    expect(router.state.location.search).toBe('?panel=design')
    expect(goal()).toHaveValue('Unsaved')
  })

  it('asks before logging out, and keeps the session when the user stays', async () => {
    renderPage()
    editGate()
    click('Log out')
    fireEvent.keyDown(await prompt(), { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log out', hidden: true })).toBeEnabled())
    expect(authApi.logout).not.toHaveBeenCalled()
  })

  it('finishes saving before logging out, canvas edits included', async () => {
    const order: string[] = []
    vi.mocked(protocolsApi.update).mockImplementation(async (_id, { graph }) => { order.push('save'); return saved(graph!) })
    vi.mocked(authApi.logout).mockImplementation(async () => { order.push('logout') })
    renderPage()
    // A canvas edit still inside its autosave delay.
    fireEvent.click(screen.getByTestId('rf__node-gate').querySelector('button[aria-label="Deactivate"]')!)
    click('Log out')
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
    expect(order).toEqual(['save', 'logout'])
  })

  it('covers a factor editor the same way', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    const router = createMemoryRouter([{
      path: '*',
      element: <LeaveGuardProvider><Routes>
        <Route path="/design" element={<FactorEditorDialog open onOpenChange={vi.fn()} onSave={save}
          factor={{ name: 'Tone', level_type: 'string', levels: ['a', 'b'], level_labels: ['first', 'second'] }} />} />
        <Route path="*" element={<p>Elsewhere</p>} />
      </Routes></LeaveGuardProvider>,
    }], { initialEntries: ['/first', '/design'], initialIndex: 1 })
    render(<RouterProvider router={router} />)
    fireEvent.change(screen.getByLabelText('Level 1 label'), { target: { value: 'renamed' } })
    await act(() => router.navigate(-1))
    await prompt()
    expect(save).not.toHaveBeenCalled()
    click('Save & Continue')
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('still routes the real app, including its relative redirect', async () => {
    const at = (path: string) => {
      const router = createMemoryRouter(appRoutes, { initialEntries: [path] })
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RouterProvider router={router} /></QueryClientProvider>)
      return router
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 404 })))
    const signedIn = at('/experiments/abc')
    await waitFor(() => expect(signedIn.state.location.pathname).toBe('/experiments/abc/protocol'))
    cleanup()
    setStoredAccessToken(null)
    const signedOut = at('/experiments/abc/protocol')
    await waitFor(() => expect(signedOut.state.location.pathname).toBe('/login'))
  })
})
