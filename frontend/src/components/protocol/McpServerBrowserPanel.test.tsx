import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, mcpServersApi } from '@/api/client'
import type { McpServer } from '@/types/mcpServers'
import { McpServerBrowserPanel } from './McpServerBrowserPanel'

vi.mock('./ConnectMcpServerDialog', () => ({ ConnectMcpServerDialog: () => null }))
afterEach(() => vi.restoreAllMocks())

function setup() {
  const servers = ([['pubmed', 'user'], ['scikit-learn-mcp', 'built_in'], ['okf-doc-notes', 'knowledge']] as const)
    .map(([name, managed_by]) => ({ id: name, name, managed_by, capabilities: { tools: [] } } as unknown as McpServer))
  vi.spyOn(mcpServersApi, 'list').mockImplementation(async () => [...servers])
  const remove = vi.spyOn(mcpServersApi, 'remove').mockImplementation(async (id) => {
    servers.splice(servers.findIndex((server) => server.id === id), 1)
  })
  const onPick = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}>
    <McpServerBrowserPanel onPick={onPick} onConnect={vi.fn()} onBack={vi.fn()} onClose={vi.fn()} />
  </QueryClientProvider>)
  return { user: userEvent.setup(), remove, onPick }
}

it('offers deletion only for servers the user added', async () => {
  const { user, remove, onPick } = setup()
  expect(await screen.findByText('Built-in')).toBeInTheDocument()
  expect(screen.getByText('Knowledge')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: /^Delete / })).toHaveLength(1)

  await user.click(screen.getByRole('button', { name: 'Delete pubmed' }))
  expect(remove).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(screen.queryByText('pubmed')).not.toBeInTheDocument())
  expect(remove).toHaveBeenCalledExactlyOnceWith('pubmed')
  expect(onPick).not.toHaveBeenCalled()
})

it('names the experiments that still use a server', async () => {
  const { user, remove } = setup()
  remove.mockRejectedValue(new ApiError(409, 'This MCP server can’t be deleted while it’s in use.\n\nUsed by:\n• Study: canvas'))
  await user.click(await screen.findByRole('button', { name: 'Delete pubmed' }))
  await user.click(screen.getByRole('button', { name: 'Delete' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Study: canvas')
  expect(screen.getByRole('button', { name: 'Delete pubmed' })).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Dismiss deletion error' }))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
})
