import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Node } from '@xyflow/react'
import { canonicalJson } from '@/lib/protocolGraph'
import { useUnloadWarning } from '@/lib/useUnloadWarning'
import { mergeNodeDraft, nodeDraftError } from './nodeDraft'

type NodeData = Node['data']

export interface NodeInspectorSession {
  dirty: boolean
  saving: boolean
  error: string | null
  // Persists the draft, then runs `then` (closing the inspector, by default).
  // On failure the draft and the inspector both stay.
  save: (then?: () => void) => Promise<void>
  discard: () => void
  // An action that leaves the draft behind (opening a factor editor, adding a
  // connector node). Runs now when there is nothing to lose, otherwise waits
  // for the user to save or discard.
  leave: (action: () => void) => void
  pendingLeave: (() => void) | null
  cancelLeave: () => void
}

const SessionContext = createContext<NodeInspectorSession | null>(null)
export const NodeInspectorSessionProvider = SessionContext.Provider

export function useNodeInspectorSession() {
  return useContext(SessionContext)
}

const runNow = (action: () => void) => action()
export function useLeaveInspector(): (action: () => void) => void {
  return useContext(SessionContext)?.leave ?? runNow
}

// One open node inspector's edits, held apart from the canvas until Save.
// Everything that reacts to canvas nodes (autosave, the Design tab's graph
// cache, factor and dataset syncs) therefore never sees an unsaved edit.
export function useNodeInspectorDraft({ node, locked, commit, onClose }: {
  // The open node as the canvas has it, or null when no inspector is open.
  node: Node | null
  locked: boolean
  commit: (nodeId: string, apply: (current: NodeData) => NodeData) => Promise<void>
  onClose: () => void
}) {
  const [stored, setStored] = useState<{ nodeId: string; base: NodeData; data: NodeData } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null)
  const draft = stored && stored.nodeId === node?.id ? stored : null
  const draftRef = useRef(draft)
  draftRef.current = draft
  const nodeRef = useRef(node)
  nodeRef.current = node
  const savingRef = useRef(false)

  const nodeId = node?.id
  useEffect(() => {
    // Closing or switching nodes ends the edit, however it happened.
    setStored(null)
    setError(null)
    setPendingLeave(null)
  }, [nodeId])

  const data = useMemo(
    () => (draft && node ? mergeNodeDraft(draft.base, draft.data, node.data) : node?.data),
    [draft, node],
  )

  const change = useCallback((id: string, next: NodeData) => {
    const current = nodeRef.current
    // A reconnect or refresh can answer after its inspector was closed.
    if (locked || current?.id !== id) return
    setError(null)
    // `next` was built from what the inspector displayed, which already
    // includes the canvas's own changes, so the base moves up to them too.
    setStored(canonicalJson(next) === canonicalJson(current.data) ? null : { nodeId: id, base: current.data, data: next })
  }, [locked])

  const discard = useCallback(() => {
    setStored(null)
    setError(null)
  }, [])

  const save = useCallback(async (then: () => void = onClose) => {
    if (savingRef.current) return
    const snapshot = draftRef.current
    if (!snapshot) {
      then()
      return
    }
    const invalid = locked
      ? 'Unlock the experiment before saving changes.'
      : nodeDraftError(nodeRef.current?.type, snapshot.data)
    if (invalid) {
      setError(invalid)
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await commit(snapshot.nodeId, (current) => mergeNodeDraft(snapshot.base, snapshot.data, current))
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? `Could not save: ${failure.message}` : 'Could not save changes. Try again.')
      return
    } finally {
      savingRef.current = false
      setSaving(false)
    }
    if (nodeRef.current?.id !== snapshot.nodeId) return
    // A tool refresh landed while the request was in flight: that part is not
    // saved yet, so keep the inspector open on it.
    if (draftRef.current !== snapshot) return
    setStored(null)
    then()
  }, [commit, locked, onClose])

  const dirty = draft !== null
  const leave = useCallback((action: () => void) => {
    if (savingRef.current) return
    if (draftRef.current) setPendingLeave(() => action)
    else action()
  }, [])
  const cancelLeave = useCallback(() => setPendingLeave(null), [])
  useUnloadWarning(dirty || saving)

  const session = useMemo<NodeInspectorSession>(
    () => ({ dirty, saving, error, save, discard, leave, pendingLeave, cancelLeave }),
    [dirty, saving, error, save, discard, leave, pendingLeave, cancelLeave],
  )
  return { data, change, session }
}
