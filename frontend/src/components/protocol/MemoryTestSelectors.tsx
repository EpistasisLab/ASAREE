import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { memoryBehaviorLabels, memoryPresetLabels } from '@/lib/memoryFactors'
import type { useMemoryTestSelection } from './useMemoryTestSelection'

const labels = { ...memoryPresetLabels, ...memoryBehaviorLabels, true: 'Enabled', false: 'Disabled' }

export function MemoryTestSelectors({ selection }: { selection: ReturnType<typeof useMemoryTestSelection> }) {
  return <div className="space-y-2">{[...selection.factors].map(([name, factor]) => (
    <Select key={name} value={String(selection.selections[name])} onValueChange={(value) => {
      const level = factor.levels.find((candidate) => String(candidate) === value)
      if (level !== undefined) selection.setChoice(name, level)
    }}>
      <SelectTrigger aria-label={name} className="w-full">
        <SelectValue>{name + ' · ' + labels[String(selection.selections[name]) as keyof typeof labels]}</SelectValue>
      </SelectTrigger>
      <SelectContent>{factor.levels.map((level) => (
        <SelectItem key={String(level)} value={String(level)}>{labels[String(level) as keyof typeof labels]}</SelectItem>
      ))}</SelectContent>
    </Select>
  ))}</div>
}
