import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

// The one prompt for leaving an editor with unsaved edits. Going back to the
// editor is the corner X or Escape.
export function UnsavedChangesDialog({ open, subject = 'node', canSave = true, saveLabel = 'Save & Close', onKeepEditing, onDiscard, onSave }: {
  open: boolean
  subject?: 'node' | 'factor'
  // False while the draft is invalid: it can only be fixed or discarded.
  canSave?: boolean
  // "Save & Continue" when the user was on the way to something else.
  saveLabel?: string
  onKeepEditing: () => void
  onDiscard: () => void
  onSave: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onKeepEditing()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Save your changes?</DialogTitle>
          <DialogDescription>
            You have unsaved changes to this {subject}.
            {!canSave && ' They can’t be saved as they are: go back to fix them, or discard them.'}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="destructive" onClick={onDiscard}>Discard changes</Button>
          <Button disabled={!canSave} onClick={onSave}>{saveLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
