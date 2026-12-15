import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import type { Experiment } from '@/types/experiments'
import type { Protocol } from '@/types/protocols'
import { ExperimentSidePanel } from './ExperimentSidePanel'

vi.mock('./DesignTab', () => ({ DesignTab: () => <p>Design editor</p> }))
vi.mock('./RunsTab', () => ({ RunsTab: () => <p>Run controls</p> }))
vi.mock('./ResultsTab', () => ({ ResultsTab: () => null }))
vi.mock('./ExperimentVersionView', () => ({ ExperimentVersionDesign: ({ label }: { label: string }) => <p>Design of {label}</p>, ExperimentVersionRuns: ({ versionId }: { versionId?: string }) => <p>Runs of {versionId}</p> }))

function Navigation() {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output aria-label="Current URL">{location.search}</output>
    <button onClick={() => navigate(-1)}>Back</button><button onClick={() => navigate(1)}>Forward</button></>
}

function mount(url: string) {
  return render(<MemoryRouter initialEntries={[url]}>
    <Navigation />
    <ExperimentSidePanel experiment={undefined} protocolId={undefined} protocol={undefined} canvasRef={{ current: null }}
      isLoading={false} needsInitialGeneration={false} regenerationRequired={false} unboundFactors={[]} onResultSelection={vi.fn()} />
  </MemoryRouter>)
}

it('shows an archived experiment without mounting its editor or run controls', () => {
  render(<MemoryRouter>
    <ExperimentSidePanel archived experiment={{ id: 'e', name: 'Old study' } as Experiment} protocolId="p"
      protocol={{ id: 'p', graph: { nodes: [], edges: [] }, published_revision_id: 'v1' } as unknown as Protocol}
      canvasRef={{ current: null }} isLoading={false} needsInitialGeneration={false} regenerationRequired={false}
      unboundFactors={[]} onResultSelection={vi.fn()} />
  </MemoryRouter>)
  expect(screen.getByText('Design of Archived experiment')).toBeInTheDocument()
  expect(screen.queryByText('Design editor')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Open Runs panel' }))
  expect(screen.getByText('Runs of v1')).toBeInTheDocument()
  expect(screen.queryByText('Run controls')).not.toBeInTheDocument()
})

describe('experiment panel URL navigation', () => {
  it('switches Results title-bar tabs and restores the selection with browser history', async () => {
    mount('/experiments/experiment/protocol?tab=results&version=revision-1')
    expect(screen.getByRole('tab', { name: 'Experiment Results' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: 'Statistics' }))
    await waitFor(() => expect(screen.getByLabelText('Current URL')).toHaveTextContent('results=statistics'))
    expect(screen.getByLabelText('Current URL')).toHaveTextContent('version=revision-1')
    expect(screen.getByRole('tab', { name: 'Statistics' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Experiment Results' })).toHaveAttribute('aria-selected', 'true'))
  })

  it.each([
    ['?tab=runs', 'Runs'], ['?tab=results', 'Results'], ['?tab=design', 'Design'], ['', 'Design'], ['?tab=invalid', 'Design'],
  ])('restores %s as the %s panel on mount', (query, panel) => {
    mount(`/experiments/experiment/protocol${query}`)
    expect(screen.getByRole('button', { name: `Open ${panel} panel` })).toHaveAttribute('aria-pressed', 'true')
  })

  it('preserves other query parameters and follows browser history', async () => {
    mount('/experiments/experiment/protocol?version=revision-1')
    fireEvent.click(screen.getByRole('button', { name: 'Open Runs panel' }))
    await waitFor(() => expect(screen.getByLabelText('Current URL')).toHaveTextContent('?version=revision-1&tab=runs'))
    fireEvent.click(screen.getByRole('button', { name: 'Open Results panel' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Results panel' })).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Runs panel' })).toHaveAttribute('aria-pressed', 'true'))
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Results panel' })).toHaveAttribute('aria-pressed', 'true'))
  })
})
