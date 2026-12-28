import React from 'react'
import { summarizeResults } from '../utils/resultStatus'

const ITEMS = [
  ['PASS', 'Passed', 'bg-green-500', 'text-green-400'],
  ['FAIL', 'Failed', 'bg-red-500', 'text-red-400'],
  ['BLOCKED', 'Blocked', 'bg-yellow-500', 'text-yellow-400'],
  ['ERROR', 'Error', 'bg-orange-500', 'text-orange-400'],
]

/**
 * Passed / Failed / Blocked / Error counts, each result counted once.
 * Blocked and Error appear when any result has that status, so LLM-only runs
 * look as before.
 */
export default function StatusCounts({ results, summary, compact = false }) {
  const counts = summarizeResults(results, summary)
  return (
    <>
      {ITEMS.filter(([key]) => key === 'PASS' || key === 'FAIL' || counts[key] > 0).map(([key, label, dot, text]) => (
        compact ? (
          <span key={key} data-testid={`count-${key}`}>
            <span className={`${text} font-semibold`}>{counts[key]}</span> {label.toLowerCase()}
          </span>
        ) : (
          <div key={key} className="flex items-center gap-2" data-testid={`count-${key}`}>
            <div className={`w-2 h-2 rounded-full ${dot}`} />
            <span className="text-text-tertiary">{label}:</span>
            <span className={`font-semibold ${text}`}>{counts[key]}</span>
          </div>
        )
      ))}
    </>
  )
}
