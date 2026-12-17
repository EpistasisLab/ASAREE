import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBackgroundSave } from './useBackgroundSave'

describe('useBackgroundSave', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('saves the latest draft after the debounce', async () => {
    vi.useFakeTimers()
    const save = vi.fn().mockResolvedValue(undefined)
    const { rerender } = renderHook(
      ({ value, signature }) => useBackgroundSave({ draft: value, signature, onSave: save }),
      { initialProps: { value: null as { name: string } | null, signature: 'initial' } },
    )

    rerender({ value: { name: 'First' }, signature: 'first' })
    rerender({ value: { name: 'Latest' }, signature: 'latest' })

    await act(() => vi.advanceTimersByTimeAsync(799))
    expect(save).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith({ name: 'Latest' })
  })

  it('saves a pending change when it unmounts', () => {
    const save = vi.fn().mockResolvedValue(undefined)
    const { unmount } = renderHook(() => useBackgroundSave({ draft: { name: 'Leaving' }, signature: 'leaving', onSave: save }))
    expect(save).not.toHaveBeenCalled()
    unmount()
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'Leaving' })
  })

  it('reports a failure, and retries only once the value has gone away and come back', async () => {
    vi.useFakeTimers()
    const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const { result, rerender } = renderHook(
      ({ draft }) => useBackgroundSave({ draft, signature: 'same', onSave: save }),
      { initialProps: { draft: { name: 'Metric' } as { name: string } | null } },
    )
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(result.current.status).toBe('error')
    expect(save).toHaveBeenCalledTimes(1)
    rerender({ draft: null })
    rerender({ draft: { name: 'Metric' } })
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(result.current.status).toBe('idle')
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('stops reporting a save once it settles, even if the value is no longer wanted', async () => {
    vi.useFakeTimers()
    let finish = () => {}
    const save = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const { result, rerender } = renderHook(
      ({ draft }) => useBackgroundSave({ draft, signature: 'same', onSave: save }),
      { initialProps: { draft: { name: 'Metric' } as { name: string } | null } },
    )
    await act(() => vi.advanceTimersByTimeAsync(800))
    expect(result.current.status).toBe('saving')
    rerender({ draft: null })
    await act(async () => finish())
    expect(result.current.status).toBe('idle')
  })

  it('does not persist an incomplete draft', async () => {
    vi.useFakeTimers()
    const save = vi.fn().mockResolvedValue(undefined)
    renderHook(() => useBackgroundSave({ draft: null, signature: 'invalid', onSave: save }))

    await act(async () => {
      await vi.runAllTimersAsync()
    })
    expect(save).not.toHaveBeenCalled()
  })
})
