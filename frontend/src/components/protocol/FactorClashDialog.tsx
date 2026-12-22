import { useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { displayFactorName } from '@/lib/factorLabels'
import { FactorNameInput } from './FactorNameInput'
import type { FactorClash, FactorClashChoice } from './nodeDeletion'

// Undoing a deletion whose factors' names were taken since. Per factor, the
// restored node either binds to the new factor or brings its own back under a
// new name -- the same choice the import dialog offers for clashing resources.
export function FactorClashDialog({ clashes, takenNames, busy = false, error, onCancel, onConfirm }: {
  clashes: FactorClash[]
  // Every factor name in use, so a new name can't clash as well.
  takenNames: string[]
  busy?: boolean
  error?: string
  onCancel: () => void
  onConfirm: (choices: Map<string, FactorClashChoice>) => void
}) {
  const fieldId = useId()
  const [choices, setChoices] = useState(() => new Map<string, FactorClashChoice>(clashes.map((clash) => [
    clash.name,
    clash.canUseNew ? { action: 'use-new' } : { action: 'rename', name: `${clash.name} (restored)` },
  ])))
  const choose = (name: string, choice: FactorClashChoice) => setChoices((current) => new Map(current).set(name, choice))
  const problem = (choice: FactorClashChoice | undefined) => {
    if (choice?.action !== 'rename') return ''
    const name = choice.name.trim()
    if (!name) return 'Enter a name.'
    const renamedTo = [...choices.values()].filter((other) => other.action === 'rename' && other.name.trim() === name).length
    return takenNames.includes(name) || renamedTo > 1 ? 'A factor with this name already exists.' : ''
  }
  const ready = clashes.every((clash) => !problem(choices.get(clash.name)))

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Restore factors</DialogTitle>
          <DialogDescription>
            Since the deletion, new factors were added under the same names as these. Choose what the restored nodes use.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] space-y-3 overflow-y-auto">
          {clashes.map((clash) => {
            const choice = choices.get(clash.name)
            const inputId = `${fieldId}-${clash.name}`
            const message = problem(choice)
            return (
              <fieldset key={clash.name} disabled={busy} className="space-y-2 rounded-md border border-border p-3">
                <legend className="px-1 text-sm font-medium">{displayFactorName(clash.name)}</legend>
                <label className="flex items-start gap-2 text-sm has-disabled:text-muted-foreground">
                  <input type="radio" name={inputId} className="mt-1" disabled={!clash.canUseNew}
                    checked={choice?.action === 'use-new'} onChange={() => choose(clash.name, { action: 'use-new' })} />
                  <span>
                    Use the new factor
                    {!clash.canUseNew && (
                      <span className="block text-xs">It varies something different, or another node already uses it.</span>
                    )}
                  </span>
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" name={inputId}
                    checked={choice?.action === 'rename'} onChange={() => choose(clash.name, { action: 'rename', name: `${clash.name} (restored)` })} />
                  Keep both, restoring this one as
                </label>
                {choice?.action === 'rename' && (
                  <div className="ml-5 space-y-1">
                    <label htmlFor={inputId} className="sr-only">New name for {displayFactorName(clash.name)}</label>
                    <FactorNameInput id={inputId} value={choice.name} disabled={busy}
                      onValueChange={(name) => choose(clash.name, { action: 'rename', name })} />
                    {message && <p role="alert" className="text-xs text-destructive">{message}</p>}
                  </div>
                )}
              </fieldset>
            )
          })}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button onClick={() => onConfirm(choices)} disabled={busy || !ready}>{busy ? 'Restoring…' : 'Restore'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
