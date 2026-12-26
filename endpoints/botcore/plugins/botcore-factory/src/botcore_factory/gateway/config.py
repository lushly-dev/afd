"""The gateway's configuration: who it is, what it serves and its limits.

Field aliases are the camelCase keys the scenario fixtures and a deployment's
``gateway.json`` use; Python reads the snake_case names.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

#: Writes per hour each kind of caller may make before WRITE_BUDGET_EXCEEDED; None is no limit.
DEFAULT_WRITES_PER_HOUR: dict[str, int | None] = {
    "cell": 30,
    "session": 60,
    "foreman": 300,
    "lane": 600,
    "owner": None,
    # Reports health only; it makes no write the budget counts, and fails closed if one is added.
    # A configuration that sets writesPerHour replaces this map: list heartbeat (0) there too.
    "heartbeat": 0,
}


class _Model(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class RequiredCheck(_Model):
    name: str = "ci-ok"
    #: Whether branch protection on main requires the check, so auto-merge waits for it.
    required_on_main: bool = Field(default=True, alias="requiredOnMain")


class Cutover(_Model):
    """Claims the owner's account wrote before the gateway, honoured read-only for a while."""

    start: datetime = Field(alias="from")
    legacy_until: datetime = Field(alias="legacyUntil")
    legacy_markers: list[str] = Field(
        default_factory=lambda: ["lushly-issue-claim", "botcore-factory:claim"],
        alias="legacyMarkers",
    )
    legacy_author: str = Field(alias="legacyAuthor")
    lushly_stale_hours: float = Field(4, alias="lushlyStaleHours")


class Cache(_Model):
    #: Seconds callers share one read of a repository's issues or pull requests (the scans
    #: behind claim-list, gateway-audit and gateway-wait); 0 reads GitHub on every call.
    graphql_seconds: float = Field(default=15, ge=0, alias="graphqlSeconds")
    #: Seconds between full repository issue scans; between them an expired issue scan reads
    #: only issues updated since the last scan started (#6096). 0 always runs a full scan.
    full_scan_seconds: float = Field(default=300, ge=0, alias="fullScanSeconds")


WakeKind = Literal[
    "pr-merged",
    "checks-passed",
    "checks-failed",
    "checks-stalled",
    "owner-commented",
    "outside-write",
]
DEFAULT_WAKE_KINDS: tuple[WakeKind, ...] = (
    "pr-merged",
    "checks-stalled",
    "owner-commented",
    "outside-write",
)


def _default_wake_kinds() -> list[WakeKind]:
    return list(DEFAULT_WAKE_KINDS)


class Wake(_Model):
    """Coalesced T3 Code webhook wakes for gateway events (G3, #3471)."""

    #: Enable gateway-side coalesced webhook wakes (requires private ``webhook.json`` in data dir).
    enabled: bool = False
    #: Seconds to coalesce a burst of events per repository into one webhook post.
    coalesce_seconds: float = Field(
        default=30, ge=0, le=3600, allow_inf_nan=False, alias="coalesceSeconds"
    )
    #: Seconds between background event polls when ``wake.enabled`` is true.
    poll_seconds: float = Field(default=30, gt=0, le=3600, allow_inf_nan=False, alias="pollSeconds")
    #: Gateway event kinds that trigger a coalesced foreman wake.
    kinds: list[WakeKind] = Field(default_factory=_default_wake_kinds, min_length=1)


class Journal(_Model):
    #: UTC days of daily journal files to retain; older day files are pruned at start and on
    #: UTC day rollover. 0 disables pruning.
    keep_days: int = Field(default=365, ge=0, alias="keepDays")


class Writers(_Model):
    """Writer tokens, one per cell or session, bound to a branch (#4365)."""

    #: Refuse a review from a cell or session token that is not a writer, and publish
    #: factory/review as failure for a record no writer made. Off until the rollout's last step.
    required: bool = False
    #: Hours a writer token lives; longer than any backlog the lane has held.
    lease_hours: float = Field(default=168, gt=0, alias="leaseHours")


class Reservations(_Model):
    """Pre-start issue reservations bound to scope, holder, generation and expiry (#4976)."""

    #: Default lifetime of a pre-start reservation in seconds.
    ttl_seconds: int = Field(default=900, ge=1, le=86_400, alias="ttlSeconds")
    #: Maximum lifetime a caller may ask for in seconds.
    max_ttl_seconds: int = Field(default=3600, ge=1, le=86_400, alias="maxTtlSeconds")
    #: Maximum age in seconds of upstream ownership evidence before admission rejects it as stale.
    max_evidence_age_seconds: int = Field(default=30, ge=1, le=300, alias="maxEvidenceAgeSeconds")

    @model_validator(mode="after")
    def _ttl_within_max(self) -> Reservations:
        if self.ttl_seconds > self.max_ttl_seconds:
            raise ValueError(
                f"reservations.ttlSeconds ({self.ttl_seconds}) cannot exceed "
                f"reservations.maxTtlSeconds ({self.max_ttl_seconds})"
            )
        return self


class GitHubAppConfig(_Model):
    """The App the gateway writes as. Neither id is secret; the private key is a file on the
    gateway's machine, passed to ``serve --app-key``."""

    app_id: int = Field(alias="appId")
    installation_id: int = Field(alias="installationId")


class GatewayConfig(_Model):
    app: str = "factory-gateway"
    #: The App's bot login, the author of every factory write.
    bot: str
    #: The owner's login. Until G5 his account is shared with agents.
    owner: str
    repositories: list[str]
    required_check: RequiredCheck = Field(
        default_factory=lambda: RequiredCheck(), alias="requiredCheck"
    )
    protected_refs: list[str] = Field(
        default_factory=lambda: ["refs/heads/main"], alias="protectedRefs"
    )
    #: The repository's own secret patterns, checked with the built-in rules.
    secret_patterns: list[str] = Field(default_factory=list, alias="secretPatterns")
    allowed_variables: list[str] = Field(
        default_factory=lambda: ["FACTORY_LANE_HOST"], alias="allowedVariables"
    )
    cutover: Cutover | None = None
    stall_minutes: float = Field(15, alias="stallMinutes")
    #: Minutes after its last lane-heartbeat that a repository's lane counts as stopped.
    lane_stale_minutes: float = Field(5, gt=0, allow_inf_nan=False, alias="laneStaleMinutes")
    lease_hours: float = Field(24, alias="leaseHours")
    body_max_bytes: int = Field(64 * 1024, alias="bodyMaxBytes")
    writes_per_hour: dict[str, int | None] = Field(
        default_factory=lambda: dict(DEFAULT_WRITES_PER_HOUR), alias="writesPerHour"
    )
    #: The emails the owner commits with. branch-push refuses a commit any other email authored:
    #: work is credited to the owner, and an agent that helped is an Assisted-by trailer.
    owner_emails: list[str] = Field(min_length=1, alias="ownerEmails")
    #: How pr-merge merges in each repository. "merge" (the default) keeps every commit and its
    #: author; "rebase" lands each commit as it is, its author kept; "squash" makes one commit,
    #: authored by whoever merges (an App credits its bot).
    merge_methods: dict[str, Literal["merge", "squash", "rebase"]] = Field(
        default_factory=dict, alias="mergeMethods"
    )
    #: The App to write as; absent, ``serve`` runs only against a fake GitHub.
    github_app: GitHubAppConfig | None = Field(None, alias="githubApp")
    #: Most milliseconds gateway-wait blocks on one call over MCP.
    wait_max_ms: int = Field(300_000, alias="waitMaxMs")
    #: Most claims, releases and filings whose GitHub calls may be in flight at once, each on
    #: issues or a dedupe key no other has (#5373). 1, the default, runs every write alone.
    write_overlap: int = Field(1, ge=1, le=8, alias="writeOverlap")
    cache: Cache = Field(default_factory=lambda: Cache())
    wake: Wake = Field(default_factory=lambda: Wake())
    journal: Journal = Field(default_factory=lambda: Journal())
    writers: Writers = Field(default_factory=lambda: Writers())
    reservations: Reservations = Field(default_factory=lambda: Reservations())
    #: Repositories scoped to publish and reconcile ``factory/security-review`` checks (#4981).
    #: Scoped to Lushly by default so other repositories remain unaffected.
    security_review_repos: list[str] = Field(
        default_factory=lambda: ["lushly-dev/lushly"], alias="securityReviewRepos"
    )
    #: Each repository's trusted-author list (#4343), a path the gateway reads from the
    #: repository's default branch, never a branch's copy: issue-claim holds an issue from an
    #: account not on it until the owner adds intake:accepted. A repository it does not name has
    #: no author rule, as one whose factory adapter names no list.
    trusted_authors: dict[str, str] = Field(default_factory=dict, alias="trustedAuthors")

    @model_validator(mode="after")
    def _merge_methods_name_served_repositories(self) -> GatewayConfig:
        for key, named in (
            ("mergeMethods", self.merge_methods),
            ("trustedAuthors", self.trusted_authors),
        ):
            unknown = sorted(set(named) - set(self.repositories))
            if unknown:
                raise ValueError(
                    f"{key} names repositories the gateway does not serve: {', '.join(unknown)}"
                )
        for repo, path in self.trusted_authors.items():
            parts = path.split("/")
            if not path or path.startswith("/") or "\\" in path or ".." in parts or "" in parts:
                raise ValueError(
                    f"trustedAuthors for {repo} must be a relative path inside the repository, "
                    f"such as scripts/policy/trusted-authors.json, not {path!r}"
                )
        return self

    def merge_method(self, repo: str) -> str:
        return self.merge_methods.get(repo, "merge")

    def is_owner_email(self, email: str) -> bool:
        return email.strip().lower() in {owned.lower() for owned in self.owner_emails}

    def publishes_security_review(self, repo: str) -> bool:
        return repo.lower() in {r.lower() for r in self.security_review_repos}
