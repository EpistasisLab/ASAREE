import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CanvasToast } from './CanvasToast'

describe('CanvasToast', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('closes after its duration, with the countdown paused while hovered or focused', () => {
    const onDismiss = vi.fn()
    render(<CanvasToast message="Deleted “Writer”." durationMs={30_000} actionLabel="Undo" onAction={() => {}} onDismiss={onDismiss} />)
    const toast = screen.getByRole('status')
    const countdown = screen.getByTestId('toast-countdown')
    expect(countdown).toHaveAttribute('aria-hidden')
    expect(countdown.style.animationPlayState).toBe('running')

    act(() => vi.advanceTimersByTime(20_000))
    fireEvent.mouseEnter(toast)
    expect(countdown.style.animationPlayState).toBe('paused')
    act(() => vi.advanceTimersByTime(60_000))
    fireEvent.mouseLeave(toast)
    fireEvent.focus(screen.getByRole('button', { name: 'Undo' }))
    act(() => vi.advanceTimersByTime(60_000))
    expect(onDismiss).not.toHaveBeenCalled()

    fireEvent.blur(screen.getByRole('button', { name: 'Undo' }))
    act(() => vi.advanceTimersByTime(9_999))
    expect(onDismiss).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
  it('shows the action shortcut without adding it to the button name', () => {
    render(<CanvasToast message="Deleted “Writer”." durationMs={30_000} actionLabel="Undo" actionShortcut={{ label: 'Ctrl+Z', keys: 'Control+Z' }} onAction={() => {}} onDismiss={() => {}} />)
    const undo = screen.getByRole('button', { name: 'Undo' })
    expect(undo).toHaveAttribute('aria-keyshortcuts', 'Control+Z')
    expect(undo).toHaveTextContent('Ctrl+Z')
  })
})
