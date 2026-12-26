import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJitGrantManager, type JitGrantHandle, type JitGrantManager } from "./jit-grant.ts";
import { githubStore, maxDrafts } from "./store.ts";
import { createDraftPullRequest, createGitTransport } from "./transport.ts";
import {
	type Draft,
	fingerprint,
	GitHubRefusal,
	isCleaned,
	isFingerprint,
	isHead,
	isId,
	isRepo,
	isTitle,
	type PublicDraft,
	publicDraft,
	unavailable,
} from "./types.ts";

const withoutSignal = new AbortController().signal;
const lifetime = 30 * 60_000;

const noAuthority = () =>
	new GitHubRefusal(
		"Select one active GitHub connection with repo scope and an explicit allowance for this repository.",
	);
const reconcile = () =>
	new GitHubRefusal(
		"GitHub publish outcome requires manual reconciliation; no retry was dispatched. Inspect GitHub and discard the draft with its exact fingerprint to clean up locally.",
	);

export type DraftApproval = { draftId: string; fingerprint: string; signal?: AbortSignal };

export type PrepareDraftInput = {
	connectionId?: string;
	repo: string;
	title?: string;
	prepareWorkspace: (ctx: { workspace: string; draftId: string; signal: AbortSignal }) => Promise<void>;
	signal?: AbortSignal;
};

export type ResolveSecretRequest = {
	connectionId: string;
	assignmentId: string;
	repo: string;
	host: "github.com" | "api.github.com";
	path: string;
	ttlMs: number;
};

export type GitHubAuthority = {
	selectConnection(repo: string, connectionId?: string): Promise<string>;
	resolveSecret(
		connectionId: string,
		request?: ResolveSecretRequest,
	): string | undefined | Promise<string | undefined>;
	registerDependent?: (input: {
		connectionId: string;
		id: string;
		onRevoke: () => void;
	}) => Promise<() => void> | (() => void);
};

export type IssuedGrantEvent = {
	grantId: string;
	connectionId: string;
	assignmentId: string;
	host: "github.com" | "api.github.com";
	path: string;
	maxRequests: number;
	ttlMs: number;
};

type GateCheckDecision = Readonly<{ ok: true } | { ok: false; reason: string }>;

async function runPublishGate<T>(
	checks: { checkAuthority: () => Promise<GateCheckDecision>; checkRule: () => Promise<GateCheckDecision> },
	action: () => Promise<T>,
	signal: AbortSignal,
): Promise<{ ok: true; result: T } | { ok: false; reason: string; failedAfterDispatch?: boolean }> {
	const observe = async (check: () => Promise<GateCheckDecision>): Promise<GateCheckDecision> => {
		try {
			const decision = await check();
			if (decision.ok) return { ok: true };
			if (typeof decision.reason === "string") return { ok: false, reason: decision.reason };
		} catch {
			// A check that cannot provide an explicit decision cannot authorize dispatch.
		}
		return { ok: false, reason: "Policy check unavailable" };
	};

	if (signal.aborted) return { ok: false, reason: "Action aborted before dispatch" };
	const initial = await observe(checks.checkAuthority);
	if (!initial.ok) return { ok: false, reason: initial.reason };
	if (signal.aborted) return { ok: false, reason: "Action aborted before dispatch" };
	const rule = await observe(checks.checkRule);
	if (!rule.ok) return { ok: false, reason: rule.reason };
	if (signal.aborted) return { ok: false, reason: "Action aborted before dispatch" };
	const final = await observe(checks.checkAuthority);
	if (!final.ok) return { ok: false, reason: final.reason };
	if (signal.aborted) return { ok: false, reason: "Action aborted before dispatch" };

	try {
		const result = await action();
		return { ok: true, result };
	} catch {
		return { ok: false, reason: "Action failed after dispatch", failedAfterDispatch: true };
	}
}

export function createDraftService({
	home,
	authority,
	now = Date.now,
	git = createGitTransport(),
	grants = createJitGrantManager({ now }),
	fetcher,
	removeDir = (path) => rm(path, { recursive: true, force: true }),
	onGrantIssued,
}: {
	home: string;
	authority: GitHubAuthority;
	now?: () => number;
	git?: ReturnType<typeof createGitTransport>;
	grants?: JitGrantManager;
	fetcher?: typeof fetch;
	removeDir?: (path: string) => Promise<void>;
	onGrantIssued?: (event: IssuedGrantEvent) => void;
}) {
	const store = githubStore(home);
	let preparing = false;

	async function selectAuthority(repo: string, id?: string): Promise<string> {
		try {
			const selected = await authority.selectConnection(repo, id);
			if (!isId(selected)) throw noAuthority();
			return selected;
		} catch (error) {
			if (error instanceof GitHubRefusal) throw error;
			throw noAuthority();
		}
	}

	async function dependent<T>(
		connectionId: string,
		id: string,
		signal: AbortSignal,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		if (!authority.registerDependent) return work(signal);
		const revoked = new AbortController();
		const release = await authority.registerDependent({
			connectionId,
			id,
			onRevoke() {
				revoked.abort();
			},
		});
		try {
			return await work(AbortSignal.any([signal, revoked.signal]));
		} finally {
			release();
		}
	}

	function issueSingleUseGrant(
		connectionId: string,
		assignmentId: string,
		repo: string,
		host: "github.com" | "api.github.com",
		path: string,
	): JitGrantHandle {
		const ttlMs = 30_000;
		const maxRequests = 1;
		const handle = grants.issue({
			connectionId,
			assignmentId,
			allowedHosts: [host],
			allowedPathPrefixes: [path],
			maxRequests,
			ttlMs,
			secretProvider: (connId) =>
				authority.resolveSecret(connId, {
					connectionId: connId,
					assignmentId,
					repo,
					host,
					path,
					ttlMs,
				}),
		});
		onGrantIssued?.({
			grantId: handle.grantId,
			connectionId,
			assignmentId,
			host,
			path,
			maxRequests,
			ttlMs,
		});
		return handle;
	}

	function approved(state: Draft[], { draftId, fingerprint: fp }: DraftApproval, requireFresh: boolean) {
		const index = state.findIndex((item) => item.id === draftId);
		const item = state[index];
		if (!item || item.fingerprint !== fp || item.status !== "pending_publish") {
			throw new GitHubRefusal("Exact pending GitHub draft approval required.");
		}
		if (requireFresh && item.reconciliationRequired) throw reconcile();
		if (!isHead(item.headBranch, item.baseBranch) || (requireFresh && item.expiresAt <= now())) {
			throw new GitHubRefusal("GitHub draft is expired or has an unsafe head branch.");
		}
		return { index, item };
	}

	function validateApproval({ draftId, fingerprint: fp }: DraftApproval) {
		if (!isId(draftId) || !isFingerprint(fp)) throw new GitHubRefusal("Invalid draft ID or fingerprint.", 400);
	}

	async function cleanupDraft({ draftId }: { draftId: string }): Promise<PublicDraft> {
		if (!isId(draftId)) throw new GitHubRefusal("Invalid draft ID.", 400);
		const pending: { done: PublicDraft } | { scratch: string } = await store.update((state, root) => {
			const draft = state.find((item) => item.id === draftId);
			if (!draft || draft.status === "pending_publish") {
				throw new GitHubRefusal("A terminal GitHub draft is required for cleanup.");
			}
			if (draft.cleanupStatus === "complete") return { done: publicDraft(draft) };
			return { scratch: join(root, draft.candidateDir) };
		});
		if ("done" in pending) return pending.done;
		try {
			await removeDir(pending.scratch);
		} catch {
			throw new GitHubRefusal(
				"Private GitHub candidate cleanup failed. Inspect the durable draft and retry local cleanup.",
				503,
			);
		}
		return store.update((state) => {
			const index = state.findIndex((item) => item.id === draftId);
			const draft = state[index];
			if (!draft || draft.status === "pending_publish") {
				throw new GitHubRefusal("A terminal GitHub draft is required for cleanup.");
			}
			if (draft.cleanupStatus === "complete") return publicDraft(draft);
			const { candidateDir: _candidateDir, ...terminal } = draft;
			const cleaned: Draft = { ...terminal, cleanupStatus: "complete" };
			state[index] = cleaned;
			return publicDraft(cleaned);
		});
	}

	function isCleanupReplay(item: Draft | undefined, input: DraftApproval, status: "published" | "discarded") {
		return item?.status === status && item.fingerprint === input.fingerprint && item.cleanupStatus === "pending";
	}

	return {
		cleanupDraft,
		async list(): Promise<PublicDraft[]> {
			return (await store.read()).map(publicDraft);
		},
		async prepareDraft({
			connectionId,
			repo,
			title = "Obo draft candidate",
			prepareWorkspace,
			signal = withoutSignal,
		}: PrepareDraftInput): Promise<PublicDraft> {
			if (!isRepo(repo) || (connectionId !== undefined && !isId(connectionId)) || !isTitle(title)) {
				throw new GitHubRefusal("Invalid GitHub draft preparation request.", 400);
			}
			if (preparing) throw new GitHubRefusal("Another GitHub draft is being prepared.");
			preparing = true;
			let scratch: string | undefined;
			let candidate: string | undefined;
			let saved = false;
			try {
				const selected = await selectAuthority(repo, connectionId);
				const state = await store.read();
				if (state.length >= maxDrafts && !state.some(isCleaned))
					throw new GitHubRefusal("GitHub draft store is full.");
				const id = randomUUID();
				const head = `obo/${id.slice(0, 12)}`;
				return await dependent(selected, `github-prepare-${id}`, signal, async (active) => {
					active.throwIfAborted();
					const directory = join(await store.root(), id);
					await mkdir(directory, { mode: 0o700 });
					candidate = directory;
					const work = await mkdtemp(join(tmpdir(), "obo-github-"));
					scratch = work;
					const workspace = join(work, "workspace");
					await mkdir(workspace, { mode: 0o700 });
					const opts = { scratch: directory, gitDir: join(directory, "repo.git"), signal: active };
					const clonePath = `/${repo}.git`;
					const access = issueSingleUseGrant(selected, id, repo, "github.com", clonePath);
					const { base, baseCommit } = await (async () => {
						try {
							return await access.withAuthorizedSecret("github.com", clonePath, async (bearer) =>
								git.clone({ ...opts, repo, bearer }),
							);
						} finally {
							access.revoke();
						}
					})();
					await git.checkout({ ...opts, workspace, baseCommit });
					await prepareWorkspace({ workspace, draftId: id, signal: active });
					const { commit, diffStat, diffPreview, diffTruncated } = await git.commit({
						...opts,
						workspace,
						baseCommit,
						base,
						head,
					});
					await rm(work, { recursive: true, force: true });
					scratch = undefined;
					await selectAuthority(repo, selected);
					active.throwIfAborted();
					const terms = {
						id,
						connectionId: selected,
						repo,
						headBranch: head,
						baseBranch: base,
						title,
						diffStat,
						baseCommit,
						commit,
						expiresAt: now() + lifetime,
					};
					const draft: Draft = {
						...terms,
						diffPreview,
						diffTruncated,
						fingerprint: fingerprint(terms),
						status: "pending_publish",
						cleanupStatus: "pending",
						candidateDir: id,
					};
					await store.update((entries) => {
						active.throwIfAborted();
						if (entries.length >= maxDrafts) {
							const terminal = entries.findIndex(isCleaned);
							if (terminal < 0) throw new GitHubRefusal("GitHub draft store is full.");
							entries.splice(terminal, 1);
						}
						entries.push(draft);
					});
					saved = true;
					return publicDraft(draft);
				});
			} catch (error) {
				throw error instanceof GitHubRefusal ? error : unavailable();
			} finally {
				preparing = false;
				if (scratch) {
					await rm(scratch, { recursive: true, force: true }).catch(() => {
						throw unavailable();
					});
				}
				if (candidate && !saved) {
					await rm(candidate, { recursive: true, force: true }).catch(() => {
						throw unavailable();
					});
				}
			}
		},
		async publishDraft(input: DraftApproval): Promise<PublicDraft> {
			validateApproval(input);
			const state = await store.read();
			if (
				isCleanupReplay(
					state.find((item) => item.id === input.draftId),
					input,
					"published",
				)
			) {
				return cleanupDraft(input);
			}
			const { item } = approved(state, input, true);
			const { id, connectionId, repo, headBranch: head, baseBranch: base, commit, title } = item;
			const signal = input.signal ?? withoutSignal;
			await selectAuthority(repo, connectionId);
			const scratch = join(await store.root(), item.candidateDir);
			const stat = await lstat(scratch);
			if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
				throw unavailable();
			}
			const gitDir = join(scratch, "repo.git");
			await git.verify({ scratch, gitDir, signal, head, base, commit });

			let fenced = false;
			const outcome = await runPublishGate(
				{
					checkAuthority: async () => {
						try {
							await selectAuthority(repo, connectionId);
							return { ok: true };
						} catch {
							return { ok: false, reason: noAuthority().message };
						}
					},
					checkRule: async () => {
						try {
							approved(await store.read(), input, true);
							return { ok: true };
						} catch (error) {
							return {
								ok: false,
								reason: error instanceof GitHubRefusal ? error.message : unavailable().message,
							};
						}
					},
				},
				async () =>
					dependent(connectionId, `github-publish-${id}`, signal, async (active) => {
						const gitPath = `/${repo}.git`;
						const pushAccess = issueSingleUseGrant(connectionId, id, repo, "github.com", gitPath);
						try {
							await store.update((entries) => {
								active.throwIfAborted();
								const { index, item: current } = approved(entries, input, true);
								entries[index] = { ...current, reconciliationRequired: true as const };
								fenced = true;
							});
							await pushAccess.withAuthorizedSecret("github.com", gitPath, async (bearer) => {
								active.throwIfAborted();
								await git.push({ scratch, gitDir, signal: active, repo, head, base, commit, bearer });
							});
						} finally {
							pushAccess.revoke();
						}
						active.throwIfAborted();
						const apiPath = `/repos/${repo}/pulls`;
						const apiAccess = issueSingleUseGrant(connectionId, id, repo, "api.github.com", apiPath);
						const receipt = await (async () => {
							try {
								return await apiAccess.withAuthorizedSecret("api.github.com", apiPath, async (bearer) => {
									active.throwIfAborted();
									return createDraftPullRequest({
										repo,
										title,
										body: "",
										head,
										base,
										bearer,
										fetcher,
										signal: active,
									});
								});
							} finally {
								apiAccess.revoke();
							}
						})();
						const published: Draft = { ...item, status: "published", ...receipt, publishedAt: now() };
						await store.update((entries) => {
							const index = entries.findIndex(
								(entry) =>
									entry.id === id &&
									entry.status === "pending_publish" &&
									entry.reconciliationRequired &&
									entry.fingerprint === item.fingerprint,
							);
							if (index < 0) throw unavailable();
							entries[index] = published;
						});
						return publicDraft(published);
					}),
				signal,
			);
			if (outcome.ok) return cleanupDraft(input);
			if (fenced) throw reconcile();
			throw new GitHubRefusal(outcome.reason || "GitHub publish refused; inspect the current draft and connection.");
		},
		async discardDraft(input: DraftApproval): Promise<PublicDraft> {
			validateApproval(input);
			const state = await store.read();
			if (
				isCleanupReplay(
					state.find((item) => item.id === input.draftId),
					input,
					"discarded",
				)
			) {
				return cleanupDraft(input);
			}
			await store.update((entries) => {
				input.signal?.throwIfAborted();
				const { index, item } = approved(entries, input, false);
				const { reconciliationRequired: _reconciled, ...rest } = item;
				entries[index] = { ...rest, status: "discarded" };
			});
			return cleanupDraft(input);
		},
	};
}

export type DraftService = ReturnType<typeof createDraftService>;
