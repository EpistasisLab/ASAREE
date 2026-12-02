import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { packageImportsApi } from '@/api/client'
import type { ImportResourceConflict, PersonaImportComparison } from '@/types/packageImports'
import { ImportResourceConflicts } from './ImportResourceConflicts'

afterEach(() => vi.restoreAllMocks())

const conflict: ImportResourceConflict = {
  key: 'persona:source', kind: 'persona', source_id: 'source', name: 'Analyst', proposed_name: 'Analyst',
  message: 'A resource with this name already exists.',
  candidates: [{ id: 'existing', name: 'Analyst', fingerprint: 'reviewed', contents_match: false, reuse_reason: null }],
}
const comparison: PersonaImportComparison = {
  existing: { name: 'Analyst', description: 'Registered description', filename: 'analyst.md' },
  incoming: { name: 'Analyst', description: 'Incoming description', filename: null },
  prompts_match: false, truncated: false, limits: { lines: 2000, characters: 200000 },
  rows: [{ change: 'changed', existing: { number: 1, text: 'Use evidence.\r\n', no_final_newline: false },
    incoming: { number: 1, text: 'Use evidence.\n', no_final_newline: false } },
  { change: 'added', existing: null,
    incoming: { number: 2, text: 'Tab\tand spaces', no_final_newline: true } }],
}

function show() {
  vi.spyOn(packageImportsApi, 'validateResourceNames').mockResolvedValue({ errors: {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}>
    <ImportResourceConflicts importId="import" conflicts={[conflict]} busy={false} error={null} onContinue={vi.fn()} />
  </QueryClientProvider>)
}

it('loads the diff only when opened, shows whitespace, and preserves import choices on close', async () => {
  const compare = vi.spyOn(packageImportsApi, 'comparePersona').mockResolvedValue(comparison)
  show()
  expect(compare).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('radio', { name: 'Import with a new name' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'New name for Analyst' }), { target: { value: 'Analyst Imported' } })
  fireEvent.click(screen.getByRole('button', { name: 'View differences for Analyst' }))
  const dialog = await screen.findByRole('dialog', { name: 'Compare persona: Analyst' })
  await within(dialog).findByRole('columnheader', { name: 'Existing: Analyst' })
  expect(compare).toHaveBeenCalledWith('import', 'source', 'existing', 'reviewed', expect.anything())
  expect(within(dialog).getByRole('columnheader', { name: 'Incoming: Analyst' })).toBeInTheDocument()
  expect(dialog.querySelector('[data-change="added"]')).toBeInTheDocument()
  expect(dialog.querySelector('[data-change="changed"]')).toBeInTheDocument()
  expect(within(dialog).queryByText('Use·evidence.␍↵')).not.toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Show whitespace' }))
  expect(within(dialog).getByText('Use·evidence.␍↵')).toBeInTheDocument()
  expect(within(dialog).getByText('Use·evidence.↵')).toBeInTheDocument()
  expect(within(dialog).getByText('Tab⇥and·spaces∅')).toBeInTheDocument()
  fireEvent.click(within(dialog).getByText('Metadata differences'))
  expect(within(dialog).getByText('Registered description')).toBeInTheDocument()
  expect(within(dialog).getByText('Incoming description')).toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Back to import choices' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(screen.getByRole('textbox', { name: 'New name for Analyst' })).toHaveValue('Analyst Imported')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Continue import' })).toBeEnabled())
})

it('reports stale comparison failures and supports retrying', async () => {
  const compare = vi.spyOn(packageImportsApi, 'comparePersona').mockRejectedValueOnce(new Error('This persona changed since review.'))
    .mockResolvedValue(comparison)
  show()
  fireEvent.click(screen.getByRole('button', { name: 'View differences for Analyst' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('This persona changed since review.')
  fireEvent.click(screen.getByRole('button', { name: 'Retry comparison' }))
  await screen.findByRole('columnheader', { name: 'Existing: Analyst' })
  expect(compare).toHaveBeenCalledTimes(2)
})

it('labels truncated previews and renders prompt markup as text', async () => {
  vi.spyOn(packageImportsApi, 'comparePersona').mockResolvedValue({ ...comparison, truncated: true,
    rows: [{ change: 'added', existing: null, incoming: {
      number: 1, text: '<script>not HTML</script>', no_final_newline: false } }] })
  show()
  fireEvent.click(screen.getByRole('button', { name: 'View differences for Analyst' }))
  expect(await screen.findByText(/Differences beyond the preview may be omitted/)).toBeInTheDocument()
  expect(screen.getByText('<script>not HTML</script>')).toBeInTheDocument()
  expect(screen.getByRole('dialog').querySelector('script')).not.toBeInTheDocument()
})
