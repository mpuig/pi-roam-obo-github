import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context, defineFacet, Request, type SessionId, until } from "@earendil-works/pi-roam/v1";
import { raiseAsServer, Things } from "@earendil-works/pi-roam/v1/server";
import { ids, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { GithubDraftKind, PublishDraftRequest } from "../contract.ts";
import { GithubBridge } from "../lib/bridge.ts";
import { createDraftService, type GitHubAuthority, type IssuedGrantEvent } from "../lib/draft-service.ts";
import { createJitGrantManager } from "../lib/jit-grant.ts";
import { type PendingApproval, pendingApprovalsStore } from "../lib/pending-approvals.ts";
import { classifyGitFailure, createGitTransport, scrubGitStderr } from "../lib/transport.ts";
import { diffPreviewLimit, GitHubRefusal, isFingerprint } from "../lib/types.ts";
import { VaultAuthority } from "../lib/vault-authority.ts";
import { githubPlugin } from "../plugin.ts";
import { createGithubServerFacet } from "../server.ts";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../", import.meta.url));

async function gitCmd(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec("git", args, {
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			LC_ALL: "C",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
		},
	});
	return stdout.trim();
}

async function createLocalRemoteRepo(root: string): Promise<{ bareRepo: string; baseCommit: string }> {
	const bareRepo = join(root, "remote.git");
	const seedDir = join(root, "seed");
	await gitCmd(root, "init", "--bare", "--initial-branch=main", bareRepo);
	await gitCmd(root, "init", "--initial-branch=main", seedDir);
	await writeFile(join(seedDir, "README.md"), "# Demo\n", "utf8");
	await gitCmd(seedDir, "add", "README.md");
	await gitCmd(seedDir, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "init");
	await gitCmd(seedDir, "remote", "add", "origin", bareRepo);
	await gitCmd(seedDir, "push", "origin", "main");
	const baseCommit = await gitCmd(seedDir, "rev-parse", "HEAD");
	return { bareRepo, baseCommit };
}

async function waitFor<T>(check: () => Promise<T | undefined>, label: string, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value !== undefined) return value;
		} catch (error) {
			lastError = error;
		}
		await delay(20);
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function makeTestAuthority(
	allowedRepo: string,
	token = "ghp_testSecretToken1234567890",
): {
	connectionId: string;
	authority: GitHubAuthority;
} {
	const connectionId = randomUUID();
	return {
		connectionId,
		authority: {
			async selectConnection(repo, id) {
				if (repo !== allowedRepo || (id !== undefined && id !== connectionId)) {
					throw new GitHubRefusal("Connection not allowed for repository.");
				}
				return connectionId;
			},
			resolveSecret(id) {
				return id === connectionId ? token : undefined;
			},
		},
	};
}

describe("obo.github Draft PR engine", () => {
	it("prepares a local draft without pushing and refuses empty diffs", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-test-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const { authority } = makeTestAuthority(repo);
			const grants = createJitGrantManager();
			const service = createDraftService({
				home: root,
				authority,
				grants,
				git: createGitTransport({ localRemote: bareRepo }),
			});

			// Empty diff is refused and nothing is stored.
			await assert.rejects(
				() =>
					service.prepareDraft({
						repo,
						title: "No-op draft",
						prepareWorkspace: async () => undefined,
					}),
				(error: unknown) => error instanceof GitHubRefusal && /no candidate changes/i.test(error.message),
			);
			assert.deepEqual(await service.list(), []);

			// Real change stages locally without pushing.
			const prepared = await service.prepareDraft({
				repo,
				title: "Add feature note",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "README.md"), "# Demo\n\nAdded feature.\n", "utf8");
				},
			});

			assert.equal(prepared.repo, repo);
			assert.equal(prepared.baseBranch, "main");
			assert.match(prepared.headBranch, /^obo\/[a-f0-9-]{12}$/);
			assert.equal(prepared.status, "pending_publish");
			assert.equal(prepared.cleanupStatus, "pending");
			assert.equal(prepared.diffTruncated, false);
			assert.ok(prepared.diffStat.includes("README.md"));
			assert.ok(prepared.diffPreview?.includes("+Added feature."));
			assert.ok(isFingerprint(prepared.fingerprint));
			assert.equal(grants.activeGrants().length, 0);

			// Remote bare repo must NOT have any obo/* branch yet.
			const remoteBranches = await gitCmd(
				root,
				"--git-dir",
				bareRepo,
				"for-each-ref",
				"--format=%(refname)",
				"refs/heads/",
			);
			assert.equal(remoteBranches, "refs/heads/main");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("truncates diffPreview at 16 KiB and sets diffTruncated=true", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-trunc-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const { authority } = makeTestAuthority(repo);
			const service = createDraftService({
				home: root,
				authority,
				git: createGitTransport({ localRemote: bareRepo }),
			});

			const bigContent = `${"a".repeat(120)}\n`.repeat(250); // ~30 KiB
			const prepared = await service.prepareDraft({
				repo,
				title: "Large diff",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "large.txt"), bigContent, "utf8");
				},
			});

			assert.equal(prepared.diffTruncated, true);
			assert.ok(prepared.diffPreview !== undefined);
			assert.ok(Buffer.byteLength(prepared.diffPreview, "utf8") <= diffPreviewLimit);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("publishes with two distinct maxRequests:1 JIT grants and accepts case-insensitive html_url", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-pub-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const token = "ghp_superSecretPublishToken999";
			const { authority } = makeTestAuthority(repo, token);
			const grants = createJitGrantManager();
			const issued: IssuedGrantEvent[] = [];
			let prRequestBody: Record<string, unknown> | undefined;

			const fetcher: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				assert.equal(url, `https://api.github.com/repos/${repo}/pulls`);
				assert.equal(init?.method, "POST");
				prRequestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				// Case-insensitive repo path in html_url:
				return new Response(
					JSON.stringify({
						number: 42,
						html_url: "https://github.com/acme/widget/pull/42",
						draft: true,
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				);
			};

			const service = createDraftService({
				home: root,
				authority,
				grants,
				git: createGitTransport({ localRemote: bareRepo }),
				fetcher,
				onGrantIssued: (event) => issued.push(event),
			});

			const prepared = await service.prepareDraft({
				repo,
				title: "Implement draft PR",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "feature.ts"), "export const ok = true;\n", "utf8");
				},
			});

			// Wrong fingerprint is refused.
			await assert.rejects(
				() => service.publishDraft({ draftId: prepared.id, fingerprint: "0".repeat(64) }),
				(error: unknown) => error instanceof GitHubRefusal,
			);

			issued.length = 0; // Track publish grants specifically.
			const published = await service.publishDraft({
				draftId: prepared.id,
				fingerprint: prepared.fingerprint,
			});

			assert.equal(published.status, "published");
			assert.equal(published.cleanupStatus, "complete");
			assert.equal("prUrl" in published ? published.prUrl : undefined, "https://github.com/acme/widget/pull/42");
			assert.equal("prNumber" in published ? published.prNumber : undefined, 42);
			assert.equal(prRequestBody?.draft, true);
			assert.equal(prRequestBody?.head, prepared.headBranch);
			assert.equal(prRequestBody?.base, "main");

			// Exactly two distinct single-use JIT grants on publish: push + PR API.
			assert.equal(issued.length, 2);
			assert.notEqual(issued[0]?.grantId, issued[1]?.grantId);
			assert.deepEqual(
				issued.map((g) => ({ host: g.host, path: g.path, maxRequests: g.maxRequests })),
				[
					{ host: "github.com", path: `/${repo}.git`, maxRequests: 1 },
					{ host: "api.github.com", path: `/repos/${repo}/pulls`, maxRequests: 1 },
				],
			);
			assert.equal(grants.activeGrants().length, 0);

			// Remote bare repo received the obo/* branch.
			const remoteRef = await gitCmd(
				root,
				"--git-dir",
				bareRepo,
				"rev-parse",
				"--verify",
				`refs/heads/${prepared.headBranch}`,
			);
			assert.match(remoteRef, /^[a-f0-9]{40}$/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("sets reconciliationRequired on uncertain publish and allows discardDraft escape hatch", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-reconcile-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const { authority } = makeTestAuthority(repo);
			let apiCalls = 0;

			const failingFetcher: typeof fetch = async () => {
				apiCalls++;
				return new Response(JSON.stringify({ message: "Internal Server Error" }), { status: 500 });
			};

			const service = createDraftService({
				home: root,
				authority,
				git: createGitTransport({ localRemote: bareRepo }),
				fetcher: failingFetcher,
			});

			const prepared = await service.prepareDraft({
				repo,
				title: "Uncertain publish",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "change.txt"), "hello\n", "utf8");
				},
			});

			// First publish pushes, then fails PR creation -> reconciliationRequired fence.
			await assert.rejects(
				() => service.publishDraft({ draftId: prepared.id, fingerprint: prepared.fingerprint }),
				(error: unknown) => error instanceof GitHubRefusal && /manual reconciliation/i.test(error.message),
			);
			assert.equal(apiCalls, 1);

			const [fenced] = await service.list();
			assert.equal(fenced?.status, "pending_publish");
			assert.equal(
				"reconciliationRequired" in (fenced ?? {})
					? (fenced as { reconciliationRequired?: boolean }).reconciliationRequired
					: undefined,
				true,
			);

			// Retrying publish is refused without dispatching another API call.
			await assert.rejects(
				() => service.publishDraft({ draftId: prepared.id, fingerprint: prepared.fingerprint }),
				(error: unknown) => error instanceof GitHubRefusal && /manual reconciliation/i.test(error.message),
			);
			assert.equal(apiCalls, 1);

			// Escape hatch: discardDraft with exact fingerprint cleans up locally.
			const discarded = await service.discardDraft({
				draftId: prepared.id,
				fingerprint: prepared.fingerprint,
			});
			assert.equal(discarded.status, "discarded");
			assert.equal(discarded.cleanupStatus, "complete");
			assert.equal("reconciliationRequired" in discarded, false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("recovers cleanly when candidate directory cleanup fails initially", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-cleanup-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const { authority } = makeTestAuthority(repo);
			let failRemove = true;

			const fetcher: typeof fetch = async () =>
				new Response(
					JSON.stringify({
						number: 7,
						html_url: "https://github.com/Acme/Widget/pull/7",
						draft: true,
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				);

			const service = createDraftService({
				home: root,
				authority,
				git: createGitTransport({ localRemote: bareRepo }),
				fetcher,
				removeDir: async (dir) => {
					if (failRemove) throw new Error("EACCES simulated");
					await rm(dir, { recursive: true, force: true });
				},
			});

			const prepared = await service.prepareDraft({
				repo,
				title: "Recoverable cleanup",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "fix.txt"), "fixed\n", "utf8");
				},
			});

			// Publish succeeds on GitHub, but local cleanup fails -> durable published + cleanupStatus: 'pending'.
			await assert.rejects(
				() => service.publishDraft({ draftId: prepared.id, fingerprint: prepared.fingerprint }),
				(error: unknown) =>
					error instanceof GitHubRefusal && error.status === 503 && /cleanup failed/i.test(error.message),
			);

			const [pendingCleanup] = await service.list();
			assert.equal(pendingCleanup?.status, "published");
			assert.equal(pendingCleanup?.cleanupStatus, "pending");
			assert.equal(
				"prUrl" in (pendingCleanup ?? {}) ? (pendingCleanup as { prUrl: string }).prUrl : undefined,
				"https://github.com/Acme/Widget/pull/7",
			);

			const candidatePath = join(root, ".obo-github", prepared.id);
			assert.ok((await stat(candidatePath)).isDirectory());

			// Retry cleanup once filesystem recovers.
			failRemove = false;
			const cleaned = await service.cleanupDraft({ draftId: prepared.id });
			assert.equal(cleaned.status, "published");
			assert.equal(cleaned.cleanupStatus, "complete");
			await assert.rejects(() => stat(candidatePath));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("scrubs secrets from git stderr and classifies failure reasons safely", () => {
		const bearer = "ghp_MySecretTokenValue12345";
		const raw = `fatal: Authentication failed for 'https://x-access-token:${bearer}@github.com/Acme/Widget.git/' Authorization: Bearer ${bearer}`;
		const scrubbed = scrubGitStderr(raw, bearer);
		assert.equal(scrubbed.includes(bearer), false);
		assert.equal(classifyGitFailure(raw, { bearer }), "authentication failed");
		assert.equal(
			classifyGitFailure("error: failed to push some refs [rejected] (stale info)"),
			"remote branch lease rejected",
		);
		assert.equal(
			classifyGitFailure("fatal: unable to access: Could not resolve host: github.com"),
			"network or remote unreachable",
		);
		assert.equal(classifyGitFailure("", { timedOut: true }), "timed out");
		assert.equal(classifyGitFailure("", { interrupted: true }), "interrupted");
		assert.equal(classifyGitFailure("", { oversized: true }), "output limit exceeded");
	});
});

describe("obo.github Pi Roam kindServer", () => {
	it("enforces viewer read-only access and lets a Participant publish via GithubDraftKind", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-roam-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const { authority } = makeTestAuthority(repo);

		const service = createDraftService({
			home: root,
			authority,
			git: createGitTransport({ localRemote: bareRepo }),
			fetcher: async () =>
				new Response(
					JSON.stringify({
						number: 19,
						html_url: "https://github.com/acme/widget/pull/19",
						draft: true,
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				),
		});

		const prepared = await service.prepareDraft({
			repo,
			title: "Roam integrated draft",
			prepareWorkspace: async ({ workspace }) => {
				await writeFile(join(workspace, "roam.txt"), "hello roam\n", "utf8");
			},
		});

		const k = await kindServer(
			{ name: githubPlugin.name, root: ROOT, server: createGithubServerFacet({ service }) },
			GithubDraftKind,
			context,
		);
		try {
			const viewerPerson = await k.person("Viewer");
			const participantPerson = await k.person("Approver");
			const draftThing = await k.thingIn(k.pi, "Roam integrated draft", {
				draftId: prepared.id,
				repo: prepared.repo,
				title: prepared.title,
				headBranch: prepared.headBranch,
				baseBranch: prepared.baseBranch,
				diffStat: prepared.diffStat,
				diffPreview: prepared.diffPreview ?? "",
				diffTruncated: prepared.diffTruncated ?? false,
				fingerprint: prepared.fingerprint,
				status: prepared.status,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: prepared.cleanupStatus,
			});

			await k.role(k.pi, draftThing, { kind: "person", person: viewerPerson.person }, "viewer");
			await k.role(k.pi, draftThing, { kind: "person", person: participantPerson.person }, "participant");

			// Viewer can read metadata but has no publish/discard/cleanup methods.
			await k.holding(viewerPerson, k.pi, draftThing, async (ref, ctx) => {
				assert.equal(ref.publish, undefined);
				assert.equal(ref.discard, undefined);
				assert.equal(ref.cleanup, undefined);
				await until(ref.repo!, (value) => value === repo, within("repo", ctx));
				await until(ref.status!, (value) => value === "pending_publish", within("status", ctx));
			});

			// Participant publishes with exact fingerprint; wrong fingerprint is refused.
			await k.holding(participantPerson, k.pi, draftThing, async (ref, ctx) => {
				await assert.rejects(() => ref.publish!({ fingerprint: "0".repeat(64) }, ctx));
				await ref.publish!({ fingerprint: prepared.fingerprint }, ctx);
				await until(ref.status!, (value) => value === "published", within("published status", ctx));
				await until(
					ref.prUrl!,
					(value) => value === "https://github.com/acme/widget/pull/19",
					within("prUrl", ctx),
				);
				await until(ref.cleanupStatus!, (value) => value === "complete", within("cleanupStatus", ctx));
			});
		} finally {
			await k.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("syncs reconciliationRequired on uncertain publish and supports discard escape hatch via GithubDraftKind", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-roam-rec-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const { authority } = makeTestAuthority(repo);

		const service = createDraftService({
			home: root,
			authority,
			git: createGitTransport({ localRemote: bareRepo }),
			fetcher: async () => new Response(JSON.stringify({ message: "upstream failure" }), { status: 502 }),
		});

		const prepared = await service.prepareDraft({
			repo,
			title: "Roam reconciliation draft",
			prepareWorkspace: async ({ workspace }) => {
				await writeFile(join(workspace, "rec.txt"), "reconcile me\n", "utf8");
			},
		});

		const k = await kindServer(
			{ name: githubPlugin.name, root: ROOT, server: createGithubServerFacet({ service }) },
			GithubDraftKind,
			context,
		);
		try {
			const approver = await k.person("Approver");
			const draftThing = await k.thingIn(k.pi, "Roam reconciliation draft", {
				draftId: prepared.id,
				repo: prepared.repo,
				title: prepared.title,
				headBranch: prepared.headBranch,
				baseBranch: prepared.baseBranch,
				diffStat: prepared.diffStat,
				diffPreview: prepared.diffPreview ?? "",
				diffTruncated: prepared.diffTruncated ?? false,
				fingerprint: prepared.fingerprint,
				status: prepared.status,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: prepared.cleanupStatus,
			});
			await k.role(k.pi, draftThing, { kind: "person", person: approver.person }, "participant");

			await k.holding(approver, k.pi, draftThing, async (ref, ctx) => {
				await assert.rejects(() => ref.publish!({ fingerprint: prepared.fingerprint }, ctx));
				await until(ref.reconciliationRequired!, (value) => value === true, within("reconciliationRequired", ctx));
				await until(ref.status!, (value) => value === "pending_publish", within("still pending", ctx));

				await ref.discard!({ fingerprint: prepared.fingerprint }, ctx);
				await until(ref.status!, (value) => value === "discarded", within("discarded status", ctx));
				await until(ref.reconciliationRequired!, (value) => value === false, within("reconciliation cleared", ctx));
				await until(ref.cleanupStatus!, (value) => value === "complete", within("cleanup complete", ctx));
			});
		} finally {
			await k.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("wires VaultAuthority by default and settles PublishDraftRequest approvals & declines from the Inbox", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-vault-inbox-"));
		const workRoot = await mkdtemp(join(tmpdir(), "obo-gh-vault-src-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const connectionId = randomUUID();
		const token = "ghp_vaultJitTokenSecret777";
		const jitCalls: Array<{ host: string; path: string; requiredRepo?: string }> = [];

		const vaultFacet = {
			name: "obo.vault",
			facet: defineFacet((host) => {
				host.serve(VaultAuthority, () => ({
					listConnections: async () => [
						{
							id: connectionId,
							provider: "github" as const,
							account: "acme-bot",
							allowedScopes: ["repo"],
							allowedRepos: [repo],
							allowDraftOnly: true,
							status: "active" as const,
						},
					],
					selectConnection: async ({ provider, requiredScope, requiredRepo }) => {
						assert.equal(provider, "github");
						assert.equal(requiredScope, "repo");
						assert.equal(requiredRepo, repo);
						return { connectionId };
					},
					consumeJitBearer: async ({ host: h, path: p, requiredRepo }) => {
						jitCalls.push({ host: h, path: p, requiredRepo });
						return {
							connectionId,
							grantId: randomUUID(),
							bearerToken: token,
							expiresAt: Date.now() + 30_000,
						};
					},
				}));
			}),
		};

		const k = await kindServer(
			{
				name: githubPlugin.name,
				root: ROOT,
				server: createGithubServerFacet({
					home: root,
					git: createGitTransport({ localRemote: bareRepo }),
					fetcher: async () =>
						new Response(
							JSON.stringify({
								number: 77,
								html_url: "https://github.com/acme/widget/pull/77",
								draft: true,
							}),
							{ status: 201, headers: { "content-type": "application/json" } },
						),
				}),
			},
			GithubDraftKind,
			context,
			[vaultFacet],
		);
		try {
			const session = ids.session("obo-github-inbox");
			const ws = await k.workspace(session);
			const approver = await k.person("Approver", ws);
			const worker = { kind: "worker", session } as const;

			// Persons are denied access to GithubBridge (workers/server only).
			await assert.rejects(() =>
				k.host.root(
					async (ctx) => {
						await ctx.get(GithubBridge, {});
					},
					context,
					{ principal: approver },
				),
			);

			// 1) Approve flow: prepareDraft via GithubBridge -> raise PublishDraftRequest -> human answers { publish: true }.
			const srcApprove = join(workRoot, "approve-src");
			await mkdir(srcApprove, { recursive: true });
			await writeFile(join(srcApprove, "README.md"), "# Demo\n\nApproved via Inbox.\n", "utf8");

			const prepared = await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					return bridge.prepareDraft({ repo, title: "Inbox approved PR", sourceDir: srcApprove }, ctx);
				},
				context,
				{ principal: worker },
			);

			const draftThing = await k.thingIn(ws, prepared.title, {
				draftId: prepared.id,
				repo: prepared.repo,
				title: prepared.title,
				headBranch: prepared.headBranch,
				baseBranch: prepared.baseBranch,
				diffStat: prepared.diffStat,
				diffPreview: prepared.diffPreview,
				diffTruncated: prepared.diffTruncated,
				fingerprint: prepared.fingerprint,
				status: prepared.status,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: prepared.cleanupStatus,
			});
			await k.role(ws, draftThing, { kind: "person", person: approver.person }, "participant");

			const raised = await k.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				return raiseAsServer(
					things,
					PublishDraftRequest,
					{
						workspace: ws,
						input: {
							draftId: prepared.id,
							repo: prepared.repo,
							title: prepared.title,
							headBranch: prepared.headBranch,
							diffStat: prepared.diffStat,
							diffPreview: prepared.diffPreview,
							diffTruncated: prepared.diffTruncated,
							fingerprint: prepared.fingerprint,
						},
						why: "Please approve this draft PR",
						by: { kind: "agent", session: ws as unknown as SessionId },
					},
					ctx,
				);
			}, context);

			jitCalls.length = 0;

			await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					const tracked = await bridge.trackApproval(
						{
							request: raised.request,
							draftId: prepared.id,
							fingerprint: prepared.fingerprint,
						},
						ctx,
					);
					assert.equal(tracked.tracked, true);
				},
				context,
				{ principal: worker },
			);

			// Human answers { publish: true } in Pi Roam's Inbox.
			await k.host.root(
				async (ctx) => {
					const req = await ctx.get(Request, { request: raised.request });
					await req.answer!({ answer: { publish: true } }, ctx);
				},
				context,
				{ principal: approver },
			);

			// Server automatically publishes using VaultAuthority JIT tokens and updates the GithubDraftKind thing!
			await k.holding(approver, ws, draftThing, async (ref, ctx) => {
				await until(ref.status!, (v) => v === "published", within("inbox published status", ctx));
				await until(ref.prUrl!, (v) => v === "https://github.com/acme/widget/pull/77", within("inbox prUrl", ctx));
				await until(ref.cleanupStatus!, (v) => v === "complete", within("inbox cleanupStatus", ctx));
			});

			assert.deepEqual(jitCalls, [
				{ host: "github.com", path: `/${repo}.git`, requiredRepo: repo },
				{ host: "api.github.com", path: `/repos/${repo}/pulls`, requiredRepo: repo },
			]);

			const remoteRef = await gitCmd(
				root,
				"--git-dir",
				bareRepo,
				"rev-parse",
				"--verify",
				`refs/heads/${prepared.headBranch}`,
			);
			assert.match(remoteRef, /^[a-f0-9]{40}$/);

			// 2) Reject flow: human answers { publish: false } -> server discards draft without pushing.
			const srcDiscard = join(workRoot, "discard-src");
			await mkdir(srcDiscard, { recursive: true });
			await writeFile(join(srcDiscard, "README.md"), "# Demo\n\nDiscarded via Inbox.\n", "utf8");

			const prepared2 = await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					return bridge.prepareDraft({ repo, title: "Inbox discarded PR", sourceDir: srcDiscard }, ctx);
				},
				context,
				{ principal: worker },
			);

			const draftThing2 = await k.thingIn(ws, prepared2.title, {
				draftId: prepared2.id,
				repo: prepared2.repo,
				title: prepared2.title,
				headBranch: prepared2.headBranch,
				baseBranch: prepared2.baseBranch,
				diffStat: prepared2.diffStat,
				diffPreview: prepared2.diffPreview,
				diffTruncated: prepared2.diffTruncated,
				fingerprint: prepared2.fingerprint,
				status: prepared2.status,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: prepared2.cleanupStatus,
			});
			await k.role(ws, draftThing2, { kind: "person", person: approver.person }, "participant");

			const raised2 = await k.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				return raiseAsServer(
					things,
					PublishDraftRequest,
					{
						workspace: ws,
						input: {
							draftId: prepared2.id,
							repo: prepared2.repo,
							title: prepared2.title,
							headBranch: prepared2.headBranch,
							diffStat: prepared2.diffStat,
							diffPreview: prepared2.diffPreview,
							diffTruncated: prepared2.diffTruncated,
							fingerprint: prepared2.fingerprint,
						},
						why: "Please review",
						by: { kind: "agent", session: ws as unknown as SessionId },
					},
					ctx,
				);
			}, context);

			await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					await bridge.trackApproval(
						{
							request: raised2.request,
							draftId: prepared2.id,
							fingerprint: prepared2.fingerprint,
						},
						ctx,
					);
				},
				context,
				{ principal: worker },
			);

			await k.host.root(
				async (ctx) => {
					const req = await ctx.get(Request, { request: raised2.request });
					await req.answer!({ answer: { publish: false } }, ctx);
				},
				context,
				{ principal: approver },
			);

			await k.holding(approver, ws, draftThing2, async (ref, ctx) => {
				await until(ref.status!, (v) => v === "discarded", within("inbox discarded status", ctx));
				await until(ref.cleanupStatus!, (v) => v === "complete", within("inbox discarded cleanup", ctx));
			});

			// Second branch must NOT exist on the remote.
			await assert.rejects(() =>
				gitCmd(root, "--git-dir", bareRepo, "rev-parse", "--verify", `refs/heads/${prepared2.headBranch}`),
			);
		} finally {
			await k.close();
			await rm(root, { recursive: true, force: true });
			await rm(workRoot, { recursive: true, force: true });
		}
	});

	it("persists pending approval bindings in 0600 pending-approvals.json and preserves them across shutdown", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-persist-"));
		const workRoot = await mkdtemp(join(tmpdir(), "obo-gh-persist-src-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const connectionId = randomUUID();
		const token = "ghp_secretNeverStoredInPendingApprovals123";

		const vaultFacet = {
			name: "obo.vault",
			facet: defineFacet((host) => {
				host.serve(VaultAuthority, () => ({
					listConnections: async () => [
						{
							id: connectionId,
							provider: "github" as const,
							account: "acme-bot",
							allowedScopes: ["repo"],
							allowedRepos: [repo],
							allowDraftOnly: true,
							status: "active" as const,
						},
					],
					selectConnection: async () => ({ connectionId }),
					consumeJitBearer: async () => ({
						connectionId,
						grantId: randomUUID(),
						bearerToken: token,
						expiresAt: Date.now() + 30_000,
					}),
				}));
			}),
		};

		const k = await kindServer(
			{
				name: githubPlugin.name,
				root: ROOT,
				server: createGithubServerFacet({
					home: root,
					git: createGitTransport({ localRemote: bareRepo }),
				}),
			},
			GithubDraftKind,
			context,
			[vaultFacet],
		);
		let closed = false;
		try {
			const session = ids.session("obo-github-persist");
			const ws = await k.workspace(session);
			const worker = { kind: "worker", session } as const;

			const srcDir = join(workRoot, "src");
			await mkdir(srcDir, { recursive: true });
			await writeFile(join(srcDir, "README.md"), "# Demo\n\nDurable pending approval.\n", "utf8");

			const prepared = await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					return bridge.prepareDraft({ repo, title: "Persist approval", sourceDir: srcDir }, ctx);
				},
				context,
				{ principal: worker },
			);

			const raised = await k.host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				return raiseAsServer(
					things,
					PublishDraftRequest,
					{
						workspace: ws,
						input: {
							draftId: prepared.id,
							repo: prepared.repo,
							title: prepared.title,
							headBranch: prepared.headBranch,
							diffStat: prepared.diffStat,
							diffPreview: prepared.diffPreview,
							diffTruncated: prepared.diffTruncated,
							fingerprint: prepared.fingerprint,
						},
						why: "Please approve",
						by: { kind: "agent", session: ws as unknown as SessionId },
					},
					ctx,
				);
			}, context);

			await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					const tracked = await bridge.trackApproval(
						{
							request: raised.request,
							draftId: prepared.id,
							fingerprint: prepared.fingerprint,
						},
						ctx,
					);
					assert.equal(tracked.tracked, true);
				},
				context,
				{ principal: worker },
			);

			const approvalsPath = join(root, ".obo-github", "pending-approvals.json");
			const fileStat = await stat(approvalsPath);
			assert.equal(fileStat.mode & 0o7777, 0o600);

			const raw = await readFile(approvalsPath, "utf8");
			assert.equal(raw.includes(token), false);
			const persisted = JSON.parse(raw) as PendingApproval[];
			assert.equal(persisted.length, 1);
			assert.equal(persisted[0]?.request, raised.request);
			assert.equal(persisted[0]?.draftId, prepared.id);
			assert.equal(persisted[0]?.fingerprint, prepared.fingerprint);
			assert.equal(typeof persisted[0]?.trackedAt, "number");

			// Stopping the server while the request is still open must NOT remove the persisted binding.
			await k.close();
			closed = true;

			const afterClose = JSON.parse(await readFile(approvalsPath, "utf8")) as PendingApproval[];
			assert.equal(afterClose.length, 1);
			assert.equal(afterClose[0]?.request, raised.request);
		} finally {
			if (!closed) await k.close();
			await rm(root, { recursive: true, force: true });
			await rm(workRoot, { recursive: true, force: true });
		}
	});

	it("re-attaches pending approval watchers after server restart and settles publish and discard paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-restart-"));
		const workRoot = await mkdtemp(join(tmpdir(), "obo-gh-restart-src-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const connectionId = randomUUID();
		const token = "ghp_restartRecoveryToken555";
		let prCreates = 0;

		const vaultFacet = {
			name: "obo.vault",
			facet: defineFacet((host) => {
				host.serve(VaultAuthority, () => ({
					listConnections: async () => [
						{
							id: connectionId,
							provider: "github" as const,
							account: "acme-bot",
							allowedScopes: ["repo"],
							allowedRepos: [repo],
							allowDraftOnly: true,
							status: "active" as const,
						},
					],
					selectConnection: async () => ({ connectionId }),
					consumeJitBearer: async () => ({
						connectionId,
						grantId: randomUUID(),
						bearerToken: token,
						expiresAt: Date.now() + 30_000,
					}),
				}));
			}),
		};

		const k = await kindServer(
			{
				name: githubPlugin.name,
				root: ROOT,
				server: createGithubServerFacet({
					home: root,
					git: createGitTransport({ localRemote: bareRepo }),
					fetcher: async () => {
						prCreates++;
						return new Response(
							JSON.stringify({
								number: 91,
								html_url: "https://github.com/acme/widget/pull/91",
								draft: true,
							}),
							{ status: 201, headers: { "content-type": "application/json" } },
						);
					},
				}),
			},
			GithubDraftKind,
			context,
			[vaultFacet],
		);
		try {
			const session = ids.session("obo-github-restart");
			const ws = await k.workspace(session);
			const approver = await k.person("Approver", ws);
			const worker = { kind: "worker", session } as const;

			const srcPublish = join(workRoot, "src-publish");
			await mkdir(srcPublish, { recursive: true });
			await writeFile(join(srcPublish, "README.md"), "# Demo\n\nPublish after restart.\n", "utf8");

			const srcDiscard = join(workRoot, "src-discard");
			await mkdir(srcDiscard, { recursive: true });
			await writeFile(join(srcDiscard, "README.md"), "# Demo\n\nDiscard after restart.\n", "utf8");

			const preparedPublish = await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					return bridge.prepareDraft({ repo, title: "Publish after restart", sourceDir: srcPublish }, ctx);
				},
				context,
				{ principal: worker },
			);
			const preparedDiscard = await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					return bridge.prepareDraft({ repo, title: "Discard after restart", sourceDir: srcDiscard }, ctx);
				},
				context,
				{ principal: worker },
			);

			const draftThingDiscard = await k.thingIn(ws, preparedDiscard.title, {
				draftId: preparedDiscard.id,
				repo: preparedDiscard.repo,
				title: preparedDiscard.title,
				headBranch: preparedDiscard.headBranch,
				baseBranch: preparedDiscard.baseBranch,
				diffStat: preparedDiscard.diffStat,
				diffPreview: preparedDiscard.diffPreview,
				diffTruncated: preparedDiscard.diffTruncated,
				fingerprint: preparedDiscard.fingerprint,
				status: preparedDiscard.status,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: preparedDiscard.cleanupStatus,
			});
			await k.role(ws, draftThingDiscard, { kind: "person", person: approver.person }, "participant");

			const raiseDraft = (draft: typeof preparedPublish) =>
				k.host.root(async (ctx) => {
					const things = await ctx.get(Things, {});
					return raiseAsServer(
						things,
						PublishDraftRequest,
						{
							workspace: ws,
							input: {
								draftId: draft.id,
								repo: draft.repo,
								title: draft.title,
								headBranch: draft.headBranch,
								diffStat: draft.diffStat,
								diffPreview: draft.diffPreview,
								diffTruncated: draft.diffTruncated,
								fingerprint: draft.fingerprint,
							},
							why: `Review ${draft.title}`,
							by: { kind: "agent", session: ws as unknown as SessionId },
						},
						ctx,
					);
				}, context);

			const raisedPublish = await raiseDraft(preparedPublish);
			const raisedDiscard = await raiseDraft(preparedDiscard);

			await k.host.root(
				async (ctx) => {
					const bridge = await ctx.get(GithubBridge, {});
					await bridge.trackApproval(
						{
							request: raisedPublish.request,
							draftId: preparedPublish.id,
							fingerprint: preparedPublish.fingerprint,
						},
						ctx,
					);
					await bridge.trackApproval(
						{
							request: raisedDiscard.request,
							draftId: preparedDiscard.id,
							fingerprint: preparedDiscard.fingerprint,
						},
						ctx,
					);
				},
				context,
				{ principal: worker },
			);

			const store = pendingApprovalsStore(root);
			assert.equal((await store.list()).length, 2);

			// Simulate server restart: tears down the facet (aborting in-flight watchers and clearing in-memory
			// trackedRequests & draftThings) and starts a fresh facet activation against the persisted file.
			await k.reload();
			assert.equal((await store.list()).length, 2);

			// 1) Settle publish WITHOUT mounting a GithubDraftKind thing (verifies syncDraftThings is safe when empty).
			await k.host.root(
				async (ctx) => {
					const req = await ctx.get(Request, { request: raisedPublish.request });
					await req.answer!({ answer: { publish: true } }, ctx);
				},
				context,
				{ principal: approver },
			);

			const readerService = createDraftService({
				home: root,
				authority: makeTestAuthority(repo).authority,
			});
			const settledPublish = await waitFor(async () => {
				const found = (await readerService.list()).find((d) => d.id === preparedPublish.id);
				return found?.status === "published" && found.cleanupStatus === "complete" ? found : undefined;
			}, "re-attached publish settlement");

			assert.equal(
				"prUrl" in settledPublish ? settledPublish.prUrl : undefined,
				"https://github.com/acme/widget/pull/91",
			);
			assert.equal(prCreates, 1);

			const remoteRef = await gitCmd(
				root,
				"--git-dir",
				bareRepo,
				"rev-parse",
				"--verify",
				`refs/heads/${preparedPublish.headBranch}`,
			);
			assert.match(remoteRef, /^[a-f0-9]{40}$/);

			// The settled publish entry is removed while the still-open discard entry remains persisted.
			await waitFor(async () => {
				const remaining = await store.list();
				return remaining.length === 1 && remaining[0]?.request === raisedDiscard.request ? remaining : undefined;
			}, "publish entry cleanup");

			// 2) Mount the discard GithubDraftKind thing after restart, then decline via Inbox -> syncs cleanly.
			await k.holding(approver, ws, draftThingDiscard, async (ref, ctx) => {
				await until(ref.status!, (v) => v === "pending_publish", within("mounted pending status", ctx));
				await k.host.root(
					async (answerCtx) => {
						const req = await answerCtx.get(Request, { request: raisedDiscard.request });
						await req.answer!({ answer: { publish: false } }, answerCtx);
					},
					context,
					{ principal: approver },
				);
				await until(ref.status!, (v) => v === "discarded", within("re-attached discard status", ctx));
				await until(ref.cleanupStatus!, (v) => v === "complete", within("re-attached discard cleanup", ctx));
			});

			await assert.rejects(() =>
				gitCmd(root, "--git-dir", bareRepo, "rev-parse", "--verify", `refs/heads/${preparedDiscard.headBranch}`),
			);
			assert.equal(prCreates, 1);

			await waitFor(
				async () => ((await store.list()).length === 0 ? true : undefined),
				"all pending approvals cleared",
			);
		} finally {
			await k.close();
			await rm(root, { recursive: true, force: true });
			await rm(workRoot, { recursive: true, force: true });
		}
	});

	it("prunes stale pending approval entries on fresh server startup without dispatching publish or discard", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-prune-"));
		const { bareRepo } = await createLocalRemoteRepo(root);
		const repo = "Acme/Widget";
		const { authority } = makeTestAuthority(repo);
		let failPr = false;

		const baseService = createDraftService({
			home: root,
			authority,
			git: createGitTransport({ localRemote: bareRepo }),
			fetcher: async () =>
				failPr
					? new Response(JSON.stringify({ message: "upstream failure" }), { status: 500 })
					: new Response(
							JSON.stringify({
								number: 33,
								html_url: "https://github.com/acme/widget/pull/33",
								draft: true,
							}),
							{ status: 201, headers: { "content-type": "application/json" } },
						),
		});

		const publishedDraft = await baseService.prepareDraft({
			repo,
			title: "Already published",
			prepareWorkspace: async ({ workspace }) => {
				await writeFile(join(workspace, "a.txt"), "a\n", "utf8");
			},
		});
		await baseService.publishDraft({ draftId: publishedDraft.id, fingerprint: publishedDraft.fingerprint });

		const discardedDraft = await baseService.prepareDraft({
			repo,
			title: "Already discarded",
			prepareWorkspace: async ({ workspace }) => {
				await writeFile(join(workspace, "b.txt"), "b\n", "utf8");
			},
		});
		await baseService.discardDraft({ draftId: discardedDraft.id, fingerprint: discardedDraft.fingerprint });

		failPr = true;
		const reconcileDraft = await baseService.prepareDraft({
			repo,
			title: "Needs reconciliation",
			prepareWorkspace: async ({ workspace }) => {
				await writeFile(join(workspace, "c.txt"), "c\n", "utf8");
			},
		});
		await assert.rejects(() =>
			baseService.publishDraft({ draftId: reconcileDraft.id, fingerprint: reconcileDraft.fingerprint }),
		);

		const store = pendingApprovalsStore(root);
		const now = Date.now();
		await store.upsert({
			request: "req-already-published",
			draftId: publishedDraft.id,
			fingerprint: publishedDraft.fingerprint,
			trackedAt: now,
		});
		await store.upsert({
			request: "req-already-discarded",
			draftId: discardedDraft.id,
			fingerprint: discardedDraft.fingerprint,
			trackedAt: now,
		});
		await store.upsert({
			request: "req-reconciliation-required",
			draftId: reconcileDraft.id,
			fingerprint: reconcileDraft.fingerprint,
			trackedAt: now,
		});
		await store.upsert({
			request: "req-missing-draft",
			draftId: randomUUID(),
			fingerprint: "a".repeat(64),
			trackedAt: now,
		});
		assert.equal((await store.list()).length, 4);

		let publishCalls = 0;
		let discardCalls = 0;
		const spiedService: typeof baseService = {
			...baseService,
			publishDraft: async (input) => {
				publishCalls++;
				return baseService.publishDraft(input);
			},
			discardDraft: async (input) => {
				discardCalls++;
				return baseService.discardDraft(input);
			},
		};

		const k = await kindServer(
			{
				name: githubPlugin.name,
				root: ROOT,
				server: createGithubServerFacet({ home: root, service: spiedService }),
			},
			GithubDraftKind,
			context,
		);
		try {
			await waitFor(
				async () => ((await store.list()).length === 0 ? true : undefined),
				"stale entries pruned on startup",
			);
			assert.equal(publishCalls, 0);
			assert.equal(discardCalls, 0);
		} finally {
			await k.close();
			await rm(root, { recursive: true, force: true });
		}
	});
});
