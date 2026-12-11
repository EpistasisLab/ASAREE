import { CircleAlert, Cpu, Wrench, type LucideIcon } from 'lucide-react'

function ActivityIcon({ icon: Icon, label, className }: { icon: LucideIcon; label: string; className: string }) {
  return (
    <span role="img" aria-label={label} title={label} className={className}>
      <Icon aria-hidden="true" className="size-3.5" />
    </span>
  )
}

export function TraceActivityIcons({ hasModelCall, hasToolCall, hasError }: {
  hasModelCall?: boolean
  hasToolCall?: boolean
  hasError?: boolean
}) {
  if (!hasModelCall && !hasToolCall && !hasError) return null

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {hasModelCall && <ActivityIcon icon={Cpu} label="Model call" className="text-[color:var(--chart-4)]" />}
      {hasToolCall && <ActivityIcon icon={Wrench} label="Tool call" className="text-[color:var(--node-11)]" />}
      {hasError && <ActivityIcon icon={CircleAlert} label="Error" className="text-destructive" />}
    </span>
  )
}
