import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { packageImportsApi } from '@/api/client'
import type { ImportResourceConflict } from '@/types/packageImports'
import { ImportResourceConflicts } from './ImportResourceConflicts'

afterEach(() => vi.restoreAllMocks())
const conflict: ImportResourceConflict = {
  key: 'persona:analyst', kind: 'persona', source_id: 'analyst', name: 'Analyst', proposed_name: 'Analyst',
  message: 'Name already exists', candidates: [],
}
function show() {
  const proceed = vi.fn()
  render(<ImportResourceConflicts importId="import" conflicts={[conflict]} busy={false} error={null} onContinue={proceed} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Import with a new name' }))
  return proceed
}
function typeName(value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'New name for Analyst' }), { target: { value } })
}

it('blocks existing names and enables Continue only after a new name is checked', async () => {
  const check = vi.spyOn(packageImportsApi, 'validateResourceNames').mockResolvedValueOnce({
    errors: { 'persona:analyst': 'A resource with this name already exists.' },
  }).mockResolvedValue({ errors: {} })
  const proceed = show()
  expect(check).not.toHaveBeenCalled()
  typeName('Existing Analyst')
  expect(screen.getByText('Checking name availability…')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  expect(await screen.findByRole('alert')).toHaveTextContent('already exists')
  expect(screen.getByRole('textbox', { name: 'New name for Analyst' })).toHaveAttribute('aria-invalid', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'Continue import' }))
  expect(proceed).not.toHaveBeenCalled()
  typeName('New Analyst')
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  await screen.findByText('Name is available.')
  fireEvent.click(screen.getByRole('button', { name: 'Continue import' }))
  expect(proceed).toHaveBeenCalledWith([{ kind: 'persona', source_id: 'analyst', action: 'rename', name: 'New Analyst' }])
})

it('ignores an older name-check response after the user edits the name', async () => {
  let finish: ((result: { errors: Record<string, string> }) => void) | undefined
  const oldCheck = new Promise<{ errors: Record<string, string> }>(resolve => { finish = resolve })
  const check = vi.spyOn(packageImportsApi, 'validateResourceNames').mockReturnValueOnce(oldCheck)
    .mockResolvedValue({ errors: {} })
  show()
  typeName('Old name')
  await waitFor(() => expect(check).toHaveBeenCalledTimes(1))
  typeName('New name')
  await screen.findByText('Name is available.')
  await act(async () => { finish?.({ errors: { 'persona:analyst': 'Old name already exists.' } }) })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeEnabled()
  expect(check.mock.calls[0][2]?.aborted).toBe(true)
})

it('blocks Continue when availability cannot be checked and supports retry', async () => {
  vi.spyOn(packageImportsApi, 'validateResourceNames').mockRejectedValueOnce(new Error('Service unavailable'))
    .mockResolvedValue({ errors: {} })
  show()
  typeName('New name')
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not check names')
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry name check' }))
  await screen.findByText('Name is available.')
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeEnabled()
})

it('checks again when the user edits away from a name and then returns to it', async () => {
  const check = vi.spyOn(packageImportsApi, 'validateResourceNames').mockResolvedValue({ errors: {} })
  show()
  typeName('Available name')
  await screen.findByText('Name is available.')
  typeName('Another name')
  typeName('Available name')
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  expect(screen.queryByText('Name is available.')).not.toBeInTheDocument()
  await screen.findByText('Name is available.')
  expect(check).toHaveBeenCalledTimes(2)
})
