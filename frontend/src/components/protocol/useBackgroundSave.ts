import { useCallback, useEffect, useRef, useState } from 'react'

// For values the app derives by itself and keeps in step on the server, such as
// which built-in metrics the canvas can produce. Never for something the user
// is editing: that waits for Save (see useExplicitSave).
export function useBackgroundSave<T>({
  draft,
  signature,
  onSave,
  delay = 800,
}: {
  draft: T | null
  signature: string
  onSave: (draft: T) => void | Promise<unknown>
  delay?: number
}) {
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle')
  const saveRef = useRef(onSave)
  const latestRef = useRef<{ draft: T; signature: string } | null>(null)
  const submittedSignatureRef = useRef<string | null>(null)
  const failedSignatureRef = useRef<string | null>(null)
  const queueRef = useRef<Promise<void> | null>(null)
  const mountedRef = useRef(true)
  saveRef.current = onSave

  const pending = draft && submittedSignatureRef.current !== signature ? { draft, signature } : null
  const candidate = pending && failedSignatureRef.current !== signature ? pending : null
  latestRef.current = pending

  const submit = useCallback((next: { draft: T; signature: string }, reportStatus = true) => {
    if (submittedSignatureRef.current === next.signature) {
      if (latestRef.current?.signature === next.signature) latestRef.current = null
      return
    }

    submittedSignatureRef.current = next.signature
    failedSignatureRef.current = null
    if (latestRef.current?.signature === next.signature) latestRef.current = null
    if (reportStatus && mountedRef.current) setStatus('saving')

    const run = () => saveRef.current(next.draft)
    let save: Promise<unknown>
    if (queueRef.current) {
      save = queueRef.current.then(run, run)
    } else {
      try {
        // Start an idle save synchronously: on unmount it has to be issued
        // before the page moves on.
        save = Promise.resolve(run())
      } catch (error) {
        save = Promise.reject(error)
      }
    }
    const settled = save.then(() => undefined, () => undefined)
    queueRef.current = settled
    void settled.then(() => {
      if (queueRef.current !== settled) return
      queueRef.current = null
      // Whether or not the value is still wanted, nothing is being saved now.
      if (mountedRef.current) setStatus((current) => current === 'saving' ? 'idle' : current)
    })
    void save.catch(() => {
      if (submittedSignatureRef.current !== next.signature) return
      submittedSignatureRef.current = null
      failedSignatureRef.current = next.signature
      latestRef.current = next
      if (reportStatus && mountedRef.current) setStatus('error')
    })
  }, [])

  useEffect(() => {
    if (!candidate) {
      if (!draft) {
        // Nothing left to save. A later change may legitimately return to a
        // value saved, or refused, before.
        submittedSignatureRef.current = null
        failedSignatureRef.current = null
      }
      return
    }
    setStatus((current) => current === 'error' ? 'idle' : current)
    const timer = window.setTimeout(() => submit(candidate), delay)
    return () => window.clearTimeout(timer)
    // The signature is the canonical identity of the draft. Depending on the
    // object itself would restart the timer on unrelated parent renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [delay, signature, submit, Boolean(candidate), Boolean(draft)])

  useEffect(() => {
    return () => {
      mountedRef.current = false
      const next = latestRef.current
      if (next) submit(next, false)
    }
  }, [submit])

  return { status }
}
