import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Node } from '@xyflow/react'
import { useLeaveGuard } from '@/lib/leaveGuard'
import { canonicalJson } from '@/lib/protocolGraph'
import { useUnloadWarning } from '@/lib/useUnloadWarning'
import { mergeNodeDraft, nodeDraftError } from './nodeDraft'

type NodeData = Node['data']

export interface NodeInspectorSession {
  dirty: boolean
  saving: boolean
  error: string | null
  // Persists the draft, then runs `then` (closing the inspector, by default).
  // On failure the draft and the inspector both stay, and it resolves false.
  save: (then?: () => void) => Promise<boolean>
  discard: () => void
  // An action that leaves the draft behind (opening a factor editor, adding a
  // connector node). Runs now when there is nothing to lose, otherwise waits
  // for the user to save or discard.
  leave: (action: () => void) => void
  leaving: boolean
  resolveLeave: (choice: 'save' | 'discard' | 'stay') => void
}

interface PendingLeave {
  go: () => void
  stay: () => void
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
  const [leaving, setLeaving] = useState(false)
  const pendingLeaveRef = useRef<PendingLeave | null>(null)
  const setPendingLeave = useCallback((next: PendingLeave | null) => {
    const previous = pendingLeaveRef.current
    pendingLeaveRef.current = next
    setLeaving(next !== null)
    return previous
  }, [])
  const draft = stored && stored.nodeId === node?.id ? stored : null
  const draftRef = useRef(draft)
  draftRef.current = draft
  const nodeRef = useRef(node)
  nodeRef.current = node
  const inFlightRef = useRef<Promise<boolean> | null>(null)

  const nodeId = node?.id
  useEffect(() => {
    // Closing or switching nodes ends the edit, however it happened.
    setStored(null)
    setError(null)
    return () => { setPendingLeave(null)?.stay() }
  }, [nodeId, setPendingLeave])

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

  const save = useCallback((then: () => void = onClose): Promise<boolean> => {
    if (inFlightRef.current) return inFlightRef.current
    const snapshot = draftRef.current
    if (!snapshot) {
      then()
      return Promise.resolve(true)
    }
    const invalid = locked
      ? 'Unlock the experiment before saving changes.'
      : nodeDraftError(nodeRef.current?.type, snapshot.data)
    if (invalid) {
      setError(invalid)
      return Promise.resolve(false)
    }
    setSaving(true)
    setError(null)
    const request = commit(snapshot.nodeId, (current) => mergeNodeDraft(snapshot.base, snapshot.data, current))
    inFlightRef.current = request.then(() => {
      if (nodeRef.current?.id !== snapshot.nodeId) return true
      // A tool refresh landed while the request was in flight: that part is
      // not saved yet, so keep the inspector open on it.
      if (draftRef.current !== snapshot) return false
      draftRef.current = null
      setStored(null)
      then()
      return true
    }, (failure: unknown) => {
      setError(failure instanceof Error && failure.message ? `Could not save: ${failure.message}` : 'Could not save changes. Try again.')
      return false
    }).finally(() => {
      inFlightRef.current = null
      setSaving(false)
    })
    return inFlightRef.current
  }, [commit, locked, onClose])

  const dirty = draft !== null
  const ask = useCallback((next: PendingLeave) => {
    setPendingLeave(next)?.stay()
  }, [setPendingLeave])
  const leave = useCallback((action: () => void) => {
    if (inFlightRef.current) return
    if (draftRef.current) ask({ go: action, stay: () => undefined })
    else action()
  }, [ask])
  const resolveLeave = useCallback((choice: 'save' | 'discard' | 'stay') => {
    const pending = setPendingLeave(null)
    if (!pending) return
    if (choice === 'stay') pending.stay()
    else if (choice === 'discard') {
      draftRef.current = null
      discard()
      pending.go()
    } else void save(() => undefined).then((saved) => (saved ? pending.go() : pending.stay()))
  }, [discard, save, setPendingLeave])

  // Leaving the page: an active save is waited for, unsaved edits are asked
  // about, and a failed save keeps the user here with its error showing.
  useLeaveGuard({
    isBlocking: () => draftRef.current !== null || inFlightRef.current !== null,
    beforeLeave: () => {
      if (inFlightRef.current) return inFlightRef.current
      if (!draftRef.current) return Promise.resolve(true)
      return new Promise((resolve) => ask({ go: () => resolve(true), stay: () => resolve(false) }))
    },
  })
  useUnloadWarning(dirty || saving)

  const session = useMemo<NodeInspectorSession>(
    () => ({ dirty, saving, error, save, discard, leave, leaving, resolveLeave }),
    [dirty, saving, error, save, discard, leave, leaving, resolveLeave],
  )
  return { data, change, session }
}
