import { Split } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { DesignFactor } from '@/types/experiments'
import { FactorNameInput } from './FactorNameInput'
import { computeFactorName } from './factorLevels'
import { useExplicitSave } from './useExplicitSave'
import { useSeededDraft } from './useSeededDraft'

const LEVEL_NAMES = ['Disabled', 'Enabled']

// The factor dialog for a node whose only factor switches it on and off
// (Critic Gate, Output Parser). The same shape as the on/off mode of the other
// nodes' dialogs, so every factor is created, edited, and removed one way.
export function OnOffFactorDialog({ title, optionLabel, description, nodeLabel, factors, current, onClose, onSave, onRemove }: {
  title: string
  // e.g. "This critic gate on/off"
  optionLabel: string
  // What switching the node off does to a cell.
  description: string
  // Agent-traced, for the suggested factor name.
  nodeLabel: string
  factors: DesignFactor[]
  // The factor already bound to this node's switch.
  current?: DesignFactor
  onClose: () => void
  onSave: (factor: DesignFactor, previousName?: string) => Promise<unknown>
  onRemove: (name: string) => Promise<unknown>
}) {
  const { draft, setDraft, dirty } = useSeededDraft<DesignFactor>(() => current
    ? { ...current, level_type: 'boolean', level_labels: current.level_labels ?? current.levels.map((level) => LEVEL_NAMES[Number(!!level)]) }
    : {
      name: computeFactorName(nodeLabel, 'Enabled', factors.map((factor) => factor.name)),
      level_type: 'boolean', levels: [false, true], level_labels: [...LEVEL_NAMES],
    })
  const labels = draft.level_labels ?? []
  const trimmed = labels.map((label) => label.trim())
  const valid = !!draft.name.trim() && trimmed.every(Boolean) && new Set(trimmed).size === trimmed.length
  const editor = useExplicitSave({
    dirty,
    savableAsIs: !current,
    canSave: valid,
    save: () => onSave({ ...draft, name: draft.name.trim(), level_labels: trimmed }, current?.name),
    onClose,
    failureMessage: 'Could not save the factor.',
  })
  const { saving, error } = editor
  return <Dialog open onOpenChange={(open) => !open && editor.requestClose()}>
    <DialogContent className="sm:max-w-xl">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2"><Split className="size-5 text-chart-2" />{title}</DialogTitle>
        <DialogDescription>Choose how this node varies across experimental cells.</DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-2"><Label>Factor type</Label><div className="flex flex-wrap gap-2">
          <Button size="sm" aria-pressed disabled={saving}>{optionLabel}</Button>
        </div></div>
        <p className="text-xs text-muted-foreground">{description}</p>
        <div className="space-y-2">
          <Label htmlFor="on-off-factor-name">Factor name</Label>
          <FactorNameInput id="on-off-factor-name" value={draft.name} disabled={saving} onValueChange={(name) => setDraft({ ...draft, name })} />
        </div>
        <div className="space-y-2">{draft.levels.map((level, index) => <div key={index} className="space-y-1 rounded-md border p-2">
          <p className="font-mono text-xs">{LEVEL_NAMES[Number(!!level)]}</p>
          <Input aria-label={`Level ${index + 1} label`} value={labels[index] ?? ''} disabled={saving}
            onChange={(event) => setDraft({ ...draft, level_labels: labels.map((label, i) => i === index ? event.target.value : label) })} />
        </div>)}</div>
        {!valid && <p role="status" className="text-xs text-destructive">Use a name and a unique, non-empty label for each level.</p>}
        <p className="text-xs text-muted-foreground">Changes require design review and regeneration.</p>
        {current && <Button variant="destructive" size="sm" disabled={saving} onClick={() => void editor.run(() => onRemove(current.name)).then((removed) => removed && onClose())}>Remove factor</Button>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
      {editor.showActions && <DialogFooter><Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button><Button disabled={saving || !valid} onClick={() => void editor.save()}>{saving ? 'Saving…' : 'Save factor'}</Button></DialogFooter>}
      {editor.prompt}
    </DialogContent>
  </Dialog>
}
