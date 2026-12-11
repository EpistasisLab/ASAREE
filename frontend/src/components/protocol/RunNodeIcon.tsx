import { Bot, BrainCircuit, Cog, ShieldCheck } from 'lucide-react'
import { nodeAccent } from '@/lib/nodeAccent'

const icons = new Map([
  ['agent', Bot],
  ['sub_agent', Bot],
  ['critic_gate', ShieldCheck],
  ['tool_step', Cog],
  ['memory', BrainCircuit],
])

export function RunNodeIcon({ type }: { type: string }) {
  const Icon = icons.get(type)
  return Icon ? <Icon aria-hidden="true" className="size-3.5 shrink-0" style={{ color: nodeAccent(type) }} /> : null
}
