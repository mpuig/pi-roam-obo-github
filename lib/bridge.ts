// Internal worker-to-server Chord contract for `obo.github`:
// - `prepareDraft`: runs `DraftService.prepareDraft` on the server using `VaultAuthority` (workers never see tokens).
// - `trackApproval`: registers a raised `PublishDraftRequest` so the server follows `RequestOutcomeOf({ request })`
//   directly from Pi Roam's trusted Things layer and executes `publishDraft` or `discardDraft` upon human settlement.

import { bool, method, obj, opt, Server, str } from "@earendil-works/pi-roam/v1";
import { CleanupStatus, DraftStatus } from "../contract.ts";
import { githubPlugin } from "../plugin.ts";

export const PreparedDraftSchema = obj({
	id: str(),
	repo: str(),
	title: str(),
	headBranch: str(),
	baseBranch: str(),
	diffStat: str(),
	diffPreview: str(),
	diffTruncated: bool(),
	fingerprint: str(),
	status: DraftStatus,
	cleanupStatus: CleanupStatus,
});

export type PreparedDraftResult = {
	readonly id: string;
	readonly repo: string;
	readonly title: string;
	readonly headBranch: string;
	readonly baseBranch: string;
	readonly diffStat: string;
	readonly diffPreview: string;
	readonly diffTruncated: boolean;
	readonly fingerprint: string;
	readonly status: "pending_publish" | "published" | "discarded";
	readonly cleanupStatus: "pending" | "complete";
};

export const GithubBridge = githubPlugin.remote("bridge", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		prepareDraft: method(
			obj({
				repo: str({ min: 3, max: 200 }),
				title: opt(str({ min: 1, max: 256 })),
				sourceDir: str({ min: 1, max: 1024 }),
				connectionId: opt(str({ max: 64 })),
			}),
			PreparedDraftSchema,
		),
		trackApproval: method(
			obj({
				request: str({ min: 1, max: 128 }),
				draftId: str({ min: 1, max: 64 }),
				fingerprint: str({ min: 64, max: 64 }),
			}),
			obj({ tracked: bool() }),
		),
	},
});
