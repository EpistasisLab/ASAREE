import { useCallback, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { experimentsApi } from '@/api/client'
import type { DesignFactor } from '@/types/experiments'
import { withRenamedFactor, type NodesUpdate } from './factorNodeUpdates'

export interface FactorSave {
  factor: DesignFactor
  // The name this factor has now, when editing one that is already declared.
  previousName?: string
  // Why the factor cannot be added to the design as it stands on the server.
  conflict?: (declared: DesignFactor[]) => string | null | undefined
  bind: NodesUpdate
}

export interface FactorRemoval {
  name: string
  // Another field still uses the factor: only detach it here.
  keepDeclared?: boolean
  detach: NodesUpdate
}

// A factor lives in two documents: its declaration in the experiment's design,
// and its bindings on canvas nodes. These writes resolve only when the server
// has confirmed both, so a dialog that awaits one can say "saved" truthfully.
//
// Two requests cannot be atomic. If the second fails the first is undone; if
// even that fails, the name it left declared is remembered, so saving again
// completes the same factor instead of colliding with itself.
export function useFactorPersistence({ experimentId, locked, commitNodes }: {
  experimentId: string | null
  locked: boolean
  commitNodes: (update: NodesUpdate) => Promise<void>
}) {
  const queryClient = useQueryClient()
  // For background design writers to stand aside: they would put the previous
  // declaration back.
  const savingRef = useRef(false)
  const unattachedRef = useRef<string | null>(null)

  const write = useCallback(async (
    nextFactors: (declared: DesignFactor[]) => DesignFactor[] | null,
    update: NodesUpdate,
    unfinished: (reason: string) => string,
    onUnfinished?: () => void,
  ) => {
    if (!experimentId) throw new Error('This protocol has no linked experiment.')
    if (locked) throw new Error('Unlock the experiment before editing factors.')
    savingRef.current = true
    try {
      const fresh = await experimentsApi.get(experimentId)
      const declared = fresh.design_spec?.factors ?? []
      const next = nextFactors(declared)
      if (next) await experimentsApi.update(experimentId, { design_spec: { ...fresh.design_spec, factors: next } })
      try {
        await commitNodes(update)
      } catch (failure) {
        const reason = failure instanceof Error ? failure.message : 'the request failed'
        const undone = !next || await experimentsApi.get(experimentId)
          .then((latest) => experimentsApi.update(experimentId, { design_spec: { ...latest.design_spec, factors: declared } }))
          .then(() => true, () => false)
        if (!undone) onUnfinished?.()
        throw new Error(undone ? `The canvas could not be updated, so nothing was changed: ${reason}` : unfinished(reason))
      }
    } finally {
      savingRef.current = false
      void queryClient.invalidateQueries({ queryKey: ['experiments', experimentId] })
      void queryClient.invalidateQueries({ queryKey: ['experiments', experimentId, 'design-impact'] })
    }
  }, [commitNodes, experimentId, locked, queryClient])

  const saveFactor = useCallback(async ({ factor, previousName, conflict, bind }: FactorSave) => {
    const isSelf = (name: string) => name === previousName || name === unattachedRef.current
    await write((declared) => {
      const others = declared.filter((candidate) => !isSelf(candidate.name))
      const position = declared.findIndex((candidate) => isSelf(candidate.name))
      const problem = conflict?.(declared)
      if (problem) throw new Error(problem)
      if (others.some((candidate) => candidate.name === factor.name)) throw new Error('A factor with this name already exists.')
      return position < 0 ? [...others, factor] : others.toSpliced(position, 0, factor)
    },
    (nodes) => bind(previousName ? withRenamedFactor(previousName, factor.name)(nodes) : nodes),
    (reason) => `The factor was saved but is not attached to the canvas yet: ${reason}. Save again to finish.`,
    () => { unattachedRef.current = factor.name })
    unattachedRef.current = null
  }, [write])

  const removeFactor = useCallback(({ name, keepDeclared = false, detach }: FactorRemoval) => write(
    (declared) => (keepDeclared ? null : declared.filter((factor) => factor.name !== name)),
    detach,
    (reason) => `The factor was removed but is still attached to the canvas: ${reason}. Remove it again to finish.`,
  ), [write])

  return { saveFactor, removeFactor, savingRef }
}
