import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { packageImportsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { ImportResourceCandidate, ImportResourceConflict } from '@/types/packageImports'
import { ImportTextDiff } from './ImportTextDiff'

function display(value: unknown) {
  return value === null || value === undefined ? '(unavailable)' : value === '' ? '(none)'
    : typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

export function ResourceImportComparison({ importId, conflict, candidate, onClose }: {
  importId: string; conflict: ImportResourceConflict; candidate: ImportResourceCandidate; onClose: () => void
}) {
  const [path, setPath] = useState<string>()
  const key = ['package-import', importId, 'resource-comparison', conflict.kind, conflict.source_id, candidate.id, candidate.fingerprint]
  function load(signal: AbortSignal, selected?: string) {
    if (conflict.kind === 'persona') throw new Error('Use the persona comparison for this resource.')
    return packageImportsApi.compareResource(importId, conflict.kind, conflict.source_id, candidate.id, candidate.fingerprint, selected, signal)
  }
  const summary = useQuery({ queryKey: key, queryFn: ({ signal }) => load(signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false })
  const file = useQuery({ queryKey: [...key, 'file', path], queryFn: ({ signal }) => load(signal, path), enabled: path !== undefined,
    retry: false, gcTime: 0, refetchOnWindowFocus: false })
  const data = summary.data
  return <Dialog open onOpenChange={open => !open && onClose()}>
    <DialogContent className="max-h-[85dvh] sm:max-w-6xl">
      <DialogHeader><DialogTitle>Compare resource: {conflict.name}</DialogTitle>
        <DialogDescription>Compare the existing registration with the packaged resource before choosing.</DialogDescription>
      </DialogHeader>
      {summary.isPending && <p role="status">Loading resource comparison…</p>}
      {summary.isError && <div><p role="alert" className="text-destructive">{summary.error.message}</p>
        <Button variant="outline" onClick={() => { void summary.refetch() }}>Retry comparison</Button></div>}
      {data && <>
        {data.notices.map(notice => <p key={notice} className="text-xs text-muted-foreground">{notice}</p>)}
        {candidate.reuse_reason && <p className="text-sm text-chart-4">Reuse unavailable: {candidate.reuse_reason}</p>}
        {!!data.fields.length && <div className="max-h-64 overflow-auto rounded-md border">
          <table className="w-full table-fixed text-left text-xs">
            <thead className="sticky top-0 bg-popover"><tr><th className="p-2">Field</th><th className="p-2">Existing</th><th className="p-2">Incoming / required</th></tr></thead>
            <tbody>{data.fields.map(field => <tr key={field.label} className={field.match === false ? 'bg-chart-4/10' : ''}>
              <th className="border-t p-2 align-top font-medium">{field.label}
                <span className={`block text-xs ${field.match === true ? 'text-chart-3' : 'text-muted-foreground'}`}>
                  {field.match === null ? 'Not fully comparable' : field.match ? 'Matches' : 'Differs'}
                </span></th>
              <td className="border-t p-2 align-top"><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words">{display(field.existing)}</pre></td>
              <td className="border-t p-2 align-top"><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words">{display(field.incoming)}</pre></td>
            </tr>)}</tbody>
          </table>
        </div>}
        {!!data.files.length && <div className="max-h-56 overflow-auto rounded-md border">
          <table className="w-full table-fixed text-left text-xs">
            <thead className="sticky top-0 bg-popover"><tr><th className="p-2">File / change</th><th className="p-2">Existing</th><th className="p-2">Incoming</th><th className="p-2">Compare</th></tr></thead>
            <tbody>{data.files.map(entry => <tr key={entry.path} className={entry.status !== 'equal' ? 'bg-chart-4/10' : ''}>
              <th className="border-t p-2 align-top font-normal"><span className="break-words font-mono">{entry.path}</span><span className="block">{entry.status}</span></th>
              {(['existing', 'incoming'] as const).map(side => <td key={side} className="border-t p-2 align-top">
                {entry[side] ? <><p>{entry[side].bytes.toLocaleString()} bytes · {entry[side].text ? 'text' : 'binary'}</p>
                  <p className="break-all font-mono" title="SHA-256">{entry[side].sha256}</p></> : '(absent)'}
              </td>)}
              <td className="border-t p-2 align-top">{entry.can_diff ? <Button size="xs" variant="outline" aria-label={`Compare file ${entry.path}`}
                onClick={() => setPath(entry.path)}>{entry.status === 'equal' ? 'View text' : 'View differences'}</Button> : 'Binary: checksum only'}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </>}
      {path !== undefined && <div className="space-y-2">
        <p className="break-words font-mono text-sm">{path}</p>
        {file.isPending && <p role="status">Loading file differences…</p>}
        {file.isError && <div><p role="alert" className="text-destructive">{file.error.message}</p>
          <Button variant="outline" onClick={() => { void file.refetch() }}>Retry file comparison</Button></div>}
        {file.data?.text && <div className="flex h-[45vh] min-h-56 flex-col"><ImportTextDiff key={path} comparison={file.data.text} /></div>}
      </div>}
      <Button variant="outline" className="justify-self-end" onClick={onClose}>Back to import choices</Button>
    </DialogContent>
  </Dialog>
}
