"""Run the Vertex cache script against fake gcloud, curl and sleep, as an apply would."""

import json
import os
import stat
import subprocess
from pathlib import Path

from cloud import assistant

FAKE_CURL = """#!/bin/sh
echo "$@" >> "$CALLS"
case "$*" in
  *PATCH*) echo '{"name": "operation"}' ;;
  *) cat "$STATE" ;;
esac
"""


def fake(bin_dir: Path, name: str, body: str) -> None:
    path = bin_dir / name
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


def run(tmp_path: Path, state: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake(bin_dir, "gcloud", "#!/bin/sh\necho token\n")
    fake(bin_dir, "curl", FAKE_CURL)
    fake(bin_dir, "sleep", "#!/bin/sh\n")
    calls = tmp_path / "calls"
    (tmp_path / "state").write_text(state)
    result = subprocess.run(
        ["/bin/sh", "-c", assistant.cache_script()],
        env={
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "PROJECT": "clientbridge-platform",
            "CALLS": str(calls),
            "STATE": str(tmp_path / "state"),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    return result, calls.read_text().splitlines()


def test_the_cache_is_set_ephemeral_and_read_back(tmp_path: Path) -> None:
    result, calls = run(tmp_path, '{"retentionConfig": {"retentionType": "EPHEMERAL"}}\n')
    assert result.returncode == 0, result.stderr
    assert result.stdout == "EPHEMERAL\n"
    patch, read = calls
    assert "-X PATCH" in patch
    body = json.loads(patch.split(" -d ", 1)[1])
    assert body == {
        "name": "projects/clientbridge-platform/cacheConfig",
        "disableCache": False,
        "retentionConfig": {"retentionType": "EPHEMERAL"},
    }
    host = "https://northamerica-northeast1-aiplatform.googleapis.com"
    url = f"{host}/v1/projects/clientbridge-platform/cacheConfig"
    assert f" {url} -d " in patch
    assert read.endswith(url)
    assert "token" not in result.stdout


def test_a_cache_that_never_reads_back_ephemeral_fails_the_apply(tmp_path: Path) -> None:
    result, calls = run(tmp_path, '{"retentionConfig": {"retentionType": "DURABLE"}}\n')
    assert result.returncode == 1
    assert "did not read back as EPHEMERAL" in result.stderr
    assert len(calls) == 1 + assistant.CACHE_ATTEMPTS
