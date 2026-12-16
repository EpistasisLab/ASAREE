import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Plug, Trash2, X } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { nodeAccent } from '@/lib/nodeAccent'
import { cardAccent } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { mcpServersApi } from '@/api/client'
import { selectableMcpServers } from './bindableFields'
import { ConnectMcpServerDialog } from './ConnectMcpServerDialog'
import { descriptionForServer, presetForServer } from './mcpServerCatalog'
import type { McpServer } from '@/types/mcpServers'

// The second level of the "Add Tool" drill-down: AddNodePanel's "MCP
// Servers" entry swaps this panel in, and picking a server here creates a
// node already bound to it (see mcpServerCatalog's nodeDataForServer). That
// ordering is the whole point -- choosing the server is how you add the
// node, rather than adding a blank node and then hunting for the server in
// a dropdown inside its inspector.
//
// The list is GET /mcp-servers, minus whatever selectableMcpServers hides,
// so a server the deployment registers (or a researcher registers for
// themselves) shows up here without a frontend change.
//
// Pinned above that list, always, is the MCP Client Tool row: it isn't one of
// the registered servers, it's how you add one that isn't here yet (a stdio
// subprocess or a streamable-HTTP endpoint). Pinned rather than sorted into
// the list because it's the answer to "none of these is what I want" -- which
// is exactly when a user has stopped reading the list -- and it stays put when
// the search box filters everything else away.
//
// Like the skill and knowledge browsers, this is also where a server you added
// is deleted. Built-in servers belong to the deployment, so they carry a badge
// instead of a control the API would refuse.
export function McpServerBrowserPanel({
  onPick,
  onConnect,
  onBack,
  onClose,
  revealHiddenServers = false,
}: {
  onPick: (server: McpServer) => void
  // Fires with a server the user just registered through the connect dialog,
  // so the caller can place an MCP Client Tool node for it. Separate from
  // onPick because the node type differs -- see MCP_CLIENT_TOOL_NODE_TYPE.
  onConnect: (server: McpServer) => void
  onBack: () => void
  onClose: () => void
  // True when the canvas that opened this panel already wires one of the
  // hidden system servers -- see bindableFields' revealsHiddenMcpServers.
  revealHiddenServers?: boolean
}) {
  const [query, setQuery] = useState('')
  const [connectOpen, setConnectOpen] = useState(false)
  // Which row is showing its inline confirmation; see SkillBrowserPanel.
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const serversQuery = useQuery({ queryKey: ['mcp-servers'], queryFn: () => mcpServersApi.list() })
  const deleteMutation = useMutation({
    mutationFn: (id: string) => mcpServersApi.remove(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['mcp-servers'] }),
    onSettled: () => setConfirmingDeleteId(null),
  })
  const servers = selectableMcpServers(serversQuery.data ?? [], undefined, revealHiddenServers)
  const term = query.trim().toLowerCase()
  const filtered = servers.filter(
    (s) => s.name.toLowerCase().includes(term) || presetForServer(s).label.toLowerCase().includes(term),
  )

  return (
    <div className="flex min-h-0 min-w-0 w-full shrink-0 flex-col gap-3 overflow-hidden border-l p-4">
      <div className="flex shrink-0 items-center justify-between">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button variant="ghost" size="icon-sm" aria-label="Back" onClick={onBack}>
            <ArrowLeft className="size-4" />
          </Button>
          <p className="truncate text-sm font-semibold">MCP Servers</p>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>
      <Input className="shrink-0" autoFocus placeholder="Search servers…" value={query} onChange={(e) => setQuery(e.target.value)} />

      {/* Outside the loading/error/empty branches below on purpose: connecting
          a server is exactly what you want to do when the list failed to load
          or has nothing in it. */}
      <Card style={cardAccent(nodeAccent('mcp_client_tool'))} className="shrink-0 gap-0 p-0">
        <button
          type="button"
          onClick={() => setConnectOpen(true)}
          className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted"
        >
          <Plug className="mt-0.5 size-4 shrink-0 text-[color:var(--card-accent,var(--primary))]" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">MCP Client Tool</p>
            <p className="text-xs text-muted-foreground">
              Connect your own server -- a local stdio command, or a remote streamable HTTP endpoint
            </p>
          </div>
        </button>
      </Card>

      <ConnectMcpServerDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        onConnected={(server) => {
          setConnectOpen(false)
          onConnect(server)
        }}
      />

      {serversQuery.isLoading ? (
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : serversQuery.isError ? (
        <p className="py-4 text-center text-sm text-destructive">Could not load MCP servers.</p>
      ) : filtered.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {servers.length === 0 ? 'No MCP servers available.' : 'No matching servers.'}
        </p>
      ) : (
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-1">
          {filtered.map((server) => {
            const preset = presetForServer(server)
            const toolCount = server.capabilities?.tools?.length ?? 0
            return (
              <Card key={server.id} style={cardAccent(nodeAccent('mcp_tool'))} className="gap-0 px-3 py-2.5 transition-colors hover:bg-muted">
                {confirmingDeleteId === server.id ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      Delete <span className="font-mono break-words">{server.name}</span>? Its connection and saved credentials are
                      removed. Servers used by an experiment cannot be deleted.
                    </p>
                    <div className="flex items-center gap-1.5">
                      <Button variant="destructive" size="sm" disabled={deleteMutation.isPending} onClick={() => deleteMutation.mutate(server.id)}>
                        {deleteMutation.isPending ? 'Deleting…' : 'Delete'}
                      </Button>
                      <Button variant="ghost" size="sm" disabled={deleteMutation.isPending} onClick={() => setConfirmingDeleteId(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      onClick={() => onPick(server)}
                      className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left text-sm"
                    >
                      <preset.icon className="mt-0.5 size-4 shrink-0 text-[color:var(--card-accent,var(--primary))]" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium" title={preset.label}>{preset.label}</p>
                        <p className="truncate text-xs text-muted-foreground" title={descriptionForServer(server)}>
                          {descriptionForServer(server)}
                        </p>
                        {/* The registered id and tool count, monospaced -- the
                            precise, technical identity behind the friendly label,
                            so it's unambiguous which process is being wired in. */}
                        <p className="truncate font-mono text-[11px] text-muted-foreground/70">
                          {server.name} · {toolCount} {toolCount === 1 ? 'tool' : 'tools'}
                        </p>
                      </div>
                    </button>
                    {server.managed_by === 'built_in' ? (
                      <Badge variant="outline" className="shrink-0">Built-in</Badge>
                    ) : server.managed_by === 'knowledge' ? (
                      <Badge variant="outline" className="shrink-0" title="Delete it from OKF Bundles or OKF Documents">Knowledge</Badge>
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0"
                        aria-label={`Delete ${server.name}`}
                        onClick={() => { deleteMutation.reset(); setConfirmingDeleteId(server.id) }}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </div>
                )}
              </Card>
            )
          })}
        </div>
      )}

      {deleteMutation.isError && (
        <Alert variant="destructive" className="shrink-0">
          <AlertTitle>Couldn’t delete this MCP server</AlertTitle>
          <AlertDescription className="max-h-48 overflow-y-auto whitespace-pre-line break-words">
            {deleteMutation.error.message}
          </AlertDescription>
          <AlertAction>
            <Button variant="ghost" size="icon-sm" aria-label="Dismiss deletion error" onClick={() => deleteMutation.reset()}>
              <X className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}
    </div>
  )
}
