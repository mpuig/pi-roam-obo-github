// The obo.github plugin on a session's worker: exposes `obo__github__tools__list_drafts`,
// `obo__github__tools__prepare_draft`, and `obo__github__tools__request_publish` through `GithubToolsKind`
// (`switchedTools` + `switchesTools`).
// Agents can stage local drafts via the server bridge (never touching VaultAuthority or tokens), inspect staged drafts
// in `~/.obo-github`, and raise a `PublishDraftRequest` (`obo.github.publish`) in Pi Roam's Inbox for human approval —
// never pushing or calling GitHub REST APIs directly.

import { homedir } from "node:os";
import {
	agentTool,
	arr,
	bool,
	type Context,
	contribute,
	defineFacet,
	described,
	invalid,
	nul,
	obj,
	opt,
	type RequestId,
	type SessionId,
	SessionRequestReceipt,
	str,
	union,
	Workspace,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { chord, raiseAsAgents, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	makeAsAgents,
	switchedTools,
	switchesTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	CleanupStatus,
	DraftStatus,
	GITHUB_SWITCHES,
	GithubDraftKind,
	GithubToolsKind,
	PublishDraftRequest,
} from "./contract.ts";
import { GithubBridge, type PreparedDraftResult } from "./lib/bridge.ts";
import { validateSourceDir } from "./lib/source-copy.ts";
import { githubStore } from "./lib/store.ts";
import { type Draft, GitHubRefusal, isId, isRepo, isTitle, publicDraft } from "./lib/types.ts";
import { githubPlugin } from "./plugin.ts";

/** The namespace's one line in every request's `codemode` section. */
export const GITHUB_TOOLS_DESCRIPTION =
	"Stage local GitHub draft PRs, inspect staged drafts in ~/.obo-github, and request human approval in Pi Roam's Inbox to publish them.";

/** On-demand instructions (`api("obo__github__tools")`), kept under code mode's 400-character limit. */
export const GITHUB_TOOLS_INSTRUCTIONS =
	"Call list_drafts to inspect staged drafts. Call prepare_draft with repo and sourceDir to stage local changes " +
	"without pushing. Call request_publish with a pending draftId to raise a human approval request in Pi Roam's " +
	"Inbox; agents never push or call the GitHub API directly.";

/** Installed tool name for listing staged drafts. */
export const LIST_DRAFTS_TOOL = agentTool(GithubToolsKind.name, "list_drafts");

/** Installed tool name for staging a local draft PR from a working directory. */
export const PREPARE_DRAFT_TOOL = agentTool(GithubToolsKind.name, "prepare_draft");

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

/** Output schema of `obo__github__tools__prepare_draft`. */
const PrepareDraftAnswer = obj({
	id: str(),
	repo: str(),
	title: str(),
	headBranch: str(),
	baseBranch: str(),
	status: DraftStatus,
	diffStat: str(),
	diffTruncated: bool(),
	fingerprint: str(),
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
	readonly session?: SessionId;
	readonly raise?: typeof raiseAsAgents;
	readonly prepareDraft?: (
		args: { repo: string; title?: string; sourceDir: string; connectionId?: string },
		context: Context,
	) => Promise<PreparedDraftResult>;
	readonly trackApproval?: (
		args: { request: RequestId; draftId: string; fingerprint: string },
		context: Context,
	) => Promise<void>;
	readonly makeDraftThing?: (
		args: { draft: PreparedDraftResult; workspace?: WorkspaceId },
		context: Context,
	) => Promise<void>;
};

/** Builds the obo.github agent tools (`list_drafts`, `prepare_draft`, and `request_publish`). */
export function githubTools(options: GithubToolsOptions = {}) {
	const resolveHome = options.home ?? homedir;
	const now = options.now ?? Date.now;
	const raise = options.raise ?? raiseAsAgents;

	const prepareDraftOnServer: NonNullable<GithubToolsOptions["prepareDraft"]> =
		options.prepareDraft ??
		(async (args, context) =>
			chord(async (ctx) => {
				const bridge = await ctx.get(GithubBridge, {});
				return bridge.prepareDraft(args, ctx);
			}, context));

	const trackApprovalOnServer: NonNullable<GithubToolsOptions["trackApproval"]> | undefined =
		options.trackApproval ??
		(options.raise === undefined
			? async (args, context) => {
					await chord(async (ctx) => {
						const bridge = await ctx.get(GithubBridge, {});
						await bridge.trackApproval(args, ctx);
					}, context);
				}
			: undefined);

	const makeDraftThingInWorkspace: NonNullable<GithubToolsOptions["makeDraftThing"]> =
		options.makeDraftThing ??
		(async ({ draft, workspace }, context) => {
			const hereWorkspace = (options.session ?? workspace) as WorkspaceId | undefined;
			if (!hereWorkspace) return;
			await chord(async (ctx) => {
				const here = await ctx.get(Workspace, { workspace: hereWorkspace });
				await makeAsAgents(
					here,
					workspace,
					GithubDraftKind,
					{
						name: draft.title,
						input: {
							draftId: draft.id,
							repo: draft.repo,
							title: draft.title,
							headBranch: draft.headBranch,
							baseBranch: draft.baseBranch,
							diffStat: draft.diffStat,
							diffPreview: draft.diffPreview,
							diffTruncated: draft.diffTruncated,
							fingerprint: draft.fingerprint,
							status: draft.status,
							prUrl: null,
							reconciliationRequired: false,
							cleanupStatus: draft.cleanupStatus,
						},
					},
					ctx,
				);
			}, context);
		});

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

	const prepareDraftTool = defineTool({
		name: PREPARE_DRAFT_TOOL,
		description:
			"Stages a local GitHub draft PR from a working directory without pushing. Copies working files (excluding " +
			".git, node_modules, .env*) into an isolated candidate workspace on the server, computes diffStat, a 16 KiB " +
			"diffPreview, and SHA-256 fingerprint, and places a GithubDraftKind card in the session or workspace.",
		parameters: obj({
			repo: described(str({ min: 3, max: 200 }), "GitHub repository in owner/name format."),
			title: opt(described(str({ min: 1, max: 256 }), "Optional draft PR title.")),
			sourceDir: described(str({ min: 1, max: 1024 }), "Absolute path to the local working directory."),
			connectionId: opt(described(str({ max: 64 }), "Optional GitHub vault connection id.")),
			workspace: opt(described(WorkspaceId, "Optional workspace id to place the draft card thing in.")),
		}),
		structuredOutputSchema: PrepareDraftAnswer,
		replay: "unsafe",
		execute: async ({ repo, title, sourceDir, connectionId, workspace }, _api, context) => {
			if (!isRepo(repo)) {
				throw invalid("args", `Invalid GitHub repository: ${repo}`);
			}
			if (title !== undefined && !isTitle(title)) {
				throw invalid("args", "Invalid GitHub draft title.");
			}
			if (connectionId !== undefined && !isId(connectionId)) {
				throw invalid("args", `Invalid GitHub connection id: ${connectionId}`);
			}
			let canonicalSource: string;
			try {
				canonicalSource = await validateSourceDir(sourceDir, resolveHome());
			} catch (error) {
				if (error instanceof GitHubRefusal) {
					throw invalid("args", error.message);
				}
				throw error;
			}
			const prepared = await prepareDraftOnServer(
				{
					repo,
					...(title !== undefined && { title }),
					sourceDir: canonicalSource,
					...(connectionId !== undefined && { connectionId }),
				},
				context,
			);
			await makeDraftThingInWorkspace({ draft: prepared, workspace }, context);
			return answered({
				id: prepared.id,
				repo: prepared.repo,
				title: prepared.title,
				headBranch: prepared.headBranch,
				baseBranch: prepared.baseBranch,
				status: prepared.status,
				diffStat: prepared.diffStat,
				diffTruncated: prepared.diffTruncated,
				fingerprint: prepared.fingerprint,
			});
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
			const receipt = await raise(PublishDraftRequest, { input, why: reason }, context);
			if (trackApprovalOnServer) {
				await trackApprovalOnServer(
					{
						request: receipt.request,
						draftId: pub.id,
						fingerprint: pub.fingerprint,
					},
					context,
				);
			}
			return answered(receipt);
		},
	});

	return [listDraftsTool, prepareDraftTool, requestPublishTool] as const;
}

export default defineFacet((host, self) => {
	contribute(host, githubPlugin.id("tools"), (objSelf) =>
		switchedTools(objSelf, GithubToolsKind, githubTools({ session: objSelf.registry(WorkerRuntime).value.session })),
	);
	switchesTools(self, GithubToolsKind, {
		description: GITHUB_TOOLS_DESCRIPTION,
		instructions: GITHUB_TOOLS_INSTRUCTIONS,
		names: GITHUB_SWITCHES,
		seed: "GitHub drafts",
	});
});
