import { useState } from 'react'
import { Split } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { DesignFactor } from '@/types/experiments'
import type { MemoryNodeData } from '@/types/protocols'
import { FactorNameInput } from './FactorNameInput'
import { useExplicitSave } from './useExplicitSave'
import { computeFactorName } from './factorLevels'
import { memoryBehaviorFactorPath, memoryBehaviorLabels, memoryBehaviorLevels, memoryFactorCreationPaths, memoryFactorFields, memoryFactorPaths, memoryPresetLabels, type MemoryFactorPath } from '@/lib/memoryFactors'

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
  const [path, setPath] = useState<MemoryFactorPath>(
    existingPath ?? (initialPath === memoryBehaviorFactorPath ? 'config.enabled' : initialPath ?? 'config.enabled'),
  )
  const [customName, setCustomName] = useState<string>()
  const [customLevelLabels, setCustomLevelLabels] = useState<string[]>()
  const field = memoryFactorFields[path]
  const current = data.factor_bindings?.[path]
  const savedName = current ?? computeFactorName(data.label || 'Memory', field.label, factors.map((factor) => factor.name))
  const name = customName ?? savedName
  const preset = data.config?.preset
  const first = preset === 'summary' ? 'summary' : 'short_summary'
  const second = first === 'summary' ? 'short_summary' : 'summary'
  const existing = factors.find((factor) => factor.name === current)
  const behaviorBaseline = data.config?.behavior
    ?? (data.config?.enabled === false ? 'scratchpad_only' : 'rolling_summary_and_sharing')
  const behaviors = [behaviorBaseline, ...memoryBehaviorLevels.filter((level) => level !== behaviorBaseline)]
  const levels = path === memoryBehaviorFactorPath ? behaviors : path === 'config.preset' ? [first, second] : [false, true]
  const levelNames = path === memoryBehaviorFactorPath ? behaviors.map((level) => memoryBehaviorLabels[level])
    : path === 'config.preset' ? [memoryPresetLabels[first], memoryPresetLabels[second]] : ['Disabled', 'Enabled']
  const savedLevelLabels = levels.map((level, index) => {
    const existingIndex = existing?.levels.indexOf(level) ?? -1
    return existing?.level_labels?.[existingIndex] ?? levelNames[index]
  })
  const levelLabels = customLevelLabels ?? savedLevelLabels
  const trimmedLabels = levelLabels.map((label) => label.trim())
  const validLabels = trimmedLabels.every(Boolean) && new Set(trimmedLabels).size === levels.length
  const blocked = !agentLabels.length ? 'Connect this Memory node to an Agent first.'
    : !preset ? 'Select a summary preset in the Memory inspector first.' : ''

  function changePath(option: MemoryFactorPath) {
    if (option === path) return
    setPath(option)
    setCustomName(undefined)
    setCustomLevelLabels(undefined)
    editor.clearError()
  }

  function renderLevelLabel(index: number) {
    return <Input
      aria-label={`Level ${index + 1} label`}
      value={levelLabels[index]}
      disabled={saving}
      onChange={(event) => setCustomLevelLabels(levelLabels.map((label, i) => i === index ? event.target.value : label))}
    />
  }

  const editor = useExplicitSave({
    dirty: name !== savedName || levelLabels.some((label, index) => label !== savedLevelLabels[index]),
    savableAsIs: !current,
    canSave: !blocked && !!name.trim() && validLabels,
    save: () => onSave(path, { name: name.trim(), level_type: field.levelType, levels, level_labels: trimmedLabels }, current),
    onClose,
    failureMessage: 'Could not save the Memory factor.',
  })
  const { saving, error } = editor

  return (
    <Dialog open onOpenChange={(open) => { if (!open) editor.requestClose() }}>
      <DialogContent className="h-[30rem] grid-rows-[minmax(0,1fr)_auto] overflow-hidden sm:max-w-xl">
        <div className="space-y-4 overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Split className="size-5" />Memory factor</DialogTitle>
            <DialogDescription>{agentLabels.length ? 'Applies to ' + agentLabels.join(', ') : 'Vary this Memory node across cells.'}</DialogDescription>
          </DialogHeader>
          {existingPath !== memoryBehaviorFactorPath && <div className="flex flex-wrap gap-2">
            {memoryFactorCreationPaths.map((option) => <Button
              key={option}
              size="sm"
              variant={path === option ? 'default' : 'outline'}
              aria-pressed={path === option}
              disabled={saving || (!!existingPath && existingPath !== option)}
              onClick={() => changePath(option)}
            >{memoryFactorFields[option].label}</Button>)}
          </div>}
          {existingPath && <p className="text-xs text-muted-foreground">Remove the current factor to change its type.</p>}
          {blocked ? <p role="status" className="text-sm text-muted-foreground">{blocked}</p> : <>
            <p className="text-xs text-muted-foreground">
              {path === memoryBehaviorFactorPath ? 'Keep the recent-turn window and summary preset fixed. Vary whether Agents summarize older turns and share findings.'
                : path === 'config.enabled' ? 'Memory on summarizes older turns and saves findings.' : 'Compare both presets with Memory enabled in every cell.'}
            </p>
            <div className="space-y-2">
              <Label htmlFor="memory-factor-name">Factor name</Label>
              <FactorNameInput id="memory-factor-name" value={name} onValueChange={setCustomName} disabled={saving} />
            </div>
            {path === memoryBehaviorFactorPath ? <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Level</TableHead>
                  <TableHead>Rolling summary</TableHead>
                  <TableHead>Shared findings</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {behaviors.map((level, index) => <TableRow key={level}>
                  <TableCell className="space-y-1">
                    <p className="font-mono text-xs">{memoryBehaviorLabels[level]}</p>
                    {index === 0 && <div className="text-xs text-muted-foreground">Default for Test Run</div>}
                    {renderLevelLabel(index)}
                  </TableCell>
                  <TableCell>{level === 'scratchpad_only' ? 'Off' : 'On'}</TableCell>
                  <TableCell>{level === 'rolling_summary_and_sharing' ? 'On' : 'Off'}</TableCell>
                </TableRow>)}
              </TableBody>
            </Table> : <ul className="space-y-2">
              {levelNames.map((levelName, index) => <li key={levelName} className="space-y-1 rounded-md border p-2">
                <p className="font-mono text-xs">{levelName}</p>
                {renderLevelLabel(index)}
              </li>)}
            </ul>}
            {!validLabels && <p role="status" className="text-xs text-destructive">Use a unique, non-empty label for each level.</p>}
          </>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        {(current || editor.showActions) && <DialogFooter>
          {current && <Button variant="destructive" disabled={saving} onClick={() => void editor.run(() => onRemove(path, current)).then((removed) => removed && onClose())}>Remove factor</Button>}
          {editor.showActions && <>
          <Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button disabled={saving || !!blocked || !name.trim() || !validLabels} onClick={() => void editor.save()}>{saving ? 'Saving…' : 'Save factor'}</Button>
          </>}
        </DialogFooter>}
        {editor.prompt}
      </DialogContent>
    </Dialog>
  )
}
