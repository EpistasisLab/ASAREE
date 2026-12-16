import { useEffect, useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Check, Plus, Upload, X } from 'lucide-react'
import { personasApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { nodeAccent } from '@/lib/nodeAccent'
import { cardAccent, cn } from '@/lib/utils'
import type { PersonaNodeConfig } from '@/types/protocols'
import { PersonaLibraryDialog } from './PersonaLibraryDialog'
import { BASELINE_PERSONA_ID, PERSONA_LIBRARY } from './personaLibrary'
import { configForSavedPersona, usePersonaLibrary, type PersonaChoice } from './usePersonaLibrary'

const GROUPS: { kind: PersonaChoice['kind']; title: string; hint: string }[] = [
  { kind: 'persona', title: 'Personas', hint: 'Ready-made personalities. Use one as is, or add traits to it.' },
  { kind: 'trait', title: 'Traits', hint: 'Single characteristics. Select one, or several to build your own persona.' },
  { kind: 'saved', title: 'Saved', hint: 'Personas you created or uploaded.' },
]

// Tiles toggle a selection; one node is added only on confirm, with the
// selected prompts concatenated in click order. Baseline means "no persona",
// so it is exclusive with everything else.
export function PersonaBrowserPanel({ onPick, onBack, onClose }: {
  onPick: (config: PersonaNodeConfig) => void
  onBack: () => void
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const [managing, setManaging] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const uploadId = useId()
  const client = useQueryClient()
  const { query, choices, selectionConfig } = usePersonaLibrary()
  useEffect(() => {
    // A library deletion must also update the pending selection and its order.
    // Wait for library data so loading/errors don't discard saved selections.
    if (!query.data) return
    const available = new Set([...PERSONA_LIBRARY, ...query.data].map(entry => entry.id))
    setSelected(current => {
      const next = current.filter(id => available.has(id))
      return next.length === current.length ? current : next
    })
  }, [query.data])
  const upload = useMutation({
    mutationFn: personasApi.upload,
    onSuccess: () => client.invalidateQueries({ queryKey: ['personas'] }),
  })
  const term = search.trim().toLowerCase()
  const filtered = choices.filter(choice => `${choice.label} ${query.data?.find(persona => persona.id === choice.id)?.description ?? ''}`.toLowerCase().includes(term))

  function toggle(id: string) {
    setSelected(current => {
      if (id === BASELINE_PERSONA_ID) return current.includes(id) ? [] : [id]
      const rest = current.filter(entry => entry !== BASELINE_PERSONA_ID)
      return rest.includes(id) ? rest.filter(entry => entry !== id) : [...rest, id]
    })
  }

  const picked = selected.flatMap(id => {
    const choice = choices.find(entry => entry.id === id)
    return choice ? [choice] : []
  })
  const previewLabel = picked.map((choice, index) => picked.length > 1 ? `${index + 1}. ${choice.label}` : choice.label).join(' + ')
  const previewChars = picked.reduce((sum, choice) => sum + choice.prompt.length, 0)

  function confirm() {
    if (!picked.length || picked.length !== selected.length) return
    const only = selected.length === 1 ? query.data?.find(persona => persona.id === selected[0]) : undefined
    onPick(only ? configForSavedPersona(only) : selectionConfig(selected))
  }

  return <div className="flex min-h-0 min-w-0 w-full shrink-0 flex-col gap-3 overflow-hidden border-l p-4">
    <div className="flex shrink-0 items-center justify-between">
      <div className="flex min-w-0 items-center gap-1.5"><Button variant="ghost" size="icon-sm" aria-label="Back" onClick={onBack}><ArrowLeft className="size-4" /></Button><p className="truncate text-sm font-semibold">Personas</p></div>
      <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><X className="size-4" /></Button>
    </div>
    <div className="shrink-0 space-y-1.5 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm">
      <p className="font-medium">Build a persona</p>
      <p>Choose one persona or trait, or select several to combine. Everything you select becomes <strong>one</strong> Persona node.</p>
      <p className="text-xs text-muted-foreground">To compare personas in an experiment, add each one as its own node.</p>
    </div>
    <Input autoFocus placeholder="Search personas…" value={search} onChange={event => setSearch(event.target.value)} />
    <Button variant="outline" size="sm" onClick={() => setManaging(true)}><Plus className="size-3.5" />Create / manage personas</Button>
    <Button variant="outline" size="sm" disabled={upload.isPending} onClick={() => document.getElementById(uploadId)?.click()}><Upload className="size-3.5" />{upload.isPending ? 'Saving persona…' : 'Upload persona (.md)'}</Button>
    <input id={uploadId} aria-label="Upload persona (.md)" type="file" accept=".md" className="hidden" onChange={event => {
      const file = event.target.files?.[0]
      if (file) upload.mutate(file)
      event.target.value = ''
    }} />
    {upload.error && <p role="alert" className="text-xs text-destructive">{upload.error.message}</p>}
    {upload.isSuccess && <p role="status" className="text-xs text-muted-foreground">Saved to the library. Select it below to use it.</p>}
    {query.isLoading && <p className="text-xs text-muted-foreground">Loading saved personas…</p>}
    {query.isError && <p role="alert" className="text-xs text-destructive">Could not load saved personas. Built-in personas are still available.</p>}
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-1">
      {GROUPS.map(group => {
        const entries = filtered.filter(choice => choice.kind === group.kind)
        if (!entries.length) return null
        return <section key={group.kind} aria-label={group.title} className="space-y-1.5">
          <h3 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group.title}</h3>
          <p className="px-1 text-xs text-muted-foreground">{group.hint}</p>
          {entries.map(choice => {
            const saved = query.data?.find(persona => persona.id === choice.id)
            const order = selected.indexOf(choice.id)
            return <Card key={choice.id} style={cardAccent(nodeAccent('persona'))} className="gap-0 p-0">
              <button type="button" aria-pressed={order >= 0} onClick={() => toggle(choice.id)} className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted aria-pressed:bg-muted aria-pressed:ring-1 aria-pressed:ring-[color:var(--card-accent,var(--primary))]">
                {/* Visual only: the tile is the control and carries the pressed state. */}
                <span aria-hidden="true" className={cn('flex size-[1.1rem] shrink-0 self-center items-center justify-center rounded-[4px] border border-input', order >= 0 && 'border-primary bg-primary text-primary-foreground')}>{order >= 0 && <Check className="size-[0.825rem]" />}</span>
                <div className="min-w-0 flex-1"><p className="truncate font-medium">{choice.label}</p>{choice.id === BASELINE_PERSONA_ID
                  ? <p className="text-xs text-muted-foreground">No persona instructions. Can’t be combined.</p>
                  : <p className="truncate text-xs text-muted-foreground" title={saved?.description ?? undefined}>{saved?.description || 'Personality instructions'}</p>}<p className="truncate font-mono text-[11px] text-muted-foreground">{choice.prompt.length.toLocaleString()} chars{saved ? ` · revision ${saved.revision}` : ''}</p></div>
                {order >= 0 && selected.length > 1 && <Badge variant="secondary" className="font-mono tabular-nums" aria-label={`Selected ${order + 1}`}>{order + 1}</Badge>}
                {!saved && <Badge variant="outline">Built-in</Badge>}
              </button>
            </Card>
          })}
        </section>
      })}
      {!filtered.length && <p className="py-4 text-center text-sm text-muted-foreground">No matching personas.</p>}
    </div>
    <div className="shrink-0 space-y-2 border-t pt-3">
      <p className="max-h-24 overflow-y-auto text-xs break-words text-muted-foreground">
        {picked.length ? <>Your persona: <span className="font-medium text-foreground">{previewLabel}</span> <span className="font-mono">({previewChars.toLocaleString()} chars)</span></> : 'Nothing selected yet'}
      </p>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={!selected.length} onClick={() => setSelected([])}>Clear</Button>
        <Button size="sm" disabled={!picked.length || picked.length !== selected.length} onClick={confirm}>{picked.length > 1 ? `Combine ${picked.length} into one node` : 'Add persona node'}</Button>
      </div>
    </div>
    {managing && <PersonaLibraryDialog open onOpenChange={setManaging} onPick={persona => { toggle(persona.id); setManaging(false) }} />}
  </div>
}
