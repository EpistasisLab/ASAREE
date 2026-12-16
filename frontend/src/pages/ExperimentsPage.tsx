import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient, type Query } from '@tanstack/react-query'
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  Layers,
  MoreVertical,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AppHeader } from '@/components/AppHeader'
import { DeleteExperimentDialog } from '@/components/DeleteExperimentDialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatDate, formatRelative } from '@/lib/format'
import { cellsStatusAccent, factorCount } from '@/lib/experiment'
import { executionKeys } from '@/lib/executionQueries'
import { cardAccent } from '@/lib/utils'
import { experimentsApi } from '@/api/client'
import type { Experiment } from '@/types/experiments'
import type { ExecutionSummary } from '@/types/executionResults'

type SortKey = 'name' | 'design_type' | 'created_at'
type SortDir = 'asc' | 'desc'
type View = 'active' | 'archived'
type ProgressFilter = 'all' | 'none' | 'unscored' | 'partial' | 'scored'

const PROGRESS_LABELS: Record<ProgressFilter, string> = {
  all: 'All progress',
  none: 'No cells',
  unscored: 'Unscored',
  partial: 'Partially scored',
  scored: 'Fully scored',
}

function experimentProgress(summary: ExecutionSummary): ProgressFilter | undefined {
  if (!summary.ready || summary.total === undefined || summary.scored_count === undefined) return undefined
  if (summary.total === 0) return 'none'
  if (summary.scored_count === 0) return 'unscored'
  return summary.scored_count === summary.total ? 'scored' : 'partial'
}

const SORT_LABELS: Record<SortKey, string> = {
  created_at: 'Created',
  name: 'Name',
  design_type: 'Design',
}

function sortValue(experiment: Experiment, key: SortKey): string | number {
  if (key === 'created_at') return new Date(experiment.created_at).getTime()
  return experiment[key].toLowerCase()
}

const PAGE_SIZE = 9
const NOTICE_MS = 8000

// Both tabs share one query, so counts and cross-tab search matches stay in sync.
const LIST_QUERY_KEY = ['experiments', { includeArchived: true }]

function viewOf(experiment: Experiment): View {
  return experiment.archived_at === null ? 'active' : 'archived'
}

export function ExperimentsPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const view: View = searchParams.get('view') === 'archived' ? 'archived' : 'active'
  const { data, isLoading } = useQuery({
    queryKey: LIST_QUERY_KEY,
    queryFn: () => experimentsApi.list({ includeArchived: true }),
  })
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'created_at', dir: 'desc' })
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [designType, setDesignType] = useState('all')
  const [progress, setProgress] = useState<ProgressFilter>('all')
  // Reset paging here rather than in the tab handler so browser back/forward is covered too.
  const [pagedView, setPagedView] = useState(view)
  if (pagedView !== view) {
    setPagedView(view)
    setPage(1)
  }
  const setView = (next: View) => setSearchParams((prev) => {
    const params = new URLSearchParams(prev)
    if (next === 'archived') params.set('view', next)
    else params.delete('view')
    return params
  })

  // `undo` is the experiment as it was before the change, so Undo can put back its exact archived_at.
  const [notice, setNotice] = useState<{ message: string; undo?: Experiment } | null>(null)
  const [deleting, setDeleting] = useState<Experiment | null>(null)
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  const archiveMutation = useMutation({
    mutationFn: ({ experiment, archivedAt }: { experiment: Experiment; archivedAt: string | null; undo?: boolean }) =>
      experimentsApi.update(experiment.id, { archived_at: archivedAt }),
    onMutate: () => setNotice(null),
    onSuccess: (updated, { experiment, undo }) => {
      queryClient.setQueryData<Experiment[]>(LIST_QUERY_KEY, (prev) =>
        prev?.map((row) => row.id === updated.id ? updated : row))
      queryClient.setQueryData(['experiments', updated.id], updated)
      // Exact: archiving doesn't change the per-experiment summaries nested under this prefix.
      void queryClient.invalidateQueries({ queryKey: LIST_QUERY_KEY, exact: true })
      if (!undo) {
        setNotice({ message: `“${experiment.name}” ${updated.archived_at === null ? 'restored' : 'archived'}`, undo: experiment })
      }
    },
  })
  function handleDeleted(experiment: Experiment) {
    setDeleting(null)
    queryClient.setQueryData<Experiment[]>(LIST_QUERY_KEY, (prev) => prev?.filter((row) => row.id !== experiment.id))
    queryClient.removeQueries({ queryKey: ['experiments', experiment.id], type: 'inactive' })
    void queryClient.invalidateQueries({ queryKey: LIST_QUERY_KEY, exact: true })
    setNotice({ message: `“${experiment.name}” permanently deleted` })
  }

  const archivedCount = data?.filter((experiment) => viewOf(experiment) === 'archived').length ?? 0
  const viewCounts: Record<View, number> = { active: (data?.length ?? 0) - archivedCount, archived: archivedCount }
  const designTypes = useMemo(() => [...new Set(data?.map((experiment) => experiment.design_type))].sort(), [data])

  // Search and design matches across both tabs.
  const matching = useMemo(() => {
    if (!data) return data
    const query = search.trim().toLowerCase()
    const rows = data.filter((experiment) =>
      (designType === 'all' || experiment.design_type === designType) &&
      [experiment.name, experiment.description, experiment.id, experiment.design_type]
        .some((value) => value?.toLowerCase().includes(query)),
    )
    rows.sort((a, b) => {
      const av = sortValue(a, sort.key)
      const bv = sortValue(b, sort.key)
      const cmp = av < bv ? -1 : av > bv ? 1 : 0
      return sort.dir === 'asc' ? cmp : -cmp
    })
    return rows
  }, [data, sort, search, designType])
  const sorted = useMemo(() => matching?.filter((experiment) => viewOf(experiment) === view), [matching, view])
  const otherView: View = view === 'active' ? 'archived' : 'active'
  const otherViewLabel = otherView === 'active' ? 'Active' : 'Archived'
  // Progress is only known for summaries already fetched, so don't claim matches while filtering on it.
  const otherViewMatches = progress === 'all' ? (matching?.length ?? 0) - (sorted?.length ?? 0) : 0

  const unfilteredPage = Math.min(page, Math.max(1, Math.ceil((sorted?.length ?? 0) / PAGE_SIZE)))
  // A progress filter needs summaries across every matching page, not just visible tiles.
  const summaryExperiments = progress === 'all'
    ? sorted?.slice((unfilteredPage - 1) * PAGE_SIZE, unfilteredPage * PAGE_SIZE)
    : sorted

  // Only maintained summaries cross the list/detail navigation boundary.
  const summaryQueries = useQueries({
    queries: (summaryExperiments ?? []).map((experiment) => ({
      queryKey: executionKeys.summary(experiment.id, {}),
      queryFn: ({ signal }) => experimentsApi.getExecutionSummary(experiment.id, {}, signal),
      refetchInterval: (query: Query<ExecutionSummary>) => query.state.error && !query.state.data ? false : !query.state.data?.ready || query.state.data.refreshing || query.state.data.has_active ? 5000 : false,
    })),
  })
  const summaryByExperiment = new Map(
    (summaryExperiments ?? []).map((experiment, i) => [experiment.id, summaryQueries[i]?.data]),
  )
  const filtered = progress === 'all' ? sorted : sorted?.filter((experiment) => {
    const summary = summaryByExperiment.get(experiment.id)
    return summary !== undefined && experimentProgress(summary) === progress
  })
  const progressLoading = progress !== 'all' && summaryQueries.some((query) =>
    !query.isError && (!query.data || !query.data.ready),
  )
  const progressError = progress !== 'all' && summaryQueries.some((query) => query.isError)
  const totalPages = Math.max(1, Math.ceil((filtered?.length ?? 0) / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const paged = filtered?.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)
  const accentByExperiment = new Map(
    (paged ?? []).map((experiment) => {
      const summary = summaryByExperiment.get(experiment.id)
      return [experiment.id, cellsStatusAccent(summary?.total ?? 0, summary?.scored_count ?? 0)]
    }),
  )

  return (
    <div className="min-h-svh bg-muted/30">
      <AppHeader />

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-10">
        <div className="flex items-center gap-2.5">
          <FlaskConical className="size-6 text-primary" />
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Experiments</h1>
            <p className="text-sm text-muted-foreground">Factorial sweeps run against this workspace.</p>
          </div>
        </div>

        <Tabs value={view} onValueChange={(value) => setView(value as View)} className="gap-6">
          <TabsList aria-label="Experiment status">
            <TabsTrigger value="active" className="px-3">
              Active{' '}
              {data && <span className="font-mono text-xs text-muted-foreground">{viewCounts.active}</span>}
            </TabsTrigger>
            <TabsTrigger value="archived" className="px-3">
              <Archive className="size-3.5" />
              Archived{' '}
              {data && <span className="font-mono text-xs text-muted-foreground">{viewCounts.archived}</span>}
            </TabsTrigger>
          </TabsList>

          <TabsContent value={view} className="space-y-6">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative w-full sm:max-w-md">
                <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="search"
                  aria-label="Search experiments"
                  placeholder="Search by name, description, ID, or design…"
                  className="pl-9"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value)
                    setPage(1)
                  }}
                />
              </div>
              <Select value={designType} onValueChange={(value) => {
                if (value === null) return
                setDesignType(value)
                setPage(1)
              }}>
                <SelectTrigger aria-label="Filter by design type" className="w-44">
                  <SelectValue>{(value: string) => value === 'all' ? 'All designs' : value}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All designs</SelectItem>
                  {designTypes.map((type) => <SelectItem key={type} value={type}>{type}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={progress} onValueChange={(value) => {
                if (value === null || !(value in PROGRESS_LABELS)) return
                setProgress(value as ProgressFilter)
                setPage(1)
              }}>
                <SelectTrigger aria-label="Filter by progress" className="w-44">
                  <SelectValue>{(value: ProgressFilter) => PROGRESS_LABELS[value]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PROGRESS_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(search || designType !== 'all' || progress !== 'all') && (
                <Button variant="outline" size="sm" onClick={() => {
                  setSearch('')
                  setDesignType('all')
                  setProgress('all')
                  setPage(1)
                }}>Clear filters</Button>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                {isLoading || progressLoading ? 'Loading…' : `${filtered?.length ?? 0} experiment${filtered?.length === 1 ? '' : 's'}`}
              </p>
              <div className="flex items-center gap-2">
                {viewCounts[view] > 0 && (
                  <>
                    <span className="text-xs text-muted-foreground">Sort</span>
                    <Select
                      value={sort.key}
                      onValueChange={(value) => {
                        if (value === null) return
                        setSort((prev) => ({ ...prev, key: value as SortKey }))
                        setPage(1)
                      }}
                    >
                      <SelectTrigger size="sm" className="w-32">
                        <SelectValue>{(value: SortKey) => SORT_LABELS[value]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="created_at">Created</SelectItem>
                        <SelectItem value="name">Name</SelectItem>
                        <SelectItem value="design_type">Design</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      variant="outline"
                      size="icon-sm"
                      onClick={() => {
                        setSort((prev) => ({ ...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc' }))
                        setPage(1)
                      }}
                      aria-label={sort.dir === 'asc' ? 'Sort ascending' : 'Sort descending'}
                    >
                      {sort.dir === 'asc' ? <ArrowUp className="size-4" /> : <ArrowDown className="size-4" />}
                    </Button>
                  </>
                )}
              </div>
            </div>

            {progressError && (
              <p role="alert" className="text-sm text-destructive">Some progress could not be loaded. Results may be incomplete.</p>
            )}

            {archiveMutation.isError && (
              <p role="alert" className="text-sm text-destructive">
                Could not {archiveMutation.variables.archivedAt === null ? 'restore' : 'archive'} “{archiveMutation.variables.experiment.name}”. {archiveMutation.error.message}
              </p>
            )}

            {isLoading || progressLoading ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="h-36 w-full" />
                ))}
              </div>
            ) : viewCounts[view] === 0 ? (
              <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed py-16 text-center">
                {view === 'archived'
                  ? <Archive aria-hidden="true" className="size-8 text-muted-foreground/40" />
                  : <FlaskConical aria-hidden="true" className="size-8 text-muted-foreground/40" />}
                <p className="text-sm text-muted-foreground">
                  {view === 'archived' ? 'No archived experiments.' : viewCounts.archived > 0 ? 'All experiments are archived.' : 'No experiments yet.'}
                </p>
                {view === 'active' && viewCounts.archived > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setView('archived')}>View archived</Button>
                )}
              </div>
            ) : filtered?.length === 0 ? (
              <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed py-16 text-center">
                <Search aria-hidden="true" className="size-8 text-muted-foreground/40" />
                <p className="text-sm text-muted-foreground">{progressError ? 'Progress is unavailable for the remaining experiments.' : 'No experiments match your search or filters.'}</p>
                {otherViewMatches > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setView(otherView)}>
                    {otherViewMatches} match{otherViewMatches === 1 ? '' : 'es'} in {otherViewLabel}
                  </Button>
                )}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {(paged ?? []).map((experiment, i) => {
                    const factors = factorCount(experiment.design_spec)
                    const archived = viewOf(experiment) === 'archived'
                    const accent = accentByExperiment.get(experiment.id) ?? 'var(--primary)'
                    return (
                      <Card
                        key={experiment.id}
                        style={{ animationDelay: `${i * 40}ms`, ...cardAccent(accent) }}
                        className="animate-in fade-in slide-in-from-bottom-2 fill-mode-backwards cursor-pointer duration-300 transition-[transform,box-shadow] hover:scale-[1.02] hover:shadow-[0_0_32px_-8px_var(--card-accent,var(--primary))] active:scale-[0.99]"
                        onClick={() => navigate(`/experiments/${experiment.id}/protocol`)}
                      >
                        {/* Retrofuturist top accent strip, tinted by completion status */}
                        <div className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-[color:var(--card-accent,var(--primary))]/0 via-[color:var(--card-accent,var(--primary))] to-[color:var(--card-accent,var(--primary))]/0" />
                        {/* Faint watermark, purely decorative */}
                        <FlaskConical className="pointer-events-none absolute -right-3 -bottom-3 size-24 text-[color:var(--card-accent,var(--primary))]/[0.04]" />
                        {/* Hover shine sweep */}
                        <div className="pointer-events-none absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/[0.04] to-transparent transition-transform duration-700 ease-out group-hover/card:translate-x-full" />

                        <CardHeader className={archived ? 'opacity-70' : undefined}>
                          <div className="flex min-w-0 items-start justify-between gap-2">
                            <CardTitle className="min-w-0 flex-1 truncate" title={experiment.name}>{experiment.name}</CardTitle>
                            <div className="flex shrink-0 flex-col items-end gap-1">
                              <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
                                <Layers className="size-3" />
                                {experiment.design_type}
                              </Badge>
                              {factors !== null && (
                                <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
                                  <SlidersHorizontal className="size-3" />
                                  {factors} factor{factors === 1 ? '' : 's'}
                                </Badge>
                              )}
                            </div>
                            {/* Portaled menu clicks still bubble through React to the card's navigation. */}
                            <div className="-mt-1 -mr-2 shrink-0" onClick={(event) => event.stopPropagation()}>
                              <DropdownMenu>
                                <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${experiment.name}`} />}>
                                  <MoreVertical className="size-4" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-auto">
                                  <DropdownMenuItem
                                    disabled={archiveMutation.isPending}
                                    onClick={() => archiveMutation.mutate({ experiment, archivedAt: archived ? null : new Date().toISOString() })}
                                  >
                                    {archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                                    {archived ? 'Restore' : 'Archive'}
                                  </DropdownMenuItem>
                                  {archived && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem variant="destructive" onClick={() => setDeleting(experiment)}>
                                        <Trash2 className="size-4" />
                                        Delete permanently…
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </div>
                          <CardDescription
                            className="line-clamp-3 min-h-15"
                            title={experiment.description ?? undefined}
                          >
                            {experiment.description ?? 'No description'}
                          </CardDescription>
                        </CardHeader>
                        <CardContent className="flex items-center justify-between text-xs text-muted-foreground">
                          <div className="flex items-center gap-2 font-mono">
                            <span title={formatDate(experiment.created_at)}>{formatRelative(experiment.created_at)}</span>
                            <span className="text-muted-foreground/40">·</span>
                            <span className="text-muted-foreground/60">#{experiment.id.slice(0, 8)}</span>
                          </div>
                          <ArrowRight className="size-4 opacity-60 transition-all group-hover/card:translate-x-1 group-hover/card:text-[color:var(--card-accent,var(--primary))] group-hover/card:opacity-100" />
                        </CardContent>
                      </Card>
                    )
                  })}
                </div>

                <div className="flex items-center justify-between">
                  <p className="text-xs text-muted-foreground">
                    Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filtered!.length)} of{' '}
                    {filtered!.length}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="icon-sm"
                      disabled={currentPage <= 1}
                      onClick={() => setPage((p) => p - 1)}
                      aria-label="Previous page"
                    >
                      <ChevronLeft className="size-4" />
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      Page {currentPage} of {totalPages}
                    </span>
                    <Button
                      variant="outline"
                      size="icon-sm"
                      disabled={currentPage >= totalPages}
                      onClick={() => setPage((p) => p + 1)}
                      aria-label="Next page"
                    >
                      <ChevronRight className="size-4" />
                    </Button>
                  </div>
                </div>
              </>
            )}
          </TabsContent>
        </Tabs>
      </main>

      {deleting && (
        <DeleteExperimentDialog experiment={deleting} onClose={() => setDeleting(null)} onDeleted={() => handleDeleted(deleting)} />
      )}

      {/* Stays mounted so screen readers announce notices as they appear. */}
      <div role="status" className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
        {notice && (
          <div className="pointer-events-auto flex max-w-full animate-in items-center gap-2 rounded-lg border bg-popover py-2 pr-2 pl-4 text-sm text-popover-foreground shadow-lg fade-in slide-in-from-bottom-2">
            <span className="min-w-0 truncate">{notice.message}</span>
            {notice.undo && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => archiveMutation.mutate({ experiment: notice.undo!, archivedAt: notice.undo!.archived_at, undo: true })}
              >
                Undo
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={() => setNotice(null)}>
              <X className="size-4" />
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
