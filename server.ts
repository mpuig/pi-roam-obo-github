// The obo.github plugin on the server: serves `PublishDraftRequest`, `GithubDraftKind`, and `GithubToolsKind`.
import { bool, defineFacet, nul, obj, str, union } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import {
	CleanupStatus,
	DraftStatus,
	GITHUB_SWITCHES,
	GithubDraftKind,
	GithubToolsKind,
	PublishDraftRequest,
} from "./contract.ts";
import type { DraftService } from "./lib/draft-service.ts";
import { GitHubRefusal, type PublicDraft } from "./lib/types.ts";
import { githubPlugin } from "./plugin.ts";

/** The GitHub draft tools' switches, a value per thing (`switchesValue`). */
const GithubSwitches = githubPlugin.thingValue(GithubToolsKind, "switches", switchesValue(GITHUB_SWITCHES));

const DraftStateSchema = obj({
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
});

export type StoredDraftRecord = {
	draftId: string;
	repo: string;
	title: string;
	headBranch: string;
	baseBranch: string;
	diffStat: string;
	diffPreview: string;
	diffTruncated: boolean;
	fingerprint: string;
	status: "pending_publish" | "published" | "discarded";
	prUrl: string | null;
	reconciliationRequired: boolean;
	cleanupStatus: "pending" | "complete";
};

const EMPTY_DRAFT: StoredDraftRecord = {
	draftId: "",
	repo: "",
	title: "",
	headBranch: "",
	baseBranch: "main",
	diffStat: "",
	diffPreview: "",
	diffTruncated: false,
	fingerprint: "",
	status: "pending_publish",
	prUrl: null,
	reconciliationRequired: false,
	cleanupStatus: "pending",
};

/** Stored metadata for each `obo.github.draft` thing. */
const DraftRecord = githubPlugin.thingValue(GithubDraftKind, "record", {
	version: 1,
	schema: DraftStateSchema,
	empty: EMPTY_DRAFT,
});

function fromPublicDraft(draft: PublicDraft): StoredDraftRecord {
	return {
		draftId: draft.id,
		repo: draft.repo,
		title: draft.title,
		headBranch: draft.headBranch,
		baseBranch: draft.baseBranch,
		diffStat: draft.diffStat,
		diffPreview: draft.diffPreview ?? "",
		diffTruncated: draft.diffTruncated ?? false,
		fingerprint: draft.fingerprint,
		status: draft.status,
		prUrl: "prUrl" in draft && draft.prUrl ? draft.prUrl : null,
		reconciliationRequired: "reconciliationRequired" in draft ? Boolean(draft.reconciliationRequired) : false,
		cleanupStatus: draft.cleanupStatus,
	};
}

export function createGithubServerFacet(options: { service?: DraftService } = {}) {
	const { service } = options;
	return defineFacet((host, self) => {
		serveToolSwitches(host, GithubToolsKind, GITHUB_SWITCHES, GithubSwitches);
		serveRequestTypes(self, [PublishDraftRequest]);
		thingServer(host, GithubDraftKind, {
			values: [DraftRecord],
			implement: ({ thing, self: thingSelf }) => {
				const record = DraftRecord.at(thingSelf, thing);
				return {
					draftId: () => thingSelf.derive([record.value], ([r]) => r.draftId),
					repo: () => thingSelf.derive([record.value], ([r]) => r.repo),
					title: () => thingSelf.derive([record.value], ([r]) => r.title),
					headBranch: () => thingSelf.derive([record.value], ([r]) => r.headBranch),
					baseBranch: () => thingSelf.derive([record.value], ([r]) => r.baseBranch),
					diffStat: () => thingSelf.derive([record.value], ([r]) => r.diffStat),
					diffPreview: () => thingSelf.derive([record.value], ([r]) => r.diffPreview),
					diffTruncated: () => thingSelf.derive([record.value], ([r]) => r.diffTruncated),
					fingerprint: () => thingSelf.derive([record.value], ([r]) => r.fingerprint),
					status: () => thingSelf.derive([record.value], ([r]) => r.status),
					prUrl: () => thingSelf.derive([record.value], ([r]) => r.prUrl),
					reconciliationRequired: () => thingSelf.derive([record.value], ([r]) => r.reconciliationRequired),
					cleanupStatus: () => thingSelf.derive([record.value], ([r]) => r.cleanupStatus),
					publish: async ({ fingerprint }, ctx) => {
						const current = record.value.value;
						if (service) {
							try {
								const published = await service.publishDraft({
									draftId: current.draftId,
									fingerprint,
								});
								return await record.update(() => fromPublicDraft(published), ctx);
							} catch (error) {
								const latest = (await service.list()).find((item) => item.id === current.draftId);
								if (latest) await record.update(() => fromPublicDraft(latest), ctx);
								throw error;
							}
						}
						if (
							current.status !== "pending_publish" ||
							!current.fingerprint ||
							current.fingerprint !== fingerprint
						) {
							throw new GitHubRefusal("Exact pending GitHub draft approval required.");
						}
						if (current.reconciliationRequired) {
							throw new GitHubRefusal(
								"GitHub publish outcome requires manual reconciliation; no retry was dispatched. Inspect GitHub and discard the draft with its exact fingerprint to clean up locally.",
							);
						}
						return record.update(
							(prev) => ({
								...prev,
								status: "published",
								reconciliationRequired: false,
								cleanupStatus: "complete",
							}),
							ctx,
						);
					},
					discard: async ({ fingerprint }, ctx) => {
						const current = record.value.value;
						if (service) {
							try {
								const discarded = await service.discardDraft({
									draftId: current.draftId,
									fingerprint,
								});
								return await record.update(() => fromPublicDraft(discarded), ctx);
							} catch (error) {
								const latest = (await service.list()).find((item) => item.id === current.draftId);
								if (latest) await record.update(() => fromPublicDraft(latest), ctx);
								throw error;
							}
						}
						if (
							current.status !== "pending_publish" ||
							!current.fingerprint ||
							current.fingerprint !== fingerprint
						) {
							throw new GitHubRefusal("Exact pending GitHub draft approval required.");
						}
						return record.update(
							(prev) => ({
								...prev,
								status: "discarded",
								reconciliationRequired: false,
								cleanupStatus: "complete",
							}),
							ctx,
						);
					},
					cleanup: async (ctx) => {
						const current = record.value.value;
						if (service) {
							const cleaned = await service.cleanupDraft({ draftId: current.draftId });
							return record.update(() => fromPublicDraft(cleaned), ctx);
						}
						if (current.status === "pending_publish") {
							throw new GitHubRefusal("A terminal GitHub draft is required for cleanup.");
						}
						return record.update((prev) => ({ ...prev, cleanupStatus: "complete" }), ctx);
					},
				};
			},
			making: async ({ thing, input }, ctx) => {
				const initial: StoredDraftRecord = {
					draftId: input.draftId ?? EMPTY_DRAFT.draftId,
					repo: input.repo ?? EMPTY_DRAFT.repo,
					title: input.title ?? EMPTY_DRAFT.title,
					headBranch: input.headBranch ?? EMPTY_DRAFT.headBranch,
					baseBranch: input.baseBranch ?? EMPTY_DRAFT.baseBranch,
					diffStat: input.diffStat ?? EMPTY_DRAFT.diffStat,
					diffPreview: input.diffPreview ?? EMPTY_DRAFT.diffPreview,
					diffTruncated: input.diffTruncated ?? EMPTY_DRAFT.diffTruncated,
					fingerprint: input.fingerprint ?? EMPTY_DRAFT.fingerprint,
					status: input.status ?? EMPTY_DRAFT.status,
					prUrl: input.prUrl ?? EMPTY_DRAFT.prUrl,
					reconciliationRequired: input.reconciliationRequired ?? EMPTY_DRAFT.reconciliationRequired,
					cleanupStatus: input.cleanupStatus ?? EMPTY_DRAFT.cleanupStatus,
				};
				await DraftRecord.start(thing, initial, ctx);
			},
		});
	});
}

export default createGithubServerFacet();
