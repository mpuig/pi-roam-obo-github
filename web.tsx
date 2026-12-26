// The obo.github plugin on the page:
// - `thingPage` for `GithubDraftKind`: repo, branch, diffStat, collapsible "Show diff", status badge, PR link, and
//   human-only Publish / Discard / Cleanup controls.
// - `requestForm` for `PublishDraftRequest`: appears natively in Pi Roam's Inbox (desktop & mobile) with collapsible
//   "Show diff" preview and Publish / Decline actions.

import { Button, Chip, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	CallSplitIcon,
	CheckRow,
	ErrorLine,
	type RequestFormProps,
	requestForm,
	type ThingViewProps,
	thingPage,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { GITHUB_SWITCHES, GithubDraftKind, GithubDraftView, GithubToolsKind, PublishDraftRequest } from "./contract.ts";
import { messages } from "./messages.ts";

const DRAFT_READ = [
	"draftId",
	"repo",
	"title",
	"headBranch",
	"baseBranch",
	"diffStat",
	"diffPreview",
	"diffTruncated",
	"fingerprint",
	"status",
	"prUrl",
	"reconciliationRequired",
	"cleanupStatus",
] as const;

export default defineFacet((_host, self) => {
	thingPage(self, GithubDraftKind, {
		title: messages.message("kindTitle"),
		icon: CallSplitIcon,
		views: [
			{
				id: GithubDraftView,
				title: messages.message("view"),
				area: "main",
				component: DraftScreen,
				read: [...DRAFT_READ],
			},
		],
	});
	requestForm(self, PublishDraftRequest, PublishDraftForm, {
		icon: CallSplitIcon,
		title: messages.message("requestTitle"),
	});
	switchesPage(self, GithubToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsKindTitle"),
		icon: CallSplitIcon,
		switches: GITHUB_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			list_drafts: { label: messages.message("toolListDrafts") },
			prepare_draft: { label: messages.message("toolPrepareDraft") },
			request_publish: { label: messages.message("toolRequestPublish") },
		},
	});
	self.contribute(Translations, messages.translations);
});

function DiffBlock({
	diffStat,
	diffPreview,
	diffTruncated,
}: {
	diffStat: string;
	diffPreview: string;
	diffTruncated: boolean;
}) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small">
			{diffStat && <pre data-obo-diff-stat>{diffStat}</pre>}
			<details data-obo-diff-details>
				<summary>{t("showDiff")}</summary>
				<pre data-obo-diff-preview>{diffPreview || t("noDiffPreview")}</pre>
				{diffTruncated && <Text data-obo-diff-truncated>{t("diffTruncated")}</Text>}
			</details>
		</Stack>
	);
}

/** Main view for a staged `obo.github.draft` thing. */
function DraftScreen({ held }: ThingViewProps<typeof GithubDraftKind, typeof DRAFT_READ>) {
	const {
		repo,
		title,
		headBranch,
		baseBranch,
		diffStat,
		diffPreview,
		diffTruncated,
		fingerprint,
		status,
		prUrl,
		reconciliationRequired,
		cleanupStatus,
	} = held.data;
	const decide = held.can.decide;
	const action = useAction(held);
	const { t } = useMessages(messages);

	const statusLabel =
		status === "published"
			? t("statusPublished")
			: status === "discarded"
				? t("statusDiscarded")
				: t("statusPending");

	return (
		<Stack gap="medium">
			<Stack gap="small">
				<Text data-obo-draft-title>{title}</Text>
				<Text data-obo-draft-repo>
					{t("labelRepo")}: {repo}
				</Text>
				<Text data-obo-draft-branch>
					{t("labelBranch")}: {headBranch} → {baseBranch}
				</Text>
				<Chip.Root data-obo-draft-status={status}>
					<Chip.Label>{statusLabel}</Chip.Label>
				</Chip.Root>
				<Text data-obo-cleanup-status={cleanupStatus}>
					{cleanupStatus === "complete" ? t("cleanupComplete") : t("cleanupPending")}
				</Text>
			</Stack>

			{reconciliationRequired && <Text data-obo-reconciliation-warning>{t("reconciliationRequired")}</Text>}

			{prUrl && (
				<a data-obo-pr-link href={prUrl} target="_blank" rel="noreferrer">
					{t("openPr")}: {prUrl}
				</a>
			)}

			<DiffBlock diffStat={diffStat} diffPreview={diffPreview} diffTruncated={diffTruncated} />

			{decide !== undefined && status === "pending_publish" && (
				<Stack direction="row" gap="small">
					<Button
						data-obo-publish
						disabled={reconciliationRequired}
						pending={action.pending}
						onClick={() => action.run((ctx) => decide.publish({ fingerprint }, ctx))}
					>
						{t("publish")}
					</Button>
					<Button
						data-obo-discard
						pending={action.pending}
						onClick={() => action.run((ctx) => decide.discard({ fingerprint }, ctx))}
					>
						{t("discard")}
					</Button>
				</Stack>
			)}

			{decide !== undefined && status !== "pending_publish" && cleanupStatus === "pending" && (
				<Button data-obo-cleanup pending={action.pending} onClick={() => action.run((ctx) => decide.cleanup(ctx))}>
					{t("cleanup")}
				</Button>
			)}

			<ErrorLine text={action.error} />
		</Stack>
	);
}

type PublishDraftInput = {
	readonly draftId: string;
	readonly repo: string;
	readonly title: string;
	readonly headBranch: string;
	readonly diffStat: string;
	readonly diffPreview: string;
	readonly diffTruncated: boolean;
	readonly fingerprint: string;
};

type PublishDraftAnswer = { readonly publish: boolean };

/** Native Inbox form for approving or declining an agent's `obo.github.publish` request. */
function PublishDraftForm({
	input,
	canAnswer,
	pending,
	status,
	answer,
	decline,
}: RequestFormProps<PublishDraftInput, PublishDraftAnswer>) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small">
			<Text data-obo-request-title>{input.title}</Text>
			<Text data-obo-request-repo>
				{t("labelRepo")}: {input.repo} ({input.headBranch})
			</Text>
			<DiffBlock diffStat={input.diffStat} diffPreview={input.diffPreview} diffTruncated={input.diffTruncated} />
			{status === "open" && canAnswer && (
				<Stack direction="row" gap="small">
					<Button data-obo-request-publish pending={pending} onClick={() => void answer({ publish: true })}>
						{t("publish")}
					</Button>
					<Button data-obo-request-decline pending={pending} onClick={() => void decline()}>
						{t("decline")}
					</Button>
				</Stack>
			)}
		</Stack>
	);
}
