import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { TestRunProvider } from '../../contexts/TestRunContext'
import { NotificationProvider } from '../../components/NotificationProvider'
import { TOOL_CONTRACT_TEMPLATE } from '../../utils/toolContractYaml'
import TestManager from '../TestManager'

vi.mock('../../hooks/useEditorTheme', () => ({ useEditorTheme: () => ({ monacoTheme: 'light' }) }))
vi.mock('@monaco-editor/react', () => ({ default: ({ value }) => <pre data-testid="desktop">{value}</pre> }))

const button = name => screen.getByRole('button', { name })
const click = name => fireEvent.click(button(name))
const writes = () => fetch.mock.calls.filter(([, opts]) => opts?.method)
const first = 'demo.yaml'
const second = 'other.yaml'

async function setup() {
  const media = {
    matches: false,
    addEventListener: (_, listener) => { media.update = listener },
    removeEventListener: () => {},
  }
  vi.stubGlobal('matchMedia', () => media)
  vi.stubGlobal('fetch', vi.fn(async url => {
    const files = [first, second].map(filename => ({ filename, relative_path: filename }))
    const data = url === '/api/tests' ? { files } : url.startsWith('/api/tests/')
      ? { filename: url.split('/').pop(), content: TOOL_CONTRACT_TEMPLATE } : {}
    return { ok: true, json: async () => data, text: async () => '' }
  }))
  const router = createMemoryRouter([
    { path: '/tests', element: <NotificationProvider><TestRunProvider><TestManager /></TestRunProvider></NotificationProvider> },
    { path: '/away', element: <p>Left editor</p> },
  ], { initialEntries: ['/away', '/tests', '/away'], initialIndex: 1 })
  render(<RouterProvider router={router} />)
  fireEvent.click(await screen.findByRole('button', { name: first }))
  await screen.findByLabelText('YAML')
  return {
    rotate: desktop => act(() => { media.matches = desktop; media.update() }),
    navigate: to => act(async () => { await router.navigate(to) }),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('retains raw invalid form fields across rotation, panels, canceled switches and POP or PUSH', async () => {
  const { rotate, navigate } = await setup()
  click('Form')
  click('Edit')
  const args = screen.getByLabelText('Arguments (JSON object)')
  fireEvent.change(args, { target: { value: '{invalid' } })
  expect(button('Save')).toBeDisabled()
  expect(button('YAML')).toBeDisabled()
  expect(screen.getAllByRole('button', { name: 'Run' }).every(b => b.disabled)).toBe(true)
  rotate(true)
  rotate(false)
  click('Results')
  expect(args).not.toBeVisible()
  click('Files')
  expect(button('Delete demo.yaml')).toBeDisabled()
  click(second)
  expect(await screen.findByRole('dialog')).toHaveTextContent('invalid')
  fireEvent.keyDown(document, { key: 'Escape' })
  click(first)
  for (const target of [-1, 1, '/away']) {
    await navigate(target)
    const cancel = within(screen.getByRole('dialog')).getByText('Cancel')
    expect(cancel).toHaveFocus()
    fireEvent.click(cancel)
    expect(screen.getByLabelText('Arguments (JSON object)')).toHaveValue('{invalid')
  }
  expect(fetch).not.toHaveBeenCalledWith('/api/tests/other.yaml')
  expect(writes()).toHaveLength(0)
  await navigate(-1)
  click('Discard changes')
  expect(await screen.findByText('Left editor')).toBeVisible()
})

it('keeps YAML through desktop layout and writes only on explicit Save', async () => {
  const { rotate } = await setup()
  click('Edit')
  const content = 'tests: []\n# unsaved'
  fireEvent.change(screen.getByLabelText('YAML'), { target: { value: content } })
  rotate(true)
  expect(screen.getByTestId('desktop').textContent).toBe(content)
  rotate(false)
  click('Files')
  click(first)
  expect(screen.getByLabelText('YAML')).toHaveValue(content)
  expect(button('Run')).toBeDisabled()
  click('Close file')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(writes()).toHaveLength(0)
  click('Save')
  await screen.findByRole('button', { name: 'Edit' })
  expect(writes()).toEqual([['/api/tests/demo.yaml', expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ content }),
  })]])
  expect(screen.getByLabelText('YAML')).toHaveValue(content)
})

it('requires confirmation for running, destructive opt-in, removing a check and deletion', async () => {
  await setup()
  click('Run')
  const cancel = () => fireEvent.click(within(screen.getByRole('dialog')).getByText('Cancel'))
  cancel()
  click('Form')
  click('Edit')
  const allow = screen.getByLabelText(/Allow calling/)
  fireEvent.click(allow)
  cancel()
  expect(allow).not.toBeChecked()
  click('Remove check 1')
  cancel()
  expect(screen.getByLabelText('Path 1')).toBeVisible()
  click('Files')
  click('Delete other.yaml')
  cancel()
  expect(writes()).toHaveLength(0)
})

it('keeps a failed save dirty and blocks unload until a confirmed file switch succeeds', async () => {
  await setup()
  expect(button('Editor')).toHaveFocus()
  click('Edit')
  const yaml = screen.getByLabelText('YAML')
  fireEvent.change(yaml, { target: { value: 'tests: []' } })
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    fetch.mockResolvedValueOnce({ ok: false, status: 409, text: async () => 'conflict' })
    click('Save')
    expect(await screen.findByRole('alert')).toHaveTextContent('conflict')
    expect(yaml).toHaveValue('tests: []')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    click('Files')
    click(second)
    click('Discard changes')
    await screen.findByRole('button', { name: 'Edit' })
    expect(yaml).toHaveValue(TOOL_CONTRACT_TEMPLATE)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    expect(writes()).toHaveLength(1)
  } finally {
    error.mockRestore()
  }
})

it('does not reload over a draft when another file is deleted', async () => {
  await setup()
  click('Form')
  click('Edit')
  const args = screen.getByLabelText('Arguments (JSON object)')
  fireEvent.change(args, { target: { value: '[' } })
  click('Files')
  click('Delete other.yaml')
  await act(async () => { click('Delete') })
  click(first)
  expect(screen.getByLabelText('Arguments (JSON object)')).toHaveValue('[')
  expect(fetch.mock.calls.filter(([url]) => url === '/api/tests/demo.yaml')).toHaveLength(1)
  expect(writes()).toEqual([['/api/tests/other.yaml', { method: 'DELETE' }]])
})
