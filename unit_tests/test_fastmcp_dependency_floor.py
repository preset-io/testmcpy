"""Guards the fastmcp dependency window declared in pyproject.toml.

fastmcp < 3.2.0 is affected by GHSA-vv7q-7jx5-f767, GHSA-rww4-4w9c-7733 and
GHSA-m8x7-r2rg-vh5g; 3.0.0-3.4.9 by GHSA-7xgj-8392-5q4r; and 3.4.17/3.4.18
harden the OAuth client's stored-token refresh that testmcpy's storage adapter
implements. fastmcp 4.x moves to mcp>=2, outside testmcpy's mcp<2 bound and
openai-agents 0.17.x's. These assertions keep every install path inside that window and
keep the storage backend's own dependencies declared (fastmcp 3.x stopped
pulling them in transitively).
"""

from __future__ import annotations

import re
from importlib.metadata import version
from pathlib import Path
from typing import Any

from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet
from packaging.version import Version

try:  # Python >= 3.11
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - exercised on the 3.10 CI leg
    import tomli as tomllib  # type: ignore[no-redef]

REPO_ROOT = Path(__file__).resolve().parents[1]

FASTMCP_FLOOR = Version("3.4.18")
# Versions that must never satisfy the declared range.
FORBIDDEN_FASTMCP = ["2.14.5", "3.1.1", "3.2.0", "3.4.9", "3.4.10", "3.4.16", "3.4.17", "4.0.0"]


def _project() -> dict[str, Any]:
    return tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]


def _requirement(name: str, requirements: list[str]) -> Requirement:
    matches = [Requirement(r) for r in requirements if Requirement(r).name == name]
    assert len(matches) == 1, f"expected exactly one {name} requirement, got {matches}"
    return matches[0]


def _all_requirement_strings() -> list[str]:
    project = _project()
    requirements = list(project["dependencies"])
    for extra in project.get("optional-dependencies", {}).values():
        requirements.extend(extra)
    return requirements


def test_fastmcp_range_excludes_vulnerable_and_incompatible_releases():
    spec = _requirement("fastmcp", _project()["dependencies"]).specifier

    assert FASTMCP_FLOOR in spec
    for forbidden in FORBIDDEN_FASTMCP:
        assert Version(forbidden) not in spec, f"fastmcp {forbidden} must be excluded"


def test_fastmcp_is_only_declared_once():
    # An extra that re-declares fastmcp with a looser range would let the
    # resolver pick a vulnerable release for that install path.
    names = [Requirement(r).name for r in _all_requirement_strings()]
    assert names.count("fastmcp") == 1


def test_mcp_window_still_matches_fastmcp_3():
    mcp_spec = _requirement("mcp", _project()["dependencies"]).specifier
    # fastmcp 3.4.x requires mcp>=1.24.0,<2.0; openai-agents 0.17.x needs <2.
    assert Version("1.24.0") in mcp_spec
    assert Version("2.0.0") not in mcp_spec


def test_oauth_storage_backend_dependencies_are_declared():
    deps = _project()["dependencies"]
    key_value = _requirement("py-key-value-aio", deps)
    assert "disk" not in key_value.extras
    # Same major line fastmcp 3.x requires, so one py-key-value-aio resolves.
    assert key_value.specifier == SpecifierSet(">=0.4.4,<0.5.0")
    _requirement("cryptography", deps)
    _requirement("filelock", deps)


def test_no_install_path_requests_diskcache():
    requirements = (REPO_ROOT / "requirements.txt").read_text().splitlines()
    for raw in _all_requirement_strings() + requirements:
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        req = Requirement(line)
        assert req.name.lower() != "diskcache"
        if req.name.lower().replace("_", "-") == "py-key-value-aio":
            assert not {"disk", "all"}.intersection(req.extras)


def test_requirements_txt_floor_matches_pyproject():
    line = next(
        raw.split("#", 1)[0].strip()
        for raw in (REPO_ROOT / "requirements.txt").read_text(encoding="utf-8").splitlines()
        if re.match(r"\s*fastmcp\b", raw)
    )
    assert (
        Requirement(line).specifier == _requirement("fastmcp", _project()["dependencies"]).specifier
    )


def test_installed_environment_satisfies_declared_range():
    spec = _requirement("fastmcp", _project()["dependencies"]).specifier
    assert Version(version("fastmcp")) in spec
