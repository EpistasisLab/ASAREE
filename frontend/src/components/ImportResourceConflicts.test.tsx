import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ImportResourceConflict } from '@/types/packageImports'
import { ImportResourceConflicts } from './ImportResourceConflicts'

const conflicts: ImportResourceConflict[] = [{
  key: 'skill:source', kind: 'skill', source_id: 'source', name: 'source-skill', proposed_name: 'source-skill',
  message: 'A resource with this name already exists.',
  candidates: [{ id: 'existing', name: 'source-skill', fingerprint: 'reviewed', contents_match: false, reuse_reason: null }],
}, {
  key: 'dataset:data', kind: 'dataset', source_id: 'data', name: 'Dataset', proposed_name: 'Dataset',
  message: 'A resource with this name already exists.',
  candidates: [{ id: 'existing-data', name: 'Dataset', fingerprint: 'data', contents_match: false,
    reuse_reason: 'The pinned train/test split differs or is unavailable.' }],
}]

it('requires explicit choices and disables reuse of incompatible datasets', () => {
  const onContinue = vi.fn()
  render(<ImportResourceConflicts conflicts={conflicts} busy={false} error={null} onContinue={onContinue} />)
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  expect(screen.getByRole('radio', { name: 'Use existing “Dataset”' })).toBeDisabled()
  expect(screen.getByText(/Contents differ/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: 'Use existing “source-skill”' }))
  fireEvent.click(screen.getAllByRole('radio', { name: 'Import with a new name' })[1])
  expect(screen.getByRole('button', { name: 'Continue import' })).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'New name for Dataset' }), { target: { value: 'New dataset' } })
  fireEvent.click(screen.getByRole('button', { name: 'Continue import' }))
  expect(onContinue).toHaveBeenCalledWith([
    { kind: 'skill', source_id: 'source', action: 'reuse', destination_id: 'existing', fingerprint: 'reviewed' },
    { kind: 'dataset', source_id: 'data', action: 'rename', name: 'New dataset' },
  ])
})

it('retains choices and reports revalidation errors', () => {
  render(<ImportResourceConflicts conflicts={[conflicts[0]]} busy={false} error="The resource changed. Review again."
    onContinue={vi.fn()} />)
  expect(screen.getByRole('alert')).toHaveTextContent('The resource changed')
  fireEvent.click(screen.getByRole('radio', { name: 'Import with a new name' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'New name for source-skill' }), { target: { value: 'renamed' } })
  expect(screen.getByRole('textbox')).toHaveValue('renamed')
})

it('distinguishes matching persona prompts from metadata differences', () => {
  const persona: ImportResourceConflict = {
    key: 'persona:analyst', kind: 'persona', source_id: 'analyst', name: 'Analyst', proposed_name: 'Analyst',
    message: 'A resource with this name already exists.',
    candidates: [{ id: 'saved', name: 'Analyst', fingerprint: 'reviewed', contents_match: true,
      metadata_differences: ['Description', 'Source filename'], reuse_reason: null }],
  }
  render(<ImportResourceConflicts conflicts={[persona]} busy={false} error={null} onContinue={vi.fn()} />)
  expect(screen.getByText('Prompt text matches the incoming persona.')).toBeInTheDocument()
  expect(screen.getByText(/Metadata differs: Description, Source filename/)).toBeInTheDocument()
  expect(screen.queryByText(/Contents differ/)).not.toBeInTheDocument()
})

it('explains whitespace-only prompt differences without claiming the words differ', () => {
  const persona: ImportResourceConflict = {
    key: 'persona:analyst', kind: 'persona', source_id: 'analyst', name: 'Analyst', proposed_name: 'Analyst',
    message: 'A resource with this name already exists.',
    candidates: [{ id: 'saved', name: 'Analyst', fingerprint: 'reviewed', contents_match: false,
      prompt_difference: 'Prompt text differs only in leading or trailing whitespace, such as a final newline.',
      reuse_reason: null }],
  }
  render(<ImportResourceConflicts conflicts={[persona]} busy={false} error={null} onContinue={vi.fn()} />)
  expect(screen.getByText(/differs only in leading or trailing whitespace/)).toBeInTheDocument()
  expect(screen.getByText(/keeps the existing prompt exactly/)).toBeInTheDocument()
  expect(screen.queryByText(/Prompt text differs \(including whitespace\)/)).not.toBeInTheDocument()
})
