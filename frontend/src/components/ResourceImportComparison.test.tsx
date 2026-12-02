import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { packageImportsApi } from '@/api/client'
import type { ImportResourceConflict, PersonaImportComparison, ResourceImportComparison } from '@/types/packageImports'
import { ImportResourceConflicts } from './ImportResourceConflicts'

afterEach(() => vi.restoreAllMocks())

const conflict: ImportResourceConflict = {
  key: 'skill:source', kind: 'skill', source_id: 'source', name: 'Skill', proposed_name: 'Skill',
  message: 'Name already exists', candidates: [{ id: 'existing', name: 'Skill', fingerprint: 'reviewed',
    contents_match: false, reuse_reason: null }],
}
const text: PersonaImportComparison = {
  existing: { name: 'reference.md', description: null, filename: null },
  incoming: { name: 'reference.md', description: null, filename: null },
  prompts_match: false, truncated: false, limits: { lines: 2000, characters: 200000 },
  rows: [{ change: 'changed', existing: { number: 1, text: 'Old\r\n', no_final_newline: false },
    incoming: { number: 1, text: 'New\n', no_final_newline: false } }],
}
const summary: ResourceImportComparison = {
  kind: 'skill', name: 'Skill', fields: [{ label: 'Description', existing: 'Old description', incoming: 'New description', match: false }],
  files: [{ path: 'reference.md', status: 'changed', existing: { bytes: 5, sha256: 'old-checksum', text: true },
    incoming: { bytes: 4, sha256: 'new-checksum', text: true }, can_diff: true },
  { path: 'binary.bin', status: 'added', existing: null, incoming: { bytes: 2, sha256: 'binary-checksum', text: false }, can_diff: false }],
  text: null, selected_path: null, notices: ['Credential-like files are excluded.'],
}

function show(resource = conflict) {
  vi.spyOn(packageImportsApi, 'validateResourceNames').mockResolvedValue({ errors: {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ImportResourceConflicts importId="import" conflicts={[resource]}
    busy={false} error={null} onContinue={vi.fn()} /></QueryClientProvider>)
}

it('loads file metadata first and fetches text only for the selected file, retaining choices', async () => {
  const compare = vi.spyOn(packageImportsApi, 'compareResource').mockImplementation(async (_id, _kind, _source, _candidate, _fingerprint, path) =>
    path === undefined ? summary : { ...summary, text, selected_path: path })
  show()
  expect(compare).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('radio', { name: 'Use existing “Skill”' }))
  fireEvent.click(screen.getByRole('button', { name: 'View differences for Skill' }))
  const dialog = await screen.findByRole('dialog', { name: 'Compare resource: Skill' })
  await within(dialog).findByText('reference.md')
  expect(compare).toHaveBeenCalledTimes(1)
  expect(compare.mock.calls[0][5]).toBeUndefined()
  expect(within(dialog).getByText('binary-checksum')).toBeInTheDocument()
  expect(within(dialog).getByText('Binary: checksum only')).toBeInTheDocument()
  expect(within(dialog).queryByRole('checkbox', { name: 'Show whitespace' })).not.toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Compare file reference.md' }))
  await within(dialog).findByRole('checkbox', { name: 'Show whitespace' })
  expect(compare.mock.calls[1][5]).toBe('reference.md')
  fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Show whitespace' }))
  expect(within(dialog).getByText('Old␍↵')).toBeInTheDocument()
  expect(within(dialog).getByText('New↵')).toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Back to import choices' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(screen.getByRole('radio', { name: 'Use existing “Skill”' })).toBeChecked()
})

it.each(['dataset', 'mcp'] as const)('shows %s summary fields without enabling incompatible reuse', async kind => {
  vi.spyOn(packageImportsApi, 'compareResource').mockResolvedValue({ ...summary, kind, files: [],
    fields: [{ label: 'Unavailable information', existing: null, incoming: null, match: null }],
    notices: [kind === 'mcp' ? 'Credentials are not exported.' : 'Individual CSV rows are not shown.'] })
  const resource: ImportResourceConflict = { ...conflict, kind, candidates: [{ ...conflict.candidates[0], reuse_reason: 'Inputs differ.' }] }
  show(resource)
  fireEvent.click(screen.getByRole('button', { name: `${kind === 'dataset' ? 'Compare inputs' : 'Compare requirements'} for Skill` }))
  expect(await screen.findByText('Not fully comparable')).toBeInTheDocument()
  expect(screen.getByText('Reuse unavailable: Inputs differ.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back to import choices' }))
  expect(screen.getByRole('radio', { name: 'Use existing “Skill”' })).toBeDisabled()
})

it('opens metadata directly when persona prompts match but metadata differs', async () => {
  vi.spyOn(packageImportsApi, 'comparePersona').mockResolvedValue({ ...text, prompts_match: true,
    existing: { name: 'Analyst', description: 'Old description', filename: 'analyst.md' },
    incoming: { name: 'Analyst', description: 'New description', filename: null } })
  show({ ...conflict, kind: 'persona', candidates: [{ ...conflict.candidates[0], contents_match: true,
    metadata_differences: ['Description', 'Source filename'] }] })
  expect(screen.getByText('Prompt matches exactly.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Compare metadata for Skill' }))
  expect(await screen.findByText('Old description')).toBeVisible()
  expect(screen.getByText('New description')).toBeVisible()
  expect(screen.queryByRole('checkbox', { name: 'Show whitespace' })).not.toBeInTheDocument()
})

it('reports comparison failures without discarding the resource choice', async () => {
  vi.spyOn(packageImportsApi, 'compareResource').mockRejectedValue(new Error('Resource changed since review.'))
  show()
  fireEvent.click(screen.getByRole('radio', { name: 'Import with a new name' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'New name for Skill' }), { target: { value: 'Renamed skill' } })
  fireEvent.click(screen.getByRole('button', { name: 'View differences for Skill' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Resource changed since review.')
  fireEvent.click(screen.getByRole('button', { name: 'Back to import choices' }))
  expect(screen.getByRole('textbox', { name: 'New name for Skill' })).toHaveValue('Renamed skill')
})
