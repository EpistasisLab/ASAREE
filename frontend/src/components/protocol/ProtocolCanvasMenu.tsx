import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import type { Edge, Node } from '@xyflow/react'
import { Archive, Download, Lock, LockOpen, MoreVertical, Pencil, Text } from 'lucide-react'
import { experimentsApi, protocolsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { applyExperimentRenameToProtocolCache, protocolForExperimentQueryKey, toPersistedGraph } from '@/lib/protocolGraph'
import { ExperimentPackageDownload } from './ExperimentPackageDownload'

// Every menu item that opens a follow-up surface renders it as a SEPARATE
// controlled Dialog (open/onOpenChange state), not nested inside
// DropdownMenuContent -- the dropdown closes itself on item click (same as
// AppHeader's own "+" menu opening CreateCredentialDialog this same way), so
// a Popover anchored to the (now-closed) menu item wouldn't have anywhere to
// anchor to.
function RenameDialog({
  open,
  onOpenChange,
  experimentId,
  currentName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  experimentId: string
  currentName: string
}) {
  const [name, setName] = useState(currentName)
  const queryClient = useQueryClient()

  const mutation = useMutation({
    mutationFn: () => experimentsApi.update(experimentId, { name }),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId] })
      queryClient.invalidateQueries({ queryKey: ['experiments'] })
      applyExperimentRenameToProtocolCache(queryClient, experimentId, updated.name)
      onOpenChange(false)
    },
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (next) setName(currentName)
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename experiment</DialogTitle>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="rename-experiment-name">Name</Label>
          <Input
            id="rename-experiment-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name.trim()) mutation.mutate()
            }}
          />
        </div>
        {mutation.isError && <p className="text-sm text-destructive">Could not rename this experiment.</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={!name.trim() || mutation.isPending}>
            {mutation.isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditDescriptionDialog({
  open,
  onOpenChange,
  experimentId,
  currentDescription,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  experimentId: string
  currentDescription: string | null
}) {
  const [description, setDescription] = useState(currentDescription ?? '')
  const queryClient = useQueryClient()

  const mutation = useMutation({
    mutationFn: () => experimentsApi.update(experimentId, { description: description.trim() || null }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId] })
      queryClient.invalidateQueries({ queryKey: ['experiments'] })
      onOpenChange(false)
    },
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (next) setDescription(currentDescription ?? '')
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit description</DialogTitle>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="edit-experiment-description">Description</Label>
          <Textarea
            id="edit-experiment-description"
            autoFocus
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        {mutation.isError && <p className="text-sm text-destructive">Could not save this description.</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// The canvas-level "⋮" menu, next to Run/+ -- acts on the EXPERIMENT for
// identity/lifecycle (rename/description/archive, matching this app's own
// "experiments instead of workflows" framing), and on the PROTOCOL's own
// published package for Download. Importing always creates a separate experiment from the
// global Create menu, so a canvas can never be changed by accident here.
// No Restore here: archived experiments open read-only without this menu, and
// ProtocolCanvasPage shows its own Restore button.
// Deliberately no Delete here (or anywhere in the GUI) -- Archive is the
// only lifecycle-destructive action end users get, so a misclick can't
// silently lose an experiment's runs/cells. DELETE /experiments/{id} still
// exists on the backend/SDK for scripted cleanup; experimentsApi.remove is
// intentionally unused by any GUI surface.
export function ProtocolCanvasMenu({
  protocolId,
  experimentId,
  nodes,
  edges,
  draftBusy = false,
}: {
  protocolId: string
  experimentId: string | null
  nodes: Node[]
  edges: Edge[]
  draftBusy?: boolean
}) {
  const [renameOpen, setRenameOpen] = useState(false)
  const [descriptionOpen, setDescriptionOpen] = useState(false)
  const [lockConfirmOpen, setLockConfirmOpen] = useState(false)
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const experimentQuery = useQuery({
    queryKey: ['experiments', experimentId],
    queryFn: () => experimentsApi.get(experimentId!),
    enabled: !!experimentId,
  })
  const experiment = experimentQuery.data

  async function saveLiveGraph() {
    const liveGraph = toPersistedGraph(nodes, edges)
    const current = await protocolsApi.get(protocolId)
    return JSON.stringify(current.graph) === JSON.stringify(liveGraph)
      ? current
      : protocolsApi.update(protocolId, { graph: liveGraph })
  }

  const archiveMutation = useMutation({
    mutationFn: async () => {
      // Edits still waiting on autosave would be rejected once archived.
      if (!experiment?.locked_at) await saveLiveGraph()
      return experimentsApi.update(experimentId!, { archived_at: new Date().toISOString() })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['experiments', experimentId] })
      queryClient.invalidateQueries({ queryKey: ['experiments'] })
      navigate('/experiments')
    },
  })
  const lockMutation = useMutation({
    mutationFn: async (lock: boolean) => {
      if (!lock) return { experiment: await experimentsApi.unlock(experimentId!), protocol: null }

      // The canvas autosave is intentionally debounced. Locking must capture
      // what is visibly on screen even when the user clicks it inside that
      // quiet window, so compare the live graph to the server draft, save it
      // if needed, then publish that exact draft as the lock's revision.
      let publishable = await saveLiveGraph()
      if (publishable.has_unpublished_changes) {
        publishable = await protocolsApi.publish(protocolId)
      }
      return { experiment: await experimentsApi.lock(experimentId!), protocol: publishable }
    },
    onSuccess: ({ experiment: updated, protocol }) => {
      queryClient.setQueryData(['experiments', experimentId], updated)
      if (protocol && experimentId) queryClient.setQueryData(protocolForExperimentQueryKey(experimentId), protocol)
      queryClient.invalidateQueries({ queryKey: ['experiments'] })
      setLockConfirmOpen(false)
    },
  })

  const isLocked = !!experiment?.locked_at

  // Keep the shared export controller mounted after the dropdown closes.
  const renderMenu = (download: () => void, busy: boolean) => (
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" aria-label="Experiment menu" />}>
          <MoreVertical className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={!experimentId} onClick={() => setRenameOpen(true)}>
            <Pencil className="size-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!experimentId} onClick={() => setDescriptionOpen(true)}>
            <Text className="size-4" />
            Edit description
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!experimentId || lockMutation.isPending} onClick={() => setLockConfirmOpen(true)}>
            {isLocked ? <LockOpen className="size-4" /> : <Lock className="size-4" />}
            {isLocked ? 'Unlock for editing…' : 'Lock experiment…'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!experimentId || archiveMutation.isPending}
            onClick={() => archiveMutation.mutate()}
          >
            <Archive className="size-4" />
            Archive
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onClick={download}>
            <Download className="size-4" />
            Download
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
  )

  return (
    <>
      {experimentId ? <ExperimentPackageDownload experimentId={experimentId} protocol={{ id: protocolId }}
        draftBusy={draftBusy} renderTrigger={renderMenu} /> : renderMenu(() => {}, true)}

      {experimentId && experiment && (
        <>
          <RenameDialog open={renameOpen} onOpenChange={setRenameOpen} experimentId={experimentId} currentName={experiment.name} />
          <EditDescriptionDialog
            open={descriptionOpen}
            onOpenChange={setDescriptionOpen}
            experimentId={experimentId}
            currentDescription={experiment.description}
          />
          <Dialog open={archiveMutation.isError} onOpenChange={(open) => { if (!open) archiveMutation.reset() }}>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>Could not archive this experiment</DialogTitle>
              </DialogHeader>
              <p role="alert" className="text-sm text-muted-foreground">{archiveMutation.error?.message}</p>
              <DialogFooter>
                <Button variant="outline" onClick={() => archiveMutation.reset()}>Close</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Dialog open={lockConfirmOpen} onOpenChange={setLockConfirmOpen}>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>{isLocked ? 'Unlock experiment for editing?' : 'Lock experiment?'}</DialogTitle>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">
                {isLocked
                  ? 'Canvas and design changes will be allowed again. Publishing a changed canvas or regenerating a changed design will make earlier runs obsolete.'
                  : 'This saves and publishes the current canvas, then records it with the design as the approved experiment. Only the replicate count can be changed while locked.'}
              </p>
              {lockMutation.isError && <p className="text-sm text-destructive">{lockMutation.error instanceof Error ? lockMutation.error.message : 'Could not update the experiment lock.'}</p>}
              <DialogFooter>
                <Button variant="outline" onClick={() => setLockConfirmOpen(false)}>Cancel</Button>
                <Button onClick={() => lockMutation.mutate(!isLocked)}>{lockMutation.isPending ? 'Saving…' : isLocked ? 'Unlock for editing' : 'Lock experiment'}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}
    </>
  )
}
