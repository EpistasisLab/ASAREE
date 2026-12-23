import { useCallback, useRef, useState } from 'react'
import { useUnloadWarning } from '@/lib/useUnloadWarning'
import { UnsavedChangesDialog } from './UnsavedChangesDialog'
import { useLeavePrompt } from './useLeavePrompt'

// Everything about ending an edit in a dialog with its own Save and Cancel: one
// request at a time, close only once it is confirmed, keep the draft and show
// why when it fails, and ask before unsaved edits are lost. The dialog keeps
// its draft and its layout; render `prompt` inside its DialogContent.
export function useExplicitSave({ dirty, savableAsIs = false, canSave, save: persist, onClose, failureMessage, subject = 'this factor' }: {
  dirty: boolean
  // The draft is already something to save before any edit: a suggested new
  // factor, an existing one switched to another type, or one in an old format.
  savableAsIs?: boolean
  canSave: boolean
  save: () => unknown
  // Must drop the draft; Cancel and Discard end here too.
  onClose: () => void
  failureMessage: string
  subject?: string
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [closing, setClosing] = useState(false)
  const inFlightRef = useRef<Promise<boolean> | null>(null)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  // Also for the dialog's other requests, such as removing the factor.
  const run = useCallback((request: () => unknown): Promise<boolean> => {
    if (inFlightRef.current) return inFlightRef.current
    setSaving(true)
    setError('')
    inFlightRef.current = (async () => request())().then(() => true, (failure: unknown) => {
      setError(failure instanceof Error && failure.message ? failure.message : failureMessage)
      return false
    }).finally(() => {
      inFlightRef.current = null
      setSaving(false)
    })
    return inFlightRef.current
  }, [failureMessage])

  const save = async () => {
    setClosing(false)
    if (!canSave) return false
    return run(async () => {
      await persist()
      onClose()
    })
  }
  const { leaving, resolveLeave } = useLeavePrompt({
    isDirty: () => dirtyRef.current,
    inFlight: () => inFlightRef.current,
    save,
    discard: onClose,
  })
  useUnloadWarning(dirty || saving)

  return {
    saving,
    error,
    // Whether to offer Save and Cancel: not while there is nothing to save.
    showActions: dirty || savableAsIs,
    clearError: useCallback(() => setError(''), []),
    run,
    save,
    // The corner X, Escape, or a click outside.
    requestClose: () => {
      if (inFlightRef.current) return
      if (dirty) setClosing(true)
      else onClose()
    },
    prompt: <UnsavedChangesDialog
      subject={subject}
      open={closing || leaving}
      canSave={canSave}
      saveLabel={leaving ? 'Save & Continue' : undefined}
      onKeepEditing={() => { setClosing(false); resolveLeave('stay') }}
      onDiscard={() => {
        setClosing(false)
        if (leaving) resolveLeave('discard')
        else onClose()
      }}
      onSave={() => {
        setClosing(false)
        if (leaving) resolveLeave('save')
        else void save()
      }}
    />,
  }
}
