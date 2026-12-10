import type { SavedMemory } from '@/types/protocols'

export function SavedMemoryPanel({ memories }: { memories: SavedMemory[] | undefined }) {
  if (!memories?.length) return null

  return (
    <section aria-label="Memory" className="space-y-2 border-t pt-3">
      <h3 className="text-sm font-medium">Memory</h3>
      {memories.map((memory) => (
        <details key={memory.node_id} className="rounded-lg border bg-background/45">
          <summary className="cursor-pointer break-words px-3 py-2 text-sm font-medium">{memory.node_label}</summary>
          {memory.contributions.length > 0 ? (
            <ul aria-label="Saved contributions" className="divide-y border-t">
              {memory.contributions.map((contribution) => (
                <li key={contribution.agent_run_id} className="space-y-1 px-3 py-2 text-sm">
                  <p className="break-words font-medium">{contribution.agent_label}</p>
                  <p className="whitespace-pre-wrap break-words">{contribution.text}</p>
                </li>
              ))}
            </ul>
          ) : <p className="border-t px-3 py-2 text-xs text-muted-foreground">No contributions recorded.</p>}
        </details>
      ))}
    </section>
  )
}
