import { useState } from 'react'
import type { PersonaImportComparison } from '@/types/packageImports'

function lineText(text: string, whitespace: boolean, noFinalNewline: boolean) {
  if (!whitespace) return text.replace(/(?:\r\n|\r|\n)$/, '')
  const visible = text.replace(/[ \t\r\n]/g, char => ({ ' ': '·', '\t': '⇥', '\r': '␍', '\n': '↵' })[char] ?? char)
  return noFinalNewline ? `${visible}∅` : visible
}

export function ImportTextDiff({ comparison, persona = false }: { comparison: PersonaImportComparison; persona?: boolean }) {
  const [whitespace, setWhitespace] = useState(false)
  function cell(line: PersonaImportComparison['rows'][number]['existing'], side: 'existing' | 'incoming', changed: boolean) {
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
  return <div className="flex min-h-0 flex-1 flex-col gap-2">
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={whitespace} onChange={event => setWhitespace(event.target.checked)} />Show whitespace
    </label>
    <p className="text-xs text-muted-foreground">− removed from existing · + added by incoming · highlighted pairs are changed lines.</p>
    {whitespace && <p className="font-mono text-xs text-muted-foreground">· space · ⇥ tab · ␍ CR · ↵ LF · ∅ no final newline</p>}
    {comparison.truncated && <p role="status" className="text-sm text-chart-4">
      Large text: this preview shows up to {comparison.limits.lines.toLocaleString()} lines or {comparison.limits.characters.toLocaleString()} characters per side. Differences beyond the preview may be omitted.
    </p>}
    {comparison.prompts_match && <p className="text-sm">{persona ? 'Prompt text' : 'Text'} matches exactly.</p>}
    <div className="min-h-0 flex-1 overflow-auto rounded-md border" role="region" aria-label={persona ? 'Persona prompt differences' : 'File text differences'} tabIndex={0}>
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
      {!comparison.rows.length && <p className="p-3 text-sm">Both {persona ? 'prompts' : 'files'} are empty.</p>}
    </div>
  </div>
}
