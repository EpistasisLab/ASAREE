import type { MemoryBehavior, MemoryPreset } from '@/types/protocols'

export const memoryPresetLabels: Record<MemoryPreset, string> = {
  short_summary: 'Short summary',
  summary: 'Summary',
}

export const memoryBehaviorLabels: Record<MemoryBehavior, string> = {
  scratchpad_only: 'Recent turns only',
  rolling_summary: 'Rolling summary only',
  rolling_summary_and_sharing: 'Rolling summary + sharing',
}

export const memoryBehaviorLevels = Object.keys(memoryBehaviorLabels) as MemoryBehavior[]
export const memoryBehaviorFactorPath = 'config.behavior'

export const memoryFactorFields = {
  'config.enabled': { label: 'Memory on/off', levelType: 'boolean' },
  'config.preset': { label: 'Memory levels', levelType: 'string' },
  [memoryBehaviorFactorPath]: { label: 'Memory behavior', levelType: 'string' },
} as const

export type MemoryFactorPath = keyof typeof memoryFactorFields
export const memoryFactorPaths = Object.keys(memoryFactorFields) as MemoryFactorPath[]
export const memoryFactorCreationPaths = memoryFactorPaths.filter((path) => path !== memoryBehaviorFactorPath)
