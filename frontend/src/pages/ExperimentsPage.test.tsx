import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { experimentsApi, packageImportsApi, protocolsApi } from '@/api/client'
import type { DeletionImpact, Experiment } from '@/types/experiments'
import type { Protocol } from '@/types/protocols'
import type { ExecutionSummary } from '@/types/executionResults'
import { ExperimentsPage } from './ExperimentsPage'

vi.mock('@/components/AppHeader', () => ({ AppHeader: () => null }))

const ARCHIVED_AT = '2026-02-01T00:00:00.000Z'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function setup({ archived = [], path = '/experiments' }: { archived?: number[]; path?: string } = {}) {
  vi.spyOn(packageImportsApi, 'list').mockResolvedValue([])
  const experiments = Array.from({ length: 11 }, (_, i) => ({
    id: `experiment-${i}`,
    name: `Study ${i}`,
    description: 'Model comparison',
    design_type: i === 10 ? 'fractional' : 'factorial',
    design_spec: null,
    created_at: new Date(2026, 0, 12 - i).toISOString(),
    archived_at: archived.includes(i) ? ARCHIVED_AT : null,
  } as Experiment))
  vi.spyOn(experimentsApi, 'list').mockImplementation(async () => [...experiments])
  vi.spyOn(experimentsApi, 'remove').mockImplementation(async (id) => {
    experiments.splice(experiments.findIndex((experiment) => experiment.id === id), 1)
  })
  vi.spyOn(experimentsApi, 'update').mockImplementation(async (id, data) => {
    const index = experiments.findIndex((experiment) => experiment.id === id)
    experiments[index] = { ...experiments[index], ...data } as Experiment
    return experiments[index]
  })
  vi.spyOn(experimentsApi, 'getExecutionSummary').mockImplementation(async (id) => ({
    ready: true,
    total: 2,
    scored_count: id === 'experiment-10' ? 2 : 0,
  } as ExecutionSummary))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/experiments" element={<ExperimentsPage />} />
    <Route path="/experiments/:id/protocol" element={<p>Canvas</p>} />
  </Routes></MemoryRouter></QueryClientProvider>)
}

it('filters progress across pages and combines it with design and search', async () => {
  const user = userEvent.setup()
  setup()
  await screen.findByText('Study 0')
  expect(screen.queryByText('Study 10')).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: 'Filter by progress' }))
  await user.click(await screen.findByRole('option', { name: 'Fully scored' }))
  expect(await screen.findByText('Study 10')).toBeInTheDocument()
  expect(screen.queryByText('Study 0')).not.toBeInTheDocument()
  expect(screen.getByText('Page 1 of 1')).toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: 'Filter by design type' }))
  await user.click(await screen.findByRole('option', { name: 'factorial' }))
  expect(await screen.findByText('No experiments match your search or filters.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
  expect(await screen.findByText('Study 0')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Study 10' } })
  expect(await screen.findByText('Study 10')).toBeInTheDocument()
  expect(screen.queryByText('Study 0')).not.toBeInTheDocument()
})

it('does not classify failed summaries as experiments with no cells', async () => {
  const user = userEvent.setup()
  setup()
  vi.mocked(experimentsApi.getExecutionSummary).mockRejectedValue(new Error('Unavailable'))
  await screen.findByText('Study 0')
  await user.click(screen.getByRole('combobox', { name: 'Filter by progress' }))
  await user.click(await screen.findByRole('option', { name: 'No cells' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Some progress could not be loaded')
  expect(screen.queryByText('Study 10')).not.toBeInTheDocument()
})

it('keeps archived experiments in their own tab and points searches to it', async () => {
  const user = userEvent.setup()
  setup({ archived: [0, 1] })
  expect(await screen.findByText('Study 2')).toBeInTheDocument()
  expect(screen.queryByText('Study 0')).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Active 9' })).toBeInTheDocument()

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Study 0' } })
  await user.click(await screen.findByRole('button', { name: '1 match in Archived' }))
  expect(await screen.findByText('Study 0')).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Archived 2' })).toHaveAttribute('aria-selected', 'true')

  await user.click(screen.getByRole('button', { name: 'Clear filters' }))
  expect(screen.getByText('Study 1')).toBeInTheDocument()
  expect(screen.queryByText('Study 2')).not.toBeInTheDocument()
})

it('archives from the tile menu without opening the experiment, and undoes it', async () => {
  const user = userEvent.setup()
  setup()
  await screen.findByText('Study 0')
  await user.click(screen.getByRole('button', { name: 'Actions for Study 0' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }))
  await waitFor(() => expect(screen.queryByText('Study 0')).not.toBeInTheDocument())
  expect(screen.queryByText('Canvas')).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('“Study 0” archived')

  await user.click(screen.getByRole('button', { name: 'Undo' }))
  expect(await screen.findByText('Study 0')).toBeInTheDocument()
  expect(experimentsApi.update).toHaveBeenLastCalledWith('experiment-0', { archived_at: null })
  expect(screen.getByRole('status')).toBeEmptyDOMElement()
})

it('restores from the archived view, and undo keeps the original archive time', async () => {
  const user = userEvent.setup()
  setup({ archived: [3], path: '/experiments?view=archived' })
  await user.click(await screen.findByRole('button', { name: 'Actions for Study 3' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Restore' }))
  expect(await screen.findByText('No archived experiments.')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Undo' }))
  expect(await screen.findByText('Study 3')).toBeInTheDocument()
  expect(experimentsApi.update).toHaveBeenLastCalledWith('experiment-3', { archived_at: ARCHIVED_AT })
})

it('opens an archived experiment from its tile', async () => {
  const user = userEvent.setup()
  setup({ archived: [3], path: '/experiments?view=archived' })
  await user.click(await screen.findByText('Study 3'))
  expect(await screen.findByText('Canvas')).toBeInTheDocument()
})

it('reports a failed archive and keeps the experiment in place', async () => {
  const user = userEvent.setup()
  setup()
  vi.mocked(experimentsApi.update).mockRejectedValue(new Error('Stop or finish active runs before archiving.'))
  await user.click(await screen.findByRole('button', { name: 'Actions for Study 0' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Archive' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not archive “Study 0”. Stop or finish active runs before archiving.')
  expect(screen.getByText('Study 0')).toBeInTheDocument()
})

it('links to the archive when every experiment is archived', async () => {
  const user = userEvent.setup()
  setup({ archived: Array.from({ length: 11 }, (_, i) => i) })
  expect(await screen.findByText('All experiments are archived.')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'View archived' }))
  expect(await screen.findByText('Study 0')).toBeInTheDocument()
})

async function openDeleteDialog(impact: DeletionImpact, published: string | null = 'v1') {
  const user = userEvent.setup()
  setup({ archived: [3, 4], path: '/experiments?view=archived' })
  vi.spyOn(experimentsApi, 'getDeletionImpact').mockResolvedValue(impact)
  vi.spyOn(protocolsApi, 'list').mockResolvedValue([{ id: 'p', published_revision_id: published } as Protocol])
  await user.click(await screen.findByRole('button', { name: 'Actions for Study 3' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Delete permanently…' }))
  const dialog = await screen.findByRole('dialog', { name: 'Delete this experiment permanently?' })
  return { user, dialog }
}

it('requires typing the name before deleting an experiment with results', async () => {
  const { user, dialog } = await openDeleteDialog({ version_count: 1, run_count: 240, result_count: 12 })
  expect(await within(dialog).findByText(/1 published version, 240 runs and 12 scored results will be deleted/)).toBeInTheDocument()
  expect(await within(dialog).findByRole('button', { name: 'Experiment package' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Results (CSV)' })).toBeInTheDocument()
  const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' })
  expect(confirm).toBeDisabled()
  await user.type(within(dialog).getByRole('textbox'), 'Study 4{Enter}')
  expect(confirm).toBeDisabled()
  expect(experimentsApi.remove).not.toHaveBeenCalled()

  await user.clear(within(dialog).getByRole('textbox'))
  await user.type(within(dialog).getByRole('textbox'), 'Study 3')
  await user.click(confirm)
  await waitFor(() => expect(screen.queryByText('Study 3')).not.toBeInTheDocument())
  expect(experimentsApi.remove).toHaveBeenCalledWith('experiment-3')
  expect(screen.getByText('Study 4')).toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('“Study 3” permanently deleted')
  expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
})

it('deletes an unused experiment without typing, and reports a refusal', async () => {
  const { user, dialog } = await openDeleteDialog({ version_count: 0, run_count: 0, result_count: 0 }, null)
  vi.mocked(experimentsApi.remove).mockRejectedValueOnce(new Error('Stop or finish active runs before deleting this experiment.'))
  const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' })
  await waitFor(() => expect(confirm).toBeEnabled())
  expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
  expect(within(dialog).queryByRole('button', { name: 'Experiment package' })).not.toBeInTheDocument()
  await user.click(confirm)
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Stop or finish active runs')
  await user.click(confirm)
  await waitFor(() => expect(screen.queryByText('Study 3')).not.toBeInTheDocument())
})

it('does not offer permanent deletion for active experiments', async () => {
  const user = userEvent.setup()
  setup()
  await user.click(await screen.findByRole('button', { name: 'Actions for Study 0' }))
  expect(await screen.findByRole('menuitem', { name: 'Archive' })).toBeInTheDocument()
  expect(screen.queryByRole('menuitem', { name: 'Delete permanently…' })).not.toBeInTheDocument()
})
