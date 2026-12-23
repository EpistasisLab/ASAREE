import type { Node } from '@xyflow/react'
import { canonicalJson } from '@/lib/protocolGraph'

type NodeData = Node['data']

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Applies only what the user changed (base -> draft) onto the node as it is
// now. The canvas can change a node while its inspector is open -- a factor
// baseline sync, an imported-connection repair -- and saving the draft whole
// would silently undo that.
export function mergeNodeDraft(base: NodeData, draft: NodeData, current: NodeData): NodeData {
  const merged: NodeData = { ...current }
  for (const key of new Set([...Object.keys(base), ...Object.keys(draft)])) {
    if (canonicalJson(base[key]) === canonicalJson(draft[key])) continue
    if (!(key in draft)) delete merged[key]
    else if (isPlainObject(base[key]) && isPlainObject(draft[key]) && isPlainObject(current[key])) {
      merged[key] = mergeNodeDraft(base[key], draft[key], current[key])
    } else merged[key] = draft[key]
  }
  return merged
}

// Mirrors the min/max on the inspectors' own number inputs. Checked on the
// draft rather than through input validity because a field on an inactive tab
// is not mounted. Empty fields are incomplete, not invalid, and stay saveable.
const NUMBER_LIMITS: { type: RegExp; field: string; label: string; min: number; max?: number }[] = [
  { type: /^(agent|sub_agent)$/, field: 'budget_limit_usd', label: 'Budget', min: 0 },
  { type: /^(agent|sub_agent)$/, field: 'max_run_duration_seconds', label: 'Max duration', min: 0 },
  { type: /^critic_gate$/, field: 'max_revisions', label: 'Max revisions', min: 0 },
  { type: /^tool_step$/, field: 'timeout_seconds', label: 'Timeout', min: 1 },
  { type: /^pattern_/, field: 'max_iterations', label: 'Max iterations', min: 1 },
  { type: /^(model|llm)_/, field: 'max_tokens', label: 'Max tokens', min: 1, max: 200000 },
  { type: /^(model|llm)_/, field: 'temperature', label: 'Temperature', min: 0, max: 2 },
]

export function nodeDraftError(type: string | undefined, data: NodeData): string | null {
  const config = isPlainObject(data.config) ? data.config : {}
  for (const { type: kind, field, label, min, max } of NUMBER_LIMITS) {
    const value = config[field]
    if (!kind.test(type ?? '') || typeof value !== 'number') continue
    if (Number.isNaN(value) || value < min || (max !== undefined && value > max)) {
      return max === undefined ? `${label} must be at least ${min}.` : `${label} must be between ${min} and ${max}.`
    }
  }
  return null
}
