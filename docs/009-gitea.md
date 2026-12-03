# 009 Gitea

dsh-superagent can receive work from a self-hosted Gitea instance. The Gitea Source is a separate plugin entry, `./gitea-watch`, and is disabled in the bundle until an operator enables it.

> **Scope.** The Source, the deployment provider, a `gh`-compatible worker CLI (`gitea-gh`), pull-request lifecycle binding, and commit-status CI are implemented. Webhooks and several repositories per instance are not.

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

## Deployment

Setup chooses the Gitea deployment when the GitHub Source names no repository and no CLI, and the Gitea Source names an instance, repository, token file, and account. It then checks the token's account, the repository, and push access, writes `gitea-gh` under the state directory, and points the `gh` shim and the git credential helper at it. Workers call `gh` as usual; the wrapper maps `api`, `pr`, and `issue` to the Gitea API, and `auth git-credential` answers git with the agent's token.

Requirements: git 2.32 or later, a token with repository read and write, and an account the token belongs to that may push to the repository. The account's email (or `<account>@<instance host>` when the profile has none) is the commit email.

Enable the `dsh-superagent-gitea` plugin in the profile's patch (`disabled: false`) and restart before filling the Gitea card under Sources; the setup agent in `SETUP.md` at the repository root covers the GitHub path only. Because a Gitea deployment resolves without GitHub, also disable the GitHub plugin there (`- id: dsh-superagent-github` with `disabled: true`), so no GitHub Source polls an empty configuration.

Every configuration field defaults to empty, so a freshly installed instance — which stores no configuration — is valid and the Settings page still renders; Setup leaves it alone until the instance, repository, token file and account are all set.

The Source fills the `DSH_SUPERAGENT_GITHUB_REPOSITORY`, `_ACCOUNT`, `_COMMIT_EMAIL` and `_NUMBER` variables the built-in prompts name, with the Gitea account and repository, so worker instructions stay shared between forges.

Auto-merge: `gh pr merge --auto` maps to Gitea's `merge_when_checks_succeed`, and `--disable-auto` cancels it. Gitea merges immediately when the branch requires neither approvals nor passing statuses, so leave the Delivery requirements' merge CLI unnamed unless the branch protection makes the agent wait; the wrapper always acts as the agent account, never a separate merge account.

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
| `observeCi` | Receive default-branch commit status changes; the first read is the baseline |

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

## Pull requests and CI

A Ticket follows its origin pull request, or an agent pull request on a branch whose last path segment is `DSH_SUPERAGENT_NAME`. The poller reads those pull requests, binds them to the Ticket, and reports a merge or close to the Engine, which ends the Ticket; other Channels receive the terminal notice.

CI comes from commit statuses, because Gitea has no check-runs endpoint. The first read of a pull request or of the default branch is a baseline; later changes become Triggers (`gitea-ci`) and a thread fact, so a worker can wait for CI. A status context counts by its newest report.

## Changing the repository

A deployment watches one repository. Pointing an existing deployment at another one leaves the Threads it already follows — `gitea:<number>` — naming the old repository. The poller re-reads an Issue whose Thread URL names another instance or repository, correcting its `isPr`, URL and events instead of requesting the old repository's numbers. Triggers, cursors and Decisions still belong to the old repository, so a second repository is better served by a second profile with its own state directory.

## Cleaning up

An ended Ticket keeps its worktree: the directory the prepare command made still holds the branch's checkout. `scripts/cleanup-worktrees.py --profile <profile>` reports the ended Tickets whose directory is still a registered worktree of its clone, and `--apply` removes those worktrees. Branches stay, and anything it cannot verify — a directory that is not a worktree, or a live Ticket's — is left alone.

## Live check

`tests/runtime.spec.ts` also boots the real `Runtime` on a simulated DeepSeek Harness host with a Gitea deployment: setup resolves the instance, an Issue mention becomes a ticket, the worker's report binds its pull request, and the poller ends the ticket when that pull request merges.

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

1. Optional webhooks: Gitea delivers `issues`, `issue_comment`, `pull_request`, and review events with an HMAC-SHA256 signature, which would remove the polling delay.
2. Gitea Actions runs as a second CI source beside commit statuses.
3. Several repositories per instance, which today would need one deployment per repository.
