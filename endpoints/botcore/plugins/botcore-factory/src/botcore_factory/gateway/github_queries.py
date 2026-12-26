"""GraphQL queries and mutations used by ``GitHubApp``.

Kept apart from ``github_app`` for that file's size (#6096).
"""

from __future__ import annotations

from botcore_factory.gateway import issue_refs

_COMMENTS = """comments(last: 100) {
      pageInfo { hasPreviousPage }
      nodes { databaseId createdAt body author { __typename login } }
    }"""
_ISSUE_FIELDS = f"""number state title body createdAt closedAt authorAssociation
    author {{ __typename login ... on User {{ databaseId }} ... on Bot {{ databaseId }} }}
    labels(first: 100) {{ nodes {{ name }} }}
    assignees(first: 20) {{ nodes {{ login }} }}
    timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {{
      nodes {{ ... on ClosedEvent {{ createdAt }} }}
    }}
    {_COMMENTS}"""
_PULL_FIELDS = """number state isDraft title body headRefName baseRefName headRefOid mergeable
    mergeStateStatus mergedAt author { __typename login } autoMergeRequest { enabledAt }
    isMergeQueueEnabled isInMergeQueue mergeQueueEntry { state position headCommit { oid } }
    timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
      nodes { ... on RemovedFromMergeQueueEvent { createdAt reason beforeCommit { oid } } }
    }
    isCrossRepository
    labels(first: 100) { nodes { name } }
    closingIssuesReferences(first: 20) {
      pageInfo { hasNextPage }
      nodes { number repository { nameWithOwner } }
    }"""

#: Only the one-issue read asks who closes it, its type, parent and sub-issues, and when it
#: was accepted and edited: in a scan they would multiply every page's cost.
_INTAKE_NODES = """pageInfo { hasPreviousPage startCursor }
      nodes {
        __typename
        ... on LabeledEvent { createdAt label { name } actor { __typename login } }
        ... on RenamedTitleEvent { createdAt }
      }"""
_CLOSED_BY = (
    """closedByPullRequestsReferences(first: 50, includeClosedPrs: true) {
      pageInfo { hasNextPage }
      nodes { number repository { nameWithOwner } }
    }
    lastEditedAt
    intakeEvents: timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
      {_INTAKE_NODES}
    }
    issueType { name }
    parent { number repository { nameWithOwner } }
    subIssuesSummary { total }
    """.replace("{_INTAKE_NODES}", _INTAKE_NODES)
    + issue_refs.DELETIONS
)
#: The intake events before ``$before``, paged back by ``_older_intake_events``.
INTAKE_PAGE_QUERY = """query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      intakeEvents: timelineItems(last: 100, before: $before,
                                  itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
        {_INTAKE_NODES}
      }
    }
  }
}""".replace("{_INTAKE_NODES}", _INTAKE_NODES)
ISSUE_TYPES = (
    "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) "
    "{ issueTypes(first: 100) { nodes { name isEnabled } } } }"
)
ISSUE_QUERY = (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, "
    f"name: $name) {{ issue(number: $number) {{ {_ISSUE_FIELDS} {_CLOSED_BY} }} }} }}"
)
ISSUES_QUERY = (
    "query($owner: String!, $name: String!, $states: [IssueState!], $cursor: String) { "
    "repository(owner: $owner, name: $name) { issues(first: 50, after: $cursor, states: $states, "
    f"orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ pageInfo {{ hasNextPage endCursor }} "
    f"nodes {{ {_ISSUE_FIELDS} }} }} }} }}"
)
ISSUES_SINCE_QUERY = (
    "query($owner: String!, $name: String!, $since: DateTime!, $cursor: String) { "
    "repository(owner: $owner, name: $name) { issues(first: 50, after: $cursor, "
    "filterBy: {since: $since}, orderBy: {field: UPDATED_AT, direction: ASC}) { "
    f"pageInfo {{ hasNextPage endCursor }} nodes {{ {_ISSUE_FIELDS} }} }} }} }}"
)
PULL_QUERY = (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, "
    f"name: $name) {{ pullRequest(number: $number) {{ {_PULL_FIELDS} }} }} }}"
)
PULLS_QUERY = (
    "query($owner: String!, $name: String!, $states: [PullRequestState!], $cursor: String) { "
    "repository(owner: $owner, name: $name) { pullRequests(first: 50, after: $cursor, "
    "states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage "
    f"endCursor }} nodes {{ {_PULL_FIELDS} }} }} }} }}"
)
BRANCH_PULLS_QUERY = (
    "query($owner: String!, $name: String!, $branch: String!, $cursor: String) { "
    "repository(owner: $owner, name: $name) { pullRequests(first: 50, after: $cursor, "
    "headRefName: $branch, states: [OPEN, CLOSED, MERGED]) { pageInfo { hasNextPage endCursor } "
    f"nodes {{ {_PULL_FIELDS} }} }} }} }}"
)
ENABLE_AUTO_MERGE = (
    "mutation($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID!, $body: String) { "
    "enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: $method, "
    "expectedHeadOid: $head, commitBody: $body}) { clientMutationId } }"
)
DISABLE_AUTO_MERGE = (
    "mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) "
    "{ clientMutationId } }"
)
MARK_READY = (
    "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) "
    "{ clientMutationId } }"
)
ENQUEUE = (
    "mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $id, "
    "expectedHeadOid: $head}) { mergeQueueEntry { state position } } }"
)
DEQUEUE = "mutation($id: ID!) { dequeuePullRequest(input: {id: $id}) { clientMutationId } }"
REVERT = (
    "mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: "
    "{pullRequestId: $id, title: $title, body: $body}) { revertPullRequest { number } } }"
)
