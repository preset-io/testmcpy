import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Plus, Trash2, Play, Wrench, MessageSquare, AlertTriangle, ShieldAlert,
  CheckCircle, XCircle, MinusCircle, Info,
} from 'lucide-react'
import {
  ASSERTION_OPS, JSON_TYPES, VALUE_KINDS, MAX_TIMEOUT,
  parseSuite, newContractForm, newExpectRow, rowForOp,
  validateContract, hasErrors, applyContract, removeTest, lostComments,
  toolSafety, ROOT,
} from '../utils/toolContractYaml'

const SAFETY_STYLE = {
  destructive: { Icon: ShieldAlert, cls: 'bg-error/10 border-error/40 text-error' },
  destructive_allowed: { Icon: ShieldAlert, cls: 'bg-warning/10 border-warning/40 text-warning' },
  read_only: { Icon: CheckCircle, cls: 'bg-success/10 border-success/30 text-success' },
  write: { Icon: Info, cls: 'bg-surface border-border text-text-secondary' },
  unknown: { Icon: AlertTriangle, cls: 'bg-warning/10 border-warning/40 text-warning' },
  unavailable: { Icon: AlertTriangle, cls: 'bg-warning/10 border-warning/40 text-warning' },
  not_advertised: { Icon: AlertTriangle, cls: 'bg-warning/10 border-warning/40 text-warning' },
}

const OP_HELP = {
  exists: 'field is (or is not) present',
  type: 'JSON type of the field',
  equals: 'deep JSON equality',
  contains: 'array item, or substring of a string',
  min_length: 'minimum length of an array, string or object',
}

const STATUS_STYLE = {
  PASS: { Icon: CheckCircle, cls: 'text-success', chip: 'bg-success/10 text-success border-success/30' },
  FAIL: { Icon: XCircle, cls: 'text-error', chip: 'bg-error/10 text-error border-error/30' },
  ERROR: { Icon: AlertTriangle, cls: 'text-error', chip: 'bg-error/10 text-error border-error/30' },
  BLOCKED: { Icon: ShieldAlert, cls: 'text-warning', chip: 'bg-warning/10 text-warning border-warning/30' },
  SKIPPED: { Icon: MinusCircle, cls: 'text-text-tertiary', chip: 'bg-surface text-text-tertiary border-border' },
}

function StatusChip({ status, title }) {
  const style = STATUS_STYLE[status] || STATUS_STYLE.SKIPPED
  const { Icon } = style
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${style.chip}`}
      title={title}
      data-testid="status-chip"
    >
      <Icon size={11} />
      {status}
    </span>
  )
}

function FieldError({ children }) {
  if (!children) return null
  return <p className="text-xs text-error mt-1" role="alert">{children}</p>
}

function ValueInput({ row, disabled, onChange, error }) {
  const base = 'input text-xs'
  if (row.op === 'exists') {
    return (
      <select aria-label="Expected presence" className={base} value={row.value} disabled={disabled}
        onChange={(e) => onChange({ value: e.target.value })}>
        <option value="true">true (present)</option>
        <option value="false">false (absent)</option>
      </select>
    )
  }
  if (row.op === 'type') {
    return (
      <select aria-label="Expected JSON type" className={base} value={row.value} disabled={disabled}
        onChange={(e) => onChange({ value: e.target.value })}>
        {JSON_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
      </select>
    )
  }
  if (row.op === 'min_length') {
    return (
      <input aria-label="Minimum length" type="number" min="0" step="1" className={`${base} w-24`}
        value={row.value} disabled={disabled} onChange={(e) => onChange({ value: e.target.value })} />
    )
  }
  return (
    <div className="contract-value flex items-center gap-1 flex-1 min-w-0">
      <select aria-label="Value type" className={base} value={row.valueKind} disabled={disabled}
        onChange={(e) => {
          const kind = e.target.value
          onChange({ valueKind: kind, value: kind === 'boolean' ? 'true' : kind === 'null' ? '' : row.value })
        }}>
        {VALUE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
      </select>
      {row.valueKind === 'boolean' ? (
        <select aria-label="Expected value" className={base} value={row.value} disabled={disabled}
          onChange={(e) => onChange({ value: e.target.value })}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : row.valueKind === 'null' ? (
        <span className="text-xs text-text-tertiary font-mono px-2">null</span>
      ) : (
        <input aria-label="Expected value" className={`${base} flex-1 min-w-0 font-mono ${error ? 'border-error' : ''}`}
          value={row.value} disabled={disabled}
          placeholder={row.valueKind === 'json' ? '{"id": 1}' : row.valueKind === 'number' ? '42' : 'text'}
          onChange={(e) => onChange({ value: e.target.value })} />
      )}
    </div>
  )
}

function ContractCard({
  form, errors, editable, tools, result, resultStale, commentLoss, removable,
  onChange, onRemove, onRun, runDisabledReason, confirmAction, onAcceptCommentLoss, onRevert,
}) {
  const checks = result?.contract?.checks || []
  const checkById = Object.fromEntries(checks.map((c) => [c.id, c]))
  const preChecks = checks.filter((c) => !c.id.startsWith('expect.'))
  const update = (patch) => onChange({ ...form, ...patch })
  const updateRow = (i, patch) => update({ expect: form.expect.map((r, j) => (j === i ? { ...r, ...patch } : r)) })
  const safety = errors.tool ? null : toolSafety(tools, form.tool, form.allowDestructive)
  const needsOptIn = safety?.level === 'destructive'
  const dis = !editable
  return (
    <div className="bg-surface rounded-lg border border-border p-4 space-y-3" data-testid="contract-card">
      <div className="flex items-center gap-2">
        <Wrench size={15} className="text-primary flex-shrink-0" />
        <input aria-label="Test name" className={`input text-sm font-medium flex-1 ${errors.name ? 'border-error' : ''}`}
          value={form.name} disabled={dis} onChange={(e) => update({ name: e.target.value })} />
        {result && (
          <StatusChip status={result.status || (result.passed ? 'PASS' : 'FAIL')}
            title={resultStale ? 'From the last saved run' : result.reason} />
        )}
        <button type="button" className="btn btn-secondary text-xs" onClick={onRun}
          disabled={!!runDisabledReason} title={runDisabledReason || 'Run this test now (no LLM)'}>
          <Play size={12} /><span>Run</span>
        </button>
        {editable && removable && (
          <button type="button" className="p-1.5 rounded hover:bg-error/20 text-error" onClick={onRemove}
            aria-label={`Remove test ${form.name}`} title="Remove this test">
            <Trash2 size={14} />
          </button>
        )}
      </div>
      <FieldError>{errors.name}</FieldError>
      {errors.incompatible && (
        <div className="text-xs text-error bg-error/5 border border-error/30 rounded p-2">{errors.incompatible}</div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-[1fr_120px] gap-3">
        <div>
          <label className="block text-xs font-medium mb-1" htmlFor={`tool-${form.name}`}>Tool (exact name)</label>
          <input id={`tool-${form.name}`} className={`input w-full text-sm font-mono ${errors.tool ? 'border-error' : ''}`}
            list="tool-contract-tool-names" value={form.tool} disabled={dis} placeholder="get_server_info"
            onChange={(e) => update({ tool: e.target.value })} />
          <FieldError>{errors.tool}</FieldError>
        </div>
        <div>
          <label className="block text-xs font-medium mb-1" htmlFor={`timeout-${form.name}`}>Timeout (s)</label>
          <input id={`timeout-${form.name}`} type="number" min="1" max={MAX_TIMEOUT} step="any"
            className={`input w-full text-sm ${errors.timeout ? 'border-error' : ''}`}
            value={form.timeout} disabled={dis} onChange={(e) => update({ timeout: e.target.value })} />
          <FieldError>{errors.timeout}</FieldError>
        </div>
      </div>

      <div>
        <label className="block text-xs font-medium mb-1" htmlFor={`args-${form.name}`}>Arguments (JSON object)</label>
        <textarea id={`args-${form.name}`} rows={Math.min(8, Math.max(2, form.argumentsText.split('\n').length))}
          className={`input w-full text-xs font-mono ${errors.arguments ? 'border-error' : ''}`}
          value={form.argumentsText} disabled={dis} spellCheck={false}
          onChange={(e) => update({ argumentsText: e.target.value })} />
        <FieldError>{errors.arguments}</FieldError>
      </div>

      {safety && (() => {
        const style = SAFETY_STYLE[safety.level]
        const { Icon } = style
        return (
          <div className={`flex items-start gap-2 text-xs border rounded p-2 ${style.cls}`}
            data-testid="tool-safety" data-level={safety.level}>
            <Icon size={14} className="flex-shrink-0 mt-0.5" />
            <span>{safety.message}</span>
          </div>
        )
      })()}

      <label className={`flex items-start gap-2 text-xs rounded ${
        needsOptIn ? 'text-error font-medium ring-1 ring-error/40 p-1.5' : form.allowDestructive ? 'text-warning' : 'text-text-secondary'
      }`}>
        <input type="checkbox" checked={form.allowDestructive} disabled={dis}
          onChange={async (e) => {
            const allowDestructive = e.target.checked
            if (allowDestructive && confirmAction && !(await confirmAction({
              title: 'Allow destructive calls?',
              message: `After saving, running “${form.name}” may modify or delete data via ${form.tool}.`,
              confirmLabel: 'Allow',
            }))) return
            update({ allowDestructive })
          }} />
        <span>
          Allow calling a tool annotated destructive (off by default; such a tool is otherwise BLOCKED and never called)
        </span>
      </label>
      {form.extraSpecKeys.length > 0 && (
        <p className="text-xs text-text-tertiary flex items-center gap-1">
          <Info size={12} /> Also set in YAML (kept as is): {form.extraSpecKeys.join(', ')}
        </p>
      )}

      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs font-medium">Expectations ({form.expect.length})</span>
          {editable && (
            <button type="button" className="btn btn-ghost text-xs"
              onClick={() => update({ expect: [...form.expect, newExpectRow()] })}>
              <Plus size={12} /><span>Add check</span>
            </button>
          )}
        </div>
        <p className="text-[11px] text-text-tertiary mb-2">
          “No tool error” is always checked. Paths are dot paths into structuredContent or the JSON text result
          (e.g. <code>data.items.0.id</code>).
        </p>
        <div className="space-y-2">
          {form.expect.length === 0 && (
            <p className="text-xs text-text-tertiary italic">No field checks yet.</p>
          )}
          {form.expect.map((row, i) => {
            const rowErrors = errors.expect?.[i] || {}
            const check = checkById[`expect.${i}`]
            return (
              <div key={row.id} data-testid="expect-row">
                <div className="flex items-center gap-2 flex-wrap">
                  <input aria-label={`Path ${i + 1}`} className={`input text-xs font-mono w-48 ${rowErrors.path ? 'border-error' : ''}`}
                    value={row.path} disabled={dis} placeholder="field.path"
                    onChange={(e) => updateRow(i, { path: e.target.value })} />
                  <select aria-label={`Operator ${i + 1}`} className="input text-xs" value={row.op} disabled={dis}
                    title={OP_HELP[row.op]}
                    onChange={(e) => update({ expect: form.expect.map((r, j) => (j === i ? rowForOp(r, e.target.value) : r)) })}>
                    {ASSERTION_OPS.map((op) => <option key={op} value={op}>{op}</option>)}
                  </select>
                  <ValueInput row={row} disabled={dis} error={rowErrors.value} onChange={(patch) => updateRow(i, patch)} />
                  {check && <StatusChip status={check.status} title={check.message} />}
                  {editable && (
                    <button type="button" className="p-1 rounded hover:bg-error/20 text-error"
                      aria-label={`Remove check ${i + 1}`}
                      onClick={async () => {
                        if (confirmAction && !(await confirmAction({
                          title: 'Remove check?', message: `Remove check ${i + 1} from “${form.name}”?`, confirmLabel: 'Remove',
                        }))) return
                        update({ expect: form.expect.filter((_, j) => j !== i) })
                      }}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
                <FieldError>{rowErrors.path || rowErrors.value}</FieldError>
                {check && check.status !== 'PASS' && (
                  <p className="text-[11px] text-text-tertiary mt-0.5 font-mono">{check.message}</p>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {preChecks.length > 0 && (
        <div className="border-t border-border pt-2 space-y-1" data-testid="call-checks">
          <span className="text-xs font-medium">Last run{resultStale ? ' (before your unsaved edits)' : ''}</span>
          {preChecks.map((c) => (
            <div key={c.id} className="flex items-start gap-2 text-xs">
              <StatusChip status={c.status} />
              <span className="font-mono text-text-tertiary">{c.id}</span>
              <span className="text-text-secondary">{c.message}</span>
            </div>
          ))}
        </div>
      )}

      {commentLoss && (
        <div className="text-xs bg-warning/10 border border-warning/40 rounded p-2 space-y-2" role="alert">
          <p className="text-warning font-medium">
            This change would drop {commentLoss.length} YAML comment(s) inside this test:
          </p>
          <ul className="font-mono text-text-secondary list-disc pl-5">
            {commentLoss.map((c, i) => <li key={i}>#{c}</li>)}
          </ul>
          <div className="flex gap-2">
            <button type="button" className="btn btn-secondary text-xs" onClick={onAcceptCommentLoss}>Apply and drop comments</button>
            <button type="button" className="btn btn-ghost text-xs" onClick={onRevert}>Undo this change</button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Structured editor for `tool_call` tests, operating on the same YAML buffer
 * as the code editor. Valid edits are written straight into the YAML (only the
 * changed keys); invalid drafts stay local and block saving via
 * ``onValidityChange(false)`` so nothing is silently dropped.
 */
export default function ToolContractEditor({
  content, editable, onChange, onRequestEdit, onValidityChange, onRunTest, runDisabledReason,
  results, resultStale, mcpProfile, confirmAction,
}) {
  const suite = useMemo(() => parseSuite(content), [content])
  // index -> draft form; 'new:<n>' -> unsaved new test drafts
  const [drafts, setDrafts] = useState({})
  const [commentLoss, setCommentLoss] = useState({}) // key -> {lost, next}
  // /api/mcp/tools for the selected profile; null = not loaded / unavailable.
  const [tools, setTools] = useState(null)
  const lastEmitted = useRef(content)
  const newCounter = useRef(0)

  // Content changed outside the form (YAML view, reload, cancel): drop drafts.
  useEffect(() => {
    if (content !== lastEmitted.current) {
      lastEmitted.current = content
      setDrafts({})
      setCommentLoss({})
    }
  }, [content])

  useEffect(() => {
    let cancelled = false
    setTools(null)
    if (!mcpProfile) return undefined
    fetch(`/api/mcp/tools?profiles=${encodeURIComponent(mcpProfile)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setTools(list)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [mcpProfile])

  const contractTests = suite.tests.filter((t) => t.kind === 'tool_call')
  const allNames = (excludeKey) => {
    const names = suite.tests.filter((t) => String(t.index) !== excludeKey).map((t) => drafts[t.index]?.name?.trim() ?? t.name)
    Object.entries(drafts).forEach(([k, f]) => { if (k.startsWith('new:') && k !== excludeKey) names.push(f.name.trim()) })
    return names
  }

  const entries = [
    ...contractTests.map((t) => ({ key: String(t.index), index: t.index, form: drafts[t.index] || t.form })),
    ...Object.entries(drafts).filter(([k]) => k.startsWith('new:')).map(([k, form]) => ({ key: k, index: null, form })),
  ]
  const errorsByKey = Object.fromEntries(entries.map((e) => [e.key, validateContract(e.form, allNames(e.key))]))
  const blocking = entries.some((e) => hasErrors(errorsByKey[e.key])) || Object.keys(commentLoss).length > 0

  useLayoutEffect(() => {
    onValidityChange?.(!blocking)
  }, [blocking, onValidityChange])

  const emit = (next) => {
    lastEmitted.current = next
    onChange(next)
  }

  const handleChange = (entry, form) => {
    const errors = validateContract(form, allNames(entry.key))
    if (hasErrors(errors)) {
      setDrafts((d) => ({ ...d, [entry.key]: form }))
      return
    }
    let next
    try {
      next = applyContract(content, entry.index, form)
    } catch {
      setDrafts((d) => ({ ...d, [entry.key]: form }))
      return
    }
    const lost = lostComments(content, next)
    if (lost.length > 0) {
      setDrafts((d) => ({ ...d, [entry.key]: form }))
      setCommentLoss((c) => ({ ...c, [entry.key]: { lost, next } }))
      return
    }
    setDrafts((d) => {
      const copy = { ...d }
      delete copy[entry.key]
      // A new test now lives in the YAML at the end of the list.
      if (entry.index === null) copy[suite.tests.length] = form
      else copy[entry.index] = form
      return copy
    })
    emit(next)
  }

  const addTest = () => {
    if (suite.single) return
    if (!editable) {
      onRequestEdit?.()
    }
    newCounter.current += 1
    const taken = new Set(allNames(''))
    let n = contractTests.length + newCounter.current
    let name = `tool_contract_${n}`
    while (taken.has(name)) name = `tool_contract_${++n}`
    setDrafts((d) => ({ ...d, [`new:${newCounter.current}`]: newContractForm(name) }))
  }

  const remove = async (entry) => {
    if (confirmAction && !(await confirmAction({
      title: 'Remove test',
      message: `Remove “${entry.form.name}” from this file? You can still Cancel before saving.`,
      confirmLabel: 'Remove',
    }))) return
    setCommentLoss((c) => { const copy = { ...c }; delete copy[entry.key]; return copy })
    if (entry.index === null) {
      setDrafts((d) => { const copy = { ...d }; delete copy[entry.key]; return copy })
      return
    }
    // Indices shift after a removal: keep only unsaved new-test drafts.
    setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('new:'))))
    emit(removeTest(content, entry.index))
  }

  if (suite.error) {
    return (
      <div className="p-6 text-sm text-text-secondary">
        <div className="flex items-start gap-2 bg-warning/10 border border-warning/40 rounded p-3">
          <AlertTriangle size={16} className="text-warning flex-shrink-0 mt-0.5" />
          <span>{suite.error} The form only edits suites with a <code>tests:</code> list; your file is unchanged.</span>
        </div>
      </div>
    )
  }

  const resultByName = Object.fromEntries((results || []).map((r) => [r.test_name, r]))

  return (
    <div className="contract-editor h-full overflow-auto p-4 space-y-4" data-testid="tool-contract-editor">
      <datalist id="tool-contract-tool-names">
        {(tools || []).map((t) => <option key={t.name} value={t.name} />)}
      </datalist>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2"><Wrench size={15} /> Tool contract tests</h3>
          <p className="text-xs text-text-tertiary mt-0.5">
            Each test calls one MCP tool directly, with no LLM, and checks the shape of the result.
            Statuses: PASS, FAIL (contract broken), BLOCKED (permission denied / destructive not allowed), ERROR (connection or timeout).
          </p>
          {!editable && <p className="text-xs text-text-tertiary mt-1">Read-only. Click <b>Edit</b> to change tests.</p>}
          {editable && blocking && (
            <p className="text-xs text-warning mt-1" role="status">
              Fix the highlighted fields (or resolve the comment warning) to update the YAML and enable Save.
            </p>
          )}
        </div>
        <button type="button" className="btn btn-primary text-xs flex-shrink-0" onClick={addTest}
          disabled={!!suite.single}
          title={suite.single ? 'This file holds a single test at the top level' : 'Add a tool contract test'}>
          <Plus size={14} /><span>Add tool contract test</span>
        </button>
      </div>
      {suite.single && (
        <div className="text-xs text-text-tertiary flex items-start gap-1.5" data-testid="single-doc-note">
          <Info size={12} className="flex-shrink-0 mt-0.5" />
          <span>
            Single-test file: the test lives at the top level (no <code>tests:</code> list) and is edited in place.
            To add more tests, convert it to a <code>tests:</code> list in the YAML view.
          </span>
        </div>
      )}

      {entries.length === 0 && (
        <p className="text-sm text-text-tertiary italic">No tool contract tests in this file yet.</p>
      )}
      {entries.map((entry) => {
        const saved = entry.index !== null ? suite.tests.find((t) => t.index === entry.index)?.name : null
        return (
          <ContractCard
            key={entry.key}
            form={entry.form}
            errors={errorsByKey[entry.key]}
            editable={editable}
            tools={tools}
            removable={entry.index !== ROOT && (entry.index === null || !blocking)}
            result={saved ? resultByName[saved] : null}
            resultStale={resultStale}
            commentLoss={commentLoss[entry.key]?.lost}
            onChange={(form) => handleChange(entry, form)}
            confirmAction={confirmAction}
            onRemove={() => remove(entry)}
            onRun={() => onRunTest(saved)}
            runDisabledReason={entry.index === null ? 'Save the file before running a new test' : runDisabledReason}
            onAcceptCommentLoss={() => {
              const { next } = commentLoss[entry.key]
              setCommentLoss((c) => { const copy = { ...c }; delete copy[entry.key]; return copy })
              setDrafts((d) => {
                const copy = { ...d }
                const form = copy[entry.key]
                delete copy[entry.key]
                copy[entry.index === null ? suite.tests.length : entry.index] = form
                return copy
              })
              emit(next)
            }}
            onRevert={() => {
              setCommentLoss((c) => { const copy = { ...c }; delete copy[entry.key]; return copy })
              setDrafts((d) => { const copy = { ...d }; delete copy[entry.key]; return copy })
            }}
          />
        )
      })}

      {suite.tests.some((t) => t.kind === 'llm') && (
        <div className="space-y-1">
          <span className="text-xs font-medium text-text-secondary">Other tests in this file (edit in the YAML view, kept unchanged here)</span>
          {suite.tests.filter((t) => t.kind === 'llm').map((t) => (
            <div key={t.index} className="flex items-center gap-2 text-xs bg-surface border border-border rounded px-3 py-2">
              <MessageSquare size={13} className="text-text-tertiary" />
              <span className="font-medium">{t.name}</span>
              <span className="text-text-tertiary">LLM test</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
