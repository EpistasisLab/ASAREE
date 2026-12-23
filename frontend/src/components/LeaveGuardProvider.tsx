import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useBlocker } from 'react-router-dom'
import { LeaveGuardContext, type LeaveGuard, type LeaveGuards } from '@/lib/leaveGuard'

// The app's single navigation blocker: React Router honours only one at a
// time, so editors register here instead of calling useBlocker themselves.
// Each guard shows its own prompt, inside its own dialog.
export function LeaveGuardProvider({ children }: { children: ReactNode }) {
  const guardsRef = useRef(new Set<LeaveGuard>())
  const guards = useMemo<LeaveGuards>(() => ({
    register: (guard) => {
      guardsRef.current.add(guard)
      return () => { guardsRef.current.delete(guard) }
    },
    requestLeave: async () => {
      // Questions first, so the user is not left waiting on a background write
      // before being asked.
      const ordered = [...guardsRef.current].sort((a, b) => Number(b.isBlocking()) - Number(a.isBlocking()))
      for (const guard of ordered) if (!(await guard.beforeLeave())) return false
      return true
    },
  }), [])

  // Search-param changes (the side panel's tabs) keep the page and its editors.
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname && [...guardsRef.current].some((guard) => guard.isBlocking()))

  useEffect(() => {
    if (blocker.state !== 'blocked') return
    // Pressing Back again while the prompt is open blocks a new navigation and
    // replaces this one, whose answer must then not be applied to it.
    let current = true
    void guards.requestLeave().then((leave) => {
      if (!current) return
      if (leave) blocker.proceed()
      else blocker.reset()
    })
    return () => { current = false }
  }, [blocker, guards])

  return <LeaveGuardContext.Provider value={guards}>{children}</LeaveGuardContext.Provider>
}
