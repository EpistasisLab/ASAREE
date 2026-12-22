import { Split } from 'lucide-react'
import { displayFactorName } from '@/lib/factorLabels'
import { useLeaveInspector } from './nodeInspectorSession'
import { useProtocolCanvasActions } from './ProtocolCanvasContext'

// Where a node's factors are made, for inspectors whose fields are not
// themselves the way in.
export function MakeFactorNote({ nodeKind }: { nodeKind: string }) {
  return (
    <p className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">
      <span className="font-medium text-chart-2">Make factor</span> is in the node toolbar. Hover over the {nodeKind} node
      and click <Split className="inline size-3 align-text-bottom text-chart-2" aria-label="Make factor" />.
    </p>
  )
}

// Opens the factor that controls a field, after any unsaved inspector edits
// are saved or discarded.
export function BoundFactorLink({ name }: { name?: string }) {
  const { requestEditFactor } = useProtocolCanvasActions()
  const leaveInspector = useLeaveInspector()
  if (!name) return null
  return (
    <button type="button" className="cursor-pointer text-xs text-chart-2 underline-offset-2 hover:underline" onClick={() => leaveInspector(() => requestEditFactor(name))}>
      Factor: {displayFactorName(name)}
    </button>
  )
}
