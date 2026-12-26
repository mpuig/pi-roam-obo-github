import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { GithubDraftKind } from "../contract.ts";
import { createDraftService, type GitHubAuthority, type IssuedGrantEvent } from "../lib/draft-service.ts";
import { createJitGrantManager } from "../lib/jit-grant.ts";
import { classifyGitFailure, createGitTransport, scrubGitStderr } from "../lib/transport.ts";
import { diffPreviewLimit, GitHubRefusal, isFingerprint } from "../lib/types.ts";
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
});
