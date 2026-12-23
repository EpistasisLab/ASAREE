import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

// A short-lived notice at the bottom of the canvas, with at most one action.
// It closes itself after `durationMs`, but never while the pointer is over it
// or it holds keyboard focus: the countdown pauses, so reaching for the action
// can't run it out. A bar along the bottom edge shows the time left and stops
// with the countdown. Remount it (with a new `key`) to start a fresh countdown;
// the entrance animation then replays, so a replaced toast is noticed. A toast
// with an action stands out; a plain notice keeps a quieter look.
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
  const hasAction = !!(actionLabel && onAction)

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
      className={cn(
        'absolute bottom-6 left-1/2 z-10 flex -translate-x-1/2 items-center gap-3 overflow-hidden rounded-lg border text-sm animate-in fade-in-0 slide-in-from-bottom-4 duration-200 motion-reduce:animate-none',
        hasAction
          ? 'max-w-lg border-primary/60 bg-card px-4 py-3 shadow-[0_0_24px_-4px_var(--primary)]'
          : 'max-w-md border-primary/30 bg-card/95 px-3 py-2 shadow-[0_0_16px_-6px_var(--primary)]',
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setFocused(false)
      }}
    >
      <div className="min-w-0">
        <p className={cn('break-words', hasAction && 'font-medium')}>{message}</p>
        {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      {hasAction && (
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
        className={cn('absolute inset-x-0 bottom-0 h-0.5 origin-left', hasAction ? 'bg-primary' : 'bg-primary/50')}
        style={{ animation: `canvas-toast-countdown ${durationMs}ms linear forwards`, animationPlayState: paused ? 'paused' : 'running' }}
      />
    </div>
  )
}
