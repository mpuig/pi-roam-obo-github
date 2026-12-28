import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { optionalStat, resolveGithubStateDir, withLocalStoreLock, writePrivateJsonAtomic } from "./store.ts";
import { isFingerprint, isId, isRecord, only, unavailable } from "./types.ts";

const maxBytes = 512 * 1024;
const maxPendingApprovals = 128;
const fileName = "pending-approvals.json";
const lockName = ".pending-approvals.lock";

export type PendingApproval = {
	readonly request: string;
	readonly draftId: string;
	readonly fingerprint: string;
	readonly trackedAt: number;
};

export function isPendingApproval(value: unknown): value is PendingApproval {
	return (
		isRecord(value) &&
		only(value, ["request", "draftId", "fingerprint", "trackedAt"]) &&
		typeof value.request === "string" &&
		value.request.length >= 1 &&
		value.request.length <= 128 &&
		isId(value.draftId) &&
		isFingerprint(value.fingerprint) &&
		typeof value.trackedAt === "number" &&
		Number.isSafeInteger(value.trackedAt) &&
		value.trackedAt >= 0
	);
}

function valid(entries: unknown): entries is PendingApproval[] {
	return (
		Array.isArray(entries) &&
		entries.length <= maxPendingApprovals &&
		entries.every(isPendingApproval) &&
		new Set(entries.map((entry) => entry.request)).size === entries.length
	);
}

async function readEntries({ root, uid }: { root: string; uid: number }): Promise<PendingApproval[]> {
	const path = join(root, fileName);
	const stat = await optionalStat(path);
	if (!stat) return [];
	const safe = (file: Stats) =>
		file.isFile() && file.uid === uid && file.nlink === 1 && (file.mode & 0o7777) === 0o600 && file.size <= maxBytes;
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
		if (!valid(records)) throw unavailable();
		return records;
	} catch {
		throw unavailable();
	} finally {
		await file.close();
	}
}

export function pendingApprovalsStore(home: string) {
	async function update<T>(
		createDir: boolean,
		operation: (entries: PendingApproval[]) => T | Promise<T>,
		shouldWrite: (result: T) => boolean = () => true,
	): Promise<T | undefined> {
		const dir = await resolveGithubStateDir(home, createDir);
		if (!dir) return undefined;
		const locked = unavailable();
		for (let retry = 0; ; retry++) {
			try {
				return await withLocalStoreLock(
					join(dir.root, lockName),
					() => locked,
					async () => {
						const entries = await readEntries(dir);
						const result = await operation(entries);
						if (shouldWrite(result)) {
							const text = JSON.stringify(entries);
							if (!valid(entries) || Buffer.byteLength(text) > maxBytes) throw unavailable();
							await writePrivateJsonAtomic(join(dir.root, fileName), text);
						}
						return result;
					},
					dir.uid,
				);
			} catch (error) {
				if (error !== locked || retry === 5) throw error;
				await setTimeout(20);
			}
		}
	}

	return {
		async list(): Promise<PendingApproval[]> {
			const dir = await resolveGithubStateDir(home, false);
			return dir ? readEntries(dir) : [];
		},
		async upsert(entry: PendingApproval): Promise<void> {
			const sanitized: PendingApproval = {
				request: entry.request,
				draftId: entry.draftId,
				fingerprint: entry.fingerprint,
				trackedAt: entry.trackedAt,
			};
			if (!isPendingApproval(sanitized)) throw unavailable();
			await update(true, (entries) => {
				const index = entries.findIndex((item) => item.request === sanitized.request);
				if (index >= 0) {
					entries[index] = sanitized;
					return;
				}
				if (entries.length >= maxPendingApprovals) {
					entries.shift();
				}
				entries.push(sanitized);
			});
		},
		async remove(request: string): Promise<boolean> {
			const dir = await resolveGithubStateDir(home, false);
			if (!dir || !(await optionalStat(join(dir.root, fileName)))) return false;
			const changed = await update(
				false,
				(entries) => {
					const before = entries.length;
					const remaining = entries.filter((item) => item.request !== request);
					if (remaining.length === before) return false;
					entries.length = 0;
					entries.push(...remaining);
					return true;
				},
				(didChange) => didChange,
			);
			return Boolean(changed);
		},
		async prune(
			keep: (entries: readonly PendingApproval[]) => Promise<Set<string>> | Set<string>,
		): Promise<{ kept: PendingApproval[]; removed: PendingApproval[] }> {
			const dir = await resolveGithubStateDir(home, false);
			if (!dir || !(await optionalStat(join(dir.root, fileName)))) {
				return { kept: [], removed: [] };
			}
			const result = await update(
				false,
				async (entries) => {
					if (entries.length === 0) return { kept: [] as PendingApproval[], removed: [] as PendingApproval[] };
					const keepRequests = await keep(entries);
					const kept: PendingApproval[] = [];
					const removed: PendingApproval[] = [];
					for (const entry of entries) {
						if (keepRequests.has(entry.request)) {
							kept.push(entry);
						} else {
							removed.push(entry);
						}
					}
					if (removed.length > 0) {
						entries.length = 0;
						entries.push(...kept);
					}
					return { kept, removed };
				},
				({ removed }) => removed.length > 0,
			);
			return result ?? { kept: [], removed: [] };
		},
	};
}
