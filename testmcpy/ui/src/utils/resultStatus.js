// One status per test result, shared by the result cards and the summaries.
//
// Live tool-contract results carry ``status``/``contract.status``. Results
// replayed from run history only keep ``passed`` and ``evaluations``, so the
// status is re-derived from the tool-contract checks stored there. Anything
// else (LLM tests, older runs) is PASS when it passed and FAIL otherwise.
export const STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'ERROR']
// Worst first, matching the runner (testmcpy/evals/tool_contract.py).
const SEVERITY = ['ERROR', 'FAIL', 'BLOCKED']

export function resultStatus(result) {
  if (!result || typeof result !== 'object') return 'FAIL'
  if (STATUSES.includes(result.status)) return result.status
  if (STATUSES.includes(result.contract?.status)) return result.contract.status
  const checks = (result.evaluations || [])
    .filter((e) => typeof e?.evaluator === 'string' && e.evaluator.startsWith('tool_contract:'))
    .map((e) => e.details?.status)
  if (checks.length > 0) {
    const worst = SEVERITY.find((s) => checks.includes(s))
    if (worst) return worst
    if (checks.every((s) => s === 'PASS')) return 'PASS'
  }
  return result.passed ? 'PASS' : 'FAIL'
}

/**
 * Count results by status, each result exactly once. Without per-result data
 * (only a stored ``summary``) fall back to its passed/failed numbers.
 */
export function summarizeResults(results, summary = null) {
  const counts = { total: 0, PASS: 0, FAIL: 0, BLOCKED: 0, ERROR: 0 }
  if (Array.isArray(results) && results.length > 0) {
    for (const r of results) {
      counts[resultStatus(r)] += 1
      counts.total += 1
    }
    return counts
  }
  const passed = Number(summary?.passed) || 0
  const total = Number(summary?.total) || passed + (Number(summary?.failed) || 0)
  return { ...counts, total, PASS: passed, FAIL: Math.max(0, total - passed) }
}
