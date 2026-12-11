import { ChevronRight } from 'lucide-react'
import type { SavedMemory } from '@/types/protocols'
import { RunNodeIcon } from './RunNodeIcon'

export function SavedMemoryPanel({ memories }: { memories: SavedMemory[] | undefined }) {
  if (!memories?.length) return null

  return (
    <section aria-label="Memory" className="space-y-2 border-t pt-3">
      <h3 className="text-sm font-medium">Memory</h3>
      {memories.map(({ node_id, node_label, connected_agent_labels: agents = [], contributions }) => (
        <details key={node_id} className="rounded-lg border bg-background/45">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium">
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground [[open]>&]:rotate-90" />
            <RunNodeIcon type="memory" />
            <span className="min-w-0 break-words">
              {node_label}
              {agents.length > 0 && <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                {agents.length === 1 ? 'Private to ' : 'Shared with '}{agents.join(', ')}
              </span>}
            </span>
          </summary>
          {contributions.length > 0 ? (
            <ul aria-label="Saved contributions" className="divide-y border-t">
              {contributions.map((contribution) => (
                <li key={contribution.agent_run_id} className="space-y-1 px-3 py-2 text-sm">
                  <p className="flex items-center gap-1.5 font-medium">
                    <RunNodeIcon type="agent" />
                    <span className="min-w-0 break-words">{contribution.agent_label}</span>
                  </p>
                  <p className="whitespace-pre-wrap break-words">{contribution.text}</p>
                  {contribution.metadata && (
                    <p className="text-xs text-muted-foreground">
                      {contribution.metadata.output_tokens !== null && `${contribution.metadata.output_tokens.toLocaleString()} output tokens · `}
                      {contribution.metadata.finish_reason === 'length' || contribution.metadata.finish_reason === 'max_tokens'
                        ? 'Output limit reached'
                        : contribution.metadata.finish_reason
                          ? `Finish reason: ${contribution.metadata.finish_reason}`
                          : 'Finish reason unavailable'}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          ) : <p className="border-t px-3 py-2 text-xs text-muted-foreground">No contributions recorded.</p>}
        </details>
      ))}
    </section>
  )
}
