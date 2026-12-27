"""
Test runner for executing MCP test cases with LLMs.
"""

import asyncio
import json
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from typing import Any

from ..evals.base_evaluators import BaseEvaluator, create_evaluator
from ..evals.evaluator_packs import resolve_evaluators
from ..evals.tool_contract import (
    ToolCallSpec,
    connection_outcome,
    parse_tool_call_test,
    run_tool_contract,
)
from ..llm_profiles import (
    LLMProfileConfigError,
    LLMProfileNotFoundError,
    get_llm_profile_config,
    load_llm_profile,
    resolve_llm_provider_config,
)
from ..scoring import compute_score_breakdown
from .llm_integration import LLMProvider, create_llm_provider
from .mcp_client import MCPClient, MCPToolCall


class RateLimitTracker:
    """Track token usage and manage rate limiting."""

    def __init__(self, tokens_per_minute_limit: int = 40000):  # More conservative limit
        self.tokens_per_minute_limit = tokens_per_minute_limit
        self.token_usage_history = []  # List of (timestamp, tokens) tuples

    def add_usage(self, tokens: int):
        """Record token usage with timestamp."""
        self.token_usage_history.append((datetime.now(), tokens))
        # Clean up old entries (older than 1 minute)
        cutoff = datetime.now() - timedelta(minutes=1)
        self.token_usage_history = [
            (ts, tokens) for ts, tokens in self.token_usage_history if ts > cutoff
        ]

    def get_current_usage(self) -> int:
        """Get token usage in the last minute."""
        cutoff = datetime.now() - timedelta(minutes=1)
        return sum(tokens for ts, tokens in self.token_usage_history if ts > cutoff)

    def calculate_wait_time(self, next_request_tokens: int) -> float:
        """Calculate how long to wait before next request."""
        current_usage = self.get_current_usage()
        projected_usage = current_usage + next_request_tokens

        if projected_usage <= self.tokens_per_minute_limit:
            return 0  # No wait needed

        # Find oldest token usage in the last minute
        cutoff = datetime.now() - timedelta(minutes=1)
        recent_entries = [(ts, tokens) for ts, tokens in self.token_usage_history if ts > cutoff]

        if not recent_entries:
            return 0

        # Wait until oldest entry is > 1 minute old, plus a small buffer
        oldest_timestamp = min(ts for ts, _ in recent_entries)
        wait_until = oldest_timestamp + timedelta(minutes=1, seconds=5)  # 5 second buffer
        wait_time = (wait_until - datetime.now()).total_seconds()

        return max(0, wait_time)

    def is_rate_limit_error(self, error_message: str) -> bool:
        """Check if error is a rate limiting error."""
        return "rate_limit_error" in error_message or "429" in error_message


@dataclass
class TestStep:
    """A single step in a multi-turn test."""

    prompt: str
    evaluators: list[dict[str, Any]] = field(default_factory=list)
    name: str | None = None
    timeout: float = 30.0

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "TestStep":
        """Create TestStep from dictionary."""
        evaluators = resolve_evaluators(data.get("evaluators", []))
        return cls(
            prompt=data["prompt"],
            evaluators=evaluators,
            name=data.get("name"),
            timeout=data.get("timeout", 30.0),
        )


@dataclass
class TestCase:
    """Represents a single test case.

    For single-turn tests:
        - Use `prompt` and `evaluators` directly

    For multi-turn tests:
        - Use `steps` array with sequential prompts
        - Each step has its own evaluators
        - Context is carried between steps

    Example YAML (single-turn):
        name: test_list_charts
        prompt: "List all charts"
        evaluators:
          - name: was_mcp_tool_called
            args: {tool_name: "list_charts"}

    Example YAML (multi-turn):
        name: test_create_and_view
        steps:
          - prompt: "Create a bar chart showing sales"
            evaluators:
              - name: was_chart_created
          - prompt: "Now show me the chart data"
            evaluators:
              - name: response_includes
                args: {content: "data"}
    """

    name: str
    prompt: str
    evaluators: list[dict[str, Any]]
    metadata: dict[str, Any] = field(default_factory=dict)
    expected_tools: list[str] | None = None
    timeout: float = 30.0
    auth: dict[str, Any] | None = None
    steps: list[TestStep] | None = None  # For multi-turn tests
    load_test: dict[str, Any] | None = None  # For load/burst tests
    auth_only: bool = False  # For auth-only tests (skip LLM call)
    system_prompt: str | None = None  # Optional system prompt for harness imitation
    category: str | None = None  # Eval category tag (e.g., dashboard_mgmt, sql_query)
    include_tools: list[str] | None = None  # Only expose these tools to the LLM
    exclude_tools: list[str] | None = None  # Hide these tools from the LLM
    setup: list[dict[str, Any]] | None = None  # MCP tool calls to run before test
    teardown: list[dict[str, Any]] | None = None  # MCP tool calls to run after test
    # Deterministic direct tool contract (no LLM). See testmcpy.evals.tool_contract.
    tool_call: ToolCallSpec | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "TestCase":
        """Create TestCase from dictionary."""
        if "tool_call" in data:
            spec = parse_tool_call_test(data)
            return cls(
                name=data["name"],
                prompt="",
                evaluators=[],
                metadata=data.get("metadata", {}),
                timeout=spec.timeout,
                auth=data.get("auth"),
                category=data.get("category"),
                tool_call=spec,
            )
        # Parse steps if present
        steps = None
        if "steps" in data:
            steps = [TestStep.from_dict(s) for s in data["steps"]]
            # For multi-turn, use first step's prompt as default
            prompt = data.get("prompt", steps[0].prompt if steps else "")
            evaluators = resolve_evaluators(
                data.get("evaluators", steps[0].evaluators if steps else [])
            )
        elif data.get("auth_only", False):
            prompt = data.get("prompt", "")
            evaluators = resolve_evaluators(data.get("evaluators", []))
        else:
            prompt = data["prompt"]
            evaluators = resolve_evaluators(data.get("evaluators", []))

        return cls(
            name=data["name"],
            prompt=prompt,
            evaluators=evaluators,
            metadata=data.get("metadata", {}),
            expected_tools=data.get("expected_tools"),
            timeout=data.get("timeout", 30.0),
            auth=data.get("auth"),
            steps=steps,
            load_test=data.get("load_test"),
            auth_only=data.get("auth_only", False),
            system_prompt=data.get("system_prompt"),
            category=data.get("category"),
            include_tools=data.get("include_tools"),
            exclude_tools=data.get("exclude_tools"),
            setup=data.get("setup"),
            teardown=data.get("teardown"),
        )

    @property
    def is_multi_turn(self) -> bool:
        """Check if this is a multi-turn test."""
        return self.steps is not None and len(self.steps) > 1

    @property
    def is_load_test(self) -> bool:
        """Check if this is a load/burst test."""
        return self.load_test is not None

    @property
    def is_auth_only(self) -> bool:
        """Check if this is an auth-only test (no LLM call)."""
        return self.auth_only and self.auth is not None

    @property
    def is_tool_call(self) -> bool:
        """Check if this is a deterministic direct tool-contract test (no LLM)."""
        return self.tool_call is not None

    @property
    def tool_call_description(self) -> str:
        """``tool(args)`` for display; empty for non-tool-call tests."""
        return self.tool_call.describe() if self.tool_call else ""

    @property
    def requires_llm(self) -> bool:
        """Whether running this test needs an LLM provider at all."""
        return not (self.is_auth_only or self.is_tool_call)


@dataclass
class StepResult:
    """Result from a single step in a multi-turn test."""

    step_index: int
    step_name: str | None
    prompt: str
    passed: bool
    response: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    evaluations: list[dict[str, Any]] = field(default_factory=list)
    duration: float = 0.0
    error: str | None = None


@dataclass
class TestResult:
    """Result from running a test case."""

    test_name: str
    passed: bool
    score: float
    duration: float
    reason: str | None = None
    # Pre-penalty mean of evaluator scores. Persisted so storage can re-derive
    # the final (post-false-positive-penalty) score without double-penalising,
    # and so the UI can show "base × penalty = final".
    base_score: float | None = None
    # Structured, UI-ready explanation of how ``score`` was derived (see
    # testmcpy.scoring.compute_score_breakdown).
    score_breakdown: dict[str, Any] | None = None
    # Original user prompt that drove this test. Persisted so the /reports
    # detail view can render it without re-parsing the source YAML; the
    # YAML may have moved or been edited by the time a user looks at an
    # old run. SC-108367 #2.
    prompt: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    tool_results: list[dict[str, Any]] = field(default_factory=list)
    response: str | None = None
    evaluations: list[dict[str, Any]] = field(default_factory=list)
    cost: float = 0.0
    token_usage: dict[str, int] | None = None
    error: str | None = None
    step_results: list[StepResult] | None = None  # For multi-turn tests
    auth_success: bool | None = None
    auth_token: str | None = None
    auth_error: str | None = None
    auth_error_message: str | None = None
    auth_flow_steps: list[str] = field(default_factory=list)
    logs: list[str] = field(default_factory=list)  # Provider execution logs
    # Tool-contract tests only: PASS / FAIL / BLOCKED / ERROR (``passed`` is
    # True only for PASS) and the machine-readable contract result.
    status: str | None = None
    contract: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        """Convert to dictionary, scrubbing credentials.

        Every persistence sink (checkpoint/sidecar JSON, --report files,
        JUnit, DB save via save_test_run_to_file) serialises through this
        method, so scrubbing here guarantees no secret that surfaced in a
        tool result, log line, or the auth_token field reaches disk.
        """
        from testmcpy.scrubber import scrub_obj

        return scrub_obj(asdict(self))


class TestRunner:
    """Runs test cases against MCP service with LLM."""

    def __init__(
        self,
        model: str,
        provider: str = "ollama",
        mcp_url: str | None = None,
        mcp_client: MCPClient | None = None,
        verbose: bool = False,
        hide_tool_output: bool = False,
        log_callback=None,
        provider_config: dict[str, Any] | None = None,
        quiet_test_announcement: bool = False,
        llm_profile: str | None = None,
    ):
        self.model = model
        self.provider = provider
        self.mcp_url = mcp_url
        self.verbose = verbose
        self.hide_tool_output = hide_tool_output
        self.llm_provider: LLMProvider | None = None
        self.rate_limiter = RateLimitTracker()
        self.mcp_client: MCPClient | None = mcp_client
        # Track if we own the client (created it ourselves) vs external
        self._owns_mcp_client = mcp_client is None
        # Optional callback for real-time log streaming
        self.log_callback = log_callback
        # Additional provider-specific config (e.g., from suite-level override)
        self.provider_config = provider_config or {}
        self.llm_profile = llm_profile or None
        # Callers that already announce test start themselves (the websocket
        # streams its own "🧪 Running test 1/N: name" + "📝 Prompt:" + "⏱️ Timeout:"
        # block) set this True to avoid duplicate header/prompt/provider lines.
        self.quiet_test_announcement = quiet_test_announcement

    def _log(self, message: str, force: bool = False):
        """Log a message to console and optionally via callback."""
        if (self.verbose or force) and not self.log_callback:
            # Only print directly if there's no callback (callback handles display)
            print(message)
        if self.log_callback:
            # Call the callback (might be async, so we handle both)
            import asyncio

            try:
                if asyncio.iscoroutinefunction(self.log_callback):
                    # Schedule async callback
                    loop = asyncio.get_event_loop()
                    if loop.is_running():
                        asyncio.create_task(self.log_callback(message))
                    else:
                        loop.run_until_complete(self.log_callback(message))
                else:
                    self.log_callback(message)
            except RuntimeError:
                # No event loop, skip callback
                pass

    async def initialize(self):
        """Initialize LLM provider and MCP client."""
        if not self.llm_provider:
            if self.llm_profile:
                profile_config = get_llm_profile_config()
                if profile_config.load_error:
                    raise LLMProfileConfigError(
                        f"Invalid LLM profile configuration: {profile_config.load_error}"
                    )
                if load_llm_profile(self.llm_profile) is None:
                    raise LLMProfileNotFoundError(f"LLM profile '{self.llm_profile}' was not found")
            # Get auth config dict from mcp_client if available
            auth = None
            if self.mcp_client and hasattr(self.mcp_client, "auth_config"):
                auth = self.mcp_client.auth_config
            profile_config = resolve_llm_provider_config(
                self.provider,
                self.model,
                self.llm_profile,
            )
            effective_provider_config = {**profile_config, **self.provider_config}
            from ..scrubber import register_secret

            for field_name in ("api_key", "api_token", "api_secret"):
                register_secret(effective_provider_config.get(field_name))
            try:
                self.llm_provider = create_llm_provider(
                    provider=self.provider,
                    model=self.model,
                    mcp_url=self.mcp_url,
                    auth=auth,
                    log_callback=self.log_callback,
                    **effective_provider_config,
                )
                await self.llm_provider.initialize()
            except Exception as exc:
                # Initialization errors can include an upstream response body.
                # Never let an endpoint that echoes credentials leak them into
                # API responses, WebSocket logs, or tracebacks.
                from ..scrubber import scrub_text

                provider_to_close = self.llm_provider
                self.llm_provider = None
                if provider_to_close is not None:
                    try:
                        await provider_to_close.close()
                    except Exception:
                        pass
                raise RuntimeError(scrub_text(str(exc))) from None

        # The assistant/chatbot providers talk to a chatbot endpoint that
        # calls MCP server-side, so they should not eagerly open a local MCP
        # connection during runner initialization. However, setup/teardown
        # hooks still rely on a test MCP client object existing, so always
        # create the client when missing and only skip the eager connection
        # for assistant/chatbot providers.
        if not self.mcp_client:
            self.mcp_client = MCPClient(self.mcp_url)
            if self.provider not in ("assistant", "chatbot"):
                await self.mcp_client.initialize()

    async def _call_llm_with_rate_limiting(
        self, prompt: str, tools: list[dict], timeout: float, max_retries: int = 3, **kwargs
    ):
        """Call LLM with intelligent rate limiting and retry logic."""
        # Skip rate limiting for CLI providers (they use subscription, not API)
        is_cli_provider = self.provider in (
            "claude-sdk",
            "claude-cli",
            "claude-code",
            "codex-cli",
            "codex",
        )

        if is_cli_provider:
            # For CLI providers, just make the call directly
            llm_result = await self.llm_provider.generate_with_tools(
                prompt=prompt, tools=tools, timeout=timeout, **kwargs
            )
            llm_result.wait_time = 0.0
            return llm_result

        # API rate limiting logic below
        # Conservative token estimation - we know cache tokens are ~46K from previous runs
        # Use fixed conservative estimates to avoid 429 errors
        estimated_request_tokens = len(prompt) // 3  # More conservative ratio
        estimated_cache_tokens = 46000  # Fixed based on actual observed cache usage
        estimated_tokens = estimated_request_tokens + estimated_cache_tokens

        if self.verbose:
            print(
                f"  Token estimation: {estimated_request_tokens} request + {estimated_cache_tokens} cache = {estimated_tokens} total"
            )

        total_wait_time = 0.0  # Track wait time separately

        for attempt in range(max_retries):
            try:
                # Check if we need to wait for rate limiting
                wait_time = self.rate_limiter.calculate_wait_time(estimated_tokens)
                if wait_time > 0:
                    if self.verbose:
                        print(
                            f"  Rate limit protection: waiting {wait_time:.1f}s (current usage: {self.rate_limiter.get_current_usage():,} tokens/min)"
                        )
                    await asyncio.sleep(wait_time)
                    total_wait_time += wait_time

                # Make the LLM call
                llm_result = await self.llm_provider.generate_with_tools(
                    prompt=prompt, tools=tools, timeout=timeout, **kwargs
                )

                # Record successful token usage - include cache tokens for rate limiting
                if llm_result.token_usage:
                    # For rate limiting, we need to count all tokens that count toward the rate limit
                    # This includes both charged tokens and cached tokens (even though cached are free)
                    rate_limit_tokens = 0
                    if "total" in llm_result.token_usage:
                        rate_limit_tokens += llm_result.token_usage["total"]
                    if "cache_read" in llm_result.token_usage:
                        rate_limit_tokens += llm_result.token_usage["cache_read"]

                    self.rate_limiter.add_usage(rate_limit_tokens)

                    if self.verbose:
                        charged = llm_result.token_usage.get("total", 0)
                        cached = llm_result.token_usage.get("cache_read", 0)
                        print(
                            f"  Rate limit tracking: {charged} charged + {cached} cached = {rate_limit_tokens} total tokens"
                        )
                else:
                    # Fallback to estimate
                    self.rate_limiter.add_usage(estimated_tokens)

                # Store wait time in the result for duration adjustment
                llm_result.wait_time = total_wait_time

                return llm_result

            except Exception as e:
                error_msg = str(e)
                if self.rate_limiter.is_rate_limit_error(error_msg):
                    if attempt < max_retries - 1:
                        retry_wait_time = 60 + (attempt * 30)  # Progressive backoff: 60s, 90s, 120s
                        if self.verbose:
                            print(
                                f"  Rate limit hit (attempt {attempt + 1}/{max_retries}). Waiting {retry_wait_time}s before retry..."
                            )
                        await asyncio.sleep(retry_wait_time)
                        total_wait_time += retry_wait_time
                        continue
                    else:
                        if self.verbose:
                            print(f"  Rate limit exceeded after {max_retries} attempts")
                        raise
                else:
                    # Non-rate-limit error, don't retry
                    raise

        # Should never reach here
        raise Exception(f"Failed after {max_retries} attempts")

    async def run_test(self, test_case: TestCase) -> TestResult:
        """Run a single test case."""
        if test_case.is_tool_call:
            # Deterministic path: never touches (or initializes) the LLM.
            return await self.run_tool_call_test(test_case)
        start_time = time.time()

        # Track auth metadata
        auth_success = None
        auth_token = None
        auth_error = None
        auth_error_message = None
        auth_flow_steps = []

        try:
            # Ensure initialized
            await self.initialize()

            # If test has auth config, create a temporary MCP client with that auth
            test_mcp_client = self.mcp_client
            if test_case.auth:
                if self.verbose:
                    print(
                        f"  Using test-specific auth configuration: {test_case.auth.get('type', 'unknown')}"
                    )

                # Create a new MCP client with the test's auth config
                test_mcp_client = MCPClient(self.mcp_url, auth=test_case.auth)

                try:
                    # Initialize and capture auth info
                    await test_mcp_client.initialize()

                    # Auth succeeded if we got here
                    auth_success = True

                    # Try to get the token from the client's auth object
                    if test_mcp_client.auth and hasattr(test_mcp_client.auth, "token"):
                        auth_token = test_mcp_client.auth.token

                    # Get auth flow steps from the client's debugger if available
                    # Note: We'd need to modify MCPClient to expose its debugger
                    # For now, we'll infer steps from successful auth
                    auth_type = test_case.auth.get("type", "unknown")
                    if auth_type == "oauth":
                        auth_flow_steps = [
                            "request_prepared",
                            "token_endpoint_called",
                            "response_received",
                            "token_extracted",
                        ]
                    elif auth_type == "jwt":
                        auth_flow_steps = [
                            "request_prepared",
                            "jwt_endpoint_called",
                            "response_received",
                            "token_extracted",
                        ]
                    elif auth_type == "bearer":
                        auth_flow_steps = ["token_validated"]

                except Exception as auth_exc:
                    auth_success = False
                    auth_error = str(auth_exc)
                    auth_error_message = str(auth_exc)
                    if self.verbose:
                        print(f"  Authentication failed: {auth_error}")

            # Run setup hooks against the resolved MCP client (after auth)
            if test_case.setup:
                for setup_call in test_case.setup:
                    tool_name = setup_call.get("tool", "")
                    tool_args = setup_call.get("args", {})
                    if tool_name and test_mcp_client:
                        mcp_call = MCPToolCall(name=tool_name, arguments=tool_args)
                        await test_mcp_client.call_tool(mcp_call)
                        if self.verbose:
                            self._log(f"  Setup: {tool_name}({tool_args})")

            # Get available MCP tools.
            #
            # The assistant/chatbot providers have their own server-side tool
            # registry — we don't list tools locally and we don't pass any
            # tool schema to the provider (the chatbot endpoint already knows
            # what it can call). For other providers we do the usual MCP
            # discovery + filtering.
            if self.provider in ("assistant", "chatbot"):
                formatted_tools = []
            else:
                mcp_tools = await test_mcp_client.list_tools()

                # Apply tool filtering (include_tools / exclude_tools)
                if test_case.include_tools:
                    include_set = {t.lower() for t in test_case.include_tools}
                    mcp_tools = [t for t in mcp_tools if t.name.lower() in include_set]
                if test_case.exclude_tools:
                    exclude_set = {t.lower() for t in test_case.exclude_tools}
                    mcp_tools = [t for t in mcp_tools if t.name.lower() not in exclude_set]

                # Format tools for LLM
                formatted_tools = [
                    {
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.input_schema,
                        },
                    }
                    for tool in mcp_tools
                ]

            # Always notify callback of test start (for spinner updates) —
            # callers like the streaming websocket set quiet_test_announcement
            # to suppress this duplicate header (they emit their own richer
            # "🧪 Running test 1/N: name" + Prompt + Timeout block).
            if not self.quiet_test_announcement:
                self._log(f"Running test: {test_case.name}")
                if self.verbose:
                    self._log(f"Prompt: {test_case.prompt}")
                    self._log(f"Provider: {self.provider}, Model: {self.model}")
                    if self.provider in ("assistant", "chatbot"):
                        # AssistantProvider uses a chatbot completions endpoint;
                        # tool discovery happens server-side so local counts are meaningless.
                        endpoint = getattr(self.llm_provider, "completions_url", None) or (
                            getattr(self.llm_provider, "base_url", "")
                            + getattr(self.llm_provider, "completions_path", "")
                        )
                        if endpoint:
                            self._log(f"Chatbot API: {endpoint}")
                        self._log("(Tools provided server-side by chatbot backend)")
                    else:
                        self._log(f"Available tools: {len(formatted_tools)}")
                        self._log(f"MCP URL: {self.mcp_url}")

            # Determine timeout - CLI providers need more time
            # Use at least 120s for claude-cli and codex-cli
            effective_timeout = test_case.timeout
            if self.provider in ("claude-sdk", "claude-cli", "claude-code", "codex-cli", "codex"):
                effective_timeout = max(test_case.timeout, 120.0)
                if self.verbose and effective_timeout > test_case.timeout:
                    self._log(f"  Using extended timeout {effective_timeout}s for CLI provider")

            # Build messages with optional system prompt
            llm_kwargs: dict[str, Any] = {}
            if test_case.system_prompt:
                llm_kwargs["messages"] = [{"role": "system", "content": test_case.system_prompt}]

            # Get LLM response with tool calls (with rate limiting)
            llm_result = await self._call_llm_with_rate_limiting(
                prompt=test_case.prompt,
                tools=formatted_tools,
                timeout=effective_timeout,
                **llm_kwargs,
            )

            # Notify callback of tool calls (for spinner updates even when not verbose)
            if llm_result.tool_calls:
                for tc in llm_result.tool_calls:
                    self._log(f"  Tool call: {tc.get('name', 'unknown')}")

            # Show detailed tool call args in verbose mode
            if self.verbose and not self.hide_tool_output and llm_result.tool_calls:
                self._log(f"  LLM requested {len(llm_result.tool_calls)} tool call(s):")
                for i, tool_call in enumerate(llm_result.tool_calls, 1):
                    name = tool_call.get("name", "unknown")
                    args = tool_call.get("arguments", {})
                    # Pretty print arguments as JSON
                    if args:
                        args_json = json.dumps(args, indent=6)
                        self._log(f"    {i}. {name}(")
                        self._log(f"      {args_json}")
                        self._log("    )")
                    else:
                        self._log(f"    {i}. {name}()")

            # Execute tool calls if any (skip if already executed by provider like Claude CLI)
            tool_results = []
            if llm_result.tool_results:
                # Use pre-executed results from providers like Claude CLI
                tool_results = llm_result.tool_results
                if self.verbose and not self.hide_tool_output:
                    self._log(
                        f"  Using {len(tool_results)} pre-executed tool results from provider"
                    )
            elif llm_result.tool_calls:
                if self.verbose and not self.hide_tool_output:
                    self._log("  Executing tool calls...")
                for tool_call in llm_result.tool_calls:
                    mcp_tool_call = MCPToolCall(
                        name=tool_call["name"], arguments=tool_call.get("arguments", {})
                    )
                    result = await test_mcp_client.call_tool(mcp_tool_call)
                    tool_results.append(result)

            # Prepare context for evaluators (include auth metadata)
            context = {
                "prompt": test_case.prompt,
                "response": llm_result.response,
                "tool_calls": llm_result.tool_calls,
                "tool_results": tool_results,
                "mcp_client": test_mcp_client,
                "metadata": {
                    "duration_seconds": time.time() - start_time,
                    "model": self.model,
                    "total_tokens": llm_result.token_usage.get("total", 0)
                    if llm_result.token_usage
                    else 0,
                    "cost": llm_result.cost,
                    "auth_success": auth_success,
                    "auth_token": auth_token,
                    "auth_error": auth_error,
                    "auth_error_message": auth_error_message,
                    "auth_flow_steps": auth_flow_steps,
                },
            }

            # Run evaluators
            self._log("  Evaluating results...")
            evaluations = []
            all_passed = True
            total_score = 0.0

            for eval_config in test_case.evaluators:
                evaluator = self._create_evaluator(eval_config)
                eval_result = await evaluator.aevaluate(context)

                evaluations.append(
                    {
                        "evaluator": evaluator.name,
                        "passed": eval_result.passed,
                        "score": eval_result.score,
                        "reason": eval_result.reason,
                        "details": eval_result.details,
                    }
                )

                if self.verbose:
                    status = "PASS" if eval_result.passed else "FAIL"
                    self._log(
                        f"  Evaluator {evaluator.name}: {status} (score: {eval_result.score:.2f})"
                    )
                    self._log(f"    Reason: {eval_result.reason}")
                    if eval_result.details:
                        self._log(f"    Details: {eval_result.details}")

                if not eval_result.passed:
                    all_passed = False
                total_score += eval_result.score

            if self.verbose and not self.hide_tool_output:
                # Display LLM response
                self._log("  LLM Response:")
                response_lines = llm_result.response.split("\n")
                for line in response_lines:
                    self._log(f"    {line}")

                # Display tool calls if any
                if llm_result.tool_calls:
                    self._log(f"  Tool Calls: {len(llm_result.tool_calls)}")
                    for i, tool_call in enumerate(llm_result.tool_calls, 1):
                        self._log(
                            f"    {i}. {tool_call.get('name', 'unknown')}({tool_call.get('arguments', {})})"
                        )

                # Display token usage and cost information
                tokens = llm_result.token_usage
                if tokens:
                    self._log("  Token Usage:")
                    if "prompt" in tokens:
                        self._log(f"    Input: {tokens['prompt']} tokens")
                    if "completion" in tokens:
                        self._log(f"    Output: {tokens['completion']} tokens")
                    if tokens.get("cache_creation", 0) > 0:
                        self._log(f"    Cache Creation: {tokens['cache_creation']} tokens")
                    if tokens.get("cache_read", 0) > 0:
                        self._log(f"    Cache Read: {tokens['cache_read']} tokens (FREE!)")
                    if "total" in tokens:
                        self._log(f"    Total: {tokens['total']} tokens")

                if llm_result.cost > 0:
                    self._log(f"  Cost: ${llm_result.cost:.4f}")

            avg_score = total_score / len(test_case.evaluators) if test_case.evaluators else 0.0

            # Apply the false-positive tool-call penalty here (single source of
            # truth in testmcpy.scoring) so the live/console score matches what
            # storage persists — historically the penalty was only applied at
            # save time, so the in-memory score diverged from the report.
            score_breakdown = compute_score_breakdown(
                base_score=avg_score,
                evaluations=evaluations,
                tool_uses=llm_result.tool_calls,
            )
            final_score = score_breakdown["final_score"]

            # Calculate actual execution duration (excluding wait times)
            total_duration = time.time() - start_time
            wait_time = getattr(llm_result, "wait_time", 0.0)
            actual_duration = max(0.0, total_duration - wait_time)  # Ensure non-negative

            if self.verbose and wait_time > 0:
                self._log(
                    f"  Timing: {actual_duration:.2f}s execution + {wait_time:.2f}s wait = {total_duration:.2f}s total"
                )

            # Create detailed reason message
            if all_passed:
                reason = "All evaluators passed"
            else:
                failed_evals = [e for e in evaluations if not e["passed"]]
                failed_names = [e["evaluator"] for e in failed_evals]
                if len(failed_evals) == 1:
                    reason = f"Failed: {failed_names[0]}"
                else:
                    reason = f"Failed: {', '.join(failed_names)}"

            return TestResult(
                test_name=test_case.name,
                passed=all_passed,
                score=final_score,
                base_score=avg_score,
                score_breakdown=score_breakdown,
                duration=actual_duration,
                reason=reason,
                tool_calls=llm_result.tool_calls,
                tool_results=tool_results,
                response=llm_result.response,
                evaluations=evaluations,
                cost=llm_result.cost,
                token_usage=llm_result.token_usage,
                auth_success=auth_success,
                auth_token=auth_token,
                auth_error=auth_error,
                auth_error_message=auth_error_message,
                auth_flow_steps=auth_flow_steps,
                logs=llm_result.logs if hasattr(llm_result, "logs") else [],
            )

        except Exception as e:
            # Calculate duration excluding any wait times even for failed tests
            total_duration = time.time() - start_time
            # Try to get wait time from any partial LLM result, default to 0
            wait_time = 0.0
            logs = []
            if "llm_result" in locals():
                if hasattr(llm_result, "wait_time"):
                    wait_time = llm_result.wait_time
                if hasattr(llm_result, "logs"):
                    logs = llm_result.logs
            actual_duration = max(0.0, total_duration - wait_time)

            return TestResult(
                test_name=test_case.name,
                passed=False,
                score=0.0,
                duration=actual_duration,
                reason=f"Test failed with error: {str(e)}",
                error=str(e),
                auth_success=auth_success,
                auth_token=auth_token,
                auth_error=auth_error,
                auth_error_message=auth_error_message,
                auth_flow_steps=auth_flow_steps,
                logs=logs,
            )

        finally:
            # Run teardown hooks against the same client used for the test
            teardown_client = test_mcp_client if "test_mcp_client" in locals() else self.mcp_client
            if test_case.teardown and teardown_client:
                for teardown_call in test_case.teardown:
                    tool_name = teardown_call.get("tool", "")
                    tool_args = teardown_call.get("args", {})
                    if tool_name:
                        try:
                            mcp_call = MCPToolCall(name=tool_name, arguments=tool_args)
                            await teardown_client.call_tool(mcp_call)
                            if self.verbose:
                                self._log(f"  Teardown: {tool_name}({tool_args})")
                        except Exception as teardown_err:
                            if self.verbose:
                                self._log(f"  Teardown failed: {tool_name}: {teardown_err}")

            # Clean up test-specific MCP client if one was created
            if (
                test_case.auth
                and "test_mcp_client" in locals()
                and test_mcp_client != self.mcp_client
            ):
                try:
                    await test_mcp_client.close()
                except Exception:
                    pass  # Ignore cleanup errors

    async def _ensure_mcp_client(self) -> MCPClient:
        """MCP client for tests that need no LLM; never creates a provider."""
        if not self.mcp_client:
            client = MCPClient(self.mcp_url)
            await client.initialize()
            self.mcp_client = client
        return self.mcp_client

    async def run_tool_call_test(self, test_case: TestCase) -> TestResult:
        """Run a deterministic direct tool-contract test (zero LLM calls).

        Calls exactly one advertised tool with the declared arguments and
        evaluates the declarative ``expect`` assertions. Classifies the
        outcome as PASS / FAIL / BLOCKED / ERROR (see
        :mod:`testmcpy.evals.tool_contract`). Never initializes the LLM.
        """
        spec = test_case.tool_call
        assert spec is not None
        start = time.monotonic()
        owned_client: MCPClient | None = None
        if not self.quiet_test_announcement:
            self._log(f"  Direct tool call: {spec.describe()}")
        try:
            try:
                if test_case.auth:
                    owned_client = MCPClient(self.mcp_url, auth=test_case.auth)
                    await asyncio.wait_for(owned_client.initialize(), timeout=spec.timeout)
                    client = owned_client
                else:
                    client = await asyncio.wait_for(self._ensure_mcp_client(), timeout=spec.timeout)
            except (asyncio.TimeoutError, TimeoutError):
                outcome = connection_outcome(
                    spec,
                    TimeoutError(f"connect timed out after {spec.timeout:g}s"),
                    int((time.monotonic() - start) * 1000),
                )
            except Exception as exc:  # noqa: BLE001 - classified into BLOCKED/ERROR
                outcome = connection_outcome(spec, exc, int((time.monotonic() - start) * 1000))
            else:
                outcome = await run_tool_contract(client, spec)
        finally:
            if owned_client is not None:
                try:
                    await owned_client.close()
                except Exception:
                    pass

        for check in outcome.checks:
            self._log(f"  [{check.status}] {check.id}: {check.message}")
        evaluations = [check.to_evaluation() for check in outcome.checks]
        score = sum(e["score"] for e in evaluations) / len(evaluations) if evaluations else 0.0
        status = outcome.status
        tool_calls: list[dict[str, Any]] = []
        tool_results: list[dict[str, Any]] = []
        if outcome.tool_calls_made:
            tool_calls.append({"name": spec.tool, "arguments": spec.arguments})
            tool_results.append(
                {
                    "tool_call_id": "tool_contract",
                    "tool_name": spec.tool,
                    "content": outcome.stored_result,
                    "is_error": outcome.tool_error is not None,
                    "error_message": outcome.tool_error,
                }
            )
        return TestResult(
            test_name=test_case.name,
            passed=status == "PASS",
            score=score,
            duration=time.monotonic() - start,
            reason=outcome.reason,
            prompt="",
            tool_calls=tool_calls,
            tool_results=tool_results,
            response="",
            evaluations=evaluations,
            cost=0.0,
            token_usage={"prompt": 0, "completion": 0, "total": 0},
            error=outcome.reason if status in ("ERROR", "BLOCKED") else None,
            status=status,
            contract=outcome.to_dict(),
        )

    async def run_auth_only_test(self, test_case: TestCase) -> TestResult:
        """Run an auth-only test that skips the LLM call.

        Tests authentication flows directly without requiring an LLM provider.
        Creates a temporary MCP client with the test's auth config, performs
        the auth flow, and runs evaluators against the auth metadata.
        """
        start_time = time.time()
        auth_success = None
        auth_token = None
        auth_error = None
        auth_error_message = None
        auth_flow_steps = []
        test_mcp_client = None

        try:
            if self.verbose:
                auth_type = test_case.auth.get("type", "unknown")
                self._log(f"  Auth-only test: {auth_type} flow")

            # Create a temporary MCP client with the test's auth config
            test_mcp_client = MCPClient(self.mcp_url, auth=test_case.auth)

            try:
                await test_mcp_client.initialize()
                auth_success = True

                # Try to get the token from the client's auth object
                if test_mcp_client.auth and hasattr(test_mcp_client.auth, "token"):
                    auth_token = test_mcp_client.auth.token

                # Infer auth flow steps from successful auth
                auth_type = test_case.auth.get("type", "unknown")
                if auth_type == "oauth":
                    auth_flow_steps = [
                        "request_prepared",
                        "token_endpoint_called",
                        "response_received",
                        "token_extracted",
                    ]
                elif auth_type == "jwt":
                    auth_flow_steps = [
                        "request_prepared",
                        "jwt_endpoint_called",
                        "response_received",
                        "token_extracted",
                    ]
                elif auth_type == "bearer":
                    auth_flow_steps = ["token_validated"]

                if self.verbose:
                    self._log(
                        f"  Authentication succeeded (token length: {len(auth_token) if auth_token else 0})"
                    )

            except Exception as auth_exc:
                auth_success = False
                auth_error = str(auth_exc)
                auth_error_message = str(auth_exc)
                if self.verbose:
                    self._log(f"  Authentication failed: {auth_error}")

            # Build evaluator context with auth metadata
            context = {
                "prompt": test_case.prompt,
                "response": "",
                "tool_calls": [],
                "tool_results": [],
                "mcp_client": test_mcp_client,
                "metadata": {
                    "duration_seconds": time.time() - start_time,
                    "model": self.model,
                    "total_tokens": 0,
                    "cost": 0.0,
                    "auth_success": auth_success,
                    "auth_token": auth_token,
                    "auth_error": auth_error,
                    "auth_error_message": auth_error_message,
                    "auth_flow_steps": auth_flow_steps,
                    "mcp_url": self.mcp_url,
                },
            }

            # Run evaluators
            evaluations = []
            all_passed = True
            total_score = 0.0

            for eval_config in test_case.evaluators:
                evaluator = self._create_evaluator(eval_config)
                eval_result = await evaluator.aevaluate(context)

                evaluations.append(
                    {
                        "evaluator": evaluator.name,
                        "passed": eval_result.passed,
                        "score": eval_result.score,
                        "reason": eval_result.reason,
                        "details": eval_result.details,
                    }
                )

                if self.verbose:
                    status = "PASS" if eval_result.passed else "FAIL"
                    self._log(
                        f"  Evaluator {evaluator.name}: {status} (score: {eval_result.score:.2f})"
                    )
                    self._log(f"    Reason: {eval_result.reason}")
                    if eval_result.details:
                        self._log(f"    Details: {eval_result.details}")

                if not eval_result.passed:
                    all_passed = False
                total_score += eval_result.score

            avg_score = total_score / len(test_case.evaluators) if test_case.evaluators else 0.0
            duration = time.time() - start_time

            if all_passed:
                reason = "All evaluators passed"
            else:
                failed_evals = [e for e in evaluations if not e["passed"]]
                failed_names = [e["evaluator"] for e in failed_evals]
                if len(failed_evals) == 1:
                    reason = f"Failed: {failed_names[0]}"
                else:
                    reason = f"Failed: {', '.join(failed_names)}"

            return TestResult(
                test_name=test_case.name,
                passed=all_passed,
                score=avg_score,
                duration=duration,
                reason=reason,
                tool_calls=[],
                tool_results=[],
                response="",
                evaluations=evaluations,
                cost=0.0,
                token_usage={},
                auth_success=auth_success,
                auth_token=auth_token,
                auth_error=auth_error,
                auth_error_message=auth_error_message,
                auth_flow_steps=auth_flow_steps,
                logs=[],
            )

        except Exception as e:
            duration = time.time() - start_time
            return TestResult(
                test_name=test_case.name,
                passed=False,
                score=0.0,
                duration=duration,
                reason=f"Auth-only test failed with error: {str(e)}",
                error=str(e),
                auth_success=auth_success,
                auth_token=auth_token,
                auth_error=auth_error,
                auth_error_message=auth_error_message,
                auth_flow_steps=auth_flow_steps,
                logs=[],
            )

        finally:
            if test_mcp_client:
                try:
                    await test_mcp_client.close()
                except Exception:
                    pass

    async def run_multi_turn_test(self, test_case: TestCase) -> TestResult:
        """Run a multi-turn test with sequential steps sharing context."""
        if not test_case.is_multi_turn:
            return await self.run_test(test_case)

        start_time = time.time()
        step_results: list[StepResult] = []
        all_tool_calls: list[dict] = []
        all_tool_results: list[dict] = []
        all_evaluations: list[dict] = []
        conversation_history: list[dict] = []  # Maintains context
        total_cost = 0.0
        total_tokens = {"prompt": 0, "completion": 0, "total": 0}

        try:
            await self.initialize()

            # Get MCP tools once. Assistant/chatbot providers have their own
            # server-side tool registry — skip local MCP discovery for them.
            if self.provider in ("assistant", "chatbot") or not self.mcp_client:
                formatted_tools = []
            else:
                mcp_tools = await self.mcp_client.list_tools()
                formatted_tools = [
                    {
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.input_schema,
                        },
                    }
                    for tool in mcp_tools
                ]

            overall_passed = True

            for step_idx, step in enumerate(test_case.steps):
                step_start = time.time()
                step_name = step.name or f"step_{step_idx + 1}"

                if self.verbose:
                    print(f"  Step {step_idx + 1}/{len(test_case.steps)}: {step.prompt[:50]}...")

                # Determine timeout - CLI providers need more time
                effective_timeout = step.timeout
                if self.provider in (
                    "claude-sdk",
                    "claude-cli",
                    "claude-code",
                    "codex-cli",
                    "codex",
                ):
                    effective_timeout = max(step.timeout, 120.0)

                # Build messages — inject system prompt on first step
                step_messages = list(conversation_history) if conversation_history else []
                if test_case.system_prompt and step_idx == 0 and not step_messages:
                    step_messages.insert(0, {"role": "system", "content": test_case.system_prompt})

                # Call LLM with conversation history
                llm_result = await self._call_llm_with_rate_limiting(
                    prompt=step.prompt,
                    tools=formatted_tools,
                    timeout=effective_timeout,
                    messages=step_messages if step_messages else None,
                )

                # Execute tool calls (skip if already executed by provider like Claude CLI)
                tool_results = []
                if llm_result.tool_results:
                    # Use pre-executed results from providers like Claude CLI
                    tool_results = llm_result.tool_results
                elif llm_result.tool_calls:
                    for tool_call in llm_result.tool_calls:
                        mcp_tool_call = MCPToolCall(
                            name=tool_call["name"],
                            arguments=tool_call.get("arguments", {}),
                        )
                        result = await self.mcp_client.call_tool(mcp_tool_call)
                        tool_results.append(result)

                # Update conversation history
                conversation_history.append({"role": "user", "content": step.prompt})
                if llm_result.response:
                    conversation_history.append(
                        {"role": "assistant", "content": llm_result.response}
                    )

                # Run evaluators for this step
                step_evaluations = []
                step_passed = True

                if step.evaluators:
                    from testmcpy.evals.base_evaluators import create_evaluator

                    context = {
                        "prompt": step.prompt,
                        "response": llm_result.response,
                        "tool_calls": llm_result.tool_calls,
                        "tool_results": tool_results,
                        "mcp_client": self.mcp_client,
                        "conversation_history": conversation_history,
                        "step_index": step_idx,
                    }

                    for eval_config in step.evaluators:
                        eval_name = eval_config.get("name") or eval_config.get("type")
                        eval_args = eval_config.get("args", {})
                        try:
                            evaluator = create_evaluator(eval_name, **eval_args)
                            eval_result = await evaluator.aevaluate(context)
                            step_evaluations.append(
                                {
                                    "evaluator": eval_name,
                                    "passed": eval_result.passed,
                                    "score": eval_result.score,
                                    "reason": eval_result.reason,
                                }
                            )
                            if not eval_result.passed:
                                step_passed = False
                        except Exception as e:
                            step_evaluations.append(
                                {
                                    "evaluator": eval_name,
                                    "passed": False,
                                    "score": 0.0,
                                    "reason": f"Evaluator error: {str(e)}",
                                }
                            )
                            step_passed = False

                # Track overall results
                if not step_passed:
                    overall_passed = False

                all_tool_calls.extend(llm_result.tool_calls)
                all_tool_results.extend(
                    [r.to_dict() if hasattr(r, "to_dict") else str(r) for r in tool_results]
                )
                all_evaluations.extend(step_evaluations)
                total_cost += llm_result.cost
                if llm_result.token_usage:
                    for k in total_tokens:
                        total_tokens[k] += llm_result.token_usage.get(k, 0)

                step_results.append(
                    StepResult(
                        step_index=step_idx,
                        step_name=step_name,
                        prompt=step.prompt,
                        passed=step_passed,
                        response=llm_result.response,
                        tool_calls=llm_result.tool_calls,
                        evaluations=step_evaluations,
                        duration=time.time() - step_start,
                    )
                )

            # Calculate overall score
            total_evals = len(all_evaluations) if all_evaluations else 1
            passed_evals = sum(1 for e in all_evaluations if e.get("passed"))
            score = passed_evals / total_evals

            return TestResult(
                test_name=test_case.name,
                passed=overall_passed,
                score=score,
                duration=time.time() - start_time,
                reason=f"Multi-turn: {len(step_results)} steps, {passed_evals}/{total_evals} evaluations passed",
                tool_calls=all_tool_calls,
                tool_results=all_tool_results,
                response=step_results[-1].response if step_results else None,
                evaluations=all_evaluations,
                cost=total_cost,
                token_usage=total_tokens,
                step_results=step_results,
            )

        except Exception as e:
            return TestResult(
                test_name=test_case.name,
                passed=False,
                score=0.0,
                duration=time.time() - start_time,
                error=str(e),
                reason=f"Multi-turn test failed: {str(e)}",
                step_results=step_results,
            )

    async def run_load_test(self, test_case: TestCase) -> TestResult:
        """Run a load/burst test: execute the same test N times with M concurrent workers."""
        if not test_case.is_load_test:
            return await self.run_test(test_case)

        start_time = time.time()
        load_config = test_case.load_test
        workers = load_config.get("workers", 1)
        requests = load_config.get("requests", 1)
        timeout = load_config.get("timeout", 120.0)

        self._log(f"Load test: {requests} requests with {workers} concurrent workers", force=True)

        try:
            await self.initialize()

            semaphore = asyncio.Semaphore(workers)
            individual_results: list[dict[str, Any]] = []

            # Clone test case without evaluators for per-request runs
            # Aggregate evaluators (success_rate_above, latency_percentile) need
            # the full load_test_results context, so run them only once at the end
            from dataclasses import replace

            per_request_case = replace(test_case, evaluators=[], load_test=None)

            async def _run_single(request_idx: int) -> dict[str, Any]:
                async with semaphore:
                    req_start = time.time()
                    try:
                        result = await self.run_test(per_request_case)
                        duration = time.time() - req_start
                        return {
                            "request_idx": request_idx,
                            "success": not result.error,
                            "duration": duration,
                            "response": result.response,
                            "error": result.error,
                            "score": result.score,
                            "tool_calls": result.tool_calls,
                        }
                    except (RuntimeError, ValueError, OSError, asyncio.TimeoutError) as e:
                        duration = time.time() - req_start
                        return {
                            "request_idx": request_idx,
                            "success": False,
                            "duration": duration,
                            "response": None,
                            "error": str(e),
                            "score": 0.0,
                            "tool_calls": [],
                        }

            # Launch all requests concurrently (semaphore limits concurrency)
            tasks = [_run_single(i) for i in range(requests)]
            individual_results = await asyncio.wait_for(
                asyncio.gather(*tasks, return_exceptions=True),
                timeout=timeout,
            )
            # Filter out exceptions from gather results
            filtered_results = []
            for idx, r in enumerate(individual_results):
                if isinstance(r, BaseException):
                    filtered_results.append(
                        {
                            "request_idx": idx,
                            "success": False,
                            "duration": time.time() - start_time,
                            "response": None,
                            "error": str(r),
                            "score": 0.0,
                            "tool_calls": [],
                        }
                    )
                else:
                    filtered_results.append(r)
            individual_results = filtered_results

            total_duration = time.time() - start_time
            successes = sum(1 for r in individual_results if r.get("success", False))
            durations = [r.get("duration", 0) for r in individual_results]
            avg_duration = sum(durations) / len(durations) if durations else 0

            self._log(
                f"Load test complete: {successes}/{requests} succeeded, "
                f"avg duration {avg_duration:.1f}s, total {total_duration:.1f}s",
                force=True,
            )

            # Build context with load_test_results for aggregate evaluators
            context = {
                "prompt": test_case.prompt,
                "response": f"Load test: {successes}/{requests} succeeded",
                "tool_calls": [],
                "tool_results": [],
                "mcp_client": self.mcp_client,
                "load_test_results": individual_results,
                "metadata": {
                    "duration_seconds": total_duration,
                    "model": self.model,
                    "load_test": {
                        "workers": workers,
                        "requests": requests,
                        "successes": successes,
                        "avg_duration": avg_duration,
                    },
                },
            }

            # Run evaluators
            evaluations = []
            all_passed = True
            total_score = 0.0

            for eval_config in test_case.evaluators:
                evaluator = self._create_evaluator(eval_config)
                eval_result = await evaluator.aevaluate(context)

                evaluations.append(
                    {
                        "evaluator": evaluator.name,
                        "passed": eval_result.passed,
                        "score": eval_result.score,
                        "reason": eval_result.reason,
                        "details": eval_result.details,
                    }
                )

                if self.verbose:
                    status = "PASS" if eval_result.passed else "FAIL"
                    self._log(
                        f"  Evaluator {evaluator.name}: {status} (score: {eval_result.score:.2f})"
                    )

                if not eval_result.passed:
                    all_passed = False
                total_score += eval_result.score

            avg_score = total_score / len(test_case.evaluators) if test_case.evaluators else 0.0

            return TestResult(
                test_name=test_case.name,
                passed=all_passed,
                score=avg_score,
                duration=total_duration,
                reason=f"Load test: {successes}/{requests} succeeded, {len(evaluations)} evaluators run",
                evaluations=evaluations,
                response=json.dumps(
                    {
                        "load_test_summary": {
                            "workers": workers,
                            "requests": requests,
                            "successes": successes,
                            "failures": requests - successes,
                            "avg_duration": round(avg_duration, 2),
                            "total_duration": round(total_duration, 2),
                        }
                    }
                ),
            )

        except asyncio.TimeoutError:
            return TestResult(
                test_name=test_case.name,
                passed=False,
                score=0.0,
                duration=time.time() - start_time,
                error=f"Load test timed out after {timeout}s",
                reason=f"Load test timed out after {timeout}s",
            )
        except (RuntimeError, ValueError, OSError, KeyError, TypeError) as e:
            return TestResult(
                test_name=test_case.name,
                passed=False,
                score=0.0,
                duration=time.time() - start_time,
                error=str(e),
                reason=f"Load test failed: {str(e)}",
            )

    async def run_tests(self, test_cases: list[TestCase]) -> list[TestResult]:
        """Run multiple test cases."""
        results = []

        try:
            if any(tc.requires_llm for tc in test_cases):
                await self.initialize()

            for i, test_case in enumerate(test_cases):
                # Try the test with retry logic for rate limit failures
                result = await self._run_test_with_retry(test_case)
                results.append(result)

                if self.verbose:
                    print(
                        f"Test {test_case.name}: {'PASS' if result.passed else 'FAIL'} (score: {result.score:.2f})"
                    )

                # Add minimum delay between tests to prevent rate limiting bursts
                # Skip delay for CLI providers (they use subscription, not API rate limits)
                if i < len(test_cases) - 1:  # Don't wait after the last test
                    if not test_case.requires_llm and not test_cases[i + 1].requires_llm:
                        continue  # no model involved, no rate limit to respect
                    if self.provider in (
                        "claude-sdk",
                        "claude-cli",
                        "claude-code",
                        "codex-cli",
                        "codex",
                    ):
                        min_delay = 1  # Minimal delay for CLI providers
                    else:
                        min_delay = 15  # 15 seconds for API providers
                    if self.verbose and min_delay > 1:
                        print(
                            f"  Waiting {min_delay}s before next test to prevent rate limiting..."
                        )
                    await asyncio.sleep(min_delay)

        finally:
            await self.cleanup()

        return results

    # Safety margin added to each test's per-call timeout to compute the
    # wall-clock budget. Covers auth + conversation create + tool execution
    # + evaluator runtime. Class-level so tests can shorten it.
    WALL_CLOCK_SLACK_SECONDS: float = 60.0

    async def _run_test_with_retry(
        self, test_case: TestCase, max_test_retries: int = 2
    ) -> TestResult:
        """Run a test with retry logic for rate limit failures.

        Each test is wrapped in a wall-clock timeout so it can never hang
        the runner indefinitely. The wall-clock timeout is the test's
        declared ``timeout`` plus :attr:`WALL_CLOCK_SLACK_SECONDS` to
        absorb provider-side overhead (auth, conversation creation,
        evaluators); for CLI providers we also bump it up like
        :meth:`run_test` does for the inner LLM call.

        Without this, providers that stream events (e.g. the assistant
        chatbot endpoint) can keep the test alive forever — the per-event
        httpx timeout resets on every received chunk, so a chatbot stuck
        in an infinite tool-call retry loop keeps streaming until the
        runner is killed externally.
        """
        # Compute the wall-clock budget once per test (used across retries).
        cli_providers = ("claude-sdk", "claude-cli", "claude-code", "codex-cli", "codex")
        per_call_timeout = test_case.timeout
        if self.provider in cli_providers:
            per_call_timeout = max(per_call_timeout, 120.0)
        wall_clock_timeout = per_call_timeout + self.WALL_CLOCK_SLACK_SECONDS

        if test_case.is_tool_call:
            # Bounded by its own budget; never retried (a retry would hide a
            # flaky server and make the call count unpredictable).
            return await self.run_tool_call_test(test_case)

        async def _dispatch() -> TestResult:
            if test_case.is_auth_only:
                return await self.run_auth_only_test(test_case)
            if test_case.is_load_test:
                return await self.run_load_test(test_case)
            if test_case.is_multi_turn:
                return await self.run_multi_turn_test(test_case)
            return await self.run_test(test_case)

        for attempt in range(max_test_retries + 1):
            try:
                result = await asyncio.wait_for(_dispatch(), timeout=wall_clock_timeout)
            except asyncio.TimeoutError:
                if self.verbose:
                    self._log(
                        f"  Test wall-clock timeout after {wall_clock_timeout:.1f}s — "
                        "the provider was streaming or retrying without making progress"
                    )
                result = TestResult(
                    test_name=test_case.name,
                    passed=False,
                    score=0.0,
                    duration=wall_clock_timeout,
                    response=(
                        f"Error: test wall-clock timeout after {wall_clock_timeout:.1f}s. "
                        "The provider did not return a final result in time. This is a "
                        "hard cap independent of the per-call timeout, used to break out "
                        "of provider-side retry loops or stuck SSE streams."
                    ),
                    reason="wall-clock timeout",
                    error="wall-clock timeout",
                )

            # Check if this was a rate limit failure
            is_rate_limit_failure = (
                not result.passed
                and result.error
                and self.rate_limiter.is_rate_limit_error(result.error)
            )

            # Also check if the response contains rate limit error
            is_rate_limit_response = (
                not result.passed
                and result.response
                and ("rate_limit" in result.response.lower() or "429" in result.response)
            )

            if (is_rate_limit_failure or is_rate_limit_response) and attempt < max_test_retries:
                retry_wait = 120 + (attempt * 60)  # 120s, 180s, etc.
                if self.verbose:
                    print(
                        f"  Test failed due to rate limiting (attempt {attempt + 1}/{max_test_retries + 1})"
                    )
                    print(f"  Waiting {retry_wait}s before retrying test...")
                await asyncio.sleep(retry_wait)
                continue
            else:
                # Attach the original prompt so the /reports detail view can
                # show it without re-parsing the YAML (which may have moved
                # or been edited by the time the user opens the report).
                # SC-108367 #2.
                if result.prompt is None:
                    result.prompt = test_case.prompt
                # Test passed or non-rate-limit failure or out of retries
                return result

        # Same prompt attachment on the exhausted-retries fall-through path.
        if result.prompt is None:
            result.prompt = test_case.prompt
        return result

    def _create_evaluator(self, eval_config: dict[str, Any]) -> BaseEvaluator:
        """Create evaluator from configuration."""
        if isinstance(eval_config, str):
            # Simple evaluator name
            return create_evaluator(eval_config)

        # Evaluator with configuration
        name = eval_config.get("name")
        args = eval_config.get("args", {})
        return create_evaluator(name, **args)

    async def cleanup(self):
        """Clean up resources."""
        if self.llm_provider:
            await self.llm_provider.close()
        # Only close MCP client if we created it (not externally provided)
        if self.mcp_client and self._owns_mcp_client:
            await self.mcp_client.close()


# Batch test runner for running multiple test suites


class BatchTestRunner:
    """Run multiple test suites with different models."""

    def __init__(self, mcp_url: str | None = None):
        self.mcp_url = mcp_url
        self.results: dict[str, list[TestResult]] = {}

    async def run_suite_with_models(
        self, test_cases: list[TestCase], models: list[dict[str, str]]
    ) -> dict[str, list[TestResult]]:
        """
        Run test suite with multiple models.

        Args:
            test_cases: List of test cases to run
            models: List of dicts with 'provider' and 'model' keys

        Returns:
            Dictionary mapping model names to test results
        """
        for model_config in models:
            provider = model_config["provider"]
            model = model_config["model"]
            model_key = f"{provider}:{model}"

            print(f"\nRunning tests with {model_key}")

            runner = TestRunner(model=model, provider=provider, mcp_url=self.mcp_url)

            results = await runner.run_tests(test_cases)
            self.results[model_key] = results

        return self.results

    def generate_comparison_report(self) -> dict[str, Any]:
        """Generate comparison report across all models."""
        report = {
            "models": list(self.results.keys()),
            "test_count": len(next(iter(self.results.values()))) if self.results else 0,
            "model_summaries": {},
            "test_comparisons": {},
        }

        # Generate per-model summaries
        for model, results in self.results.items():
            passed = sum(1 for r in results if r.passed)
            total = len(results)
            avg_score = sum(r.score for r in results) / total if total > 0 else 0
            avg_duration = sum(r.duration for r in results) / total if total > 0 else 0

            report["model_summaries"][model] = {
                "passed": passed,
                "failed": total - passed,
                "total": total,
                "success_rate": passed / total if total > 0 else 0,
                "avg_score": avg_score,
                "avg_duration": avg_duration,
            }

        # Generate per-test comparisons
        if self.results:
            first_results = next(iter(self.results.values()))
            for i, test_result in enumerate(first_results):
                test_name = test_result.test_name
                report["test_comparisons"][test_name] = {}

                for model, results in self.results.items():
                    if i < len(results):
                        result = results[i]
                        report["test_comparisons"][test_name][model] = {
                            "passed": result.passed,
                            "score": result.score,
                            "duration": result.duration,
                        }

        return report
