export interface PackageImport {
  id: string
  status: string
  sha256: string | null
  source_url?: string
  experiment_id: string | null
  configured_at: string | null
  created_at: string
  expires_at: string
  error: string | null
  progress: { phase?: string; bytes?: number; scanned?: number }
  preflight: {
    manifest?: {
      schema_version: number
      experiment_id: string
      publication: { id: string; version: number; published_at: string; name?: string }
      results_included: boolean
    }
    categories?: Record<string, number>
    unresolved_count?: number
    external_requirements?: number
    warnings?: string[]
    compatibility?: string[]
    diagnostics?: { kind: string; id: string; status: string; reason?: string }[]
    conflicts?: ImportResourceConflict[]
  }
}

export interface ImportResourceCandidate {
  id: string
  name: string
  contents_match: boolean | null
  metadata_differences?: string[]
  prompt_difference?: string | null
  reuse_reason: string | null
  fingerprint: string
}

export interface ImportResourceConflict {
  key: string
  kind: 'dataset' | 'skill' | 'persona' | 'knowledge' | 'mcp'
  source_id: string
  name: string
  proposed_name: string
  message: string
  candidates: ImportResourceCandidate[]
}

export interface ImportResourceChoice {
  kind: ImportResourceConflict['kind']
  source_id: string
  action: 'reuse' | 'rename'
  destination_id?: string
  fingerprint?: string
  name?: string
}

export interface PersonaImportComparison {
  existing: { name: string; description: string | null; filename: string | null }
  incoming: { name: string; description: string | null; filename: string | null }
  prompts_match: boolean
  rows: {
    existing: { number: number; text: string; no_final_newline: boolean } | null
    incoming: { number: number; text: string; no_final_newline: boolean } | null
    change: 'equal' | 'changed' | 'added' | 'removed'
  }[]
  truncated: boolean
  limits: { characters: number; lines: number }
}

export interface PackageFile {
  path: string
  sha256: string
  bytes: number
  provenance: string
  source_id: string
}

export interface ResourceImportComparison {
  kind: ImportResourceConflict['kind']
  name: string
  fields: { label: string; existing: unknown; incoming: unknown; match: boolean | null }[]
  files: {
    path: string
    status: 'equal' | 'added' | 'removed' | 'changed'
    existing: { bytes: number; sha256: string; text: boolean } | null
    incoming: { bytes: number; sha256: string; text: boolean } | null
    can_diff: boolean
  }[]
  text: PersonaImportComparison | null
  selected_path: string | null
  notices: string[]
}

export interface ImportReadiness {
  ready: boolean
  issues: { node_id?: string; resource_id?: string; message: string }[]
  mcp: { source_id: string; name: string; selected_id: string | null; required_tools?: string[]; candidates: { id: string; name: string }[] }[]
}
