"""Vertex AI for the assistant: who may call it and how long its prompt cache keeps data."""

from collections.abc import Sequence

import pulumi
import pulumi_command as command
import pulumi_gcp as gcp

from cloud.identity import Account
from environments import Environment

# Montréal, the newest Gemini Flash region that keeps processing in Canada
LOCATION = "northamerica-northeast1"
CALLERS = ("api", "worker")
CACHE_ATTEMPTS = 12
CACHE_WAIT_SECONDS = 5


def cache_script() -> str:
    """Keep prompt caching in memory only, then read the setting back until it has landed."""
    url = f"https://{LOCATION}-aiplatform.googleapis.com/v1/projects/$PROJECT/cacheConfig"
    body = (
        '{"name": "projects/\'"$PROJECT"\'/cacheConfig", "disableCache": false, '
        '"retentionConfig": {"retentionType": "EPHEMERAL"}}'
    )
    auth = '-H "Authorization: Bearer $token" -H "Content-Type: application/json"'
    return "\n".join(
        [
            "set -eu",
            'token="$(gcloud auth print-access-token)"',
            f"curl --fail-with-body -sS -X PATCH {auth} \"{url}\" -d '{body}' >&2",
            f"for attempt in $(seq {CACHE_ATTEMPTS}); do",
            f"  if curl --fail-with-body -sS {auth} \"{url}\" | tr -d ' \\n' \\",
            '    | grep -q \'"retentionType":"EPHEMERAL"\'; then',
            "    echo EPHEMERAL",
            "    exit 0",
            "  fi",
            f"  sleep {CACHE_WAIT_SECONDS}",
            "done",
            'echo "the Vertex cache config did not read back as EPHEMERAL" >&2',
            "exit 1",
        ]
    )


def cache(project: str, apis: Sequence[pulumi.Resource]) -> command.local.Command:
    # Pulumi's AiCacheConfig sets only disableCache, which would lose the in-memory cache discount
    return command.local.Command(
        "vertex-cache-ephemeral",
        create=cache_script(),
        update=cache_script(),
        interpreter=["/bin/sh", "-c"],
        environment={"PROJECT": project},
        opts=pulumi.ResourceOptions(depends_on=list(apis)),
    )


def grant(project: str, env: Environment, accounts: dict[str, Account]) -> None:
    for name in CALLERS:
        gcp.projects.IAMMember(
            f"{env.name}-{name}-vertex",
            project=project,
            role="roles/aiplatform.user",
            member=accounts[name].google.email.apply(lambda email: f"serviceAccount:{email}"),
        )
