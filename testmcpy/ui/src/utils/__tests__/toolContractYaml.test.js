import { describe, it, expect } from 'vitest'
import { parseDocument } from 'yaml'
import {
  parseSuite, formFromTest, newContractForm, newExpectRow, rowForOp,
  validateContract, hasErrors, applyContract, removeTest, lostComments,
  TOOL_CONTRACT_TEMPLATE, ROOT, toolSafety, isDestructive,
} from '../toolContractYaml'

const SUITE = `version: "1.0"
name: Mixed suite

# keep: file comment
tests:
  - name: llm_test
    prompt: "List the widgets"   # keep: prompt comment
    evaluators:
      - name: execution_successful

  # keep: before contract
  - name: info_contract
    tool_call:
      tool: get_server_info
      arguments: {}
      timeout: 15
      permission_error_patterns: ["nope"]
    expect:
      - path: server_summary
        type: object
      - path: status
        exists: true
`

const load = (text) => parseDocument(text).toJS()

describe('parseSuite', () => {
  it('splits LLM and tool-call tests and builds a form', () => {
    const { tests, error } = parseSuite(SUITE)
    expect(error).toBeNull()
    expect(tests.map((t) => t.kind)).toEqual(['llm', 'tool_call'])
    const form = tests[1].form
    expect(form.tool).toBe('get_server_info')
    expect(form.timeout).toBe('15')
    expect(form.extraSpecKeys).toEqual(['permission_error_patterns'])
    expect(form.expect.map((r) => [r.path, r.op, r.value])).toEqual([
      ['server_summary', 'type', 'object'],
      ['status', 'exists', 'true'],
    ])
  })

  it('reports syntax errors and single-test documents instead of guessing', () => {
    expect(parseSuite('tests: [').error).toMatch(/syntax/i)
    expect(parseSuite('name: x\nprompt: y\n').error).toMatch(/single LLM test/)
    expect(parseSuite('').error).toBeNull()
  })
})

describe('applyContract', () => {
  it('round-trips an unchanged form byte-for-byte', () => {
    const { tests } = parseSuite(SUITE)
    expect(applyContract(SUITE, 1, tests[1].form)).toBe(SUITE)
  })

  it('edits only owned keys and keeps comments, LLM tests and unknown keys', () => {
    const { tests } = parseSuite(SUITE)
    const form = { ...tests[1].form, tool: 'get_server_status', timeout: '20' }
    form.expect = [...form.expect, { ...newExpectRow(), path: 'count', op: 'equals', value: '3', valueKind: 'number' }]
    const out = applyContract(SUITE, 1, form)
    expect(lostComments(SUITE, out)).toEqual([])
    const data = load(out)
    expect(data.tests[0]).toEqual(load(SUITE).tests[0])
    expect(data.tests[1].tool_call).toEqual({
      tool: 'get_server_status', arguments: {}, timeout: 20, permission_error_patterns: ['nope'],
    })
    expect(data.tests[1].expect[2]).toEqual({ path: 'count', equals: 3 })
  })

  it('writes every operator with a typed value', () => {
    const form = newContractForm('typed')
    form.tool = 'get_x'
    form.argumentsText = '{"limit": 5, "tags": ["a"]}'
    form.expect = [
      { ...rowForOp(newExpectRow(), 'exists'), path: 'a', value: 'false' },
      { ...rowForOp(newExpectRow(), 'type'), path: 'b', value: 'integer' },
      { ...rowForOp(newExpectRow(), 'min_length'), path: 'c', value: '2' },
      { ...rowForOp(newExpectRow(), 'equals'), path: 'd', value: 'ok', valueKind: 'string' },
      { ...rowForOp(newExpectRow(), 'equals'), path: 'e', value: '1.5', valueKind: 'number' },
      { ...rowForOp(newExpectRow(), 'equals'), path: 'f', value: 'true', valueKind: 'boolean' },
      { ...rowForOp(newExpectRow(), 'equals'), path: 'g', value: '', valueKind: 'null' },
      { ...rowForOp(newExpectRow(), 'contains'), path: 'h', value: '{"id": 1}', valueKind: 'json' },
      { ...rowForOp(newExpectRow(), 'equals'), path: 'i', value: '42', valueKind: 'string' },
    ]
    const out = applyContract('', null, form)
    const test = load(out).tests[0]
    expect(test.tool_call).toEqual({ tool: 'get_x', arguments: { limit: 5, tags: ['a'] } })
    expect(test.expect).toEqual([
      { path: 'a', exists: false },
      { path: 'b', type: 'integer' },
      { path: 'c', min_length: 2 },
      { path: 'd', equals: 'ok' },
      { path: 'e', equals: 1.5 },
      { path: 'f', equals: true },
      { path: 'g', equals: null },
      { path: 'h', contains: { id: 1 } },
      { path: 'i', equals: '42' },
    ])
    // Reopening yields the same typed rows.
    const reopened = formFromTest(test).expect.map(({ path, op, value, valueKind }) => [path, op, value, valueKind])
    expect(reopened[4]).toEqual(['e', 'equals', '1.5', 'number'])
    expect(reopened[8]).toEqual(['i', 'equals', '42', 'string'])
    expect(applyContract(out, 0, formFromTest(test))).toBe(out)
  })

  it('appends to an existing suite and to the template', () => {
    const form = { ...newContractForm('added'), tool: 'get_y' }
    const out = applyContract(TOOL_CONTRACT_TEMPLATE, null, form)
    expect(lostComments(TOOL_CONTRACT_TEMPLATE, out)).toEqual([])
    expect(load(out).tests.map((t) => t.name)).toEqual(['example_contract', 'added'])
  })

  it('never adds allow_destructive implicitly, and removes it when unticked', () => {
    const form = { ...newContractForm('d'), tool: 'delete_x' }
    expect(applyContract('', null, form)).not.toMatch(/allow_destructive/)
    const on = applyContract('', null, { ...form, allowDestructive: true })
    expect(load(on).tests[0].tool_call.allow_destructive).toBe(true)
    const off = applyContract(on, 0, { ...formFromTest(load(on).tests[0]), allowDestructive: false })
    expect(off).not.toMatch(/allow_destructive/)
  })

  it('refuses to write invalid input', () => {
    const form = { ...newContractForm('bad'), tool: 'x', argumentsText: '[1]' }
    expect(() => applyContract('', null, form)).toThrow()
  })
})

describe('validateContract', () => {
  const valid = { ...newContractForm('ok'), tool: 'get_x' }
  it('accepts a minimal form', () => {
    expect(hasErrors(validateContract(valid))).toBe(false)
  })
  it.each([
    [{ name: ' ' }, 'name'],
    [{ tool: '' }, 'tool'],
    [{ tool: ' get_x' }, 'tool'],
    [{ tool: 'get_*' }, 'tool'],
    [{ argumentsText: '{bad' }, 'arguments'],
    [{ argumentsText: '[]' }, 'arguments'],
    [{ argumentsText: 'null' }, 'arguments'],
    [{ timeout: '0' }, 'timeout'],
    [{ timeout: '301' }, 'timeout'],
    [{ timeout: 'abc' }, 'timeout'],
    [{ expect: [{ ...newExpectRow(), path: '' }] }, 'expect'],
    [{ expect: [{ ...rowForOp(newExpectRow(), 'min_length'), path: 'a', value: '-1' }] }, 'expect'],
    [{ expect: [{ ...rowForOp(newExpectRow(), 'equals'), path: 'a', value: 'x', valueKind: 'number' }] }, 'expect'],
    [{ expect: [{ ...rowForOp(newExpectRow(), 'equals'), path: 'a', value: '{', valueKind: 'json' }] }, 'expect'],
    [{ incompatibleKeys: ['prompt'] }, 'incompatible'],
  ])('rejects %j', (patch, key) => {
    expect(validateContract({ ...valid, ...patch })).toHaveProperty(key)
  })
  it('rejects duplicate names', () => {
    expect(validateContract(valid, ['ok'])).toHaveProperty('name')
  })
})

describe('removeTest / lostComments', () => {
  it('removes one test and keeps the rest', () => {
    const out = removeTest(SUITE, 0)
    expect(load(out).tests.map((t) => t.name)).toEqual(['info_contract'])
    expect(lostComments(SUITE, out)).toContain('keep: prompt comment')
  })
})

const SINGLE = `# Single tool contract at the top level
version: "1.0"
name: solo_contract
owner_note: keep me   # unknown top-level key
tool_call:
  tool: get_server_info
  arguments: {}
  permission_error_patterns: ["nope"]
expect:
  # why
  - path: status
    exists: true
`

describe('single-test documents', () => {
  it('parses a root tool_call as one editable test', () => {
    const { tests, error, single } = parseSuite(SINGLE)
    expect(error).toBeNull()
    expect(single).toBe(true)
    expect(tests).toHaveLength(1)
    expect(tests[0].index).toBe(ROOT)
    expect(tests[0].form.tool).toBe('get_server_info')
  })

  it('round-trips byte-for-byte and edits in place without adding a tests list', () => {
    const form = parseSuite(SINGLE).tests[0].form
    expect(applyContract(SINGLE, ROOT, form)).toBe(SINGLE)
    const out = applyContract(SINGLE, ROOT, { ...form, tool: 'get_server_status', timeout: '20' })
    const data = load(out)
    expect(data.tests).toBeUndefined()
    expect(data.owner_note).toBe('keep me')
    expect(data.tool_call).toEqual({
      tool: 'get_server_status', arguments: {}, permission_error_patterns: ['nope'], timeout: 20,
    })
    expect(lostComments(SINGLE, out)).toEqual([])
  })

  it('cannot remove its only test', () => {
    expect(() => removeTest(SINGLE, ROOT)).toThrow()
  })
})

describe('toolSafety', () => {
  const tools = [
    { name: 'read_tool', annotations: { readOnlyHint: true } },
    { name: 'delete_tool', annotations: { destructiveHint: true } },
    { name: 'implicit_destructive', annotations: { readOnlyHint: false } },
    { name: 'write_tool', annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'bare_tool', annotations: null },
  ]
  it.each([
    ['read_tool', false, 'read_only'],
    ['delete_tool', false, 'destructive'],
    ['delete_tool', true, 'destructive_allowed'],
    ['implicit_destructive', false, 'destructive'],
    ['write_tool', false, 'write'],
    ['bare_tool', false, 'unknown'],
    ['missing_tool', false, 'not_advertised'],
  ])('%s (allow=%s) -> %s', (name, allow, level) => {
    expect(toolSafety(tools, name, allow).level).toBe(level)
  })
  it('treats unavailable metadata as unknown, never safe', () => {
    expect(toolSafety(null, 'read_tool', false).level).toBe('unavailable')
    expect(toolSafety(null, 'read_tool', false).message).toMatch(/unknown/)
    expect(toolSafety(tools, 'bare_tool', false).message).toMatch(/unknown, not safe/)
  })
  it('matches the runner rule', () => {
    expect(isDestructive({ destructiveHint: true, readOnlyHint: true })).toBe(true)
    expect(isDestructive({ readOnlyHint: false, destructiveHint: false })).toBe(false)
    expect(isDestructive(undefined)).toBe(false)
  })
})
