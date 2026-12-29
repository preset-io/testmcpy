import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NotificationProvider } from '../../components/NotificationProvider'
import MCPExplorer from '../MCPExplorer'

vi.mock('@microlink/react-json-view', () => ({ default: () => null }))
vi.mock('../../hooks/useEditorTheme', () => ({ useEditorTheme: () => ({}) }))

const tool = {
  name: 'inspect_' + 'regional_sales_'.repeat(8),
  description: 'Synthetic report',
  input_schema: { properties: { region: { type: 'string' } }, required: ['region'] },
}
const failure = 'SyntheticError_'.repeat(30)
const button = name => screen.getByRole('button', { name })
const writes = () => fetch.mock.calls.filter(([, options]) => options?.method === 'POST')

beforeEach(() => {
  // jsdom has no native modal stack. Browser checks cover focus restoration.
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('fetch', vi.fn(async url => {
    const data = {
      '/api/mcp/tools': [tool],
      '/api/mcp/resources': [],
      '/api/mcp/prompts': [],
      '/api/tests': { folders: {} },
      [`/api/tools/${tool.name}/debug`]: { success: false, response: null, error: failure, steps: [] },
      '/api/format': { code: 'Synthetic client' },
    }[url.split('?')[0]]
    return { ok: true, json: async () => data }
  }))
})

afterEach(() => {
  cleanup()
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function openExplorer() {
  const user = userEvent.setup()
  render(
    <MemoryRouter>
      <NotificationProvider>
        <MCPExplorer selectedProfiles={['demo:Sample']} />
      </NotificationProvider>
    </MemoryRouter>
  )
  await screen.findByRole('button', { name: tool.name })
  return user
}

it('keeps search and inputs across resize and exits one dialog at a time without calling', async () => {
  const user = await openExplorer()
  const search = screen.getByRole('textbox', { name: /Search tools/ })
  await user.type(search, 'inspect')
  button(tool.name).focus()
  await user.keyboard('{Enter}')
  await user.click(button('Debug'))
  const input = screen.getByRole('textbox', { name: /region/ })
  await user.type(input, 'North{Enter}')
  fireEvent(window, new Event('resize'))
  expect(input).toHaveValue('North')
  fireEvent(screen.getByRole('dialog', { name: 'Debug tool' }), new Event('cancel', { cancelable: true }))
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  await user.click(button('Back to tools'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(search).toHaveValue('inspect')
  expect(writes()).toHaveLength(0)
})

it('handles each native cancel once, from Debug back to details and then the tool list', async () => {
  const user = await openExplorer()
  await user.click(button(tool.name))
  await user.click(button('Debug'))
  await user.type(screen.getByRole('textbox', { name: /region/ }), 'North')

  // jsdom does not translate Escape into the browser's dialog cancel event.
  for (const name of ['Debug tool', 'Tool details']) {
    const dialog = screen.getByRole('dialog', { name })
    const cancel = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancel)
    expect(cancel.defaultPrevented).toBe(true)
    expect(dialog).not.toBeInTheDocument()
  }
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes()).toHaveLength(0)
})

it('calls only on explicit activation in list view and preserves the form above a tool error', async () => {
  const user = await openExplorer()
  await user.click(screen.getByTitle('List view'))
  button(tool.name).focus()
  await user.keyboard(' ')
  expect(button(tool.name)).toHaveAttribute('aria-expanded', 'true')
  await user.click(button('Debug'))
  const dialog = within(screen.getByRole('dialog'))
  const input = dialog.getByLabelText(/region/)
  await user.type(input, 'North')
  expect(writes()).toHaveLength(0)
  await user.click(button('Call Tool'))
  const alert = await dialog.findByRole('alert')
  expect(alert).toHaveTextContent(failure)
  expect(input.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(input).toHaveValue('North')
  expect(writes()).toHaveLength(1)
  expect(JSON.parse(writes()[0][1].body)).toEqual({ parameters: { region: 'North' }, profile: 'demo:Sample' })
  await user.click(button('Back to tools'))
  expect(button(tool.name)).toHaveAttribute('aria-expanded', 'true')
})

it('keeps credentials out of default code previews even with a selected profile', async () => {
  const user = await openExplorer()
  await user.click(button(tool.name))
  await user.click(button('View as Code'))
  const format = screen.getByRole('combobox')
  await user.selectOptions(format, 'curl')
  expect(screen.getByLabelText('Schema code')).toHaveTextContent('${AUTH_TOKEN}')
  expect(fetch).not.toHaveBeenCalledWith('/api/config')
  expect(writes()).toHaveLength(0)
  await user.selectOptions(format, 'python_client')
  expect(writes()).toHaveLength(1)
  expect(JSON.parse(writes()[0][1].body)).toMatchObject({
    profile: null, auth_token: null, mcp_url: '${MCP_URL}',
  })
})

it('selects in batch mode without opening a tool or executing anything', async () => {
  const user = await openExplorer()
  await user.click(screen.getByTitle('Toggle batch selection mode'))
  await user.click(button(tool.name))
  expect(button(tool.name)).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes()).toHaveLength(0)
})
