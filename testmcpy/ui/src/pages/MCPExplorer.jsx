import React, { useState, useEffect, useRef } from 'react'
import { useNotification } from '../components/NotificationProvider'
import { Server, ChevronDown, ChevronRight, Copy, Check, EyeOff, Sparkles, Code2, Search, Command, HelpCircle, CheckSquare, Square, MessageSquare, Wand2, TestTube2, Play, Clock, Bug, AlertCircle, GitCompare, LayoutList, LayoutGrid, History, Diff } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import ReactJson from '@microlink/react-json-view'
import ParameterCard from '../components/ParameterCard'
import Badge from '../components/Badge'
import TestGenerationModal from '../components/TestGenerationModal'
import SchemaCodeViewer from '../components/SchemaCodeViewer'
import OptimizeDocsModal from '../components/OptimizeDocsModal'
import './MCPExplorer.css'
import ExplorerDialog from '../components/ExplorerDialog'
import ToolDebugModal from '../components/ToolDebugModal'
import { ToolCardSkeleton } from '../components/SkeletonLoader'
import MCPProfileSelector from '../components/MCPProfileSelector'
import { LoadingSpinner } from '../components/LoadingSpinner'
import { useEditorTheme } from '../hooks/useEditorTheme'

function MCPExplorer({ selectedProfiles = [] }) {
  const { success: notifySuccess, error: notifyError, warning: notifyWarning, info: notifyInfo } = useNotification()
  const navigate = useNavigate()
  const { jsonTheme } = useEditorTheme()
  const [tools, setTools] = useState([])
  const [resources, setResources] = useState([])
  const [prompts, setPrompts] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [expandedTools, setExpandedTools] = useState(new Set())
  const [copiedId, setCopiedId] = useState(null)
  const [activeTab, setActiveTab] = useState('tools')
  const [showCodeViewer, setShowCodeViewer] = useState(new Set())
  const [selectedToolForGeneration, setSelectedToolForGeneration] = useState(null)
  const [selectedToolForOptimization, setSelectedToolForOptimization] = useState(null)
  const [selectedToolForDebug, setSelectedToolForDebug] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [selectedTools, setSelectedTools] = useState(new Set())
  const [batchMode, setBatchMode] = useState(false)
  const [toolTests, setToolTests] = useState({}) // Map of tool name -> test info
  const [runningTests, setRunningTests] = useState(new Set()) // Set of tool names currently running tests
  const [viewMode, setViewMode] = useState(() => localStorage.getItem('explorerViewMode') || 'grid') // 'list' or 'grid'
  const [expandedToolModal, setExpandedToolModal] = useState(null) // Tool object for expanded modal in grid view
  const [codeViewerSchema, setCodeViewerSchema] = useState({}) // Map of tool name -> 'request' or 'response'
  const [batchGenProgress, setBatchGenProgress] = useState('') // Progress text for batch generation

  // Tools cache: profileId -> { tools: [...], loadedAt: timestamp }
  const toolsCacheRef = useRef({})
  const CACHE_TTL_MS = 60000

  // Smoke test state
  const [smokeTestReport, setSmokeTestReport] = useState(null)
  const [runningSmokeTest, setRunningSmokeTest] = useState(false)
  const [showSmokeTestResults, setShowSmokeTestResults] = useState(false)
  const [smokeTestHistory, setSmokeTestHistory] = useState([])
  const [showSmokeTestHistory, setShowSmokeTestHistory] = useState(false)

  // Schema diff state
  const [diffProfile1, setDiffProfile1] = useState([])
  const [diffProfile2, setDiffProfile2] = useState([])
  const [diffResults, setDiffResults] = useState(null)
  const [runningDiff, setRunningDiff] = useState(false)

  // Comparison mode state
  const [compareProfile1, setCompareProfile1] = useState([])
  const [compareProfile2, setCompareProfile2] = useState([])
  const [compareToolName, setCompareToolName] = useState('')
  const [compareParameters, setCompareParameters] = useState('{}')
  const [compareIterations, setCompareIterations] = useState(3)
  const [comparisonResults, setComparisonResults] = useState(null)
  const [runningComparison, setRunningComparison] = useState(false)

  // For Explorer, only use the first selected profile (single MCP at a time)
  const activeProfile = selectedProfiles.length > 0 ? selectedProfiles[0] : null
  const hasMultipleSelected = selectedProfiles.length > 1

  // Load data on mount and when active profile changes
  useEffect(() => {
    loadData()
    loadToolTests()
  }, [activeProfile])

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyPress = (e) => {
      // Let the top dialog own Escape and all editing shortcuts.
      if (e.target.closest?.('dialog') || e.ctrlKey || e.metaKey || e.altKey) return
      // Ignore if typing in an input
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
        if (e.key === 'Escape') {
          e.target.blur()
          setSearchQuery('')
        }
        return
      }

      // "/" - Focus search
      if (e.key === '/') {
        e.preventDefault()
        document.getElementById('explorer-search')?.focus()
      }

      // "?" - Show shortcuts
      if (e.key === '?') {
        e.preventDefault()
        setShowShortcuts(!showShortcuts)
      }

      // "Escape" - Close modals/clear search
      if (e.key === 'Escape') {
        setShowShortcuts(false)
        setSearchQuery('')
        setSelectedToolForGeneration(null)
        setSelectedToolForOptimization(null)
        setExpandedToolModal(null)
      }

      // "c" - Copy first visible tool
      if (e.key === 'c') {
        const visibleTools = filterTools()
        if (visibleTools.length > 0) {
          copyToClipboard(visibleTools[0].name, 'quick-copy')
        }
      }
    }

    window.addEventListener('keydown', handleKeyPress)
    return () => window.removeEventListener('keydown', handleKeyPress)
  }, [showShortcuts, searchQuery])

  // Retry with exponential backoff. Kept local (rather than useSafeFetch)
  // because it carries OAuth-specific behavior: 401/403 flips the loading
  // phase to 'authenticating' and waits longer for the OAuth popup.
  // Prefer useSafeFetch for new code without that requirement.
  const fetchWithRetry = async (url, retries = 6) => {
    let needsAuth = false
    for (let i = 0; i < retries; i++) {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 15000)
      try {
        const response = await fetch(url, { signal: controller.signal })
        if (response.status === 401 || response.status === 403) {
          if (!needsAuth) {
            needsAuth = true
            setLoadingPhase('authenticating')
          }
          throw new Error(`HTTP ${response.status}`)
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        // Auth succeeded — clear auth phase
        if (needsAuth) {
          setLoadingPhase('loaded')
        }
        return response
      } catch (error) {
        if (i === retries - 1) throw error
        const backoff = Math.min(1000 * 2 ** i, 8000)
        // OAuth popups take time — never poll faster than every 3s during auth
        const waitTime = needsAuth ? Math.max(backoff, 3000) : backoff
        console.log(`Retry ${i + 1}/${retries} for ${url} (${needsAuth ? 'auth' : 'connect'})...`)
        await new Promise(resolve => setTimeout(resolve, waitTime))
      } finally {
        clearTimeout(timeoutId)
      }
    }
  }

  const [loadingPhase, setLoadingPhase] = useState('connecting')
  const [loadingElapsed, setLoadingElapsed] = useState(0)

  const loadData = async () => {
    setLoading(true)
    setLoadingPhase('connecting')
    setLoadingElapsed(0)
    setError(null)

    // Tick elapsed time every second while loading
    const startTime = Date.now()
    const elapsedTimer = setInterval(() => {
      setLoadingElapsed(Math.floor((Date.now() - startTime) / 1000))
    }, 1000)

    try {
      // Only use the first selected profile for Explorer (single MCP at a time)
      const params = new URLSearchParams()
      if (activeProfile) {
        params.append('profiles', activeProfile)
      }
      const queryString = params.toString() ? `?${params.toString()}` : ''

      // Check tools cache before fetching
      const cacheKey = activeProfile || '__default__'
      const cached = toolsCacheRef.current[cacheKey]
      const now = new Date().getTime()
      let toolsData = null
      if (cached && (now - cached.loadedAt) < CACHE_TTL_MS) {
        toolsData = cached.tools
      }

      // With no profile selected there is nothing to wait for — fail fast
      // (single attempt) so the setup guidance below appears immediately.
      const retries = activeProfile ? undefined : 1
      const [resourcesRes, promptsRes] = await Promise.all([
        fetchWithRetry(`/api/mcp/resources${queryString}`, retries),
        fetchWithRetry(`/api/mcp/prompts${queryString}`, retries),
      ])

      if (toolsData === null) {
        const toolsRes = await fetchWithRetry(`/api/mcp/tools${queryString}`, retries)
        toolsData = await toolsRes.json()
        toolsCacheRef.current[cacheKey] = { tools: toolsData, loadedAt: new Date().getTime() }
      }

      setLoadingPhase('loaded')
      setTools(toolsData)
      setResources(await resourcesRes.json())
      setPrompts(await promptsRes.json())
    } catch (err) {
      console.error('Failed to load MCP data:', err)
      setError(err.message || 'Failed to load MCP data')
    } finally {
      clearInterval(elapsedTimer)
      setLoading(false)
    }
  }

  const loadToolTests = async () => {
    try {
      const res = await fetch('/api/tests')
      const data = await res.json()

      // Build a map of tool name -> test info
      const testsMap = {}

      // Process folders (folders are named after tools)
      Object.entries(data.folders || {}).forEach(([folderName, files]) => {
        testsMap[folderName] = {
          count: files.length,
          files: files,
          lastRun: getLastTestRunResult(folderName),
        }
      })

      setToolTests(testsMap)
    } catch (error) {
      console.error('Failed to load tool tests:', error)
    }
  }

  const sanitizeToolName = (toolName) => {
    // Convert tool name to safe folder name (same logic as backend)
    return toolName.replace(/[^a-zA-Z0-9_-]/g, '_')
  }

  const getLastTestRunResult = (toolName) => {
    // Try to get last test result from localStorage
    try {
      const key = `test_result_${toolName}`
      const stored = localStorage.getItem(key)
      if (stored) {
        return JSON.parse(stored)
      }
    } catch (error) {
      console.error('Failed to load test result:', error)
    }
    return null
  }

  const saveTestRunResult = (toolName, result) => {
    try {
      const key = `test_result_${toolName}`
      localStorage.setItem(key, JSON.stringify({
        timestamp: Date.now(),
        passed: result.summary.passed,
        failed: result.summary.failed,
        total: result.summary.total,
      }))
    } catch (error) {
      console.error('Failed to save test result:', error)
    }
  }

  const runToolTests = async (toolName) => {
    const safeName = sanitizeToolName(toolName)
    const testInfo = toolTests[safeName]

    if (!testInfo || testInfo.count === 0) {
      notifyInfo('No tests found for this tool')
      return
    }

    setRunningTests(prev => new Set([...prev, toolName]))

    try {
      // Use the new backend endpoint that runs all tests for a tool
      const res = await fetch(`/api/tests/run-tool/${encodeURIComponent(toolName)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })

      if (res.ok) {
        const result = await res.json()

        // Save result
        saveTestRunResult(safeName, result)

        // Reload test info to show updated status
        await loadToolTests()

        const summary = result.summary
        const reportFn = summary.failed > 0 ? notifyWarning : notifySuccess
        reportFn(`Passed ${summary.passed}/${summary.total} (${result.files_tested.length} file(s) tested)`, 'Test run complete')
      } else {
        const error = await res.json()
        console.error('Test run failed:', error)
        notifyError(`Failed to run tests: ${error.detail || 'Unknown error'}`)
      }
    } catch (error) {
      console.error('Failed to run tests:', error)
      notifyError(`Failed to run tests: ${error.message}`)
    } finally {
      setRunningTests(prev => {
        const next = new Set(prev)
        next.delete(toolName)
        return next
      })
    }
  }

  const runSmokeTest = async () => {
    if (!activeProfile) {
      notifyWarning('No MCP profile selected')
      return
    }

    setRunningSmokeTest(true)
    setSmokeTestReport(null)

    try {
      // Extract profile ID from "profile_id:mcp_name" format
      const profileId = activeProfile.split(':')[0]

      const res = await fetch('/api/smoke-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile_id: profileId,
          test_all_tools: true,
          max_tools_to_test: 10,
        }),
      })

      if (res.ok) {
        const report = await res.json()
        setSmokeTestReport(report)
        setShowSmokeTestResults(true)
      } else {
        const error = await res.json()
        console.error('Smoke test failed:', error)
        notifyError(`Failed to run smoke test: ${error.detail || 'Unknown error'}`)
      }
    } catch (error) {
      console.error('Failed to run smoke test:', error)
      notifyError(`Failed to run smoke test: ${error.message}`)
    } finally {
      setRunningSmokeTest(false)
    }
  }

  const loadSmokeTestHistory = async () => {
    try {
      const profileId = activeProfile?.split(':')[0]
      const url = profileId
        ? `/api/smoke-reports/list?profile_id=${encodeURIComponent(profileId)}&limit=20`
        : '/api/smoke-reports/list?limit=20'

      const res = await fetch(url)
      if (res.ok) {
        const data = await res.json()
        setSmokeTestHistory(data.reports || [])
      }
    } catch (error) {
      console.error('Failed to load smoke test history:', error)
    }
  }

  const viewSmokeTestReport = async (reportId) => {
    try {
      const res = await fetch(`/api/smoke-reports/report/${reportId}`)
      if (res.ok) {
        const report = await res.json()
        setSmokeTestReport(report)
        setShowSmokeTestHistory(false)
        setShowSmokeTestResults(true)
      }
    } catch (error) {
      console.error('Failed to load smoke test report:', error)
    }
  }

  const tryInChat = (tool) => {
    // Navigate to chat with pre-filled tool information
    // We'll store the tool info in localStorage for the chat to pick up
    try {
      localStorage.setItem('prefillTool', JSON.stringify({
        name: tool.name,
        description: tool.description,
        schema: tool.input_schema,
      }))
      navigate('/chat')
    } catch (error) {
      console.error('Failed to navigate to chat:', error)
    }
  }

  const toggleTool = (toolName) => {
    const newExpanded = new Set(expandedTools)
    if (newExpanded.has(toolName)) {
      newExpanded.delete(toolName)
    } else {
      newExpanded.add(toolName)
    }
    setExpandedTools(newExpanded)
  }

  const copyToClipboard = (text, id) => {
    navigator.clipboard.writeText(text)
    setCopiedId(id)
    setTimeout(() => setCopiedId(null), 2000)
  }

  const toggleCodeViewer = (toolName) => {
    const newShowCode = new Set(showCodeViewer)
    if (newShowCode.has(toolName)) {
      newShowCode.delete(toolName)
    } else {
      newShowCode.add(toolName)
    }
    setShowCodeViewer(newShowCode)
  }

  const handleTestGenerationSuccess = (data) => {
    // Show success notification
    notifySuccess(`Generated ${data.test_count} test(s) in ${data.filename}`)
    // Close modal
    setSelectedToolForGeneration(null)
    // Reload test info to show the new tests
    loadToolTests()
  }

  const toggleToolSelection = (toolName) => {
    const newSelected = new Set(selectedTools)
    if (newSelected.has(toolName)) {
      newSelected.delete(toolName)
    } else {
      newSelected.add(toolName)
    }
    setSelectedTools(newSelected)
  }

  const selectAllTools = () => {
    setSelectedTools(new Set(filterTools().map(t => t.name)))
  }

  const deselectAllTools = () => {
    setSelectedTools(new Set())
  }

  const generateBatchTests = async () => {
    if (selectedTools.size === 0) {
      notifyWarning('Please select at least one tool')
      return
    }

    const selectedToolList = tools.filter(t => selectedTools.has(t.name))
    const total = selectedToolList.length

    if (total === 1) {
      // Single tool: open modal as before
      setSelectedToolForGeneration(selectedToolList[0])
      return
    }

    // Multiple tools: generate sequentially
    const results = []
    for (let i = 0; i < selectedToolList.length; i++) {
      const tool = selectedToolList[i]
      setBatchGenProgress(`Generating for tool ${i + 1} of ${total}: ${tool.name}...`)
      try {
        const profileId = activeProfile ? activeProfile.split(':')[0] : null
        const res = await fetch('/api/tests/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tool_name: tool.name,
            tool_description: tool.description,
            tool_schema: tool.input_schema,
            profile_id: profileId,
            llm_profile: localStorage.getItem('selectedLLMProfile') || null,
          }),
        })
        if (res.ok) {
          const data = await res.json()
          results.push({ tool: tool.name, success: true, count: data.test_count, file: data.filename })
        } else {
          const err = await res.json().catch(() => ({}))
          results.push({ tool: tool.name, success: false, error: err.detail || 'Unknown error' })
        }
      } catch (err) {
        results.push({ tool: tool.name, success: false, error: err.message })
      }
    }

    setBatchGenProgress('')
    const succeeded = results.filter(r => r.success)
    const failed = results.filter(r => !r.success)
    let msg = `${succeeded.length}/${total} tools succeeded.`
    if (failed.length > 0) {
      msg += ' Failed: ' + failed.map(r => `${r.tool} (${r.error})`).join(', ')
    }
    const reportBatch = failed.length > 0 ? notifyWarning : notifySuccess
    reportBatch(msg, 'Batch generation complete')
    loadToolTests()
  }

  // Toggle view mode between list and grid
  const toggleViewMode = () => {
    const newMode = viewMode === 'list' ? 'grid' : 'list'
    setViewMode(newMode)
    localStorage.setItem('explorerViewMode', newMode)
  }

  // Fuzzy filter tools/resources/prompts
  const filterTools = () => {
    if (!searchQuery.trim()) return tools
    const query = searchQuery.toLowerCase()
    return tools.filter(tool =>
      tool.name.toLowerCase().includes(query) ||
      tool.description.toLowerCase().includes(query)
    )
  }

  const filterResources = () => {
    if (!searchQuery.trim()) return resources
    const query = searchQuery.toLowerCase()
    return resources.filter(res =>
      res.name.toLowerCase().includes(query) ||
      res.description.toLowerCase().includes(query)
    )
  }

  const filterPrompts = () => {
    if (!searchQuery.trim()) return prompts
    const query = searchQuery.toLowerCase()
    return prompts.filter(prompt =>
      prompt.name.toLowerCase().includes(query) ||
      prompt.description.toLowerCase().includes(query)
    )
  }

  // Run schema diff
  const runSchemaDiff = async () => {
    if (diffProfile1.length === 0 || diffProfile2.length === 0) {
      notifyWarning('Please select two profiles to compare')
      return
    }

    setRunningDiff(true)
    setDiffResults(null)

    try {
      const response = await fetch('/api/tools/diff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile1: diffProfile1[0],
          profile2: diffProfile2[0],
        }),
      })

      if (!response.ok) {
        const error = await response.json()
        throw new Error(error.detail || 'Schema diff failed')
      }

      const data = await response.json()
      setDiffResults(data)
    } catch (error) {
      console.error('Schema diff error:', error)
      notifyError(`Schema diff failed: ${error.message}`)
    } finally {
      setRunningDiff(false)
    }
  }

  // Run tool comparison
  const runComparison = async () => {
    if (!compareToolName.trim()) {
      notifyWarning('Please select a tool to compare')
      return
    }
    if (compareProfile1.length === 0 || compareProfile2.length === 0) {
      notifyWarning('Please select two profiles/servers to compare')
      return
    }
    if (compareProfile1[0] === compareProfile2[0]) {
      notifyWarning('Please select two different profiles/servers')
      return
    }

    let parameters = {}
    try {
      parameters = JSON.parse(compareParameters)
    } catch (e) {
      notifyWarning('Invalid JSON in parameters field')
      return
    }

    setRunningComparison(true)
    setComparisonResults(null)

    try {
      const response = await fetch('/api/tools/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tool_name: compareToolName,
          profile1: compareProfile1[0],
          profile2: compareProfile2[0],
          parameters: parameters,
          iterations: compareIterations,
        }),
      })

      if (!response.ok) {
        const error = await response.json()
        throw new Error(error.detail || 'Comparison failed')
      }

      const data = await response.json()
      setComparisonResults(data)
    } catch (error) {
      console.error('Comparison error:', error)
      notifyError(`Comparison failed: ${error.message}`)
    } finally {
      setRunningComparison(false)
    }
  }

  if (loading) {
    const phaseMessages = {
      connecting: 'Connecting to MCP server...',
      authenticating: 'Authenticating — a browser window may open for OAuth',
      loaded: 'Loading tools...',
    }
    return (
      <div className="explorer h-full flex flex-col">
        <div className="p-4 border-b border-border bg-surface-elevated">
          <h1 className="text-xl md:text-2xl font-semibold text-text-primary">Explorer</h1>
          <div className="flex items-center gap-2 mt-1">
            <LoadingSpinner size={16} />
            <p className="text-text-secondary text-sm md:text-base">
              {phaseMessages[loadingPhase] || 'Loading MCP data...'}
            </p>
            {loadingElapsed > 0 && (
              <span className="text-xs text-text-disabled">{loadingElapsed}s</span>
            )}
          </div>
          {loadingPhase === 'authenticating' && (
            <div className="mt-2 p-2 rounded bg-amber-500/10 border border-amber-500/20 text-xs text-amber-400">
              OAuth authentication in progress. Complete the sign-in in your browser, then this page will load automatically.
            </div>
          )}
        </div>
        <div className="explorer-content flex-1 overflow-auto p-4 bg-background-subtle">
          <div className="max-w-5xl mx-auto space-y-4">
            {Array.from({ length: 5 }).map((_, idx) => (
              <ToolCardSkeleton key={idx} />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (error && !activeProfile) {
    return (
      <div className="explorer h-full flex flex-col">
        <div className="p-4 border-b border-border bg-surface-elevated">
          <h1 className="text-xl md:text-2xl font-semibold text-text-primary">Explorer</h1>
          <p className="text-text-secondary mt-1 text-base">
            No MCP server connected
          </p>
        </div>
        <div className="explorer-content flex-1 overflow-auto p-4 bg-background-subtle">
          <div className="max-w-2xl mx-auto mt-8">
            <div className="bg-surface-elevated border border-border rounded-lg p-8 text-center">
              <Server size={48} className="text-text-tertiary mx-auto mb-4" />
              <h2 className="text-xl font-semibold mb-2">Connect an MCP server to get started</h2>
              <p className="text-text-secondary mb-6">
                The Explorer lists the tools, resources and prompts of a connected
                MCP server. Two quick steps:
              </p>
              <div className="text-left max-w-md mx-auto space-y-3 mb-6">
                <div className="flex items-start gap-3">
                  <span className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/15 text-primary text-sm font-semibold flex items-center justify-center">1</span>
                  <div>
                    <p className="font-medium">Add an MCP profile</p>
                    <p className="text-sm text-text-secondary">Point testmcpy at your MCP server URL and auth.</p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <span className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/15 text-primary text-sm font-semibold flex items-center justify-center">2</span>
                  <div>
                    <p className="font-medium">Pick an LLM profile</p>
                    <p className="text-sm text-text-secondary">Needed to run tests and chat against the tools.</p>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-center gap-3">
                <button onClick={() => navigate('/mcp-profiles')} className="btn btn-primary">
                  Configure MCP profile
                </button>
                <button onClick={() => navigate('/llm-profiles')} className="btn btn-secondary">
                  LLM profiles
                </button>
              </div>
              <button onClick={loadData} className="mt-4 text-sm text-text-tertiary hover:text-text-primary underline">
                Retry connection
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="explorer h-full flex flex-col">
        <div className="p-4 border-b border-border bg-surface-elevated">
          <h1 className="text-xl md:text-2xl font-semibold text-text-primary">Explorer</h1>
          <p className="text-text-secondary mt-1 text-base">
            Failed to load MCP data
          </p>
        </div>
        <div className="explorer-content flex-1 overflow-auto p-4 bg-background-subtle">
          <div className="max-w-2xl mx-auto">
            <div className="bg-error/10 border border-error/30 rounded-lg p-6 text-center">
              <AlertCircle size={48} className="text-error mx-auto mb-4" />
              <h2 className="text-xl font-semibold text-error mb-2">Failed to Load MCP Data</h2>
              <p className="text-text-secondary mb-4">{error}</p>
              <button
                onClick={loadData}
                className="btn btn-primary"
              >
                Retry
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="explorer h-full flex flex-col">
      <div className="p-4 border-b border-border bg-surface-elevated">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-3">
          <div>
            <h1 className="text-xl md:text-2xl font-semibold text-text-primary">Explorer</h1>
            <p className="text-text-secondary mt-1 text-sm md:text-base">
              <span className="hidden sm:inline">Browse tools, resources, and prompts from your MCP service</span>
              {batchMode && selectedTools.size > 0 && (
                <Badge variant="primary" className="ml-2">
                  {selectedTools.size} selected
                </Badge>
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => runSmokeTest()}
              className="btn btn-primary text-sm flex items-center gap-2 max-sm:px-2"
              title="Run smoke tests on this MCP server"
              disabled={!activeProfile || runningSmokeTest}
            >
              {runningSmokeTest ? (
                <>
                  <LoadingSpinner size={16} />
                  <span>Running...</span>
                </>
              ) : (
                <>
                  <TestTube2 size={16} />
                  <span>Smoke Test</span>
                </>
              )}
            </button>
            <button
              onClick={() => {
                loadSmokeTestHistory()
                setShowSmokeTestHistory(true)
              }}
              className="btn btn-secondary text-sm flex items-center gap-2 max-sm:px-2"
              title="View smoke test history"
            >
              <History size={16} />
              <span className="hidden sm:inline">History</span>
            </button>
            <button
              onClick={() => {
                setBatchMode(!batchMode)
                if (!batchMode) {
                  deselectAllTools()
                }
              }}
              className={`btn text-sm flex items-center gap-2 max-sm:px-2 ${batchMode ? 'btn-primary' : 'btn-secondary'}`}
              title="Toggle batch selection mode"
            >
              {batchMode ? <CheckSquare size={16} /> : <Square size={16} />}
              <span className="hidden sm:inline">{batchMode ? 'Exit Batch Mode' : 'Batch Mode'}</span>
            </button>
            <button
              onClick={() => setShowShortcuts(true)}
              className="btn btn-secondary text-sm flex items-center gap-2 max-sm:px-2"
              title="Show keyboard shortcuts (press ?)"
            >
              <HelpCircle size={16} />
              <span className="hidden sm:inline">Shortcuts</span>
            </button>
          </div>
        </div>

        {/* Search Bar */}
        <div className="relative mt-3">
          <Search size={18} className="absolute left-3 top-1/2 transform -translate-y-1/2 text-text-tertiary" />
          <input
            aria-label="Search tools, resources, and prompts"
            id="explorer-search"
            type="text"
            placeholder="Search tools, resources, and prompts... (press / to focus)"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={`input pl-10 w-full text-sm ${searchQuery ? 'pr-16' : 'pr-4'}`}
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 transform -translate-y-1/2 text-text-tertiary hover:text-text-primary"
            >
              <span className="text-xs">Clear</span>
            </button>
          )}
        </div>

        {/* Active MCP Banner */}
        {activeProfile && (
          <div className="mt-3">
            {hasMultipleSelected ? (
              <div className="bg-warning/10 border border-warning/30 rounded-lg p-3 flex items-start gap-3">
                <div className="text-warning-light mt-0.5">⚠️</div>
                <div className="flex-1 text-sm">
                  <p className="text-warning-light font-semibold mb-1">Multiple MCP Servers Selected</p>
                  <p className="text-text-secondary">
                    Explorer shows tools from <strong className="text-text-primary">{activeProfile.split(':')[1] || activeProfile}</strong> only.
                    Use the Tests page to work with multiple servers simultaneously.
                  </p>
                </div>
              </div>
            ) : (
              <div className="bg-info/10 border border-info/30 rounded-lg p-3 flex items-center gap-3">
                <div className="text-info-light">ℹ️</div>
                <div className="text-sm text-text-secondary">
                  Showing tools from <strong className="text-info-light">{activeProfile.split(':')[1] || activeProfile}</strong>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="px-4 pt-4 border-b border-border bg-surface-elevated/50">
        <div className="flex items-center justify-between gap-2">
          <div className="flex gap-1 overflow-x-auto flex-nowrap min-w-0">
            <button
              onClick={() => setActiveTab('tools')}
              className={`tab ${
                activeTab === 'tools' ? 'tab-active' : 'tab-inactive'
              }`}
            >
              Tools ({filterTools().length}/{tools.length})
            </button>
            <button
              onClick={() => setActiveTab('resources')}
              className={`tab ${
                activeTab === 'resources' ? 'tab-active' : 'tab-inactive'
              }`}
            >
              Resources ({filterResources().length}/{resources.length})
            </button>
            <button
              onClick={() => setActiveTab('prompts')}
              className={`tab ${
                activeTab === 'prompts' ? 'tab-active' : 'tab-inactive'
              }`}
            >
              Prompts ({filterPrompts().length}/{prompts.length})
            </button>
            <button
              onClick={() => {
                setActiveTab('schema-diff')
                setDiffResults(null)
              }}
              className={`tab ${
                activeTab === 'schema-diff' ? 'tab-active' : 'tab-inactive'
              }`}
            >
              <Diff size={16} className="mr-1" />
              Schema Diff
            </button>
            <button
              onClick={() => {
                setActiveTab('compare')
                setComparisonResults(null)
              }}
              className={`tab ${
                activeTab === 'compare' ? 'tab-active' : 'tab-inactive'
              }`}
            >
              <GitCompare size={16} className="mr-1" />
              Compare
            </button>
          </div>
          <div className="flex items-center gap-2">
            {/* View Mode Toggle */}
            {activeTab === 'tools' && (
              <div className="flex items-center border border-border rounded-lg overflow-hidden">
                <button
                  onClick={() => { setViewMode('list'); localStorage.setItem('explorerViewMode', 'list') }}
                  className={`p-1.5 ${viewMode === 'list' ? 'bg-primary/10 text-primary' : 'text-text-tertiary hover:text-text-secondary hover:bg-surface-hover'}`}
                  title="List view"
                >
                  <LayoutList size={16} />
                </button>
                <button
                  onClick={() => { setViewMode('grid'); localStorage.setItem('explorerViewMode', 'grid') }}
                  className={`p-1.5 ${viewMode === 'grid' ? 'bg-primary/10 text-primary' : 'text-text-tertiary hover:text-text-secondary hover:bg-surface-hover'}`}
                  title="Grid view"
                >
                  <LayoutGrid size={16} />
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center justify-end mt-2">
          {batchMode && activeTab === 'tools' && (
            <div className="flex flex-wrap gap-2 mb-2">
              <button
                onClick={selectAllTools}
                className="btn btn-secondary text-xs px-3 py-1"
              >
                Select All
              </button>
              <button
                onClick={deselectAllTools}
                className="btn btn-secondary text-xs px-3 py-1"
              >
                Deselect All
              </button>
              <button
                onClick={generateBatchTests}
                disabled={selectedTools.size === 0 || !!batchGenProgress}
                className="btn btn-primary text-xs px-3 py-1 flex items-center gap-1.5"
              >
                <Sparkles size={14} />
                <span>Generate Tests ({selectedTools.size})</span>
              </button>
              {batchGenProgress && (
                <span className="text-xs text-text-secondary ml-1">{batchGenProgress}</span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Content */}
      <div className="explorer-content flex-1 overflow-auto p-4 bg-background-subtle">
        {activeTab === 'tools' && (
          <>
            {filterTools().length === 0 && searchQuery && (
              <div className="text-center py-20">
                <div className="text-text-tertiary text-lg">No tools found matching "{searchQuery}"</div>
                <p className="text-text-disabled text-sm mt-2">Try a different search term</p>
              </div>
            )}

            {/* Grid View */}
            {viewMode === 'grid' && filterTools().length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 max-w-7xl mx-auto">
                {filterTools().map((tool, idx) => {
                  const safeName = sanitizeToolName(tool.name)
                  const testInfo = toolTests[safeName]
                  const params = tool.input_schema?.properties || {}
                  const paramNames = Object.keys(params)
                  const requiredParams = tool.input_schema?.required || []
                  const paramCount = paramNames.length
                  const hasTests = testInfo && testInfo.count > 0

                  return (
                    <div
                      key={idx}
                      className="relative bg-gradient-to-br from-surface to-surface-elevated border border-border rounded-xl overflow-hidden hover:border-primary/50 hover:shadow-lg hover:shadow-primary/5 transition-all duration-300 cursor-pointer group"
                      onClick={() => batchMode ? toggleToolSelection(tool.name) : setExpandedToolModal(tool)}
                    >
                      {/* Top accent bar */}
                      <div className={`h-1 w-full ${hasTests ? 'bg-gradient-to-r from-primary to-primary/50' : 'bg-gradient-to-r from-border to-transparent'}`} />

                      <div className="p-4">
                        {/* Header */}
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <h3 className="min-w-0 flex-1 text-sm font-bold">
                                <button
                                  className="tool-name block w-full text-left truncate group-hover:text-primary transition-colors"
                                  title={tool.name}
                                  aria-pressed={batchMode ? selectedTools.has(tool.name) : undefined}
                                >
                                  {batchMode && <span aria-hidden="true">{selectedTools.has(tool.name) ? '✓ ' : '○ '}</span>}
                                  {tool.name}
                                </button>
                              </h3>
                              {tool.gateway && (
                                <span className="px-1 py-0.5 text-[9px] bg-amber-500/20 text-amber-400 rounded font-medium flex-shrink-0" title="Discovered via search_tools gateway — not directly exposed by MCP server">
                                  GATEWAY
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 ml-2">
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                copyToClipboard(tool.name, `grid-${tool.name}`)
                              }}
                              className="p-1.5 hover:bg-surface-hover rounded-lg tool-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-all"
                              title="Copy name"
                            >
                              {copiedId === `grid-${tool.name}` ? (
                                <Check size={14} className="text-success" />
                              ) : (
                                <Copy size={14} className="text-text-tertiary" />
                              )}
                            </button>
                          </div>
                        </div>

                        {/* Description */}
                        <p className="text-text-secondary text-xs line-clamp-2 mb-4 leading-relaxed" title={tool.description}>
                          {tool.description.split('\n')[0]}
                        </p>

                        {/* Parameters preview */}
                        {paramCount > 0 && (
                          <div className="mb-4">
                            <div className="text-[10px] uppercase tracking-wider text-text-tertiary mb-1.5 font-medium">Parameters</div>
                            <div className="flex flex-wrap gap-1">
                              {paramNames.slice(0, 4).map((param) => (
                                <span
                                  key={param}
                                  className={`px-1.5 py-0.5 text-[10px] rounded font-mono ${
                                    requiredParams.includes(param)
                                      ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                                      : 'bg-surface-elevated text-text-tertiary border border-border'
                                  }`}
                                  title={requiredParams.includes(param) ? 'Required' : 'Optional'}
                                >
                                  {param}
                                </span>
                              ))}
                              {paramNames.length > 4 && (
                                <span className="px-1.5 py-0.5 text-[10px] rounded bg-surface-elevated text-text-tertiary">
                                  +{paramNames.length - 4}
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Stats row */}
                        <div className="flex flex-wrap gap-1 items-center justify-between pt-3 border-t border-border/50">
                          <div className="flex items-center gap-2">
                            {paramCount > 0 && (
                              <div className="flex items-center gap-1 text-[10px] text-text-tertiary">
                                <Code2 size={10} />
                                <span>{paramCount}</span>
                              </div>
                            )}
                            {requiredParams.length > 0 && (
                              <div className="flex items-center gap-1 text-[10px] text-amber-400" title="Required parameters">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                                <span>{requiredParams.length} req</span>
                              </div>
                            )}
                            {hasTests && (
                              <div className="flex items-center gap-1 text-[10px] text-primary" title={`${testInfo.count} test file(s)`}>
                                <TestTube2 size={10} />
                                <span>{testInfo.count}</span>
                              </div>
                            )}
                          </div>

                          {/* Action buttons */}
                          <div className="flex items-center gap-0.5 tool-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-all">
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                setSelectedToolForGeneration(tool)
                              }}
                              className="p-1.5 hover:bg-primary/10 rounded-lg text-text-tertiary hover:text-primary transition-colors"
                              title="Generate tests"
                            >
                              <Sparkles size={14} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                navigate('/chat', { state: { tool, profile: activeProfile } })
                              }}
                              className="p-1.5 hover:bg-primary/10 rounded-lg text-text-tertiary hover:text-primary transition-colors"
                              title="Chat with tool"
                            >
                              <MessageSquare size={14} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                setSelectedToolForDebug(tool)
                              }}
                              className="p-1.5 hover:bg-primary/10 rounded-lg text-text-tertiary hover:text-primary transition-colors"
                              title="Debug tool"
                            >
                              <Bug size={14} />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {/* List View */}
            {viewMode === 'list' && filterTools().length > 0 && (
              <div className="max-w-5xl mx-auto space-y-4">
                {filterTools().map((tool, idx) => (
                  <div key={idx} className="card-hover">
                    <div
                      className="flex flex-col sm:flex-row sm:items-start justify-between cursor-pointer group"
                      onClick={() => !batchMode && toggleTool(tool.name)}
                    >
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {batchMode && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleToolSelection(tool.name)
                          }}
                          aria-pressed={selectedTools.has(tool.name)}
                          aria-label={`Select ${tool.name}`}
                          className="flex-shrink-0 p-1 hover:bg-surface-hover rounded"
                        >
                          {selectedTools.has(tool.name) ? (
                            <CheckSquare size={20} className="text-primary" />
                          ) : (
                            <Square size={20} className="text-text-tertiary" />
                          )}
                        </button>
                      )}
                      {!batchMode && (
                        <div className="flex-shrink-0 transition-transform duration-200">
                          {expandedTools.has(tool.name) ? (
                            <ChevronDown size={20} className="text-text-secondary" />
                          ) : (
                            <ChevronRight size={20} className="text-text-secondary" />
                          )}
                        </div>
                      )}
                      <h3 className="min-w-0 flex-1 basis-36 sm:basis-24 font-semibold text-base sm:text-lg text-text-primary">
                        {batchMode ? tool.name : (
                          <button className="text-left" aria-expanded={expandedTools.has(tool.name)}>
                            {tool.name}
                          </button>
                        )}
                      </h3>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          copyToClipboard(tool.name, `name-${tool.name}`)
                        }}
                        className="p-1 hover:bg-surface-hover rounded transition-all tool-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                        title="Copy tool name"
                      >
                        {copiedId === `name-${tool.name}` ? (
                          <Check size={14} className="text-success" />
                        ) : (
                          <Copy size={14} className="text-text-tertiary hover:text-text-primary" />
                        )}
                      </button>
                      {(() => {
                        const safeName = sanitizeToolName(tool.name)
                        const testInfo = toolTests[safeName]
                        if (testInfo && testInfo.count > 0) {
                          return (
                            <div className="flex items-center gap-1.5 ml-2" title={`${testInfo.count} test files available`}>
                              <TestTube2 size={14} className="text-primary" />
                              <span className="text-xs font-semibold text-primary">{testInfo.count}</span>
                            </div>
                          )
                        }
                        return null
                      })()}
                    </div>
                    <p className="text-text-secondary mt-2 ml-8 line-clamp-2" title={tool.description}>
                      {tool.description.split('\n')[0]}
                    </p>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      copyToClipboard(JSON.stringify(tool, null, 2), tool.name)
                    }}
                    aria-label="Copy tool definition"
                    className="inline-flex self-start items-center gap-2 p-2 hover:bg-surface-hover rounded-lg transition-all duration-200 flex-shrink-0 sm:ml-3"
                  >
                    <span className="sm:hidden text-xs">Copy definition</span>
                    {copiedId === tool.name ? (
                      <Check size={18} className="text-success" />
                    ) : (
                      <Copy size={18} className="text-text-tertiary hover:text-text-primary transition-colors" />
                    )}
                  </button>
                </div>

                {expandedTools.has(tool.name) && (
                  <div className="mt-5 md:ml-8 pt-5 border-t border-border space-y-5 animate-fade-in">
                    {/* Actions */}
                    <div className="flex flex-wrap gap-2">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedToolForGeneration(tool)
                        }}
                        className="btn btn-primary text-sm"
                      >
                        <Sparkles size={16} />
                        <span>Generate Tests</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedToolForOptimization(tool)
                        }}
                        className="btn btn-secondary text-sm"
                        title="Optimize tool description for better LLM understanding"
                      >
                        <Wand2 size={16} />
                        <span>Optimize LLM Docs</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          tryInChat(tool)
                        }}
                        className="btn btn-secondary text-sm"
                        title="Try this tool in the chat interface"
                      >
                        <MessageSquare size={16} />
                        <span>Try in Chat</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedToolForDebug(tool)
                        }}
                        className="btn btn-secondary text-sm"
                        title="Debug this tool with trace visualization"
                      >
                        <Bug size={16} />
                        <span>Debug</span>
                      </button>
                    </div>

                    {/* Test Information */}
                    {(() => {
                      const safeName = sanitizeToolName(tool.name)
                      const testInfo = toolTests[safeName]

                      if (testInfo && testInfo.count > 0) {
                        const lastRun = testInfo.lastRun
                        const isRunning = runningTests.has(tool.name)

                        return (
                          <div className="bg-surface-elevated border border-border rounded-lg p-4">
                            <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                              <div className="flex items-center gap-2">
                                <TestTube2 size={16} className="text-primary" />
                                <h4 className="text-sm font-semibold text-text-secondary">
                                  Tests for this tool
                                </h4>
                                <Badge variant="primary">
                                  {testInfo.count} test file{testInfo.count !== 1 ? 's' : ''}
                                </Badge>
                              </div>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation()
                                  runToolTests(tool.name)
                                }}
                                disabled={isRunning}
                                className="btn btn-primary text-xs px-3 py-1.5 flex items-center gap-1.5"
                                title="Run all tests for this tool"
                              >
                                {isRunning ? (
                                  <>
                                    <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                                    <span>Running...</span>
                                  </>
                                ) : (
                                  <>
                                    <Play size={14} />
                                    <span>Run All Tests</span>
                                  </>
                                )}
                              </button>
                            </div>

                            {lastRun && (
                              <div className="flex items-center gap-4 text-xs flex-wrap gap-y-2">
                                <div className="flex items-center gap-1.5">
                                  <Clock size={12} className="text-text-tertiary" />
                                  <span className="text-text-secondary">
                                    Last run: {new Date(lastRun.timestamp).toLocaleString()}
                                  </span>
                                </div>
                                <div className={`flex items-center gap-1 px-2 py-0.5 rounded ${
                                  lastRun.failed === 0
                                    ? 'bg-success/10 text-success border border-success/20'
                                    : 'bg-error/10 text-error border border-error/20'
                                }`}>
                                  <span className="font-semibold">
                                    {lastRun.passed}/{lastRun.total} passed
                                  </span>
                                </div>
                              </div>
                            )}

                            <div className="mt-3 space-y-1">
                              {testInfo.files.map((file, idx) => (
                                <div
                                  key={idx}
                                  className="text-xs text-text-tertiary font-mono bg-surface hover:bg-surface-hover px-2 py-1 rounded cursor-pointer transition-colors"
                                  title={file.relative_path}
                                >
                                  {file.filename} ({file.test_count} test{file.test_count !== 1 ? 's' : ''})
                                </div>
                              ))}
                            </div>
                          </div>
                        )
                      }

                      return null
                    })()}

                    {/* Full description */}
                    {tool.description.split('\n').length > 1 && (
                      <div>
                        <h4 className="text-sm font-semibold text-text-secondary mb-2">
                          Description
                        </h4>
                        <pre className="text-sm text-text-primary whitespace-pre-wrap leading-relaxed">
                          {tool.description}
                        </pre>
                      </div>
                    )}

                    {/* Request Schema */}
                    <div>
                      <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                        <h4 className="text-sm font-semibold text-text-secondary">
                          Request Schema
                        </h4>
                        {tool.input_schema && (
                          <button
                            onClick={() => {
                              setCodeViewerSchema(prev => ({ ...prev, [tool.name]: 'request' }))
                              if (!showCodeViewer.has(tool.name)) {
                                toggleCodeViewer(tool.name)
                              }
                            }}
                            className={`flex items-center gap-1.5 text-xs transition-colors px-2 py-1 rounded hover:bg-surface-hover ${
                              showCodeViewer.has(tool.name) && codeViewerSchema[tool.name] === 'request'
                                ? 'text-primary bg-primary/10'
                                : 'text-text-tertiary hover:text-text-primary'
                            }`}
                            title="View request schema as code"
                          >
                            <Code2 size={14} />
                            <span>View as Code</span>
                          </button>
                        )}
                      </div>

                      {tool.input_schema ? (
                        <div className="bg-background-subtle rounded-lg p-4 border border-border">
                          <ReactJson
                            src={tool.input_schema}
                            theme={jsonTheme}
                            collapsed={true}
                            displayDataTypes={false}
                            displayObjectSize={true}
                            enableClipboard={true}
                            name="request"
                            indentWidth={2}
                            iconStyle="triangle"
                            style={{
                              backgroundColor: 'transparent',
                              fontSize: '12px',
                              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
                            }}
                          />
                        </div>
                      ) : (
                        <p className="text-sm text-text-tertiary italic bg-surface-elevated border border-border rounded-lg p-4">
                          No parameters
                        </p>
                      )}
                    </div>

                    {/* Response Schema */}
                    {tool.output_schema && (
                      <div>
                        <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                          <h4 className="text-sm font-semibold text-text-secondary">
                            Response Schema
                          </h4>
                          <button
                            onClick={() => {
                              setCodeViewerSchema(prev => ({ ...prev, [tool.name]: 'response' }))
                              if (!showCodeViewer.has(tool.name)) {
                                toggleCodeViewer(tool.name)
                              }
                            }}
                            className={`flex items-center gap-1.5 text-xs transition-colors px-2 py-1 rounded hover:bg-surface-hover ${
                              showCodeViewer.has(tool.name) && codeViewerSchema[tool.name] === 'response'
                                ? 'text-primary bg-primary/10'
                                : 'text-text-tertiary hover:text-text-primary'
                            }`}
                            title="View response schema as code"
                          >
                            <Code2 size={14} />
                            <span>View as Code</span>
                          </button>
                        </div>

                        <div className="bg-background-subtle rounded-lg p-4 border border-border">
                          <ReactJson
                            src={tool.output_schema}
                            theme={jsonTheme}
                            collapsed={true}
                            displayDataTypes={false}
                            displayObjectSize={true}
                            enableClipboard={true}
                            name="response"
                            indentWidth={2}
                            iconStyle="triangle"
                            style={{
                              backgroundColor: 'transparent',
                              fontSize: '12px',
                              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {/* IDE-like Code Viewer for Export */}
                    {(tool.input_schema || tool.output_schema) && showCodeViewer.has(tool.name) && (
                      <div className="animate-fade-in">
                        <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="text-sm font-semibold text-text-secondary">
                              Code Export
                            </h4>
                            <div className="flex items-center gap-1 bg-surface-elevated rounded-lg border border-border p-0.5">
                              <button
                                onClick={() => setCodeViewerSchema(prev => ({ ...prev, [tool.name]: 'request' }))}
                                className={`px-2 py-1 text-xs rounded transition-colors ${
                                  (codeViewerSchema[tool.name] || 'request') === 'request'
                                    ? 'bg-primary text-white'
                                    : 'text-text-secondary hover:text-text-primary'
                                }`}
                              >
                                Request
                              </button>
                              {tool.output_schema && (
                                <button
                                  onClick={() => setCodeViewerSchema(prev => ({ ...prev, [tool.name]: 'response' }))}
                                  className={`px-2 py-1 text-xs rounded transition-colors ${
                                    codeViewerSchema[tool.name] === 'response'
                                      ? 'bg-primary text-white'
                                      : 'text-text-secondary hover:text-text-primary'
                                  }`}
                                >
                                  Response
                                </button>
                              )}
                            </div>
                          </div>
                          <button
                            onClick={() => toggleCodeViewer(tool.name)}
                            className="flex items-center gap-1.5 text-xs text-text-tertiary hover:text-text-primary transition-colors px-2 py-1 rounded hover:bg-surface-hover"
                          >
                            <EyeOff size={14} />
                            <span>Hide</span>
                          </button>
                        </div>

                        <SchemaCodeViewer
                          schema={(codeViewerSchema[tool.name] || 'request') === 'request' ? tool.input_schema : tool.output_schema}
                          toolName={tool.name}
                          profile={activeProfile}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
              </div>
            )}
          </>
        )}

        {activeTab === 'resources' && (
          <div className="max-w-5xl mx-auto space-y-4">
            {filterResources().length === 0 && searchQuery && (
              <div className="text-center py-20">
                <div className="text-text-tertiary text-lg">No resources found matching "{searchQuery}"</div>
                <p className="text-text-disabled text-sm mt-2">Try a different search term</p>
              </div>
            )}
            {filterResources().map((resource, idx) => (
              <div key={idx} className="card-hover">
                <h3 className="font-semibold text-lg text-text-primary">{resource.name}</h3>
                <p className="text-text-secondary mt-2 leading-relaxed">{resource.description}</p>
                <p className="text-sm text-text-tertiary mt-3 font-mono bg-surface-elevated px-3 py-2 rounded-lg border border-border inline-block">
                  {resource.uri}
                </p>
              </div>
            ))}
            {resources.length === 0 && (
              <div className="text-center py-20">
                <div className="text-text-tertiary text-lg">No resources available</div>
                <p className="text-text-disabled text-sm mt-2">Resources will appear here when they are added</p>
              </div>
            )}
          </div>
        )}

        {activeTab === 'prompts' && (
          <div className="max-w-5xl mx-auto space-y-4">
            {filterPrompts().length === 0 && searchQuery && (
              <div className="text-center py-20">
                <div className="text-text-tertiary text-lg">No prompts found matching "{searchQuery}"</div>
                <p className="text-text-disabled text-sm mt-2">Try a different search term</p>
              </div>
            )}
            {filterPrompts().map((prompt, idx) => (
              <div key={idx} className="card-hover">
                <h3 className="font-semibold text-lg text-text-primary">{prompt.name}</h3>
                <p className="text-text-secondary mt-2 leading-relaxed">{prompt.description}</p>
              </div>
            ))}
            {prompts.length === 0 && (
              <div className="text-center py-20">
                <div className="text-text-tertiary text-lg">No prompts available</div>
                <p className="text-text-disabled text-sm mt-2">Prompts will appear here when they are added</p>
              </div>
            )}
          </div>
        )}

        {activeTab === 'schema-diff' && (
          <div className="max-w-5xl mx-auto">
            <div className="bg-surface-elevated border border-border rounded-lg p-6 mb-6">
              <h3 className="font-bold text-lg mb-4">Schema Diff</h3>
              <p className="text-text-secondary text-sm mb-4">
                Compare tool schemas between two MCP servers to detect added, removed, or changed tools and parameters.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Baseline (Profile 1)</label>
                  <MCPProfileSelector
                    selectedProfiles={diffProfile1}
                    onChange={setDiffProfile1}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Compare Against (Profile 2)</label>
                  <MCPProfileSelector
                    selectedProfiles={diffProfile2}
                    onChange={setDiffProfile2}
                  />
                </div>
              </div>

              <button
                onClick={runSchemaDiff}
                disabled={runningDiff || diffProfile1.length === 0 || diffProfile2.length === 0}
                className="btn btn-primary flex items-center gap-2"
              >
                {runningDiff ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    Comparing...
                  </>
                ) : (
                  <>
                    <Diff size={16} />
                    Compare Schemas
                  </>
                )}
              </button>
            </div>

            {diffResults && (
              <div className="space-y-4">
                {/* Summary */}
                <div className="bg-surface-elevated border border-border rounded-lg p-4">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-bold">Summary</h4>
                    <div className="flex items-center gap-3 text-sm">
                      <span className="text-text-secondary">
                        {diffResults.profile1} ({diffResults.profile1_tool_count} tools) vs {diffResults.profile2} ({diffResults.profile2_tool_count} tools)
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <div className="bg-success/10 border border-success/30 rounded p-3 text-center">
                      <p className="text-2xl font-bold text-success">{diffResults.summary.added_count}</p>
                      <p className="text-xs text-success/80">Added</p>
                    </div>
                    <div className="bg-error/10 border border-error/30 rounded p-3 text-center">
                      <p className="text-2xl font-bold text-error">{diffResults.summary.removed_count}</p>
                      <p className="text-xs text-error/80">Removed</p>
                    </div>
                    <div className="bg-warning/10 border border-warning/30 rounded p-3 text-center">
                      <p className="text-2xl font-bold text-warning">{diffResults.summary.changed_count}</p>
                      <p className="text-xs text-warning/80">Changed</p>
                    </div>
                    <div className="bg-error/10 border border-error/30 rounded p-3 text-center">
                      <p className="text-2xl font-bold text-error">{diffResults.summary.breaking_count}</p>
                      <p className="text-xs text-error/80">Breaking</p>
                    </div>
                  </div>
                </div>

                {!diffResults.has_changes && (
                  <div className="bg-success/10 border border-success/30 rounded-lg p-6 text-center">
                    <Check size={48} className="text-success mx-auto mb-2" />
                    <p className="text-lg font-medium text-success">No schema differences found</p>
                    <p className="text-sm text-text-secondary mt-1">Both servers have identical tool schemas</p>
                  </div>
                )}

                {/* Added Tools */}
                {diffResults.added.length > 0 && (
                  <div className="bg-surface-elevated border border-border rounded-lg p-4">
                    <h4 className="font-bold mb-3 flex items-center gap-2">
                      <span className="w-3 h-3 rounded-full bg-success" />
                      Added Tools ({diffResults.added.length})
                    </h4>
                    <div className="space-y-1">
                      {diffResults.added.map((tool, idx) => (
                        <div key={idx} className="flex items-center gap-2 px-3 py-2 bg-success/5 border border-success/20 rounded">
                          <span className="text-success font-mono text-sm">+ {tool.tool_name}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Removed Tools */}
                {diffResults.removed.length > 0 && (
                  <div className="bg-surface-elevated border border-border rounded-lg p-4">
                    <h4 className="font-bold mb-3 flex items-center gap-2">
                      <span className="w-3 h-3 rounded-full bg-error" />
                      Removed Tools ({diffResults.removed.length})
                    </h4>
                    <div className="space-y-1">
                      {diffResults.removed.map((tool, idx) => (
                        <div key={idx} className="flex items-center gap-2 px-3 py-2 bg-error/5 border border-error/20 rounded">
                          <span className="text-error font-mono text-sm">- {tool.tool_name}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Changed Tools */}
                {diffResults.changed.length > 0 && (
                  <div className="bg-surface-elevated border border-border rounded-lg p-4">
                    <h4 className="font-bold mb-3 flex items-center gap-2">
                      <span className="w-3 h-3 rounded-full bg-warning" />
                      Changed Tools ({diffResults.changed.length})
                    </h4>
                    <div className="space-y-3">
                      {diffResults.changed.map((tool, idx) => (
                        <details key={idx} className="border border-warning/20 rounded bg-warning/5">
                          <summary className="p-3 cursor-pointer hover:bg-warning/10 font-mono text-sm">
                            ~ {tool.tool_name}
                            {tool.description_changed && (
                              <span className="ml-2 text-xs text-warning bg-warning/20 px-1.5 py-0.5 rounded">desc changed</span>
                            )}
                            {tool.param_changes?.length > 0 && (
                              <span className="ml-2 text-xs text-warning bg-warning/20 px-1.5 py-0.5 rounded">
                                {tool.param_changes.length} param change{tool.param_changes.length !== 1 ? 's' : ''}
                              </span>
                            )}
                          </summary>
                          <div className="p-3 border-t border-warning/20 space-y-2">
                            {tool.description_changed && (
                              <div className="text-xs space-y-1">
                                <p className="font-medium text-text-secondary">Description:</p>
                                <div className="bg-error/5 border border-error/20 rounded px-2 py-1">
                                  <span className="text-error">- </span>{tool.old_description?.substring(0, 200)}
                                </div>
                                <div className="bg-success/5 border border-success/20 rounded px-2 py-1">
                                  <span className="text-success">+ </span>{tool.new_description?.substring(0, 200)}
                                </div>
                              </div>
                            )}
                            {tool.param_changes?.map((param, pidx) => (
                              <div key={pidx} className={`text-xs px-2 py-1.5 rounded border ${
                                param.change_type === 'added' ? 'bg-success/5 border-success/20' :
                                param.change_type === 'removed' ? 'bg-error/5 border-error/20' :
                                'bg-warning/5 border-warning/20'
                              }`}>
                                <span className={`font-mono font-medium ${
                                  param.change_type === 'added' ? 'text-success' :
                                  param.change_type === 'removed' ? 'text-error' :
                                  'text-warning'
                                }`}>
                                  {param.change_type === 'added' ? '+' : param.change_type === 'removed' ? '-' : '~'} {param.param_name}
                                </span>
                                <span className="text-text-tertiary ml-2">
                                  ({param.change_type}
                                  {param.old_value !== undefined && param.old_value !== null && ` from: ${JSON.stringify(param.old_value)}`}
                                  {param.new_value !== undefined && param.new_value !== null && ` to: ${JSON.stringify(param.new_value)}`}
                                  )
                                </span>
                              </div>
                            ))}
                          </div>
                        </details>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Test Generation Modal */}
      {selectedToolForGeneration && (
        <TestGenerationModal
          tool={selectedToolForGeneration}
          onClose={() => setSelectedToolForGeneration(null)}
          onSuccess={handleTestGenerationSuccess}
        />
      )}

      {/* Optimize Docs Modal */}
      {selectedToolForOptimization && (
        <OptimizeDocsModal
          tool={selectedToolForOptimization}
          onClose={() => setSelectedToolForOptimization(null)}
        />
      )}

      {/* Tool Debug Modal */}
      {selectedToolForDebug && (
        <ToolDebugModal
          backLabel={expandedToolModal ? 'Back to tool details' : 'Back to tools'}
          tool={selectedToolForDebug}
          profile={activeProfile}
          onClose={() => setSelectedToolForDebug(null)}
        />
      )}

      {/* Expanded Tool Modal (Grid View) */}
      {expandedToolModal && (
        <ExplorerDialog label="Tool details" dismissOutside onClose={() => setExpandedToolModal(null)}>
          <div className="bg-surface border border-border rounded-none md:rounded-xl shadow-strong flex flex-col md:max-w-3xl w-full h-full md:h-auto max-h-full md:max-h-[90dvh] overflow-hidden">
            {/* Header */}
            <div className="px-4 py-2 md:py-4 border-b border-border bg-surface-elevated flex items-center justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <h2 className="hidden md:block min-w-0 max-h-[25dvh] overflow-y-auto text-xl font-bold">{expandedToolModal.name}</h2>
                <span className="md:hidden font-semibold">Tool details</span>
                <button
                  onClick={() => copyToClipboard(expandedToolModal.name, `modal-${expandedToolModal.name}`)}
                  className="p-1.5 hover:bg-surface-hover rounded-lg transition-all"
                  title="Copy tool name"
                >
                  {copiedId === `modal-${expandedToolModal.name}` ? (
                    <Check size={16} className="text-success" />
                  ) : (
                    <Copy size={16} className="text-text-tertiary" />
                  )}
                </button>
                {(() => {
                  const safeName = sanitizeToolName(expandedToolModal.name)
                  const testInfo = toolTests[safeName]
                  if (testInfo && testInfo.count > 0) {
                    return (
                      <div className="flex items-center gap-1.5" title={`${testInfo.count} test files available`}>
                        <TestTube2 size={14} className="text-primary" />
                        <span className="text-xs font-semibold text-primary">{testInfo.count}</span>
                      </div>
                    )
                  }
                  return null
                })()}
              </div>
              <button
                onClick={() => setExpandedToolModal(null)}
                aria-label="Back to tools"
                className="shrink-0 text-text-tertiary hover:text-text-primary transition-colors"
              >
                <span className="text-2xl leading-none">&times;</span>
              </button>
            </div>

            {/* Content */}
            <div className="p-4 md:p-6 overflow-y-auto overscroll-contain space-y-6">
              <h2 className="md:hidden text-base font-bold">{expandedToolModal.name}</h2>
              {/* Actions */}
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => {
                    setSelectedToolForGeneration(expandedToolModal)
                    setExpandedToolModal(null)
                  }}
                  className="btn btn-primary text-sm"
                >
                  <Sparkles size={16} />
                  <span>Generate Tests</span>
                </button>
                <button
                  onClick={() => {
                    setSelectedToolForOptimization(expandedToolModal)
                    setExpandedToolModal(null)
                  }}
                  className="btn btn-secondary text-sm"
                  title="Optimize tool description for better LLM understanding"
                >
                  <Wand2 size={16} />
                  <span>Optimize LLM Docs</span>
                </button>
                <button
                  onClick={() => {
                    tryInChat(expandedToolModal)
                    setExpandedToolModal(null)
                  }}
                  className="btn btn-secondary text-sm"
                  title="Try this tool in the chat interface"
                >
                  <MessageSquare size={16} />
                  <span>Try in Chat</span>
                </button>
                <button
                  onClick={() => setSelectedToolForDebug(expandedToolModal)}
                  className="btn btn-secondary text-sm"
                  title="Debug this tool with trace visualization"
                >
                  <Bug size={16} />
                  <span>Debug</span>
                </button>
              </div>

              {/* Test Information */}
              {(() => {
                const safeName = sanitizeToolName(expandedToolModal.name)
                const testInfo = toolTests[safeName]

                if (testInfo && testInfo.count > 0) {
                  const lastRun = testInfo.lastRun
                  const isRunning = runningTests.has(expandedToolModal.name)

                  return (
                    <div className="bg-surface-elevated border border-border rounded-lg p-4">
                      <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                        <div className="flex items-center gap-2">
                          <TestTube2 size={16} className="text-primary" />
                          <h4 className="text-sm font-semibold text-text-secondary">
                            Tests for this tool
                          </h4>
                          <Badge variant="primary">
                            {testInfo.count} test file{testInfo.count !== 1 ? 's' : ''}
                          </Badge>
                        </div>
                        <button
                          onClick={() => runToolTests(expandedToolModal.name)}
                          disabled={isRunning}
                          className="btn btn-primary text-xs px-3 py-1.5 flex items-center gap-1.5"
                          title="Run all tests for this tool"
                        >
                          {isRunning ? (
                            <>
                              <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                              <span>Running...</span>
                            </>
                          ) : (
                            <>
                              <Play size={14} />
                              <span>Run All Tests</span>
                            </>
                          )}
                        </button>
                      </div>

                      {lastRun && (
                        <div className="flex items-center gap-4 text-xs flex-wrap gap-y-2">
                          <div className="flex items-center gap-1.5">
                            <Clock size={12} className="text-text-tertiary" />
                            <span className="text-text-secondary">
                              Last run: {new Date(lastRun.timestamp).toLocaleString()}
                            </span>
                          </div>
                          <div className={`flex items-center gap-1 px-2 py-0.5 rounded ${
                            lastRun.failed === 0
                              ? 'bg-success/10 text-success border border-success/20'
                              : 'bg-error/10 text-error border border-error/20'
                          }`}>
                            <span className="font-semibold">
                              {lastRun.passed}/{lastRun.total} passed
                            </span>
                          </div>
                        </div>
                      )}

                      <div className="mt-3 space-y-1">
                        {testInfo.files.map((file, idx) => (
                          <div
                            key={idx}
                            className="text-xs text-text-tertiary font-mono bg-surface hover:bg-surface-hover px-2 py-1 rounded cursor-pointer transition-colors"
                            title={file.relative_path}
                          >
                            {file.filename} ({file.test_count} test{file.test_count !== 1 ? 's' : ''})
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                }

                return null
              })()}

              {/* Full description */}
              <div>
                <h4 className="text-sm font-semibold text-text-secondary mb-2">
                  Description
                </h4>
                <pre className="text-sm text-text-primary whitespace-pre-wrap leading-relaxed bg-surface-elevated border border-border rounded-lg p-4">
                  {expandedToolModal.description}
                </pre>
              </div>

              {/* Request Schema */}
              <div>
                <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                  <h4 className="text-sm font-semibold text-text-secondary">
                    Request Schema
                  </h4>
                  {expandedToolModal.input_schema && (
                    <button
                      onClick={() => {
                        setCodeViewerSchema(prev => ({ ...prev, [expandedToolModal.name]: 'request' }))
                        if (!showCodeViewer.has(expandedToolModal.name)) {
                          toggleCodeViewer(expandedToolModal.name)
                        }
                      }}
                      className={`flex items-center gap-1.5 text-xs transition-colors px-2 py-1 rounded hover:bg-surface-hover ${
                        showCodeViewer.has(expandedToolModal.name) && codeViewerSchema[expandedToolModal.name] === 'request'
                          ? 'text-primary bg-primary/10'
                          : 'text-text-tertiary hover:text-text-primary'
                      }`}
                      title="View request schema as code"
                    >
                      <Code2 size={14} />
                      <span>View as Code</span>
                    </button>
                  )}
                </div>

                {expandedToolModal.input_schema ? (
                  <div className="bg-background-subtle rounded-lg p-4 border border-border">
                    <ReactJson
                      src={expandedToolModal.input_schema}
                      theme={jsonTheme}
                      collapsed={true}
                      displayDataTypes={false}
                      displayObjectSize={true}
                      enableClipboard={true}
                      name="request"
                      indentWidth={2}
                      iconStyle="triangle"
                      style={{
                        backgroundColor: 'transparent',
                        fontSize: '12px',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
                      }}
                    />
                  </div>
                ) : (
                  <p className="text-sm text-text-tertiary italic bg-surface-elevated border border-border rounded-lg p-4">
                    No parameters
                  </p>
                )}
              </div>

              {/* Response Schema */}
              {expandedToolModal.output_schema && (
                <div>
                  <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                    <h4 className="text-sm font-semibold text-text-secondary">
                      Response Schema
                    </h4>
                    <button
                      onClick={() => {
                        setCodeViewerSchema(prev => ({ ...prev, [expandedToolModal.name]: 'response' }))
                        if (!showCodeViewer.has(expandedToolModal.name)) {
                          toggleCodeViewer(expandedToolModal.name)
                        }
                      }}
                      className={`flex items-center gap-1.5 text-xs transition-colors px-2 py-1 rounded hover:bg-surface-hover ${
                        showCodeViewer.has(expandedToolModal.name) && codeViewerSchema[expandedToolModal.name] === 'response'
                          ? 'text-primary bg-primary/10'
                          : 'text-text-tertiary hover:text-text-primary'
                      }`}
                      title="View response schema as code"
                    >
                      <Code2 size={14} />
                      <span>View as Code</span>
                    </button>
                  </div>

                  <div className="bg-background-subtle rounded-lg p-4 border border-border">
                    <ReactJson
                      src={expandedToolModal.output_schema}
                      theme={jsonTheme}
                      collapsed={true}
                      displayDataTypes={false}
                      displayObjectSize={true}
                      enableClipboard={true}
                      name="response"
                      indentWidth={2}
                      iconStyle="triangle"
                      style={{
                        backgroundColor: 'transparent',
                        fontSize: '12px',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
                      }}
                    />
                  </div>
                </div>
              )}

              {/* IDE-like Code Viewer for Export */}
              {(expandedToolModal.input_schema || expandedToolModal.output_schema) && showCodeViewer.has(expandedToolModal.name) && (
                <div className="animate-fade-in">
                  <div className="flex items-center justify-between mb-3 flex-wrap gap-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-sm font-semibold text-text-secondary">
                        Code Export
                      </h4>
                      <div className="flex items-center gap-1 bg-surface-elevated rounded-lg border border-border p-0.5">
                        <button
                          onClick={() => setCodeViewerSchema(prev => ({ ...prev, [expandedToolModal.name]: 'request' }))}
                          className={`px-2 py-1 text-xs rounded transition-colors ${
                            (codeViewerSchema[expandedToolModal.name] || 'request') === 'request'
                              ? 'bg-primary text-white'
                              : 'text-text-secondary hover:text-text-primary'
                          }`}
                        >
                          Request
                        </button>
                        {expandedToolModal.output_schema && (
                          <button
                            onClick={() => setCodeViewerSchema(prev => ({ ...prev, [expandedToolModal.name]: 'response' }))}
                            className={`px-2 py-1 text-xs rounded transition-colors ${
                              codeViewerSchema[expandedToolModal.name] === 'response'
                                ? 'bg-primary text-white'
                                : 'text-text-secondary hover:text-text-primary'
                            }`}
                          >
                            Response
                          </button>
                        )}
                      </div>
                    </div>
                    <button
                      onClick={() => toggleCodeViewer(expandedToolModal.name)}
                      className="flex items-center gap-1.5 text-xs text-text-tertiary hover:text-text-primary transition-colors px-2 py-1 rounded hover:bg-surface-hover"
                    >
                      <EyeOff size={14} />
                      <span>Hide</span>
                    </button>
                  </div>

                  <SchemaCodeViewer
                    schema={(codeViewerSchema[expandedToolModal.name] || 'request') === 'request' ? expandedToolModal.input_schema : expandedToolModal.output_schema}
                    toolName={expandedToolModal.name}
                    profile={activeProfile}
                  />
                </div>
              )}
            </div>
          </div>
        </ExplorerDialog>
      )}

      {/* Keyboard Shortcuts Modal */}
      {showShortcuts && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-0 md:p-4" onClick={() => setShowShortcuts(false)}>
          <div className="bg-surface border border-border rounded-none md:rounded-xl shadow-strong p-6 md:max-w-md w-full h-full md:h-auto max-h-full md:max-h-[90vh] mx-0 md:mx-4 overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg md:text-xl font-bold">Keyboard Shortcuts</h2>
              <button
                onClick={() => setShowShortcuts(false)}
                className="text-text-tertiary hover:text-text-primary"
              >
                <span className="text-2xl">&times;</span>
              </button>
            </div>
            <div className="space-y-3">
              <div className="flex items-center justify-between py-2 border-b border-border">
                <span className="text-text-secondary">Focus search</span>
                <kbd className="px-2 py-1 bg-surface-elevated border border-border rounded text-sm font-mono">/</kbd>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-border">
                <span className="text-text-secondary">Show shortcuts</span>
                <kbd className="px-2 py-1 bg-surface-elevated border border-border rounded text-sm font-mono">?</kbd>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-border">
                <span className="text-text-secondary">Copy first visible tool name</span>
                <kbd className="px-2 py-1 bg-surface-elevated border border-border rounded text-sm font-mono">c</kbd>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-border">
                <span className="text-text-secondary">Close modals / Clear search</span>
                <kbd className="px-2 py-1 bg-surface-elevated border border-border rounded text-sm font-mono">Esc</kbd>
              </div>
            </div>
            <p className="mt-4 text-xs text-text-tertiary italic">
              Tip: Shortcuts work when you're not typing in a field
            </p>
          </div>
        </div>
      )}

      {/* Smoke Test Results Modal */}
      {showSmokeTestResults && smokeTestReport && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-0 md:p-4" onClick={() => setShowSmokeTestResults(false)}>
          <div className="bg-surface border border-border rounded-none md:rounded-lg shadow-xl md:max-w-4xl w-full h-full md:h-auto max-h-full md:max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-border flex items-center justify-between bg-surface-elevated flex-shrink-0">
              <div>
                <h2 className="text-xl font-bold">Smoke Test Results</h2>
                <p className="text-sm text-text-secondary mt-1">{smokeTestReport.server_url}</p>
              </div>
              <button
                onClick={() => setShowSmokeTestResults(false)}
                className="text-text-secondary hover:text-text-primary"
              >
                ✕
              </button>
            </div>

            <div className="p-6 overflow-y-auto flex-1 min-h-0">
              {/* Summary */}
              <div className={`p-4 rounded-lg border mb-6 ${
                smokeTestReport.failed === 0
                  ? 'bg-success/10 border-success/30'
                  : smokeTestReport.passed === 0
                  ? 'bg-error/10 border-error/30'
                  : 'bg-warning/10 border-warning/30'
              }`}>
                <div className="flex items-center gap-3 mb-3">
                  <span className={`text-2xl ${
                    smokeTestReport.failed === 0
                      ? 'text-success-light'
                      : smokeTestReport.passed === 0
                      ? 'text-error-light'
                      : 'text-warning-light'
                  }`}>
                    {smokeTestReport.failed === 0 ? '✓' : smokeTestReport.passed === 0 ? '✗' : '⚠'}
                  </span>
                  <div>
                    <h3 className="font-bold text-lg">
                      {smokeTestReport.failed === 0 ? 'All Tests Passed' : `${smokeTestReport.passed}/${smokeTestReport.total_tests} Tests Passed`}
                    </h3>
                    <p className="text-sm text-text-secondary">
                      Success Rate: {smokeTestReport.success_rate.toFixed(1)}% • Duration: {smokeTestReport.duration_ms.toFixed(0)}ms
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 md:gap-4 mt-4">
                  <div className="bg-surface/50 rounded p-3 border border-border">
                    <p className="text-xs text-text-tertiary uppercase">Total Tests</p>
                    <p className="text-xl md:text-2xl font-bold">{smokeTestReport.total_tests}</p>
                  </div>
                  <div className="bg-success/10 rounded p-3 border border-success/30">
                    <p className="text-xs text-success-light uppercase">Passed</p>
                    <p className="text-xl md:text-2xl font-bold text-success-light">{smokeTestReport.passed}</p>
                  </div>
                  <div className="bg-error/10 rounded p-3 border border-error/30">
                    <p className="text-xs text-error-light uppercase">Failed</p>
                    <p className="text-xl md:text-2xl font-bold text-error-light">{smokeTestReport.failed}</p>
                  </div>
                </div>
              </div>

              {/* Test Results */}
              <div>
                <h4 className="font-bold mb-3">Test Details</h4>
                <div className="space-y-2">
                  {smokeTestReport.results.map((result, idx) => (
                    <details
                      key={idx}
                      className={`rounded border ${
                        result.success
                          ? 'bg-success/5 border-success/20'
                          : 'bg-error/5 border-error/20'
                      }`}
                    >
                      <summary className="p-3 cursor-pointer hover:bg-surface-hover">
                        <div className="flex items-start justify-between inline-flex w-[calc(100%-1rem)]">
                          <div className="flex items-start gap-3 flex-1">
                            <span className={`text-lg ${result.success ? 'text-success-light' : 'text-error-light'}`}>
                              {result.success ? '✓' : '✗'}
                            </span>
                            <div className="flex-1">
                              <p className="font-medium">{result.test_name}</p>
                              {result.error_message && (
                                <p className="text-sm text-error-light mt-1">{result.error_message}</p>
                              )}
                              {result.details && (
                                <div className="text-xs text-text-secondary mt-1">
                                  {result.details.tool_count !== undefined && (
                                    <span>{result.details.tool_count} tools available</span>
                                  )}
                                  {result.details.tool && (
                                    <span>Called {result.details.tool} with {Object.keys(result.details.parameters || {}).length} params</span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                          <span className="text-xs text-text-tertiary whitespace-nowrap ml-4">
                            {result.duration_ms.toFixed(0)}ms
                          </span>
                        </div>
                      </summary>

                      {/* Expanded details showing input/output */}
                      <div className="px-3 pb-3 border-t border-border/50 mt-2 pt-2">
                        {result.tool_input && (
                          <div className="mb-3">
                            <p className="text-xs font-medium text-text-secondary mb-1">Input Parameters:</p>
                            <pre className="text-xs bg-surface p-2 rounded border border-border overflow-x-auto max-h-32">
                              {JSON.stringify(result.tool_input, null, 2)}
                            </pre>
                          </div>
                        )}

                        {result.tool_output !== undefined && result.tool_output !== null && (
                          <div className="mb-3">
                            <p className="text-xs font-medium text-text-secondary mb-1">Output:</p>
                            <pre className="text-xs bg-surface p-2 rounded border border-border overflow-x-auto max-h-48">
                              {typeof result.tool_output === 'string'
                                ? result.tool_output.substring(0, 2000) + (result.tool_output.length > 2000 ? '...' : '')
                                : JSON.stringify(result.tool_output, null, 2)?.substring(0, 2000)}
                            </pre>
                          </div>
                        )}

                        {result.tool_schema && (
                          <div>
                            <p className="text-xs font-medium text-text-secondary mb-1">Tool Schema:</p>
                            <pre className="text-xs bg-surface p-2 rounded border border-border overflow-x-auto max-h-32">
                              {JSON.stringify(result.tool_schema, null, 2)}
                            </pre>
                          </div>
                        )}

                        {!result.tool_input && !result.tool_output && !result.tool_schema && (
                          <p className="text-xs text-text-tertiary italic">No additional details available</p>
                        )}
                      </div>
                    </details>
                  ))}
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-border bg-surface-elevated flex justify-end gap-2 flex-shrink-0">
              <button
                onClick={() => {
                  const blob = new Blob([JSON.stringify(smokeTestReport, null, 2)], { type: 'application/json' })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  a.href = url
                  a.download = `smoke-test-${Date.now()}.json`
                  a.click()
                  URL.revokeObjectURL(url)
                }}
                className="btn btn-secondary text-sm"
              >
                Download JSON
              </button>
              <button
                onClick={() => setShowSmokeTestResults(false)}
                className="btn btn-primary text-sm"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Smoke Test History Modal */}
      {showSmokeTestHistory && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-0 md:p-4" onClick={() => setShowSmokeTestHistory(false)}>
          <div className="bg-surface border border-border rounded-none md:rounded-lg shadow-xl md:max-w-2xl w-full h-full md:h-auto max-h-full md:max-h-[80vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-border flex items-center justify-between bg-surface-elevated flex-shrink-0">
              <div>
                <h2 className="text-xl font-bold">Smoke Test History</h2>
                <p className="text-sm text-text-secondary mt-1">
                  {activeProfile ? `Showing reports for current profile` : 'All smoke test reports'}
                </p>
              </div>
              <button
                onClick={() => setShowSmokeTestHistory(false)}
                className="text-text-secondary hover:text-text-primary"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto min-h-0 p-4">
              {smokeTestHistory.length === 0 ? (
                <div className="text-center py-8 text-text-secondary">
                  <History size={48} className="mx-auto mb-3 opacity-50" />
                  <p>No smoke test reports found</p>
                  <p className="text-sm mt-1">Run a smoke test to create a report</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {smokeTestHistory.map((report) => (
                    <div
                      key={report.report_id}
                      onClick={() => viewSmokeTestReport(report.report_id)}
                      className={`p-3 rounded border cursor-pointer hover:bg-surface-hover transition-colors ${
                        report.failed === 0
                          ? 'border-success/30 hover:border-success/50'
                          : report.passed === 0
                          ? 'border-error/30 hover:border-error/50'
                          : 'border-warning/30 hover:border-warning/50'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <span className={`text-lg ${
                            report.failed === 0
                              ? 'text-success-light'
                              : report.passed === 0
                              ? 'text-error-light'
                              : 'text-warning-light'
                          }`}>
                            {report.failed === 0 ? '✓' : report.passed === 0 ? '✗' : '⚠'}
                          </span>
                          <div>
                            <p className="font-medium text-sm">
                              {report.profile_name || report.server_url || 'Unknown Server'}
                            </p>
                            <p className="text-xs text-text-secondary">
                              {report.passed}/{report.total_tests} passed • {report.duration_ms?.toFixed(0)}ms
                            </p>
                          </div>
                        </div>
                        <div className="text-right">
                          <p className="text-xs text-text-tertiary">
                            {new Date(report.timestamp).toLocaleDateString()}
                          </p>
                          <p className="text-xs text-text-tertiary">
                            {new Date(report.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="p-4 border-t border-border bg-surface-elevated flex justify-end flex-shrink-0">
              <button
                onClick={() => setShowSmokeTestHistory(false)}
                className="btn btn-primary text-sm"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default MCPExplorer
