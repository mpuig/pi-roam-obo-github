// The obo.github plugin on the server: serves `PublishDraftRequest`, `GithubDraftKind`, `GithubToolsKind`,
// and the internal `GithubBridge` (for server-side draft staging and Inbox approval settlement via `VaultAuthority`).

import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import {
	allow,
	BACKGROUND_CONTEXT,
	bool,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	type IdOf,
	invalid,
	nul,
	obj,
	type PiRoamPrincipal,
	type RequestId,
	str,
	union,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { RequestOutcomeOf, ServerRuntime, serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import {
	CleanupStatus,
	DraftStatus,
	GITHUB_SWITCHES,
	GithubDraftKind,
	GithubToolsKind,
	PublishDraftRequest,
} from "./contract.ts";
import { GithubBridge } from "./lib/bridge.ts";
import { createDraftService, type DraftService } from "./lib/draft-service.ts";
import { type PendingApproval, pendingApprovalsStore } from "./lib/pending-approvals.ts";
import { copySourceToWorkspace, validateSourceDir } from "./lib/source-copy.ts";
import type { createGitTransport } from "./lib/transport.ts";
import { GitHubRefusal, isFingerprint, isId, isRecord, type PublicDraft } from "./lib/types.ts";
import { createVaultAuthority } from "./lib/vault-authority.ts";
import { githubPlugin } from "./plugin.ts";

/** The GitHub draft tools' switches, a value per thing (`switchesValue`), migrated from v1 when `prepare_draft` was added. */
const baseGithubSwitches = switchesValue(GITHUB_SWITCHES);
const GithubSwitches = githubPlugin.thingValue(GithubToolsKind, "switches", {
	...baseGithubSwitches,
	version: 2,
	migrate: (old) => {
		const allowed = new Set<string>([...GITHUB_SWITCHES, "manage"]);
		return Array.isArray(old) ? old.filter((s): s is string => typeof s === "string" && allowed.has(s)) : [];
	},
});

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

export type GithubServerOptions = {
	service?: DraftService;
	home?: string;
	git?: ReturnType<typeof createGitTransport>;
	fetcher?: typeof fetch;
};

export function createGithubServerFacet(options: GithubServerOptions = {}) {
	const activeCtx = new AsyncLocalStorage<Ctx<PiRoamPrincipal>>();
	const home = options.home ?? process.env.OBO_GITHUB_HOME ?? homedir();
	const explicitService = options.service;
	const service =
		explicitService ??
		createDraftService({
			home,
			authority: createVaultAuthority(() => activeCtx.getStore()),
			...(options.git && { git: options.git }),
			...(options.fetcher && { fetcher: options.fetcher }),
		});

	const approvalStore = pendingApprovalsStore(home);
	const skipStartupRecovery = Boolean(
		explicitService && options.home === undefined && process.env.OBO_GITHUB_HOME === undefined,
	);

	function isPendingDraft(drafts: readonly PublicDraft[], draftId: string, fingerprint: string): boolean {
		return drafts.some(
			(item) =>
				item.id === draftId &&
				item.fingerprint === fingerprint &&
				item.status === "pending_publish" &&
				!("reconciliationRequired" in item && item.reconciliationRequired),
		);
	}

	async function hasDraftInService(draftId: string): Promise<boolean> {
		if (explicitService) return true;
		if (!isId(draftId)) return false;
		try {
			return (await service.list()).some((item) => item.id === draftId);
		} catch {
			return false;
		}
	}

	return defineFacet((host, self) => {
		const draftThings = new Map<string, Set<IdOf<typeof GithubDraftKind>>>();
		const trackedRequests = new Set<string>();
		const facetAbort = new AbortController();

		function rememberDraftThing(draftId: string, thing: IdOf<typeof GithubDraftKind>): void {
			if (!draftId) return;
			let set = draftThings.get(draftId);
			if (!set) {
				set = new Set();
				draftThings.set(draftId, set);
			}
			set.add(thing);
		}

		async function syncDraftThings(draftId: string, updated: PublicDraft, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
			const things = draftThings.get(draftId);
			if (!things || things.size === 0) return;
			const nextRecord = fromPublicDraft(updated);
			for (const thing of things) {
				await DraftRecord.start(thing, nextRecord, ctx).catch(() => undefined);
			}
		}

		function attachApprovalWatcher(serverHost: ServerRuntime["host"], binding: PendingApproval): void {
			const { request, draftId, fingerprint } = binding;
			if (trackedRequests.has(request) || facetAbort.signal.aborted) return;
			trackedRequests.add(request);
			const watchCtx = withAbortSignal(facetAbort.signal, BACKGROUND_CONTEXT);
			void serverHost
				.root(async (rootCtx) => {
					let settled = false;
					try {
						const outcomeRef = await rootCtx.get(RequestOutcomeOf, { request: request as RequestId });
						const outcome = await until(outcomeRef.outcome, (value) => value.kind !== "open", rootCtx);
						settled = true;
						if (
							outcome.kind === "resolved" &&
							isRecord(outcome.result) &&
							typeof outcome.result.publish === "boolean"
						) {
							const shouldPublish = outcome.result.publish;
							try {
								const updated = await activeCtx.run(rootCtx, () =>
									shouldPublish
										? service.publishDraft({
												draftId,
												fingerprint,
												...(rootCtx.abortSignal && { signal: rootCtx.abortSignal }),
											})
										: service.discardDraft({
												draftId,
												fingerprint,
												...(rootCtx.abortSignal && { signal: rootCtx.abortSignal }),
											}),
								);
								await syncDraftThings(draftId, updated, rootCtx);
							} catch {
								const latest = (await service.list().catch(() => [])).find((item) => item.id === draftId);
								if (latest) {
									await syncDraftThings(draftId, latest, rootCtx);
								}
							}
						}
					} finally {
						trackedRequests.delete(request);
						if (settled) {
							await approvalStore.remove(request).catch(() => undefined);
						}
					}
				}, watchCtx)
				.catch(() => {
					trackedRequests.delete(request);
				});
		}

		async function recoverPendingApprovals(serverHost: ServerRuntime["host"]): Promise<void> {
			if (skipStartupRecovery || facetAbort.signal.aborted) return;
			try {
				const { kept } = await approvalStore.prune(async (entries) => {
					const drafts = await service.list();
					return new Set(
						entries
							.filter(
								(entry) =>
									trackedRequests.has(entry.request) ||
									isPendingDraft(drafts, entry.draftId, entry.fingerprint),
							)
							.map((entry) => entry.request),
					);
				});
				if (facetAbort.signal.aborted) return;
				for (const binding of kept) {
					attachApprovalWatcher(serverHost, binding);
				}
			} catch {
				// Best-effort recovery; do not crash the server facet if the state directory is unavailable.
			}
		}

		serveToolSwitches(host, GithubToolsKind, GITHUB_SWITCHES, GithubSwitches);
		serveRequestTypes(self, [PublishDraftRequest]);
		contribute(host, githubPlugin.id("approval-recovery"), (objSelf) => {
			const runtime = objSelf.registry(ServerRuntime);
			objSelf.open(
				async () => facetAbort,
				(controller) => {
					controller.abort(new Error("obo.github: facet closed"));
				},
			);
			objSelf.on(runtime, ({ value }) => {
				if (value?.host) {
					void recoverPendingApprovals(value.host);
				}
			});
		});
		host.serve(
			GithubBridge,
			(_params, _principal, _admitted, objSelf) => {
				const runtime = objSelf.registry(ServerRuntime);
				return {
					prepareDraft: async ({ repo, title, sourceDir, connectionId }, ctx) => {
						let canonicalSource: string;
						try {
							canonicalSource = await validateSourceDir(sourceDir, home);
						} catch (error) {
							if (error instanceof GitHubRefusal && error.status === 400) {
								throw invalid("args", error.message);
							}
							throw error;
						}
						try {
							const prepared = await activeCtx.run(ctx, () =>
								service.prepareDraft({
									repo,
									...(title !== undefined && { title }),
									...(connectionId !== undefined && { connectionId }),
									prepareWorkspace: ({ workspace, signal }) =>
										copySourceToWorkspace(canonicalSource, workspace, signal),
									...(ctx.abortSignal && { signal: ctx.abortSignal }),
								}),
							);
							return {
								id: prepared.id,
								repo: prepared.repo,
								title: prepared.title,
								headBranch: prepared.headBranch,
								baseBranch: prepared.baseBranch,
								diffStat: prepared.diffStat,
								diffPreview: prepared.diffPreview ?? "",
								diffTruncated: prepared.diffTruncated ?? false,
								fingerprint: prepared.fingerprint,
								status: prepared.status,
								cleanupStatus: prepared.cleanupStatus,
							};
						} catch (error) {
							if (error instanceof GitHubRefusal && error.status === 400) {
								throw invalid("args", error.message);
							}
							throw error;
						}
					},
					trackApproval: async ({ request, draftId, fingerprint }) => {
						if (!isId(draftId) || !isFingerprint(fingerprint)) {
							throw invalid("args", "Invalid draftId or fingerprint.");
						}
						if (!isPendingDraft(await service.list(), draftId, fingerprint)) {
							throw invalid("args", `Pending GitHub draft not found for exact fingerprint: ${draftId}`);
						}
						if (trackedRequests.has(request)) {
							return { tracked: true };
						}
						const serverHost = runtime.value.host;
						if (!serverHost) {
							return { tracked: false };
						}
						const binding: PendingApproval = {
							request,
							draftId,
							fingerprint,
							trackedAt: Date.now(),
						};
						await approvalStore.upsert(binding);
						attachApprovalWatcher(serverHost, binding);
						return { tracked: true };
					},
				};
			},
			{
				admit: (_params, principal) =>
					principal.kind === "worker" || principal.kind === "server"
						? constant(allow({}))
						: constant(deny("obo.github: workers only")),
			},
		);

		thingServer(host, GithubDraftKind, {
			values: [DraftRecord],
			implement: ({ thing, self: thingSelf }) => {
				const record = DraftRecord.at(thingSelf, thing);
				thingSelf.on(record.value, ({ value }) => {
					if (value.draftId) rememberDraftThing(value.draftId, thing);
				});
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
						if (await hasDraftInService(current.draftId)) {
							try {
								const published = await activeCtx.run(ctx, () =>
									service.publishDraft({
										draftId: current.draftId,
										fingerprint,
										...(ctx.abortSignal && { signal: ctx.abortSignal }),
									}),
								);
								return await record.update(() => fromPublicDraft(published), ctx);
							} catch (error) {
								const latest = (await service.list().catch(() => [])).find(
									(item) => item.id === current.draftId,
								);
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
						if (await hasDraftInService(current.draftId)) {
							try {
								const discarded = await activeCtx.run(ctx, () =>
									service.discardDraft({
										draftId: current.draftId,
										fingerprint,
										...(ctx.abortSignal && { signal: ctx.abortSignal }),
									}),
								);
								return await record.update(() => fromPublicDraft(discarded), ctx);
							} catch (error) {
								const latest = (await service.list().catch(() => [])).find(
									(item) => item.id === current.draftId,
								);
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
						if (await hasDraftInService(current.draftId)) {
							const cleaned = await activeCtx.run(ctx, () => service.cleanupDraft({ draftId: current.draftId }));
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
				rememberDraftThing(initial.draftId, thing);
			},
		});
	});
}

export default createGithubServerFacet();
