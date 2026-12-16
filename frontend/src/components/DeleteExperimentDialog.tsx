import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { experimentsApi, protocolsApi } from '@/api/client'
import { ExperimentPackageDownload } from '@/components/protocol/ExperimentPackageDownload'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { sanitizeFilename } from '@/lib/utils'
import type { DeletionImpact, Experiment } from '@/types/experiments'

function plural(count: number, noun: string) {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`
}

function lossSummary({ version_count, run_count, result_count }: DeletionImpact) {
  const losses = [
    version_count > 0 && plural(version_count, 'published version'),
    run_count > 0 && plural(run_count, 'run'),
    result_count > 0 && plural(result_count, 'scored result'),
  ].filter((loss): loss is string => !!loss)
  if (losses.length === 0) return 'Its canvas and design will be deleted. It has no runs or results.'
  const list = losses.length === 1 ? losses[0] : `${losses.slice(0, -1).join(', ')} and ${losses.at(-1)}`
  return `Its canvas, design, ${list} will be deleted${run_count > 0 ? ', including token and cost records' : ''}.`
}

// The last chance to keep a copy, so it covers both halves: the package holds
// what is needed to rebuild the experiment, but never its results.
function KeepACopy({ experiment, hasResults }: { experiment: Experiment; hasResults: boolean }) {
  const protocol = useQuery({
    queryKey: ['deletion-protocol', experiment.id],
    queryFn: async () => (await protocolsApi.list(experiment.id))[0] ?? null,
  })
  const published = protocol.data?.published_revision_id
  const results = useMutation({
    mutationFn: async () => {
      const blob = await experimentsApi.downloadRunResultsCsv(experiment.id,
        { protocol_id: protocol.data!.id, protocol_revision_id: published! })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${sanitizeFilename(experiment.name, 'experiment')}-results.csv`
      link.click()
      URL.revokeObjectURL(url)
    },
  })
  if (!protocol.data || !published) return null
  return (
    <div className="space-y-2 rounded-md border p-3">
      <p className="text-xs text-muted-foreground">Keep a copy of the latest published version first:</p>
      <div className="flex flex-wrap items-center gap-2">
        <ExperimentPackageDownload experimentId={experiment.id} protocol={protocol.data} selectedVersionId={published}
          renderTrigger={(download, busy) => (
            <Button size="xs" variant="outline" disabled={busy} onClick={download}><Download className="size-3.5" />Experiment package</Button>
          )} />
        {hasResults && (
          <Button size="xs" variant="outline" disabled={results.isPending} onClick={() => results.mutate()}>
            <Download className="size-3.5" />Results (CSV)
          </Button>
        )}
      </div>
      {hasResults && <p className="text-xs text-muted-foreground">The package can be imported again, but doesn’t include results.</p>}
      {results.isError && <p role="alert" className="text-xs text-destructive">Could not download the results. {results.error.message}</p>}
    </div>
  )
}

export function DeleteExperimentDialog({ experiment, onClose, onDeleted }: {
  experiment: Experiment
  onClose: () => void
  onDeleted: () => void
}) {
  const [typedName, setTypedName] = useState('')
  const impact = useQuery({
    queryKey: ['deletion-impact', experiment.id],
    queryFn: () => experimentsApi.getDeletionImpact(experiment.id),
    // Never confirm against numbers from an earlier visit.
    gcTime: 0,
  })
  const deleteMutation = useMutation({
    mutationFn: () => experimentsApi.remove(experiment.id),
    onSuccess: onDeleted,
  })
  const hasHistory = !!impact.data && (impact.data.run_count > 0 || impact.data.result_count > 0)
  const confirmed = !!impact.data && (!hasHistory || typedName.trim() === experiment.name.trim())

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !deleteMutation.isPending) onClose() }}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <form className="contents" onSubmit={(event) => {
          event.preventDefault()
          if (confirmed && !deleteMutation.isPending) deleteMutation.mutate()
        }}>
          <DialogHeader>
            <DialogTitle>Delete this experiment permanently?</DialogTitle>
            <DialogDescription className="break-words">
              “{experiment.name}” can’t be recovered afterwards.
            </DialogDescription>
          </DialogHeader>
          {impact.isPending && <p role="status" className="text-sm text-muted-foreground">Checking what will be deleted…</p>}
          {impact.isError && <p role="alert" className="text-sm text-destructive">Could not check what will be deleted. {impact.error.message}</p>}
          {impact.data && (
            <>
              <p className="text-sm">{lossSummary(impact.data)}</p>
              <p className="text-sm text-muted-foreground">Datasets, skills, personas, knowledge and connections it used are kept.</p>
              <KeepACopy experiment={experiment} hasResults={impact.data.result_count > 0} />
              {hasHistory && (
                <label className="space-y-1.5 text-sm">
                  <span>Type <strong className="break-words">{experiment.name}</strong> to confirm</span>
                  <Input value={typedName} autoComplete="off" onChange={(event) => setTypedName(event.target.value)} />
                </label>
              )}
            </>
          )}
          {deleteMutation.isError && <p role="alert" className="text-sm text-destructive">Could not delete this experiment. {deleteMutation.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={deleteMutation.isPending} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="destructive" disabled={!confirmed || deleteMutation.isPending}>
              {deleteMutation.isPending ? 'Deleting…' : 'Delete permanently'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
