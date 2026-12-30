import React, { useState } from 'react'
import { resultStatus } from '../utils/resultStatus'
import { CheckCircle, XCircle, ChevronDown, ChevronRight, Terminal, ShieldAlert, AlertTriangle } from 'lucide-react'

// Direct tool-contract tests report PASS / FAIL / BLOCKED / ERROR. BLOCKED
// (permission denied) and ERROR (transport/timeout) are not assertion
// failures, so they get their own icon and label.
const STATUS_STYLES = {
  BLOCKED: { Icon: ShieldAlert, className: 'text-warning', badge: 'bg-warning/10 text-warning border-warning/30' },
  ERROR: { Icon: AlertTriangle, className: 'text-error', badge: 'bg-error/10 text-error border-error/30' },
}

/**
 * Collapsible test result panel showing test details
 * Displays test name, status, duration, cost, and expandable details
 */
function TestResultPanel({ result, initialExpanded = false }) {
  const [expanded, setExpanded] = useState(initialExpanded)
  // Also recovers BLOCKED/ERROR for history replays that only kept evaluations.
  const status = resultStatus(result)
  const special = STATUS_STYLES[status]
  const contract = result.contract

  return (
    <div className="border border-border rounded-lg overflow-hidden">
      {/* Header (always visible) */}
      <button type="button" aria-expanded={expanded}
        className="w-full text-left min-h-[44px] p-3 flex flex-wrap items-center justify-between cursor-pointer hover:bg-surface-hover transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <div className="flex flex-wrap min-w-0 items-center gap-3">
          {result.passed ? (
            <CheckCircle size={18} className="text-success flex-shrink-0" />
          ) : special ? (
            <special.Icon size={18} className={`${special.className} flex-shrink-0`} aria-label={status} />
          ) : (
            <XCircle size={18} className="text-error flex-shrink-0" />
          )}
          <span className="font-medium text-sm text-text-primary">{result.test_name}</span>
          {!special && <span className="text-xs font-semibold">{status}</span>}
          {special && (
            <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${special.badge}`}>
              {status}
            </span>
          )}
          {contract && (
            <span className="text-[10px] px-1.5 py-0.5 rounded border border-border text-text-tertiary">
              direct tool call · no LLM
            </span>
          )}
        </div>
        <div className="flex items-center gap-4 text-xs text-text-tertiary">
          {result.duration && (
            <span>{result.duration.toFixed(2)}s</span>
          )}
          {result.cost > 0 && (
            <span className="font-mono">${result.cost.toFixed(4)}</span>
          )}
          {expanded ? (
            <ChevronDown size={16} className="text-text-secondary" />
          ) : (
            <ChevronRight size={16} className="text-text-secondary" />
          )}
        </div>
      </button>

      {/* Details (collapsible) */}
      {expanded && (
        <div className="border-t border-border p-4 bg-surface-elevated space-y-3">
          {/* Reason */}
          {result.reason && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5">Result</h4>
              <p className="text-sm text-text-primary leading-relaxed">{result.reason}</p>
            </div>
          )}

          {/* Error */}
          {result.error && (
            <div>
              <h4 className="text-xs font-semibold text-error mb-1.5">Error</h4>
              <div className="p-3 bg-error/10 border border-error/30 rounded-lg">
                <p className="text-sm text-error font-mono">{result.error}</p>
              </div>
            </div>
          )}

          {/* Provider Logs */}
          {result.logs && result.logs.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5 flex items-center gap-1.5">
                <Terminal size={12} />
                Provider Logs ({result.logs.length})
              </h4>
              <div className="p-3 bg-surface rounded-lg border border-border max-h-64 overflow-y-auto">
                <pre className="text-xs font-mono text-text-secondary whitespace-pre-wrap">
                  {result.logs.map((log, idx) => (
                    <div key={idx} className={`leading-relaxed ${
                      log.includes('Error') || log.includes('❌') ? 'text-red-400' :
                      log.includes('Tool call') || log.includes('🔧') ? 'text-cyan-400' :
                      log.includes('✅') || log.includes('Parsed:') ? 'text-green-400' :
                      log.includes('Waiting') || log.includes('Running') ? 'text-yellow-400' :
                      'text-text-secondary'
                    }`}>
                      {log}
                    </div>
                  ))}
                </pre>
              </div>
            </div>
          )}

          {/* LLM Response */}
          {(result.response || result.llm_response) && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5">LLM Response</h4>
              <div className="p-3 bg-surface rounded-lg border border-border max-h-48 overflow-y-auto">
                <pre className="text-xs text-text-primary whitespace-pre-wrap font-mono">
                  {typeof (result.response || result.llm_response) === 'string'
                    ? (result.response || result.llm_response)
                    : JSON.stringify((result.response || result.llm_response), null, 2)}
                </pre>
              </div>
            </div>
          )}

          {/* Tool Calls */}
          {result.tool_calls && result.tool_calls.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5">
                Tool Calls ({result.tool_calls.length})
              </h4>
              <div className="space-y-2">
                {result.tool_calls.map((call, idx) => (
                  <div key={idx} className="p-3 bg-surface rounded-lg border border-border">
                    <div className="text-sm font-medium text-primary mb-1">{call.name}</div>
                    {call.arguments && (
                      <pre className="text-xs text-text-tertiary font-mono whitespace-pre-wrap">
                        {typeof call.arguments === 'string'
                          ? call.arguments
                          : JSON.stringify(call.arguments, null, 2)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Direct tool-contract result payload */}
          {contract && result.tool_results && result.tool_results.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5">
                Tool Result{contract.payload_source ? ` (${contract.payload_source})` : ''}
              </h4>
              <div className="p-3 bg-surface rounded-lg border border-border max-h-48 overflow-y-auto">
                <pre className="text-xs text-text-primary whitespace-pre-wrap font-mono">
                  {JSON.stringify(result.tool_results[0].content, null, 2)}
                </pre>
              </div>
            </div>
          )}

          {/* Tool Call Summary */}
          {result.tool_call_counts && (Object.keys(result.tool_call_counts).length > 1 || (result.false_positive_rate ?? 0) > 0) && (() => {
            const fpr = result.false_positive_rate ?? 0
            const totalCalls = Object.values(result.tool_call_counts).reduce((a, b) => a + b, 0)
            const nonPrimary = Math.min(totalCalls, Math.max(0, Math.round(fpr * totalCalls)))
            return (
              <div>
                <h4 className="text-xs font-semibold text-text-secondary mb-1.5">Tool Call Summary</h4>
                <div className="p-2 bg-surface rounded-lg border border-border text-xs text-text-secondary space-y-1">
                  <div>
                    {Object.entries(result.tool_call_counts)
                      .sort((a, b) => b[1] - a[1])
                      .map(([name, count]) => `${name} ×${count}`)
                      .join(', ')}
                  </div>
                  {fpr > 0 && (
                    <div className="text-warning">
                      False positive rate: {Math.round(fpr * 100)}%
                      {' '}({nonPrimary} of {totalCalls} calls were not the primary tool)
                    </div>
                  )}
                </div>
              </div>
            )
          })()}

          {/* Evaluator Details */}
          {result.evaluations && result.evaluations.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-text-secondary mb-1.5">
                Evaluators ({result.evaluations.length})
              </h4>
              <div className="space-y-2">
                {result.evaluations.map((evaluation, idx) => {
                  const failed = !evaluation.passed
                  return (
                    <div
                      key={idx}
                      className={`p-3 rounded-lg border ${
                        failed
                          ? 'bg-error/5 border-error/30'
                          : 'bg-surface border-border'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        {evaluation.passed ? (
                          <CheckCircle size={14} className="text-success mt-0.5 flex-shrink-0" />
                        ) : (
                          <XCircle size={14} className="text-error mt-0.5 flex-shrink-0" />
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between mb-1">
                            <span className={`text-sm font-medium ${
                              failed ? 'text-error' : 'text-text-primary'
                            }`}>
                              {evaluation.evaluator || evaluation.name || 'Unknown Evaluator'}
                            </span>
                            {evaluation.score !== undefined && (
                              <span className="text-xs text-text-tertiary font-mono">
                                Score: {(evaluation.score * 100).toFixed(0)}%
                              </span>
                            )}
                          </div>
                          {evaluation.reason && (
                            <p className={`text-xs leading-relaxed ${
                              failed ? 'text-error-light' : 'text-text-secondary'
                            }`}>
                              {evaluation.reason}
                            </p>
                          )}
                          {evaluation.details?.match_type && ['direct_prefixed', 'gateway', 'search'].includes(evaluation.details.match_type) && (
                            <p className="text-xs text-text-disabled mt-0.5 font-mono">
                              {evaluation.details.match_type === 'gateway'
                                ? `called via: ${evaluation.details.gateway} → ${evaluation.details.actual_name}  [gateway]`
                                : evaluation.details.match_type === 'search'
                                ? `searched via: ${evaluation.details.actual_name}  [search]`
                                : `called as: ${evaluation.details.actual_name}  [direct prefixed]`}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Metadata */}
          {(result.model || result.provider) && (
            <div className="pt-2 border-t border-border">
              <div className="flex gap-4 text-xs text-text-tertiary">
                {result.provider && (
                  <div>
                    <span className="text-text-disabled">Provider:</span>{' '}
                    <span className="text-text-secondary">{result.provider}</span>
                  </div>
                )}
                {result.model && (
                  <div>
                    <span className="text-text-disabled">Model:</span>{' '}
                    <span className="text-text-secondary">{result.model}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default TestResultPanel
