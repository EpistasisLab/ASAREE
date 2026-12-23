import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'

// A short-lived notice at the bottom of the canvas, with at most one action.
// It closes itself after `durationMs`, but never while the pointer is over it
// or it holds keyboard focus: the countdown pauses, so reaching for the action
// can't run it out. A bar along the bottom edge shows the time left and stops
// with the countdown. Remount it (with a new `key`) to start a fresh countdown;
// the entrance animation then replays, so a replaced toast is noticed.
export function CanvasToast({ message, detail, error, durationMs, actionLabel, actionShortcut, busyLabel, onAction, busy = false, onDismiss }: {
  message: string
  detail?: string
  error?: string
  durationMs: number
  actionLabel?: string
  // A keyboard shortcut that also runs the action: `label` is shown on the
  // button, `keys` is its aria-keyshortcuts value (e.g. "Control+Z").
  actionShortcut?: { label: string; keys: string }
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
      className="absolute bottom-6 left-1/2 z-10 flex max-w-lg -translate-x-1/2 items-center gap-3 overflow-hidden rounded-lg border border-primary/60 bg-card px-4 py-3 text-sm shadow-[0_0_24px_-4px_var(--primary)] animate-in fade-in-0 slide-in-from-bottom-4 duration-200 motion-reduce:animate-none"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setFocused(false)
      }}
    >
      <div className="min-w-0">
        <p className="font-medium break-words">{message}</p>
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      {actionLabel && onAction && (
        <Button size="sm" className="shrink-0" onClick={onAction} disabled={busy} aria-keyshortcuts={actionShortcut?.keys}>
          {busy ? busyLabel ?? actionLabel : actionLabel}
          {actionShortcut && !busy && (
            <kbd aria-hidden className="font-mono text-[0.7rem] opacity-70">{actionShortcut.label}</kbd>
          )}
        </Button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-primary/10 hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
      <div
        aria-hidden
        data-testid="toast-countdown"
        className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-primary"
        style={{ animation: `canvas-toast-countdown ${durationMs}ms linear forwards`, animationPlayState: paused ? 'paused' : 'running' }}
      />
    </div>
  )
}
