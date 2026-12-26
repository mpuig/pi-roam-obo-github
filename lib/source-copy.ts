// Safe validation and copying of a local working directory into an isolated GitHub draft candidate workspace.

import { chmod, copyFile, lstat, mkdir, opendir, realpath, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { GitHubRefusal } from "./types.ts";

const SYSTEM_SENSITIVE_PATHS = [
	"/etc",
	"/private/etc",
	"/var/run",
	"/private/var/run",
	"/run",
	"/proc",
	"/sys",
	"/dev",
	"/root",
	"/boot",
	"/sbin",
	"/usr/sbin",
] as const;

const HOME_SENSITIVE_SUBPATHS = [
	".config/pi",
	".pi",
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".netrc",
	"Library/Keychains",
] as const;

const MAX_COPY_DEPTH = 48;
const MAX_COPY_ENTRIES = 32_768;

function isSameOrInside(candidate: string, root: string): boolean {
	if (root === sep) return candidate === sep;
	return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function isExcludedName(name: string): boolean {
	const normalized = name.replace(/[ .]+$/u, "");
	if (/^(?:\.git|git~1)$/iu.test(normalized)) return true;
	if (name === "node_modules") return true;
	if (/^\.env/iu.test(name)) return true;
	return false;
}

async function safeRealpath(path: string): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch {
		return undefined;
	}
}

function checkHomeSensitivity(canonical: string, canonicalHome: string): void {
	if (canonical === canonicalHome || isSameOrInside(canonicalHome, canonical)) {
		throw new GitHubRefusal("Source directory cannot be or contain the home directory.", 400);
	}
	if (isSameOrInside(canonical, canonicalHome)) {
		const rel = relative(canonicalHome, canonical);
		const firstSegment = rel.split(sep)[0] ?? "";
		if (firstSegment.startsWith(".obo")) {
			throw new GitHubRefusal("Source directory cannot be inside ~/.obo*.", 400);
		}
		for (const sub of HOME_SENSITIVE_SUBPATHS) {
			const sensitive = join(canonicalHome, sub);
			if (isSameOrInside(canonical, sensitive) || isSameOrInside(sensitive, canonical)) {
				throw new GitHubRefusal(`Source directory overlaps sensitive path ~/${sub}.`, 400);
			}
		}
	}
}

/**
 * Validates that `sourceDir` is an existing directory outside sensitive system and user paths.
 * Returns the canonicalized realpath of `sourceDir`.
 */
export async function validateSourceDir(sourceDir: string, extraHome?: string): Promise<string> {
	if (typeof sourceDir !== "string" || !sourceDir.trim() || !isAbsolute(sourceDir)) {
		throw new GitHubRefusal("Source directory must be an absolute path.", 400);
	}
	if (sourceDir.includes("\0")) {
		throw new GitHubRefusal("Source directory path is invalid.", 400);
	}

	let canonical: string;
	try {
		canonical = await realpath(sourceDir);
		const stat = await lstat(canonical);
		if (!stat.isDirectory()) {
			throw new GitHubRefusal("Source directory must be an existing directory.", 400);
		}
	} catch (error) {
		if (error instanceof GitHubRefusal) throw error;
		throw new GitHubRefusal("Source directory does not exist or is not accessible.", 400);
	}

	if (canonical === sep) {
		throw new GitHubRefusal("Source directory cannot be the filesystem root.", 400);
	}

	for (const forbiddenRoot of SYSTEM_SENSITIVE_PATHS) {
		if (isSameOrInside(canonical, forbiddenRoot)) {
			throw new GitHubRefusal("Source directory is inside a sensitive system path.", 400);
		}
	}

	const homes = new Set<string>();
	const osHome = await safeRealpath(homedir());
	if (osHome) homes.add(osHome);
	if (extraHome) {
		const canonicalExtra = await safeRealpath(extraHome);
		if (canonicalExtra) homes.add(canonicalExtra);
	}
	for (const h of homes) {
		checkHomeSensitivity(canonical, h);
	}

	return canonical;
}

/**
 * Replaces the contents of `workspace` with working files copied from `canonicalSource`,
 * excluding `.git`, `node_modules`, and `.env*`, and refusing escaping symlinks or special files.
 */
export async function copySourceToWorkspace(
	canonicalSource: string,
	workspace: string,
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();

	// Clear checked-out base files so deletions in sourceDir appear in the diff.
	for await (const entry of await opendir(workspace)) {
		signal.throwIfAborted();
		await rm(join(workspace, entry.name), { recursive: true, force: true });
	}

	let count = 0;

	async function visit(srcDir: string, dstDir: string, depth: number): Promise<void> {
		signal.throwIfAborted();
		if (depth > MAX_COPY_DEPTH) {
			throw new GitHubRefusal("Source directory exceeds maximum nesting depth.", 400);
		}
		for await (const entry of await opendir(srcDir)) {
			signal.throwIfAborted();
			if (isExcludedName(entry.name)) continue;
			if (++count > MAX_COPY_ENTRIES) {
				throw new GitHubRefusal("Source directory exceeds maximum file count.", 400);
			}
			const srcPath = join(srcDir, entry.name);
			const dstPath = join(dstDir, entry.name);
			const stat = await lstat(srcPath);

			if (stat.isSymbolicLink()) {
				const resolved = await safeRealpath(srcPath);
				if (!resolved || !isSameOrInside(resolved, canonicalSource)) {
					throw new GitHubRefusal("Source directory contains a symlink escaping the directory.", 400);
				}
				const targetRelFromRoot = relative(canonicalSource, resolved);
				const targetInWorkspace = join(workspace, targetRelFromRoot);
				const linkTarget = relative(dirname(dstPath), targetInWorkspace);
				await symlink(linkTarget, dstPath);
			} else if (stat.isDirectory()) {
				await mkdir(dstPath, { recursive: true, mode: 0o700 });
				await visit(srcPath, dstPath, depth + 1);
			} else if (stat.isFile()) {
				await copyFile(srcPath, dstPath);
				const mode = stat.mode & 0o111 ? 0o700 : 0o600;
				await chmod(dstPath, mode);
			} else {
				throw new GitHubRefusal("Source directory contains unsupported special files.", 400);
			}
		}
	}

	await visit(canonicalSource, workspace, 0);
}
