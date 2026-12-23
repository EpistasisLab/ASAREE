import { useEffect } from 'react'

// The browser's own "Leave site?" prompt for a tab close or reload. It can only
// warn: a request still in flight may not complete if the user leaves anyway.
export function useUnloadWarning(active: boolean) {
  useEffect(() => {
    if (!active) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [active])
}
