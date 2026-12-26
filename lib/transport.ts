import { spawn } from "node:child_process";
import { chmod, lstat, mkdtemp, opendir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type DraftReceipt,
	diffPreviewLimit,
	GitHubRefusal,
	isBase,
	isHead,
	isOid,
	isPrNumber,
	isPrUrl,
	isRepo,
	isTitle,
} from "./types.ts";

const gitTimeout = 60_000;
const gitOutputLimit = 16 * 1024;
const diffPreviewReadLimit = diffPreviewLimit + 1024;
const gitStderrLimit = 4 * 1024;
const responseLimit = 32 * 1024;

type GitOptions = { scratch: string; gitDir: string; signal: AbortSignal };
type AuthenticatedGit = GitOptions & { repo: string; bearer: string };

export type GitFailureReason =
	| "authentication failed"
	| "remote branch lease rejected"
	| "network or remote unreachable"
	| "timed out"
	| "interrupted"
	| "output limit exceeded"
	| "git command failed";

export function scrubGitStderr(raw: string, bearer?: string): string {
	let scrubbed = raw;
	if (bearer) {
		scrubbed = scrubbed.replaceAll(bearer, "[REDACTED]");
		const encoded = encodeURIComponent(bearer);
		if (encoded && encoded !== bearer) scrubbed = scrubbed.replaceAll(encoded, "[REDACTED]");
	}
	return scrubbed
		.replace(/https?:\/\/[^/\s@]+@/giu, "https://[REDACTED]@")
		.replace(/\b(authorization\s*:\s*bearer\s+)\S+/giu, "$1[REDACTED]")
		.replace(/\b(bearer\s+)\S+/giu, "$1[REDACTED]")
		.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu, "[REDACTED]")
		.replace(/\bx-access-token:[^\s@]+/giu, "x-access-token:[REDACTED]");
}

export function classifyGitFailure(
	stderr: string,
	options: { bearer?: string; timedOut?: boolean; interrupted?: boolean; oversized?: boolean } = {},
): GitFailureReason {
	if (options.timedOut) return "timed out";
	if (options.interrupted) return "interrupted";
	if (options.oversized) return "output limit exceeded";
	const scrubbed = scrubGitStderr(stderr, options.bearer);
	if (
		/authentication failed|invalid username or (?:password|token)|could not read (?:username|password)|terminal prompts disabled|http(?:s)?(?: basic)?(?::)? access denied|\b(?:401|403)\b|permission to .+ denied|bad credentials/iu.test(
			scrubbed,
		)
	) {
		return "authentication failed";
	}
	if (
		/stale info|fetch first|non-fast-forward|failed to push some refs|\[rejected\]|cannot lock ref|already exists/iu.test(
			scrubbed,
		)
	) {
		return "remote branch lease rejected";
	}
	if (
		/could not resolve host|failed to connect|unable to access|connection (?:refused|reset|timed out)|network is unreachable|no route to host|the remote end hung up unexpectedly|repository not found|repository .+ does not exist|does not appear to be a git repository|ssl|tls|gnutls/iu.test(
			scrubbed,
		)
	) {
		return "network or remote unreachable";
	}
	return "git command failed";
}

export function truncateUtf8Bytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(value, "utf8");
	if (buf.length <= maxBytes) return { text: value, truncated: false };
	let end = maxBytes;
	const atEnd = buf[end];
	if (atEnd !== undefined && (atEnd & 0b1100_0000) === 0b1000_0000) {
		end--;
		while (end > 0) {
			const b = buf[end];
			if (b === undefined || (b & 0b1100_0000) !== 0b1000_0000) break;
			end--;
		}
	}
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

async function git(
	cwd: string,
	args: readonly string[],
	signal: AbortSignal,
	secret?: { bearer: string; askpass: string },
	local = false,
	truncateAt?: number,
): Promise<string> {
	const timeoutSignal = AbortSignal.timeout(gitTimeout);
	const bounded = AbortSignal.any([signal, timeoutSignal]);
	bounded.throwIfAborted();
	const env: NodeJS.ProcessEnv = {
		PATH:
			(process.env.PATH ?? "/usr/bin:/bin")
				.split(":")
				.filter((part) => part.startsWith("/"))
				.join(":") || "/usr/bin:/bin",
		HOME: cwd,
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: local ? "file" : "https",
		...(secret && { GIT_ASKPASS: secret.askpass, OBO_GITHUB_ASKPASS_TOKEN: secret.bearer }),
	};
	const child = spawn(
		"git",
		[
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"credential.helper=",
			"-c",
			"credential.username=x-access-token",
			"-c",
			"http.followRedirects=false",
			"-c",
			"gc.auto=0",
			"-c",
			"core.protectHFS=true",
			"-c",
			"core.protectNTFS=true",
			"-c",
			"core.fsync=all",
			...args,
		],
		{
			cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	delete env.OBO_GITHUB_ASKPASS_TOKEN;
	return new Promise<string>((resolve, reject) => {
		const chunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let bytes = 0;
		let stderrBytes = 0;
		let oversized = false;
		let truncated = false;
		const limit = truncateAt ?? gitOutputLimit;
		const kill = () => {
			if (child.pid !== undefined) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// The process group may have exited.
				}
			}
		};
		bounded.addEventListener("abort", kill, { once: true });
		if (bounded.aborted) kill();
		child.stdout.on("data", (chunk: Buffer) => {
			if (truncated || oversized) return;
			if (truncateAt !== undefined) {
				if (bytes + chunk.length > limit) {
					const remaining = limit - bytes;
					if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
					bytes = limit;
					truncated = true;
					kill();
				} else {
					bytes += chunk.length;
					chunks.push(chunk);
				}
				return;
			}
			bytes += chunk.length;
			if (bytes > limit) {
				oversized = true;
				kill();
			} else {
				chunks.push(chunk);
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes >= gitStderrLimit) return;
			const remaining = gitStderrLimit - stderrBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrChunks.push(slice);
			stderrBytes += slice.length;
		});
		child.once("error", () => {
			// The close event reports the credential-free failure.
		});
		child.once("close", (code) => {
			bounded.removeEventListener("abort", kill);
			if ((!truncated && code !== 0) || bounded.aborted || oversized) {
				const stderr = Buffer.concat(stderrChunks, stderrBytes).toString("utf8");
				const reason = classifyGitFailure(stderr, {
					bearer: secret?.bearer,
					timedOut: timeoutSignal.aborted && !signal.aborted,
					interrupted: signal.aborted,
					oversized,
				});
				reject(new GitHubRefusal(`GitHub Git operation failed: ${reason}.`, 503));
			} else {
				const text = Buffer.concat(chunks, bytes).toString("utf8");
				resolve(truncateAt !== undefined ? text.trimEnd() : text.trim());
			}
		});
	});
}

// Candidate traversal refuses nested Git and special files before a host Git process sees the work tree.
async function inspectTree(dir: string, signal: AbortSignal, metadata: "seal" | "verify" | false) {
	let count = 0;
	let bytes = 0;
	const uid = process.getuid?.();
	async function visit(path: string, depth: number) {
		signal.throwIfAborted();
		const stat = await lstat(path);
		if (
			++count > 32_768 ||
			depth > 48 ||
			stat.uid !== uid ||
			(!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1) && !(!metadata && stat.isSymbolicLink()))
		) {
			throw new GitHubRefusal("GitHub candidate contains unsupported or unsafe files.");
		}
		const mode = stat.isDirectory() ? 0o700 : 0o600;
		if (metadata === "seal") await chmod(path, mode);
		if (metadata === "verify" && (stat.mode & 0o7777) !== mode) {
			throw new GitHubRefusal("Unsafe private GitHub candidate.");
		}
		if (stat.isDirectory()) {
			for await (const entry of await opendir(path)) {
				if (!metadata && /^(?:\.git|git~1)$/iu.test(entry.name.replace(/[ .]+$/u, ""))) {
					throw new GitHubRefusal("Nested Git metadata is not supported in a GitHub candidate.");
				}
				await visit(join(path, entry.name), depth + 1);
			}
		} else {
			bytes += stat.size;
			if (bytes > 256 * 1024 * 1024) {
				throw new GitHubRefusal("GitHub candidate exceeds its file size limit.");
			}
		}
	}
	const stat = await lstat(dir);
	if (!stat.isDirectory()) throw new GitHubRefusal("Unsafe GitHub candidate directory.");
	await visit(dir, 0);
}

export function createGitTransport({ localRemote }: { localRemote?: string } = {}) {
	async function remoteGit({ scratch, repo, bearer, signal }: AuthenticatedGit, args: (url: string) => string[]) {
		if (!isRepo(repo)) throw new GitHubRefusal("Invalid GitHub repository.", 400);
		const directory = await mkdtemp(join(scratch, "askpass-"));
		const askpass = join(directory, "askpass");
		try {
			await writeFile(askpass, '#!/bin/sh\nprintf "%s\\n" "$OBO_GITHUB_ASKPASS_TOKEN"\n', {
				flag: "wx",
				mode: 0o700,
			});
			return await git(
				directory,
				args(localRemote ?? `https://github.com/${repo}.git`),
				signal,
				{ bearer, askpass },
				localRemote !== undefined,
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
	return {
		async clone(input: AuthenticatedGit) {
			await remoteGit(input, (url) => [
				"clone",
				"--bare",
				"--depth=1",
				"--single-branch",
				"--no-tags",
				"--no-local",
				"--template=",
				"--",
				url,
				input.gitDir,
			]);
			const run = (...args: string[]) => git(input.scratch, ["--git-dir", input.gitDir, ...args], input.signal);
			const base = await run("symbolic-ref", "--short", "HEAD");
			const baseCommit = await run("rev-parse", "--verify", "HEAD^{commit}");
			if (!isBase(base) || !isOid(baseCommit)) {
				throw new GitHubRefusal("GitHub default branch is unavailable or unsupported.");
			}
			return { base, baseCommit };
		},
		async checkout({
			gitDir,
			scratch,
			workspace,
			baseCommit,
			signal,
		}: GitOptions & { workspace: string; baseCommit: string }) {
			await git(scratch, ["--git-dir", gitDir, "--work-tree", workspace, "read-tree", baseCommit], signal);
			await git(scratch, ["--git-dir", gitDir, "--work-tree", workspace, "checkout-index", "--all"], signal);
		},
		async commit({
			gitDir,
			scratch,
			workspace,
			baseCommit,
			base,
			head,
			signal,
		}: GitOptions & {
			workspace: string;
			baseCommit: string;
			base: string;
			head: string;
		}) {
			if (!isHead(head, base)) throw new GitHubRefusal("Unsafe GitHub head branch.");
			await inspectTree(workspace, signal, false);
			const run = (...args: string[]) =>
				git(workspace, ["--git-dir", gitDir, "--work-tree", workspace, ...args], signal);
			await run("add", "-A", "--", ".");
			const tree = await run("write-tree");
			const diffStat = await run(
				"diff",
				"--cached",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				"--stat=160,100,40",
				baseCommit,
				"--",
			);
			if (!diffStat) throw new GitHubRefusal("Goal produced no candidate changes.");
			if (Buffer.byteLength(diffStat) > 8192 || !isOid(tree)) {
				throw new GitHubRefusal("GitHub candidate diff stat is unavailable or exceeds its limit.");
			}
			const commit = await git(
				scratch,
				[
					"--git-dir",
					gitDir,
					"-c",
					"user.name=Obo",
					"-c",
					"user.email=obo@localhost",
					"commit-tree",
					tree,
					"-p",
					baseCommit,
					"-m",
					"Obo draft candidate",
				],
				signal,
			);
			if (!isOid(commit)) throw new GitHubRefusal("GitHub candidate commit is unavailable.");
			await git(scratch, ["--git-dir", gitDir, "update-ref", `refs/heads/${head}`, commit], signal);
			const rawDiff = await git(
				scratch,
				[
					"--git-dir",
					gitDir,
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-color",
					`${baseCommit}..refs/heads/${head}`,
				],
				signal,
				undefined,
				false,
				diffPreviewReadLimit,
			);
			const scrubbedDiff = scrubGitStderr(rawDiff);
			const { text: diffPreview, truncated } = truncateUtf8Bytes(scrubbedDiff, diffPreviewLimit);
			const diffTruncated = truncated || Buffer.byteLength(rawDiff, "utf8") > diffPreviewLimit;
			await inspectTree(gitDir, signal, "seal");
			return { commit, diffStat, diffPreview, diffTruncated };
		},
		async verify({
			gitDir,
			scratch,
			signal,
			head,
			base,
			commit,
		}: GitOptions & { head: string; base: string; commit: string }) {
			if (!isHead(head, base) || !isOid(commit)) throw new GitHubRefusal("Unsafe GitHub head branch.");
			await inspectTree(gitDir, signal, "verify");
			if (
				(await git(
					scratch,
					["--git-dir", gitDir, "rev-parse", "--verify", `refs/heads/${head}^{commit}`],
					signal,
				)) !== commit
			) {
				throw new GitHubRefusal("GitHub candidate commit changed after preparation.");
			}
		},
		async push(input: AuthenticatedGit & { head: string; base: string; commit: string }) {
			if (!isHead(input.head, input.base) || !isOid(input.commit)) {
				throw new GitHubRefusal("Unsafe GitHub head branch.");
			}
			const ref = `refs/heads/${input.head}`;
			await remoteGit(input, (url) => [
				"--git-dir",
				input.gitDir,
				"push",
				"--no-verify",
				"--no-follow-tags",
				`--force-with-lease=${ref}:`,
				"--",
				url,
				`${input.commit}:${ref}`,
			]);
		},
	};
}

export async function createDraftPullRequest({
	repo,
	title,
	body,
	head,
	base,
	bearer,
	fetcher = fetch,
	signal,
}: {
	repo: string;
	title: string;
	body: string;
	head: string;
	base: string;
	bearer: string;
	fetcher?: typeof fetch;
	signal: AbortSignal;
}): Promise<DraftReceipt> {
	if (!isRepo(repo) || !isTitle(title) || !isBase(base) || !isHead(head, base) || Buffer.byteLength(body) > 8192) {
		throw new GitHubRefusal("Invalid GitHub draft request.", 400);
	}
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
	bounded.throwIfAborted();
	const response = await fetcher(`https://api.github.com/repos/${repo}/pulls`, {
		method: "POST",
		redirect: "error",
		signal: bounded,
		headers: {
			Authorization: `Bearer ${bearer}`,
			Accept: "application/vnd.github+json",
			"Content-Type": "application/json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
		body: JSON.stringify({ title, body, head, base, draft: true }),
	});
	if (response.status !== 201 || !response.body || Number(response.headers.get("content-length")) > responseLimit) {
		await response.body?.cancel();
		throw new GitHubRefusal("GitHub did not confirm a draft pull request.");
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			bounded.throwIfAborted();
			const item = await reader.read();
			if (item.done) break;
			size += item.value.byteLength;
			if (size > responseLimit) throw new GitHubRefusal("GitHub draft response exceeded its limit.");
			chunks.push(item.value);
		}
		bounded.throwIfAborted();
		const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
		if (
			result &&
			typeof result === "object" &&
			"number" in result &&
			"html_url" in result &&
			"draft" in result &&
			result.draft === true &&
			isPrNumber(result.number) &&
			isPrUrl(result.html_url, repo, result.number)
		) {
			return { prNumber: result.number, prUrl: result.html_url };
		}
		throw new GitHubRefusal("GitHub did not return a valid draft receipt.");
	} finally {
		await reader.cancel();
	}
}
