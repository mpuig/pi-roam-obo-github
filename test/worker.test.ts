import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context, isChordError, type RequestId, until } from "@earendil-works/pi-roam/v1";
import { ids, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { GITHUB_SWITCHES, GithubToolsKind, PublishDraftRequest } from "../contract.ts";
import { createDraftService, type GitHubAuthority } from "../lib/draft-service.ts";
import { createGitTransport } from "../lib/transport.ts";
import { GitHubRefusal } from "../lib/types.ts";
import { githubPlugin } from "../plugin.ts";
import { createGithubServerFacet } from "../server.ts";
import workerFacet, {
	GITHUB_TOOLS_INSTRUCTIONS,
	githubTools,
	LIST_DRAFTS_TOOL,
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
		const [listTool, requestPublishTool] = githubTools();
		assert.deepEqual(GITHUB_SWITCHES, ["list_drafts", "request_publish"]);
		assert.equal(LIST_DRAFTS_TOOL, "obo__github__tools__list_drafts");
		assert.equal(REQUEST_PUBLISH_TOOL, "obo__github__tools__request_publish");
		assert.equal(listTool.name, "obo__github__tools__list_drafts");
		assert.equal(listTool.replay, "safe");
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

			const [, requestPublishTool] = githubTools({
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
