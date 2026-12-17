import { Button } from '@/components/ui/button'

// The footer of a full-frame editor: what is wrong or pending on the left,
// Cancel and Save on the right. Render it only while there is something to
// save, or `actions={false}` to show just the status.
export function EditorSaveBar({ saving, error, status = 'Unsaved changes', actions = true, disabled = false, saveLabel = 'Save', onCancel, onSave }: {
  saving: boolean
  error?: string | null
  status?: string
  actions?: boolean
  disabled?: boolean
  saveLabel?: string
  onCancel: () => void
  onSave: () => void
}) {
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3">
      {error
        ? <p role="alert" className="mr-auto text-sm text-destructive">{error}</p>
        : <p role="status" className="mr-auto text-xs text-muted-foreground">{saving ? '' : status}</p>}
      {actions && <>
        <Button variant="outline" disabled={saving} onClick={onCancel}>Cancel</Button>
        <Button disabled={saving || disabled} onClick={onSave}>{saving ? 'Saving…' : saveLabel}</Button>
      </>}
    </div>
  )
}
