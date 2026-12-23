import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FactorClashDialog } from './FactorClashDialog'

describe('FactorClashDialog', () => {
  it('rejects a new name that only looks different from a taken one', () => {
    const onConfirm = vi.fn()
    render(<FactorClashDialog clashes={['Model:Temperature']} takenNames={['Model:Temperature']} onCancel={() => {}} onConfirm={onConfirm} />)
    const name = screen.getByRole('textbox', { name: 'New name for Model › Temperature' })
    expect(name).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()

    fireEvent.change(name, { target: { value: 'Model › Temperature' } })
    expect(screen.getByRole('alert')).toHaveTextContent('A factor with this name already exists.')
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled()

    fireEvent.change(name, { target: { value: '' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a name.')

    fireEvent.change(name, { target: { value: 'Model › Temperature 2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(onConfirm).toHaveBeenCalledWith(new Map([['Model:Temperature', 'Model › Temperature 2']]))
  })
})
