import { createHash } from "node:crypto";

export class GitHubRefusal extends Error {
	readonly status: 400 | 409 | 503;

	constructor(message: string, status: 400 | 409 | 503 = 409) {
		super(message);
		this.name = "GitHubRefusal";
		this.status = status;
	}
}

export const unavailable = () => new GitHubRefusal("GitHub draft store or operation unavailable.", 503);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const only = (value: Record<string, unknown>, allowed: readonly string[]): boolean => {
	const set = new Set(allowed);
	return Object.keys(value).every((key) => set.has(key));
};

export const isId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);

export const isRepo = (value: unknown): value is string =>
	typeof value === "string" &&
	/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/u.test(value) &&
	!/\/(?:\.|\.\.)$/u.test(value);

export const isBase = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= 255 &&
	/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(value) &&
	!value.includes("..") &&
	value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));

export const isHead = (head: unknown, base: string): head is string =>
	typeof head === "string" &&
	/^obo\/[a-f0-9-]{1,36}$/u.test(head) &&
	head !== base &&
	head !== "main" &&
	head !== "master";

export const isOid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);

const hasControlChars = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};

export const isTitle = (value: unknown): value is string =>
	typeof value === "string" && Boolean(value.trim()) && Buffer.byteLength(value) <= 256 && !hasControlChars(value);

export const isFingerprint = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export const prUrl = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`;

export const isPrNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const isPrUrl = (value: unknown, repo: string, number: number): value is string => {
	if (typeof value !== "string" || !isRepo(repo) || !isPrNumber(number)) return false;
	const prefix = "https://github.com/";
	const suffix = `/pull/${number}`;
	if (
		value.length !== prefix.length + repo.length + suffix.length ||
		!value.startsWith(prefix) ||
		!value.endsWith(suffix)
	) {
		return false;
	}
	const actualRepo = value.slice(prefix.length, value.length - suffix.length);
	return isRepo(actualRepo) && actualRepo.toLowerCase() === repo.toLowerCase();
};

export const diffPreviewLimit = 16 * 1024;

export type DraftStatus = "pending_publish" | "published" | "discarded";
export type CleanupStatus = "pending" | "complete";

type Terms = {
	id: string;
	connectionId: string;
	repo: string;
	headBranch: string;
	baseBranch: string;
	title: string;
	diffStat: string;
	baseCommit: string;
	commit: string;
	expiresAt: number;
};

type DiffPreview = { diffPreview?: string; diffTruncated?: boolean };

export type DraftReceipt = { prNumber: number; prUrl: string };

type CleanupPending = { cleanupStatus: "pending"; candidateDir: string };

export type Draft = Terms &
	DiffPreview & { fingerprint: string } & (
		| ({ status: "pending_publish"; reconciliationRequired?: true } & CleanupPending)
		| (({ status: "discarded" } | ({ status: "published"; publishedAt: number } & DraftReceipt)) &
				(CleanupPending | { cleanupStatus: "complete"; candidateDir?: never }))
	);

export const isCleaned = (draft: Draft) => draft.cleanupStatus === "complete";

export function fingerprint({
	id,
	connectionId,
	repo,
	headBranch,
	baseBranch,
	title,
	diffStat,
	baseCommit,
	commit,
	expiresAt,
}: Terms): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				id,
				connectionId,
				repo,
				headBranch,
				baseBranch,
				title,
				diffStat,
				baseCommit,
				commit,
				expiresAt,
			]),
		)
		.digest("hex");
}

export function publicDraft(draft: Draft) {
	const {
		id,
		repo,
		headBranch,
		baseBranch,
		title,
		diffStat,
		status,
		fingerprint: fp,
		expiresAt,
		cleanupStatus,
	} = draft;
	return {
		id,
		repo,
		headBranch,
		baseBranch,
		title,
		diffStat,
		status,
		fingerprint: fp,
		expiresAt,
		cleanupStatus,
		...(draft.diffPreview !== undefined && { diffPreview: draft.diffPreview }),
		...(draft.diffTruncated !== undefined && { diffTruncated: draft.diffTruncated }),
		...(draft.status === "published" && {
			prNumber: draft.prNumber,
			prUrl: draft.prUrl,
			publishedAt: draft.publishedAt,
		}),
		...(draft.status === "pending_publish" &&
			draft.reconciliationRequired && { reconciliationRequired: true as const }),
	};
}

export type PublicDraft = ReturnType<typeof publicDraft>;

const termKeys = [
	"id",
	"connectionId",
	"repo",
	"headBranch",
	"baseBranch",
	"title",
	"diffStat",
	"diffPreview",
	"diffTruncated",
	"baseCommit",
	"commit",
	"expiresAt",
	"fingerprint",
	"status",
	"cleanupStatus",
	"candidateDir",
] as const;

export function isDraft(value: unknown): value is Draft {
	if (!isRecord(value)) return false;
	const {
		id,
		connectionId,
		repo,
		headBranch,
		baseBranch,
		title,
		diffStat,
		diffPreview,
		diffTruncated,
		baseCommit,
		commit,
		expiresAt,
	} = value;
	if (
		!isId(id) ||
		!isId(connectionId) ||
		!isRepo(repo) ||
		!isBase(baseBranch) ||
		!isHead(headBranch, baseBranch) ||
		headBranch !== `obo/${id.slice(0, 12)}` ||
		!isTitle(title) ||
		typeof diffStat !== "string" ||
		!diffStat ||
		Buffer.byteLength(diffStat) > 8192 ||
		!isOid(baseCommit) ||
		!isOid(commit) ||
		!Number.isSafeInteger(expiresAt) ||
		value.fingerprint !==
			fingerprint({
				id,
				connectionId,
				repo,
				headBranch,
				baseBranch,
				title,
				diffStat,
				baseCommit,
				commit,
				expiresAt: Number(expiresAt),
			})
	) {
		return false;
	}
	if (
		diffPreview !== undefined &&
		(typeof diffPreview !== "string" || Buffer.byteLength(diffPreview, "utf8") > diffPreviewLimit)
	) {
		return false;
	}
	if (diffTruncated !== undefined && (typeof diffTruncated !== "boolean" || diffPreview === undefined)) {
		return false;
	}
	if (
		value.cleanupStatus === "pending"
			? value.candidateDir !== id
			: value.cleanupStatus !== "complete" ||
				Object.hasOwn(value, "candidateDir") ||
				value.status === "pending_publish"
	) {
		return false;
	}
	if (value.status === "discarded") return only(value, termKeys);
	if (value.status === "pending_publish") {
		return (
			only(value, [...termKeys, "reconciliationRequired"]) &&
			(value.reconciliationRequired === undefined || value.reconciliationRequired === true)
		);
	}
	return (
		value.status === "published" &&
		only(value, [...termKeys, "publishedAt", "prNumber", "prUrl"]) &&
		Number.isSafeInteger(value.publishedAt) &&
		isPrNumber(value.prNumber) &&
		isPrUrl(value.prUrl, repo, value.prNumber)
	);
}

export function parseDraft(value: unknown): Draft | undefined {
	let candidate = value;
	if (isRecord(candidate) && !Object.hasOwn(candidate, "cleanupStatus") && !Object.hasOwn(candidate, "candidateDir")) {
		candidate = { ...candidate, cleanupStatus: "pending", candidateDir: candidate.id };
	}
	return isDraft(candidate) ? candidate : undefined;
}
