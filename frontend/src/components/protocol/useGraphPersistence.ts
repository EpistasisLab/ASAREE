import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Edge, Node } from '@xyflow/react'
import { protocolsApi } from '@/api/client'
import { useLeaveGuard } from '@/lib/leaveGuard'
import { mergeProtocolSaveIntoCache, protocolForExperimentQueryKey, serializeProtocolGraph, toPersistedGraph } from '@/lib/protocolGraph'
import type { DesignFactor } from '@/types/experiments'
import type { Protocol, ProtocolGraph } from '@/types/protocols'

export const AUTOSAVE_DELAY_MS = 800

// Everything this canvas writes to the protocol's graph, in one queue. Each
// PATCH carries the whole graph, so two in flight at once could land out of
// order and put the older graph back on the server. Queued writes read the
// canvas when their turn comes, never when they were scheduled.
//
// Two kinds of write share it:
// - autosave: best-effort, debounced, for canvas edits (drag, wiring, adds).
// - commitNodes / commitNodeData: an explicit Save. Resolves only once the server has
//   confirmed, and the canvas shows the new data only then -- applying it
//   earlier would let autosave quietly persist a Save the user saw fail.
export function useGraphPersistence({ protocolId, initialGraph, nodes, edges, setNodes, setEdges }: {
  protocolId: string
  initialGraph: ProtocolGraph
  nodes: Node[]
  edges: Edge[]
  setNodes: Dispatch<SetStateAction<Node[]>>
  setEdges: Dispatch<SetStateAction<Edge[]>>
}) {
  const queryClient = useQueryClient()
  const nodesRef = useRef(nodes)
  const edgesRef = useRef(edges)
  nodesRef.current = nodes
  edgesRef.current = edges

  // Autosave only writes when the persisted shape of the graph actually
  // DIFFERS from what was last loaded/saved. Without that guard it fires on
  // mount and again as soon as xyflow measures the freshly mounted nodes,
  // PATCHing back the exact graph it was just handed -- and since a remount
  // re-seeds itself from a react-query cache entry that nothing updated after
  // the previous visit's save, that echo write pushes the STALE graph over
  // the newer one on the server. Server and cache then trade places on every
  // visit, which is what made an added node blink in and out.
  const lastSavedGraphRef = useRef<string | null>(null)
  lastSavedGraphRef.current ??= serializeProtocolGraph(
    toPersistedGraph(initialGraph.nodes as Node[], initialGraph.edges as Edge[]),
  )

  const queueRef = useRef<Promise<void> | null>(null)
  const enqueue = useCallback((job: () => Promise<void>): Promise<void> => {
    // An idle queue starts the job synchronously: the unmount flush below has
    // to issue its request before the page moves on.
    const result = queueRef.current ? queueRef.current.then(job) : job()
    const settled = result.catch(() => undefined)
    queueRef.current = settled
    void settled.then(() => {
      if (queueRef.current === settled) queueRef.current = null
    })
    return result
  }, [])

  // With `factors`, the experiment's factor list is replaced in the same
  // transaction as the graph.
  const send = useCallback(async (graph: ProtocolGraph, factors?: DesignFactor[]) => {
    lastSavedGraphRef.current = serializeProtocolGraph(graph)
    let updated: Protocol
    try {
      if (factors) {
        const saved = await protocolsApi.saveFactors(protocolId, { graph, factors })
        updated = saved.protocol
        queryClient.setQueryData(['experiments', saved.experiment.id], saved.experiment)
      } else updated = await protocolsApi.update(protocolId, { graph })
    } catch (error) {
      // What the server holds is now unknown, so the next write must not be
      // skipped as a no-op even if the graph is edited back to this shape.
      lastSavedGraphRef.current = ''
      throw error
    }
    if (!updated.experiment_id) return
    // Keep the query entry this canvas is re-seeded from on the next mount in
    // step with what was just persisted, so navigating away and back shows the
    // edit rather than the pre-edit graph.
    queryClient.setQueryData<Protocol>(protocolForExperimentQueryKey(updated.experiment_id), (previous) =>
      mergeProtocolSaveIntoCache(previous, updated),
    )
    void queryClient.invalidateQueries({ queryKey: ['experiments', updated.experiment_id, 'design-impact'] })
    void queryClient.invalidateQueries({ queryKey: ['import-readiness'] })
  }, [protocolId, queryClient])

  const hasUnsavedCanvas = useCallback(
    () => serializeProtocolGraph(toPersistedGraph(nodesRef.current, edgesRef.current)) !== lastSavedGraphRef.current,
    [],
  )
  const autosave = useCallback(() => {
    return enqueue(async () => {
      if (hasUnsavedCanvas()) await send(toPersistedGraph(nodesRef.current, edgesRef.current))
    }).catch(() => {
      // Best-effort: the next canvas change, or leaving the page, retries
      // with the then-current graph.
    })
  }, [enqueue, hasUnsavedCanvas, send])

  // Reset on every change, so a node drag (many onNodesChange firings) only
  // ever produces one write, after the user stops.
  useEffect(() => {
    if (!hasUnsavedCanvas()) return
    const timer = setTimeout(autosave, AUTOSAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [nodes, edges, autosave, hasUnsavedCanvas])

  // The effect above cancels its timer on unmount too, which would drop any
  // canvas edit made within the last 800ms before navigating away. protocolId
  // is stable for the canvas's whole lifetime (the page remounts it via
  // `key={protocol.id}`), so this only fires on a genuine unmount.
  useEffect(() => () => {
    if (hasUnsavedCanvas()) void autosave()
  }, [autosave, hasUnsavedCanvas])

  // Navigation can rely on the unmount flush above, but logging out ends the
  // session before the canvas unmounts. Best-effort, so never a reason to stay.
  useLeaveGuard({ isBlocking: () => false, beforeLeave: () => autosave().then(() => true) })

  // `update` (and `updateEdges`) are applied to the graph as it is when the
  // request is sent, and again to whatever it is once it is confirmed.
  const commitNodes = useCallback((
    update: (nodes: Node[]) => Node[],
    factors?: DesignFactor[],
    updateEdges?: (edges: Edge[]) => Edge[],
  ) => enqueue(async () => {
    await send(toPersistedGraph(update(nodesRef.current), updateEdges ? updateEdges(edgesRef.current) : edgesRef.current), factors)
    // The refs too: an autosave queued behind this one can start before React
    // re-renders, and would send the pre-Save graph back.
    nodesRef.current = update(nodesRef.current)
    setNodes(update)
    if (updateEdges) {
      edgesRef.current = updateEdges(edgesRef.current)
      setEdges(updateEdges)
    }
  }), [enqueue, send, setEdges, setNodes])

  const commitNodeData = useCallback((nodeId: string, apply: (current: Node['data']) => Node['data']) => commitNodes((current) => {
    if (!current.some((node) => node.id === nodeId)) throw new Error('This node is no longer on the canvas.')
    return current.map((node) => (node.id === nodeId ? { ...node, data: apply(node.data) } : node))
  }), [commitNodes])

  return { commitNodes, commitNodeData }
}
