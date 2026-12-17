import { describe, expect, it } from 'vitest'
import { mergeNodeDraft, nodeDraftError } from './nodeDraft'

describe('mergeNodeDraft', () => {
  it('applies only the user edits over a node that changed underneath', () => {
    const base = { label: 'Writer', config: { goal: 'old', tools: ['a', 'b'] }, factor_bindings: { active: 'On' } }
    const draft = { label: 'Writer', config: { goal: 'new', tools: ['a'] }, factor_bindings: {} }
    const current = { label: 'Writer', config: { goal: 'old', tools: ['a', 'b'], model: 'x' }, factor_bindings: { active: 'On', prompt: 'P' }, extra: 1 }
    expect(mergeNodeDraft(base, draft, current)).toEqual({
      label: 'Writer', config: { goal: 'new', tools: ['a'], model: 'x' }, factor_bindings: { prompt: 'P' }, extra: 1,
    })
  })

  it('keeps a change from unset to null', () => {
    expect(mergeNodeDraft({ config: {} }, { config: { effort: null } }, { config: {} })).toEqual({ config: { effort: null } })
  })
})

describe('nodeDraftError', () => {
  it.each([
    ['agent', { budget_limit_usd: -1 }, 'Budget must be at least 0.'],
    ['pattern_reason_act', { max_iterations: 0 }, 'Max iterations must be at least 1.'],
    ['model_openai', { temperature: 3 }, 'Temperature must be between 0 and 2.'],
  ])('rejects an out-of-range %s value', (type, config, message) => {
    expect(nodeDraftError(type, { config })).toBe(message)
  })

  it('treats empty fields as incomplete rather than invalid', () => {
    expect(nodeDraftError('pattern_reason_act', { config: { max_iterations: null } })).toBeNull()
    expect(nodeDraftError('model_openai', { config: { model: '', max_tokens: null } })).toBeNull()
  })
})
