import { useId, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { displayFactorName, sameFactorName } from '@/lib/factorLabels'
import { FactorNameInput } from './FactorNameInput'

// Undoing a deletion whose factors' names were taken since. A restored factor
// always comes back as its own factor -- binding the restored node to the new
// one would make both nodes vary together -- so each needs a new name first.
export function FactorClashDialog({ clashes, takenNames, busy = false, error, onCancel, onConfirm }: {
  // Names of the restored factors that are taken.
  clashes: string[]
  // Every factor name in use, so a new name can't clash as well.
  takenNames: string[]
  busy?: boolean
  error?: string
  onCancel: () => void
  // Each clashing name mapped to the name it is restored under.
  onConfirm: (newNames: Map<string, string>) => void
}) {
  const fieldId = useId()
  // Empty to start: the user picks each name rather than accepting a suggestion.
  const [newNames, setNewNames] = useState(() => new Map(clashes.map((name) => [name, ''])))
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set())
  const problem = (name: string) => {
    const value = newNames.get(name)?.trim() ?? ''
    if (!value) return 'Enter a name.'
    const sameValue = [...newNames.values()].filter((other) => sameFactorName(other, value)).length
    return takenNames.some((taken) => sameFactorName(taken, value)) || sameValue > 1 ? 'A factor with this name already exists.' : ''
  }
  const ready = clashes.every((name) => !problem(name))

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename restored factors</DialogTitle>
          <DialogDescription>
            Since the deletion, new factors were added with the same names. Give each restored factor a new name to bring it back.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] space-y-3 overflow-y-auto">
          {clashes.map((name) => {
            const inputId = `${fieldId}-${name}`
            // An untouched empty field just keeps Restore disabled.
            const message = touched.has(name) ? problem(name) : ''
            return (
              <div key={name} className="space-y-2 rounded-md border border-border p-3">
                <p className="flex items-start gap-2 text-sm">
                  <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-[color:var(--chart-4)]" />
                  <span>A factor named “{displayFactorName(name)}” already exists.</span>
                </p>
                <div className="space-y-1">
                  <label htmlFor={inputId} className="text-xs text-muted-foreground">New name for {displayFactorName(name)}</label>
                  <FactorNameInput id={inputId} value={newNames.get(name) ?? ''} disabled={busy}
                    onValueChange={(value) => {
                      setNewNames((current) => new Map(current).set(name, value))
                      setTouched((current) => new Set(current).add(name))
                    }} />
                  {message && <p role="alert" className="text-xs text-destructive">{message}</p>}
                </div>
              </div>
            )
          })}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button onClick={() => onConfirm(newNames)} disabled={busy || !ready}>{busy ? 'Restoring…' : 'Restore'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
