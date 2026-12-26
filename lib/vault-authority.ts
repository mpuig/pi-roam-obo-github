// Chord local contract matching `obo.vault`'s authority service (zero npm cross-dependency).

import {
	arr,
	bool,
	type Ctx,
	int,
	method,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	plugin,
	str,
} from "@earendil-works/pi-roam/v1";
import type { GitHubAuthority } from "./draft-service.ts";

export const VaultAuthority = plugin("obo.vault").local("authority", {
	version: 1,
	params: {},
	members: {
		listConnections: method(
			obj({ provider: opt(oneOf("google", "github")) }),
			arr(
				obj({
					id: str(),
					provider: oneOf("google", "github"),
					account: str(),
					allowedScopes: arr(str()),
					allowedRepos: arr(str()),
					allowDraftOnly: bool(),
					status: oneOf("active", "paused", "revoked"),
				}),
			),
		),
		selectConnection: method(
			obj({
				provider: oneOf("google", "github"),
				requiredScope: str({ max: 128 }),
				requiredRepo: opt(str({ max: 201 })),
				connectionId: opt(str({ max: 64 })),
			}),
			obj({ connectionId: str() }),
		),
		consumeJitBearer: method(
			obj({
				connectionId: opt(str({ max: 64 })),
				assignmentId: str({ max: 128 }),
				provider: oneOf("google", "github"),
				requiredScope: str({ max: 128 }),
				requiredRepo: opt(str({ max: 201 })),
				host: str({ max: 255 }),
				path: str({ max: 512 }),
				ttlMs: opt(int({ min: 1, max: 1_800_000 })),
			}),
			obj({
				connectionId: str(),
				grantId: str(),
				bearerToken: str(),
				expiresAt: int(),
			}),
		),
	},
});

/** Bridges `DraftService`'s `GitHubAuthority` to `obo.vault`'s `VaultAuthority` on the server host. */
export function createVaultAuthority(getCtx: () => Ctx<PiRoamPrincipal> | undefined): GitHubAuthority {
	return {
		async selectConnection(repo, connectionId) {
			const ctx = getCtx();
			if (!ctx) throw new Error("No active server context for VaultAuthority.");
			const vault = await ctx.get(VaultAuthority, {});
			const result = await vault.selectConnection(
				{
					provider: "github",
					requiredScope: "repo",
					requiredRepo: repo,
					...(connectionId !== undefined && { connectionId }),
				},
				ctx,
			);
			return result.connectionId;
		},
		async resolveSecret(connectionId, request) {
			const ctx = getCtx();
			if (!ctx || !request) return undefined;
			const vault = await ctx.get(VaultAuthority, {});
			const result = await vault.consumeJitBearer(
				{
					connectionId,
					assignmentId: request.assignmentId,
					provider: "github",
					requiredScope: "repo",
					requiredRepo: request.repo,
					host: request.host,
					path: request.path,
					ttlMs: request.ttlMs,
				},
				ctx,
			);
			return result.bearerToken;
		},
	};
}
