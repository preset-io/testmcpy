import { describe, it, expect } from 'vitest'
import { resultStatus, summarizeResults } from '../resultStatus'

const contractEval = (status) => ({ evaluator: 'tool_contract:tool.no_error', passed: status === 'PASS', details: { status } })

describe('resultStatus', () => {
  it.each([
    [{ passed: true }, 'PASS'],
    [{ passed: false }, 'FAIL'],
    [{ passed: false, status: 'BLOCKED' }, 'BLOCKED'],
    [{ passed: false, contract: { status: 'ERROR' } }, 'ERROR'],
    [{ passed: false, evaluations: [contractEval('PASS'), contractEval('BLOCKED')] }, 'BLOCKED'],
    [{ passed: false, evaluations: [contractEval('BLOCKED'), contractEval('FAIL')] }, 'FAIL'],
    [{ passed: true, evaluations: [contractEval('PASS')] }, 'PASS'],
    [{ passed: false, evaluations: [{ evaluator: 'execution_successful', passed: false }] }, 'FAIL'],
    [{ passed: false, status: 'weird' }, 'FAIL'],
    [null, 'FAIL'],
  ])('%j -> %s', (result, status) => {
    expect(resultStatus(result)).toBe(status)
  })
})

describe('summarizeResults', () => {
  it('counts each result once by status', () => {
    const results = [
      { passed: true, status: 'PASS' },
      { passed: false, status: 'BLOCKED' },
      { passed: false, status: 'FAIL' },
      { passed: false, status: 'ERROR' },
      { passed: true },
      { passed: false },
    ]
    expect(summarizeResults(results, { total: 6, passed: 2, failed: 4 })).toEqual({
      total: 6, PASS: 2, FAIL: 2, BLOCKED: 1, ERROR: 1,
    })
  })

  it('falls back to a legacy summary without results', () => {
    expect(summarizeResults(null, { total: 5, passed: 3, failed: 2 })).toEqual({
      total: 5, PASS: 3, FAIL: 2, BLOCKED: 0, ERROR: 0,
    })
    expect(summarizeResults([], { passed: 1, failed: 1 })).toMatchObject({ total: 2, PASS: 1, FAIL: 1 })
    expect(summarizeResults(undefined, undefined)).toMatchObject({ total: 0, PASS: 0, FAIL: 0 })
  })
})
