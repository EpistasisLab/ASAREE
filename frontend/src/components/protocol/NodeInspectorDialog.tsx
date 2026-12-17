import { useEffect, useState, type ReactNode } from 'react'
import { Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { cardAccent, cn, HUD_ACCENT_RING_CLASSNAME } from '@/lib/utils'
import { NodeInspectorResourceIssues } from './NodeResourceIssues'
import { useNodeInspectorSession } from './nodeInspectorSession'
import { UnsavedChangesDialog } from './UnsavedChangesDialog'

// Midpoint of the slider's own 20-100 range -- a visible, legible starting
// point that still shows the transparency effect is there, rather than
// opening fully opaque (indistinguishable from "no feature") or at the 20
// floor (harder to read by default). Only ever used the very first time a
// user opens ANY inspector, before anything's been stored yet.
const DEFAULT_OPACITY = 60

// One shared key across every inspector instance/node type -- "remember my
// last transparency setting" means one global last-used value, not a
// separately-remembered one per node type.
const OPACITY_STORAGE_KEY = 'asaree:node-inspector-opacity'

function readStoredOpacity(): number {
  const raw = typeof window !== 'undefined' ? window.localStorage.getItem(OPACITY_STORAGE_KEY) : null
  const parsed = raw !== null ? Number(raw) : NaN
  return Number.isFinite(parsed) ? parsed : DEFAULT_OPACITY
}

// A node inspector is a large, FIXED-size floating frame -- deliberately not a
// box that grows/shrinks to fit whichever of its Parameters/Settings tabs is
// active. The frame never resizes on tab switch; only the panels inside it
// scroll independently. Sized in viewport units since this Popup is
// `position: fixed` (see dialog.tsx): a constant ~2rem margin on every side,
// applied identically regardless of node type or which tab/field count is
// showing.
//
// Shared by every node inspector (Agent/CriticGate/McpTool/Memory/Llm/
// ReasonActPattern/SingleAgentBaselinePattern) so switching between node
// types -- or between an inspector's own tabs -- never changes the dialog's
// footprint. Don't tune this per inspector; adjust it once here.
export const NODE_INSPECTOR_CONTENT_CLASSNAME =
  'flex h-[calc(100dvh-4rem)] w-[calc(100vw-4rem)] max-w-[calc(100vw-4rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100vw-4rem)]'

/** Shared fixed-frame shell for node inspectors: a non-scrolling header row
 * up top (icon/title, a transparency slider, Delete/Close) and a
 * `flex-1 overflow-y-auto` body below it that absorbs all of a tab's or a
 * field set's overflow -- the outer frame itself never grows, shrinks, or
 * scrolls as a whole. This is the layout half of the fixed-frame contract
 * described on `NODE_INSPECTOR_CONTENT_CLASSNAME` above; that constant is
 * exported separately in case a future inspector needs the sizing without
 * this exact two-slot structure.
 *
 * Glows/rings/corner-brackets in the caller's own `accent` (same mechanism
 * `Card` uses via `--card-accent`, see lib/utils.ts's `cardAccent()`) --
 * `DialogContent`'s default styling (plain `bg-popover`, neutral
 * `ring-foreground/10`) is otherwise the one HUD-themed surface in the app
 * that never got the treatment every Card/Button already has.
 *
 * Delete/Close and the transparency slider are centralized here rather than
 * duplicated in each of the 7 inspector components -- their markup was
 * already byte-for-byte identical across every one of them. `onDelete` is
 * optional: the two execution-pattern inspectors (ReasonAct/
 * SingleAgentBaseline) have no Delete button at all, by deliberate design
 * (an agent's execution pattern must never go to zero -- see those nodes'
 * own comments), so omitting it just renders Close alone.
 *
 * On the canvas, edits are a draft (see nodeInspectorSession.ts), and this
 * shell owns everything about ending it: the Save/Cancel footer, the discard
 * prompt, and the `missingFields` warning. Inspectors only report edits. Used
 * without a session (Manage metrics), it is just the frame. */
export function NodeInspectorDialog({
  open,
  onOpenChange,
  accent,
  title,
  onDelete,
  onClose,
  bodyClassName,
  missingFields = [],
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  accent: string
  title: ReactNode
  onDelete?: () => void
  onClose: () => void
  bodyClassName?: string
  // Required fields still empty. They never block saving or closing -- a node
  // may be finished later -- but the user is told before leaving it that way.
  missingFields?: string[]
  children: ReactNode
}) {
  const session = useNodeInspectorSession()
  const [prompt, setPrompt] = useState<'discard' | 'incomplete-close' | 'incomplete-save' | null>(null)
  // Persisted across every inspector (all node types share one
  // localStorage key, see OPACITY_STORAGE_KEY) -- re-read on every open
  // rather than a one-time useState initializer, since the same Dialog
  // instance is reused as `open` toggles between different nodes and
  // another inspector may have changed the stored value in between.
  const [opacity, setOpacityState] = useState(readStoredOpacity)
  useEffect(() => {
    if (open) setOpacityState(readStoredOpacity())
  }, [open])

  function setOpacity(value: number) {
    setOpacityState(value)
    window.localStorage.setItem(OPACITY_STORAGE_KEY, String(value))
  }

  const saving = session?.saving ?? false
  const incomplete = missingFields.length > 0

  function requestClose() {
    if (saving) return
    if (session?.dirty) setPrompt('discard')
    else if (incomplete) setPrompt('incomplete-close')
    else onClose()
  }
  function discardAndClose() {
    setPrompt(null)
    session?.discard()
    onClose()
  }
  function requestSave() {
    if (incomplete) setPrompt('incomplete-save')
    else void session?.save()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next || !session ? onOpenChange(next) : requestClose())}>
      <DialogContent
        showCloseButton={false}
        style={{
          ...cardAccent(accent),
          backgroundColor: `color-mix(in oklch, var(--popover) ${opacity}%, transparent)`,
        }}
        className={cn(NODE_INSPECTOR_CONTENT_CLASSNAME, HUD_ACCENT_RING_CLASSNAME)}
      >
        <div className="flex shrink-0 items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2" inert={saving}>{title}</div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <Label htmlFor="node-inspector-opacity" className="text-xs whitespace-nowrap text-muted-foreground">
                Transparency
              </Label>
              <Slider
                id="node-inspector-opacity"
                className="w-24"
                min={20}
                max={100}
                step={5}
                value={opacity}
                onValueChange={(value) => setOpacity(value as number)}
                aria-label="Dialog transparency"
              />
            </div>
            <div className="flex items-center gap-2 border-l pl-4">
              {onDelete && (
                <Button variant="ghost" size="icon" aria-label="Delete node" disabled={saving} onClick={onDelete}>
                  <Trash2 className="size-4" />
                </Button>
              )}
              <Button variant="outline" size="icon" aria-label="Close" disabled={saving} onClick={requestClose}>
                <X className="size-4" />
              </Button>
            </div>
          </div>
        </div>
        <div inert={saving} className={cn('min-h-0 flex-1 space-y-4 overflow-y-auto p-4', bodyClassName)}><NodeInspectorResourceIssues />{children}</div>
        {/* Nothing to save or cancel until something changes. */}
        {session && (session.dirty || saving) && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3">
            {session.error
              ? <p role="alert" className="mr-auto text-sm text-destructive">{session.error}</p>
              : <p role="status" className="mr-auto text-xs text-muted-foreground">{saving ? '' : 'Unsaved changes'}</p>}
            <Button variant="outline" disabled={saving} onClick={discardAndClose}>Cancel</Button>
            <Button disabled={saving} onClick={requestSave}>{saving ? 'Saving…' : 'Save'}</Button>
          </div>
        )}
        <UnsavedChangesDialog
          open={prompt === 'discard' || !!session?.pendingLeave}
          onKeepEditing={() => { setPrompt(null); session?.cancelLeave() }}
          onDiscard={() => {
            const next = session?.pendingLeave
            if (!next) return discardAndClose()
            session.cancelLeave()
            session.discard()
            next()
          }}
          saveLabel={session?.pendingLeave ? 'Save & Continue' : undefined}
          onSave={() => {
            const next = session?.pendingLeave
            if (!next) {
              setPrompt(null)
              return requestSave()
            }
            session.cancelLeave()
            void session.save(next)
          }}
        />
        <Dialog open={prompt === 'incomplete-close' || prompt === 'incomplete-save'} onOpenChange={(next) => !next && setPrompt(null)}>
          <DialogContent showCloseButton={false} className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Required fields are empty</DialogTitle>
              <DialogDescription>
                {missingFields.join(' and ')} {missingFields.length === 1 ? 'is' : 'are'} required for this node to run. You can{' '}
                {prompt === 'incomplete-save' ? 'save' : 'close'} and fill {missingFields.length === 1 ? 'it' : 'them'} in later, but the
                node will stay flagged until you do.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setPrompt(null)}>Go back</Button>
              <Button onClick={() => {
                const saveFirst = prompt === 'incomplete-save'
                setPrompt(null)
                if (saveFirst) void session?.save()
                else onClose()
              }}>{prompt === 'incomplete-save' ? 'Save anyway' : 'Close anyway'}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  )
}
