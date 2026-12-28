import React, { useState, useEffect, useRef, useCallback } from 'react'
import { BrowserRouter as Router, Routes, Route, NavLink, Navigate, useNavigate, useLocation } from 'react-router-dom'
import {
  Package,
  MessageSquare,
  FileText,
  Settings,
  Menu,
  X,
  Server,
  Cpu,
  CheckCircle2,
  ChevronRight,
  Shield,
  History,
  BarChart3,
  Sun,
  Moon,
  Monitor,
  TrendingUp,
  ShieldCheck,
} from 'lucide-react'

import MCPExplorer from './pages/MCPExplorer'
import ChatInterface from './pages/ChatInterface'
import TestManager from './pages/TestManager'
import Configuration from './pages/Configuration'
import MCPProfiles from './pages/MCPProfiles'
import LLMProfiles from './pages/LLMProfiles'
import AuthDebugger from './pages/AuthDebugger'
import GenerationHistory from './pages/GenerationHistory'
import Reports from './pages/Reports'
import Performance from './pages/Performance'
import Servers from './pages/Servers'
import SecurityDashboard from './pages/SecurityDashboard'
import OAuthProbe from './pages/OAuthProbe'
import { TestRunProvider } from './contexts/TestRunContext'
import { ThemeProvider, useTheme } from './contexts/ThemeContext'
import { NotificationProvider } from './components/NotificationProvider'
import CommandPalette from './components/CommandPalette'
import BackgroundRunsIndicator from './components/BackgroundRunsIndicator'

function ThemeSwitcher({ collapsed, compactClassName }) {
  const { theme, setTheme } = useTheme()

  const options = [
    { value: 'light', icon: Sun, label: 'Light' },
    { value: 'dark', icon: Moon, label: 'Dark' },
    { value: 'system', icon: Monitor, label: 'System' },
  ]

  if (collapsed) {
    // Cycle through themes on click when collapsed
    const next = { light: 'dark', dark: 'system', system: 'light' }
    const CurrentIcon = options.find(o => o.value === theme)?.icon || Monitor
    return (
      <button
        onClick={() => setTheme(next[theme])}
        className={`${compactClassName || 'w-full'} flex items-center justify-center p-2 rounded-lg hover:bg-surface-hover transition-all duration-200 text-text-secondary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary`}
        title={`Theme: ${theme}`}
        aria-label={`Theme: ${theme}. Switch to ${next[theme]}`}
      >
        <CurrentIcon size={16} />
      </button>
    )
  }

  return (
    <div className="flex items-center gap-0.5 p-0.5 rounded-lg bg-background-subtle border border-border" role="group" aria-label="Theme">
      {options.map(({ value, icon: Icon, label }) => (
        <button
          key={value}
          onClick={() => setTheme(value)}
          aria-pressed={theme === value}
          className={`flex-1 flex items-center justify-center gap-1 px-1.5 py-1.5 min-h-[44px] md:min-h-0 coarse-touch rounded-md text-[11px] font-medium transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
            theme === value
              ? 'bg-primary text-white shadow-sm'
              : 'text-text-secondary hover:text-text-primary hover:bg-surface-hover'
          }`}
          title={label}
        >
          <Icon size={11} />
          <span>{label}</span>
        </button>
      ))}
    </div>
  )
}

function AppContent() {
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [config, setConfig] = useState({})
  const [selectedProfiles, setSelectedProfiles] = useState([])
  const [profiles, setProfiles] = useState([])
  const [llmProfiles, setLlmProfiles] = useState([])
  const [selectedLlmProfile, setSelectedLlmProfile] = useState(null)
  const [apiReady, setApiReady] = useState(false)
  const [healthCheckAttempts, setHealthCheckAttempts] = useState(0)
  const [appVersion, setAppVersion] = useState('v0.0.0')
  const navigate = useNavigate()
  const location = useLocation()
  const menuButtonRef = useRef(null)
  const drawerRef = useRef(null)
  const drawerCloseRef = useRef(null)
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia
      ? !window.matchMedia('(min-width: 768px)').matches
      : false
  )

  // Close the drawer and, if focus was inside it, hand focus back to the
  // control that opened it so keyboard and screen-reader users keep their
  // place.
  const closeMobileMenu = useCallback(() => {
    setMobileMenuOpen(false)
    const active = document.activeElement
    if (drawerRef.current && active && drawerRef.current.contains(active)) {
      // Wait for the drawer to become hidden before moving focus.
      requestAnimationFrame(() => menuButtonRef.current?.focus())
    }
  }, [])

  // Close mobile drawer on route change
  useEffect(() => {
    closeMobileMenu()
  }, [location.pathname, closeMobileMenu])

  // When the drawer opens, move focus into it; Escape closes it.
  useEffect(() => {
    if (!mobileMenuOpen) return
    // Child controls inherit the drawer's visibility through their own
    // transitions, so they may be unfocusable for a frame or two; retry
    // briefly until focus lands.
    let frame = 0
    let raf = 0
    const focusClose = () => {
      const target = drawerCloseRef.current
      target?.focus()
      if (target && document.activeElement !== target && frame++ < 30) {
        raf = requestAnimationFrame(focusClose)
      }
    }
    focusClose()
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeMobileMenu()
        return
      }
      if (e.key !== 'Tab' || !drawerRef.current) return
      // Keep Tab inside the open drawer (it is modal on small screens).
      const focusable = drawerRef.current.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('keydown', onKey)
    }
  }, [mobileMenuOpen, closeMobileMenu])

  // Close mobile drawer on resize to desktop
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)')
    const handler = () => {
      // Rotation/resize across the breakpoint keeps all app state (selected
      // server, LLM profile, route); only the drawer chrome changes.
      setIsMobile(!mq.matches)
      if (mq.matches) {
        setMobileMenuOpen(false)
      }
    }
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  useEffect(() => {
    checkApiHealth()
  }, [])

  useEffect(() => {
    if (apiReady) {
      loadConfig()
      loadProfiles()
      loadLlmProfiles()
      loadVersion()
    }
  }, [apiReady])

  const checkApiHealth = async () => {
    const maxAttempts = 5
    const delay = 1000

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        setHealthCheckAttempts(attempt + 1)
        const res = await fetch('/api/health', {
          method: 'GET',
          cache: 'no-cache'
        })

        if (res.ok) {
          const data = await res.json()
          console.log('API health check passed:', data)
          setApiReady(true)
          return
        }
      } catch (error) {
        console.log(`Health check attempt ${attempt + 1}/${maxAttempts} failed:`, error.message)
      }

      if (attempt < maxAttempts - 1) {
        const waitTime = delay * Math.pow(2, attempt)
        console.log(`Waiting ${waitTime}ms before retry...`)
        await new Promise(resolve => setTimeout(resolve, waitTime))
      }
    }

    console.error('API health check failed after all attempts')
    setApiReady(true)
  }

  const loadVersion = async () => {
    try {
      const res = await fetch('/api/version')
      const data = await res.json()
      setAppVersion(`v${data.version}`)
    } catch (error) {
      console.error('Failed to load version:', error)
    }
  }

  const loadConfig = async () => {
    try {
      const res = await fetch('/api/config')
      const data = await res.json()
      setConfig(data)
    } catch (error) {
      console.error('Failed to load config:', error)
    }
  }

  const loadProfiles = async () => {
    try {
      const res = await fetch('/api/mcp/profiles')
      const data = await res.json()
      console.log('Loaded profiles from API:', data.profiles)
      console.log('Default selection from API:', data.default_selection)
      setProfiles(data.profiles || [])

      // Check localStorage for saved selection
      const savedProfiles = localStorage.getItem('selectedMCPProfiles')
      console.log('Saved profiles in localStorage:', savedProfiles)

      if (savedProfiles) {
        // Use saved selection
        try {
          const parsed = JSON.parse(savedProfiles)
          console.log('Using saved selection:', parsed)
          setSelectedProfiles(parsed)
        } catch (e) {
          console.error('Failed to parse saved profiles:', e)
          // If parsing fails and there's a default, use it
          if (data.default_selection) {
            console.log('Parse failed, using default:', data.default_selection)
            const defaultSelection = [data.default_selection]
            setSelectedProfiles(defaultSelection)
            localStorage.setItem('selectedMCPProfiles', JSON.stringify(defaultSelection))
          }
        }
      } else if (data.default_selection) {
        // No saved selection, use default from API
        console.log('No saved selection, using default:', data.default_selection)
        const defaultSelection = [data.default_selection]
        setSelectedProfiles(defaultSelection)
        localStorage.setItem('selectedMCPProfiles', JSON.stringify(defaultSelection))
      }
    } catch (error) {
      console.error('Failed to load profiles:', error)
    }
  }

  // Helper to get provider key from profile
  const getProviderKeyFromProfile = (profile) => {
    if (!profile?.providers?.length) return null
    const defaultProv = profile.providers.find(p => p.default) || profile.providers[0]
    return `${defaultProv.provider}:${defaultProv.model}`
  }

  const loadLlmProfiles = async () => {
    try {
      const res = await fetch('/api/llm/profiles')
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || `Failed to load LLM profiles (${res.status})`)
      console.log('Loaded LLM profiles:', data.profiles)
      setLlmProfiles(data.profiles || [])

      // Check localStorage for saved LLM profile selection
      const savedLlmProfile = localStorage.getItem('selectedLLMProfile')

      let profileToUse = null
      if (savedLlmProfile && data.profiles?.find(p => p.profile_id === savedLlmProfile)) {
        setSelectedLlmProfile(savedLlmProfile)
        profileToUse = data.profiles.find(p => p.profile_id === savedLlmProfile)
      } else if (data.default && data.profiles?.find(p => p.profile_id === data.default)) {
        // Use default from API
        setSelectedLlmProfile(data.default)
        localStorage.setItem('selectedLLMProfile', data.default)
        profileToUse = data.profiles.find(p => p.profile_id === data.default)
      } else {
        setSelectedLlmProfile('')
        localStorage.removeItem('selectedLLMProfile')
        localStorage.removeItem('selectedLLMProvider')
      }

      // Always sync the provider to match the profile's default provider
      // This ensures consistency between sidebar and modals
      if (profileToUse) {
        const providerKey = getProviderKeyFromProfile(profileToUse)
        if (providerKey) {
          localStorage.setItem('selectedLLMProvider', providerKey)
        }
      }
    } catch (error) {
      console.error('Failed to load LLM profiles:', error)
    }
  }

  // When profile changes, update the provider too
  const handleLlmProfileChange = (profileId) => {
    setSelectedLlmProfile(profileId)
    localStorage.setItem('selectedLLMProfile', profileId)

    const profile = llmProfiles.find(p => p.profile_id === profileId)
    const providerKey = getProviderKeyFromProfile(profile)
    if (providerKey) {
      localStorage.setItem('selectedLLMProvider', providerKey)
    }
  }

  const getSelectedLLMDisplay = () => {
    if (!selectedLlmProfile) {
      return { providerName: 'No LLM Selected', profileName: 'Click to configure', isCliTool: false }
    }

    const profile = llmProfiles.find(p => p.profile_id === selectedLlmProfile)
    if (!profile) {
      return { providerName: 'Loading...', profileName: '', isCliTool: false }
    }

    const defaultProvider = profile.providers?.find(p => p.default) || profile.providers?.[0]
    const providerType = defaultProvider?.provider || ''
    const isCliTool = ['claude-cli', 'codex-cli', 'claude-code', 'codex'].includes(providerType)
    const isSdk = providerType === 'claude-sdk'
    const isApi = ['anthropic', 'openai', 'gemini', 'google'].includes(providerType)

    return {
      providerName: defaultProvider?.name || defaultProvider?.model || 'No provider',
      profileName: profile.name,
      isCliTool,
      isSdk,
      isApi,
      providerType
    }
  }

  // Selection keys are "<profileId>:<serverName>"; split on the first colon
  // only so server names containing ":" still resolve.
  const findSelectedServer = (key) => {
    if (typeof key !== 'string') return null
    const sep = key.indexOf(':')
    if (sep < 0) return null
    const profileId = key.slice(0, sep)
    const mcpName = key.slice(sep + 1)
    const profile = profiles.find(p => p.id === profileId)
    const mcp = profile?.mcps?.find(m => m.name === mcpName)
    return profile && mcp ? { profile, mcp } : null
  }

  // Clear a single saved selection that no longer matches a loaded profile.
  useEffect(() => {
    if (profiles.length === 0 || selectedProfiles.length !== 1) return
    if (!findSelectedServer(selectedProfiles[0])) {
      console.warn('Invalid profile selection, clearing:', selectedProfiles[0])
      localStorage.removeItem('selectedMCPProfiles')
      setSelectedProfiles([])
    }
  }, [profiles, selectedProfiles]) // eslint-disable-line react-hooks/exhaustive-deps

  const getSelectedMCPDisplay = () => {
    if (selectedProfiles.length === 0) {
      return { profile: 'No MCP Selected', server: 'Click to configure' }
    }

    // If profiles haven't loaded yet, show loading state
    if (profiles.length === 0) {
      return { profile: 'Loading...', server: 'Please wait' }
    }

    if (selectedProfiles.length === 1) {
      const match = findSelectedServer(selectedProfiles[0])
      if (match) {
        return { profile: match.profile.name, server: match.mcp.name }
      }
      // Invalid selection is cleared by the effect below (not during render)
      return { profile: 'No MCP Selected', server: 'Click to configure' }
    }

    return { profile: `${selectedProfiles.length} Servers`, server: 'Multiple selected' }
  }

  const getModel = () => {
    const provider = config.DEFAULT_PROVIDER?.value || 'unknown'
    const model = config.DEFAULT_MODEL?.value || 'not set'
    return { provider, model }
  }

  const navItems = [
    { path: '/', label: 'Explorer', icon: Package },
    { path: '/tests', label: 'Tests', icon: FileText },
    { path: '/chat', label: 'Interact', icon: MessageSquare },
    { section: 'Analytics' },
    { path: '/reports', label: 'Reports', icon: BarChart3 },
    { path: '/performance', label: 'Performance', icon: TrendingUp },
    { path: '/generation-history', label: 'Gen History', icon: History },
    { section: 'Infrastructure' },
    { path: '/servers', label: 'Servers', icon: Server },
    { section: 'Settings' },
    { path: '/security', label: 'Security', icon: Shield },
    { path: '/auth-debugger', label: 'Auth Debug', icon: Shield },
    { path: '/auth-smoke', label: 'Auth Smoke', icon: ShieldCheck },
    { path: '/config', label: 'Config', icon: Settings },
  ]

  // On mobile, sidebar always shows labels (acts as expanded drawer)
  const showLabels = sidebarOpen || mobileMenuOpen
  // The closed mobile drawer is off-screen; hide it from tab order and
  // assistive tech until opened.
  const drawerHidden = isMobile && !mobileMenuOpen
  const mcpDisplay = getSelectedMCPDisplay()
  const llmDisplay = getSelectedLLMDisplay()
  const mcpStatusText = selectedProfiles.length > 0
    ? `MCP server: ${mcpDisplay.profile}, ${mcpDisplay.server}`
    : 'No MCP server selected'

  if (!apiReady) {
    return (
      <div className="flex h-screen bg-background text-text-primary items-center justify-center">
        <div className="flex flex-col items-center gap-5">
          <div className="relative">
            <div className="w-14 h-14 border-4 border-primary/30 rounded-full"></div>
            <div className="w-14 h-14 border-4 border-primary border-t-transparent rounded-full animate-spin absolute inset-0"></div>
          </div>
          <div className="text-center">
            <div className="text-lg font-semibold text-text-primary">Connecting to API</div>
            <div className="text-sm text-text-secondary mt-1">
              Attempt {healthCheckAttempts} of 5...
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen supports-[height:100dvh]:h-dvh bg-background text-text-primary overflow-hidden">
        {/* Command Palette (Cmd+K) */}
        <CommandPalette />

        {/* Mobile backdrop overlay */}
        {mobileMenuOpen && (
          <div
            className="fixed inset-0 bg-black/40 z-30 md:hidden"
            onClick={closeMobileMenu}
            aria-hidden="true"
          />
        )}

        {/* Sidebar — fixed drawer on mobile, static on desktop */}
        <aside
          id="app-sidebar"
          ref={drawerRef}
          aria-label="Main navigation"
          aria-hidden={drawerHidden ? 'true' : undefined}
          {...(isMobile && mobileMenuOpen ? { role: 'dialog', 'aria-modal': 'true' } : {})}
          className={`
            fixed inset-y-0 left-0 z-40 w-64
            md:relative md:z-auto
            ${sidebarOpen ? 'md:w-56' : 'md:w-16'}
            transform duration-300 ease-in-out
            ${mobileMenuOpen
              // Opening: visible at once so focus can move into the drawer.
              ? 'translate-x-0 visible transition-[transform,width]'
              // Closing: stay visible while sliding out, then hide.
              : '-translate-x-full invisible transition-[transform,width,visibility]'}
            md:translate-x-0 md:visible
            sidebar-bg border-r border-border flex flex-col shadow-medium
          `}
        >
          {/* Header */}
          <div className={`border-b border-border ${showLabels ? 'p-3 flex items-center justify-between' : 'p-2 flex flex-col items-center gap-2'}`}>
            {showLabels ? (
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center flex-shrink-0">
                  <svg width="18" height="18" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg">
                    <rect x="5" y="9" width="5" height="14" rx="1.5" fill="none" stroke="currentColor" strokeWidth="2" className="text-primary" />
                    <rect x="7" y="16" width="3" height="7" fill="currentColor" className="text-primary" opacity="0.3" />
                    <circle cx="9.5" cy="6" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-primary" />
                    <line x1="9.5" y1="6" x2="9.5" y2="9" stroke="currentColor" strokeWidth="1.5" className="text-primary" />
                    <circle cx="20" cy="14" r="6" fill="none" stroke="currentColor" strokeWidth="2" className="text-success" />
                    <path d="M 17 14 L 19 16 L 23 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="text-success" />
                  </svg>
                </div>
                <div>
                  <h1 className="text-sm font-bold text-text-primary leading-tight tracking-tight">testmcpy</h1>
                  <p className="text-[10px] text-text-tertiary leading-tight">MCP Testing</p>
                </div>
              </div>
            ) : (
              <div className="w-8 h-8 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center">
                <svg width="16" height="16" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg">
                  <rect x="5" y="9" width="5" height="14" rx="1.5" fill="none" stroke="currentColor" strokeWidth="2" className="text-primary" />
                  <rect x="7" y="16" width="3" height="7" fill="currentColor" className="text-primary" opacity="0.3" />
                  <circle cx="9.5" cy="6" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-primary" />
                  <line x1="9.5" y1="6" x2="9.5" y2="9" stroke="currentColor" strokeWidth="1.5" className="text-primary" />
                </svg>
              </div>
            )}
            {/* Desktop: collapse/expand toggle. Mobile: close drawer */}
            <button
              ref={drawerCloseRef}
              onClick={() => {
                // On mobile, close the drawer
                if (window.innerWidth < 768) {
                  closeMobileMenu()
                } else {
                  setSidebarOpen(!sidebarOpen)
                }
              }}
              className="min-w-[44px] min-h-[44px] -m-2.5 flex items-center justify-center hover:bg-surface-hover rounded-lg transition-all duration-200 text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              aria-label={isMobile ? 'Close menu' : sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
              aria-expanded={isMobile ? mobileMenuOpen : sidebarOpen}
              aria-controls="app-sidebar"
              title={isMobile ? 'Close menu' : sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
            >
              {showLabels ? <X size={16} /> : <Menu size={18} />}
            </button>
          </div>

          {/* Navigation */}
          <nav className="flex-1 px-2 py-3 space-y-0.5 overflow-y-auto" aria-label="Pages">
            {navItems.map((item, idx) => {
              if (item.section) {
                return showLabels ? (
                  <div key={item.section} className="pt-3 pb-1 px-3">
                    <span className="text-[10px] font-semibold text-text-disabled uppercase tracking-wider">{item.section}</span>
                  </div>
                ) : (
                  <div key={item.section} className="pt-2 pb-1 px-3">
                    <div className="border-t border-border" />
                  </div>
                )
              }
              const Icon = item.icon
              return (
                <NavLink
                  key={item.path}
                  to={item.path}
                  aria-label={showLabels ? undefined : item.label}
                  title={showLabels ? undefined : item.label}
                  className={({ isActive }) =>
                    `flex items-center gap-3 px-3 py-2 min-h-[44px] md:min-h-0 coarse-touch rounded-lg transition-all duration-200 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                      isActive
                        ? 'bg-primary text-white shadow-sm shadow-primary/25'
                        : 'hover:bg-surface-hover text-text-secondary hover:text-text-primary'
                    }`
                  }
                >
                  <Icon size={18} className="flex-shrink-0" aria-hidden="true" />
                  {showLabels && <span className="text-sm font-medium">{item.label}</span>}
                </NavLink>
              )
            })}
          </nav>

          {/* Global "in-flight runs" indicator (SC-108217). Renders only
              when /api/runs reports active runs, so it's a no-op for the
              common case. */}
          <BackgroundRunsIndicator showLabels={showLabels} />

          {/* Profile Selectors */}
          <div className="px-2 py-2 border-t border-border space-y-1.5">
            {/* MCP Selector Widget with Connection Status */}
            <button
              onClick={() => navigate('/mcp-profiles')}
              aria-label={`${mcpStatusText}. Change MCP profile`}
              title={showLabels ? undefined : mcpStatusText}
              aria-current={location.pathname === '/mcp-profiles' ? 'page' : undefined}
              className={`w-full min-h-[44px] md:min-h-0 coarse-touch rounded-lg transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                location.pathname === '/mcp-profiles'
                  ? 'bg-primary/10 border border-primary/40 shadow-glow-primary'
                  : selectedProfiles.length > 0
                    ? 'bg-success/8 border border-success/20 hover:bg-success/15 hover:border-success/30'
                    : 'bg-surface border border-border hover:bg-surface-hover hover:border-border-subtle'
              }`}
            >
              <div className="flex items-center gap-2 px-2.5 py-2">
                <div className="relative flex-shrink-0">
                  <Server size={15} className="text-primary" />
                  {selectedProfiles.length > 0 && (
                    <CheckCircle2 size={9} className="absolute -bottom-1 -right-1 text-success" />
                  )}
                </div>
                {showLabels && (
                  <div className="flex-1 min-w-0 text-left">
                    <div className="flex items-center gap-1.5">
                      <span title={mcpDisplay.profile} className="text-xs font-semibold text-text-primary truncate">
                        {mcpDisplay.profile}
                      </span>
                      {selectedProfiles.length > 0 && (
                        <span className="text-[8px] px-1 py-0.5 rounded-full bg-success/15 text-success font-semibold uppercase tracking-wider">
                          Live
                        </span>
                      )}
                    </div>
                    <div title={mcpDisplay.server} className="text-[10px] text-text-tertiary truncate">
                      {mcpDisplay.server}
                    </div>
                  </div>
                )}
                {showLabels && <ChevronRight size={13} className="text-text-tertiary flex-shrink-0" />}
              </div>
            </button>

            {/* LLM Profile Selector Widget */}
            <button
              onClick={() => navigate('/llm-profiles')}
              aria-label={`LLM: ${llmDisplay.providerName}${llmDisplay.profileName ? `, ${llmDisplay.profileName}` : ''}. Change LLM profile`}
              title={showLabels ? undefined : `LLM: ${llmDisplay.providerName}`}
              aria-current={location.pathname === '/llm-profiles' ? 'page' : undefined}
              className={`w-full min-h-[44px] md:min-h-0 coarse-touch rounded-lg transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                location.pathname === '/llm-profiles'
                  ? 'bg-primary/10 border border-primary/40 shadow-glow-primary'
                  : 'bg-surface border border-border hover:bg-surface-hover hover:border-border-subtle'
              }`}
            >
              <div className="flex items-center gap-2 px-2.5 py-2">
                <Cpu size={15} className={location.pathname === '/llm-profiles' ? 'text-primary' : 'text-info-light'} />
                {showLabels && (
                  <div className="flex-1 min-w-0 text-left">
                    <div className="flex items-center gap-1.5">
                      <span title={llmDisplay.providerName} className="text-xs font-semibold text-text-primary truncate">
                        {llmDisplay.providerName}
                      </span>
                      {llmDisplay.isCliTool && (
                        <span className="px-1 py-0.5 text-[8px] bg-amber-500/15 text-amber-500 dark:text-amber-400 rounded font-semibold flex-shrink-0">CLI</span>
                      )}
                      {llmDisplay.isSdk && (
                        <span className="px-1 py-0.5 text-[8px] bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 rounded font-semibold flex-shrink-0">SDK</span>
                      )}
                      {llmDisplay.isApi && (
                        <span className="px-1 py-0.5 text-[8px] bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 rounded font-semibold flex-shrink-0">API</span>
                      )}
                    </div>
                    <div title={llmDisplay.profileName} className="text-[10px] text-text-tertiary truncate">
                      {llmDisplay.profileName}
                    </div>
                  </div>
                )}
                {showLabels && <ChevronRight size={13} className="text-text-tertiary flex-shrink-0" />}
              </div>
            </button>
          </div>

          {/* Footer with theme switcher */}
          <div className="px-2 py-2.5 border-t border-border space-y-2">
            <ThemeSwitcher collapsed={!showLabels} />
            {showLabels && (
              <div className="text-[10px] text-text-tertiary flex items-center justify-between px-1">
                <span className="font-medium">testmcpy</span>
                <span className="text-text-disabled">{appVersion}</span>
              </div>
            )}
          </div>
        </aside>

        {/* Main content area with mobile header */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Mobile top bar — only visible below md */}
          <header className="md:hidden flex items-center gap-2 px-4 py-1 border-b border-border bg-surface-elevated">
            <button
              ref={menuButtonRef}
              onClick={() => setMobileMenuOpen(true)}
              className="min-w-[44px] min-h-[44px] -ml-2.5 flex-shrink-0 flex items-center justify-center hover:bg-surface-hover rounded-lg transition-all duration-200 text-text-secondary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              aria-label="Open menu"
              aria-expanded={mobileMenuOpen}
              aria-controls="app-sidebar"
            >
              <Menu size={20} aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2 flex-shrink-0">
              <div className="w-6 h-6 rounded-md bg-primary/10 border border-primary/20 flex items-center justify-center">
                <svg width="14" height="14" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg">
                  <rect x="5" y="9" width="5" height="14" rx="1.5" fill="none" stroke="currentColor" strokeWidth="2" className="text-primary" />
                  <circle cx="20" cy="14" r="6" fill="none" stroke="currentColor" strokeWidth="2" className="text-success" />
                  <path d="M 17 14 L 19 16 L 23 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="text-success" />
                </svg>
              </div>
              <span className="text-sm font-bold text-text-primary hidden min-[360px]:inline">testmcpy</span>
            </div>
            {/* Selected server stays visible on phones without opening the drawer */}
            <button
              onClick={() => navigate('/mcp-profiles')}
              className={`ml-auto min-w-0 min-h-[44px] flex items-center gap-1.5 px-2 rounded-lg text-xs hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                selectedProfiles.length > 0 ? 'text-text-secondary' : 'text-text-tertiary'
              }`}
              aria-label={`${mcpStatusText}. Change MCP profile`}
              title={mcpStatusText}
            >
              <Server size={14} className="text-primary flex-shrink-0" aria-hidden="true" />
              <span className="truncate" data-testid="mobile-server-status">
                {selectedProfiles.length > 0 ? mcpDisplay.server : 'No server'}
              </span>
            </button>
            <ThemeSwitcher collapsed={true} compactClassName="min-w-[44px] min-h-[44px] flex-shrink-0 -mr-2.5" />
          </header>

          {/* Main Content */}
          <main className="flex-1 min-h-0 overflow-auto">
            <Routes>
              <Route path="/" element={<MCPExplorer selectedProfiles={selectedProfiles} />} />
              <Route path="/chat" element={<ChatInterface selectedProfiles={selectedProfiles} selectedLlmProfile={selectedLlmProfile} llmProfiles={llmProfiles} />} />
              <Route path="/tests" element={<TestManager selectedProfiles={selectedProfiles} selectedLlmProfile={selectedLlmProfile} llmProfiles={llmProfiles} />} />
              <Route path="/reports" element={<Reports />} />
              <Route path="/generation-history" element={<GenerationHistory />} />
              <Route path="/performance" element={<Performance />} />
              <Route path="/metrics" element={<Navigate to="/performance" replace />} />
              <Route path="/compare" element={<Navigate to="/performance" replace />} />
              <Route path="/servers" element={<Servers />} />
              <Route path="/mcp-health" element={<Navigate to="/servers" replace />} />
              <Route path="/compatibility" element={<Navigate to="/servers" replace />} />
              <Route path="/security" element={<SecurityDashboard />} />
              <Route path="/auth-debugger" element={<AuthDebugger />} />
              <Route path="/auth-smoke" element={<OAuthProbe />} />
              <Route path="/config" element={<Configuration />} />
              <Route path="/mcp-profiles" element={
                <MCPProfiles
                  selectedProfiles={selectedProfiles}
                  onSelectProfiles={(newProfiles) => {
                    setSelectedProfiles(newProfiles)
                    localStorage.setItem('selectedMCPProfiles', JSON.stringify(newProfiles))
                  }}
                />
              } />
              <Route path="/llm-profiles" element={<LLMProfiles selectedProfile={selectedLlmProfile} onSelectProfile={handleLlmProfileChange} onProfilesChange={loadLlmProfiles} />} />
            </Routes>
          </main>
        </div>

      </div>
  )
}

function App() {
  return (
    <Router>
      <ThemeProvider>
        <NotificationProvider>
          <TestRunProvider>
            <AppContent />
          </TestRunProvider>
        </NotificationProvider>
      </ThemeProvider>
    </Router>
  )
}

export default App
