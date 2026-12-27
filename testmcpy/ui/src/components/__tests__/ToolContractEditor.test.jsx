import React, { useState } from 'react'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { parseDocument } from 'yaml'
import ToolContractEditor from '../ToolContractEditor'

const SUITE = `version: "1.0"
# keep me
tests:
  - name: llm_test
    prompt: "List widgets"
    evaluators:
      - name: execution_successful
  - name: info_contract
    tool_call:
      tool: get_server_info
      arguments: {}
    expect:
      - path: status
        exists: true
`

function Harness({ initial = SUITE, editable = true, results = null, onState, mcpProfile = null }) {
  const [content, setContent] = useState(initial)
  const [valid, setValid] = useState(true)
  onState?.({ content, valid })
  return (
    <ToolContractEditor
      content={content}
      editable={editable}
      onChange={setContent}
      onValidityChange={setValid}
      onRunTest={vi.fn()}
      runDisabledReason={null}
      results={results}
      mcpProfile={mcpProfile}
    />
  )
}

let state
const track = (s) => { state = s }
const data = () => parseDocument(state.content).toJS()

beforeEach(() => {
  state = null
  global.fetch = vi.fn(() => Promise.resolve({ ok: false }))
})

describe('ToolContractEditor', () => {
  it('shows the contract as a form and LLM tests as untouched summaries', () => {
    render(<Harness onState={track} />)
    expect(screen.getAllByTestId('contract-card')).toHaveLength(1)
    expect(screen.getByDisplayValue('get_server_info')).toBeTruthy()
    expect(screen.getByText('llm_test')).toBeTruthy()
    expect(screen.getByText('LLM test')).toBeTruthy()
  })

  it('writes valid edits into the YAML and keeps the rest', () => {
    render(<Harness onState={track} />)
    fireEvent.change(screen.getByDisplayValue('get_server_info'), { target: { value: 'get_server_status' } })
    expect(data().tests[1].tool_call.tool).toBe('get_server_status')
    expect(data().tests[0].prompt).toBe('List widgets')
    expect(state.content).toContain('# keep me')
    expect(state.valid).toBe(true)
  })

  it('holds invalid JSON arguments as a draft and blocks saving until fixed', () => {
    render(<Harness onState={track} />)
    const args = screen.getByLabelText('Arguments (JSON object)')
    fireEvent.change(args, { target: { value: '{"limit": ' } })
    expect(screen.getByText(/Invalid JSON/)).toBeTruthy()
    expect(state.valid).toBe(false)
    expect(data().tests[1].tool_call.arguments).toEqual({})
    fireEvent.change(args, { target: { value: '{"limit": 5}' } })
    expect(state.valid).toBe(true)
    expect(data().tests[1].tool_call.arguments).toEqual({ limit: 5 })
  })

  it('adds, types and removes expectations', () => {
    render(<Harness onState={track} />)
    fireEvent.click(screen.getByText('Add check'))
    const rows = screen.getAllByTestId('expect-row')
    const row = within(rows[1])
    fireEvent.change(row.getByLabelText('Path 2'), { target: { value: 'count' } })
    fireEvent.change(row.getByLabelText('Operator 2'), { target: { value: 'equals' } })
    fireEvent.change(row.getByLabelText('Value type'), { target: { value: 'number' } })
    fireEvent.change(row.getByLabelText('Expected value'), { target: { value: '3' } })
    expect(data().tests[1].expect[1]).toEqual({ path: 'count', equals: 3 })
    fireEvent.change(row.getByLabelText('Operator 2'), { target: { value: 'type' } })
    fireEvent.change(row.getByLabelText('Expected JSON type'), { target: { value: 'array' } })
    expect(data().tests[1].expect[1]).toEqual({ path: 'count', type: 'array' })
    fireEvent.click(screen.getByLabelText('Remove check 1'))
    expect(data().tests[1].expect).toEqual([{ path: 'count', type: 'array' }])
  })

  it('adds a new contract test only once it is valid, without destructive permission', () => {
    render(<Harness onState={track} />)
    fireEvent.click(screen.getByText('Add tool contract test'))
    expect(state.valid).toBe(false) // empty tool name
    expect(data().tests).toHaveLength(2)
    const cards = screen.getAllByTestId('contract-card')
    fireEvent.change(within(cards[1]).getByPlaceholderText('get_server_info'), { target: { value: 'get_greeting' } })
    expect(state.valid).toBe(true)
    expect(data().tests[2].tool_call).toEqual({ tool: 'get_greeting', arguments: {} })
    expect(state.content).not.toMatch(/allow_destructive/)
  })

  it('rejects patterns and duplicate names', () => {
    render(<Harness onState={track} />)
    fireEvent.change(screen.getByDisplayValue('get_server_info'), { target: { value: 'get_*' } })
    expect(screen.getByText(/exact tool name, not a pattern/)).toBeTruthy()
    fireEvent.change(screen.getByDisplayValue('info_contract'), { target: { value: 'llm_test' } })
    expect(screen.getByText(/already uses this name/)).toBeTruthy()
    expect(state.valid).toBe(false)
  })

  it('is read-only when not editing', () => {
    render(<Harness onState={track} editable={false} />)
    expect(screen.getByDisplayValue('get_server_info')).toBeDisabled()
    expect(screen.queryByText('Add check')).toBeNull()
  })

  it('shows per-assertion results and BLOCKED/ERROR call checks', () => {
    const results = [{
      test_name: 'info_contract', passed: false, status: 'BLOCKED', reason: 'denied',
      contract: { checks: [
        { id: 'tool.advertised', status: 'PASS', message: 'tool is advertised' },
        { id: 'tool.no_error', status: 'BLOCKED', message: 'permission denied: nope' },
        { id: 'expect.0', status: 'SKIPPED', message: 'not evaluated' },
      ] },
    }]
    render(<Harness onState={track} results={results} />)
    const chips = screen.getAllByTestId('status-chip').map((c) => c.textContent)
    expect(chips).toEqual(expect.arrayContaining(['BLOCKED', 'SKIPPED', 'PASS']))
    expect(screen.getByText('permission denied: nope')).toBeTruthy()
  })

  it('asks before dropping YAML comments inside a test', () => {
    const withComment = SUITE.replace('      - path: status\n', '      # why this check\n      - path: status\n')
    render(<Harness onState={track} initial={withComment} />)
    fireEvent.click(screen.getByText('Add check'))
    const row = within(screen.getAllByTestId('expect-row')[1])
    fireEvent.change(row.getByLabelText('Path 2'), { target: { value: 'x' } })
    expect(screen.getByText(/would drop 1 YAML comment/)).toBeTruthy()
    expect(state.valid).toBe(false)
    expect(state.content).toContain('# why this check')
    fireEvent.click(screen.getByText('Undo this change'))
    expect(state.valid).toBe(true)
    expect(state.content).toBe(withComment)
  })

  it('refuses to edit files it cannot parse', () => {
    render(<Harness onState={track} initial={'tests: ['} />)
    expect(screen.getByText(/YAML syntax error/)).toBeTruthy()
    expect(screen.queryByTestId('contract-card')).toBeNull()
  })

  it('edits a single root test in place, without converting it to a tests list', () => {
    const single = `# solo
name: solo_contract
extra_key: kept
tool_call:
  tool: get_server_info
  arguments: {}
expect:
  - path: status
    exists: true
`
    render(<Harness onState={track} initial={single} />)
    expect(screen.getByTestId('single-doc-note')).toBeTruthy()
    expect(screen.getByText('Add tool contract test').closest('button')).toBeDisabled()
    expect(screen.queryByLabelText('Remove test solo_contract')).toBeNull()
    fireEvent.change(screen.getByDisplayValue('get_server_info'), { target: { value: 'get_server_status' } })
    expect(data().tests).toBeUndefined()
    expect(data().tool_call.tool).toBe('get_server_status')
    expect(data().extra_key).toBe('kept')
    expect(state.content).toContain('# solo')
  })

  it('shows tool safety from the selected profile and never opts in for you', async () => {
    global.fetch = vi.fn(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve([
        { name: 'get_server_info', annotations: { readOnlyHint: true } },
        { name: 'delete_all_records', annotations: { readOnlyHint: false, destructiveHint: true } },
        { name: 'get_bare', annotations: null },
      ]),
    }))
    render(<Harness onState={track} mcpProfile="fake-local" />)
    const safety = () => screen.getByTestId('tool-safety')
    await waitFor(() => expect(safety().dataset.level).toBe('read_only'))
    const tool = screen.getByDisplayValue('get_server_info')
    fireEvent.change(tool, { target: { value: 'delete_all_records' } })
    expect(safety().dataset.level).toBe('destructive')
    expect(safety().textContent).toMatch(/BLOCKED/)
    expect(state.content).not.toMatch(/allow_destructive/)
    fireEvent.click(screen.getByLabelText(/Allow calling a tool annotated destructive/))
    expect(safety().dataset.level).toBe('destructive_allowed')
    expect(data().tests[1].tool_call.allow_destructive).toBe(true)
    fireEvent.change(tool, { target: { value: 'get_bare' } })
    expect(safety().dataset.level).toBe('unknown')
    expect(safety().textContent).toMatch(/unknown, not safe/)
  })

  it('reports metadata as unavailable (not safe) without a profile', () => {
    render(<Harness onState={track} />)
    expect(screen.getByTestId('tool-safety').dataset.level).toBe('unavailable')
  })
})
