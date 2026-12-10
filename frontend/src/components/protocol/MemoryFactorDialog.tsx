import { useState } from 'react'
import { Split } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { DesignFactor } from '@/types/experiments'
import type { MemoryNodeData } from '@/types/protocols'
import { FactorNameInput } from './FactorNameInput'
import { computeFactorName } from './factorLevels'
import { memoryBehaviorLabels, memoryBehaviorLevels, memoryFactorFields, memoryFactorPaths, memoryPresetLabels, type MemoryFactorPath } from '@/lib/memoryFactors'

export function MemoryFactorDialog({ data, agentLabels, factors, initialPath, onClose, onSave, onRemove }: {
  data: MemoryNodeData
  agentLabels: string[]
  factors: DesignFactor[]
  initialPath?: MemoryFactorPath
  onClose: () => void
  onSave: (path: MemoryFactorPath, factor: DesignFactor, previousName?: string) => Promise<void>
  onRemove: (path: MemoryFactorPath, name: string) => Promise<void>
}) {
  const existingPath = memoryFactorPaths.find((field) => data.factor_bindings?.[field])
  const [path, setPath] = useState<MemoryFactorPath>(existingPath ?? initialPath ?? 'config.enabled')
  const [customName, setCustomName] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const field = memoryFactorFields[path]
  const current = data.factor_bindings?.[path]
  const name = customName ?? current ?? computeFactorName(data.label || 'Memory', field.label, factors.map((factor) => factor.name))
  const preset = data.config?.preset
  const first = preset === 'summary' ? 'summary' : 'short_summary'
  const second = first === 'summary' ? 'short_summary' : 'summary'
  const existing = factors.find((factor) => factor.name === current)
  const behaviorBaseline = (existingPath === 'config.behavior' ? data.config?.behavior : undefined)
    ?? (data.config?.enabled === false ? 'scratchpad_only' : 'rolling_summary_and_sharing')
  const behaviors = [behaviorBaseline, ...memoryBehaviorLevels.filter((level) => level !== behaviorBaseline)]
  const levels = path === 'config.behavior' ? behaviors : path === 'config.preset' ? [first, second] : [false, true]
  const labels = path === 'config.behavior' ? behaviors.map((level) => memoryBehaviorLabels[level])
    : path === 'config.preset' ? [memoryPresetLabels[first], memoryPresetLabels[second]] : ['Disabled', 'Enabled']
  const levelLabels = levels.map((level, index) => {
    const existingIndex = existing?.levels.indexOf(level) ?? -1
    return existing?.level_labels?.[existingIndex] ?? labels[index]
  })
  const blocked = !agentLabels.length ? 'Connect this Memory node to an Agent first.'
    : !preset ? 'Select a summary preset in the Memory inspector first.' : ''

  async function submit(remove = false) {
    setSaving(true)
    setError('')
    try {
      if (remove && current) await onRemove(path, current)
      else await onSave(path, { name: name.trim(), level_type: field.levelType, levels, level_labels: levelLabels }, current)
      onClose()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not save the Memory factor.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Split className="size-5" />Memory factor</DialogTitle>
          <DialogDescription>{agentLabels.length ? 'Applies to ' + agentLabels.join(', ') : 'Vary this Memory node across cells.'}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          {memoryFactorPaths.map((option) => <Button
            key={option}
            size="sm"
            variant={path === option ? 'default' : 'outline'}
            aria-pressed={path === option}
            disabled={saving || (!!existingPath && existingPath !== option)}
            onClick={() => { setPath(option); setCustomName(undefined); setError('') }}
          >{memoryFactorFields[option].label}</Button>)}
        </div>
        {existingPath && <p className="text-xs text-muted-foreground">Remove the current factor to change its type.</p>}
        {blocked ? <p role="status" className="text-sm text-muted-foreground">{blocked}</p> : <>
          <p className="text-xs text-muted-foreground">
            {path === 'config.behavior' ? 'Keep the recent-turn window and summary preset fixed. Vary whether Agents summarize older turns and share findings.'
              : path === 'config.enabled' ? 'Memory off · recent turns still available. Memory on adds rolling summaries and shared findings.' : 'Compare both presets with Memory enabled in every cell.'}
          </p>
          <div className="space-y-2">
            <Label htmlFor="memory-factor-name">Factor name</Label>
            <FactorNameInput id="memory-factor-name" value={name} onValueChange={setCustomName} disabled={saving} />
          </div>
          {path === 'config.behavior' ? <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Level</TableHead>
                <TableHead>Rolling summary</TableHead>
                <TableHead>Shared findings</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {behaviors.map((level, index) => <TableRow key={level}>
                <TableCell>
                  {memoryBehaviorLabels[level]}
                  {index === 0 && <div className="text-xs text-muted-foreground">Default for Test Run</div>}
                </TableCell>
                <TableCell>{level === 'scratchpad_only' ? 'Off' : 'On'}</TableCell>
                <TableCell>{level === 'rolling_summary_and_sharing' ? 'On' : 'Off'}</TableCell>
              </TableRow>)}
            </TableBody>
          </Table> : <ul className="space-y-1 text-sm">{levelLabels.map((label) => <li key={label}>{label}</li>)}</ul>}
        </>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          {current && <Button variant="destructive" disabled={saving} onClick={() => void submit(true)}>Remove factor</Button>}
          <Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button disabled={saving || !!blocked || !name.trim()} onClick={() => void submit()}>Save factor</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
