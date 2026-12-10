import type { ReasonActPatternConfig } from '@/types/protocols'

export const observationFormatLabels: Record<ReasonActPatternConfig['observation_format'], string> = {
  raw: 'Full',
  summarized: 'Truncated',
}

export const observationFormats = Object.keys(observationFormatLabels) as ReasonActPatternConfig['observation_format'][]
