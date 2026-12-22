import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'

// A short-lived notice at the bottom of the canvas, with at most one action.
// It closes itself after `durationMs`, but never while the pointer is over it
// or it holds keyboard focus: the countdown pauses, so reaching for the action
// can't run it out. Remount it (with a new `key`) to start a fresh countdown.
export function CanvasToast({ message, detail, error, durationMs, actionLabel, busyLabel, onAction, busy = false, onDismiss }: {
  message: string
  detail?: string
  error?: string
  durationMs: number
  actionLabel?: string
  busyLabel?: string
  onAction?: () => void
  busy?: boolean
  onDismiss: () => void
}) {
  const remainingRef = useRef(durationMs)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const paused = hovered || focused || busy

  useEffect(() => {
    if (paused) return
    const started = Date.now()
    const timer = setTimeout(onDismiss, remainingRef.current)
    return () => {
      clearTimeout(timer)
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - started))
    }
  }, [paused, onDismiss])

  return (
    <div
      role="status"
      className="absolute bottom-4 left-1/2 z-10 flex max-w-md -translate-x-1/2 items-start gap-3 rounded-lg border border-primary/30 bg-card/95 px-3 py-2 text-sm shadow-[0_0_16px_-6px_var(--primary)]"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setFocused(false)
      }}
    >
      <div className="min-w-0 py-1">
        <p className="break-words">{message}</p>
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      {actionLabel && onAction && (
        <Button size="sm" variant="outline" className="shrink-0" onClick={onAction} disabled={busy}>
          {busy ? busyLabel ?? actionLabel : actionLabel}
        </Button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="mt-1 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-primary/10 hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}
