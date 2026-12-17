import { useCallback, useState } from 'react'

// A draft and the value it started from. Choosing what to edit (`reseed`) is
// not an edit; changing it is, until it is changed back.
export function useSeededDraft<T>(initial: () => T) {
  const [seed, setSeed] = useState(initial)
  const [draft, setDraft] = useState(seed)
  const reseed = useCallback((next: T) => {
    setSeed(next)
    setDraft(next)
  }, [])
  return { draft, setDraft, reseed, dirty: JSON.stringify(draft) !== JSON.stringify(seed) }
}
