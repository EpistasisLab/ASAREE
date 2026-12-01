import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { packageImportsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ImportResourceCandidate, ImportResourceConflict, PersonaImportComparison as Comparison } from '@/types/packageImports'

function lineText(text: string, whitespace: boolean, noFinalNewline: boolean) {
  if (!whitespace) return text.replace(/(?:\r\n|\r|\n)$/, '')
  const visible = text.replace(/[ \t\r\n]/g, char => ({ ' ': '·', '\t': '⇥', '\r': '␍', '\n': '↵' })[char] ?? char)
  return noFinalNewline ? `${visible}∅` : visible
}

export function PersonaImportComparison({ importId, conflict, candidate, onClose }: {
  importId: string
  conflict: ImportResourceConflict
  candidate: ImportResourceCandidate
  onClose: () => void
}) {
  const [whitespace, setWhitespace] = useState(false)
  const query = useQuery({
    queryKey: ['package-import', importId, 'persona-comparison', conflict.source_id, candidate.id, candidate.fingerprint],
    queryFn: ({ signal }) => packageImportsApi.comparePersona(importId, conflict.source_id, candidate.id, candidate.fingerprint, signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  })
  const comparison = query.data
  function cell(line: Comparison['rows'][number]['existing'], side: 'existing' | 'incoming', changed: boolean) {
    return <td className={`align-top border-t px-2 py-1 ${changed && line
      ? side === 'existing' ? 'bg-destructive/10' : 'bg-chart-3/10' : ''}`}>
      {line && <div className="flex gap-2">
        <span className="w-8 shrink-0 select-none text-right text-muted-foreground" aria-label={`${side} line ${line.number}`}>{line.number}</span>
        <span className={`w-3 shrink-0 ${changed ? side === 'existing' ? 'text-destructive' : 'text-chart-3' : 'text-muted-foreground'}`}>
          {changed ? side === 'existing' ? '−' : '+' : ' '}
        </span>
        <pre className="min-w-0 whitespace-pre-wrap break-words font-mono">{lineText(line.text, whitespace, line.no_final_newline)}</pre>
      </div>}
    </td>
  }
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
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={whitespace} onChange={event => setWhitespace(event.target.checked)} />Show whitespace
        </label>
        <p className="text-xs text-muted-foreground">− removed from existing · + added by incoming · highlighted pairs are changed lines.</p>
        {whitespace && <p className="font-mono text-xs text-muted-foreground">· space · ⇥ tab · ␍ CR · ↵ LF · ∅ no final newline</p>}
        {comparison.truncated && <p role="status" className="text-sm text-chart-4">
          Large prompt: this preview shows up to {comparison.limits.lines.toLocaleString()} lines or {comparison.limits.characters.toLocaleString()} characters per side. Differences beyond the preview may be omitted.
        </p>}
        {comparison.prompts_match && <p className="text-sm">Prompt text matches exactly.</p>}
        <div className="min-h-0 flex-1 overflow-auto rounded-md border" role="region" aria-label="Persona prompt differences" tabIndex={0}>
          <table className="w-full min-w-[40rem] table-fixed text-left text-xs">
            <thead className="sticky top-0 z-10 bg-popover"><tr>
              <th className="w-1/2 border-b p-2 font-medium">Existing: {comparison.existing.name}</th>
              <th className="w-1/2 border-b p-2 font-medium">Incoming: {comparison.incoming.name}</th>
            </tr></thead>
            <tbody>{comparison.rows.map((row, index) => <tr key={index} data-change={row.change}>
              {cell(row.existing, 'existing', row.change !== 'equal')}
              {cell(row.incoming, 'incoming', row.change !== 'equal')}
            </tr>)}</tbody>
          </table>
          {!comparison.rows.length && <p className="p-3 text-sm">Both prompts are empty.</p>}
        </div>
        <details className="max-h-36 shrink-0 overflow-auto">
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
