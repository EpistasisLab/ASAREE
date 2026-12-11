import { DEFAULT_REASON_ACT_RECENT_TURNS, type ReasonActPatternConfig } from '@/types/protocols'

export function restoreReasonActRecentTurns(config: ReasonActPatternConfig, bindings?: Record<string, string>): ReasonActPatternConfig {
  const restoreEnabled = config.include_scratchpad === false && !bindings?.['config.include_scratchpad']
  if (!restoreEnabled && config.scratchpad_window !== null) return config
  return {
    ...config,
    include_scratchpad: restoreEnabled ? true : config.include_scratchpad,
    scratchpad_window: !bindings?.['config.scratchpad_window'] || config.scratchpad_window === null
      ? DEFAULT_REASON_ACT_RECENT_TURNS : config.scratchpad_window,
  }
}

export function normalizeReasonActLevel(level: unknown): unknown {
  if (typeof level !== 'object' || level === null || !('pattern_params' in level)) return level
  const params = level.pattern_params as Record<string, Record<string, unknown>> | undefined
  const reasonAct = params?.reason_act
  if (!reasonAct || (reasonAct.observation_format !== 'summarized' && reasonAct.scratchpad_window !== null)) return level
  return {
    ...level,
    pattern_params: { ...params, reason_act: {
      ...reasonAct,
      observation_format: 'raw',
      ...(reasonAct.scratchpad_window === null ? { scratchpad_window: DEFAULT_REASON_ACT_RECENT_TURNS } : {}),
    } },
  }
}
