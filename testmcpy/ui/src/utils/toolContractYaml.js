// Form <-> YAML for direct tool-contract tests (`tool_call` + `expect`).
//
// Edits go through the `yaml` Document API and touch only the keys the form
// owns, so comments, formatting, LLM tests and unknown keys elsewhere in the
// file are kept byte-for-byte. Validation mirrors
// testmcpy/evals/tool_contract.py so the form never writes a file the runner
// would reject.
import { parseDocument, isMap, isSeq, visit } from 'yaml'

// Keep `[a]` / `{}` flow style as people usually write it.
const STRINGIFY = { flowCollectionPadding: false }

export const ASSERTION_OPS = ['exists', 'type', 'equals', 'contains', 'min_length']
export const JSON_TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']
export const VALUE_KINDS = ['string', 'number', 'boolean', 'null', 'json']
export const DEFAULT_TIMEOUT = 30
export const MAX_TIMEOUT = 300
// Index of the test in a single-test document (no `tests:` list).
export const ROOT = 'root'

// Test-level keys a tool_call test cannot use (it runs without a model).
const INCOMPATIBLE_KEYS = [
  'prompt', 'evaluators', 'steps', 'load_test', 'auth_only', 'setup', 'teardown',
  'expected_tools', 'include_tools', 'exclude_tools', 'system_prompt',
]

let rowId = 0
const nextRowId = () => `row-${++rowId}`

const isEmptyish = (v) =>
  v === undefined || v === null || v === false || v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Parse a suite. Never throws; ``error`` is set when the form cannot edit it. */
export function parseSuite(content) {
  const doc = parseDocument(content || '')
  if (doc.errors.length > 0) {
    return { tests: [], error: `YAML syntax error: ${doc.errors[0].message.split('\n')[0]}` }
  }
  const data = doc.toJS() ?? {}
  if (typeof data !== 'object' || Array.isArray(data)) {
    return { tests: [], error: 'The file must be a mapping with a `tests:` list.' }
  }
  if (data.tests === undefined) {
    if (Object.keys(data).length === 0) return { tests: [], error: null }
    if ('tool_call' in data) {
      // A single tool-contract test at the document root: edited in place,
      // never converted to a `tests:` list.
      const name = String(data.name ?? 'test')
      return {
        tests: [{ index: ROOT, name, kind: 'tool_call', raw: data, form: formFromTest(data) }],
        error: null,
        single: true,
      }
    }
    return {
      tests: [],
      error: 'This file is a single LLM test (no `tests:` list). Edit it in the YAML view.',
    }
  }
  if (!Array.isArray(data.tests)) {
    return { tests: [], error: '`tests` must be a list.' }
  }
  const tests = data.tests.map((t, index) => {
    const name = t && typeof t === 'object' ? String(t.name ?? `test ${index + 1}`) : `test ${index + 1}`
    if (t && typeof t === 'object' && 'tool_call' in t) {
      return { index, name, kind: 'tool_call', raw: t, form: formFromTest(t) }
    }
    return { index, name, kind: 'llm', raw: t }
  })
  return { tests, error: null }
}

function valueToForm(op, value) {
  if (op === 'exists') return { value: value === false ? 'false' : 'true', valueKind: 'boolean' }
  if (op === 'type') return { value: String(value ?? 'string'), valueKind: 'string' }
  if (op === 'min_length') return { value: value === undefined ? '' : String(value), valueKind: 'number' }
  if (value === null) return { value: '', valueKind: 'null' }
  if (typeof value === 'boolean') return { value: String(value), valueKind: 'boolean' }
  if (typeof value === 'number') return { value: String(value), valueKind: 'number' }
  if (typeof value === 'object') return { value: JSON.stringify(value), valueKind: 'json' }
  return { value: String(value ?? ''), valueKind: 'string' }
}

/** Form model for one tool_call test (keeps what the form doesn't own). */
export function formFromTest(test) {
  const block = test.tool_call && typeof test.tool_call === 'object' ? test.tool_call : {}
  const args = block.arguments ?? {}
  const expectRaw = Array.isArray(test.expect) ? test.expect : []
  return {
    name: String(test.name ?? ''),
    tool: typeof block.tool === 'string' ? block.tool : '',
    argumentsText: JSON.stringify(args, null, 2),
    timeout: block.timeout === undefined ? String(DEFAULT_TIMEOUT) : String(block.timeout),
    allowDestructive: block.allow_destructive === true,
    expect: expectRaw.map((item) => {
      const entry = item && typeof item === 'object' ? item : {}
      const op = ASSERTION_OPS.find((o) => o in entry) || 'exists'
      return { id: nextRowId(), path: String(entry.path ?? ''), op, ...valueToForm(op, entry[op]) }
    }),
    // Keys the form does not edit; surfaced read-only so nothing is hidden.
    extraSpecKeys: Object.keys(block).filter((k) => !['tool', 'arguments', 'timeout', 'allow_destructive'].includes(k)),
    incompatibleKeys: INCOMPATIBLE_KEYS.filter((k) => !isEmptyish(test[k])),
  }
}

export function newContractForm(name = 'new_tool_contract') {
  return {
    name,
    tool: '',
    argumentsText: '{}',
    timeout: String(DEFAULT_TIMEOUT),
    allowDestructive: false,
    expect: [],
    extraSpecKeys: [],
    incompatibleKeys: [],
  }
}

export function newExpectRow() {
  return { id: nextRowId(), path: '', op: 'exists', value: 'true', valueKind: 'boolean' }
}

/** Reset the value when the operator changes, to a valid default for it. */
export function rowForOp(row, op) {
  if (op === 'exists') return { ...row, op, value: 'true', valueKind: 'boolean' }
  if (op === 'type') return { ...row, op, value: 'string', valueKind: 'string' }
  if (op === 'min_length') return { ...row, op, value: '1', valueKind: 'number' }
  return { ...row, op, value: row.op === op ? row.value : '', valueKind: 'string' }
}

function typedValue(row) {
  const { op, value, valueKind } = row
  if (op === 'exists') return { ok: true, value: value !== 'false' }
  if (op === 'type') {
    return JSON_TYPES.includes(value) ? { ok: true, value } : { ok: false, error: 'Pick a JSON type' }
  }
  if (op === 'min_length') {
    if (!/^\d+$/.test(String(value).trim())) return { ok: false, error: 'Must be a whole number ≥ 0' }
    return { ok: true, value: parseInt(value, 10) }
  }
  switch (valueKind) {
    case 'null':
      return { ok: true, value: null }
    case 'boolean':
      if (value !== 'true' && value !== 'false') return { ok: false, error: 'Pick true or false' }
      return { ok: true, value: value === 'true' }
    case 'number': {
      const text = String(value).trim()
      if (text === '' || !Number.isFinite(Number(text))) return { ok: false, error: 'Must be a number' }
      return { ok: true, value: Number(text) }
    }
    case 'json':
      try {
        return { ok: true, value: JSON.parse(value) }
      } catch (e) {
        return { ok: false, error: `Invalid JSON: ${e.message}` }
      }
    default:
      return { ok: true, value: String(value) }
  }
}

/** Errors keyed by field; ``{}`` means the form can be written to YAML. */
export function validateContract(form, otherNames = []) {
  const errors = {}
  const name = form.name.trim()
  if (!name) errors.name = 'Name is required'
  else if (otherNames.includes(name)) errors.name = 'Another test already uses this name'
  const tool = form.tool
  if (!tool.trim()) errors.tool = 'Tool name is required'
  else if (tool !== tool.trim()) errors.tool = 'Remove leading/trailing spaces: the name must match exactly'
  else if (/[*?[\]]/.test(tool)) errors.tool = 'Use the exact tool name, not a pattern'
  try {
    const args = JSON.parse(form.argumentsText.trim() === '' ? '{}' : form.argumentsText)
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      errors.arguments = 'Arguments must be a JSON object, e.g. {"limit": 5}'
    }
  } catch (e) {
    errors.arguments = `Invalid JSON: ${e.message}`
  }
  const timeout = Number(form.timeout)
  if (String(form.timeout).trim() === '' || !Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT) {
    errors.timeout = `Timeout must be a number of seconds in (0, ${MAX_TIMEOUT}]`
  }
  const expectErrors = form.expect.map((row) => {
    const rowErrors = {}
    if (!row.path.trim()) rowErrors.path = 'Path is required, e.g. data.items.0.id'
    const typed = typedValue(row)
    if (!typed.ok) rowErrors.value = typed.error
    return rowErrors
  })
  if (expectErrors.some((e) => Object.keys(e).length > 0)) errors.expect = expectErrors
  if (form.incompatibleKeys.length > 0) {
    errors.incompatible = `A tool-call test runs without a model and cannot use: ${form.incompatibleKeys.join(', ')}. Remove them in the YAML view.`
  }
  return errors
}

export function hasErrors(errors) {
  return Object.keys(errors).length > 0
}

function formToData(form) {
  const args = JSON.parse(form.argumentsText.trim() === '' ? '{}' : form.argumentsText)
  return {
    name: form.name.trim(),
    tool: form.tool,
    arguments: args,
    timeout: Number(form.timeout),
    allowDestructive: form.allowDestructive,
    expect: form.expect.map((row) => ({ path: row.path.trim(), [row.op]: typedValue(row).value })),
  }
}

function ensureTestsSeq(doc) {
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({ version: '1.0', tests: [] })
  }
  if (!isSeq(doc.get('tests'))) doc.set('tests', doc.createNode([]))
}

/**
 * Write ``form`` into ``content`` (``index === null`` appends a new test).
 * Only keys whose value changed are rewritten. Throws on invalid input.
 */
export function applyContract(content, index, form) {
  const errors = validateContract(form)
  delete errors.name // duplicate-name checks are the caller's concern
  if (errors.tool || errors.arguments || errors.timeout || errors.expect || !form.name.trim()) {
    throw new Error('The form has validation errors')
  }
  const doc = parseDocument(content || '')
  if (doc.errors.length > 0) throw new Error('The YAML has syntax errors')
  const data = formToData(form)
  if (index === null || index === undefined) {
    ensureTestsSeq(doc)
    const test = { name: data.name, tool_call: { tool: data.tool, arguments: data.arguments } }
    if (data.timeout !== DEFAULT_TIMEOUT) test.tool_call.timeout = data.timeout
    if (data.allowDestructive) test.tool_call.allow_destructive = true
    if (data.expect.length > 0) test.expect = data.expect
    doc.get('tests').add(doc.createNode(test))
    return doc.toString(STRINGIFY)
  }
  const base = index === ROOT ? [] : ['tests', index]
  if (index === ROOT && !isMap(doc.contents)) throw new Error('Not a single-test document')
  const current = doc.getIn(base)?.toJSON?.() ?? {}
  const block = current.tool_call && typeof current.tool_call === 'object' ? current.tool_call : {}
  let changed = false
  const set = (path, value) => {
    changed = true
    doc.setIn([...base, ...path], doc.createNode(value))
  }
  const del = (path) => {
    changed = true
    doc.deleteIn([...base, ...path])
  }
  if (current.name !== data.name) set(['name'], data.name)
  if (!isMap(doc.getIn([...base, 'tool_call']))) set(['tool_call'], {})
  if (block.tool !== data.tool) set(['tool_call', 'tool'], data.tool)
  if (!deepEqual(block.arguments ?? {}, data.arguments)) set(['tool_call', 'arguments'], data.arguments)
  const currentTimeout = block.timeout === undefined ? DEFAULT_TIMEOUT : block.timeout
  if (currentTimeout !== data.timeout) set(['tool_call', 'timeout'], data.timeout)
  if (data.allowDestructive) {
    if (block.allow_destructive !== true) set(['tool_call', 'allow_destructive'], true)
  } else if ('allow_destructive' in block) {
    // Unticking removes the opt-in rather than leaving a stale `true`.
    del(['tool_call', 'allow_destructive'])
  }
  const currentExpect = Array.isArray(current.expect) ? current.expect : []
  if (!deepEqual(currentExpect, data.expect)) {
    if (data.expect.length === 0) del(['expect'])
    else set(['expect'], data.expect)
  }
  // Untouched forms return the text as-is (no re-serialization at all).
  return changed ? doc.toString(STRINGIFY) : content
}

export function removeTest(content, index) {
  const doc = parseDocument(content)
  if (doc.errors.length > 0) throw new Error('The YAML has syntax errors')
  if (index === ROOT) throw new Error('A single-test document cannot remove its only test')
  doc.deleteIn(['tests', index])
  return doc.toString(STRINGIFY)
}

/** Every comment in a YAML text, in document order. */
export function collectComments(content) {
  const doc = parseDocument(content || '')
  const out = []
  const take = (c) => {
    if (typeof c === 'string' && c.trim()) out.push(...c.split('\n').map((l) => l.trim()).filter(Boolean))
  }
  take(doc.commentBefore)
  visit(doc, (_key, node) => {
    if (node && typeof node === 'object') {
      take(node.commentBefore)
      take(node.comment)
    }
  })
  take(doc.comment)
  return out
}

/** Comments present in ``before`` but missing from ``after`` (multiset). */
export function lostComments(before, after) {
  const remaining = collectComments(after)
  const lost = []
  for (const c of collectComments(before)) {
    const i = remaining.indexOf(c)
    if (i === -1) lost.push(c)
    else remaining.splice(i, 1)
  }
  return lost
}

export const TOOL_CONTRACT_TEMPLATE = `version: "1.0"
name: Tool contract tests

# Direct tool calls with no model: each test calls one tool and checks the
# shape of its result. Exit codes: 0 PASS, 1 FAIL, 2 ERROR, 3 BLOCKED.
tests:
  - name: example_contract
    tool_call:
      tool: your_tool_name
      arguments: {}
      timeout: 15
    expect:
      - path: status
        exists: true
`

/** Mirror of the runner's destructive check (testmcpy/evals/tool_contract.py). */
export function isDestructive(annotations) {
  if (!annotations || typeof annotations !== 'object') return false
  if (annotations.destructiveHint === true) return true
  // Per the MCP spec destructiveHint defaults to true for non-read-only tools.
  return annotations.readOnlyHint === false && annotations.destructiveHint == null
}

/**
 * What the selected profile says about a tool before it runs.
 * ``tools`` is the /api/mcp/tools list, or null when it could not be loaded.
 * Missing metadata is reported as unknown, never as safe.
 */
export function toolSafety(tools, toolName, allowDestructive) {
  if (!toolName) return null
  if (!Array.isArray(tools)) {
    return {
      level: 'unavailable',
      message: 'Tool metadata for the selected profile is unavailable, so its safety is unknown. The runner still refuses tools annotated destructive unless you allow them.',
    }
  }
  const tool = tools.find((t) => t.name === toolName)
  if (!tool) return { level: 'not_advertised', message: 'Not advertised by the selected profile. The run will FAIL without calling anything.' }
  const ann = tool.annotations
  if (isDestructive(ann)) {
    return allowDestructive
      ? { level: 'destructive_allowed', message: 'The server marks this tool destructive. You allowed it: running this test will call it for real.' }
      : { level: 'destructive', message: 'The server marks this tool destructive. The run will be BLOCKED without calling it unless you tick “Allow calling a tool annotated destructive”.' }
  }
  if (ann && ann.readOnlyHint === true) {
    return { level: 'read_only', message: 'The server marks this tool read-only.' }
  }
  if (ann && ann.readOnlyHint === false && ann.destructiveHint === false) {
    return { level: 'write', message: 'The server marks this tool as changing data but not destructive. The runner will call it.' }
  }
  return {
    level: 'unknown',
    message: 'The server advertises no read-only/destructive annotation for this tool. Its safety is unknown, not safe: the runner will call it.',
  }
}
