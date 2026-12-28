import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import StatusCounts from '../StatusCounts'

const count = (key) => screen.getByTestId(`count-${key}`).textContent

describe('StatusCounts', () => {
  it('counts PASS / FAIL / BLOCKED / ERROR separately, each once', () => {
    render(<StatusCounts results={[
      { passed: true, status: 'PASS' }, { passed: false, status: 'BLOCKED' },
      { passed: false, status: 'FAIL' }, { passed: false, status: 'ERROR' },
    ]} summary={{ total: 4, passed: 1, failed: 3 }} />)
    expect(count('PASS')).toMatch(/1/)
    expect(count('FAIL')).toMatch(/1/)
    expect(count('BLOCKED')).toMatch(/1/)
    expect(count('ERROR')).toMatch(/1/)
  })

  it('looks as before for LLM-only and legacy summaries', () => {
    render(<StatusCounts results={null} summary={{ total: 3, passed: 2, failed: 1 }} />)
    expect(count('PASS')).toMatch(/2/)
    expect(count('FAIL')).toMatch(/1/)
    expect(screen.queryByTestId('count-BLOCKED')).toBeNull()
    expect(screen.queryByTestId('count-ERROR')).toBeNull()
  })
})
