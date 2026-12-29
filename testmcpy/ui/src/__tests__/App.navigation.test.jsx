import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import App from '../App'

// Pages are large and fetch on mount; navigation is what is under test here.
const { stub } = vi.hoisted(() => ({
  stub: (name) => ({ default: () => <div>{name} page</div> }),
}))
vi.mock('../pages/MCPExplorer', () => stub('Explorer'))
vi.mock('../pages/ChatInterface', () => stub('Chat'))
vi.mock('../pages/TestManager', () => stub('Tests'))
vi.mock('../pages/Configuration', () => stub('Config'))
vi.mock('../pages/MCPProfiles', () => stub('MCP profiles'))
vi.mock('../pages/LLMProfiles', () => stub('LLM profiles'))
vi.mock('../pages/AuthDebugger', () => stub('Auth debugger'))
vi.mock('../pages/GenerationHistory', () => stub('Generation history'))
vi.mock('../pages/Reports', () => stub('Reports'))
vi.mock('../pages/Performance', () => stub('Performance'))
vi.mock('../pages/Servers', () => stub('Servers'))
vi.mock('../pages/SecurityDashboard', () => stub('Security'))
vi.mock('../pages/OAuthProbe', () => stub('Auth smoke'))
vi.mock('../components/CommandPalette', () => ({ default: () => null }))
vi.mock('../components/BackgroundRunsIndicator', () => ({ default: () => null }))

// Synthetic profiles only. The server name contains a colon on purpose.
const PROFILES = {
  profiles: [
    { id: 'local-demo', name: 'Local demo', mcps: [{ name: 'alpha' }, { name: 'beta:v2' }] },
  ],
  default_selection: 'local-demo:alpha',
}

let desktop = false
let listeners = []
function installMatchMedia() {
  window.matchMedia = vi.fn((query) => ({
    get matches() {
      if (query.includes('min-width: 768px')) return desktop
      return false
    },
    media: query,
    addEventListener: (_t, cb) => { if (query.includes('min-width: 768px')) listeners.push(cb) },
    removeEventListener: (_t, cb) => { listeners = listeners.filter(l => l !== cb) },
    addListener: () => {},
    removeListener: () => {},
  }))
}
function rotate(toDesktop) {
  desktop = toDesktop
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: toDesktop ? 1024 : 390 })
  act(() => { listeners.forEach(cb => cb()) })
}

beforeEach(() => {
  desktop = false
  listeners = []
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
  installMatchMedia()
  localStorage.clear()
  window.history.pushState({}, '', '/reports')
  window.requestAnimationFrame = (cb) => { cb(); return 0 }
  vi.spyOn(console, 'log').mockImplementation(() => {})
  global.fetch = vi.fn((url) => {
    const u = String(url)
    let body = {}
    if (u.includes('/api/mcp/profiles')) body = PROFILES
    else if (u.includes('/api/llm/profiles')) body = { profiles: [], default: null }
    else if (u.includes('/api/version')) body = { version: '0.0.0' }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function renderApp() {
  render(<RouterProvider router={createBrowserRouter([{ path: '*', element: <App /> }])} />)
  await screen.findByText('Reports page')
}

describe('App navigation on small screens', () => {
  it('keeps the closed drawer out of the tab order and accessibility tree', async () => {
    await renderApp()
    const drawer = document.getElementById('app-sidebar')
    expect(drawer).toHaveAttribute('aria-hidden', 'true')
    expect(drawer.className).toContain('invisible')
    expect(screen.getByLabelText('Open menu')).toHaveAttribute('aria-expanded', 'false')
  })

  it('moves focus into the drawer, closes on Escape and restores focus', async () => {
    await renderApp()
    const opener = screen.getByLabelText('Open menu')
    opener.focus()
    fireEvent.click(opener)

    const drawer = document.getElementById('app-sidebar')
    expect(drawer).not.toHaveAttribute('aria-hidden')
    expect(drawer).toHaveAttribute('role', 'dialog')
    expect(opener).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Close menu')))

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(drawer).toHaveAttribute('aria-hidden', 'true'))
    expect(document.activeElement).toBe(opener)
  })

  it('traps Tab inside the open drawer', async () => {
    await renderApp()
    fireEvent.click(screen.getByLabelText('Open menu'))
    const drawer = document.getElementById('app-sidebar')
    const focusable = drawer.querySelectorAll('a[href], button:not([disabled])')
    const last = focusable[focusable.length - 1]
    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(focusable[0])
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('shows the selected server in the top bar and keeps it through rotation', async () => {
    localStorage.setItem('selectedMCPProfiles', JSON.stringify(['local-demo:beta:v2']))
    await renderApp()
    await waitFor(() => expect(screen.getByTestId('mobile-server-status')).toHaveTextContent('beta:v2'))

    rotate(true) // landscape / tablet: drawer becomes the static sidebar
    rotate(false) // back to portrait

    expect(screen.getByTestId('mobile-server-status')).toHaveTextContent('beta:v2')
    expect(JSON.parse(localStorage.getItem('selectedMCPProfiles'))).toEqual(['local-demo:beta:v2'])
    expect(screen.getByText('Reports page')).toBeInTheDocument()
  })

  it('clears a saved selection that no longer exists, after render', async () => {
    localStorage.setItem('selectedMCPProfiles', JSON.stringify(['gone:server']))
    await renderApp()
    await waitFor(() => expect(localStorage.getItem('selectedMCPProfiles')).toBeNull())
    expect(screen.getByTestId('mobile-server-status')).toHaveTextContent('No server')
  })
})

describe('App navigation on desktop', () => {
  it('labels icon-only links when the sidebar is collapsed', async () => {
    desktop = true
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await renderApp()
    const drawer = document.getElementById('app-sidebar')
    expect(drawer).not.toHaveAttribute('aria-hidden')

    fireEvent.click(screen.getByLabelText('Collapse sidebar'))
    expect(screen.getByLabelText('Expand sidebar')).toHaveAttribute('aria-expanded', 'false')
    for (const label of ['Explorer', 'Tests', 'Reports', 'Servers', 'Config']) {
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument()
    }
    expect(within(drawer).getByRole('button', { name: /MCP server: Local demo, alpha\. Change MCP profile/ })).toBeInTheDocument()
  })
})
