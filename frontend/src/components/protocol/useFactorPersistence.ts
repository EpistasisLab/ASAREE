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
// and its bindings on canvas nodes. Both go to the server in one request that
// it applies in one transaction, so a factor is never left declared but
// unbound, or bound but undeclared. Resolves once that is confirmed.
export function useFactorPersistence({ experimentId, locked, commitNodes }: {
  experimentId: string | null
  locked: boolean
  commitNodes: (update: NodesUpdate, factors?: DesignFactor[]) => Promise<void>
}) {
  const queryClient = useQueryClient()
  // For background design writers to stand aside: they would put the previous
  // declaration back.
  const savingRef = useRef(false)

  const write = useCallback(async (nextFactors: (declared: DesignFactor[]) => DesignFactor[] | null, update: NodesUpdate) => {
    if (!experimentId) throw new Error('This protocol has no linked experiment.')
    if (locked) throw new Error('Unlock the experiment before editing factors.')
    savingRef.current = true
    try {
      // Read fresh, so the factor list sent back includes any change made
      // elsewhere since this canvas loaded it.
      const fresh = await experimentsApi.get(experimentId)
      await commitNodes(update, nextFactors(fresh.design_spec?.factors ?? []) ?? undefined)
    } finally {
      savingRef.current = false
      void queryClient.invalidateQueries({ queryKey: ['experiments', experimentId] })
      void queryClient.invalidateQueries({ queryKey: ['experiments', experimentId, 'design-impact'] })
    }
  }, [commitNodes, experimentId, locked, queryClient])

  const saveFactor = useCallback(({ factor, previousName, conflict, bind }: FactorSave) => write((declared) => {
    const others = declared.filter((candidate) => candidate.name !== previousName)
    const position = declared.findIndex((candidate) => candidate.name === previousName)
    const problem = conflict?.(declared)
    if (problem) throw new Error(problem)
    if (others.some((candidate) => candidate.name === factor.name)) throw new Error('A factor with this name already exists.')
    return position < 0 ? [...others, factor] : others.toSpliced(position, 0, factor)
  }, (nodes) => bind(previousName ? withRenamedFactor(previousName, factor.name)(nodes) : nodes)), [write])

  const removeFactor = useCallback(({ name, keepDeclared = false, detach }: FactorRemoval) => write(
    (declared) => (keepDeclared ? null : declared.filter((factor) => factor.name !== name)),
    detach,
  ), [write])

  return { saveFactor, removeFactor, savingRef }
}
