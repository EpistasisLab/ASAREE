import { useMemo, useState, type ReactNode } from 'react'
import type { Node } from '@xyflow/react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { displayFactorName } from '@/lib/factorLabels'
import type { RelatedNodes } from './nodeDeletion'

function nodeLabel(node: Node): string {
  return (node.data as { label?: string })?.label || 'this node'
}

export interface NodeDeletionChoice {
  // Every node to remove: those asked for, those that go with them, and the
  // connected nodes the user ticked.
  nodeIds: Set<string>
  factorNames: string[]
}

function Section({ title, hint, action, children }: { title: string; hint?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">{title}</h3>
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
        {action}
      </div>
      <ul className="space-y-1.5">{children}</ul>
    </section>
  )
}

function CheckRow({ label, detail, checked, disabled, onChange }: {
  label: string
  detail?: string
  checked: boolean
  disabled?: boolean
  onChange?: (checked: boolean) => void
}) {
  return (
    <li>
      <label className="flex items-start gap-2 text-sm has-data-disabled:text-muted-foreground">
        <Checkbox className="mt-0.5" checked={checked} disabled={disabled} onCheckedChange={(next) => onChange?.(next === true)} />
        <span className="min-w-0 break-words">
          {label}
          {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
        </span>
      </label>
    </li>
  )
}

// One shared confirmation for every way a node can be removed -- the hover
// toolbar's trash icon and the Backspace/Delete key (ProtocolCanvas.tsx's
// onBeforeDelete) and the node inspector's own Delete button
// (requestDeleteNode). A click or keystroke shouldn't be able to silently
// discard part of a protocol, so it also lists what is tied to the node:
// connectors that can't exist without it, connectors the user may remove with
// it, and factors that would be left without a binding.
export function DeleteNodeConfirmDialog({ nodes, related, factorsFor, notesFor, deleting = false, error, onCancel, onConfirm }: {
  nodes: Node[]
  related: RelatedNodes
  // Declared factors left without a binding once these nodes are gone.
  factorsFor: (nodeIds: ReadonlySet<string>) => string[]
  // What else the deletion changes, for information.
  notesFor: (nodeIds: ReadonlySet<string>, factorNames: string[]) => string[]
  deleting?: boolean
  error?: string
  onCancel: () => void
  onConfirm: (choice: NodeDeletionChoice) => void
}) {
  const isSingle = nodes.length === 1
  const [checkedNodeIds, setCheckedNodeIds] = useState<ReadonlySet<string>>(() => new Set())
  // Factors are checked by default -- an unbound factor blocks publishing --
  // so this tracks the ones the user chose to keep.
  const [keptFactors, setKeptFactors] = useState<ReadonlySet<string>>(() => new Set())

  const nodeIds = useMemo(() => new Set([
    ...nodes.map((node) => node.id),
    ...related.required.map((node) => node.id),
    ...related.optional.filter((node) => checkedNodeIds.has(node.id)).map((node) => node.id),
  ]), [checkedNodeIds, nodes, related])
  const factorNames = useMemo(() => factorsFor(nodeIds), [factorsFor, nodeIds])
  // Shared nodes stay disabled, so "all" means every optional one.
  const allOptionalChecked = related.optional.length > 0 && related.optional.every((node) => checkedNodeIds.has(node.id))
  const removedFactors = factorNames.filter((name) => !keptFactors.has(name))
  const notes = notesFor(nodeIds, removedFactors)

  const toggle = (set: ReadonlySet<string>, value: string, on: boolean) => {
    const next = new Set(set)
    if (on) next.add(value)
    else next.delete(value)
    return next
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isSingle ? 'Delete this node?' : `Delete ${nodes.length} nodes?`}</DialogTitle>
          <DialogDescription>
            {isSingle ? `"${nodeLabel(nodes[0])}"` : `These ${nodes.length} nodes`} and their connections will be removed from the
            canvas. You can undo this for 30 seconds.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] space-y-4 overflow-y-auto">
          {related.required.length > 0 && (
            <Section title="Also removed" hint="These can't be used without the deleted node.">
              {related.required.map((node) => <CheckRow key={node.id} label={nodeLabel(node)} checked disabled />)}
            </Section>
          )}
          {related.optional.length + related.shared.length > 0 && (
            <Section
              title="Connected nodes"
              hint="Select any to delete as well."
              action={related.optional.length > 1 && (
                <Button
                  size="xs"
                  variant="ghost"
                  className="shrink-0"
                  onClick={() => setCheckedNodeIds(allOptionalChecked ? new Set() : new Set(related.optional.map((node) => node.id)))}
                >
                  {allOptionalChecked ? 'Deselect all' : 'Select all'}
                </Button>
              )}
            >
              {related.optional.map((node) => (
                <CheckRow key={node.id} label={nodeLabel(node)} checked={checkedNodeIds.has(node.id)}
                  onChange={(on) => setCheckedNodeIds((current) => toggle(current, node.id, on))} />
              ))}
              {related.shared.map(({ node, alsoUsedBy }) => (
                <CheckRow key={node.id} label={nodeLabel(node)} detail={`Also used by ${alsoUsedBy.join(', ')}`} checked={false} disabled />
              ))}
            </Section>
          )}
          {factorNames.length > 0 && (
            <Section title="Factors" hint="Nothing else binds these. A factor you keep stays in the design, unbound, until you bind it again.">
              {factorNames.map((name) => (
                <CheckRow key={name} label={displayFactorName(name)} checked={!keptFactors.has(name)}
                  onChange={(on) => setKeptFactors((current) => toggle(current, name, !on))} />
              ))}
            </Section>
          )}
          {notes.length > 0 && (
            <ul aria-label="Other changes" className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {notes.map((note) => <li key={note}>{note}</li>)}
            </ul>
          )}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => onConfirm({ nodeIds, factorNames: removedFactors })} disabled={deleting}>
            {deleting ? 'Deleting…' : 'Delete'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
