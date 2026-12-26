import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	isChordError,
	type RequestId,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { ids, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { withChordHost } from "@earendil-works/pi-roam/v1/worker";
import { GITHUB_SWITCHES, GithubDraftKind, GithubToolsKind, PublishDraftRequest } from "../contract.ts";
import { createDraftService, type GitHubAuthority } from "../lib/draft-service.ts";
import { createGitTransport } from "../lib/transport.ts";
import { GitHubRefusal } from "../lib/types.ts";
import { VaultAuthority } from "../lib/vault-authority.ts";
import { githubPlugin } from "../plugin.ts";
import { createGithubServerFacet } from "../server.ts";
import workerFacet, {
	GITHUB_TOOLS_INSTRUCTIONS,
	githubTools,
	LIST_DRAFTS_TOOL,
	PREPARE_DRAFT_TOOL,
	REQUEST_PUBLISH_TOOL,
} from "../worker.ts";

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

async function createLocalRemoteRepo(root: string): Promise<{ bareRepo: string }> {
	const bareRepo = join(root, "remote.git");
	const seedDir = join(root, "seed");
	await gitCmd(root, "init", "--bare", "--initial-branch=main", bareRepo);
	await gitCmd(root, "init", "--initial-branch=main", seedDir);
	await writeFile(join(seedDir, "README.md"), "# Demo\n", "utf8");
	await gitCmd(seedDir, "add", "README.md");
	await gitCmd(seedDir, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "init");
	await gitCmd(seedDir, "remote", "add", "origin", bareRepo);
	await gitCmd(seedDir, "push", "origin", "main");
	return { bareRepo };
}

function makeTestAuthority(allowedRepo: string, token = "ghp_neverExposeThisToken987654"): GitHubAuthority {
	const connectionId = randomUUID();
	return {
		async selectConnection(repo, id) {
			if (repo !== allowedRepo || (id !== undefined && id !== connectionId)) {
				throw new GitHubRefusal("Connection not allowed for repository.");
			}
			return connectionId;
		},
		resolveSecret(id) {
			return id === connectionId ? token : undefined;
		},
	};
}

describe("obo.github worker agent tools", () => {
	it("declares expected tool names, replay modes, switches, and code-mode instructions", () => {
		const [listTool, prepareTool, requestPublishTool] = githubTools();
		assert.deepEqual(GITHUB_SWITCHES, ["list_drafts", "prepare_draft", "request_publish"]);
		assert.equal(LIST_DRAFTS_TOOL, "obo__github__tools__list_drafts");
		assert.equal(PREPARE_DRAFT_TOOL, "obo__github__tools__prepare_draft");
		assert.equal(REQUEST_PUBLISH_TOOL, "obo__github__tools__request_publish");
		assert.equal(listTool.name, "obo__github__tools__list_drafts");
		assert.equal(listTool.replay, "safe");
		assert.equal(prepareTool.name, "obo__github__tools__prepare_draft");
		assert.equal(prepareTool.replay, "unsafe");
		assert.equal(requestPublishTool.name, "obo__github__tools__request_publish");
		assert.equal(requestPublishTool.replay, "unsafe");
		assert.ok(GITHUB_TOOLS_INSTRUCTIONS.length <= 400);
	});

	it("list_drafts returns empty list when ~/.obo-github is absent and lists sanitized drafts without tokens", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-worker-list-"));
		try {
			const [listTool] = githubTools({ home: () => root });
			const emptyRes = await listTool.execute({}, {} as never, context);
			assert.deepEqual(emptyRes.structuredOutput, { drafts: [] });

			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const secretToken = "ghp_superSecretShouldNeverAppear123";
			const service = createDraftService({
				home: root,
				authority: makeTestAuthority(repo, secretToken),
				git: createGitTransport({ localRemote: bareRepo }),
				fetcher: async () =>
					new Response(
						JSON.stringify({
							number: 7,
							html_url: "https://github.com/Acme/Widget/pull/7",
							draft: true,
						}),
						{ status: 201, headers: { "content-type": "application/json" } },
					),
			});

			const pending = await service.prepareDraft({
				repo,
				title: "Pending change",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "README.md"), "# Demo\n\nPending line.\n", "utf8");
				},
			});
			const toPublish = await service.prepareDraft({
				repo,
				title: "Published change",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "NOTES.md"), "Published notes.\n", "utf8");
				},
			});
			await service.publishDraft({ draftId: toPublish.id, fingerprint: toPublish.fingerprint });

			const allRes = await listTool.execute({}, {} as never, context);
			const allJson = JSON.stringify(allRes);
			assert.ok(!allJson.includes(secretToken), "must never leak GitHub tokens");
			assert.ok(!allJson.includes("connectionId"), "must never leak connectionId");
			assert.ok(!allJson.includes("candidateDir"), "must never leak candidateDir");

			const drafts = (allRes.structuredOutput as { drafts: Array<Record<string, unknown>> }).drafts;
			assert.equal(drafts.length, 2);

			const pendingRow = drafts.find((d) => d.id === pending.id);
			assert.deepEqual(pendingRow, {
				id: pending.id,
				repo,
				title: "Pending change",
				headBranch: pending.headBranch,
				status: "pending_publish",
				diffStat: pending.diffStat,
				prUrl: null,
				reconciliationRequired: false,
				cleanupStatus: "pending",
			});

			const publishedRow = drafts.find((d) => d.id === toPublish.id);
			assert.deepEqual(publishedRow, {
				id: toPublish.id,
				repo,
				title: "Published change",
				headBranch: toPublish.headBranch,
				status: "published",
				diffStat: toPublish.diffStat,
				prUrl: "https://github.com/Acme/Widget/pull/7",
				reconciliationRequired: false,
				cleanupStatus: "complete",
			});

			const onlyPending = await listTool.execute({ status: "pending_publish" }, {} as never, context);
			const pendingList = (onlyPending.structuredOutput as { drafts: Array<{ id: string }> }).drafts;
			assert.deepEqual(
				pendingList.map((d) => d.id),
				[pending.id],
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("request_publish raises PublishDraftRequest with recorded diff & fingerprint and refuses non-pending/expired drafts", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-worker-req-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			let currentNow = 1_700_000_000_000;
			const service = createDraftService({
				home: root,
				authority: makeTestAuthority(repo),
				now: () => currentNow,
				git: createGitTransport({ localRemote: bareRepo }),
			});

			const staged = await service.prepareDraft({
				repo,
				title: "Add docs update",
				prepareWorkspace: async ({ workspace }) => {
					await writeFile(join(workspace, "README.md"), "# Demo\n\nDocs update.\n", "utf8");
				},
			});

			const raised: Array<{ typeName: string; input: unknown; why: string }> = [];
			const fakeReceipt = {
				request: "req-test-1" as RequestId,
				status: "open" as const,
			};

			const [, , requestPublishTool] = githubTools({
				home: () => root,
				now: () => currentNow,
				raise: async (type, args) => {
					raised.push({ typeName: type.name, input: args.input, why: args.why });
					return fakeReceipt;
				},
			});

			const result = await requestPublishTool.execute(
				{ draftId: staged.id, why: "Ready for human review" },
				{} as never,
				context,
			);
			assert.deepEqual(result.structuredOutput, fakeReceipt);
			assert.equal(raised.length, 1);
			assert.equal(raised[0]?.typeName, PublishDraftRequest.name);
			assert.equal(raised[0]?.why, "Ready for human review");
			assert.deepEqual(raised[0]?.input, {
				draftId: staged.id,
				repo: staged.repo,
				title: staged.title,
				headBranch: staged.headBranch,
				diffStat: staged.diffStat,
				diffPreview: staged.diffPreview ?? "",
				diffTruncated: staged.diffTruncated ?? false,
				fingerprint: staged.fingerprint,
			});

			// Remote bare repo must still have NO pushed obo/* branch (tool never pushes!).
			const remoteBranches = await gitCmd(
				root,
				"--git-dir",
				bareRepo,
				"for-each-ref",
				"--format=%(refname)",
				"refs/heads/",
			);
			assert.equal(remoteBranches, "refs/heads/main");

			// Invalid UUID is rejected.
			await assert.rejects(
				() => requestPublishTool.execute({ draftId: "not-a-uuid" }, {} as never, context),
				(err: unknown) => isChordError(err, "invalid"),
			);

			// Unknown UUID is rejected.
			await assert.rejects(
				() => requestPublishTool.execute({ draftId: randomUUID() }, {} as never, context),
				(err: unknown) => isChordError(err, "invalid"),
			);

			// Expired draft is rejected.
			currentNow = staged.expiresAt + 1;
			await assert.rejects(
				() => requestPublishTool.execute({ draftId: staged.id }, {} as never, context),
				(err: unknown) => isChordError(err, "invalid") && /expired/i.test(err.message),
			);

			// Discarded draft is rejected even if time is reset.
			currentNow = 1_700_000_000_000;
			await service.discardDraft({ draftId: staged.id, fingerprint: staged.fingerprint });
			await assert.rejects(
				() => requestPublishTool.execute({ draftId: staged.id }, {} as never, context),
				(err: unknown) => isChordError(err, "invalid") && /discarded/i.test(err.message),
			);

			// Still only the single valid raise occurred.
			assert.equal(raised.length, 1);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("prepare_draft stages locally from sourceDir without pushing, refuses sensitive paths, and keeps publish human-only", async () => {
		const root = await mkdtemp(join(tmpdir(), "obo-gh-worker-prep-"));
		const workRoot = await mkdtemp(join(tmpdir(), "obo-gh-src-"));
		try {
			const { bareRepo } = await createLocalRemoteRepo(root);
			const repo = "Acme/Widget";
			const connectionId = randomUUID();
			const token = "ghp_vaultOnlyNeverWorker999";

			const sourceDir = join(workRoot, "repo-work");
			await mkdir(join(sourceDir, ".git"), { recursive: true });
			await mkdir(join(sourceDir, "node_modules", "pkg"), { recursive: true });
			await writeFile(join(sourceDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
			await writeFile(join(sourceDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
			await writeFile(join(sourceDir, ".env.local"), "SECRET=do-not-copy\n", "utf8");
			await writeFile(join(sourceDir, "README.md"), "# Demo\n\nStaged from sourceDir.\n", "utf8");
			await writeFile(join(sourceDir, "feature.ts"), "export const staged = true;\n", "utf8");

			const vaultFacet = {
				name: "obo.vault",
				facet: defineFacet((host) => {
					host.serve(VaultAuthority, () => ({
						listConnections: async () => [],
						selectConnection: async ({ requiredRepo }) => {
							assert.equal(requiredRepo, repo);
							return { connectionId };
						},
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
			try {
				const session = ids.session("obo-github-prep");
				const ws = await k.workspace(session);
				const agentPrincipal = { kind: "worker", session } as const;
				const [, prepareTool] = githubTools({
					home: () => root,
					session,
				});

				// Sensitive paths are refused before touching the server.
				const fakeOboVault = join(root, ".obo-vault");
				await mkdir(fakeOboVault, { recursive: true });
				await assert.rejects(
					() => prepareTool.execute({ repo, sourceDir: fakeOboVault }, {} as never, context),
					(err: unknown) => isChordError(err, "invalid") && /\.obo/i.test(err.message),
				);
				await assert.rejects(
					() => prepareTool.execute({ repo, sourceDir: "/etc" }, {} as never, context),
					(err: unknown) => isChordError(err, "invalid") && /sensitive/i.test(err.message),
				);
				await assert.rejects(
					() => prepareTool.execute({ repo, sourceDir: "relative/path" }, {} as never, context),
					(err: unknown) => isChordError(err, "invalid") && /absolute/i.test(err.message),
				);

				// Escaping symlink inside sourceDir is refused.
				const escapingDir = join(workRoot, "escaping-src");
				await mkdir(escapingDir, { recursive: true });
				await writeFile(join(workRoot, "outside.txt"), "secret\n", "utf8");
				await symlink(join(workRoot, "outside.txt"), join(escapingDir, "escape.txt"));
				const workerCtx = withChordHost(k.host, context);
				await assert.rejects(
					() => prepareTool.execute({ repo, sourceDir: escapingDir }, {} as never, workerCtx),
					(err: unknown) => /symlink escaping/i.test(err instanceof Error ? err.message : String(err)),
				);

				// Valid sourceDir stages locally via GithubBridge and places a GithubDraftKind thing in ws.
				const createdThings: string[] = [];
				const [, prepareWithThing] = githubTools({
					home: () => root,
					session,
					makeDraftThing: async ({ draft }) => {
						const madeId = await k.host.root(
							async (ctx) => {
								const here = await ctx.get(Workspace, { workspace: ws });
								const { thing } = await here.makeThing!(
									{
										kind: GithubDraftKind.name,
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
								return thing;
							},
							context,
							{ principal: agentPrincipal },
						);
						createdThings.push(madeId);
					},
				});

				const res = await prepareWithThing.execute(
					{ repo, title: "Staged from agent", sourceDir, workspace: ws },
					{} as never,
					workerCtx,
				);
				const out = res.structuredOutput as {
					id: string;
					repo: string;
					title: string;
					headBranch: string;
					baseBranch: string;
					status: string;
					diffStat: string;
					diffTruncated: boolean;
					fingerprint: string;
				};
				assert.equal(out.repo, repo);
				assert.equal(out.title, "Staged from agent");
				assert.equal(out.baseBranch, "main");
				assert.match(out.headBranch, /^obo\/[a-f0-9-]{12}$/);
				assert.equal(out.status, "pending_publish");
				assert.equal(out.diffTruncated, false);
				assert.ok(out.diffStat.includes("README.md"));
				assert.ok(out.diffStat.includes("feature.ts"));
				assert.ok(!out.diffStat.includes("node_modules"));
				assert.ok(!out.diffStat.includes(".env.local"));
				assert.ok(!JSON.stringify(res).includes(token));

				// Bare remote repo must NOT have any pushed obo/* branch.
				const remoteBranches = await gitCmd(
					root,
					"--git-dir",
					bareRepo,
					"for-each-ref",
					"--format=%(refname)",
					"refs/heads/",
				);
				assert.equal(remoteBranches, "refs/heads/main");

				// Draft card thing was created by the agent, and the agent CANNOT call publish/discard/cleanup!
				assert.equal(createdThings.length, 1);
				await k.holding(agentPrincipal, ws, createdThings[0] as never, async (ref, ctx) => {
					assert.equal(ref.publish, undefined);
					assert.equal(ref.discard, undefined);
					assert.equal(ref.cleanup, undefined);
					await until(ref.draftId!, (v) => v === out.id, within("draftId", ctx));
					await until(ref.status!, (v) => v === "pending_publish", within("status", ctx));
				});
			} finally {
				await k.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
			await rm(workRoot, { recursive: true, force: true });
		}
	});
});

describe("obo.github GithubToolsKind switches and worker facet", () => {
	it("serves tool switches via kindServer, seeds in Pi, and enforces viewer vs editor ticks on override", async () => {
		const k = await kindServer(
			{ name: githubPlugin.name, root: ROOT, server: createGithubServerFacet() },
			GithubToolsKind,
			context,
		);
		try {
			const viewerPerson = await k.person("Viewer");
			const editorPerson = await k.person("Editor");

			// GithubToolsKind is seeded in Pi, so overriding in a child workspace succeeds.
			const ws = await k.workspace(ids.session("obo-github-switches"));
			const toolsThing = await k.thingIn(ws, "GitHub drafts", { disabled: [] });

			await k.role(ws, toolsThing, { kind: "person", person: viewerPerson.person }, "viewer");
			await k.role(ws, toolsThing, { kind: "person", person: editorPerson.person }, "editor");

			// Viewer can read disabled switches, but cannot toggle them.
			await k.holding(viewerPerson, ws, toolsThing, async (ref, ctx) => {
				assert.equal(ref.switchTool, undefined);
				await until(ref.disabled!, (d) => d.length === 0, within("initial disabled", ctx));
			});

			// Editor can toggle switches on and off.
			await k.holding(editorPerson, ws, toolsThing, async (ref, ctx) => {
				const afterDisable = await ref.switchTool!({ tool: "request_publish", on: false }, ctx);
				assert.deepEqual(afterDisable, ["request_publish"]);
				await until(ref.disabled!, (d) => d.includes("request_publish"), within("disabled", ctx));

				const afterEnable = await ref.switchTool!({ tool: "request_publish", on: true }, ctx);
				assert.deepEqual(afterEnable, []);
				await until(ref.disabled!, (d) => d.length === 0, within("re-enabled", ctx));
			});
		} finally {
			await k.close();
		}
	});

	it("exports a valid default worker facet", () => {
		assert.ok(workerFacet !== undefined && typeof workerFacet === "object");
	});
});
