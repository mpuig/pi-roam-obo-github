// The obo.github contract:
// - `GithubDraftKind` (`obo.github.draft`): a staged GitHub draft PR candidate with its diff preview, SHA-256
//   fingerprint, reconciliation fence, cleanup status, and human-only publish/discard/cleanup actions.
// - `PublishDraftRequest` (`obo.github.publish`): raised by agents, answered by a Participant or above in Pi Roam's
//   native Inbox (desktop & mobile) with a collapsible "Show diff" preview.
// - `GithubToolsKind` (`obo.github.tools`): switchable agent toolset (`list_drafts`, `prepare_draft`,
//   `request_publish`), seeded in Pi.

import {
	bool,
	editor,
	type IdOf,
	method,
	nul,
	obj,
	oneOf,
	opt,
	participant,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { githubPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations.
export { messages } from "./messages.ts";

/** The obo.github agent tools' switches, in the order Settings shows them. */
export const GITHUB_SWITCHES = ["list_drafts", "prepare_draft", "request_publish"] as const;

/** The obo.github agent tools: one switch per tool; Use gives the agents those switched on. */
export const GithubToolsKind = githubPlugin.thing("tools", toolSwitches(GITHUB_SWITCHES, "GitHub drafts"));

/** A GitHub tools thing's id. */
export type GithubToolsId = IdOf<typeof GithubToolsKind>;

/** A draft PR's lifecycle status. */
export const DraftStatus = oneOf("pending_publish", "published", "discarded");

/** Whether the private local candidate directory has been cleaned up. */
export const CleanupStatus = oneOf("pending", "complete");

/** A draft's main view (`obo.github.draft`). */
export const GithubDraftView = githubPlugin.view("draft");

/** A staged GitHub draft PR (`obo.github.draft`). */
export const GithubDraftKind = githubPlugin.thing("draft", {
	version: 1,
	make: { atLeast: editor },
	state: {
		draftId: str(),
		repo: str(),
		title: str(),
		headBranch: str(),
		baseBranch: str(),
		diffStat: str(),
		diffPreview: str(),
		diffTruncated: bool(),
		fingerprint: str(),
		status: DraftStatus,
		prUrl: union([str(), nul()]),
		reconciliationRequired: bool(),
		cleanupStatus: CleanupStatus,
	},
	methods: {
		/** Publishes the approved draft PR using its exact fingerprint. */
		publish: method(obj({ fingerprint: str({ max: 64 }) })),
		/** Discards the draft using its exact fingerprint (also the escape hatch when reconciliation is required). */
		discard: method(obj({ fingerprint: str({ max: 64 }) })),
		/** Retries local cleanup of the private candidate directory for a terminal draft. */
		cleanup: method(),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"draftId",
				"repo",
				"title",
				"headBranch",
				"baseBranch",
				"diffStat",
				"diffPreview",
				"diffTruncated",
				"fingerprint",
				"status",
				"prUrl",
				"reconciliationRequired",
				"cleanupStatus",
			],
			atLeast: viewer,
		},
		decide: {
			label: messages.message("tickDecide"),
			for: "people",
			gives: ["read", "publish", "discard", "cleanup"],
			atLeast: participant,
		},
	},
	input: obj({
		draftId: opt(str({ max: 64 })),
		repo: opt(str({ max: 200 })),
		title: opt(str({ max: 256 })),
		headBranch: opt(str({ max: 64 })),
		baseBranch: opt(str({ max: 255 })),
		diffStat: opt(str({ max: 8192 })),
		diffPreview: opt(str({ max: 16_384 })),
		diffTruncated: opt(bool()),
		fingerprint: opt(str({ max: 64 })),
		status: opt(DraftStatus),
		prUrl: opt(union([str(), nul()])),
		reconciliationRequired: opt(bool()),
		cleanupStatus: opt(CleanupStatus),
	}),
});

/** Publish this staged GitHub draft PR? Raised by agents and answered by a person in the Inbox. */
export const PublishDraftRequest = githubPlugin.request("publish", {
	version: 1,
	input: obj({
		draftId: str({ max: 64 }),
		repo: str({ max: 200 }),
		title: str({ max: 256 }),
		headBranch: str({ max: 64 }),
		diffStat: str({ max: 8192 }),
		diffPreview: str({ max: 16_384 }),
		diffTruncated: bool(),
		fingerprint: str({ max: 64 }),
	}),
	answer: obj({ publish: bool() }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	title: messages.message("requestTitle"),
	describe: ({ repo, headBranch, title }) => `${title} (${repo} · ${headBranch})`,
	waiting: "Waiting for a person to approve publishing this GitHub draft PR",
});
