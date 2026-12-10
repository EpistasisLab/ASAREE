export function withFullToolResults(level: unknown): unknown {
  if (typeof level !== 'object' || level === null || !('pattern_params' in level)) return level
  const params = level.pattern_params as Record<string, Record<string, unknown>> | undefined
  const reasonAct = params?.reason_act
  if (reasonAct?.observation_format !== 'summarized') return level
  return { ...level, pattern_params: { ...params, reason_act: { ...reasonAct, observation_format: 'raw' } } }
}
