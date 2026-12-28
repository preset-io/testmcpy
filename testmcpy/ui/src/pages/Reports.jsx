import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import { useConfirm } from '../components/ConfirmDialog'
import { useNotification } from '../components/NotificationProvider'
import { useSearchParams, useNavigate, Link } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import TraceView from '../components/TraceView'
import Badge from '../components/Badge'
import ScoreBreakdown from '../components/ScoreBreakdown'
import { Skeleton, ListItemSkeleton } from '../components/SkeletonLoader'
import { formatDate, formatDuration, formatCost, formatTokens } from '../utils/formatters'
import {
  FileText,
  CheckCircle,
  XCircle,
  Clock,
  DollarSign,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Trash2,
  Server,
  Cpu,
  Zap,
  AlertTriangle,
  Hash,
  Wrench,
  MessageSquare,
  BarChart3,
  ClipboardCheck,
  Link2,
  Download,
  CheckSquare,
  Copy,
  Check,
  Ban,
  ArrowLeft,
} from 'lucide-react'

const AUTO_REFRESH_INTERVAL = 10000

function getPassRate(passed, total) {
  if (!total) return 0
  return (passed / total) * 100
}

function getPassRateColor(rate) {
  if (rate >= 90) return 'text-success'
  if (rate >= 70) return 'text-warning'
  return 'text-error'
}

function getPassRateBgColor(rate) {
  if (rate >= 90) return 'bg-success/20 text-success'
  if (rate >= 70) return 'bg-warning/20 text-warning'
  return 'bg-error/20 text-error'
}

function stripMcpPrefix(name) {
  if (!name) return name
  return name.replace(/^mcp__[^_]+__/, '')
}

// Long unbroken values (paths, ids, model names) must wrap instead of
// widening the page on small screens.
const WRAP_ANYWHERE = '[overflow-wrap:anywhere]'
// Touch-size controls below md; desktop keeps its compact sizing.
const TOUCH = 'min-h-[44px] md:min-h-0 coarse-touch'
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'

// Status of one test result as text. Tool-contract results carry an
// explicit PASS/FAIL/BLOCKED/ERROR status; others derive it.
export function getResultStatus(result) {
  const explicit = typeof result?.status === 'string' ? result.status.toUpperCase() : null
  if (['PASS', 'FAIL', 'BLOCKED', 'ERROR'].includes(explicit)) return explicit
  if (result?.passed) return 'PASS'
  if (result?.error) return 'ERROR'
  return 'FAIL'
}

const STATUS_STYLES = {
  PASS: { label: 'Pass', cls: 'bg-success/20 text-success', Icon: CheckCircle },
  FAIL: { label: 'Fail', cls: 'bg-error/20 text-error', Icon: XCircle },
  ERROR: { label: 'Error', cls: 'bg-error/20 text-error', Icon: AlertTriangle },
  BLOCKED: { label: 'Blocked', cls: 'bg-warning/20 text-warning', Icon: Ban },
}

function StatusBadge({ status, className = '' }) {
  const { cls, Icon } = STATUS_STYLES[status] || STATUS_STYLES.FAIL
  return (
    <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full flex-shrink-0 ${cls} ${className}`}>
      <Icon size={10} aria-hidden="true" /> {status}
    </span>
  )
}

// The tool most relevant to a result: the first call that errored, else the
// last call made.
function getPrimaryTool(result) {
  const calls = result?.tool_calls || []
  if (!calls.length) return null
  const errored = calls.find(c => c.is_error || c.result?.is_error)
  return stripMcpPrefix((errored || calls[calls.length - 1]).name)
}

function getFailureReason(result) {
  const failed = (result?.evaluations || []).filter(e => !e.passed)
  const reasons = failed.map(e => e.reason || e.evaluator || e.name).filter(Boolean)
  if (reasons.length) return reasons.join('; ')
  if (result?.error) return result.error
  return 'No reason recorded'
}

// Nearest ancestor that scrolls vertically (the list panel on desktop, the
// app's <main> on phones).
function getScrollParent(el) {
  let node = el
  while (node && node !== document.body) {
    const oy = window.getComputedStyle(node).overflowY
    if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight) return node
    node = node.parentElement
  }
  return el?.closest?.('main') || document.scrollingElement || document.documentElement
}

function isDesktopLayout() {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(min-width: 768px)').matches
}

// Collapsible section component
function CollapsibleSection({ title, icon: Icon, badge, defaultOpen = false, children, className = '' }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className={className}>
      <button
        className={`flex items-center gap-2 w-full text-left py-1.5 ${TOUCH} hover:text-text-primary transition-colors rounded ${FOCUS_RING}`}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? <ChevronDown size={14} className="text-text-tertiary flex-shrink-0" aria-hidden="true" /> : <ChevronRight size={14} className="text-text-tertiary flex-shrink-0" aria-hidden="true" />}
        {Icon && <Icon size={14} className="text-text-secondary flex-shrink-0" aria-hidden="true" />}
        <span className="text-xs font-semibold text-text-secondary uppercase tracking-wide">{title}</span>
        {badge !== undefined && (
          <Badge>{badge}</Badge>
        )}
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  )
}

// Tool call display
function ToolCallDisplay({ call, index }) {
  const [resultExpanded, setResultExpanded] = useState(false)
  const displayName = stripMcpPrefix(call.name)
  const args = call.arguments || call.input || {}
  const argsStr = typeof args === 'string' ? args : JSON.stringify(args, null, 2)
  const isEmptyArgs = !args || (typeof args === 'object' && Object.keys(args).length === 0)

  const result = call.result || call.output
  let resultStr = ''
  if (result) {
    if (typeof result === 'string') {
      resultStr = result
    } else if (result.content) {
      resultStr = typeof result.content === 'string' ? result.content : JSON.stringify(result.content, null, 2)
    } else {
      resultStr = JSON.stringify(result, null, 2)
    }
  }
  const isLongResult = resultStr.length > 300
  const isError = call.is_error || result?.is_error

  return (
    <div className="flex gap-2">
      <div className="flex flex-col items-center">
        <div className={`w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${isError ? 'bg-error/20' : 'bg-primary/20'}`}>
          <Wrench size={10} className={isError ? 'text-error' : 'text-primary'} />
        </div>
        {/* connector line */}
        <div className="w-px flex-1 bg-border" />
      </div>
      <div className="flex-1 pb-3 min-w-0">
        <div className="flex items-center gap-2 mb-1">
          <span className={`font-mono text-sm font-medium text-primary min-w-0 ${WRAP_ANYWHERE}`}>{displayName}</span>
          {isError && <Badge variant="error">error</Badge>}
        </div>
        {!isEmptyArgs && (
          <pre
            className={`text-xs font-mono bg-surface p-2 rounded border border-border overflow-x-auto max-w-full mb-2 text-text-secondary ${FOCUS_RING}`}
            tabIndex={0}
            aria-label={`Arguments for ${displayName}`}
          >
            {argsStr}
          </pre>
        )}
        {isEmptyArgs && (
          <span className="text-xs text-text-disabled font-mono">(no arguments)</span>
        )}
        {resultStr && (
          <div className="mt-2">
            <span className="text-xs text-text-tertiary">Result:</span>
            {isLongResult && !resultExpanded ? (
              <div>
                <pre className="text-xs font-mono bg-surface p-2 rounded border border-border mt-1 text-text-secondary max-w-full max-h-24 overflow-hidden">
                  {resultStr.substring(0, 300)}...
                </pre>
                <button
                  className={`text-xs text-primary hover:underline mt-1 ${TOUCH} ${FOCUS_RING}`}
                  onClick={() => setResultExpanded(true)}
                >
                  Show full result ({resultStr.length.toLocaleString()} chars)
                </button>
              </div>
            ) : (
              <pre
                className={`text-xs font-mono bg-surface p-2 rounded border border-border overflow-x-auto mt-1 max-w-full max-h-96 overflow-y-auto ${FOCUS_RING} ${isError ? 'text-error' : 'text-text-secondary'}`}
                tabIndex={0}
                aria-label={`Result of ${displayName}`}
              >
                {resultStr}
              </pre>
            )}
            {isLongResult && resultExpanded && (
              <button
                className={`text-xs text-primary hover:underline mt-1 ${TOUCH} ${FOCUS_RING}`}
                onClick={() => setResultExpanded(false)}
              >
                Collapse
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// Re-run modal for editing and re-running a test case
function RerunModal({ result, onClose }) {
  const textareaRef = useRef(null)
  useEffect(() => {
    textareaRef.current?.focus()
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  const [prompt, setPrompt] = useState(result.prompt || result.test_prompt || '')
  const [running, setRunning] = useState(false)
  const [rerunResult, setRerunResult] = useState(null)
  const [error, setError] = useState(null)

  const handleRerun = async () => {
    if (!prompt.trim()) return
    setRunning(true)
    setError(null)
    setRerunResult(null)

    try {
      const res = await fetch('/api/tests/run-single', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: prompt.trim(),
          evaluators: (result.evaluations || []).map(e => ({
            name: e.evaluator || e.name || 'execution_successful',
            args: e.args || {},
          })),
        }),
      })

      const data = await res.json()
      if (data.error) {
        setError(data.error)
      } else {
        setRerunResult(data.result || data)
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="rerun-dialog-title">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
      <div className="relative w-full max-w-2xl max-h-[80vh] bg-surface-elevated border border-border rounded-xl shadow-strong overflow-hidden flex flex-col">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
          <h3 id="rerun-dialog-title" className={`font-semibold text-text-primary min-w-0 ${WRAP_ANYWHERE}`}>Edit & Re-run: {result.test_name}</h3>
          <button onClick={onClose} aria-label="Close" className={`p-1 min-w-[44px] min-h-[44px] md:min-w-0 md:min-h-0 coarse-touch-square flex items-center justify-center flex-shrink-0 hover:bg-surface-hover rounded text-text-tertiary ${FOCUS_RING}`}>
            <XCircle size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 overflow-auto p-4 space-y-4">
          <div>
            <label htmlFor="rerun-prompt" className="block text-xs font-semibold text-text-secondary mb-1">Prompt</label>
            <textarea
              id="rerun-prompt"
              ref={textareaRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="input w-full text-sm"
              rows={4}
              placeholder="Enter test prompt..."
            />
          </div>

          <button
            onClick={handleRerun}
            disabled={running || !prompt.trim()}
            className={`btn btn-primary text-sm ${TOUCH}`}
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
            <span>{running ? 'Running...' : 'Re-run Test'}</span>
          </button>

          {error && (
            <div role="alert" className={`p-3 bg-error/10 border border-error/30 rounded-lg text-sm text-error ${WRAP_ANYWHERE}`}>
              {error}
            </div>
          )}

          {/* Side-by-side comparison */}
          {rerunResult && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-3 rounded-lg border border-border bg-surface">
                <h4 className="text-xs font-semibold text-text-tertiary uppercase mb-2">Original</h4>
                <div className="flex items-center gap-2 mb-2">
                  {result.passed ? (
                    <span className="flex items-center gap-1 text-xs text-success"><CheckCircle size={12} /> PASS</span>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-error"><XCircle size={12} /> FAIL</span>
                  )}
                  <span className="text-xs text-text-tertiary font-mono">{(result.score ?? (result.passed ? 1 : 0)).toFixed(2)}</span>
                </div>
                {result.error && <p className="text-xs text-error">{result.error}</p>}
              </div>
              <div className="p-3 rounded-lg border border-border bg-surface">
                <h4 className="text-xs font-semibold text-text-tertiary uppercase mb-2">Re-run</h4>
                <div className="flex items-center gap-2 mb-2">
                  {rerunResult.passed ? (
                    <span className="flex items-center gap-1 text-xs text-success"><CheckCircle size={12} /> PASS</span>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-error"><XCircle size={12} /> FAIL</span>
                  )}
                  <span className="text-xs text-text-tertiary font-mono">{(rerunResult.score ?? (rerunResult.passed ? 1 : 0)).toFixed(2)}</span>
                </div>
                {rerunResult.error && <p className="text-xs text-error">{rerunResult.error}</p>}
                {rerunResult.duration && (
                  <p className="text-xs text-text-tertiary">{formatDuration(rerunResult.duration)}</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// Per-test expandable card
function TestResultCard({ result, providerHint, onFpToggle, cardId }) {
  const [expanded, setExpanded] = useState(!result.passed)
  const [showRerun, setShowRerun] = useState(false)
  const rerunButtonRef = useRef(null)
  const status = getResultStatus(result)
  const closeRerun = useCallback(() => {
    setShowRerun(false)
    requestAnimationFrame(() => rerunButtonRef.current?.focus())
  }, [])
  const [fpLoading, setFpLoading] = useState(false)
  const score = result.score !== undefined ? result.score : (result.passed ? 1.0 : 0.0)
  const breakdown = result.score_breakdown || null
  const toolCalls = result.tool_calls || []
  const evaluations = result.evaluations || []
  const evalsPassed = evaluations.filter(e => e.passed).length
  const failedEvals = evaluations.filter(e => !e.passed)
  const hasPenalty = !!breakdown && breakdown.penalty_source && breakdown.final_score < breakdown.base_score - 0.0001

  // One-sentence plain-English verdict so users don't have to decode the
  // score themselves. Covers the subtle "passed but lost points to extra
  // tool calls" case that the bare number hides.
  let verdictText
  if (result.passed) {
    verdictText = hasPenalty
      ? 'All checks passed, but points were lost to unexpected tool calls.'
      : 'All evaluator checks passed.'
  } else {
    const names = failedEvals.map(e => e.evaluator || e.name).filter(Boolean)
    verdictText = names.length
      ? `Failed: ${names.join(', ')}.`
      : 'Failed — see the breakdown below.'
  }
  const tokenUsage = result.token_usage?.total || result.token_usage?.input_tokens
    ? (result.token_usage.total || ((result.token_usage.input_tokens || 0) + (result.token_usage.output_tokens || 0)))
    : null

  // Find prompt from result - it may be in different places depending on data shape
  const prompt = result.prompt || result.test_prompt || null

  // The chatbot/assistant provider's endpoint doesn't return cost or
  // token counts. Showing "$0.00" / "0 tokens" reads as "the run was
  // free" which misleads users (SC-108367 #2). Treat these as
  // "not tracked" and render an em-dash with a tooltip instead.
  const isChatbotProvider = providerHint === 'assistant' || providerHint === 'chatbot'
  const costNotTracked = isChatbotProvider && (!result.cost || result.cost === 0)
  const tokensNotTracked = isChatbotProvider && !tokenUsage
  const hasResponse = !!(result.response || result.llm_response)

  // False positive state (optimistic)
  const [isFp, setIsFp] = useState(!!(result.manual_false_positive))
  const [fpRate, setFpRate] = useState(result.false_positive_rate ?? 0)
  const showFpBadge = isFp

  const handleFpToggle = async (e) => {
    e.stopPropagation()
    if (!result.id && !result.question_id) return
    const questionId = result.id || result.question_id
    const newValue = !isFp
    setIsFp(newValue)
    setFpLoading(true)
    try {
      await fetch(`/api/metrics/question/${questionId}/false-positive?is_false_positive=${newValue}`, { method: 'PATCH' })
      if (onFpToggle) onFpToggle(questionId, newValue)
    } catch (err) {
      // revert on error
      setIsFp(!newValue)
    } finally {
      setFpLoading(false)
    }
  }

  return (
    <div id={cardId} className={`border rounded-lg overflow-hidden ${result.passed ? 'border-border' : 'border-error/50 bg-error/5'}`}>
      {/* Header row — stacks on phones so names and actions never clip */}
      <div
        className="p-3 flex flex-col md:flex-row md:items-center md:justify-between gap-2 md:gap-0 cursor-pointer hover:bg-surface-hover transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <button
          type="button"
          className={`flex items-center gap-3 min-w-0 flex-1 text-left rounded ${TOUCH} ${FOCUS_RING}`}
          aria-expanded={expanded}
          onClick={(e) => { e.stopPropagation(); setExpanded(!expanded) }}
        >
          {expanded
            ? <ChevronDown size={14} className="text-text-tertiary flex-shrink-0" aria-hidden="true" />
            : <ChevronRight size={14} className="text-text-tertiary flex-shrink-0" aria-hidden="true" />
          }
          <span className={`font-medium text-sm text-text-primary min-w-0 ${WRAP_ANYWHERE} md:truncate`} title={result.test_name}>{result.test_name}</span>
          <StatusBadge status={status} />
          {showFpBadge && (
            <span className="text-xs px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-600 dark:text-yellow-400 flex-shrink-0 font-semibold" title="Marked as false positive">
              FP
            </span>
          )}
        </button>
        <div className="flex items-center flex-wrap gap-3 text-xs text-text-tertiary md:flex-shrink-0 pl-6 md:pl-0 md:ml-2">
          <span
            className={`font-mono ${hasPenalty ? 'text-warning' : ''}`}
            title={
              hasPenalty
                ? `Final score after a false-positive tool-call penalty. Base (evaluator average) was ${breakdown.base_score.toFixed(2)}; expand for the breakdown.`
                : 'Final score = average of all evaluator scores (0.00–1.00). Expand for the breakdown.'
            }
          >
            <span className="text-text-disabled">score </span>
            {score.toFixed(2)}
            <span className="text-text-disabled">/1.00</span>
            {hasPenalty && <Zap size={10} className="inline ml-0.5 -mt-0.5" />}
          </span>
          {result.cost > 0 ? (
            <span className="font-mono" title="Estimated LLM call cost">{formatCost(result.cost)}</span>
          ) : costNotTracked ? (
            <span className="font-mono text-text-disabled" title="Cost not reported by the chatbot/assistant provider">— cost</span>
          ) : null}
          {tokenUsage ? (
            <span className="font-mono" title="Total tokens (input + output)">{formatTokens(tokenUsage)}</span>
          ) : tokensNotTracked ? (
            <span className="font-mono text-text-disabled" title="Token counts not reported by the chatbot/assistant provider">— tokens</span>
          ) : null}
          <span title="Wall-clock duration of the test (excluding wait times)">{formatDuration(result.duration)}</span>
          {(result.id || result.question_id) && (
            <button
              onClick={handleFpToggle}
              disabled={fpLoading}
              aria-label={`${isFp ? 'Unmark' : 'Mark'} ${result.test_name} as false positive`}
              aria-pressed={isFp}
              className={`px-2 py-0.5 ${TOUCH} rounded text-[10px] font-medium transition-colors ${FOCUS_RING} ${
                isFp
                  ? 'bg-yellow-500/20 text-yellow-600 dark:text-yellow-400 hover:bg-yellow-500/30'
                  : 'bg-surface border border-border text-text-disabled hover:text-text-secondary'
              }`}
              title={isFp ? 'Unmark as False Positive' : 'Mark as False Positive'}
            >
              {fpLoading ? '...' : isFp ? 'Unmark FP' : 'Mark as FP'}
            </button>
          )}
          <button
            ref={rerunButtonRef}
            onClick={(e) => { e.stopPropagation(); setShowRerun(true) }}
            className={`px-2 py-0.5 ${TOUCH} rounded bg-primary/10 text-primary hover:bg-primary/20 transition-colors text-[10px] font-medium ${FOCUS_RING}`}
            title="Edit & Re-run"
            aria-label={`Edit and re-run ${result.test_name}`}
          >
            Re-run
          </button>
        </div>
      </div>
      {showRerun && <RerunModal result={result} onClose={closeRerun} />}

      {/* Expanded content */}
      {expanded && (
        <div className="border-t border-border bg-surface-elevated px-3 md:px-4 py-3 space-y-4 min-w-0">
          {/* Verdict banner — the one-glance "what happened and why" so the
              user doesn't have to decode the raw score. Prompt → Answer →
              Why-this-score follow below in that order. */}
          <div className={`flex items-start gap-2.5 p-3 rounded-lg border ${
            result.passed ? 'bg-success/5 border-success/30' : 'bg-error/5 border-error/30'
          }`}>
            {result.passed
              ? <CheckCircle size={18} className="text-success flex-shrink-0 mt-0.5" />
              : <XCircle size={18} className="text-error flex-shrink-0 mt-0.5" />}
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className={`text-sm font-semibold ${result.passed ? 'text-success' : status === 'BLOCKED' ? 'text-warning' : 'text-error'}`}>
                  {status}
                </span>
                <span className="font-mono text-sm">
                  <span className={result.passed && !hasPenalty ? 'text-success' : hasPenalty ? 'text-warning' : 'text-error'}>
                    {score.toFixed(2)}
                  </span>
                  <span className="text-text-disabled"> / 1.00</span>
                </span>
              </div>
              <p className={`text-sm text-text-secondary mt-0.5 ${WRAP_ANYWHERE}`}>{verdictText}</p>
            </div>
          </div>

          {/* Prompt — surfaced at the top so users can see what the
              test actually asked for at a glance. Missing for old runs
              saved before SC-108367 — show a "(not recorded)" hint then
              rather than silently omitting the section so users know
              what they're missing. */}
          <div>
            <p className="text-xs font-semibold text-primary uppercase tracking-wide mb-1 flex items-center gap-1.5">
              <MessageSquare size={12} />
              User Prompt
            </p>
            {prompt ? (
              <p className={`text-sm text-text-primary bg-surface p-3 rounded border border-primary/30 whitespace-pre-wrap ${WRAP_ANYWHERE}`}>
                {prompt}
              </p>
            ) : (
              <p className={`text-xs italic text-text-disabled bg-surface p-2 rounded border border-border ${WRAP_ANYWHERE}`}>
                Prompt not recorded for this run. Open <span className="font-mono">{result.test_name}</span> in the
                test YAML to see what was asked, or re-run the test with v0.7.24+ to capture it.
              </p>
            )}
          </div>

          {/* Assistant Response — the most relevant signal for chatbot
              tests. Default-OPEN so users don't have to click. */}
          {hasResponse ? (
            <CollapsibleSection
              title="Assistant Response"
              icon={MessageSquare}
              defaultOpen={true}
            >
              <div className={`prose prose-sm dark:prose-invert max-w-none min-w-0 p-3 bg-surface rounded-lg border border-success/30 max-h-96 overflow-y-auto ${WRAP_ANYWHERE} [&_pre]:max-w-full [&_pre]:overflow-x-auto`}>
                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                  {typeof (result.response || result.llm_response) === 'string'
                    ? (result.response || result.llm_response)
                    : JSON.stringify((result.response || result.llm_response), null, 2)}
                </ReactMarkdown>
              </div>
            </CollapsibleSection>
          ) : (
            <div>
              <p className="text-xs font-semibold text-text-secondary uppercase tracking-wide mb-1 flex items-center gap-1.5">
                <MessageSquare size={12} />
                Assistant Response
              </p>
              <p className="text-xs italic text-text-disabled bg-surface p-2 rounded border border-warning/30">
                Empty response.
                {toolCalls.length > 0
                  ? ` The assistant ran ${toolCalls.length} tool call${toolCalls.length === 1 ? '' : 's'} but never produced final text — see tool calls below.`
                  : ' The assistant produced no text and made no tool calls — likely a guardrail refusal or backend error.'}
              </p>
            </div>
          )}

          {/* Why this score — authoritative explainer (base × penalty =
              final) so the number is never a mystery. */}
          {breakdown && <ScoreBreakdown breakdown={breakdown} />}

          {/* Failure Reason - show prominently for failed tests */}
          {!result.passed && failedEvals.length > 0 && (
            <div className="p-3 bg-error/10 border border-error/30 rounded-lg">
              <div className="flex items-center gap-2 mb-2">
                <AlertTriangle size={14} className="text-error" />
                <span className="text-xs font-semibold text-error uppercase tracking-wide">Failure Reason</span>
              </div>
              <div className="space-y-1">
                {failedEvals.map((ev, idx) => (
                  <div key={idx} className="flex items-start gap-2">
                    <XCircle size={12} className="text-error mt-0.5 flex-shrink-0" />
                    <div className={`min-w-0 ${WRAP_ANYWHERE}`}>
                      <span className="text-sm font-medium text-error">{ev.evaluator || ev.name}</span>
                      {ev.reason && <span className="text-sm text-error/80"> — {ev.reason}</span>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Error */}
          {result.error && (
            <div className="p-3 bg-error/10 border border-error/30 rounded-lg">
              <div className="flex items-center gap-2 mb-1">
                <AlertTriangle size={14} className="text-error" />
                <span className="text-xs font-semibold text-error uppercase tracking-wide">Error</span>
              </div>
              <p className={`text-sm text-error font-mono ${WRAP_ANYWHERE}`}>{result.error}</p>
            </div>
          )}

          {/* Tool Calls */}
          {toolCalls.length > 0 && (
            <CollapsibleSection
              title="Tool Calls"
              icon={Wrench}
              badge={toolCalls.length}
              defaultOpen={true}
            >
              <div className="pl-1">
                {toolCalls.map((call, idx) => (
                  <ToolCallDisplay key={idx} call={call} index={idx} />
                ))}
              </div>
            </CollapsibleSection>
          )}

          {/* (Assistant Response section moved above the tool calls
              so the "what did the model say" answer is the FIRST thing
              the user sees after the prompt.) */}

          {/* Evaluations */}
          {evaluations.length > 0 && (
            <CollapsibleSection
              title="Evaluations"
              icon={ClipboardCheck}
              badge={`${evalsPassed}/${evaluations.length} passed`}
              defaultOpen={!result.passed}
            >
              <div className="space-y-1.5">
                {evaluations.map((ev, idx) => (
                  <div
                    key={idx}
                    className={`flex items-start gap-2 p-2 rounded-lg border ${
                      ev.passed
                        ? 'border-border bg-surface'
                        : 'border-error/30 bg-error/5'
                    }`}
                  >
                    {ev.passed ? (
                      <CheckCircle size={14} className="text-success mt-0.5 flex-shrink-0" />
                    ) : (
                      <XCircle size={14} className="text-error mt-0.5 flex-shrink-0" />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-sm font-medium min-w-0 ${WRAP_ANYWHERE} ${ev.passed ? 'text-text-primary' : 'text-error'}`}>
                          {ev.evaluator || ev.name || 'Unknown'}
                        </span>
                        {ev.score !== undefined && (
                          <span className="text-xs text-text-tertiary font-mono">
                            {(ev.score * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                      {ev.reason && (
                        <p className={`text-xs mt-0.5 ${WRAP_ANYWHERE} ${ev.passed ? 'text-text-secondary' : 'text-error/80'}`}>
                          {ev.reason}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </CollapsibleSection>
          )}

          {/* Metrics */}
          <CollapsibleSection
            title="Metrics"
            icon={BarChart3}
            defaultOpen={false}
          >
            <div className="flex flex-wrap gap-4 text-sm">
              <div className="flex items-center gap-1.5">
                <DollarSign size={14} className="text-text-tertiary" />
                <span className="text-text-secondary">Cost:</span>
                <span className="font-mono text-text-primary">{formatCost(result.cost)}</span>
              </div>
              {tokenUsage && (
                <div className="flex items-center gap-1.5">
                  <Hash size={14} className="text-text-tertiary" />
                  <span className="text-text-secondary">Tokens:</span>
                  <span className="font-mono text-text-primary">{tokenUsage.toLocaleString()}</span>
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <Clock size={14} className="text-text-tertiary" />
                <span className="text-text-secondary">Duration:</span>
                <span className="font-mono text-text-primary">{formatDuration(result.duration)}</span>
              </div>
              {result.token_usage?.input_tokens && (
                <div className="flex items-center gap-1.5">
                  <span className="text-text-secondary">Input:</span>
                  <span className="font-mono text-text-primary">{result.token_usage.input_tokens.toLocaleString()}</span>
                </div>
              )}
              {result.token_usage?.output_tokens && (
                <div className="flex items-center gap-1.5">
                  <span className="text-text-secondary">Output:</span>
                  <span className="font-mono text-text-primary">{result.token_usage.output_tokens.toLocaleString()}</span>
                </div>
              )}
            </div>
          </CollapsibleSection>

          {/* Provider Logs */}
          {result.logs && result.logs.length > 0 && (
            <CollapsibleSection
              title="Provider Logs"
              badge={result.logs.length}
              defaultOpen={false}
            >
              <div className="p-3 bg-surface rounded-lg border border-border max-h-64 overflow-y-auto">
                <pre className={`text-xs font-mono whitespace-pre-wrap ${WRAP_ANYWHERE}`}>
                  {result.logs.map((log, idx) => (
                    <div key={idx} className={`leading-relaxed ${
                      log.includes('Error') || log.includes('error') ? 'text-red-400' :
                      log.includes('Tool call') || log.includes('tool') ? 'text-cyan-400' :
                      log.includes('success') || log.includes('Parsed') ? 'text-green-400' :
                      'text-text-secondary'
                    }`}>
                      {log}
                    </div>
                  ))}
                </pre>
              </div>
            </CollapsibleSection>
          )}
        </div>
      )}
    </div>
  )
}

// Smoke Test Result Card Component
function SmokeTestResultCard({ result }) {
  const [expanded, setExpanded] = useState(!result.success)

  return (
    <div className={`border rounded-lg overflow-hidden ${
      result.success ? 'border-border' : 'border-error/30'
    }`}>
      <button
        type="button"
        className={`w-full text-left p-3 ${TOUCH} flex items-center justify-between gap-2 cursor-pointer hover:bg-surface-hover ${FOCUS_RING}`}
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <div className="flex items-center gap-3 min-w-0">
          {result.success ? (
            <CheckCircle size={16} className="text-success flex-shrink-0" aria-hidden="true" />
          ) : (
            <XCircle size={16} className="text-error flex-shrink-0" aria-hidden="true" />
          )}
          <span className={`font-medium min-w-0 ${WRAP_ANYWHERE}`}>{result.test_name}</span>
          <span className={`text-xs px-1.5 py-0.5 rounded flex-shrink-0 ${result.success ? 'bg-success/20 text-success' : 'bg-error/20 text-error'}`}>
            {result.success ? 'PASS' : 'FAIL'}
          </span>
        </div>
        <div className="flex items-center gap-3 text-xs text-text-tertiary flex-shrink-0">
          <span>{result.duration_ms?.toFixed(0)}ms</span>
          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </div>
      </button>

      {expanded && (
        <div className="px-3 pb-3 border-t border-border bg-surface-elevated">
          {result.error_message && (
            <div className="mt-3 p-2 bg-error/10 border border-error/30 rounded">
              <p className="text-xs font-medium text-error mb-1">Error</p>
              <p className={`text-sm text-error ${WRAP_ANYWHERE}`}>{result.error_message}</p>
            </div>
          )}

          {result.tool_input && (
            <div className="mt-3">
              <p className="text-xs font-medium text-text-secondary mb-1">Input</p>
              <pre className={`text-xs bg-surface p-2 rounded border border-border overflow-auto max-w-full max-h-32 ${FOCUS_RING}`} tabIndex={0} aria-label="Tool input">
                {JSON.stringify(result.tool_input, null, 2)}
              </pre>
            </div>
          )}

          {result.tool_output !== undefined && result.tool_output !== null && (
            <div className="mt-3">
              <p className="text-xs font-medium text-text-secondary mb-1">Output</p>
              <pre className={`text-xs bg-surface p-2 rounded border border-border overflow-auto max-w-full max-h-48 ${FOCUS_RING}`} tabIndex={0} aria-label="Tool output">
                {typeof result.tool_output === 'string'
                  ? result.tool_output.substring(0, 2000)
                  : JSON.stringify(result.tool_output, null, 2)?.substring(0, 2000)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Reports() {
  const [confirmAction, confirmElement] = useConfirm()
  const { success: notifySuccess, error: notifyError, warning: notifyWarning, info: notifyInfo } = useNotification()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const [activeTab, setActiveTab] = useState('tests')
  // List freshness: when a refresh fails we keep the last good list and say so
  const [listError, setListError] = useState(null)
  const [lastUpdated, setLastUpdated] = useState(null)
  const [detailsError, setDetailsError] = useState(null)
  // Mirrors selectedRun for effects that must not re-run on every selection
  const selectedRunRef = useRef(null)
  // True when opening a run pushed a history entry (so Back can pop it)
  const pushedRunEntry = useRef(false)
  // List scroll position + run to refocus when returning from a run
  const listRestore = useRef(null)
  const listPanelRef = useRef(null)
  const detailHeadingRef = useRef(null)
  const detailPanelRef = useRef(null)
  const focusDetailOnLoad = useRef(false)
  const [testRuns, setTestRuns] = useState([])
  const [smokeReports, setSmokeReports] = useState([])
  const [loading, setLoading] = useState(true)
  const [runsTotal, setRunsTotal] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadedCountRef = useRef(0)
  const [selectedRun, setSelectedRun] = useState(null)
  const [runDetails, setRunDetails] = useState(null)
  const [loadingDetails, setLoadingDetails] = useState(false)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [showTrace, setShowTrace] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const [filterStatus, setFilterStatus] = useState('all') // all, pass, fail
  const [filterSearch, setFilterSearch] = useState('')
  // Server-side filters
  const [filterModel, setFilterModel] = useState('')
  const [filterProvider, setFilterProvider] = useState('')
  const [filterTestFile, setFilterTestFile] = useState('')
  const [filterOptions, setFilterOptions] = useState({ models: [], providers: [], test_files: [] })
  // Bulk selection
  const [selectMode, setSelectMode] = useState(false)
  const [selectedRuns, setSelectedRuns] = useState(new Set())
  // Empty-state copyable command
  const [copiedCmd, setCopiedCmd] = useState(false)
  const autoRefreshRef = useRef(null)
  const deepLinkProcessed = useRef(false)
  // run_id/report_id of a deep-linked run whose list item still needs to be
  // scrolled into view once it renders (cleared after the scroll happens)
  const pendingScrollRunId = useRef(null)

  const loadFilterOptions = useCallback(async () => {
    try {
      const res = await fetch('/api/results/filters')
      if (res.ok) {
        const data = await res.json()
        setFilterOptions(data)
      }
    } catch (error) {
      console.error('Failed to load filter options:', error)
    }
  }, [])

  const loadTestRuns = useCallback(async () => {
    try {
      // Refetch everything loaded so far so auto-refresh doesn't collapse
      // previously loaded pages back to the first one
      const params = new URLSearchParams({ limit: String(Math.max(100, loadedCountRef.current)) })
      if (filterModel) params.set('model', filterModel)
      if (filterProvider) params.set('provider', filterProvider)
      if (filterTestFile) params.set('test_file', filterTestFile)
      const res = await fetch(`/api/results/list?${params}`)
      if (res.ok) {
        const data = await res.json()
        const runs = data.runs || []
        setTestRuns(runs)
        loadedCountRef.current = runs.length
        setRunsTotal(data.total ?? runs.length)
        setListError(null)
        setLastUpdated(new Date())
      } else {
        setListError(`HTTP ${res.status}`)
      }
    } catch (error) {
      console.error('Failed to load test runs:', error)
      setListError(error?.message || 'Network error')
    }
  }, [filterModel, filterProvider, filterTestFile])

  const loadMoreRuns = useCallback(async () => {
    setLoadingMore(true)
    try {
      const params = new URLSearchParams({
        limit: '100',
        offset: String(loadedCountRef.current),
      })
      if (filterModel) params.set('model', filterModel)
      if (filterProvider) params.set('provider', filterProvider)
      if (filterTestFile) params.set('test_file', filterTestFile)
      const res = await fetch(`/api/results/list?${params}`)
      if (res.ok) {
        const data = await res.json()
        const next = data.runs || []
        // New runs arriving between pages shift offset-based pagination —
        // dedupe by run_id so rows (and React keys) never repeat.
        setTestRuns(prev => {
          const seen = new Set(prev.map(r => r.run_id))
          return [...prev, ...next.filter(r => !seen.has(r.run_id))]
        })
        loadedCountRef.current += next.length
        setRunsTotal(data.total ?? loadedCountRef.current)
      }
    } catch (error) {
      console.error('Failed to load more runs:', error)
    } finally {
      setLoadingMore(false)
    }
  }, [filterModel, filterProvider, filterTestFile])

  const loadSmokeReports = useCallback(async () => {
    try {
      const res = await fetch('/api/smoke-reports/list?limit=50')
      if (res.ok) {
        const data = await res.json()
        setSmokeReports(data.reports || [])
      }
    } catch (error) {
      console.error('Failed to load smoke reports:', error)
    }
  }, [])

  const loadAllReports = useCallback(async (showSpinner = true) => {
    if (showSpinner) setLoading(true)
    await Promise.all([loadTestRuns(), loadSmokeReports(), loadFilterOptions()])
    if (showSpinner) setLoading(false)
  }, [loadTestRuns, loadSmokeReports, loadFilterOptions])

  // Initial load — run once
  const initialLoadDone = useRef(false)
  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true
      loadAllReports()
    }
  }, [loadAllReports])

  // Reload only test runs when filters change (skip smoke/filters refetch)
  const filtersInitialized = useRef(false)
  useEffect(() => {
    if (!filtersInitialized.current) {
      filtersInitialized.current = true
      return  // skip first render — initial load handles it
    }
    loadedCountRef.current = 0  // filters changed — start from the first page
    loadTestRuns()
  }, [filterModel, filterProvider, filterTestFile]) // eslint-disable-line react-hooks/exhaustive-deps

  // Deep-link: load run from URL params after data loads
  useEffect(() => {
    if (deepLinkProcessed.current) return
    if (loading) return
    // Only the URL present at first load is a deep link; later run params
    // come from clicks or Back/Forward and are handled by the sync effect.
    deepLinkProcessed.current = true
    const runParam = searchParams.get('run')
    const typeParam = searchParams.get('type') || 'tests'
    if (runParam) {
      pendingScrollRunId.current = runParam
      setActiveTab(typeParam)
      loadRunDetails(runParam, typeParam)
    }
  }, [loading, searchParams])

  // Scroll the deep-linked run's list item into view once it renders.
  // Used as a callback ref on each list item; inline arrows re-fire on every
  // render, so this also catches items that appear after the deep-link effect.
  const scrollPendingRunIntoView = (el, id) => {
    if (el && id && pendingScrollRunId.current === id) {
      pendingScrollRunId.current = null
      el.scrollIntoView?.({ block: 'center' })
    }
  }

  // Update URL when selecting a run. Opening a run from the list pushes a
  // history entry so the browser/phone Back button returns to the list;
  // switching between runs replaces it.
  const selectRun = useCallback((runId, type) => {
    const fromList = !selectedRunRef.current
    if (fromList && listPanelRef.current) {
      const scroller = getScrollParent(listPanelRef.current)
      listRestore.current = { scroller, top: scroller?.scrollTop || 0, runId }
    } else if (listRestore.current) {
      listRestore.current.runId = runId
    }
    pushedRunEntry.current = fromList || pushedRunEntry.current
    setSearchParams({ run: runId, type }, { replace: !fromList })
    loadRunDetails(runId, type)
    // On phones the list is replaced by the run: start it at the top and move
    // focus to its heading once it has loaded.
    if (fromList && !isDesktopLayout()) {
      focusDetailOnLoad.current = true
      requestAnimationFrame(() => {
        const scroller = listRestore.current?.scroller
        if (scroller) scroller.scrollTop = 0
      })
    }
  }, [setSearchParams])

  useEffect(() => {
    if (!focusDetailOnLoad.current || loadingDetails) return
    if (!selectedRun) {
      focusDetailOnLoad.current = false
      return
    }
    const target = detailHeadingRef.current || detailPanelRef.current
    if (target) {
      focusDetailOnLoad.current = false
      target.focus({ preventScroll: true })
    }
  }, [loadingDetails, runDetails, detailsError, selectedRun])

  const clearSelection = useCallback(() => {
    selectedRunRef.current = null
    setSelectedRun(null)
    setRunDetails(null)
    setDetailsError(null)
    setLoadingDetails(false)
  }, [])

  // "Back to list": pop our own history entry when we pushed one, otherwise
  // (deep link) just drop the run param. Filters live in component state, so
  // they are untouched either way.
  const backToList = useCallback(() => {
    if (pushedRunEntry.current) {
      pushedRunEntry.current = false
      navigate(-1)
    } else {
      clearSelection()
      setSearchParams({}, { replace: true })
    }
  }, [navigate, clearSelection, setSearchParams])

  // Keep the selection in sync with the URL (browser Back/Forward).
  const runParam = searchParams.get('run')
  const typeParam = searchParams.get('type') || 'tests'
  useEffect(() => {
    if (loading) return
    const current = selectedRunRef.current
    if (!runParam) {
      if (current) {
        pushedRunEntry.current = false
        clearSelection()
      }
      return
    }
    if (current?.id !== runParam) {
      setActiveTab(typeParam)
      loadRunDetails(runParam, typeParam)
    }
  }, [runParam, loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Returning to the list: restore its scroll position and focus the run
  // that was open, after the list is visible again.
  useLayoutEffect(() => {
    if (selectedRun || !listRestore.current) return
    const { scroller, top, runId } = listRestore.current
    listRestore.current = null
    if (scroller) scroller.scrollTop = top
    const row = runId && listPanelRef.current?.querySelector(`[data-run-id="${window.CSS?.escape ? window.CSS.escape(runId) : String(runId).replace(/"/g, '\\"')}"]`)
    row?.focus({ preventScroll: true })
  }, [selectedRun])

  // Copy shareable link
  const copyRunLink = useCallback((runId, type) => {
    const url = new URL(window.location.href)
    url.searchParams.set('run', runId)
    url.searchParams.set('type', type)
    navigator.clipboard.writeText(url.toString()).then(() => {
      setCopiedLink(true)
      setTimeout(() => setCopiedLink(false), 2000)
    })
  }, [])

  // Export run as JSON
  const exportRunJson = useCallback(() => {
    if (!runDetails) return
    const blob = new Blob([JSON.stringify(runDetails, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `report_${selectedRun?.id || 'export'}.json`
    a.click()
    URL.revokeObjectURL(url)
  }, [runDetails, selectedRun])

  // Export run as CSV
  const exportRunCsv = useCallback(() => {
    if (!runDetails) return
    const results = runDetails.results || []
    if (results.length === 0) return

    const headers = ['test_name', 'passed', 'score', 'duration', 'cost', 'error']
    const rows = results.map(r => [
      r.test_name || r.name || '',
      r.passed ?? r.success ?? '',
      r.score ?? '',
      r.duration ?? (r.duration_ms ? r.duration_ms / 1000 : '') ?? '',
      r.cost ?? '',
      (r.error || '').replace(/"/g, '""'),
    ])

    const csv = [headers.join(','), ...rows.map(r => r.map(v => `"${v}"`).join(','))].join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `report_${selectedRun?.id || 'export'}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }, [runDetails, selectedRun])

  // Auto-refresh
  useEffect(() => {
    if (autoRefresh) {
      autoRefreshRef.current = setInterval(() => {
        loadAllReports(false)
      }, AUTO_REFRESH_INTERVAL)
    }
    return () => {
      if (autoRefreshRef.current) clearInterval(autoRefreshRef.current)
    }
  }, [autoRefresh, loadAllReports])

  const loadRunDetails = async (runId, type) => {
    setLoadingDetails(true)
    selectedRunRef.current = { id: runId, type }
    setSelectedRun({ id: runId, type })
    setDetailsError(null)
    try {
      const endpoint = type === 'tests'
        ? `/api/results/run/${runId}`
        : `/api/smoke-reports/report/${runId}`
      const res = await fetch(endpoint)
      if (selectedRunRef.current?.id !== runId) return
      if (res.ok) {
        const data = await res.json()
        if (selectedRunRef.current?.id !== runId) return
        setRunDetails(data)
      } else {
        setRunDetails(null)
        setDetailsError(`HTTP ${res.status}`)
      }
    } catch (error) {
      console.error('Failed to load run details:', error)
      setRunDetails(null)
      setDetailsError(error?.message || 'Network error')
    } finally {
      if (selectedRunRef.current?.id === runId) setLoadingDetails(false)
    }
  }

  const deleteRun = async (runId, type) => {
    if (!(await confirmAction({ title: 'Delete report', message: 'Delete this report?' }))) return
    try {
      const endpoint = type === 'tests'
        ? `/api/results/run/${runId}`
        : `/api/smoke-reports/report/${runId}`
      await fetch(endpoint, { method: 'DELETE' })
      if (type === 'tests') {
        setTestRuns(prev => prev.filter(r => r.run_id !== runId))
      } else {
        setSmokeReports(prev => prev.filter(r => r.report_id !== runId))
      }
      if (selectedRun?.id === runId) {
        clearSelection()
        if (searchParams.get('run')) setSearchParams({}, { replace: true })
      }
    } catch (error) {
      console.error('Failed to delete:', error)
    }
  }

  const toggleSelectMode = () => {
    setSelectMode(prev => !prev)
    setSelectedRuns(new Set())
  }

  const toggleSelectRun = (runId) => {
    setSelectedRuns(prev => {
      const next = new Set(prev)
      next.has(runId) ? next.delete(runId) : next.add(runId)
      return next
    })
  }

  const toggleSelectAll = () => {
    if (selectedRuns.size === filteredTestRuns.length) {
      setSelectedRuns(new Set())
    } else {
      setSelectedRuns(new Set(filteredTestRuns.map(r => r.run_id)))
    }
  }

  const deleteSelected = async () => {
    if (selectedRuns.size === 0) return
    if (!(await confirmAction({ title: 'Delete runs', message: `Delete ${selectedRuns.size} run${selectedRuns.size > 1 ? 's' : ''}?` }))) return
    try {
      const res = await fetch('/api/results/runs/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run_ids: [...selectedRuns] }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        notifyError(`Delete failed: ${err.detail || res.statusText}`)
        return
      }
      if (selectedRuns.has(selectedRun?.id)) {
        clearSelection()
      }
      setSelectedRuns(new Set())
      setSelectMode(false)
      // Re-fetch from the server (SC-108367 #1). The list endpoint is
      // capped at limit=100; if the user deletes the 100 visible rows
      // and we only filter locally, the next 100 stay hidden until they
      // reload. Re-fetch + refresh the filter counts so the page state
      // matches the DB.
      await Promise.all([loadTestRuns(), loadFilterOptions()])
    } catch (error) {
      console.error('Bulk delete failed:', error)
      notifyError(`Delete failed: ${error.message || error}`)
    }
  }

  // Filtered test runs
  const filteredTestRuns = testRuns.filter(run => {
    if (filterStatus === 'pass' && run.failed > 0) return false
    if (filterStatus === 'fail' && run.failed === 0) return false
    if (filterSearch && !run.test_file?.toLowerCase().includes(filterSearch.toLowerCase()) &&
        !run.model?.toLowerCase().includes(filterSearch.toLowerCase())) return false
    return true
  })

  const filteredSmokeReports = smokeReports.filter(report => {
    if (filterStatus === 'pass' && report.failed > 0) return false
    if (filterStatus === 'fail' && report.failed === 0) return false
    if (filterSearch && !report.profile_id?.toLowerCase().includes(filterSearch.toLowerCase())) return false
    return true
  })

  const renderRunListItem = (run) => {
    const rate = getPassRate(run.passed, run.total_tests)
    const rateBg = getPassRateBgColor(rate)
    const isSelected = selectedRuns.has(run.run_id)
    const isOpen = selectedRun?.id === run.run_id
    const runPassed = run.failed === 0
    return (
      <div
        key={run.run_id}
        ref={el => scrollPendingRunIntoView(el, run.run_id)}
        className={`flex items-start gap-2 transition-colors group ${
          selectMode && isSelected
            ? 'bg-primary/10 border-l-2 border-l-primary'
            : isOpen
            ? 'bg-primary/10 border-l-2 border-l-primary'
            : 'hover:bg-surface border-l-2 border-l-transparent'
        }`}
      >
        {selectMode && (
          <label className="flex items-center justify-center min-w-[44px] min-h-[44px] md:min-w-0 md:min-h-0 coarse-touch-square pl-3 md:pl-4 pt-1 md:pt-5 flex-shrink-0 cursor-pointer">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleSelectRun(run.run_id)}
              className="flex-shrink-0 accent-primary"
              aria-label={`Select run ${run.test_file}`}
            />
          </label>
        )}
        <button
          type="button"
          data-run-id={run.run_id}
          onClick={() => selectMode ? toggleSelectRun(run.run_id) : selectRun(run.run_id, 'tests')}
          aria-current={isOpen && !selectMode ? 'true' : undefined}
          className={`flex-1 min-w-0 text-left p-4 ${selectMode ? 'pl-1 md:pl-2' : ''} cursor-pointer ${FOCUS_RING} focus-visible:ring-inset`}
        >
          <div className="flex items-start gap-2">
            {runPassed ? (
              <CheckCircle size={14} className="text-success flex-shrink-0 mt-0.5" aria-hidden="true" />
            ) : (
              <XCircle size={14} className="text-error flex-shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span className={`font-medium text-text-primary text-sm min-w-0 line-clamp-2 ${WRAP_ANYWHERE} md:line-clamp-none md:truncate`} title={run.test_file}>
              {run.test_file}
            </span>
          </div>
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${rateBg}`}>
              <span className="md:sr-only">{runPassed ? 'Passed' : 'Failed'} · </span>
              {run.passed}/{run.total_tests} ({rate.toFixed(0)}%)
            </span>
            {run.total_cost > 0 && (
              <span className="hidden md:flex text-xs text-text-tertiary font-mono items-center gap-0.5">
                <DollarSign size={10} aria-hidden="true" />{formatCost(run.total_cost)}
              </span>
            )}
            {run.total_tokens > 0 && (
              <span className="hidden md:flex text-xs text-text-tertiary font-mono items-center gap-0.5">
                <Hash size={10} aria-hidden="true" />{formatTokens(run.total_tokens)}
              </span>
            )}
            {run.total_duration > 0 && (
              <span className="text-xs text-text-tertiary font-mono flex items-center gap-0.5" title="Duration">
                <Clock size={10} aria-hidden="true" />{formatDuration(run.total_duration)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 mt-1.5 text-xs text-text-disabled min-w-0">
            <span className="flex items-center gap-1 min-w-0">
              <Cpu size={10} className="flex-shrink-0" aria-hidden="true" />
              <span className="truncate" title={run.model || 'unknown'}>{run.model || 'unknown'}</span>
            </span>
            {run.provider && (
              <span className="text-text-disabled flex-shrink-0">{run.provider}</span>
            )}
          </div>
          <div className="text-xs text-text-disabled mt-1">
            {formatDate(run.timestamp)}
          </div>
        </button>
        {!selectMode && (
          <button
            onClick={() => deleteRun(run.run_id, 'tests')}
            aria-label={`Delete run ${run.test_file}`}
            title="Delete run"
            className={`mt-2 mr-2 md:mt-4 md:mr-4 p-1 min-w-[44px] min-h-[44px] md:min-w-0 md:min-h-0 coarse-touch-square flex items-center justify-center flex-shrink-0 hover:bg-error/20 rounded md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity ${FOCUS_RING}`}
          >
            <Trash2 size={14} className="text-error" aria-hidden="true" />
          </button>
        )}
      </div>
    )
  }

  // Most recent fully passing run of the same test file, older than the
  // given run, from the runs already loaded in the list.
  const findLastPassingRun = (testFile, before) => {
    const cutoff = before ? new Date(before).getTime() : Infinity
    return testRuns
      .filter(r => r.test_file === testFile && r.failed === 0 && r.total_tests > 0 &&
        r.run_id !== selectedRun?.id && new Date(r.timestamp).getTime() < cutoff)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))[0] || null
  }

  const focusResultCard = (idx) => {
    const card = document.getElementById(`result-card-${idx}`)
    card?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    card?.querySelector('button[aria-expanded]')?.focus({ preventScroll: true })
  }

  // "What broke": failing tests with tool, reason and duration, plus the
  // last passing run of this file. Shown above the full results.
  const renderFailureSummary = (meta, results) => {
    const failing = results
      .map((r, idx) => ({ r, idx, status: getResultStatus(r) }))
      .filter(x => x.status !== 'PASS')
    if (failing.length === 0) return null
    const lastPass = findLastPassingRun(meta.test_file, meta.timestamp)
    return (
      <section aria-labelledby="failure-summary-title" className="p-4 rounded-xl border border-error/30 bg-error/5 space-y-3">
        <h3 id="failure-summary-title" className="text-sm font-semibold text-text-primary flex items-center gap-2">
          <AlertTriangle size={14} className="text-error" aria-hidden="true" />
          {failing.length} of {results.length} test{results.length === 1 ? '' : 's'} did not pass
        </h3>
        <ul className="space-y-2">
          {failing.map(({ r, idx, status }) => {
            const tool = getPrimaryTool(r)
            return (
              <li key={idx}>
                <button
                  type="button"
                  onClick={() => focusResultCard(idx)}
                  className={`w-full text-left p-3 rounded-lg bg-surface border border-border hover:bg-surface-hover ${FOCUS_RING}`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <StatusBadge status={status} className="mt-0.5" />
                    <span className={`text-sm font-medium text-text-primary min-w-0 ${WRAP_ANYWHERE}`}>{r.test_name}</span>
                  </div>
                  <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                    <dt className="text-text-tertiary">Tool</dt>
                    <dd className={`font-mono text-text-secondary ${WRAP_ANYWHERE}`}>{tool || 'No tool called'}</dd>
                    <dt className="text-text-tertiary">Reason</dt>
                    <dd className={`text-text-secondary line-clamp-3 ${WRAP_ANYWHERE}`}>{getFailureReason(r)}</dd>
                    <dt className="text-text-tertiary">Duration</dt>
                    <dd className="font-mono text-text-secondary">{formatDuration(r.duration)}</dd>
                  </dl>
                </button>
              </li>
            )
          })}
        </ul>
        <p className="text-xs text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium">Last passing run of this file:</span>
          {lastPass ? (
            <button
              type="button"
              onClick={() => selectRun(lastPass.run_id, 'tests')}
              className={`text-primary hover:underline ${TOUCH} ${FOCUS_RING} rounded`}
            >
              {formatDate(lastPass.timestamp)}
            </button>
          ) : (
            <span>none in the loaded history</span>
          )}
        </p>
      </section>
    )
  }

  const renderTestRunDetails = () => {
    if (!runDetails) return null
    const meta = runDetails.metadata || {}
    const results = runDetails.results || []
    const rate = getPassRate(meta.passed, meta.total_tests)
    const rateColor = getPassRateColor(rate)

    return (
      <div className="p-4 md:p-6 space-y-6 min-w-0">
        {/* Summary Card */}
        <div className="p-4 md:p-5 rounded-xl bg-surface border border-border">
          <h2 ref={detailHeadingRef} tabIndex={-1} className={`text-lg font-bold text-text-primary mb-2 focus:outline-none ${WRAP_ANYWHERE}`}>{meta.test_file}</h2>
          <div className="flex items-center gap-2 flex-wrap text-sm text-text-secondary mb-3">
            <span className={`flex items-center gap-1 min-w-0 ${WRAP_ANYWHERE}`}>
              <Cpu size={14} className="text-text-tertiary flex-shrink-0" aria-hidden="true" />
              {meta.model}
            </span>
            <span className="text-text-disabled">|</span>
            <span className="text-text-tertiary">{meta.provider}</span>
          </div>
          <div className="flex items-center gap-4 flex-wrap">
            <span
              className={`text-sm font-semibold ${meta.failed === 0 ? 'text-success' : 'text-error'}`}
              title="Tests that passed all their evaluators"
            >
              {meta.failed === 0 ? 'Passed' : 'Failed'}: {meta.passed}/{meta.total_tests} passed
            </span>
            <span
              className={`text-sm font-bold ${rateColor}`}
              title="Pass rate across all tests in this run"
            >
              {rate.toFixed(0)}%
            </span>
            {(() => {
              // chatbot/assistant provider doesn't report cost/tokens — show
              // "—" with a tooltip rather than a misleading "$0.00" / "0".
              // SC-108367 #2.
              const isChatbotProvider = meta.provider === 'assistant' || meta.provider === 'chatbot'
              const costNotTracked = isChatbotProvider && (!meta.total_cost || meta.total_cost === 0)
              const tokensNotTracked = isChatbotProvider && (!meta.total_tokens || meta.total_tokens === 0)
              return (
                <>
                  {costNotTracked ? (
                    <span
                      className="text-sm text-text-disabled font-mono flex items-center gap-1"
                      title="Cost not reported by the chatbot/assistant provider"
                    >
                      <DollarSign size={14} />— cost
                    </span>
                  ) : (
                    <span
                      className="text-sm text-text-secondary font-mono flex items-center gap-1"
                      title="Total LLM cost (sum of per-test costs)"
                    >
                      <DollarSign size={14} className="text-text-tertiary" />
                      {formatCost(meta.total_cost)}
                    </span>
                  )}
                  {tokensNotTracked ? (
                    <span
                      className="text-sm text-text-disabled font-mono flex items-center gap-1"
                      title="Token counts not reported by the chatbot/assistant provider"
                    >
                      <Hash size={14} />— tokens
                    </span>
                  ) : (
                    <span
                      className="text-sm text-text-secondary font-mono flex items-center gap-1"
                      title="Total tokens (input + output)"
                    >
                      <Hash size={14} className="text-text-tertiary" />
                      {formatTokens(meta.total_tokens)}
                    </span>
                  )}
                </>
              )
            })()}
            <span
              className="text-sm text-text-secondary font-mono flex items-center gap-1"
              title="Total wall-clock duration of the run"
            >
              <Clock size={14} className="text-text-tertiary" />
              {formatDuration(meta.total_duration)}
            </span>
          </div>
          <div className="text-xs text-text-disabled mt-2">{formatDate(meta.timestamp)}</div>
        </div>

        {/* Pass/Fail summary bar */}
        {meta.total_tests > 0 && (
          <div className="flex rounded-full overflow-hidden h-2" role="img" aria-label={`${meta.passed} passed, ${meta.failed} not passed`}>
            {meta.passed > 0 && (
              <div
                className="bg-success"
                style={{ width: `${(meta.passed / meta.total_tests) * 100}%` }}
              />
            )}
            {meta.failed > 0 && (
              <div
                className="bg-error"
                style={{ width: `${(meta.failed / meta.total_tests) * 100}%` }}
              />
            )}
          </div>
        )}

        {/* Action buttons */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setShowTrace(!showTrace)}
            aria-pressed={showTrace}
            className={`text-xs px-3 py-1.5 ${TOUCH} rounded-lg ${FOCUS_RING} transition-colors flex items-center gap-1.5 ${
              showTrace
                ? 'bg-primary text-white'
                : 'bg-surface border border-border text-text-secondary hover:bg-surface-hover'
            }`}
          >
            <Clock size={12} />
            {showTrace ? 'Hide Trace' : 'View Trace'}
          </button>
          <button
            onClick={() => copyRunLink(selectedRun.id, selectedRun.type)}
            className={`text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover transition-colors flex items-center gap-1.5 ${FOCUS_RING}`}
          >
            <Link2 size={12} />
            <span aria-live="polite">{copiedLink ? 'Copied!' : 'Copy Link'}</span>
          </button>
          <button
            onClick={exportRunJson}
            className={`text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover transition-colors flex items-center gap-1.5 ${FOCUS_RING}`}
          >
            <Download size={12} />
            JSON
          </button>
          <button
            onClick={exportRunCsv}
            className={`text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover transition-colors flex items-center gap-1.5 ${FOCUS_RING}`}
          >
            <Download size={12} />
            CSV
          </button>
        </div>

        {renderFailureSummary(meta, results)}

        {/* Trace View */}
        {showTrace && selectedRun?.id && (
          <TraceView runId={selectedRun.id} onClose={() => setShowTrace(false)} />
        )}

        {/* Test Results */}
        <div>
          <h3 className="font-semibold text-text-primary mb-3">
            Test Results ({results.length})
          </h3>
          <div className="space-y-2">
            {results.map((result, idx) => (
              <TestResultCard key={idx} cardId={`result-card-${idx}`} result={result} providerHint={meta.provider} />
            ))}
          </div>
        </div>
      </div>
    )
  }

  const renderSmokeDetails = () => {
    if (!runDetails) return null
    return (
      <div className="p-4 md:p-6 min-w-0">
        <div className="mb-6">
          <h2 ref={detailHeadingRef} tabIndex={-1} className="text-lg font-semibold text-text-primary focus:outline-none">Smoke Test Report</h2>
          <div className="flex items-center flex-wrap gap-x-4 gap-y-1 mt-2 text-sm text-text-secondary">
            <span className={`flex items-center gap-1 min-w-0 ${WRAP_ANYWHERE}`}>
              <Server size={14} className="flex-shrink-0" aria-hidden="true" />
              {runDetails.server_url}
            </span>
            <span className="flex items-center gap-1">
              <Clock size={14} />
              {formatDuration(runDetails.duration_ms / 1000)}
            </span>
          </div>
        </div>

        <div className={`p-4 rounded-lg border mb-6 ${
          runDetails.failed === 0
            ? 'bg-success/10 border-success/30'
            : 'bg-error/10 border-error/30'
        }`}>
          <div className="flex items-center gap-3">
            {runDetails.failed === 0 ? (
              <CheckCircle size={24} className="text-success" />
            ) : (
              <XCircle size={24} className="text-error" />
            )}
            <div>
              <h3 className="font-bold">
                {runDetails.failed === 0 ? 'All Tests Passed' : `${runDetails.passed}/${runDetails.total_tests} Passed`}
              </h3>
              <p className="text-sm text-text-secondary">
                Success Rate: {runDetails.success_rate?.toFixed(1)}%
              </p>
            </div>
          </div>
        </div>

        <h3 className="font-semibold mb-3">Test Details</h3>
        <div className="space-y-2">
          {runDetails.results?.map((result, idx) => (
            <SmokeTestResultCard key={idx} result={result} />
          ))}
        </div>
      </div>
    )
  }

  const hasServerFilters = !!(filterModel || filterProvider || filterTestFile)
  const hasAnyFilter = hasServerFilters || filterStatus !== 'all' || !!filterSearch
  const clearAllFilters = () => {
    setFilterModel(''); setFilterProvider(''); setFilterTestFile('')
    setFilterStatus('all'); setFilterSearch('')
  }
  const visibleCount = activeTab === 'tests' ? filteredTestRuns.length : filteredSmokeReports.length
  // Two per row on phones (third wraps), natural width from sm
  const selectClass = `input text-xs py-1.5 px-2 ${TOUCH} min-w-0 max-w-full basis-[calc(50%-0.25rem)] grow sm:basis-auto sm:grow-0 sm:max-w-[14rem]`

  const renderNoMatches = () => (
    <div className="p-8 text-center" role="status">
      <p className="text-text-tertiary">No runs match the current filters</p>
      <button
        onClick={clearAllFilters}
        className={`mt-3 text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover ${FOCUS_RING}`}
      >
        Clear filters
      </button>
    </div>
  )

  return (
    <div className="md:h-full flex flex-col bg-background">
      {confirmElement}
      {/* Header — on phones it scrolls away with the list and is hidden while a run is open */}
      <div className={`flex-shrink-0 px-4 md:px-6 py-3 md:py-4 border-b border-border bg-surface-elevated ${selectedRun ? 'hidden md:block' : ''}`}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-primary/10 hidden sm:block">
              <FileText size={24} className="text-primary" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl md:text-2xl font-semibold text-text-primary">Reports</h1>
              <p className="text-sm text-text-tertiary hidden sm:block">View all test results and smoke test reports</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label className={`flex items-center gap-2 text-xs text-text-tertiary cursor-pointer select-none ${TOUCH} px-1`}>
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="rounded border-border"
              />
              Auto-refresh
            </label>
            <button
              onClick={() => loadAllReports()}
              className={`btn btn-ghost ${TOUCH}`}
              disabled={loading}
              aria-label="Refresh reports"
            >
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              <span className="hidden min-[360px]:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-2 mt-3 md:mt-4 flex-wrap" role="group" aria-label="Report type">
          <button
            onClick={() => setActiveTab('tests')}
            aria-pressed={activeTab === 'tests'}
            className={`px-3 md:px-4 py-2 ${TOUCH} rounded-lg text-sm font-medium transition-colors flex items-center gap-2 ${FOCUS_RING} ${
              activeTab === 'tests'
                ? 'bg-primary text-white'
                : 'bg-surface hover:bg-surface-hover text-text-secondary'
            }`}
          >
            <FileText size={16} aria-hidden="true" />
            Test Runs
            <span className={`px-1.5 py-0.5 rounded text-xs ${
              activeTab === 'tests' ? 'bg-surface-hover text-text-primary' : 'bg-surface-elevated'
            }`}>
              {runsTotal || testRuns.length}
            </span>
          </button>
          <button
            onClick={() => setActiveTab('smoke')}
            aria-pressed={activeTab === 'smoke'}
            className={`px-3 md:px-4 py-2 ${TOUCH} rounded-lg text-sm font-medium transition-colors flex items-center gap-2 ${FOCUS_RING} ${
              activeTab === 'smoke'
                ? 'bg-primary text-white'
                : 'bg-surface hover:bg-surface-hover text-text-secondary'
            }`}
          >
            <Zap size={16} aria-hidden="true" />
            Smoke Tests
            <span className={`px-1.5 py-0.5 rounded text-xs ${
              activeTab === 'smoke' ? 'bg-surface-hover text-text-primary' : 'bg-surface-elevated'
            }`}>
              {smokeReports.length}
            </span>
          </button>
        </div>

        {/* Filter bar */}
        <div className="flex items-center gap-2 md:gap-3 mt-3 flex-wrap">
            <input
              type="search"
              value={filterSearch}
              onChange={(e) => setFilterSearch(e.target.value)}
              placeholder="Search..."
              aria-label="Search runs by file or model"
              className={`input text-xs py-1.5 px-3 ${TOUCH} w-full sm:w-36`}
            />
            {filterOptions.models.length > 1 && (
              <select
                value={filterModel}
                onChange={(e) => setFilterModel(e.target.value)}
                aria-label="Filter by model"
                className={selectClass}
              >
                <option value="">All Models</option>
                {filterOptions.models.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            )}
            {filterOptions.providers.length > 1 && (
              <select
                value={filterProvider}
                onChange={(e) => setFilterProvider(e.target.value)}
                aria-label="Filter by provider"
                className={selectClass}
              >
                <option value="">All Providers</option>
                {filterOptions.providers.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
            {filterOptions.test_files.length > 1 && (
              <select
                value={filterTestFile}
                onChange={(e) => setFilterTestFile(e.target.value)}
                aria-label="Filter by test file"
                className={selectClass}
              >
                <option value="">All Test Files</option>
                {filterOptions.test_files.map(f => <option key={f} value={f}>{f.split('/').pop()}</option>)}
              </select>
            )}
            <div className="flex items-center gap-1" role="group" aria-label="Filter by status">
              {['all', 'pass', 'fail'].map(status => (
                <button
                  key={status}
                  onClick={() => setFilterStatus(status)}
                  aria-pressed={filterStatus === status}
                  className={`px-2.5 py-1 ${TOUCH} min-w-[44px] md:min-w-0 coarse-touch-square rounded text-xs font-medium transition-colors ${FOCUS_RING} ${
                    filterStatus === status
                      ? status === 'pass' ? 'bg-success/20 text-success' : status === 'fail' ? 'bg-error/20 text-error' : 'bg-primary/20 text-primary'
                      : 'bg-surface hover:bg-surface-hover text-text-secondary'
                  }`}
                >
                  {status === 'all' ? 'All' : status === 'pass' ? 'Passed' : 'Failed'}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1 ml-auto">
              <Link
                to="/performance"
                className={`px-2.5 py-1 ${TOUCH} inline-flex items-center rounded text-xs font-medium transition-colors bg-surface hover:bg-surface-hover text-text-secondary ${FOCUS_RING}`}
                title="Compare runs across models and configs on the Performance page"
              >
                Compare
              </Link>
            </div>
            {hasServerFilters && (
              <button
                onClick={() => { setFilterModel(''); setFilterProvider(''); setFilterTestFile('') }}
                className={`text-xs text-text-tertiary hover:text-text-secondary ${TOUCH} px-1 rounded ${FOCUS_RING}`}
              >
                Clear filters
              </button>
            )}
          </div>
      </div>

      {/* Content — list + detail panel for tests/smoke. One pane at a time on
          phones (page scrolls); side by side with their own scroll from md. */}
      <div className="flex-1 flex flex-col md:flex-row md:overflow-hidden md:min-h-0">
          {/* List Panel */}
          <div
            ref={listPanelRef}
            className={`w-full md:w-96 flex-shrink-0 border-b md:border-b-0 md:border-r border-border md:overflow-auto bg-surface-elevated ${selectedRun ? 'hidden md:block' : 'block'}`}
            aria-label={activeTab === 'tests' ? 'Test runs' : 'Smoke test reports'}
            role="region"
          >
            {/* Freshness / failure status, in text */}
            {!loading && listError && testRuns.length > 0 && activeTab === 'tests' && (
              <div role="status" className="flex items-start gap-2 px-3 py-2 text-xs bg-warning/10 text-warning border-b border-warning/30">
                <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
                <span className={`flex-1 min-w-0 ${WRAP_ANYWHERE}`}>
                  Stale: refresh failed ({listError}). Showing runs from {lastUpdated ? lastUpdated.toLocaleTimeString() : 'an earlier load'}.
                </span>
                <button
                  onClick={() => loadTestRuns()}
                  className={`underline flex-shrink-0 ${TOUCH} px-1 rounded ${FOCUS_RING}`}
                >
                  Retry
                </button>
              </div>
            )}
            {loading ? (
              <div className="flex flex-col items-center justify-center gap-2 h-full min-h-[12rem] text-text-tertiary" role="status">
                <Loader2 className="animate-spin text-primary" size={32} aria-hidden="true" />
                <span className="text-sm">Loading reports…</span>
              </div>
            ) : activeTab === 'tests' ? (
              testRuns.length === 0 && listError ? (
                <div className="p-8 text-center" role="alert">
                  <AlertTriangle size={40} className="mx-auto mb-3 text-error opacity-70" aria-hidden="true" />
                  <p className="text-text-secondary">Couldn't load test runs ({listError})</p>
                  <button
                    onClick={() => loadTestRuns()}
                    className={`mt-3 text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover ${FOCUS_RING}`}
                  >
                    Retry
                  </button>
                </div>
              ) : testRuns.length === 0 ? (
                <div className="p-8 text-center">
                  <FileText size={48} className="mx-auto mb-3 text-text-disabled opacity-50" aria-hidden="true" />
                  <p className="text-text-tertiary">No test runs found</p>
                  <div className="mt-4 flex items-center gap-2 bg-surface border border-border rounded-lg px-3 py-2">
                    <code className="flex-1 min-w-0 text-left text-xs font-mono text-text-secondary overflow-x-auto whitespace-nowrap">
                      testmcpy run examples/ --model claude-haiku-4-5
                    </code>
                    <button
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText('testmcpy run examples/ --model claude-haiku-4-5')
                          setCopiedCmd(true)
                          setTimeout(() => setCopiedCmd(false), 2000)
                        } catch (err) {
                          console.error('Copy failed:', err)
                        }
                      }}
                      className={`p-1.5 min-w-[44px] min-h-[44px] md:min-w-0 md:min-h-0 coarse-touch-square flex items-center justify-center rounded hover:bg-surface-hover text-text-tertiary hover:text-text-primary flex-shrink-0 ${FOCUS_RING}`}
                      title="Copy command"
                      aria-label="Copy command"
                    >
                      {copiedCmd ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                    </button>
                  </div>
                  <p className="text-text-disabled text-sm mt-3">
                    or open the <Link to="/tests" className="text-primary hover:underline">Tests page</Link> to create a suite
                  </p>
                </div>
              ) : (
                <div>
                  {/* Bulk-select toolbar */}
                  {selectMode ? (
                    <div className="flex items-center justify-between px-3 py-2 border-b border-border bg-surface sticky top-0 z-10">
                      <label className={`flex items-center gap-2 ${TOUCH} cursor-pointer`}>
                        <input
                          type="checkbox"
                          checked={selectedRuns.size === filteredTestRuns.length && filteredTestRuns.length > 0}
                          ref={el => { if (el) el.indeterminate = selectedRuns.size > 0 && selectedRuns.size < filteredTestRuns.length }}
                          onChange={toggleSelectAll}
                          className="accent-primary"
                        />
                        <span className="text-xs text-text-secondary">
                          {selectedRuns.size > 0 ? `${selectedRuns.size} selected` : 'Select all'}
                        </span>
                      </label>
                      <div className="flex items-center gap-2">
                        {selectedRuns.size > 0 && (
                          <button
                            onClick={deleteSelected}
                            className={`flex items-center gap-1 px-2 py-1 ${TOUCH} text-xs bg-error text-white rounded hover:bg-error/90 transition-colors ${FOCUS_RING}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            Delete {selectedRuns.size}
                          </button>
                        )}
                        <button
                          onClick={toggleSelectMode}
                          className={`text-xs text-text-secondary hover:text-text-primary px-2 py-1 ${TOUCH} rounded hover:bg-surface-hover transition-colors ${FOCUS_RING}`}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between px-3 py-1.5 border-b border-border">
                      <span className="text-xs text-text-tertiary" role="status">
                        {hasAnyFilter ? `${visibleCount} of ${testRuns.length} shown` : ''}
                      </span>
                      <button
                        onClick={toggleSelectMode}
                        className={`text-xs text-text-secondary hover:text-text-primary flex items-center gap-1 px-2 py-1 ${TOUCH} rounded hover:bg-surface-hover transition-colors ${FOCUS_RING}`}
                      >
                        <CheckSquare size={12} aria-hidden="true" />
                        Select
                      </button>
                    </div>
                  )}
                  {filteredTestRuns.length === 0 ? renderNoMatches() : (
                    <div className="divide-y divide-border">
                      {filteredTestRuns.map(renderRunListItem)}
                    </div>
                  )}
                  {testRuns.length < runsTotal && (
                    <div className="p-3 text-center border-t border-border">
                      <button
                        onClick={loadMoreRuns}
                        disabled={loadingMore}
                        className={`text-xs text-text-secondary hover:text-text-primary px-3 py-1.5 ${TOUCH} rounded bg-surface hover:bg-surface-hover transition-colors disabled:opacity-50 ${FOCUS_RING}`}
                      >
                        {loadingMore
                          ? 'Loading…'
                          : `Load more (${testRuns.length} of ${runsTotal})`}
                      </button>
                    </div>
                  )}
                </div>
              )
            ) : (
              smokeReports.length === 0 ? (
                <div className="p-8 text-center">
                  <Zap size={48} className="mx-auto mb-3 text-text-disabled opacity-50" aria-hidden="true" />
                  <p className="text-text-tertiary">No smoke test reports found</p>
                  <p className="text-text-disabled text-sm mt-1">Run a smoke test to see results here</p>
                </div>
              ) : filteredSmokeReports.length === 0 ? renderNoMatches() : (
                <div className="divide-y divide-border">
                  {filteredSmokeReports.map((report) => {
                    const reportPassed = report.failed === 0
                    return (
                    <div
                      key={report.report_id}
                      ref={el => scrollPendingRunIntoView(el, report.report_id)}
                      className={`flex items-start gap-2 transition-colors group ${
                        selectedRun?.id === report.report_id
                          ? 'bg-primary/10 border-l-2 border-l-primary'
                          : 'hover:bg-surface border-l-2 border-l-transparent'
                      }`}
                    >
                      <button
                        type="button"
                        data-run-id={report.report_id}
                        onClick={() => selectRun(report.report_id, 'smoke')}
                        aria-current={selectedRun?.id === report.report_id ? 'true' : undefined}
                        className={`flex-1 min-w-0 text-left p-4 cursor-pointer ${FOCUS_RING} focus-visible:ring-inset`}
                      >
                          <div className="flex items-center gap-2 min-w-0">
                            {reportPassed ? (
                              <CheckCircle size={14} className="text-success flex-shrink-0" aria-hidden="true" />
                            ) : (
                              <XCircle size={14} className="text-error flex-shrink-0" aria-hidden="true" />
                            )}
                            <span className="font-medium text-text-primary truncate" title={report.profile_id || 'Smoke Test'}>
                              {report.profile_id || 'Smoke Test'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 mt-1">
                            <span className={`text-xs px-1.5 py-0.5 rounded ${
                              reportPassed ? 'bg-success/20 text-success' : 'bg-error/20 text-error'
                            }`}>
                              <span className="md:sr-only">{reportPassed ? 'Passed' : 'Failed'} · </span>
                              {report.passed}/{report.total_tests} passed
                            </span>
                            <span className="text-xs text-text-tertiary">
                              {report.success_rate?.toFixed(0)}%
                            </span>
                          </div>
                          <div className="flex items-center gap-3 mt-2 text-xs text-text-disabled min-w-0">
                            <span className="flex items-center gap-1 min-w-0">
                              <Server size={10} className="flex-shrink-0" aria-hidden="true" />
                              <span className="truncate">{report.server_url?.split('/').pop() || 'MCP Server'}</span>
                            </span>
                            <span className="flex-shrink-0">{formatDuration(report.duration_ms / 1000)}</span>
                          </div>
                          <div className="text-xs text-text-disabled mt-1">
                            {formatDate(report.timestamp)}
                          </div>
                      </button>
                      <button
                        onClick={() => deleteRun(report.report_id, 'smoke')}
                        aria-label={`Delete smoke report ${report.profile_id || report.report_id}`}
                        title="Delete report"
                        className={`mt-2 mr-2 md:mt-4 md:mr-4 p-1 min-w-[44px] min-h-[44px] md:min-w-0 md:min-h-0 coarse-touch-square flex items-center justify-center flex-shrink-0 hover:bg-error/20 rounded md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity ${FOCUS_RING}`}
                      >
                        <Trash2 size={14} className="text-error" aria-hidden="true" />
                      </button>
                    </div>
                    )
                  })}
                </div>
              )
            )}
          </div>

          {/* Details Panel */}
          <div
            ref={detailPanelRef}
            tabIndex={-1}
            className={`flex-1 min-w-0 md:overflow-auto bg-background focus:outline-none ${selectedRun ? 'block' : 'hidden md:block'}`}
            role="region"
            aria-label="Run details"
          >
            {selectedRun && (
              <button
                onClick={backToList}
                className={`md:hidden sticky top-0 z-10 bg-background flex items-center gap-2 px-4 py-3 min-h-[44px] text-sm text-text-secondary hover:text-text-primary border-b border-border w-full ${FOCUS_RING} focus-visible:ring-inset`}
              >
                <ArrowLeft size={16} aria-hidden="true" />
                <span>Back to list</span>
              </button>
            )}
            {loadingDetails ? (
              <div className="p-4 space-y-2" role="status" aria-label="Loading run details">
                <span className="sr-only">Loading run details…</span>
                <Skeleton width="40%" height="24px" className="mb-4" />
                {Array.from({ length: 6 }).map((_, idx) => (
                  <ListItemSkeleton key={idx} />
                ))}
              </div>
            ) : detailsError ? (
              <div className="p-8 text-center" role="alert">
                <AlertTriangle size={40} className="mx-auto mb-3 text-error opacity-70" aria-hidden="true" />
                <p className="text-text-secondary">Couldn't load this run ({detailsError})</p>
                <button
                  onClick={() => selectedRun && loadRunDetails(selectedRun.id, selectedRun.type)}
                  className={`mt-3 text-xs px-3 py-1.5 ${TOUCH} rounded-lg bg-surface border border-border text-text-secondary hover:bg-surface-hover ${FOCUS_RING}`}
                >
                  Retry
                </button>
              </div>
            ) : !runDetails ? (
              <div className="flex items-center justify-center h-full min-h-[12rem]">
                <div className="text-center">
                  <FileText size={48} className="mx-auto mb-3 text-text-disabled opacity-50" aria-hidden="true" />
                  <p className="text-text-tertiary">Select a report to view details</p>
                </div>
              </div>
            ) : selectedRun?.type === 'tests' ? (
              renderTestRunDetails()
            ) : (
              renderSmokeDetails()
            )}
          </div>
        </div>
    </div>
  )
}

export default Reports
