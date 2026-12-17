import { createContext, useContext, useEffect, useRef } from 'react'

// Something on the page that leaving it (Back, a link, logging out) could lose.
export interface LeaveGuard {
  // Whether navigation has to stop and ask. A guard that only needs a moment
  // to finish writing answers false and is simply waited for.
  isBlocking: () => boolean
  // Resolves true once it is safe to leave, false if the user chose to stay or
  // the save they asked for failed.
  beforeLeave: () => Promise<boolean>
}

export interface LeaveGuards {
  register: (guard: LeaveGuard) => () => void
  requestLeave: () => Promise<boolean>
}

export const LeaveGuardContext = createContext<LeaveGuards>({
  register: () => () => undefined,
  requestLeave: async () => true,
})

export function useLeaveGuard(guard: LeaveGuard) {
  const { register } = useContext(LeaveGuardContext)
  const latest = useRef(guard)
  latest.current = guard
  useEffect(() => register({
    isBlocking: () => latest.current.isBlocking(),
    beforeLeave: () => latest.current.beforeLeave(),
  }), [register])
}

// For leaving that isn't a navigation, i.e. logging out: ask before acting.
export function useRequestLeave() {
  return useContext(LeaveGuardContext).requestLeave
}
