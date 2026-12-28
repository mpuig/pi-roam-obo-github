# Obo GitHub

Publish a Draft PR from your phone or desktop without handing GitHub credentials to the agent—and if the connection drops right before the reply comes back, know what you authorized and never retry blindly.

A native [Pi Roam](https://earendil.com/posts/pi-roam/) (`1.12+`) plugin for two-step **GitHub Draft PRs** with collapsible **Show diff** review in the Pi Roam Inbox, separate single-use JIT grants for push and PR creation, push restricted to `obo/…` branches, and explicit reconciliation fences (`reconciliationRequired`) when an external outcome is uncertain.

Part of the [Obo](https://github.com/mpuig/obo) (*on behalf of*) plugin family alongside [pi-roam-obo-vault](https://github.com/mpuig/pi-roam-obo-vault) and [pi-roam-obo-gmail](https://github.com/mpuig/pi-roam-obo-gmail).

## Install

Into a running Pi Roam (`1.12+`):

```sh
pi-roam plugin install https://github.com/mpuig/pi-roam-obo-github
```

## What it provides

- **Two-step Draft PR workflow (`obo.github.draft`)**:
  1. **Prepare**: Stages a local candidate without pushing, refuses empty diffs, and records `diffStat`, a bounded 16 KiB `diffPreview` (`diffTruncated`), and an exact SHA-256 `fingerprint`.
  2. **Publish**: Requires human approval with the exact unexpired `fingerprint`, consumes two separate single-use JIT grants (one for `git push` to a new `obo/…` branch with `--force-with-lease`, one for `POST /repos/<owner>/<repo>/pulls` with `draft: true`), and never touches `main` or merges.
- **Inbox approval card (`obo.github.publish`)**: Renders collapsible `<details>Show diff</details>` alongside repo, branch, and fingerprint directly in Pi Roam's Inbox.
- **Recovery**: Uncertain network outcomes set `reconciliationRequired` (blocking blind retries) with an explicit `discard` escape hatch and recoverable local cleanup (`cleanupStatus`).
- **Agent toolset (`obo.github.tools`)**:
  - `obo__github__tools__list_drafts` — Inspect staged Draft PRs and statuses.
  - `obo__github__tools__request_publish` — Raise a `PublishDraftRequest` card in the Pi Roam Inbox (agents never push directly).

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```
