import { fireEvent, render, screen } from '@testing-library/react'
import type { Node } from '@xyflow/react'
import { describe, expect, it, vi } from 'vitest'
import { DeleteNodeConfirmDialog } from './DeleteNodeConfirmDialog'

const node = (id: string, label: string): Node => ({ id, type: 'tool', position: { x: 0, y: 0 }, data: { label } })

describe('DeleteNodeConfirmDialog', () => {
  it('selects and deselects every optional connected node, leaving shared ones out', () => {
    const onConfirm = vi.fn()
    render(
      <DeleteNodeConfirmDialog
        nodes={[node('agent', 'Writer')]}
        related={{ required: [], optional: [node('a', 'Search'), node('b', 'Fetch')], shared: [{ node: node('m', 'Model'), alsoUsedBy: ['Reviewer'] }] }}
        factorsFor={() => []}
        notesFor={() => []}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />,
    )
    const search = screen.getByRole('checkbox', { name: 'Search' })
    const fetch = screen.getByRole('checkbox', { name: 'Fetch' })

    fireEvent.click(search)
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(search).toBeChecked()
    expect(fetch).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Model/ })).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Deselect all' }))
    expect(search).not.toBeChecked()
    expect(fetch).not.toBeChecked()

    fireEvent.click(fetch)
    fireEvent.click(search)
    expect(screen.getByRole('button', { name: 'Deselect all' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect([...onConfirm.mock.calls[0][0].nodeIds].sort()).toEqual(['a', 'agent', 'b'])
  })

  it('offers no select-all for a single connected node', () => {
    render(
      <DeleteNodeConfirmDialog
        nodes={[node('agent', 'Writer')]}
        related={{ required: [], optional: [node('a', 'Search')], shared: [] }}
        factorsFor={() => []}
        notesFor={() => []}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Select all' })).not.toBeInTheDocument()
  })
})
