import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ImportResourceCandidate, ImportResourceChoice, ImportResourceConflict } from '@/types/packageImports'
import { PersonaImportComparison } from './PersonaImportComparison'

const labels = { dataset: 'Dataset', skill: 'Skill', persona: 'Persona', knowledge: 'Knowledge', mcp: 'MCP connection' }

export function ImportResourceConflicts({ importId, conflicts, busy, error, onContinue }: {
  importId?: string
  conflicts: ImportResourceConflict[]
  busy: boolean
  error: string | null
  onContinue: (choices: ImportResourceChoice[]) => void
}) {
  const [choices, setChoices] = useState<Record<string, ImportResourceChoice>>({})
  const [comparison, setComparison] = useState<{ conflict: ImportResourceConflict; candidate: ImportResourceCandidate } | null>(null)
  const ready = conflicts.every(conflict => {
    const choice = choices[conflict.key]
    return choice?.action === 'reuse' || (choice?.action === 'rename' && !!choice.name?.trim())
  })
  return <section aria-label="Resolve duplicate resources" className="space-y-3">
    <p className="text-sm text-muted-foreground">Choose an existing resource or give the incoming resource a new name. Existing resources will be kept.</p>
    <div className="max-h-[45vh] space-y-3 overflow-y-auto pr-1">
      {conflicts.map(conflict => {
        const choice = choices[conflict.key]
        const base = { kind: conflict.kind, source_id: conflict.source_id }
        const matching = conflict.kind === 'persona' ? 'Prompt text matches the incoming persona.' : 'Contents match the incoming resource.'
        const differing = conflict.kind === 'persona'
          ? 'Prompt text differs (including whitespace). Using this persona changes the imported experiment.'
          : 'Contents differ. Using this resource changes the imported experiment.'
        return <fieldset key={conflict.key} disabled={busy} className="space-y-3 rounded-md border border-border p-3">
          <legend className="px-1 text-sm font-medium">{labels[conflict.kind]}: {conflict.name}</legend>
          <p className="text-xs text-muted-foreground">{conflict.message}</p>
          {conflict.candidates.map(candidate => <div key={candidate.id} className="space-y-1">
            <label className="flex items-start gap-2 text-sm">
              <input type="radio" name={conflict.key} disabled={!!candidate.reuse_reason}
                checked={choice?.action === 'reuse' && choice.destination_id === candidate.id}
                onChange={() => setChoices(current => ({ ...current, [conflict.key]: {
                  ...base, action: 'reuse', destination_id: candidate.id, fingerprint: candidate.fingerprint,
                } }))} />
              <span>Use existing “{candidate.name}”{conflict.candidates.length > 1 && <span className="ml-1 font-mono text-xs">({candidate.id.slice(0, 8)})</span>}</span>
            </label>
            <p className="ml-5 text-xs text-muted-foreground">{candidate.reuse_reason ?? (candidate.contents_match === true
              ? matching : candidate.contents_match === false ? candidate.prompt_difference ?? differing
                : 'Contents could not be fully compared. Verify the resource before publication.')}</p>
            {candidate.contents_match === false && candidate.prompt_difference && <p className="ml-5 text-xs text-muted-foreground">
              Using this persona keeps the existing prompt exactly, including its whitespace.
            </p>}
            {!!candidate.metadata_differences?.length && <p className="ml-5 text-xs text-muted-foreground">
              Metadata differs: {candidate.metadata_differences.join(', ')}. Using existing keeps its metadata.
            </p>}
            {importId && conflict.kind === 'persona' && <Button size="xs" variant="ghost"
              aria-label={`View differences for ${conflict.name}`} onClick={() => setComparison({ conflict, candidate })}>
              View differences
            </Button>}
          </div>)}
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name={conflict.key} checked={choice?.action === 'rename'}
                onChange={() => setChoices(current => ({ ...current, [conflict.key]: {
                  ...base, action: 'rename', name: conflict.proposed_name === conflict.name ? '' : conflict.proposed_name,
                } }))} />
              Import with a new name
            </label>
            {choice?.action === 'rename' && <Input aria-label={`New name for ${conflict.name}`} value={choice.name ?? ''}
              maxLength={conflict.kind === 'skill' ? 64 : 255} disabled={busy}
              onChange={event => setChoices(current => ({ ...current, [conflict.key]: { ...choice, name: event.target.value } }))} />}
          </div>
        </fieldset>
      })}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button disabled={busy || !ready} onClick={() => onContinue(conflicts.map(conflict => choices[conflict.key]))}>
      {busy ? 'Checking choices…' : 'Continue import'}
    </Button>
    {importId && comparison && <PersonaImportComparison importId={importId} {...comparison} onClose={() => setComparison(null)} />}
  </section>
}
