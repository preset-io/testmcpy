import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Reports, { getResultStatus } from '../Reports'
import { NotificationProvider } from '../../components/NotificationProvider'

vi.mock('react-markdown', () => ({ default: ({ children }) => children }))
vi.mock('remark-gfm', () => ({ default: () => null }))
vi.mock('../../components/TraceView', () => ({ default: () => null }))

// Synthetic fixtures only.
const LONG_FILE = 'tests/contracts/' + 'a_very_long_directory_name_without_breaks_'.repeat(3) + 'contract.yaml'
const runs = [
  { run_id: 'run_new', test_file: 'tests/contracts/list_dashboards.yaml', passed: 1, failed: 3, total_tests: 4,
    model: 'synthetic-model', provider: 'synthetic', timestamp: '2026-12-27T10:00:00Z', total_duration: 7.5 },
  { run_id: 'run_long', test_file: LONG_FILE, passed: 0, failed: 1, total_tests: 1,
    model: 'synthetic-model', provider: 'synthetic', timestamp: '2026-12-27T09:00:00Z', total_duration: 1 },
  { run_id: 'run_old_pass', test_file: 'tests/contracts/list_dashboards.yaml', passed: 4, failed: 0, total_tests: 4,
    model: 'synthetic-model', provider: 'synthetic', timestamp: '2026-12-26T18:00:00Z', total_duration: 6 },
]

const runDetails = {
  metadata: { test_file: 'tests/contracts/list_dashboards.yaml', model: 'synthetic-model', provider: 'synthetic',
    passed: 1, failed: 3, total_tests: 4, timestamp: '2026-12-27T10:00:00Z', total_duration: 7.5 },
  results: [
    { test_name: 'lists_ids', passed: true, score: 1, duration: 1.2,
      tool_calls: [{ name: 'mcp__demo__list_dashboards', arguments: {} }],
      evaluations: [{ evaluator: 'was_mcp_tool_called', passed: true, score: 1 }] },
    { test_name: 'owner_is_string', passed: false, score: 0, duration: 2.4,
      tool_calls: [{ name: 'mcp__demo__get_dashboard', arguments: { id: 7 }, result: { owner: 1 } }],
      evaluations: [{ evaluator: 'field_type_matches', passed: false, score: 0, reason: 'Expected owner to be string, got integer' }] },
    { test_name: 'chart_permission', passed: false, status: 'BLOCKED', score: 0, duration: 0.4,
      error: 'Permission denied (synthetic 403)',
      tool_calls: [{ name: 'mcp__demo__get_chart', arguments: {}, is_error: true }], evaluations: [] },
    { test_name: 'dataset_timeout', passed: false, score: 0, duration: 30,
      error: 'TimeoutError: exceeded 30s budget', tool_calls: [], evaluations: [] },
  ],
}

let failList = false
let failDetails = false
function mockFetch() {
  global.fetch = vi.fn((url) => {
    const u = String(url)
    if (u.includes('/api/results/list') && failList) {
      return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) })
    }
    if (u.includes('/api/results/run/') && failDetails) {
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) })
    }
    let body = {}
    if (u.includes('/api/results/list')) body = { runs, total: runs.length }
    else if (u.includes('/api/smoke-reports/list')) body = { reports: [] }
    else if (u.includes('/api/results/filters')) body = { models: [], providers: [], test_files: [] }
    else if (u.includes('/api/results/run/')) body = runDetails
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  })
}

function renderReports(initialEntry = '/reports') {
  return render(
    <MemoryRouter initialEntries={['/', initialEntry]} initialIndex={1}>
      <NotificationProvider>
        <main data-testid="app-main">
          <Routes>
            <Route path="/reports" element={<Reports />} />
            <Route path="/" element={<div>Home page</div>} />
          </Routes>
        </main>
      </NotificationProvider>
    </MemoryRouter>
  )
}

const rowButton = (runId) => document.querySelector(`[data-run-id="${runId}"]`)

beforeEach(() => {
  failList = false
  failDetails = false
  mockFetch()
  // jsdom has no layout: make <main> scroll position observable
  const desc = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'scrollTop')
  window.__origScrollTop = desc
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() { return this.__scrollTop || 0 },
    set(v) { this.__scrollTop = v },
  })
})

afterEach(() => {
  if (window.__origScrollTop) Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', window.__origScrollTop)
  vi.restoreAllMocks()
})

describe('getResultStatus', () => {
  it('maps explicit and derived statuses to text', () => {
    expect(getResultStatus({ passed: true })).toBe('PASS')
    expect(getResultStatus({ passed: false })).toBe('FAIL')
    expect(getResultStatus({ passed: false, error: 'boom' })).toBe('ERROR')
    expect(getResultStatus({ passed: false, status: 'blocked' })).toBe('BLOCKED')
    expect(getResultStatus({ passed: false, status: 'weird' })).toBe('FAIL')
  })
})

describe('Reports list on small screens', () => {
  it('shows a loading status, then rows as labelled buttons with status text', async () => {
    renderReports()
    expect(screen.getByRole('status')).toHaveTextContent('Loading reports…')
    await waitFor(() => expect(rowButton('run_new')).toBeInTheDocument())
    const row = rowButton('run_new')
    expect(row.tagName).toBe('BUTTON')
    expect(row).toHaveTextContent('Failed · 1/4')
    expect(rowButton('run_old_pass')).toHaveTextContent('Passed · 4/4')
    expect(screen.getAllByRole('button', { name: 'Delete run tests/contracts/list_dashboards.yaml' })).toHaveLength(2)
    // long names wrap instead of widening the page
    expect(rowButton('run_long').querySelector('[title]').className).toContain('[overflow-wrap:anywhere]')
  })

  it('back to list restores filters, scroll position and focus on the opened run', async () => {
    renderReports()
    await waitFor(() => expect(rowButton('run_new')).toBeInTheDocument())
    const main = screen.getByTestId('app-main')

    fireEvent.change(screen.getByLabelText('Search runs by file or model'), { target: { value: 'list_dash' } })
    fireEvent.click(screen.getByRole('button', { name: 'Failed', pressed: false }))
    expect(rowButton('run_old_pass')).toBeNull()
    expect(screen.getByText('1 of 3 shown')).toBeInTheDocument()

    main.scrollTop = 300
    fireEvent.click(rowButton('run_new'))
    await screen.findByText('3 of 4 tests did not pass')
    await waitFor(() => expect(main.scrollTop).toBe(0))
    await waitFor(() => expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 2, name: 'tests/contracts/list_dashboards.yaml' })))

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await waitFor(() => expect(screen.queryByText('3 of 4 tests did not pass')).toBeNull())
    expect(screen.getByLabelText('Search runs by file or model')).toHaveValue('list_dash')
    expect(screen.getByRole('button', { name: 'Failed', pressed: true })).toBeInTheDocument()
    expect(main.scrollTop).toBe(300)
    expect(document.activeElement).toBe(rowButton('run_new'))
    // still on Reports (Back popped the run entry, not the page)
    expect(screen.queryByText('Home page')).toBeNull()
  })

  it('back from a deep-linked run stays on Reports and shows the list', async () => {
    renderReports('/reports?run=run_new&type=tests')
    await screen.findByText('3 of 4 tests did not pass')
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await waitFor(() => expect(screen.queryByText('3 of 4 tests did not pass')).toBeNull())
    expect(screen.queryByText('Home page')).toBeNull()
    expect(rowButton('run_new')).toBeInTheDocument()
  })

  it('shows an empty-filter state with a way out', async () => {
    renderReports()
    await waitFor(() => expect(rowButton('run_new')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Search runs by file or model'), { target: { value: 'zzz-no-match' } })
    expect(screen.getByText('No runs match the current filters')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(rowButton('run_new')).toBeInTheDocument()
  })

  it('marks the list stale, in text, when a refresh fails', async () => {
    renderReports()
    await waitFor(() => expect(rowButton('run_new')).toBeInTheDocument())
    failList = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh reports' }))
    expect(await screen.findByText(/Stale: refresh failed \(HTTP 503\)/)).toBeInTheDocument()
    expect(rowButton('run_new')).toBeInTheDocument()
  })

  it('shows an error state when the first load fails', async () => {
    failList = true
    renderReports()
    expect(await screen.findByText("Couldn't load test runs (HTTP 503)")).toBeInTheDocument()
  })
})

describe('Reports run detail', () => {
  it('summarises failing tests with tool, reason, duration, status text and last passing run', async () => {
    renderReports('/reports?run=run_new&type=tests')
    const summary = (await screen.findByText('3 of 4 tests did not pass')).closest('section')
    const s = within(summary)
    expect(s.getByText('owner_is_string')).toBeInTheDocument()
    expect(s.getByText('get_dashboard')).toBeInTheDocument()
    expect(s.getByText('Expected owner to be string, got integer')).toBeInTheDocument()
    expect(s.getByText('2.4s')).toBeInTheDocument()
    expect(s.getByText('BLOCKED')).toBeInTheDocument()
    expect(s.getByText('get_chart')).toBeInTheDocument()
    expect(s.getByText('ERROR')).toBeInTheDocument()
    expect(s.getByText('No tool called')).toBeInTheDocument()
    // last passing run of the same file, older than this one
    fireEvent.click(s.getByRole('button', { name: new Date('2026-12-26T18:00:00Z').toLocaleString() }))
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/results/run/run_old_pass'))
  })

  it('result cards expose expand state and labelled actions', async () => {
    renderReports('/reports?run=run_new&type=tests')
    await screen.findByText('3 of 4 tests did not pass')
    const toggle = screen.getAllByRole('button', { expanded: false }).find(b => b.textContent.includes('lists_ids'))
    expect(toggle).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Edit and re-run owner_is_string' })).toBeInTheDocument()
  })

  it('re-run dialog is modal, closes on Escape and returns focus', async () => {
    renderReports('/reports?run=run_new&type=tests')
    await screen.findByText('3 of 4 tests did not pass')
    const rerun = screen.getByRole('button', { name: 'Edit and re-run owner_is_string' })
    fireEvent.click(rerun)
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(rerun))
  })

  it('shows an error when run details fail to load', async () => {
    failDetails = true
    renderReports('/reports?run=run_new&type=tests')
    expect(await screen.findByText("Couldn't load this run (HTTP 404)")).toBeInTheDocument()
  })
})

describe('Reports selection from the list', () => {
  it('loads a clicked run once and does not treat it as a deep link', async () => {
    const scrollSpy = vi.fn()
    window.HTMLElement.prototype.scrollIntoView = scrollSpy
    renderReports()
    await waitFor(() => expect(rowButton('run_new')).toBeInTheDocument())
    fireEvent.click(rowButton('run_new'))
    await screen.findByText('3 of 4 tests did not pass')
    const detailCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('/api/results/run/run_new'))
    expect(detailCalls).toHaveLength(1)
    expect(scrollSpy).not.toHaveBeenCalled()
  })
})
