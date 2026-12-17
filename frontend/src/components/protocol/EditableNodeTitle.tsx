import { useState } from 'react'
import { Input } from '@/components/ui/input'

// A node's rename mechanism: click the title in its Inspector header to edit
// it in place -- same click-to-rename pattern
// ProtocolCanvasPage.tsx's EditableExperimentName already uses for the
// experiment name, reused here instead of a second bespoke mechanism.
// Replaces the earlier double-click-the-label-on-the-canvas-card approach
// (removed entirely, not kept alongside this) -- a canvas card is small and
// mostly taken up by other content, so renaming from the Inspector's own
// title, which is always full-width and unambiguous, is the more
// discoverable of the two.
export function EditableNodeTitle({
  label,
  placeholder,
  onCommit,
}: {
  label: string
  placeholder: string
  onCommit: (label: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(label)
  // What Escape, or clearing the field, goes back to.
  const [original, setOriginal] = useState(label)

  // Reported on every keystroke, not on blur: the inspector shows its
  // Save button only once there is an edit, so a rename has to count as typed.
  function rename(next: string) {
    setValue(next)
    onCommit(next.trim() || original)
  }

  if (editing) {
    return (
      <Input
        autoFocus
        value={value}
        onChange={(e) => rename(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') setEditing(false)
          if (e.key === 'Escape') {
            // Ends the rename only; the inspector would otherwise close too.
            e.stopPropagation()
            onCommit(original)
            setEditing(false)
          }
        }}
        className="h-8 w-56 text-lg font-semibold"
      />
    )
  }

  return (
    <button
      type="button"
      onClick={() => {
        setValue(label)
        setOriginal(label)
        setEditing(true)
      }}
      title="Click to rename"
      className="-ml-1.5 cursor-pointer rounded-md px-1.5 py-0.5 text-lg font-semibold hover:bg-muted"
    >
      {label || placeholder}
    </button>
  )
}
