# 009 Gitea

dsh-superagent can receive work from a self-hosted Gitea instance. The Gitea Source is a separate plugin entry, `./gitea-watch`, and is disabled in the bundle until an operator enables it.

> **Scope of this first integration.** The Gitea Source reads a repository, turns issues, pull-request conversations, reviews, and notifications into Triggers, replies through the Gitea API, and follows subscribed Threads. The deployment provider and the worker tooling (a `gh`-equivalent CLI and pull-request binding) are not part of this step; the source is exercised by `tests/gitea.spec.ts` and by the live check described below. See [006 Deployment](006-deployment.md) for the GitHub deployment it builds on.

## What it reads

| Stream | Gitea endpoint | Notes |
| --- | --- | --- |
| Notifications of the agent account | `GET /repos/{owner}/{repo}/notifications` | `since`, `all`, `page`, `limit`; `subject.latest_comment_url` names the newest comment |
| New Issues and pull requests | `GET /repos/{owner}/{repo}/issues?type=issues\|pulls&since=…` | Switched on with `observeIssues` / `observePulls` |
| Repository comments | `GET /repos/{owner}/{repo}/issues/comments?since=…` | Switched on with `observeComments` |
| Thread conversations | `GET /repos/{owner}/{repo}/issues/{index}/comments` | Polled for subscribed Threads |
| Reviews | `GET /repos/{owner}/{repo}/pulls/{index}/reviews` | A decision without a body still reaches the Ticket |
| Inline review comments | `GET /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments` | Gitea 28 has no `GET /pulls/{index}/comments`, so the reader walks the reviews |

## What it writes

- Issue and pull-request conversation comments: `POST /repos/{owner}/{repo}/issues/{index}/comments`.
- Review-thread replies: `POST /repos/{owner}/{repo}/pulls/{index}/comments/{id}/replies`.
- Every reply carries `<!-- dsh-superagent:<message id> -->`, so a retry recognises its own earlier comment instead of posting twice.
- A reply to a deleted (410), missing (404), or locked Issue is reported as `gone`; any other failure is retried by the Outbox.

## Configuration

| Field | Meaning |
| --- | --- |
| `baseUrl` | Instance root, for example `http://gitea.example:3000`, without `/api/v1` |
| `repository` | `owner/name` of the one repository this Source watches |
| `tokenFile` | Absolute path of a `0600` file holding one access token; reread on every request |
| `account` | Login owning the token; the agent's own messages never become Triggers |
| `bots` | Accounts treated as bots; their messages are inferred candidates at most |
| `pollSeconds` | Poll interval, 10 to 3600 seconds |
| `observeIssues`, `observePulls`, `observeComments` | Receive events that do not mention the agent, for the Policy's admission table to decide |

Create the token in Gitea under **Settings → Applications**, with repository read/write and notification access. The token file is read on every call, so rotating it needs no restart:

```sh
install -m 600 /dev/null ~/.config/dsh-superagent/gitea-token
printf '%s' '<token>' > ~/.config/dsh-superagent/gitea-token
```

## Differences from GitHub

| GitHub behaviour | Gitea |
| --- | --- |
| `ETag` / `304` polling | No ETag; the Source keeps a `since` cursor and relies on Trigger ID deduplication |
| `check-runs` | No such endpoint; CI is read from commit statuses or Gitea Actions runs (not yet wired) |
| `pulls/{index}/comments` | Absent in Gitea 28; review comments are read per review |
| `in_reply_to_id` | Absent; a reply is addressed by its review comment id |
| `[bot]` accounts and `type: Bot` | Gitea accounts are ordinary users; list them under `bots` |
| 100 items per page | 50 items per page (`max_response_items`) |
| `users.noreply.github.com` commit email | Use the account's real email or a dedicated address |

## Live check

`tests/gitea-live.spec.ts` creates one Issue, polls it through the real Source, replies through the real Channel, checks that a repeated send does not duplicate the comment, and deletes the Issue. It is skipped unless all of these are set:

```sh
GITEA_LIVE_URL=http://gitea.example:3000 \
GITEA_LIVE_REPO=owner/name \
GITEA_LIVE_ACCOUNT=agent-account \
GITEA_LIVE_TOKEN=<agent token> \
GITEA_LIVE_HUMAN=person-account \
GITEA_LIVE_HUMAN_TOKEN=<human token> \
pnpm vitest run tests/gitea-live.spec.ts
```

## Next steps

1. A deployment provider: resolve a Gitea repository and account in Setup, so the source runs without a GitHub deployment.
2. Worker tooling: a `gh`-equivalent command backed by the Gitea API, and pull-request binding for Tickets.
3. Optional webhooks: Gitea delivers `issues`, `issue_comment`, `pull_request`, and review events with an HMAC-SHA256 signature, which would remove the polling delay.
4. CI: read commit statuses and Gitea Actions runs the way the GitHub Source reads check runs.