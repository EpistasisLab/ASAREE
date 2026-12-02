import { useEffect, useId, useState } from 'react'
import { CheckCircle2 } from 'lucide-react'
import { packageImportsApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ImportResourceCandidate, ImportResourceChoice, ImportResourceConflict } from '@/types/packageImports'
import { PersonaImportComparison } from './PersonaImportComparison'
import { ResourceImportComparison } from './ResourceImportComparison'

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
  const fieldId = useId()
  const [nameRetry, setNameRetry] = useState(0)
  const [nameCheck, setNameCheck] = useState<{ key: string; errors: Record<string, string>; failure?: string }>()
  const checkKey = JSON.stringify({ choices, error, nameRetry })
  const needsCheck = !!importId && Object.values(choices).some(choice => choice.action === 'rename' && !!choice.name?.trim())
  const checkingNames = needsCheck && nameCheck?.key !== checkKey
  const nameErrors = nameCheck?.key === checkKey ? nameCheck.errors : {}
  const checkFailure = nameCheck?.key === checkKey ? nameCheck.failure : undefined
  function choose(key: string, choice: ImportResourceChoice) {
    setChoices(current => ({ ...current, [key]: choice }))
    setNameCheck(undefined)
  }
  useEffect(() => {
    if (!importId || !needsCheck || busy) return
    const controller = new AbortController()
    let cancelled = false
    const timer = setTimeout(() => {
      void packageImportsApi.validateResourceNames(importId, Object.values(choices), controller.signal)
        .then(result => { if (!cancelled) setNameCheck({ key: checkKey, errors: result.errors }) })
        .catch(failure => {
          if (!cancelled) setNameCheck({ key: checkKey, errors: {},
            failure: failure instanceof Error ? failure.message : 'Could not check name availability.' })
        })
    }, 350)
    return () => { cancelled = true; controller.abort(); clearTimeout(timer) }
  }, [importId, needsCheck, checkKey, choices, busy])
  const ready = conflicts.every(conflict => {
    const choice = choices[conflict.key]
    return choice?.action === 'reuse' || (choice?.action === 'rename' && !!choice.name?.trim()
      && !checkingNames && !checkFailure && !nameErrors[conflict.key])
  })
  return <section aria-label="Resolve duplicate resources" className="space-y-3">
    <p className="text-sm text-muted-foreground">Choose an existing resource or give the incoming resource a new name. Existing resources will be kept.</p>
    <div className="max-h-[45vh] space-y-3 overflow-y-auto pr-1">
      {conflicts.map(conflict => {
        const choice = choices[conflict.key]
        const base = { kind: conflict.kind, source_id: conflict.source_id }
        const differing = conflict.kind === 'persona'
          ? 'Prompt text differs (including whitespace). Using this persona changes the imported experiment.'
          : 'Contents differ. Using this resource changes the imported experiment.'
        return <fieldset key={conflict.key} disabled={busy} className="space-y-3 rounded-md border border-border p-3">
          <legend className="px-1 text-sm font-medium">{labels[conflict.kind]}: {conflict.name}</legend>
          <p className="text-xs text-muted-foreground">{conflict.message}</p>
          {conflict.candidates.map(candidate => {
            const metadataDiffers = !!candidate.metadata_differences?.length
            const exact = candidate.contents_match === true && !metadataDiffers && !candidate.reuse_reason && conflict.kind !== 'mcp'
            const matching = conflict.kind === 'persona' ? metadataDiffers ? 'Prompt matches exactly.' : 'Prompt and metadata match exactly.'
              : conflict.kind === 'dataset' ? 'Data, target and pinned inputs match.' : 'Contents match.'
            const compareLabel = conflict.kind === 'persona' && candidate.contents_match === true ? 'Compare metadata'
              : conflict.kind === 'dataset' ? 'Compare inputs' : conflict.kind === 'mcp' ? 'Compare requirements'
                : candidate.contents_match === null ? 'Compare details' : 'View differences'
            return <div key={candidate.id} className="space-y-1">
            <label className="flex items-start gap-2 text-sm">
              <input type="radio" name={conflict.key} disabled={!!candidate.reuse_reason}
                checked={choice?.action === 'reuse' && choice.destination_id === candidate.id}
                onChange={() => choose(conflict.key, {
                  ...base, action: 'reuse', destination_id: candidate.id, fingerprint: candidate.fingerprint,
                })} />
              <span>Use existing “{candidate.name}”{conflict.candidates.length > 1 && <span className="ml-1 font-mono text-xs">({candidate.id.slice(0, 8)})</span>}</span>
            </label>
            <p className={`ml-5 flex items-center gap-1 text-xs ${candidate.contents_match === true && !candidate.reuse_reason && conflict.kind !== 'mcp' ? 'text-chart-3' : 'text-muted-foreground'}`}>
              {candidate.contents_match === true && !candidate.reuse_reason && conflict.kind !== 'mcp' && <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />}
              {candidate.reuse_reason ?? (conflict.kind === 'mcp' ? 'Compare service and tool requirements; credentials are not included.' : candidate.contents_match === true
              ? matching : candidate.contents_match === false ? candidate.prompt_difference ?? differing
                : 'Contents could not be fully compared. Verify the resource before publication.')}</p>
            {candidate.contents_match === false && candidate.prompt_difference && <p className="ml-5 text-xs text-muted-foreground">
              Using this persona keeps the existing prompt exactly, including its whitespace.
            </p>}
            {!!candidate.metadata_differences?.length && <p className="ml-5 text-xs text-muted-foreground">
              Metadata differs: {candidate.metadata_differences.join(', ')}. Using existing keeps its metadata.
            </p>}
            {importId && !exact && <Button size="xs" variant="ghost"
              aria-label={`${compareLabel} for ${conflict.name}`} onClick={() => setComparison({ conflict, candidate })}>
              {compareLabel}
            </Button>}
          </div>})}
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name={conflict.key} checked={choice?.action === 'rename'}
                onChange={() => choose(conflict.key, {
                  ...base, action: 'rename', name: conflict.proposed_name === conflict.name ? '' : conflict.proposed_name,
                })} />
              Import with a new name
            </label>
            {choice?.action === 'rename' && <><Input aria-label={`New name for ${conflict.name}`} value={choice.name ?? ''}
              maxLength={conflict.kind === 'skill' ? 64 : 255} disabled={busy}
              aria-invalid={!!nameErrors[conflict.key]} aria-describedby={`${fieldId}-${conflict.key}`}
              onChange={event => choose(conflict.key, { ...choice, name: event.target.value })} />
              <p id={`${fieldId}-${conflict.key}`} role={nameErrors[conflict.key] ? 'alert' : undefined}
                className={`text-xs ${nameErrors[conflict.key] ? 'text-destructive' : 'text-muted-foreground'}`}>
                {nameErrors[conflict.key] || (checkingNames ? 'Checking name availability…'
                  : needsCheck && !checkFailure && nameCheck?.key === checkKey && choice.name?.trim() ? 'Name is available.' : '')}
              </p></>}
          </div>
        </fieldset>
      })}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {checkFailure && <div><p role="alert" className="text-sm text-destructive">Could not check names: {checkFailure}</p>
      <Button variant="outline" disabled={busy} onClick={() => setNameRetry(value => value + 1)}>Retry name check</Button></div>}
    <Button disabled={busy || !ready} onClick={() => onContinue(conflicts.map(conflict => choices[conflict.key]))}>
      {busy ? 'Checking choices…' : 'Continue import'}
    </Button>
    {importId && comparison && (comparison.conflict.kind === 'persona'
      ? <PersonaImportComparison importId={importId} {...comparison} metadataOnly={comparison.candidate.contents_match === true} onClose={() => setComparison(null)} />
      : <ResourceImportComparison importId={importId} {...comparison} onClose={() => setComparison(null)} />)}
  </section>
}
