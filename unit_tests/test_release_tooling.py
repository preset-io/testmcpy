"""Guards the tag-driven PyPI Trusted Publishing release path.

Covers four things that together make a release safe:

* ``scripts/release_check.py``  -- tag/version validation and artifact verification
* ``scripts/update_homebrew_formula.py`` -- formula url+sha256 sync
* ``.github/workflows/publish.yml`` -- privilege separation, pinning, ordering, and the
  real shell of the verify / dependency-gate steps (executed, not just inspected)
* ``scripts/publish.sh`` -- prepares and tags a release but never uploads

Nothing here talks to PyPI, TestPyPI or GitHub; HTTP is served from localhost.
"""

from __future__ import annotations

import hashlib
import http.server
import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import threading
import zipfile
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = REPO_ROOT / ".github/workflows/publish.yml"
PUBLISH_SH = REPO_ROOT / "scripts/publish.sh"


def _load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, REPO_ROOT / "scripts" / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


release_check = _load("release_check")
update_formula = _load("update_homebrew_formula")


# --------------------------------------------------------------------------- helpers


def _write_repo(
    root: Path, *, main: str = "0.2.0", probe: str = "0.1.0", pin: str = ">=0.1.0,<0.2.0"
) -> None:
    (root / "oauth-probe").mkdir(parents=True, exist_ok=True)
    (root / "pyproject.toml").write_text(
        f'[project]\nname = "testmcpy"\nversion = "{main}"\n'
        f'dependencies = [\n    "testmcpy-oauth-probe{pin}",\n    "httpx>=0.27",\n]\n'
    )
    (root / "oauth-probe" / "pyproject.toml").write_text(
        f'[project]\nname = "testmcpy-oauth-probe"\nversion = "{probe}"\ndependencies = []\n'
    )


_UI_BUNDLE_FILES = ("testmcpy/ui/dist/index.html", "testmcpy/ui/dist/assets/index-abc123.js")


def _fake_dist(
    directory: Path,
    name: str,
    version: str,
    *,
    meta_version: str | None = None,
    ui_bundle: bool = True,
    wheel_ui_bundle: bool | None = None,
    sdist_ui_bundle: bool | None = None,
) -> None:
    """A minimal wheel + sdist with real, parseable metadata.

    ``testmcpy`` artifacts carry the built web UI unless ``ui_bundle`` is False (or the
    wheel/sdist is overridden individually), like a real release build.
    """
    directory.mkdir(parents=True, exist_ok=True)
    stem = name.replace("-", "_")
    metadata = f"Metadata-Version: 2.1\nName: {name}\nVersion: {meta_version or version}\n\nbody\n"
    is_main = name == "testmcpy"
    in_wheel = is_main and (ui_bundle if wheel_ui_bundle is None else wheel_ui_bundle)
    in_sdist = is_main and (ui_bundle if sdist_ui_bundle is None else sdist_ui_bundle)
    with zipfile.ZipFile(directory / f"{stem}-{version}-py3-none-any.whl", "w") as wheel:
        wheel.writestr(f"{stem}-{version}.dist-info/METADATA", metadata)
        for member in _UI_BUNDLE_FILES if in_wheel else ():
            wheel.writestr(member, "x")
    with tarfile.open(directory / f"{stem}-{version}.tar.gz", "w:gz") as sdist:
        files = {f"{stem}-{version}/PKG-INFO": metadata.encode()}
        for member in _UI_BUNDLE_FILES if in_sdist else ():
            files[f"{stem}-{version}/{member}"] = b"x"
        for member_name, data in files.items():
            info = tarfile.TarInfo(member_name)
            info.size = len(data)
            sdist.addfile(info, io.BytesIO(data))


def _write_release_dir(
    release: Path, plan: dict[str, Any], *, versions: dict[str, str] | None = None
) -> None:
    release.mkdir(parents=True, exist_ok=True)
    (release / "plan.json").write_text(json.dumps(plan))
    for dist in plan["distributions"]:
        version = (versions or {}).get(dist["name"], dist["version"])
        _fake_dist(release / dist["dir"], dist["name"], version)
    sums = subprocess.run(
        "find . -type f ! -name SHA256SUMS | sort | xargs sha256sum",
        shell=True,
        cwd=release,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    (release / "SHA256SUMS").write_text(sums)


PROBE = {"name": "testmcpy-oauth-probe", "version": "0.1.0", "dir": "probe"}
MAIN = {"name": "testmcpy", "version": "0.2.0", "dir": "testmcpy"}


def _plan(tag: str, *dists: dict[str, str]) -> dict[str, Any]:
    return {
        "tag": tag,
        "probe_version": "0.1.0",
        "probe_requirement": ">=0.1.0,<0.2.0",
        "distributions": list(dists),
    }


@pytest.fixture
def pypi(monkeypatch: pytest.MonkeyPatch) -> set[tuple[str, str]]:
    """Stand-in for 'what is already on PyPI'; tests add (name, version) pairs."""
    released: set[tuple[str, str]] = set()
    monkeypatch.setattr(
        release_check, "pypi_has_version", lambda name, version, **_: (name, version) in released
    )
    return released


# --------------------------------------------------------------- tag / version planning


def test_main_tag_releases_probe_first_when_probe_is_unpublished(
    tmp_path: Path, pypi: set[tuple[str, str]]
) -> None:
    _write_repo(tmp_path)
    plan = release_check.build_plan(tmp_path, "v0.2.0")
    assert [d["name"] for d in plan["distributions"]] == ["testmcpy-oauth-probe", "testmcpy"]
    assert plan["probe_version"] == "0.1.0"


def test_independent_versions_skip_an_already_published_probe(
    tmp_path: Path, pypi: set[tuple[str, str]]
) -> None:
    """testmcpy 0.2.0 against an unchanged probe 0.1.0 must not re-upload the probe."""
    _write_repo(tmp_path)
    pypi.add(("testmcpy-oauth-probe", "0.1.0"))
    plan = release_check.build_plan(tmp_path, "v0.2.0")
    assert [d["name"] for d in plan["distributions"]] == ["testmcpy"]


def test_probe_only_tag_is_rejected(tmp_path: Path, pypi: set[tuple[str, str]]) -> None:
    """The `pypi` environment admits `v*` tags only, so `oauth-probe-v*` is not a release tag."""
    _write_repo(tmp_path, probe="0.1.3")
    with pytest.raises(release_check.ReleaseError, match="does not match"):
        release_check.build_plan(tmp_path, "oauth-probe-v0.1.3")


def test_an_unpublished_probe_is_released_with_the_next_main_tag(
    tmp_path: Path, pypi: set[tuple[str, str]]
) -> None:
    _write_repo(tmp_path, probe="0.1.3", pin=">=0.1.0,<0.2.0")
    plan = release_check.build_plan(tmp_path, "v0.2.0")
    assert [(d["name"], d["version"]) for d in plan["distributions"]] == [
        ("testmcpy-oauth-probe", "0.1.3"),
        ("testmcpy", "0.2.0"),
    ]


@pytest.mark.parametrize(
    "tag",
    [
        "v0.2.1",  # newer than the tree
        "v0.1.9",  # older than the tree
        "v1.0.0",
        "v0.2.0.1",
    ],
)
def test_tag_that_disagrees_with_the_package_version_fails(
    tmp_path: Path, pypi: set[tuple[str, str]], tag: str
) -> None:
    _write_repo(tmp_path)
    with pytest.raises(release_check.ReleaseError, match="mismatched|does not match"):
        release_check.build_plan(tmp_path, tag)


@pytest.mark.parametrize(
    "tag",
    [
        "0.2.0",
        "v0.2",
        "v0.2.0-beta",
        "vX.Y.Z",
        "release-0.2.0",
        "oauth-probe-0.1.0",
        "oauth-probe-v0.1.0",  # probe-only tags are not accepted
        "oauth-probe-v0.2.0",
        "v0.2.0 ",
        "",
    ],
)
def test_malformed_tags_are_rejected(tmp_path: Path, pypi: set[tuple[str, str]], tag: str) -> None:
    _write_repo(tmp_path)
    with pytest.raises(release_check.ReleaseError, match="does not match"):
        release_check.build_plan(tmp_path, tag)


def test_prerelease_tags_are_supported(tmp_path: Path, pypi: set[tuple[str, str]]) -> None:
    _write_repo(tmp_path, main="0.3.0rc1")
    plan = release_check.build_plan(tmp_path, "v0.3.0rc1")
    assert plan["distributions"][-1]["version"] == "0.3.0rc1"


def test_releasing_a_version_already_on_pypi_fails(
    tmp_path: Path, pypi: set[tuple[str, str]]
) -> None:
    _write_repo(tmp_path)
    pypi.add(("testmcpy", "0.2.0"))
    with pytest.raises(release_check.ReleaseError, match="already on PyPI"):
        release_check.build_plan(tmp_path, "v0.2.0")


def test_pin_that_excludes_the_in_tree_probe_fails(
    tmp_path: Path, pypi: set[tuple[str, str]]
) -> None:
    """Bumping the probe past testmcpy's pin would publish an uninstallable testmcpy."""
    _write_repo(tmp_path, probe="0.2.0", pin=">=0.1.0,<0.2.0")
    with pytest.raises(release_check.ReleaseError, match="excludes the in-tree"):
        release_check.build_plan(tmp_path, "v0.2.0")


def test_the_real_tree_plans_cleanly(pypi: set[tuple[str, str]]) -> None:
    """Whatever versions are in the tree, their own tags must validate."""
    main = release_check.read_project(REPO_ROOT)["version"]
    probe = release_check.read_project(REPO_ROOT, "oauth-probe")["version"]
    assert release_check.build_plan(REPO_ROOT, f"v{main}")["distributions"][-1]["version"] == main
    plan = release_check.build_plan(REPO_ROOT, f"v{main}")
    assert plan["probe_version"] == probe


def test_pypi_lookup_distinguishes_missing_from_broken() -> None:
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            status = {"/pypi/pkg/1.0/json": 200, "/pypi/pkg/2.0/json": 404}.get(self.path, 503)
            self.send_response(status)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *_: object) -> None:
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        assert release_check.pypi_has_version("pkg", "1.0", index=base) is True
        assert release_check.pypi_has_version("pkg", "2.0", index=base) is False
        with pytest.raises(release_check.ReleaseError, match="HTTP 503"):
            release_check.pypi_has_version("pkg", "3.0", index=base)  # never guess on errors
    finally:
        server.shutdown()


# -------------------------------------------------------------------- artifact verification


def test_verify_dists_accepts_matching_artifacts(tmp_path: Path) -> None:
    plan = _plan("v0.2.0", PROBE, MAIN)
    _write_release_dir(tmp_path, plan)
    release_check.verify_dists(plan, tmp_path)


def test_verify_dists_rejects_a_wrong_version_inside_the_metadata(tmp_path: Path) -> None:
    """Filenames can lie; the version that pip reads is in the metadata."""
    plan = _plan("v0.2.0", MAIN)
    release = tmp_path / "release"
    release.mkdir()
    _fake_dist(release / "testmcpy", "testmcpy", "0.2.0", meta_version="0.1.9")
    with pytest.raises(release_check.ReleaseError, match="metadata says"):
        release_check.verify_dists(plan, release)


def test_verify_dists_rejects_a_stale_artifact_version(tmp_path: Path) -> None:
    plan = _plan("v0.2.0", MAIN)
    release = tmp_path / "release"
    release.mkdir()
    _fake_dist(release / "testmcpy", "testmcpy", "0.1.9")
    with pytest.raises(release_check.ReleaseError, match="not testmcpy 0.2.0|are not"):
        release_check.verify_dists(plan, release)


def test_verify_dists_rejects_unplanned_or_missing_files(tmp_path: Path) -> None:
    plan = _plan("v0.2.0", MAIN)
    _write_release_dir(tmp_path, plan)
    _fake_dist(tmp_path / "probe", "testmcpy-oauth-probe", "0.1.0")  # rides along uninvited
    with pytest.raises(release_check.ReleaseError, match="do not match plan"):
        release_check.verify_dists(plan, tmp_path)

    shutil.rmtree(tmp_path / "probe")
    next((tmp_path / "testmcpy").glob("*.tar.gz")).unlink()
    with pytest.raises(release_check.ReleaseError, match="exactly one wheel and one sdist"):
        release_check.verify_dists(plan, tmp_path)


@pytest.mark.parametrize(
    ("wheel_has", "sdist_has", "broken"),
    [(False, True, "whl"), (True, False, "tar.gz"), (False, False, "whl")],
)
def test_verify_dists_rejects_a_testmcpy_release_without_the_built_web_ui(
    tmp_path: Path, wheel_has: bool, sdist_has: bool, broken: str
) -> None:
    """The UI is built by npm and git-ignored: a clean checkout builds a UI-less wheel."""
    plan = _plan("v0.2.0", MAIN)
    release = tmp_path / "release"
    release.mkdir()
    _fake_dist(
        release / "testmcpy",
        "testmcpy",
        "0.2.0",
        wheel_ui_bundle=wheel_has,
        sdist_ui_bundle=sdist_has,
    )
    with pytest.raises(
        release_check.ReleaseError, match=rf"{broken} does not contain the built web UI"
    ):
        release_check.verify_dists(plan, release)


def test_verify_dists_requires_assets_not_just_index_html(tmp_path: Path) -> None:
    plan = _plan("v0.2.0", MAIN)
    release = tmp_path / "release"
    _fake_dist(release / "testmcpy", "testmcpy", "0.2.0", ui_bundle=False)
    wheel = next((release / "testmcpy").glob("*.whl"))
    with zipfile.ZipFile(wheel, "a") as archive:
        archive.writestr("testmcpy/ui/dist/index.html", "x")
    with pytest.raises(release_check.ReleaseError, match="does not contain the built web UI"):
        release_check.verify_dists(plan, release)


def test_verify_dists_does_not_ask_the_probe_for_a_web_ui(tmp_path: Path) -> None:
    plan = _plan("v0.2.0", PROBE)
    release = tmp_path / "release"
    _fake_dist(release / "probe", "testmcpy-oauth-probe", "0.1.0")
    release_check.verify_dists(plan, release)


@pytest.mark.skipif(
    not (shutil.which("python") and importlib.util.find_spec("build")),
    reason="`build` is not installed",
)
def test_real_builds_of_both_distributions_verify(tmp_path: Path) -> None:
    """Build the actual projects (no network: setuptools is already installed)."""
    if importlib.util.find_spec("setuptools") is None or importlib.util.find_spec("wheel") is None:
        pytest.skip("offline build needs setuptools and wheel installed")
    main = release_check.read_project(REPO_ROOT)["version"]
    probe = release_check.read_project(REPO_ROOT, "oauth-probe")["version"]
    plan = _plan(
        f"v{main}",
        {"name": "testmcpy-oauth-probe", "version": probe, "dir": "probe"},
        {"name": "testmcpy", "version": main, "dir": "testmcpy"},
    )
    for dist in plan["distributions"]:
        source = REPO_ROOT / "oauth-probe" if dist["dir"] == "probe" else REPO_ROOT
        subprocess.run(
            [
                sys.executable,
                "-m",
                "build",
                "--no-isolation",
                str(source),
                "--outdir",
                str(tmp_path / dist["dir"]),
            ],
            check=True,
            capture_output=True,
        )
    # The UI bundle is git-ignored; only demand it when this tree has been built.
    release_check.verify_dists(
        plan, tmp_path, require_ui_bundle=(REPO_ROOT / "testmcpy/ui/dist/index.html").exists()
    )


# ------------------------------------------------------------------- Homebrew formula sync

FORMULA = """class Testmcpy < Formula
  desc "demo"
  url "https://files.example.test/old/testmcpy-0.1.0.tar.gz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "Apache-2.0"
end
"""


def _sdist_bytes(
    name: str = "testmcpy", version: str = "0.2.0", pkg_version: str | None = None
) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        data = (
            f"Metadata-Version: 2.1\nName: {name}\nVersion: {pkg_version or version}\n\n".encode()
        )
        info = tarfile.TarInfo(f"{name}-{version}/PKG-INFO")
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


class _PyPI:
    """Tiny fake PyPI: JSON metadata + file download, with per-test overrides."""

    def __init__(self) -> None:
        self.routes: dict[str, tuple[int, bytes]] = {}
        self.metadata_hits = 0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                if self.path.endswith("/json"):
                    outer.metadata_hits += 1
                status, body = outer.routes.get(self.path, (404, b"{}"))
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_: object) -> None:
                pass

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def publish(
        self,
        version: str,
        payload: bytes,
        *,
        digest: str | None = None,
        file_status: int = 200,
        file_body: bytes | None = None,
    ) -> None:
        file_path = f"/files/testmcpy-{version}.tar.gz"
        meta = {
            "urls": [
                {
                    "packagetype": "sdist",
                    "url": f"{self.base}{file_path}",
                    "digests": {"sha256": digest or hashlib.sha256(payload).hexdigest()},
                }
            ]
        }
        self.routes[f"/pypi/testmcpy/{version}/json"] = (200, json.dumps(meta).encode())
        self.routes[file_path] = (file_status, payload if file_body is None else file_body)


@pytest.fixture
def fake_pypi() -> Iterator[_PyPI]:
    server = _PyPI()
    yield server
    server.server.shutdown()


def _formula(tmp_path: Path) -> Path:
    path = tmp_path / "testmcpy.rb"
    path.write_text(FORMULA)
    return path


def test_formula_url_and_sha_are_both_derived_from_the_real_sdist(
    tmp_path: Path, fake_pypi: _PyPI
) -> None:
    payload = _sdist_bytes()
    fake_pypi.publish("0.2.0", payload)
    formula = _formula(tmp_path)

    assert update_formula.update_formula(formula, "0.2.0", index=fake_pypi.base, attempts=1) is True

    text = formula.read_text()
    assert f'url "{fake_pypi.base}/files/testmcpy-0.2.0.tar.gz"' in text
    assert f'sha256 "{hashlib.sha256(payload).hexdigest()}"' in text
    assert "0.1.0" not in text, "the old url must not survive: url and sha256 move together"
    assert 'license "Apache-2.0"' in text  # untouched

    assert (
        update_formula.update_formula(formula, "0.2.0", index=fake_pypi.base, attempts=1) is False
    )


@pytest.mark.parametrize(
    "case",
    ["http_error", "empty_body", "digest_mismatch", "not_a_tarball", "wrong_version", "wrong_name"],
)
def test_formula_is_left_untouched_by_any_invalid_download(
    tmp_path: Path, fake_pypi: _PyPI, case: str
) -> None:
    good = _sdist_bytes()
    if case == "http_error":
        fake_pypi.publish("0.2.0", good, file_status=500)
    elif case == "empty_body":
        fake_pypi.publish("0.2.0", b"", digest=hashlib.sha256(b"").hexdigest())
    elif case == "digest_mismatch":
        fake_pypi.publish("0.2.0", good, digest="f" * 64)
    elif case == "not_a_tarball":
        junk = b"<html>CDN error page</html>"
        fake_pypi.publish("0.2.0", junk)
    elif case == "wrong_version":
        fake_pypi.publish("0.2.0", _sdist_bytes(pkg_version="0.1.0"))
    else:
        fake_pypi.publish("0.2.0", _sdist_bytes(name="other"))
    formula = _formula(tmp_path)

    with pytest.raises(update_formula.FormulaError):
        update_formula.update_formula(formula, "0.2.0", index=fake_pypi.base, attempts=1)
    assert formula.read_text() == FORMULA

    assert (
        update_formula.main(
            ["0.2.0", "--formula", str(formula), "--index", fake_pypi.base, "--attempts", "1"]
        )
        == 1
    ), "the CLI (what the workflow runs) must exit non-zero, not report success"


def test_formula_sync_waits_for_pypi_to_publish_the_release(
    tmp_path: Path, fake_pypi: _PyPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(update_formula.time, "sleep", lambda _: None)
    payload = _sdist_bytes()
    formula = _formula(tmp_path)
    original_get = update_formula._get
    calls = {"n": 0}

    def flaky(url: str) -> bytes:
        calls["n"] += 1
        if calls["n"] == 1:
            raise update_formula.FormulaError(f"GET {url} returned HTTP 404")
        return bytes(original_get(url))

    fake_pypi.publish("0.2.0", payload)
    monkeypatch.setattr(update_formula, "_get", flaky)
    assert update_formula.update_formula(
        formula, "0.2.0", index=fake_pypi.base, attempts=3, delay=0
    )

    # ... but a release that never appears is an error, not a skip.
    monkeypatch.setattr(update_formula, "_get", original_get)
    with pytest.raises(update_formula.FormulaError, match="404"):
        update_formula.update_formula(
            _formula(tmp_path), "9.9.9", index=fake_pypi.base, attempts=2, delay=0
        )


def test_formula_with_ambiguous_url_lines_is_rejected(tmp_path: Path, fake_pypi: _PyPI) -> None:
    fake_pypi.publish("0.2.0", _sdist_bytes())
    formula = tmp_path / "testmcpy.rb"
    formula.write_text(FORMULA + '  url "https://example.test/second.tar.gz"\n')
    with pytest.raises(update_formula.FormulaError, match="exactly one"):
        update_formula.update_formula(formula, "0.2.0", index=fake_pypi.base, attempts=1)


# ------------------------------------------------------------------------- workflow shape


def _workflow() -> dict[Any, Any]:
    workflow: dict[Any, Any] = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    return workflow


def _steps(job: str) -> list[dict[str, Any]]:
    return list(_workflow()["jobs"][job]["steps"])


def test_workflow_is_triggered_only_by_release_tags() -> None:
    triggers = _workflow()[True]  # PyYAML parses the bare key `on` as boolean True
    assert set(triggers) == {"push"}, "no release/workflow_dispatch/PR triggers"
    # The `pypi` environment's deployment policy admits only `v*` tags; any other tag
    # trigger would start a run that is rejected at the environment gate.
    assert triggers["push"]["tags"] == ["v*"]
    assert "branches" not in triggers["push"]


def test_workflow_consumes_no_pypi_token_or_twine() -> None:
    text = WORKFLOW.read_text(encoding="utf-8")
    code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    for forbidden in ("PYPI_API_TOKEN", "TWINE_", "twine upload", "secrets.", "password"):
        assert forbidden not in code, f"publish.yml must not reference {forbidden!r}"


def test_oidc_is_scoped_to_the_publish_job_only() -> None:
    workflow = _workflow()
    assert workflow["permissions"] == {}, "default token must start with no permissions"
    jobs = workflow["jobs"]
    assert set(jobs) == {"build", "publish", "homebrew"}
    assert jobs["publish"]["permissions"] == {"id-token": "write"}
    assert jobs["build"]["permissions"] == {"contents": "read"}
    assert jobs["homebrew"]["permissions"] == {"contents": "write", "pull-requests": "write"}
    for name in ("build", "homebrew"):
        assert "id-token" not in jobs[name]["permissions"]
        assert "environment" not in jobs[name]


def test_publish_job_is_approval_gated_and_runs_no_repository_code() -> None:
    job = _workflow()["jobs"]["publish"]
    assert job["environment"]["name"] == "pypi"
    assert job["needs"] == "build"

    uses = [step["uses"].split("@")[0] for step in job["steps"] if "uses" in step]
    assert set(uses) == {"actions/download-artifact", "pypa/gh-action-pypi-publish"}, (
        "the OIDC job must not check out or set up anything: it verifies and uploads"
    )
    for step in job["steps"]:
        run = step.get("run", "")
        assert "scripts/" not in run and "pip install" not in run, (
            "code from the repository or from PyPI must never run in the job that can mint "
            f"a PyPI upload token: {step.get('name')}"
        )


def test_every_action_is_pinned_to_a_full_commit_sha_with_a_version_comment() -> None:
    text = WORKFLOW.read_text(encoding="utf-8")
    uses = re.findall(r"^\s*(?:-\s+)?uses:\s*(\S+)(.*)$", text, flags=re.MULTILINE)
    assert uses
    for ref, rest in uses:
        assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", ref), f"{ref} is not pinned by SHA"
        assert re.match(r"\s*#\s*v\d", rest), f"{ref} needs its version in a trailing comment"
    assert any(ref.startswith("pypa/gh-action-pypi-publish@") for ref, _ in uses)


def test_publish_order_is_probe_then_dependency_gate_then_testmcpy() -> None:
    steps = _steps("publish")
    names = [step["name"] for step in steps]
    probe = names.index("Publish testmcpy-oauth-probe to PyPI")
    gate = names.index("Verify the probe dependency is installable from PyPI")
    main = names.index("Publish testmcpy to PyPI")
    assert probe < gate < main, "testmcpy hard-depends on the probe; it must go up last"
    assert steps[probe]["with"]["packages-dir"] == "release/probe/"
    assert steps[main]["with"]["packages-dir"] == "release/testmcpy/"
    for index in (probe, main):
        assert "skip-existing" not in steps[index]["with"], (
            "skip-existing would hide an artifact that differs from what is on PyPI"
        )


def test_build_job_validates_tests_builds_and_hands_off_by_artifact() -> None:
    steps = _steps("build")
    runs = "\n".join(step.get("run", "") for step in steps)
    for expected in (
        "release_check.py plan",
        "release_check.py build",
        "release_check.py verify-dists",
        "twine check --strict",
        "pytest",
        "pip check",
    ):
        assert expected in runs, f"build job no longer does `{expected}`"
    upload = next(s for s in steps if s.get("uses", "").startswith("actions/upload-artifact"))
    download = next(
        s for s in _steps("publish") if s.get("uses", "").startswith("actions/download-artifact")
    )
    assert upload["with"]["name"] == download["with"]["name"]
    assert upload["with"]["if-no-files-found"] == "error"
    assert _workflow()["jobs"]["homebrew"]["needs"] == ["build", "publish"]


def test_build_job_builds_the_web_ui_before_building_the_distributions() -> None:
    """The wheel ships ui/dist, which is git-ignored: a clean checkout has to build it."""
    steps = _steps("build")
    node = next(
        i for i, s in enumerate(steps) if s.get("uses", "").startswith("actions/setup-node@")
    )
    ui = next(i for i, s in enumerate(steps) if "npm run build" in s.get("run", ""))
    dists = next(i for i, s in enumerate(steps) if "release_check.py build" in s.get("run", ""))
    assert node < ui < dists
    assert "npm ci" in steps[ui]["run"], "install from the lockfile, never `npm install`"
    assert "testmcpy/ui" in steps[ui]["run"]
    assert "cache" not in steps[node].get("with", {}), "no cache in the privileged release path"


def test_homebrew_job_cannot_swallow_failures() -> None:
    steps = _steps("homebrew")
    runs = "\n".join(step.get("run", "") for step in steps)
    assert "update_homebrew_formula.py" in runs
    assert "|| true" not in runs and "|| echo" not in runs, (
        "a failed download or push must fail the job, not be reported as success"
    )
    assert "HEAD:main" not in runs and "origin main" not in runs.replace("pull --rebase", ""), (
        "main is protected: the job must open a PR, never push to main"
    )
    for step in steps:
        assert "continue-on-error" not in step and "if" not in step, step.get("name")


def test_homebrew_job_asks_for_no_more_than_a_branch_push_and_a_pr() -> None:
    job = _workflow()["jobs"]["homebrew"]
    assert job["permissions"] == {"contents": "write", "pull-requests": "write"}
    assert "environment" not in job
    checkout = next(s for s in job["steps"] if s.get("uses", "").startswith("actions/checkout@"))
    assert checkout["with"] == {"ref": "main"}


# --------------------------------- executing the real homebrew shell steps against a local git

_FORMULA_STEP = "Update Formula/testmcpy.rb from the released sdist"
_PR_STEP = "Commit the formula to a release branch and open a PR"
_STUB_GH = """#!/bin/sh
echo "$@" >> "$GH_STUB_LOG"
case "$1 $2" in
  "pr list") [ -n "$GH_STUB_EXISTING" ] && echo "$GH_STUB_EXISTING"; exit 0 ;;
  "pr create") [ -n "$GH_STUB_CREATE_FAIL" ] && { echo "GraphQL: not permitted" >&2; exit 1; }
               echo "https://github.com/example/repo/pull/1"; exit 0 ;;
esac
exit 99
"""


def _git(cwd: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, check=True, timeout=60
    )
    return result.stdout.strip()


class _HomebrewRepo:
    """A checkout of `main` (old formula) with a bare origin and a stub `gh` on PATH."""

    def __init__(self, tmp_path: Path) -> None:
        self.origin = tmp_path / "origin.git"
        self.work = tmp_path / "work"
        self.log = tmp_path / "gh.log"
        self.log.write_text("")
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir()
        gh = bin_dir / "gh"
        gh.write_text(_STUB_GH)
        gh.chmod(0o755)
        self.bin = bin_dir
        _git(tmp_path, "init", "--bare", "-b", "main", str(self.origin))
        _git(tmp_path, "clone", str(self.origin), str(self.work))
        _git(self.work, "config", "user.name", "t")
        _git(self.work, "config", "user.email", "t@example.test")
        (self.work / "Formula").mkdir()
        (self.work / "Formula/testmcpy.rb").write_text(FORMULA)
        _git(self.work, "add", "Formula/testmcpy.rb")
        _git(self.work, "commit", "-m", "base")
        _git(self.work, "push", "origin", "HEAD:main")
        shutil.copy(REPO_ROOT / "scripts/update_homebrew_formula.py", self.work / "update.py")

    def set_formula(self, text: str) -> None:
        (self.work / "Formula/testmcpy.rb").write_text(text)

    def run(self, step: str, **extra: str) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "VERSION": "v0.2.0",
            "GITHUB_REF_NAME": "v0.2.0",
            "GH_TOKEN": "stub",
            "GH_REPO": "example/repo",
            "RUN_URL": "https://github.com/example/repo/actions/runs/1",
            "GH_STUB_LOG": str(self.log),
            "GH_STUB_EXISTING": "",
            "GH_STUB_CREATE_FAIL": "",
            **extra,
        }
        script = self.work / "step.sh"
        # GitHub runs `run:` steps with `bash -e`; the steps add `pipefail` themselves.
        script.write_text("set -e\n" + _step_run("homebrew", step))
        return subprocess.run(
            ["bash", str(script)],
            cwd=self.work,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def update_formula_step(self, index: str) -> subprocess.CompletedProcess[str]:
        """The real update step, pointed at the fake PyPI instead of pypi.org."""
        run = _step_run("homebrew", _FORMULA_STEP)
        assert "scripts/update_homebrew_formula.py" in run
        redirected = run.replace(
            "scripts/update_homebrew_formula.py",
            f"update.py --index {index} --attempts 1 --formula Formula/testmcpy.rb",
        )
        script = self.work / "update_step.sh"
        script.write_text("set -e\n" + redirected)
        return subprocess.run(
            ["bash", str(script)],
            cwd=self.work,
            env=dict(os.environ, GITHUB_REF_NAME="v0.2.0"),
            capture_output=True,
            text=True,
            timeout=60,
        )

    def gh_calls(self) -> list[str]:
        return self.log.read_text().splitlines()

    def origin_branches(self) -> set[str]:
        out = _git(self.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads")
        return set(out.split())


@pytest.fixture
def homebrew_repo(tmp_path: Path) -> _HomebrewRepo:
    return _HomebrewRepo(tmp_path)


_UPDATED = FORMULA.replace("0.1.0", "0.2.0").replace("0" * 64, "a" * 64)
_BRANCH = "chore/homebrew-formula-0.2.0"


def test_homebrew_step_pushes_a_release_branch_and_opens_a_pr_never_main(
    homebrew_repo: _HomebrewRepo,
) -> None:
    homebrew_repo.set_formula(_UPDATED)
    main_before = _git(homebrew_repo.origin, "rev-parse", "main")

    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode == 0, result.stderr
    assert _git(homebrew_repo.origin, "rev-parse", "main") == main_before, "main must not move"
    assert homebrew_repo.origin_branches() == {"main", _BRANCH}
    assert _git(homebrew_repo.origin, "show", f"{_BRANCH}:Formula/testmcpy.rb") + "\n" == _UPDATED
    assert _git(homebrew_repo.origin, "log", "-1", "--format=%s", _BRANCH) == (
        "chore: update Homebrew formula for v0.2.0"
    )
    creates = [c for c in homebrew_repo.gh_calls() if c.startswith("pr create")]
    assert len(creates) == 1
    assert "--base main" in creates[0] and f"--head {_BRANCH}" in creates[0]
    assert "--title chore: update Homebrew formula for v0.2.0" in creates[0]
    assert "--draft" not in creates[0]


def test_homebrew_step_does_nothing_when_the_formula_is_already_current(
    homebrew_repo: _HomebrewRepo,
) -> None:
    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode == 0, result.stderr
    assert "already current" in result.stdout
    assert homebrew_repo.origin_branches() == {"main"}
    assert homebrew_repo.gh_calls() == []


def test_homebrew_step_fails_when_the_branch_push_is_rejected(
    homebrew_repo: _HomebrewRepo,
) -> None:
    hook = homebrew_repo.origin / "hooks/pre-receive"
    hook.write_text("#!/bin/sh\necho 'remote: GH006: Protected branch update failed' >&2\nexit 1\n")
    hook.chmod(0o755)
    homebrew_repo.set_formula(_UPDATED)

    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode != 0
    assert "could not push" in result.stdout + result.stderr
    assert homebrew_repo.origin_branches() == {"main"}
    assert not any(c.startswith("pr create") for c in homebrew_repo.gh_calls()), (
        "no PR may be opened for a branch that was not pushed"
    )


def test_homebrew_step_fails_naming_the_setting_when_pr_creation_is_refused(
    homebrew_repo: _HomebrewRepo,
) -> None:
    homebrew_repo.set_formula(_UPDATED)

    result = homebrew_repo.run(_PR_STEP, GH_STUB_CREATE_FAIL="1")

    output = result.stdout + result.stderr
    assert result.returncode != 0, "a refused PR must never be reported as success"
    assert "Allow GitHub Actions to create and approve pull requests" in output
    assert f"gh pr create --repo example/repo --base main --head {_BRANCH}" in output
    assert homebrew_repo.origin_branches() == {"main", _BRANCH}, (
        "the branch stays for the manual PR"
    )


def test_homebrew_step_rerun_after_a_refused_pr_reuses_the_branch_and_opens_the_pr(
    homebrew_repo: _HomebrewRepo,
) -> None:
    homebrew_repo.set_formula(_UPDATED)
    assert homebrew_repo.run(_PR_STEP, GH_STUB_CREATE_FAIL="1").returncode != 0
    branch_sha = _git(homebrew_repo.origin, "rev-parse", _BRANCH)

    # "Re-run failed jobs" starts from a fresh checkout of main with the formula rewritten.
    _git(homebrew_repo.work, "checkout", "-f", "main")
    homebrew_repo.set_formula(_UPDATED)
    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode == 0, result.stderr
    assert "Reusing existing branch" in result.stdout
    assert _git(homebrew_repo.origin, "rev-parse", _BRANCH) == branch_sha, "no new push"
    assert len([c for c in homebrew_repo.gh_calls() if c.startswith("pr create")]) == 2


def test_homebrew_step_rerun_with_a_pr_already_open_does_not_duplicate_it(
    homebrew_repo: _HomebrewRepo,
) -> None:
    homebrew_repo.set_formula(_UPDATED)
    assert homebrew_repo.run(_PR_STEP).returncode == 0
    _git(homebrew_repo.work, "checkout", "-f", "main")
    homebrew_repo.set_formula(_UPDATED)

    result = homebrew_repo.run(_PR_STEP, GH_STUB_EXISTING="https://github.com/example/repo/pull/1")

    assert result.returncode == 0, result.stderr
    assert "already open" in result.stdout
    assert len([c for c in homebrew_repo.gh_calls() if c.startswith("pr create")]) == 1


def test_homebrew_step_refuses_to_overwrite_a_branch_with_different_content(
    homebrew_repo: _HomebrewRepo,
) -> None:
    homebrew_repo.set_formula(_UPDATED)
    assert homebrew_repo.run(_PR_STEP).returncode == 0
    _git(homebrew_repo.work, "checkout", "-f", "main")
    homebrew_repo.set_formula(_UPDATED.replace("a" * 64, "b" * 64))
    branch_sha = _git(homebrew_repo.origin, "rev-parse", _BRANCH)

    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode != 0
    assert "different Formula/testmcpy.rb" in result.stdout + result.stderr
    assert _git(homebrew_repo.origin, "rev-parse", _BRANCH) == branch_sha, "never force-push"


@pytest.mark.parametrize(
    "case",
    ["http_error", "empty_body", "digest_mismatch", "not_a_tarball", "wrong_version", "wrong_name"],
)
def test_homebrew_job_publishes_nothing_when_the_download_is_invalid(
    homebrew_repo: _HomebrewRepo, fake_pypi: _PyPI, case: str
) -> None:
    good = _sdist_bytes()
    if case == "http_error":
        fake_pypi.publish("0.2.0", good, file_status=500)
    elif case == "empty_body":
        fake_pypi.publish("0.2.0", b"", digest=hashlib.sha256(b"").hexdigest())
    elif case == "digest_mismatch":
        fake_pypi.publish("0.2.0", good, digest="f" * 64)
    elif case == "not_a_tarball":
        fake_pypi.publish("0.2.0", b"<html>CDN error page</html>")
    elif case == "wrong_version":
        fake_pypi.publish("0.2.0", _sdist_bytes(pkg_version="0.1.0"))
    else:
        fake_pypi.publish("0.2.0", _sdist_bytes(name="other"))

    update = homebrew_repo.update_formula_step(fake_pypi.base)

    assert update.returncode != 0, "the job stops here (GitHub runs steps with `bash -e`)"
    assert (homebrew_repo.work / "Formula/testmcpy.rb").read_text() == FORMULA
    # The PR step would find a clean formula and do nothing, but the job never reaches it.
    assert homebrew_repo.origin_branches() == {"main"}
    assert homebrew_repo.gh_calls() == []


def test_homebrew_job_with_a_valid_download_produces_the_pr_end_to_end(
    homebrew_repo: _HomebrewRepo, fake_pypi: _PyPI
) -> None:
    payload = _sdist_bytes()
    fake_pypi.publish("0.2.0", payload)

    assert homebrew_repo.update_formula_step(fake_pypi.base).returncode == 0
    result = homebrew_repo.run(_PR_STEP)

    assert result.returncode == 0, result.stderr
    shown = _git(homebrew_repo.origin, "show", f"{_BRANCH}:Formula/testmcpy.rb")
    assert hashlib.sha256(payload).hexdigest() in shown


# ------------------------------------------------- executing the real workflow shell steps


def _step_run(job: str, name: str) -> str:
    return str(next(step["run"] for step in _steps(job) if step.get("name") == name))


def _run_verify_step(tmp_path: Path, tag: str) -> tuple[subprocess.CompletedProcess[str], str]:
    output = tmp_path / "github_output"
    output.write_text("")
    env = dict(os.environ, GITHUB_REF_NAME=tag, GITHUB_OUTPUT=str(output))
    script = tmp_path / "verify.sh"
    script.write_text(
        "set -euo pipefail\n" + _step_run("publish", "Verify artifacts match the tag")
    )
    result = subprocess.run(
        ["bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=60
    )
    return result, output.read_text()


def test_publish_verify_step_accepts_a_consistent_release(tmp_path: Path) -> None:
    _write_release_dir(tmp_path / "release", _plan("v0.2.0", PROBE, MAIN))
    result, outputs = _run_verify_step(tmp_path, "v0.2.0")
    assert result.returncode == 0, result.stderr
    assert "publish_probe=true" in outputs
    assert "probe_version=0.1.0" in outputs


def test_publish_verify_step_supports_independent_versions(tmp_path: Path) -> None:
    _write_release_dir(tmp_path / "release", _plan("v0.2.0", MAIN))
    result, outputs = _run_verify_step(tmp_path, "v0.2.0")
    assert result.returncode == 0, result.stderr
    assert "publish_probe=false" in outputs


@pytest.mark.parametrize("omitted", ["wheel", "plan"])
def test_publish_verify_step_rejects_an_omitted_and_tampered_file(
    tmp_path: Path, omitted: str
) -> None:
    release = tmp_path / "release"
    _write_release_dir(release, _plan("v0.2.0", PROBE, MAIN))
    target = (
        next((release / "testmcpy").glob("*.whl")) if omitted == "wheel" else release / "plan.json"
    )
    manifest = release / "SHA256SUMS"
    manifest.write_text(
        "".join(
            line
            for line in manifest.read_text().splitlines(keepends=True)
            if target.name not in line
        )
    )
    if omitted == "wheel":
        target.write_bytes(b"tampered wheel")
    else:
        plan = json.loads(target.read_text())
        plan["probe_version"] = "0.1.9"
        target.write_text(json.dumps(plan))
    result, outputs = _run_verify_step(tmp_path, "v0.2.0")
    assert result.returncode != 0, result.stdout + result.stderr
    assert "checksum manifest paths" in result.stderr
    assert outputs == ""


@pytest.mark.parametrize("scenario", ["extra_file", "extra_entry", "duplicate", "duplicate_alias"])
def test_publish_verify_step_requires_exact_manifest_coverage(
    tmp_path: Path, scenario: str
) -> None:
    release = tmp_path / "release"
    _write_release_dir(release, _plan("v0.2.0", MAIN))
    manifest = release / "SHA256SUMS"
    original = manifest.read_text()
    if scenario == "extra_file":
        (release / "unlisted.txt").write_text("unexpected artifact file")
    elif scenario == "extra_entry":
        manifest.write_text(original + "0" * 64 + "  ./missing.whl\n")
    elif scenario == "duplicate":
        manifest.write_text(original + original.splitlines(keepends=True)[0])
    elif scenario == "duplicate_alias":
        manifest.write_text(original + original.splitlines(keepends=True)[0].replace("./", ""))
    result, outputs = _run_verify_step(tmp_path, "v0.2.0")
    assert result.returncode != 0, result.stdout + result.stderr
    expected = (
        "duplicate checksum path" if scenario.startswith("duplicate") else "checksum manifest paths"
    )
    assert expected in result.stderr
    assert outputs == ""


@pytest.mark.parametrize("unsafe", ["absolute", "parent", "nested_parent"])
def test_publish_verify_step_rejects_unsafe_manifest_paths(tmp_path: Path, unsafe: str) -> None:
    release = tmp_path / "release"
    _write_release_dir(release, _plan("v0.2.0", MAIN))
    # Each unsafe spelling still resolves to the same intact file, so a bare
    # sha256sum --check would accept it. Paths must be validated before reads.
    paths = {
        "absolute": str(release / "plan.json"),
        "parent": "../release/plan.json",
        "nested_parent": "testmcpy/../plan.json",
    }
    manifest = release / "SHA256SUMS"
    manifest.write_text(manifest.read_text().replace("./plan.json", paths[unsafe]))
    result, outputs = _run_verify_step(tmp_path, "v0.2.0")
    assert result.returncode != 0, result.stdout + result.stderr
    assert "unsafe checksum path" in result.stderr
    assert outputs == ""


def test_publish_verify_step_rejects_a_probe_only_tag(tmp_path: Path) -> None:
    plan = _plan("oauth-probe-v0.1.0", PROBE)
    _write_release_dir(tmp_path / "release", plan)
    result, outputs = _run_verify_step(tmp_path, "oauth-probe-v0.1.0")
    assert result.returncode != 0
    assert "not a release tag" in result.stderr + result.stdout
    assert "publish_probe" not in outputs


@pytest.mark.parametrize(
    "scenario",
    [
        "tag_newer",
        "tag_malformed",
        "artifact_older",
        "tampered",
        "extra_file",
        "plan_for_other_tag",
    ],
)
def test_publish_verify_step_fails_on_any_mismatch(tmp_path: Path, scenario: str) -> None:
    plan = _plan("v0.2.0", PROBE, MAIN)
    tag = "v0.2.0"
    if scenario == "artifact_older":
        # Plan claims 0.2.0 but the files on disk are 0.1.9: must never "succeed".
        _write_release_dir(tmp_path / "release", plan, versions={"testmcpy": "0.1.9"})
    else:
        _write_release_dir(tmp_path / "release", plan)
    if scenario == "tag_newer":
        tag = "v0.2.1"
    elif scenario == "tag_malformed":
        tag = "v0.2"
    elif scenario == "tampered":
        wheel = next((tmp_path / "release" / "testmcpy").glob("*.whl"))
        wheel.write_bytes(wheel.read_bytes() + b"x")
    elif scenario == "extra_file":
        (tmp_path / "release" / "testmcpy" / "evil-1.0.tar.gz").write_bytes(b"x")
        (tmp_path / "release" / "SHA256SUMS").write_text(
            subprocess.run(
                "find . -type f ! -name SHA256SUMS | sort | xargs sha256sum",
                shell=True,
                cwd=tmp_path / "release",
                capture_output=True,
                text=True,
            ).stdout
        )
    elif scenario == "plan_for_other_tag":
        tag = "v0.2.0"
        plan_path = tmp_path / "release" / "plan.json"
        plan_path.write_text(json.dumps(_plan("v0.3.0", PROBE, MAIN)))
        (tmp_path / "release" / "SHA256SUMS").write_text(
            subprocess.run(
                "find . -type f ! -name SHA256SUMS | sort | xargs sha256sum",
                shell=True,
                cwd=tmp_path / "release",
                capture_output=True,
                text=True,
            ).stdout
        )
    result, outputs = _run_verify_step(tmp_path, tag)
    assert result.returncode != 0, f"{scenario}: verify step passed\n{result.stdout}"
    assert "publish_probe" not in outputs


def _run_dependency_gate(
    tmp_path: Path, *, pip_exit: int
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    """Execute the workflow's gate step with `python3 -m pip` and `sleep` stubbed."""
    fakebin = tmp_path / "fakebin"
    fakebin.mkdir()
    log = tmp_path / "calls.log"
    (fakebin / "python3").write_text(f'#!/bin/bash\necho "$*" >> "{log}"\nexit {pip_exit}\n')
    (fakebin / "sleep").write_text("#!/bin/bash\nexit 0\n")
    for tool in fakebin.iterdir():
        tool.chmod(0o755)
    script = tmp_path / "gate.sh"
    script.write_text(
        "set -euo pipefail\n"
        + _step_run("publish", "Verify the probe dependency is installable from PyPI")
    )
    env = dict(os.environ, PATH=f"{fakebin}:{os.environ['PATH']}", PROBE_VERSION="0.1.0")
    result = subprocess.run(
        ["bash", str(script)], env=env, capture_output=True, text=True, timeout=60
    )
    return result, (log.read_text().splitlines() if log.exists() else [])


def test_dependency_gate_blocks_testmcpy_when_the_probe_never_resolves(tmp_path: Path) -> None:
    """This is the failure that shipped testmcpy 0.11.21 unresolvable."""
    result, calls = _run_dependency_gate(tmp_path, pip_exit=1)
    assert result.returncode != 0
    assert "refusing to publish testmcpy" in result.stdout
    assert len(calls) == 8, "should retry for index lag before giving up"
    assert all("testmcpy-oauth-probe==0.1.0" in call for call in calls), (
        "must check the exact in-tree probe version, not just any version in the pin's range"
    )


def test_dependency_gate_passes_once_the_probe_resolves(tmp_path: Path) -> None:
    result, calls = _run_dependency_gate(tmp_path, pip_exit=0)
    assert result.returncode == 0, result.stdout + result.stderr
    assert len(calls) == 1


def test_dependency_gate_downloads_only_wheels_without_dependencies(tmp_path: Path) -> None:
    result, calls = _run_dependency_gate(tmp_path, pip_exit=0)
    assert result.returncode == 0, result.stdout + result.stderr
    args = shlex.split(calls[0])
    assert args[:3] == ["-m", "pip", "download"]
    assert args[args.index("--python-version") + 1] == "3.12"
    assert "--ignore-requires-python" not in args
    assert "--no-deps" in args
    assert "--only-binary=:all:" in args, "sdist build backends must not run in the OIDC job"


def _download_probe_offline(tmp_path: Path) -> subprocess.CompletedProcess[str]:
    """Run the workflow's actual pip command against local distributions only."""
    gate = _step_run("publish", "Verify the probe dependency is installable from PyPI")
    command = next(line.strip() for line in gate.splitlines() if "-m pip download" in line)
    args = shlex.split(command.removeprefix("if ").removesuffix("; then"))
    args[0] = sys.executable
    args[args.index("--dest") + 1] = str(tmp_path / "downloads")
    args[-1] = "testmcpy-oauth-probe==0.1.0"
    args.extend(["--no-index", "--find-links", str(tmp_path)])
    return subprocess.run(args, capture_output=True, text=True, timeout=60)


@pytest.mark.parametrize(
    ("requires_python", "compatible"), [(">=3.12,<3.13", True), (">=3.13", False)]
)
def test_dependency_gate_checks_requires_python_for_312(
    tmp_path: Path, requires_python: str, compatible: bool
) -> None:
    stem = "testmcpy_oauth_probe-0.1.0"
    wheel = tmp_path / f"{stem}-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr(
            f"{stem}.dist-info/METADATA",
            "Metadata-Version: 2.1\nName: testmcpy-oauth-probe\nVersion: 0.1.0\n"
            f"Requires-Python: {requires_python}\n",
        )
        archive.writestr(f"{stem}.dist-info/WHEEL", "Wheel-Version: 1.0\nTag: py3-none-any\n")

    result = _download_probe_offline(tmp_path)
    assert (result.returncode == 0) == compatible, result.stdout + result.stderr
    assert (tmp_path / "downloads" / wheel.name).exists() == compatible


def test_dependency_gate_rejects_a_source_only_probe_without_running_its_backend(
    tmp_path: Path,
) -> None:
    marker = tmp_path / "backend-executed"
    files = {
        "pyproject.toml": (
            '[build-system]\nrequires = []\nbuild-backend = "backend"\nbackend-path = ["."]\n'
        ),
        "backend.py": (
            f"from pathlib import Path\nPath({str(marker)!r}).write_text('ran')\n"
            "raise RuntimeError('sdist backend must not execute')\n"
        ),
    }
    with tarfile.open(tmp_path / "testmcpy_oauth_probe-0.1.0.tar.gz", "w:gz") as sdist:
        for name, content in files.items():
            payload = content.encode()
            info = tarfile.TarInfo(f"testmcpy_oauth_probe-0.1.0/{name}")
            info.size = len(payload)
            sdist.addfile(info, io.BytesIO(payload))

    result = _download_probe_offline(tmp_path)
    assert result.returncode != 0, "a source-only probe must fail closed"
    assert not marker.exists(), result.stdout + result.stderr
    assert "No matching distribution found" in result.stderr


# ---------------------------------------------------------------------- scripts/publish.sh

_GIT_STUB = r"""#!/bin/bash
echo "git $*" >> "$CALL_LOG"
case "$1" in
  diff-index) exit "${DIRTY:-0}" ;;
  fetch) exit 0 ;;
  rev-parse)
    case "$*" in
      *--abbrev-ref*) echo "${BRANCH:-main}" ;;
      *"--verify refs/tags/"*) exit "${LOCAL_TAG_EXISTS:-1}" ;;
      *origin/main*) echo "${ORIGIN_SHA:-aaaa}" ;;
      *) echo "${HEAD_SHA:-aaaa}" ;;
    esac ;;
  ls-remote) exit "${REMOTE_TAG_EXISTS:-2}" ;;
  *) exit 0 ;;
esac
"""

_PYTHON_STUB = r"""#!/bin/bash
echo "python $*" >> "$CALL_LOG"
case "$*" in
  *release_check.py*plan*) exit "${PLAN_EXIT:-0}" ;;
  *"-m pytest"*) exit "${TESTS_EXIT:-0}" ;;
  *"-m ruff"*) exit "${LINT_EXIT:-0}" ;;
  *"-m twine upload"*) echo "UPLOAD ATTEMPTED" >> "$CALL_LOG"; exit 0 ;;
esac
exit 0
"""

_NPM_STUB = r"""#!/bin/bash
echo "npm $*" >> "$CALL_LOG"
exit "${NPM_EXIT:-0}"
"""

_GH_STUB = r"""#!/bin/bash
set -f
echo "gh $*" >> "$CALL_LOG"
case "$1" in
  repo) echo "example/testmcpy" ;;
  api)
    case "$2" in
      */deployment-branch-policies)
        # The script's --jq already filters to tag policies; emit those names.
        case "${GH_POLICIES:-v*}" in
          none) ;;
          broken) echo "gh: server error (HTTP 500)" >&2; exit 1 ;;
          *) printf '%s\n' ${GH_POLICIES:-v*} ;;
        esac ;;
      *)
        case "${GH_MODE:-protected}" in
          protected) echo 1 ;;
          unprotected) echo 0 ;;
          missing) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
          *) echo "gh: network down" >&2; exit 1 ;;
        esac ;;
    esac ;;
esac
"""


def _run_publish_sh(
    tmp_path: Path, *args: str, answer: str = "y\n", **env_overrides: str
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True)
    shutil.copy(PUBLISH_SH, repo / "scripts" / "publish.sh")
    _write_repo(repo, main="0.2.0", probe="0.1.0")
    (repo / "testmcpy" / "ui").mkdir(parents=True)
    fakebin = tmp_path / "fakebin"
    fakebin.mkdir()
    for name, body in (
        ("git", _GIT_STUB),
        ("python", _PYTHON_STUB),
        ("gh", _GH_STUB),
        ("npm", _NPM_STUB),
    ):
        (fakebin / name).write_text(body)
        (fakebin / name).chmod(0o755)
    log = tmp_path / "calls.log"
    # publish.sh documents PYTHON and RELEASE_SKIP_ENV_CHECK as inputs. They must not leak
    # in from the caller: `PYTHON=... scripts/publish.sh` runs this very suite, and the
    # real interpreter would replace the stub these tests drive.
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in {"PYTHON", "RELEASE_SKIP_ENV_CHECK"}
    }
    env.update(PATH=f"{fakebin}:{os.environ['PATH']}", CALL_LOG=str(log))
    env.update(env_overrides)
    result = subprocess.run(
        ["bash", str(repo / "scripts" / "publish.sh"), *args],
        cwd=repo,
        input=answer,
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    return result, (log.read_text().splitlines() if log.exists() else [])


def _mutations(calls: list[str]) -> list[str]:
    return [c for c in calls if c.startswith(("git tag", "git push"))]


def test_publish_sh_never_uploads_anything() -> None:
    code = "\n".join(
        line for line in PUBLISH_SH.read_text().splitlines() if not line.lstrip().startswith("#")
    )
    assert "twine upload" not in code
    assert "pypirc" not in code and "PYPI" not in code
    assert "git push origin ${BRANCH}" not in code, "only the tag is pushed"


def test_publish_sh_tags_locally_and_pushes_only_the_tag_after_confirmation(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, answer="y\n")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "git tag -a v0.2.0 -m Release v0.2.0" in calls
    pushes = [c for c in calls if c.startswith("git push")]
    assert pushes == ["git push origin refs/tags/v0.2.0"]
    assert not any("UPLOAD" in c or "upload" in c for c in calls)

    build = next(i for i, c in enumerate(calls) if "release_check.py build" in c)
    verify = next(i for i, c in enumerate(calls) if "release_check.py verify-dists" in c)
    tag = calls.index("git tag -a v0.2.0 -m Release v0.2.0")
    assert build < verify < tag, "artifacts are built and verified before any tag exists"
    assert any("twine check" in c for c in calls)


def test_publish_sh_builds_the_web_ui_before_building_the_distributions(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, "--dry-run")
    assert result.returncode == 0, result.stdout + result.stderr
    install = calls.index("npm ci --ignore-scripts --no-audit --no-fund")
    ui_build = calls.index("npm run build")
    build = next(i for i, c in enumerate(calls) if "release_check.py build" in c)
    assert install < ui_build < build, "the wheel ships ui/dist; it must exist before building"


def test_publish_sh_stops_when_the_web_ui_build_fails(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, "--dry-run", NPM_EXIT="1")
    assert result.returncode != 0
    assert not any("release_check.py build" in c for c in calls)
    assert not _mutations(calls)


@pytest.mark.parametrize("answer", ["n\n", "\n", ""])
def test_publish_sh_does_not_push_without_explicit_confirmation(
    tmp_path: Path, answer: str
) -> None:
    result, calls = _run_publish_sh(tmp_path, answer=answer)
    assert result.returncode == 0
    assert "git tag -a v0.2.0 -m Release v0.2.0" in calls
    assert not [c for c in calls if c.startswith("git push")]
    assert "git push origin refs/tags/v0.2.0" in result.stdout, "tells the maintainer how to push"


def test_publish_sh_dry_run_creates_and_pushes_nothing(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, "--dry-run", GH_MODE="missing")
    assert result.returncode == 0, result.stdout + result.stderr
    assert not _mutations(calls)
    assert "does not exist yet" in result.stdout  # reported, but dry-run still passes
    assert any("release_check.py build" in c for c in calls)


def test_publish_sh_probe_only_is_gone(tmp_path: Path) -> None:
    """No probe-only release: the `pypi` environment admits `v*` tags only."""
    result, calls = _run_publish_sh(tmp_path, "--probe-only")
    assert result.returncode != 0
    assert "v* is the only release tag" in result.stdout + result.stderr
    assert not _mutations(calls)
    assert not any("oauth-probe-v" in c for c in calls)


def test_publish_sh_only_ever_tags_with_v_star(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    assert not any("oauth-probe-v" in c for c in calls)
    assert any("--tag v0.2.0" in c for c in calls)


@pytest.mark.parametrize(
    ("env", "message"),
    [
        ({"BRANCH": "feature"}, "main"),
        ({"DIRTY": "1"}, "uncommitted"),
        ({"ORIGIN_SHA": "bbbb"}, "origin/main"),
        ({"LOCAL_TAG_EXISTS": "0"}, "already exists locally"),
        ({"REMOTE_TAG_EXISTS": "0"}, "already exists on origin"),
        ({"PLAN_EXIT": "1"}, "plan validation"),
        ({"TESTS_EXIT": "1"}, ""),
        ({"LINT_EXIT": "1"}, ""),
        ({"GH_MODE": "missing"}, "does not exist"),
        ({"GH_MODE": "unprotected"}, "no required reviewers"),
        ({"GH_MODE": "broken"}, "Could not read"),
        ({"GH_POLICIES": "none"}, "no tag deployment policy covering v0.2.0"),
        ({"GH_POLICIES": "release-* oauth-probe-v*"}, "no tag deployment policy covering v0.2.0"),
        ({"GH_POLICIES": "broken"}, "deployment policies"),
    ],
)
def test_publish_sh_refuses_and_creates_no_tag(
    tmp_path: Path, env: dict[str, str], message: str
) -> None:
    result, calls = _run_publish_sh(tmp_path, **env)
    assert result.returncode != 0, result.stdout
    assert message in result.stdout + result.stderr
    assert not _mutations(calls)


@pytest.mark.parametrize("policies", ["v*", "v0.2.0", "release-* v*"])
def test_publish_sh_accepts_a_tag_policy_that_covers_the_tag(tmp_path: Path, policies: str) -> None:
    result, calls = _run_publish_sh(tmp_path, GH_POLICIES=policies)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "git push origin refs/tags/v0.2.0" in calls


def test_publish_sh_env_check_can_be_bypassed_only_explicitly(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, GH_MODE="missing", RELEASE_SKIP_ENV_CHECK="1")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "git push origin refs/tags/v0.2.0" in calls


def test_publish_sh_skip_tests_skips_lint_and_pytest(tmp_path: Path) -> None:
    result, calls = _run_publish_sh(tmp_path, "--skip-tests", "--dry-run")
    assert result.returncode == 0
    assert not any("-m pytest" in c or "-m ruff" in c for c in calls)
    result, calls = _run_publish_sh(tmp_path / "again", "--dry-run")
    assert any("-m pytest" in c for c in calls)


def test_assistant_rollout_documents_client_before_server():
    """Keep the compatibility gate explicit in the release operator checklist."""
    guide = (REPO_ROOT / "RELEASING.md").read_text()
    section = guide.split("## Assistant completion rollout\n", 1)[1].split("\n## ", 1)[0]
    gates = (
        "1. **Release and verify the client.**",
        "2. **Upgrade chat and eval users.**",
        "3. **Enable stricter server limits last.**",
    )
    positions = [section.index(gate) for gate in gates]
    assert positions == sorted(positions)
    assert "current prompt only" in section
    assert "conversation ID" in section
    assert "model override" in section
    assert "Keep stricter limits disabled" in section
