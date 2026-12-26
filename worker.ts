// The obo.github plugin on a session's worker: exposes `obo__github__tools__list_drafts` and
// `obo__github__tools__request_publish` through `GithubToolsKind` (`switchedTools` + `switchesTools`).
// Agents can only inspect staged drafts in `~/.obo-github` (never tokens) and raise a `PublishDraftRequest`
// (`obo.github.publish`) in Pi Roam's Inbox for human approval — never pushing or calling GitHub REST APIs directly.

import { homedir } from "node:os";
import {
	agentTool,
	arr,
	bool,
	defineFacet,
	described,
	invalid,
	nul,
	obj,
	opt,
	SessionRequestReceipt,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { raiseAsAgents } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, switchedTools, switchesTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { CleanupStatus, DraftStatus, GITHUB_SWITCHES, GithubToolsKind, PublishDraftRequest } from "./contract.ts";
import { githubStore } from "./lib/store.ts";
import { type Draft, isId, publicDraft } from "./lib/types.ts";

/** The namespace's one line in every request's `codemode` section. */
export const GITHUB_TOOLS_DESCRIPTION =
	"Inspect staged GitHub draft PRs in ~/.obo-github and request human approval in Pi Roam's Inbox to publish them.";

/** On-demand instructions (`api("obo__github__tools")`), kept under code mode's 400-character limit. */
export const GITHUB_TOOLS_INSTRUCTIONS =
	"Call list_drafts to inspect staged drafts and their ids. Call request_publish with a pending draftId to raise " +
	"a human approval request in Pi Roam's Inbox; agents never push or call the GitHub API directly.";

/** Installed tool name for listing staged drafts. */
export const LIST_DRAFTS_TOOL = agentTool(GithubToolsKind.name, "list_drafts");

/** Installed tool name for requesting human publish approval in the Inbox. */
export const REQUEST_PUBLISH_TOOL = agentTool(GithubToolsKind.name, "request_publish");

/** Sanitized draft summary returned to agents (never includes tokens, connectionId, or candidateDir). */
const DraftSummary = obj({
	id: str(),
	repo: str(),
	title: str(),
	headBranch: str(),
	status: DraftStatus,
	diffStat: str(),
	prUrl: union([str(), nul()]),
	reconciliationRequired: bool(),
	cleanupStatus: CleanupStatus,
});

/** Output schema of `obo__github__tools__list_drafts`. */
const ListDraftsAnswer = obj({
	drafts: arr(DraftSummary),
});

function summarizeDraft(draft: Draft) {
	const pub = publicDraft(draft);
	return {
		id: pub.id,
		repo: pub.repo,
		title: pub.title,
		headBranch: pub.headBranch,
		status: pub.status,
		diffStat: pub.diffStat,
		prUrl: "prUrl" in pub && pub.prUrl ? pub.prUrl : null,
		reconciliationRequired: "reconciliationRequired" in pub ? Boolean(pub.reconciliationRequired) : false,
		cleanupStatus: pub.cleanupStatus,
	};
}

export type GithubToolsOptions = {
	readonly home?: () => string;
	readonly now?: () => number;
	readonly raise?: typeof raiseAsAgents;
};

/** Builds the obo.github agent tools (`list_drafts` and `request_publish`). */
export function githubTools(options: GithubToolsOptions = {}) {
	const resolveHome = options.home ?? homedir;
	const now = options.now ?? Date.now;
	const raise = options.raise ?? raiseAsAgents;

	const listDraftsTool = defineTool({
		name: LIST_DRAFTS_TOOL,
		description:
			"Lists staged GitHub draft PRs from ~/.obo-github with their id, repo, title, headBranch, status, diffStat, " +
			"prUrl, reconciliationRequired, and cleanupStatus (never tokens or local paths).",
		parameters: obj({
			status: opt(described(DraftStatus, "Optional lifecycle status filter.")),
		}),
		structuredOutputSchema: ListDraftsAnswer,
		replay: "safe",
		execute: async ({ status }) => {
			const drafts = await githubStore(resolveHome()).read();
			const filtered = status === undefined ? drafts : drafts.filter((draft) => draft.status === status);
			return answered({ drafts: filtered.map(summarizeDraft) });
		},
	});

	const requestPublishTool = defineTool({
		name: REQUEST_PUBLISH_TOOL,
		description:
			"Raises a PublishDraftRequest (obo.github.publish) in Pi Roam's Inbox so a human reviewer can inspect the " +
			"staged diff and approve publishing the draft PR. Never pushes or calls the GitHub REST API directly.",
		parameters: obj({
			draftId: described(str({ min: 1, max: 64 }), `The staged draft's id from ${LIST_DRAFTS_TOOL}.`),
			why: opt(described(str({ max: 4000 }), "Optional context shown to the human reviewer in the Inbox.")),
		}),
		structuredOutputSchema: SessionRequestReceipt,
		replay: "unsafe",
		execute: async ({ draftId, why }, _api, context) => {
			if (!isId(draftId)) {
				throw invalid("args", `Invalid GitHub draft id: ${draftId}`);
			}
			const drafts = await githubStore(resolveHome()).read();
			const draft = drafts.find((item) => item.id === draftId);
			if (draft === undefined) {
				throw invalid("args", `Staged GitHub draft not found: ${draftId}`);
			}
			if (draft.status !== "pending_publish") {
				throw invalid("args", `Staged GitHub draft ${draftId} is ${draft.status}, not pending_publish.`);
			}
			if (draft.reconciliationRequired) {
				throw invalid(
					"args",
					`Staged GitHub draft ${draftId} requires manual reconciliation and cannot be published.`,
				);
			}
			if (draft.expiresAt <= now()) {
				throw invalid("args", `Staged GitHub draft ${draftId} has expired.`);
			}
			const pub = publicDraft(draft);
			const input = {
				draftId: pub.id,
				repo: pub.repo,
				title: pub.title,
				headBranch: pub.headBranch,
				diffStat: pub.diffStat.slice(0, 8192),
				diffPreview: (pub.diffPreview ?? "").slice(0, 16_384),
				diffTruncated: pub.diffTruncated ?? false,
				fingerprint: pub.fingerprint,
			};
			const reason = why ?? `Publish staged GitHub draft PR "${pub.title}" (${pub.repo} · ${pub.headBranch})`;
			return answered(await raise(PublishDraftRequest, { input, why: reason }, context));
		},
	});

	return [listDraftsTool, requestPublishTool] as const;
}

export default defineFacet((_host, self) => {
	switchedTools(self, GithubToolsKind, githubTools());
	switchesTools(self, GithubToolsKind, {
		description: GITHUB_TOOLS_DESCRIPTION,
		instructions: GITHUB_TOOLS_INSTRUCTIONS,
		names: GITHUB_SWITCHES,
		seed: "GitHub drafts",
	});
});
