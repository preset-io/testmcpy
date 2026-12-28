import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import TestResultPanel from '../TestResultPanel'

const contract = (status) => ({
  schema: 'testmcpy.io/tool-contract-result/v1',
  status,
  tool: 'get_server_info',
  payload_source: 'structuredContent',
  checks: [],
})

describe('TestResultPanel', () => {
  it('renders an LLM test result without a status badge', () => {
    render(<TestResultPanel result={{ test_name: 'llm_test', passed: false }} />)
    expect(screen.getByText('llm_test')).toBeTruthy()
    expect(screen.queryByText('BLOCKED')).toBeNull()
    expect(screen.queryByText(/no LLM/)).toBeNull()
  })

  it('labels a permission-blocked tool contract as BLOCKED, not failed', () => {
    render(
      <TestResultPanel
        result={{ test_name: 'restricted', passed: false, status: 'BLOCKED', contract: contract('BLOCKED') }}
      />
    )
    expect(screen.getByText('BLOCKED')).toBeTruthy()
    expect(screen.getByText(/direct tool call · no LLM/)).toBeTruthy()
  })

  it('labels a transport failure as ERROR', () => {
    render(
      <TestResultPanel
        result={{ test_name: 'down', passed: false, status: 'ERROR', contract: contract('ERROR') }}
      />
    )
    expect(screen.getByText('ERROR')).toBeTruthy()
  })

  it('shows the tool payload and its source when expanded', () => {
    render(
      <TestResultPanel
        result={{
          test_name: 'ok',
          passed: true,
          status: 'PASS',
          contract: contract('PASS'),
          tool_calls: [{ name: 'get_server_info', arguments: {} }],
          tool_results: [{ content: { status: 'ok' } }],
        }}
      />
    )
    fireEvent.click(screen.getByText('ok'))
    expect(screen.getByText('Tool Result (structuredContent)')).toBeTruthy()
    expect(screen.getByText(/"status": "ok"/)).toBeTruthy()
  })
})
