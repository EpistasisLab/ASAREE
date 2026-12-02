import { useQuery } from '@tanstack/react-query'
import { packageImportsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ImportResourceCandidate, ImportResourceConflict } from '@/types/packageImports'
import { ImportTextDiff } from './ImportTextDiff'

export function PersonaImportComparison({ importId, conflict, candidate, metadataOnly = false, onClose }: {
  importId: string
  conflict: ImportResourceConflict
  candidate: ImportResourceCandidate
  metadataOnly?: boolean
  onClose: () => void
}) {
  const query = useQuery({
    queryKey: ['package-import', importId, 'persona-comparison', conflict.source_id, candidate.id, candidate.fingerprint],
    queryFn: ({ signal }) => packageImportsApi.comparePersona(importId, conflict.source_id, candidate.id, candidate.fingerprint, signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  })
  const comparison = query.data
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="flex h-[85dvh] flex-col overflow-hidden sm:max-w-6xl">
      <DialogHeader>
        <DialogTitle>Compare persona: {conflict.name}</DialogTitle>
        <DialogDescription>Existing is the registered persona. Incoming is the exact prompt packaged in the ZIP.</DialogDescription>
      </DialogHeader>
      {query.isPending && <p role="status">Loading persona comparison…</p>}
      {query.isError && <div className="space-y-2">
        <p role="alert" className="text-destructive">{query.error.message}</p>
        <Button variant="outline" disabled={query.isFetching} onClick={() => { void query.refetch() }}>Retry comparison</Button>
      </div>}
      {comparison && <>
        {metadataOnly ? <p className="text-sm text-chart-3">Prompt text matches exactly.</p>
          : <ImportTextDiff comparison={comparison} persona />}
        <details open={metadataOnly || undefined} className="max-h-36 shrink-0 overflow-auto">
          <summary className="cursor-pointer text-sm font-medium">Metadata differences</summary>
          <table className="mt-2 w-full table-fixed text-left text-xs">
            <thead><tr><th className="p-1">Field</th><th className="p-1">Existing</th><th className="p-1">Incoming</th></tr></thead>
            <tbody>{(['description', 'filename'] as const).map(field => <tr key={field}
              className={(comparison.existing[field] || '') !== (comparison.incoming[field] || '') ? 'bg-chart-4/10' : ''}>
              <th className="p-1 align-top font-medium">{field === 'filename' ? 'Source filename' : 'Description'}</th>
              <td className="whitespace-pre-wrap break-words p-1 align-top">{comparison.existing[field] || '(none)'}</td>
              <td className="whitespace-pre-wrap break-words p-1 align-top">{comparison.incoming[field] || '(none)'}</td>
            </tr>)}</tbody>
          </table>
        </details>
      </>}
      <Button variant="outline" className="shrink-0 self-end" onClick={onClose}>Back to import choices</Button>
    </DialogContent>
  </Dialog>
}
