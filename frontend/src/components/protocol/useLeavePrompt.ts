import { useCallback, useEffect, useRef, useState } from 'react'
import { useLeaveGuard } from '@/lib/leaveGuard'

interface PendingLeave {
  go: () => void
  stay: () => void
}

// The state behind an editor's "Save your changes?" prompt, whichever way the
// user is leaving: an action inside the editor that moves on to something else
// (`leave`), or the page itself (Back, a link, logging out).
export function useLeavePrompt(editor: {
  isDirty: () => boolean
  // The save under way, if any. Resolves to whether it succeeded.
  inFlight: () => Promise<boolean> | null
  save: () => Promise<boolean>
  discard: () => void
}) {
  const latest = useRef(editor)
  latest.current = editor
  const [leaving, setLeaving] = useState(false)
  const pendingRef = useRef<PendingLeave | null>(null)
  const replace = useCallback((next: PendingLeave | null) => {
    const previous = pendingRef.current
    pendingRef.current = next
    setLeaving(next !== null)
    return previous
  }, [])
  const ask = useCallback((next: PendingLeave) => { replace(next)?.stay() }, [replace])

  const leave = useCallback((action: () => void) => {
    if (latest.current.inFlight()) return
    if (latest.current.isDirty()) ask({ go: action, stay: () => undefined })
    else action()
  }, [ask])
  const resolveLeave = useCallback((choice: 'save' | 'discard' | 'stay') => {
    const pending = replace(null)
    if (!pending) return
    if (choice === 'stay') pending.stay()
    else if (choice === 'discard') {
      latest.current.discard()
      pending.go()
    } else void latest.current.save().then((saved) => (saved ? pending.go() : pending.stay()))
  }, [replace])

  // An active save is waited for, unsaved edits are asked about, and a failed
  // save keeps the user here with its error showing.
  useLeaveGuard({
    isBlocking: () => latest.current.isDirty() || latest.current.inFlight() !== null,
    beforeLeave: () => {
      const saving = latest.current.inFlight()
      if (saving) return saving
      if (!latest.current.isDirty()) return Promise.resolve(true)
      return new Promise((resolve) => ask({ go: () => resolve(true), stay: () => resolve(false) }))
    },
  })
  // The editor went away with the question unanswered.
  useEffect(() => () => { replace(null)?.stay() }, [replace])

  return { leaving, leave, resolveLeave }
}
