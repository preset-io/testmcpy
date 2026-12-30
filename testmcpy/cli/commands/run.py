"""Test execution commands: research, run, generate, smoke-test."""

import asyncio
import json
import uuid
from importlib.util import find_spec
from pathlib import Path
from typing import Optional

import typer
import yaml
from rich.markup import escape
from rich.panel import Panel
from rich.progress import Progress, SpinnerColumn, TextColumn
from rich.syntax import Syntax
from rich.table import Table

from testmcpy.cli.app import (
    DEFAULT_MCP_URL,
    DEFAULT_MODEL,
    DEFAULT_PROVIDER,
    ModelProvider,
    OutputFormat,
    app,
    console,
)


@app.command()
def research(
    model: str = typer.Option(DEFAULT_MODEL, "--model", "-m", help="Model to test"),
    provider: ModelProvider = typer.Option(
        DEFAULT_PROVIDER, "--provider", "-p", help="Model provider"
    ),
    mcp_url: Optional[str] = typer.Option(
        None, "--mcp-url", help="MCP service URL (overrides profile)"
    ),
    profile: Optional[str] = typer.Option(
        None, "--profile", help="MCP service profile from .mcp_services.yaml"
    ),
    output: Optional[Path] = typer.Option(None, "--output", "-o", help="Output file for results"),
    format: OutputFormat = typer.Option(OutputFormat.table, "--format", "-f", help="Output format"),
):
    """
    Research and test LLM tool calling capabilities.

    This command tests whether a given LLM model can successfully call MCP tools.
    """
    # Load config with profile if specified
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
    else:
        effective_mcp_url = mcp_url or DEFAULT_MCP_URL

    console.print(
        Panel.fit(
            "[bold cyan]MCP Testing Framework - Research Mode[/bold cyan]\n"
            f"Testing {model} via {provider.value}",
            border_style="cyan",
        )
    )

    async def run_research():
        # Import here to avoid circular dependencies
        from testmcpy.research.test_ollama_tools import (
            MCPServiceTester,
            OllamaToolTester,
        )

        # Test MCP connection
        console.print("\n[bold]Testing MCP Service[/bold]")
        mcp_tester = MCPServiceTester(effective_mcp_url)

        with Progress(
            SpinnerColumn(),
            TextColumn("[progress.description]{task.description}"),
            console=console,
        ) as progress:
            task = progress.add_task("Connecting to MCP service...", total=None)

            connected = await mcp_tester.test_connection()
            progress.update(task, completed=True)

            if connected:
                console.print("[green]✓ MCP service is reachable[/green]")
                tools = await mcp_tester.list_tools()
                if tools:
                    console.print(f"[green]✓ Found {len(tools)} MCP tools[/green]")
            else:
                console.print("[red]✗ MCP service not reachable[/red]")

        # Test model
        console.print(f"\n[bold]Testing Model: {model}[/bold]")

        if provider == ModelProvider.ollama:
            tester = OllamaToolTester()

            # Define test tools
            test_tools = [
                {
                    "type": "function",
                    "function": {
                        "name": "get_chart_data",
                        "description": "Get data for a specific chart",
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "chart_id": {"type": "integer", "description": "Chart ID"}
                            },
                            "required": ["chart_id"],
                        },
                    },
                }
            ]

            # Test prompt
            test_prompt = "Get the data for chart ID 42"

            # Run test
            result = await tester.test_tool_calling(model, test_prompt, test_tools)

            # Display results
            if format == OutputFormat.table:
                table = Table(show_header=True, header_style="bold cyan")
                table.add_column("Property", style="dim")
                table.add_column("Value")

                table.add_row("Model", model)
                table.add_row("Success", "✓" if result.success else "✗")
                table.add_row("Tool Called", "✓" if result.tool_called else "✗")
                table.add_row("Tool Name", result.tool_name or "-")
                table.add_row("Response Time", f"{result.response_time:.2f}s")

                if result.error:
                    table.add_row("Error", f"[red]{escape(result.error)}[/red]")

                console.print(table)

            elif format == OutputFormat.json:
                output_data = {
                    "model": result.model,
                    "success": result.success,
                    "tool_called": result.tool_called,
                    "tool_name": result.tool_name,
                    "response_time": result.response_time,
                    "error": result.error,
                }
                console.print(Syntax(json.dumps(output_data, indent=2), "json"))

            elif format == OutputFormat.yaml:
                output_data = {
                    "model": result.model,
                    "success": result.success,
                    "tool_called": result.tool_called,
                    "tool_name": result.tool_name,
                    "response_time": result.response_time,
                    "error": result.error,
                }
                console.print(Syntax(yaml.dump(output_data), "yaml"))

            # Save to file if requested
            if output:
                output_data = {
                    "model": result.model,
                    "provider": provider.value,
                    "success": result.success,
                    "tool_called": result.tool_called,
                    "tool_name": result.tool_name,
                    "response_time": result.response_time,
                    "error": result.error,
                    "raw_response": result.raw_response,
                }

                if format == OutputFormat.json:
                    output.write_text(json.dumps(output_data, indent=2))
                else:
                    output.write_text(yaml.dump(output_data))

                console.print(f"\n[green]Results saved to {output}[/green]")

            await tester.close()

        await mcp_tester.close()

    asyncio.run(run_research())


@app.command()
def run(
    ctx: typer.Context,
    test_path: Path = typer.Argument(..., help="Path to test file or directory"),
    model: str = typer.Option(DEFAULT_MODEL, "--model", "-m", help="Model to use"),
    provider: ModelProvider = typer.Option(
        DEFAULT_PROVIDER, "--provider", "-p", help="Model provider"
    ),
    mcp_url: Optional[str] = typer.Option(
        None, "--mcp-url", help="MCP service URL (overrides profile)"
    ),
    profile: Optional[str] = typer.Option(
        None, "--profile", help="MCP service profile from .mcp_services.yaml"
    ),
    effort: Optional[str] = typer.Option(
        None,
        "--effort",
        help=(
            "Reasoning effort for supported providers "
            "(claude-sdk: low/medium/high/max; openai/codex-sdk: "
            "minimal/low/medium/high/xhigh). Ignored by other providers."
        ),
    ),
    output: Optional[Path] = typer.Option(None, "--output", "-o", help="Output report file"),
    verbose: bool = typer.Option(False, "--verbose", "-v", help="Verbose output"),
    dry_run: bool = typer.Option(False, "--dry-run", help="Don't actually run tests"),
    hide_tool_output: bool = typer.Option(
        False, "--hide-tool-output", help="Hide detailed tool call output in verbose mode"
    ),
    report: Optional[Path] = typer.Option(
        None, "--report", help="Generate eval report (.md, .json, or .html) to this file path"
    ),
    report_title: Optional[str] = typer.Option(
        None, "--report-title", help="Title for the eval report"
    ),
    system_prompt: Optional[str] = typer.Option(
        None,
        "--system-prompt",
        help="System prompt to inject into all test cases (for harness imitation)",
    ),
    system_prompt_file: Optional[Path] = typer.Option(
        None,
        "--system-prompt-file",
        help="File containing the system prompt text",
    ),
    # Inline MCP auth options (bypass .mcp_services.yaml)
    auth_type: Optional[str] = typer.Option(
        None,
        "--auth-type",
        help="MCP auth type: jwt, bearer, oauth, api_key, none",
    ),
    auth_token: Optional[str] = typer.Option(
        None,
        "--auth-token",
        help="Bearer token or API key for MCP auth",
    ),
    jwt_url: Optional[str] = typer.Option(
        None,
        "--jwt-url",
        help="MCP JWT auth endpoint URL (for --auth-type jwt)",
    ),
    jwt_token: Optional[str] = typer.Option(
        None,
        "--jwt-token",
        help="MCP JWT API token / key name (for --auth-type jwt)",
    ),
    jwt_secret: Optional[str] = typer.Option(
        None,
        "--jwt-secret",
        help="MCP JWT API secret (for --auth-type jwt)",
    ),
    # Assistant / chatbot provider config (used when --provider assistant or
    # chatbot). Separate from MCP --jwt-* flags so the MCP server and
    # the assistant endpoint can use different JWT credentials.
    workspace_hash: Optional[str] = typer.Option(
        None,
        "--workspace-hash",
        help="Workspace hash (assistant/chatbot provider only)",
    ),
    domain: Optional[str] = typer.Option(
        None,
        "--domain",
        help="Workspace domain, e.g. us1a.app-stg.example.com (assistant/chatbot provider only)",
    ),
    environment: Optional[str] = typer.Option(
        None,
        "--environment",
        help="Environment name: staging, production, local (assistant/chatbot provider only)",
    ),
    assistant_api_url: Optional[str] = typer.Option(
        None,
        "--assistant-api-url",
        help="JWT auth endpoint URL for the assistant/chatbot provider",
    ),
    assistant_api_token: Optional[str] = typer.Option(
        None,
        "--assistant-api-token",
        help="JWT API token for the assistant/chatbot provider",
    ),
    assistant_api_secret: Optional[str] = typer.Option(
        None,
        "--assistant-api-secret",
        help="JWT API secret for the assistant/chatbot provider",
    ),
    assistant_conversations_path: Optional[str] = typer.Option(
        None,
        "--assistant-conversations-path",
        help=(
            "Override the conversations endpoint path on the assistant/chatbot "
            "provider (default: provider class's _DEFAULT_CONVERSATIONS_PATH)"
        ),
    ),
    assistant_completions_path: Optional[str] = typer.Option(
        None,
        "--assistant-completions-path",
        help=(
            "Override the completions endpoint path on the assistant/chatbot "
            "provider (default: provider class's _DEFAULT_COMPLETIONS_PATH)"
        ),
    ),
    max_concurrent_streams: Optional[int] = typer.Option(
        None,
        "--max-concurrent-streams",
        help=(
            "Process-wide cap on concurrent SSE streams for the "
            "assistant/chatbot provider. Useful when a parent harness "
            "spawns many testmcpy children at once and the chatbot "
            "endpoint stalls under load. None / 0 = unbounded (default). "
            "Limit applies across all AssistantProvider instances in the "
            "process. (SC-106138)"
        ),
    ),
    junit_xml: Optional[Path] = typer.Option(
        None,
        "--junit-xml",
        help="Write a JUnit XML report to this path (for CI test summaries)",
    ),
    session_id_opt: Optional[str] = typer.Option(
        None,
        "--session-id",
        hidden=True,
        help="Group this run under an existing session (used by `testmcpy bench`)",
    ),
    gate: bool = typer.Option(
        False,
        "--gate",
        help=(
            "Enforce CI gate thresholds from .testmcpy-gate.yaml (or "
            "--gate-config) and exit non-zero if the run fails the gate"
        ),
    ),
    gate_config: Optional[Path] = typer.Option(
        None,
        "--gate-config",
        help="Path to a CI gate config YAML (implies --gate)",
    ),
    min_pass_rate: Optional[float] = typer.Option(
        None,
        "--min-pass-rate",
        help="Minimum pass rate percentage required, e.g. 85 (implies --gate)",
    ),
):
    """
    Run test cases against MCP service.

    This command executes test cases defined in YAML/JSON files.
    """
    if not test_path.exists():
        console.print(f"[red]Error: test path does not exist: {test_path}[/red]")
        raise typer.Exit(1)

    gate_enabled = gate or gate_config is not None or min_pass_rate is not None
    if gate_config is not None and not gate_config.exists():
        console.print(f"[red]Error: gate config does not exist: {gate_config}[/red]")
        raise typer.Exit(1)

    # Group multiple runs from the same CLI invocation (or a parent
    # `testmcpy bench` invocation, which passes --session-id)
    session_id = session_id_opt or str(uuid.uuid4())

    # Every credential passed on the CLI must be redacted from anything
    # persisted (DB rows, .results sidecars, checkpoints, reports).
    from testmcpy.scrubber import register_secret

    for _secret in (auth_token, jwt_token, jwt_secret, assistant_api_token, assistant_api_secret):
        register_secret(_secret)

    # Build inline auth dict if --auth-type is provided
    inline_auth = None
    if auth_type:
        inline_auth = {"type": auth_type}
        if auth_type == "jwt":
            if jwt_url:
                inline_auth["api_url"] = jwt_url
            if jwt_token:
                inline_auth["api_token"] = jwt_token
            if jwt_secret:
                inline_auth["api_secret"] = jwt_secret
        elif auth_type == "bearer":
            if auth_token:
                inline_auth["token"] = auth_token
        elif auth_type == "api_key":
            if auth_token:
                inline_auth["api_key"] = auth_token

    # Load config with profile if specified
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
    else:
        effective_mcp_url = mcp_url or DEFAULT_MCP_URL

    # Peek the YAML/JSON for a suite-level `provider:` / `model:` declaration
    # so the Panel banner and the MCP-init skip decision both reflect what
    # actually will run, not what the CLI default was. Without this, a
    # chatbot YAML (provider: assistant at the top) would still:
    #   - banner "Provider: claude-sdk" (or whatever the CLI default is), and
    #   - trigger a local MCP OAuth flow that the assistant provider never needs.
    suite_peek_provider: str | None = None
    suite_peek_model: str | None = None
    # True when every test in the file is a direct tool-contract test.
    suite_peek_tool_call_only = False
    if test_path.is_file():
        try:
            with open(test_path) as _f:
                if test_path.suffix == ".json":
                    _peek_data = json.load(_f)
                else:
                    _peek_data = yaml.safe_load(_f)
            if isinstance(_peek_data, dict):
                suite_peek_provider = _peek_data.get("provider")
                suite_peek_model = _peek_data.get("model")
                _peek_tests = _peek_data.get("tests", [_peek_data])
                suite_peek_tool_call_only = (
                    isinstance(_peek_tests, list)
                    and bool(_peek_tests)
                    and all(isinstance(t, dict) and "tool_call" in t for t in _peek_tests)
                )
        except (OSError, json.JSONDecodeError, yaml.YAMLError):
            # Best-effort — fall back to CLI defaults if the file is
            # malformed; the real YAML load below will surface the error.
            suite_peek_provider = None
            suite_peek_model = None

    banner_provider = suite_peek_provider or provider.value
    banner_model = suite_peek_model or model

    console.print(
        Panel.fit(
            "[bold cyan]MCP Testing Framework - Run Tests[/bold cyan]\n"
            f"Model: {banner_model} | Provider: {banner_provider}",
            border_style="cyan",
        )
    )

    async def run_tests():
        # Import test runner
        from testmcpy.mcp_config import load_mcp_yaml
        from testmcpy.profile_clients import get_or_create_mcp_client
        from testmcpy.src.test_runner import TestCase, TestRunner

        # Get authenticated MCP client.
        #
        # The assistant/chatbot providers talk to a chatbot endpoint that
        # internally calls MCP server-side — we don't need a local MCP
        # client for them. Skip the MCP init entirely so we don't trigger
        # OAuth flows or load profile auth that the user didn't ask for.
        # Use the peeked suite-level provider when present so a YAML
        # declaring `provider: assistant` skips MCP init even if the CLI
        # default is claude-sdk.
        mcp_client = None
        skip_mcp_init = banner_provider in ("assistant", "chatbot")

        # For assistant/chatbot we never open a local MCP connection
        # (tools are resolved server-side by the chatbot endpoint).
        # For everything else, pick the auth source (inline > profile > default).
        if skip_mcp_init:
            # The `pass` looks redundant but isn't — without it the elif/else
            # below would run for assistant/chatbot too and try to open OAuth
            # against an MCP server we never intended to hit.
            pass
        elif inline_auth and effective_mcp_url:
            # Use inline auth flags — bypass profile system entirely
            from testmcpy.src.mcp_client import MCPClient

            mcp_client = MCPClient(effective_mcp_url, auth=inline_auth)
            await mcp_client.initialize()
        elif suite_peek_tool_call_only and mcp_url and not profile:
            # A contract suite with an explicit --mcp-url must hit exactly that
            # server: never borrow the default profile's client (which may
            # point somewhere else). The runner connects to the URL itself.
            pass
        else:
            effective_profile = profile
            if not effective_profile:
                # Use default profile from config
                mcp_config = load_mcp_yaml()
                effective_profile = mcp_config.get("default")

            if effective_profile:
                try:
                    mcp_client = await get_or_create_mcp_client(effective_profile)
                except Exception as e:
                    console.print(f"[yellow]Warning: Could not load MCP profile: {e}[/yellow]")

        # Load test cases and detect suite-level provider override
        test_cases = []
        suite_provider = None
        suite_provider_config = {}
        suite_model = None

        if test_path.is_file():
            with open(test_path) as f:
                if test_path.suffix == ".json":
                    data = json.load(f)
                else:
                    data = yaml.safe_load(f)

                # Check for suite-level provider override
                suite_provider = data.get("provider")
                suite_provider_config = data.get("provider_config", {})
                suite_model = data.get("model")

                # Suite-level system prompt (config.system_prompt or top-level)
                config_block = data.get("config", {})
                suite_system_prompt = config_block.get("system_prompt") or data.get("system_prompt")

                if "tests" in data:
                    for test_data in data["tests"]:
                        # Inherit suite-level system prompt if test doesn't define its own
                        if suite_system_prompt and "system_prompt" not in test_data:
                            test_data["system_prompt"] = suite_system_prompt
                        test_cases.append(TestCase.from_dict(test_data))
                else:
                    test_cases.append(TestCase.from_dict(data))

        elif test_path.is_dir():
            # Use rglob for recursive search in subdirectories
            # Support both .yaml and .yml extensions, plus .json
            for pattern in ["*.yaml", "*.yml", "*.json"]:
                for file in test_path.rglob(pattern):
                    # Skip files in hidden directories (e.g., .results/, .smoke_reports/)
                    if any(part.startswith(".") for part in file.relative_to(test_path).parts):
                        continue
                    with open(file) as f:
                        if file.suffix == ".json":
                            data = json.load(f)
                        else:
                            data = yaml.safe_load(f)
                        if data is None:
                            continue
                        # Check if this is a valid test file (has prompt or tests key)
                        if "tests" in data:
                            for test_data in data["tests"]:
                                test_cases.append(TestCase.from_dict(test_data))
                        elif "prompt" in data or data.get("auth_only"):
                            # Handle single test case files (including auth-only)
                            test_cases.append(TestCase.from_dict(data))

        # Apply CLI-level system prompt override
        # Priority: test-level > suite-level > CLI --system-prompt > --system-prompt-file
        cli_system_prompt = system_prompt
        if not cli_system_prompt and system_prompt_file and system_prompt_file.exists():
            cli_system_prompt = system_prompt_file.read_text().strip()
        if cli_system_prompt:
            for tc in test_cases:
                if not tc.system_prompt:
                    tc.system_prompt = cli_system_prompt
            if verbose:
                console.print(
                    f"[yellow]System prompt applied:[/yellow] {cli_system_prompt[:80]}..."
                )

        # Apply suite-level provider override (suite YAML takes precedence over CLI args)
        effective_provider = suite_provider or provider.value

        # Model precedence: an explicit `--model` always wins. Otherwise a real
        # suite-level `model:` pins it — EXCEPT the chatbot sentinel
        # `model: default` ("let the provider pick"), which must not mask the
        # CLI default either. Previously `suite_model or model` let a suite
        # `model: default` silently swallow an explicit `--model claude-opus-4-7`,
        # so the override never reached the provider or the saved run.
        model_explicitly_set = ctx.get_parameter_source("model").name == "COMMANDLINE"
        if model_explicitly_set:
            effective_model = model
        elif suite_model and suite_model != "default":
            effective_model = suite_model
        else:
            effective_model = suite_model or model

        # If running an assistant/chatbot provider, fold the assistant-specific
        # CLI flags into provider_config so they reach AssistantProvider.__init__
        # via create_llm_provider's **kwargs filtering. CLI values take
        # precedence over suite YAML.
        # Auth precedence: --assistant-api-* (dedicated) > --jwt-* (MCP fallback,
        # for users who share JWT creds between MCP and assistant).
        effective_provider_config = dict(suite_provider_config or {})
        if effective_provider in ("assistant", "chatbot"):
            cli_assistant_kwargs = {
                "workspace_hash": workspace_hash,
                "domain": domain,
                "environment": environment,
                "api_url": assistant_api_url or jwt_url,
                "api_token": assistant_api_token or jwt_token,
                "api_secret": assistant_api_secret or jwt_secret,
                "conversations_path": assistant_conversations_path,
                "completions_path": assistant_completions_path,
            }
            for key, value in cli_assistant_kwargs.items():
                if value is not None:
                    effective_provider_config[key] = value

            # Apply the concurrency limit at the class level so every
            # AssistantProvider instance in this process shares the cap.
            # SC-106138: agor harness fan-out can stall the chatbot when
            # too many SSE streams open at once.
            #
            # Always call configure_concurrency_limit() (even with None)
            # so the CLI flag is a true override/reset — otherwise a
            # prior in-process configuration could leak when run() is
            # invoked multiple times within the same Python process.
            from testmcpy.src.llm_integration import AssistantProvider

            AssistantProvider.configure_concurrency_limit(max_concurrent_streams)
            if verbose:
                if max_concurrent_streams:
                    console.print(
                        f"[cyan]Concurrency cap:[/cyan] "
                        f"max {max_concurrent_streams} concurrent SSE streams"
                    )
                else:
                    console.print("[cyan]Concurrency cap:[/cyan] unbounded")

        # Reasoning-effort benchmark dimension: fold --effort into provider_config
        # so it reaches the provider __init__ (claude-sdk/codex-sdk/openai) via
        # create_llm_provider's kwarg filtering; other providers drop it (no-op).
        if effort:
            effective_provider_config["effort"] = effort

        if suite_provider and verbose:
            console.print(f"[yellow]Suite-level provider override:[/yellow] {suite_provider}")
            if suite_provider_config:
                console.print(
                    f"[yellow]Suite-level provider config:[/yellow] {suite_provider_config}"
                )

        def cli_log_callback(msg: str) -> None:
            """Print runner/provider log messages to console in real-time."""
            if verbose:
                console.print(f"  [dim]{msg}[/dim]")

        runner = TestRunner(
            model=effective_model,
            provider=effective_provider,
            mcp_url=effective_mcp_url,
            mcp_client=mcp_client,
            verbose=verbose,
            hide_tool_output=hide_tool_output,
            provider_config=effective_provider_config,
            log_callback=cli_log_callback if verbose else None,
        )

        console.print(f"\n[bold]Found {len(test_cases)} test case(s)[/bold]")

        if dry_run:
            console.print("[yellow]DRY RUN - Not executing tests[/yellow]")
            console.print(
                f"[dim]Resolved provider/model:[/dim] {effective_provider} / {effective_model}"
            )
            if gate_enabled:
                console.print(
                    "[yellow]Note: --gate is skipped during --dry-run "
                    "(no results to evaluate); exit code is 0[/yellow]"
                )
            for i, test in enumerate(test_cases, 1):
                if test.is_tool_call:
                    console.print(
                        f"{i}. {test.name}: [dim]direct tool call "
                        f"{escape(test.tool_call_description)} (no LLM)[/dim]"
                    )
                elif test.is_auth_only:
                    auth_type = test.auth.get("type", "unknown") if test.auth else "unknown"
                    console.print(f"{i}. {test.name}: [dim]auth-only ({auth_type} flow)[/dim]")
                else:
                    console.print(f"{i}. {test.name}: {test.prompt[:50]}...")
            return

        # Run tests with progress output
        results = []

        # Progressive checkpoint: dump partial results to a JSON file under
        # tests/.results/.checkpoints/ after every test completes, so an
        # outer harness (or this process after a crash) can recover what
        # finished even if the run is killed mid-stream. The matching
        # <session_id>.done sentinel is written immediately after the run
        # summary prints, before optional post-processing (DB save, report
        # generation) — so harnesses see "done" as soon as the test loop
        # itself finishes, even if a later non-test step hangs or fails.
        # (SC-107284 / c33 issues 3 & 6)
        checkpoint_dir = Path("tests/.results/.checkpoints")
        checkpoint_path: Optional[Path] = None
        done_path: Optional[Path] = None
        try:
            checkpoint_dir.mkdir(parents=True, exist_ok=True)
            checkpoint_path = checkpoint_dir / f"{session_id}.json"
            done_path = checkpoint_dir / f"{session_id}.done"
        except OSError as e:
            console.print(f"[dim]Note: Could not create checkpoint dir: {e}[/dim]")

        def _write_checkpoint(completed: list, total: int) -> None:
            """Atomically write current results to the checkpoint file."""
            if checkpoint_path is None:
                return
            payload = {
                "session_id": session_id,
                "test_file": str(test_path),
                "provider": effective_provider,
                "model": effective_model,
                "mcp_profile": profile or "default",
                "completed": len(completed),
                "total": total,
                "results": [r.to_dict() for r in completed],
            }
            try:
                tmp = checkpoint_path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(payload, indent=2, default=str))
                tmp.replace(checkpoint_path)
            except OSError as e:
                console.print(f"[dim]Note: Could not write checkpoint: {e}[/dim]")

        # Only initialize the LLM provider if some test actually needs one
        # (auth-only and direct tool-contract tests never do).
        if any(tc.requires_llm for tc in test_cases):
            await runner.initialize()

        for i, test_case in enumerate(test_cases, 1):
            # Show which test is running
            console.print(
                f"\n[cyan]Running test {i}/{len(test_cases)}:[/cyan] [bold]{test_case.name}[/bold]"
            )
            if test_case.is_tool_call:
                console.print(
                    f"  [dim]Direct tool call (no LLM): "
                    f"{escape(test_case.tool_call_description)}[/dim]"
                )
            elif test_case.is_auth_only:
                auth_type = test_case.auth.get("type", "unknown") if test_case.auth else "unknown"
                console.print(f"  [dim]Auth-only: {auth_type} flow[/dim]")
            else:
                console.print(
                    f"  [dim]Prompt: {test_case.prompt[:80]}{'...' if len(test_case.prompt) > 80 else ''}[/dim]"
                )

            # Run the test — show live progress instead of static spinner
            if verbose:
                # In verbose mode, let _log() print directly (no spinner overlay)
                result = await runner._run_test_with_retry(test_case)
            else:
                # In non-verbose mode, update spinner with runner progress
                from rich.status import Status

                _status = Status("[yellow]Executing test...[/yellow]", console=console)
                _status.start()

                def update_status(msg: str, _s: Status = _status) -> None:
                    msg_lower = msg.lower()
                    if "tool call" in msg_lower or "tool_call" in msg_lower:
                        _s.update(f"[yellow]Tool call: {msg.split('.')[-1].strip()[:60]}[/yellow]")
                    elif "running test" in msg_lower:
                        _s.update("[yellow]Running...[/yellow]")
                    elif "executing" in msg_lower:
                        _s.update("[yellow]Executing tool calls...[/yellow]")
                    elif "evaluating" in msg_lower or "evaluator" in msg_lower:
                        _s.update("[yellow]Evaluating results...[/yellow]")

                old_callback = runner.log_callback
                runner.log_callback = update_status
                try:
                    result = await runner._run_test_with_retry(test_case)
                finally:
                    runner.log_callback = old_callback
                    _status.stop()

            results.append(result)
            _write_checkpoint(results, len(test_cases))

            # Show immediate result
            if result.passed:
                console.print(
                    f"  [green]PASSED[/green] (score: {result.score:.2f}, time: {result.duration:.2f}s)"
                )
            elif result.status in ("BLOCKED", "ERROR"):
                color = "yellow" if result.status == "BLOCKED" else "red"
                console.print(
                    f"  [{color}]{result.status}[/{color}] (time: {result.duration:.2f}s)"
                )
                if result.reason:
                    console.print(f"  [dim]Reason: {escape(result.reason)}[/dim]")
            else:
                console.print(
                    f"  [red]FAILED[/red] (score: {result.score:.2f}, time: {result.duration:.2f}s)"
                )
                if result.reason:
                    console.print(f"  [dim]Reason: {escape(result.reason)}[/dim]")

            # Show tool calls if verbose
            if verbose and result.tool_calls:
                for tc in result.tool_calls:
                    tool_name = tc.get("name", "unknown")
                    console.print(f"  [dim]Tool called: {tool_name}[/dim]")

            # Rate limit delay between tests (none when no model is involved)
            if i < len(test_cases) and (test_case.requires_llm or test_cases[i].requires_llm):
                if effective_provider in (
                    "claude-sdk",
                    "claude-cli",
                    "claude-code",
                    "codex-cli",
                    "codex",
                ):
                    delay = 1
                else:
                    delay = 15
                if delay > 1:
                    console.print(f"  [dim]Waiting {delay}s before next test...[/dim]")
                await asyncio.sleep(delay)

        # Display results
        table = Table(show_header=True, header_style="bold cyan")
        table.add_column("Test", style="dim")
        table.add_column("Status")
        table.add_column("Score")
        table.add_column("Time")
        table.add_column("Details")

        total_passed = 0
        total_cost = 0.0
        total_tokens = 0
        for result in results:
            status = "[green]PASS[/green]" if result.passed else "[red]FAIL[/red]"
            if result.status == "BLOCKED":
                status = "[yellow]BLOCKED[/yellow]"
            elif result.status == "ERROR":
                status = "[red]ERROR[/red]"
            if result.passed:
                total_passed += 1

            # Aggregate cost and tokens from TestResult
            total_cost += result.cost
            if result.token_usage and "total" in result.token_usage:
                total_tokens += result.token_usage["total"]

            table.add_row(
                result.test_name,
                status,
                f"{result.score:.2f}",
                f"{result.duration:.2f}s",
                escape(result.reason) if result.reason else "-",
            )

        console.print(table)

        # Summary with cost and tokens
        summary_parts = [f"{total_passed}/{len(results)} tests passed"]
        if total_tokens > 0:
            summary_parts.append(f"{total_tokens:,} tokens")
        if total_cost > 0:
            summary_parts.append(f"${total_cost:.4f}")

        console.print(f"\n[bold]Summary:[/bold] {' | '.join(summary_parts)}")

        # Drop a .done sentinel immediately after the summary, before any
        # optional post-processing (DB save, report gen) so outer harnesses
        # can treat the run as finished even if a later step fails or hangs.
        if done_path is not None:
            try:
                done_path.write_text(
                    json.dumps(
                        {
                            "session_id": session_id,
                            "total": len(results),
                            "passed": total_passed,
                            "failed": len(results) - total_passed,
                        }
                    )
                )
            except OSError as e:
                console.print(f"[dim]Note: Could not write .done marker: {e}[/dim]")

        def save_ui_results():
            """Persist UI history only when the optional server is installed."""
            from testmcpy.server.routers.results import save_test_run_to_file

            test_file_rel = (
                str(test_path.relative_to(Path.cwd()))
                if test_path.is_relative_to(Path.cwd())
                else str(test_path)
            )
            save_data = {
                "test_file": test_file_rel,
                "test_file_path": str(test_path),
                "provider": effective_provider,
                "model": effective_model,
                "mcp_profile": profile or "default",
                "effort": effort,
                "results": [r.to_dict() for r in results],
                "summary": {
                    "total": len(results),
                    "passed": total_passed,
                    "failed": len(results) - total_passed,
                },
                "metadata": {
                    "session_id": session_id,
                },
            }
            save_result = save_test_run_to_file(save_data)
            run_id = save_result.get("run_id", session_id)
            console.print(f"[dim]Results saved: {run_id}[/dim]")

            # Write sidecar JSON to tests/.results/<run_id>.json
            results_dir = Path("tests/.results")
            try:
                results_dir.mkdir(parents=True, exist_ok=True)
                total = len(results)
                sidecar = {
                    "run_id": run_id,
                    "test_file": test_file_rel,
                    "provider": effective_provider,
                    "model": effective_model,
                    "mcp_profile": profile or "default",
                    "summary": {
                        "total": total,
                        "passed": total_passed,
                        "failed": total - total_passed,
                        "score": total_passed / total if total > 0 else 0.0,
                    },
                    "results": [r.to_dict() for r in results],
                }
                sidecar_path = results_dir / f"{run_id}.json"
                tmp_path = sidecar_path.with_suffix(".json.tmp")
                tmp_path.write_text(json.dumps(sidecar, indent=2, default=str))
                tmp_path.replace(sidecar_path)
            except OSError as e:
                console.print(f"[dim]Note: Could not write sidecar JSON: {e}[/dim]")

        try:
            if find_spec("fastapi") is not None:
                save_ui_results()
        except (ImportError, OSError) as e:
            console.print(f"[dim]Note: Could not auto-save results for UI: {e}[/dim]")

        # Save report if requested
        if output:
            report_data = {
                "model": effective_model,
                "provider": effective_provider,
                "summary": {
                    "total": len(results),
                    "passed": total_passed,
                    "failed": len(results) - total_passed,
                },
                "results": [r.to_dict() for r in results],
            }

            if output.suffix == ".json":
                output.write_text(json.dumps(report_data, indent=2))
            else:
                output.write_text(yaml.dump(report_data))

            console.print(f"\n[green]Report saved to {output}[/green]")

        # Generate eval report if requested (.md/.json/.html via
        # ReportGenerator, .xml as JUnit for CI systems)
        suite_name = test_path.stem if test_path.is_file() else test_path.name

        def _write_junit(path: Path) -> None:
            from testmcpy.src.emitters import to_junit_xml

            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(to_junit_xml([r.to_dict() for r in results], suite_name))
            console.print(f"[green]JUnit report saved to {path}[/green]")

        # Built lazily, shared by the --report branch and the step summary
        # so the generator isn't constructed twice for the same data.
        report_gen = None

        def _report_generator():
            nonlocal report_gen
            if report_gen is None:
                from testmcpy.src.report_generator import ReportGenerator

                report_gen = ReportGenerator.from_test_results(
                    suite_name=suite_name,
                    results=results,
                    title=report_title or suite_name,
                )
            return report_gen

        if report:
            if report.suffix.lower() == ".xml":
                _write_junit(report)
            else:
                saved_path = _report_generator().save(str(report))
                console.print(f"\n[green]Eval report saved to {saved_path}[/green]")

        if junit_xml:
            _write_junit(junit_xml)

        # Inside GitHub Actions, append the markdown report to the job
        # summary so results show on the workflow run page without any
        # extra workflow steps.
        import os

        step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if step_summary:
            # Reporting must never fail a completed run — and a crash here
            # would surface only inside CI, the worst place to debug it.
            try:
                with open(step_summary, "a") as f:
                    f.write(_report_generator().generate_markdown() + "\n")
                console.print("[dim]Report appended to GitHub step summary[/dim]")
            except Exception as e:  # noqa: BLE001
                console.print(f"[dim]Note: Could not write step summary: {e}[/dim]")

        # Suites with direct tool-contract tests exit with the worst status
        # (0 PASS, 1 FAIL, 2 ERROR, 3 BLOCKED) so a scheduler can tell a
        # permission block from a broken contract without parsing output.
        contract_exit = 0
        if any(tc.is_tool_call for tc in test_cases):
            from testmcpy.evals.tool_contract import worst_exit_code

            contract_exit = worst_exit_code(
                [r.status or ("PASS" if r.passed else "FAIL") for r in results]
            )

        # CI gate: evaluated last so results are already saved for the UI
        # even when the gate fails the build.
        if gate_enabled:
            from testmcpy.src.ci_gate import load_gate_config

            gate_cfg = (
                load_gate_config(str(gate_config))
                if gate_config is not None
                else load_gate_config()
            )
            if min_pass_rate is not None:
                gate_cfg.min_pass_rate = min_pass_rate
            verdict = gate_cfg.evaluate([r.to_dict() for r in results])

            status = "[green]PASSED[/green]" if verdict["passed"] else "[red]FAILED[/red]"
            console.print(
                f"\n[bold]CI Gate:[/bold] {status} "
                f"(pass rate {verdict['pass_rate']:.1f}%, "
                f"minimum {gate_cfg.min_pass_rate:.1f}%)"
            )
            for failure in verdict["failures"]:
                console.print(f"  [red]✗ {escape(failure)}[/red]")
            return contract_exit or (0 if verdict["passed"] else 1)
        return contract_exit

    exit_code = asyncio.run(run_tests())
    if exit_code:
        raise typer.Exit(int(exit_code))


@app.command()
def generate(
    profile: Optional[str] = typer.Option(
        None,
        "--profile",
        "-p",
        help="MCP service profile from .mcp_services.yaml",
    ),
    mcp_url: Optional[str] = typer.Option(
        None,
        "--mcp-url",
        help="MCP service URL (overrides profile)",
    ),
    output_dir: Path = typer.Option(
        Path("tests/generated"),
        "--output",
        "-o",
        help="Output directory for generated tests",
    ),
    test_prefix: str = typer.Option(
        "test_",
        "--prefix",
        help="Prefix for generated test files",
    ),
    include_examples: bool = typer.Option(
        True,
        "--examples/--no-examples",
        help="Include example test cases for each tool",
    ),
    verbose: bool = typer.Option(
        False,
        "--verbose",
        "-v",
        help="Show detailed progress",
    ),
):
    """
    Generate test suite for an MCP service.

    This command connects to an MCP service, discovers all available tools,
    and generates comprehensive test YAML files for each tool.

    Examples:
        testmcpy generate --profile my-profile
        testmcpy generate --mcp-url http://localhost:5008/mcp
        testmcpy generate --profile prod --output tests/prod-tests
    """
    console.print(
        Panel.fit(
            "[bold cyan]Test Suite Generator[/bold cyan]\n"
            "[dim]Discovering MCP tools and generating tests...[/dim]",
            border_style="cyan",
        )
    )

    # Load config with profile if specified
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
        mcp_server = cfg.get_default_mcp_server()
        auth_config = mcp_server.auth.to_dict() if mcp_server else None
    else:
        effective_mcp_url = mcp_url or DEFAULT_MCP_URL
        auth_config = None

    if not effective_mcp_url:
        console.print("[red]Error:[/red] No MCP URL provided. Use --mcp-url or --profile")
        console.print("\nExamples:")
        console.print("  testmcpy generate --mcp-url http://localhost:5008/mcp")
        console.print("  testmcpy generate --profile my-profile")
        raise typer.Exit(1)

    async def run_generation():
        from testmcpy.src.mcp_client import MCPClient

        tools_discovered = 0
        tests_generated = 0
        errors = []

        try:
            # Step 1: Connect to MCP service
            if verbose:
                console.print("\n[bold]Step 1:[/bold] Connecting to MCP service")
                console.print(f"  URL: {effective_mcp_url}")
                if auth_config:
                    console.print(f"  Auth: {auth_config.get('type', 'none')}")

            with console.status("[cyan]Connecting to MCP service...[/cyan]"):
                client = MCPClient(base_url=effective_mcp_url, auth=auth_config)
                await client.initialize()

            if verbose:
                console.print("[green]✓[/green] Connected successfully\n")
            else:
                console.print("[green]✓[/green] Connected to MCP service")

            # Step 2: Discover tools
            if verbose:
                console.print("[bold]Step 2:[/bold] Discovering available tools")

            with console.status("[cyan]Listing tools...[/cyan]"):
                tools = await client.list_tools()

            tools_discovered = len(tools)

            if tools_discovered == 0:
                console.print("[yellow]⚠[/yellow] No tools found in MCP service")
                await client.close()
                return

            if verbose:
                console.print(f"[green]✓[/green] Found {tools_discovered} tools\n")
                for tool in tools:
                    console.print(f"  • {tool.name}")
                console.print()
            else:
                console.print(f"[green]✓[/green] Found {tools_discovered} tools")

            # Step 3: Create output directory
            if verbose:
                console.print("[bold]Step 3:[/bold] Creating output directory")
                console.print(f"  Path: {output_dir}")

            output_dir.mkdir(parents=True, exist_ok=True)

            if verbose:
                console.print("[green]✓[/green] Output directory ready\n")

            # Step 4: Generate test files
            if verbose:
                console.print("[bold]Step 4:[/bold] Generating test files")
            else:
                console.print("\n[cyan]Generating tests...[/cyan]")

            with Progress(
                SpinnerColumn(),
                TextColumn("[progress.description]{task.description}"),
                console=console,
            ) as progress:
                task = progress.add_task(
                    f"Generating tests for {tools_discovered} tools...", total=tools_discovered
                )

                for tool in tools:
                    try:
                        # Generate test YAML for this tool
                        test_content = _generate_tool_test(
                            tool,
                            effective_mcp_url,
                            profile,
                            auth_config,
                            include_examples,
                            output_dir,
                        )

                        # Write to file
                        safe_name = tool.name.replace("/", "_").replace(":", "_")
                        test_file = output_dir / f"{test_prefix}{safe_name}.yaml"
                        test_file.write_text(test_content)

                        tests_generated += 1

                        if verbose:
                            console.print(f"  [green]✓[/green] {test_file.name}")

                    except Exception as e:
                        error_msg = f"Failed to generate test for {tool.name}: {str(e)}"
                        errors.append(error_msg)
                        if verbose:
                            console.print(f"  [red]✗[/red] {tool.name}: {str(e)}")

                    progress.update(task, advance=1)

            # Close MCP connection
            await client.close()

            # Step 5: Summary
            console.print("\n" + "=" * 50)
            console.print("[bold green]Test Generation Complete![/bold green]\n")

            table = Table(show_header=False, box=None)
            table.add_column("Label", style="dim")
            table.add_column("Value", style="bold")

            table.add_row("Tools discovered:", str(tools_discovered))
            table.add_row("Tests generated:", f"[green]{tests_generated}[/green]")
            if errors:
                table.add_row("Errors:", f"[red]{len(errors)}[/red]")
            table.add_row("Output directory:", str(output_dir))

            console.print(table)

            if errors:
                console.print("\n[bold red]Errors:[/bold red]")
                for error in errors:
                    console.print(f"  • {error}")

            console.print("\n[bold]Next steps:[/bold]")
            console.print(f"  1. Review generated tests: [cyan]ls {output_dir}[/cyan]")
            console.print("  2. Edit tests as needed to match your requirements")
            console.print(f"  3. Run tests: [cyan]testmcpy run {output_dir}[/cyan]")
            console.print()

        except Exception as e:
            console.print(f"\n[red]Error:[/red] {str(e)}")
            if verbose:
                import traceback

                console.print("\n[dim]Traceback:[/dim]")
                console.print(traceback.format_exc())
            raise typer.Exit(1)

    asyncio.run(run_generation())


def _generate_tool_test(
    tool,
    mcp_url: str,
    profile: Optional[str],
    auth_config: Optional[dict],
    include_examples: bool,
    output_dir: Path = Path("tests/generated"),
) -> str:
    """Generate a test YAML file for a single tool."""

    # Extract required parameters from schema
    required_params = []
    optional_params = []

    schema = tool.input_schema
    if schema and "properties" in schema:
        required_list = schema.get("required", [])
        for param_name, param_info in schema["properties"].items():
            param_type = param_info.get("type", "string")
            param_desc = param_info.get("description", "")

            param_dict = {
                "name": param_name,
                "type": param_type,
                "description": param_desc,
            }

            if param_name in required_list:
                required_params.append(param_dict)
            else:
                optional_params.append(param_dict)

    # Start building the YAML content
    lines = []
    lines.append('version: "1.0"')
    lines.append(f'name: "Test Suite for {tool.name}"')
    lines.append(f'description: "Auto-generated tests for the {tool.name} MCP tool"')
    lines.append("")
    lines.append(f"# Tool: {tool.name}")
    if tool.description:
        lines.append(f"# Description: {tool.description}")
    lines.append("# Generated by: testmcpy generate")
    lines.append("")

    # Add connection info comment
    if profile:
        lines.append(f"# Profile: {profile}")
    lines.append(f"# MCP URL: {mcp_url}")
    if auth_config:
        lines.append(f"# Auth Type: {auth_config.get('type', 'none')}")
    lines.append("")

    lines.append("tests:")

    # Test 1: Basic tool discovery
    lines.append("  # Test 1: Verify tool is available")
    lines.append(f'  - name: "test_{tool.name}_exists"')
    lines.append(f'    prompt: "Use the {tool.name} tool"')
    lines.append("    evaluators:")
    lines.append('      - name: "was_mcp_tool_called"')
    lines.append("        args:")
    lines.append(f'          tool_name: "{tool.name}"')
    lines.append('      - name: "execution_successful"')
    lines.append("")

    # Test 2: Required parameters
    if required_params:
        lines.append("  # Test 2: Verify required parameters are provided")
        lines.append(f'  - name: "test_{tool.name}_required_params"')

        # Build a prompt that mentions the required parameters
        param_mentions = []
        for param in required_params:
            if param["type"] == "integer":
                param_mentions.append(f"{param['name']} 123")
            elif param["type"] == "boolean":
                param_mentions.append(f"{param['name']} true")
            elif param["type"] == "array":
                param_mentions.append(f"{param['name']} list")
            else:
                param_mentions.append(f"{param['name']} 'example'")

        prompt_params = ", ".join(param_mentions)
        lines.append(f'    prompt: "Call {tool.name} with {prompt_params}"')
        lines.append("    evaluators:")
        lines.append('      - name: "was_mcp_tool_called"')
        lines.append("        args:")
        lines.append(f'          tool_name: "{tool.name}"')

        # Check each required parameter was provided
        for param in required_params:
            lines.append('      - name: "tool_called_with_parameter"')
            lines.append("        args:")
            lines.append(f'          tool_name: "{tool.name}"')
            lines.append(f'          parameter_name: "{param["name"]}"')

        lines.append('      - name: "execution_successful"')
        lines.append("")

    # Test 3: Example test cases (if requested)
    if include_examples:
        lines.append(f"  # Test 3: Example usage of {tool.name}")
        lines.append(f'  - name: "test_{tool.name}_example"')
        lines.append(
            f'    prompt: "{_generate_example_prompt(tool, required_params, optional_params)}"'
        )
        lines.append("    evaluators:")
        lines.append('      - name: "was_mcp_tool_called"')
        lines.append("        args:")
        lines.append(f'          tool_name: "{tool.name}"')
        lines.append('      - name: "execution_successful"')
        lines.append('      - name: "within_time_limit"')
        lines.append("        args:")
        lines.append("          max_seconds: 30")
        lines.append("")

    # Add parameter reference comment
    if required_params or optional_params:
        lines.append("# Parameter Reference:")
        if required_params:
            lines.append("# Required Parameters:")
            for param in required_params:
                lines.append(
                    f"#   - {param['name']} ({param['type']}): {param.get('description', 'No description')}"
                )
        if optional_params:
            lines.append("# Optional Parameters:")
            for param in optional_params:
                lines.append(
                    f"#   - {param['name']} ({param['type']}): {param.get('description', 'No description')}"
                )
        lines.append("")

    lines.append("# How to run:")
    if profile:
        lines.append(
            f"#   testmcpy run {output_dir / f'test_{tool.name}.yaml'} --profile {profile}"
        )
    else:
        lines.append(
            f"#   testmcpy run {output_dir / f'test_{tool.name}.yaml'} --mcp-url {mcp_url}"
        )
    lines.append("#")
    lines.append("# Tips:")
    lines.append("#   - Customize prompts to match your specific use cases")
    lines.append("#   - Add more evaluators to validate specific behaviors")
    lines.append("#   - See docs/EVALUATOR_REFERENCE.md for all available evaluators")

    return "\n".join(lines)


def _generate_example_prompt(tool, required_params: list, optional_params: list) -> str:
    """Generate a natural language prompt for example test."""

    if tool.description:
        # Use the tool description to create a natural prompt
        base = tool.description
        if base.endswith("."):
            base = base[:-1]
        return f"{base} using {tool.name}"

    # Fallback: generic prompt with parameters
    if required_params:
        param_names = [p["name"] for p in required_params[:2]]  # Take first 2 params
        if len(required_params) > 2:
            return f"Use {tool.name} with {', '.join(param_names)}, and other required parameters"
        else:
            return f"Use {tool.name} with {' and '.join(param_names)}"

    return f"Execute the {tool.name} tool"


@app.command()
def smoke_test(
    profile: Optional[str] = typer.Option(
        None,
        "--profile",
        "-p",
        help="MCP service profile from .mcp_services.yaml",
    ),
    mcp_url: Optional[str] = typer.Option(
        None,
        "--mcp-url",
        help="MCP service URL (overrides profile)",
    ),
    test_all_tools: bool = typer.Option(
        True,
        "--test-all/--basic-only",
        help="Test all tools or just basic operations",
    ),
    max_tools: int = typer.Option(
        10,
        "--max-tools",
        help="Maximum number of tools to test",
    ),
    output_format: str = typer.Option(
        "table",
        "--format",
        "-f",
        help="Output format: table, json, or summary",
    ),
    save_report: Optional[str] = typer.Option(
        None,
        "--save",
        "-s",
        help="Save detailed report to file (JSON format)",
    ),
):
    """
    Run smoke tests on an MCP server.

    Performs basic health checks and tests all available tools with reasonable
    parameters to verify the MCP server is working correctly.

    Tests include:
    - Connection check
    - List tools
    - Call each tool with reasonable default parameters

    Examples:
        testmcpy smoke-test --profile prod
        testmcpy smoke-test --mcp-url http://localhost:5008/mcp
        testmcpy smoke-test --profile sandbox --basic-only
        testmcpy smoke-test --profile prod --save smoke-test-report.json
    """
    console.print(
        Panel.fit(
            "[bold cyan]MCP Server Smoke Test[/bold cyan]\n"
            "[dim]Running health checks and testing tools...[/dim]",
            border_style="cyan",
        )
    )

    # Load config with profile if specified
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
        mcp_server = cfg.get_default_mcp_server()
        auth_config = mcp_server.auth.to_dict() if mcp_server and mcp_server.auth else None
    else:
        effective_mcp_url = mcp_url or DEFAULT_MCP_URL
        auth_config = None

    if not effective_mcp_url:
        console.print("[red]Error:[/red] No MCP URL provided. Use --mcp-url or --profile")
        console.print("\nExamples:")
        console.print("  testmcpy smoke-test --mcp-url http://localhost:5008/mcp")
        console.print("  testmcpy smoke-test --profile my-profile")
        raise typer.Exit(1)

    async def run_tests():
        from testmcpy.smoke_test import run_smoke_test

        console.print(f"\n[bold]Server:[/bold] {effective_mcp_url}")
        if auth_config:
            console.print(f"[bold]Auth:[/bold] {auth_config.get('type', 'none')}")
        console.print()

        with console.status("[cyan]Running smoke tests...[/cyan]"):
            report = await run_smoke_test(
                mcp_url=effective_mcp_url,
                auth_config=auth_config,
                test_all_tools=test_all_tools,
                max_tools_to_test=max_tools,
            )

        # Display results based on format
        if output_format == "json":
            console.print(json.dumps(report.to_dict(), indent=2))
        elif output_format == "summary":
            _print_smoke_test_summary(report)
        else:  # table
            _print_smoke_test_table(report)

        # Save report if requested
        if save_report:
            with open(save_report, "w") as f:
                json.dump(report.to_dict(), f, indent=2)
            console.print(f"\n[green]✓[/green] Report saved to: {save_report}")

        # Return exit code based on success
        if report.failed > 0:
            raise typer.Exit(1)

    asyncio.run(run_tests())


def _print_smoke_test_summary(report):
    """Print summary of smoke test results."""
    # Overall status
    status_color = "green" if report.failed == 0 else "red" if report.passed == 0 else "yellow"
    status_icon = "✓" if report.failed == 0 else "✗" if report.passed == 0 else "⚠"

    console.print(f"\n[bold {status_color}]{status_icon} Smoke Test Results[/bold {status_color}]")
    console.print(f"[dim]Server: {report.server_url}[/dim]")
    console.print(f"[dim]Completed: {report.timestamp}[/dim]")
    console.print()

    # Stats
    console.print(f"[bold]Total Tests:[/bold] {report.total_tests}")
    console.print(f"[bold green]Passed:[/bold green] {report.passed}")
    console.print(f"[bold red]Failed:[/bold red] {report.failed}")
    console.print(f"[bold]Success Rate:[/bold] {report.success_rate:.1f}%")
    console.print(f"[bold]Duration:[/bold] {report.duration_ms:.0f}ms")

    # Failed tests
    if report.failed > 0:
        console.print("\n[bold red]Failed Tests:[/bold red]")
        for result in report.results:
            if not result.success:
                console.print(f"  • {result.test_name}")
                if result.error_message:
                    console.print(f"    [dim]{escape(result.error_message)}[/dim]")


def _print_smoke_test_table(report):
    """Print detailed table of smoke test results."""
    # Overall status panel
    status_color = "green" if report.failed == 0 else "red" if report.passed == 0 else "yellow"
    status_icon = "✓" if report.failed == 0 else "✗" if report.passed == 0 else "⚠"

    console.print(
        Panel.fit(
            f"[bold {status_color}]{status_icon} Smoke Test Results[/bold {status_color}]\n"
            f"[dim]Server: {report.server_url}[/dim]\n"
            f"Tests: {report.passed}/{report.total_tests} passed | "
            f"Success Rate: {report.success_rate:.1f}% | "
            f"Duration: {report.duration_ms:.0f}ms",
            border_style=status_color,
        )
    )

    # Results table
    table = Table(show_header=True, header_style="bold cyan", show_lines=True)
    table.add_column("Status", style="bold", width=8)
    table.add_column("Test Name", style="cyan")
    table.add_column("Duration", justify="right")
    table.add_column("Details")

    for result in report.results:
        status = "[green]✓ PASS[/green]" if result.success else "[red]✗ FAIL[/red]"
        duration = f"{result.duration_ms:.0f}ms"

        # Details column
        if result.success and result.details:
            if "tool_count" in result.details:
                details = f"{result.details['tool_count']} tools available"
            elif "tool" in result.details:
                details = f"Called with {len(result.details.get('parameters', {}))} params"
            else:
                details = "Success"
        elif not result.success:
            details = result.error_message or "Failed"
        else:
            details = "Success"

        table.add_row(status, result.test_name, duration, details)

    console.print()
    console.print(table)


@app.command()
def coverage(
    test_dir: Path = typer.Argument(..., help="Path to test directory to scan"),
    mcp_url: Optional[str] = typer.Option(
        None, "--mcp-url", help="MCP service URL to check live tool list"
    ),
    profile: Optional[str] = typer.Option(
        None, "--profile", help="MCP service profile from .mcp_services.yaml"
    ),
    output: Optional[Path] = typer.Option(
        None, "--output", "-o", help="Output file for coverage report"
    ),
    format: OutputFormat = typer.Option(OutputFormat.table, "--format", "-f", help="Output format"),
):
    """
    Analyze test coverage of MCP tools.

    Scans YAML test files and reports which tools are covered, identifies gaps,
    and categorizes tests by type (happy path, error, edge case, security).
    """
    from testmcpy.src.coverage_analyzer import CoverageAnalyzer

    analyzer = CoverageAnalyzer()

    # Scan test files
    test_path = Path(test_dir)
    if not test_path.is_dir():
        console.print(f"[red]Error: {test_dir} is not a directory[/red]")
        raise typer.Exit(code=1)

    with Progress(
        SpinnerColumn(),
        TextColumn("[progress.description]{task.description}"),
        console=console,
    ) as progress:
        task = progress.add_task("Scanning test files...", total=None)
        analyzer.scan_test_files(str(test_path))
        progress.update(task, completed=True)

    console.print(f"[green]Scanned {len(analyzer.test_files)} test file(s)[/green]")

    # Optionally fetch live MCP tool list
    effective_mcp_url = None
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
    elif mcp_url:
        effective_mcp_url = mcp_url
    elif DEFAULT_MCP_URL:
        effective_mcp_url = DEFAULT_MCP_URL

    if effective_mcp_url:

        async def fetch_tools():
            from testmcpy.research.test_ollama_tools import MCPServiceTester

            tester = MCPServiceTester(effective_mcp_url)
            try:
                connected = await tester.test_connection()
                if connected:
                    tools = await tester.list_tools()
                    if tools:
                        analyzer.scan_mcp_tools([{"name": t.name} for t in tools])
                        console.print(
                            f"[green]Found {len(tools)} MCP tools from {effective_mcp_url}[/green]"
                        )
                else:
                    console.print(f"[yellow]Could not connect to {effective_mcp_url}[/yellow]")
            finally:
                await tester.close()

        asyncio.run(fetch_tools())

    # Output results
    if format == OutputFormat.table:
        report_text = analyzer.generate_report()
        console.print()
        console.print(report_text)
    elif format == OutputFormat.json:
        data = analyzer.to_dict()
        console.print(Syntax(json.dumps(data, indent=2), "json"))
    elif format == OutputFormat.yaml:
        data = analyzer.to_dict()
        console.print(Syntax(yaml.dump(data, default_flow_style=False), "yaml"))

    # Save to file if requested
    if output:
        if format == OutputFormat.json:
            data = analyzer.to_dict()
            output.write_text(json.dumps(data, indent=2))
        elif format == OutputFormat.yaml:
            data = analyzer.to_dict()
            output.write_text(yaml.dump(data, default_flow_style=False))
        else:
            output.write_text(analyzer.generate_report())
        console.print(f"\n[green]Coverage report saved to {output}[/green]")


@app.command()
def compare(
    test_path: Path = typer.Argument(..., help="Path to test file or directory"),
    models: Optional[str] = typer.Option(
        None,
        "--models",
        help="Comma-separated list of provider:model pairs (e.g. 'anthropic:claude-sonnet-4-6,openai:gpt-5.4')",
    ),
    models_file: Optional[Path] = typer.Option(
        None,
        "--models-file",
        help="YAML file with model list (versioned alongside test suite)",
    ),
    mcp_url: Optional[str] = typer.Option(
        None, "--mcp-url", help="MCP service URL (overrides profile)"
    ),
    profile: Optional[str] = typer.Option(
        None, "--profile", help="MCP service profile from .mcp_services.yaml"
    ),
    output: Optional[Path] = typer.Option(None, "--output", "-o", help="Output file for results"),
    output_csv: Optional[Path] = typer.Option(
        None, "--output-csv", help="Export results as CSV (Max's dataset spec)"
    ),
    verbose: bool = typer.Option(False, "--verbose", "-v", help="Verbose output"),
):
    """
    Compare multiple LLM models against the same test suite.

    Runs all test cases against each model and produces a comparison matrix
    showing pass/fail, score, cost, tokens, and duration per model.

    Example:
        testmcpy compare tests/ --models "anthropic:claude-sonnet-4-20250514,openai:gpt-4o"
    """
    from testmcpy.src.comparison_runner import ComparisonRunner, ModelConfig

    # Parse model specs from --models or --models-file
    model_specs: list[str] = []
    if models_file and models_file.exists():
        models_data = yaml.safe_load(models_file.read_text())
        if isinstance(models_data, dict) and "models" in models_data:
            model_specs = [f"{m['provider']}:{m['model']}" for m in models_data["models"]]
        elif isinstance(models_data, list):
            model_specs = [str(m) for m in models_data]
        if verbose:
            console.print(f"[yellow]Loaded {len(model_specs)} models from {models_file}[/yellow]")
    elif models:
        model_specs = [s.strip() for s in models.split(",") if s.strip()]

    if len(model_specs) < 2:
        console.print("[red]Error: Need at least 2 models. Use --models or --models-file.[/red]")
        raise typer.Exit(code=1)

    try:
        model_configs = [ModelConfig.from_string(spec) for spec in model_specs]
    except ValueError as e:
        console.print(f"[red]Error parsing models: {e}[/red]")
        raise typer.Exit(code=1)

    # Load config with profile if specified
    if profile:
        from testmcpy.config import Config

        cfg = Config(profile=profile)
        effective_mcp_url = mcp_url or cfg.get_mcp_url()
    else:
        effective_mcp_url = mcp_url or DEFAULT_MCP_URL

    console.print(
        Panel.fit(
            "[bold cyan]MCP Testing Framework - Model Comparison[/bold cyan]\n"
            f"Comparing {len(model_configs)} models",
            border_style="cyan",
        )
    )

    for mc in model_configs:
        console.print(f"  [dim]• {mc.name}[/dim]")

    async def run_comparison():
        from testmcpy.mcp_config import load_mcp_yaml
        from testmcpy.profile_clients import get_or_create_mcp_client
        from testmcpy.src.test_runner import TestCase

        # Get authenticated MCP client
        mcp_client = None
        effective_profile = profile
        if not effective_profile:
            mcp_config = load_mcp_yaml()
            effective_profile = mcp_config.get("default")

        if effective_profile:
            try:
                mcp_client = await get_or_create_mcp_client(effective_profile)
            except Exception as e:
                console.print(f"[yellow]Warning: Could not load MCP profile: {e}[/yellow]")

        # Load test cases
        test_cases = []
        if test_path.is_file():
            with open(test_path) as f:
                if test_path.suffix == ".json":
                    data = json.load(f)
                else:
                    data = yaml.safe_load(f)

                if "tests" in data:
                    for test_data in data["tests"]:
                        test_cases.append(TestCase.from_dict(test_data))
                else:
                    test_cases.append(TestCase.from_dict(data))

        elif test_path.is_dir():
            for pattern in ["*.yaml", "*.yml", "*.json"]:
                for file in test_path.rglob(pattern):
                    if any(part.startswith(".") for part in file.relative_to(test_path).parts):
                        continue
                    with open(file) as f:
                        if file.suffix == ".json":
                            data = json.load(f)
                        else:
                            data = yaml.safe_load(f)
                        if data is None:
                            continue
                        if "tests" in data:
                            for test_data in data["tests"]:
                                test_cases.append(TestCase.from_dict(test_data))
                        elif "prompt" in data:
                            test_cases.append(TestCase.from_dict(data))

        if not test_cases:
            console.print("[red]No test cases found.[/red]")
            raise typer.Exit(code=1)

        console.print(f"\n[bold]Found {len(test_cases)} test case(s)[/bold]")

        # Run comparison
        runner = ComparisonRunner(
            models=model_configs,
            mcp_url=effective_mcp_url,
            mcp_client=mcp_client,
            verbose=verbose,
        )

        with Progress(
            SpinnerColumn(),
            TextColumn("[progress.description]{task.description}"),
            console=console,
        ) as progress:
            for mc in model_configs:
                progress.add_task(f"Running tests against {mc.name}...", total=None)

            results = await runner.run(test_cases)

        # Display comparison matrix
        report_md = runner.generate_comparison_report(results)
        console.print()
        console.print(report_md)

        # Summary per model
        console.print("\n[bold]Per-Model Summary:[/bold]")
        for cr in results:
            status_color = "green" if cr.passed == cr.total_tests else "yellow"
            console.print(
                f"  [{status_color}]{cr.model.name}[/{status_color}]: "
                f"{cr.passed}/{cr.total_tests} passed, "
                f"avg score {cr.avg_score * 100:.0f}%, "
                f"${cr.total_cost:.4f}, "
                f"{cr.total_duration:.1f}s"
            )

        # Save output
        if output:
            if output.suffix == ".json":
                import json as json_mod

                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(json_mod.dumps(runner.to_dict(), indent=2))
            elif output.suffix in (".md", ".markdown"):
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(report_md)
            else:
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(report_md)
            console.print(f"\n[green]Comparison report saved to {output}[/green]")

        # CSV export
        if output_csv:
            output_csv.parent.mkdir(parents=True, exist_ok=True)
            csv_str = runner.to_csv(results, test_cases)
            output_csv.write_text(csv_str)
            console.print(f"[green]CSV dataset saved to {output_csv}[/green]")

    asyncio.run(run_comparison())
