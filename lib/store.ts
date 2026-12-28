import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { type Draft, isDraft, parseDraft, unavailable } from "./types.ts";

const maxBytes = 2 * 1024 * 1024;
export const maxDrafts = 64;

function valid(state: unknown): state is Draft[] {
	return (
		Array.isArray(state) &&
		state.length <= maxDrafts &&
		state.every(isDraft) &&
		new Set(state.map((draft) => draft.id)).size === state.length
	);
}

export async function optionalStat(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function resolveTrustedHome(home: string, uid: number | undefined): Promise<string | undefined> {
	if (uid === undefined || typeof home !== "string" || !home) return undefined;
	try {
		const canonical = await realpath(home);
		const stat = await lstat(canonical);
		if (!stat.isDirectory() || stat.uid !== uid) return undefined;
		return canonical;
	} catch {
		return undefined;
	}
}

export async function resolveGithubStateDir(
	home: string,
	create: boolean,
): Promise<{ root: string; uid: number } | undefined> {
	const uid = process.getuid?.();
	const canonical = await resolveTrustedHome(home, uid);
	if (uid === undefined || !canonical) throw unavailable();
	const root = join(canonical, ".obo-github");
	if (create) {
		await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
	}
	const stat = await optionalStat(root);
	if (!stat && !create) return undefined;
	if (!stat?.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) throw unavailable();
	return { root, uid };
}

export async function writePrivateJsonAtomic(target: string, text: string): Promise<void> {
	const temp = join(dirname(target), `.state-${randomUUID()}.tmp`);
	const handle = await open(
		temp,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(text, "utf8");
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => undefined);
		await unlink(temp).catch(() => undefined);
		throw error;
	}
	await handle.close();
	try {
		await rename(temp, target);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

export async function withLocalStoreLock<T>(
	lockPath: string,
	onLocked: () => Error,
	work: () => Promise<T>,
	privateUid: number,
): Promise<T> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(
			lockPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw onLocked();
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (stat.uid !== privateUid || (stat.mode & 0o7777) !== 0o600) throw onLocked();
		await handle.close();
		return await work();
	} finally {
		await unlink(lockPath).catch(() => undefined);
	}
}

export function githubStore(home: string) {
	const directory = (create: boolean) => resolveGithubStateDir(home, create);

	async function read({ root, uid }: { root: string; uid: number }): Promise<Draft[]> {
		const path = join(root, "state.json");
		const stat = await optionalStat(path);
		if (!stat) return [];
		const safe = (file: Stats) =>
			file.isFile() &&
			file.uid === uid &&
			file.nlink === 1 &&
			(file.mode & 0o7777) === 0o600 &&
			file.size <= maxBytes;
		if (!safe(stat)) throw unavailable();
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const actual = await file.stat();
			if (!safe(actual) || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) {
				throw unavailable();
			}
			const buf = Buffer.alloc(stat.size);
			let offset = 0;
			while (offset < stat.size) {
				const { bytesRead } = await file.read(buf, offset, stat.size - offset, offset);
				if (bytesRead === 0) throw unavailable();
				offset += bytesRead;
			}
			const records: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
			if (!Array.isArray(records) || records.length > maxDrafts) throw unavailable();
			const state = records.map(parseDraft);
			if (!valid(state)) throw unavailable();
			return state;
		} catch {
			throw unavailable();
		} finally {
			await file.close();
		}
	}

	return {
		async read() {
			const dir = await directory(false);
			return dir ? read(dir) : [];
		},
		async root() {
			const dir = await directory(true);
			if (!dir) throw unavailable();
			return dir.root;
		},
		async update<T>(operation: (state: Draft[], root: string) => T | Promise<T>): Promise<T> {
			const dir = await directory(true);
			if (!dir) throw unavailable();
			const locked = unavailable();
			for (let retry = 0; ; retry++) {
				try {
					return await withLocalStoreLock(
						join(dir.root, ".lock"),
						() => locked,
						async () => {
							const state = await read(dir);
							const result = await operation(state, dir.root);
							const text = JSON.stringify(state);
							if (!valid(state) || Buffer.byteLength(text) > maxBytes) throw unavailable();
							const target = join(dir.root, "state.json");
							await writePrivateJsonAtomic(target, text);
							return result;
						},
						dir.uid,
					);
				} catch (error) {
					if (error !== locked || retry === 5) throw error;
					await setTimeout(20);
				}
			}
		},
	};
}
