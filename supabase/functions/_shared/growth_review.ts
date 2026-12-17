// Growth endpoint, App Review: send the version in preparation to Apple's
// review and take it back. The owner's mandate decides who confirms, as for
// every other store change. The caller names the version and the build, so a
// version or build that changed since the owner looked is never submitted.

import { type VersionInReview } from "./appstore.ts";
import { type Ctx, requireActor } from "./common.ts";
import { one } from "./db.ts";
import { GitdexError } from "./errors.ts";
import { type AppRow, changePreview, loadApp, recordChange, storeFor } from "./growth.ts";
import type { WriteOptions } from "./software.ts";
import { Validator } from "./validate.ts";

/** Version states this endpoint submits. A rejected version goes back through App Store Connect, where Apple's message is. */
const SUBMITTABLE = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "READY_FOR_REVIEW"];
const CANCELLABLE = ["WAITING_FOR_REVIEW", "IN_REVIEW"];

function checkMandate(app: AppRow) {
  if (!app.mandate.allow_listing) {
    throw new GitdexError("FORBIDDEN", "The owner did not allow store page changes for this app, which includes App Review. Only the owner can change that, by connecting the app again from the account page.");
  }
}

function releaseInWords(review: VersionInReview): string {
  const phased = review.phased_release ? ", in phases over several days" : "";
  if (review.release_type === "MANUAL") return "After approval the version waits until the owner releases it in App Store Connect.";
  if (review.release_type === "SCHEDULED") return `After approval it is released to users automatically, not before ${review.earliest_release ?? "the scheduled date"}${phased}.`;
  return `As soon as Apple approves it, it is released to users automatically${phased}. A released version cannot be taken back.`;
}

export async function submitForReview(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const version = v.str("version", { required: true, max: 40 });
  const build = v.str("build", { required: true, max: 40 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  checkMandate(app);
  const store = await storeFor(ctx, actor);
  const refs = await store.reviewRefs(app.store_app_id);
  const review = refs.review;
  if (!review) throw new GitdexError("INVALID_STATE", "This app has no iOS version in preparation. The owner or the code client creates one and uploads a build first.");
  if (refs.own && refs.own.state !== "READY_FOR_REVIEW") {
    throw new GitdexError(
      "INVALID_STATE",
      refs.own.state === "UNRESOLVED_ISSUES"
        ? `Apple raised issues with version ${review.version}. Its message is only in App Store Connect: the owner reads it there, fixes what it asks for and resubmits there.`
        : `Version ${review.version} is already with App Review.`,
      { review },
    );
  }
  if (!SUBMITTABLE.includes(review.state ?? "")) {
    throw new GitdexError("INVALID_STATE", `Version ${review.version} cannot be submitted from here in its current state (${review.state}). The owner looks at it in App Store Connect.`, { review });
  }
  if (!review.build) throw new GitdexError("INVALID_STATE", `No build is attached to version ${review.version}. Upload one and select it in App Store Connect first.`, { review });
  if (review.build.state !== "VALID" || review.build.expired) {
    throw new GitdexError("INVALID_STATE", `Build ${review.build.number} cannot be submitted: ${review.build.expired ? "it has expired" : `its processing state is ${review.build.state}`}.`, { review });
  }
  if (review.version !== version) v.fail("version", `the version in preparation is ${review.version}`);
  if (review.build.number !== build) v.fail("build", `the build attached to it is ${review.build.number}`);
  v.done();
  const target = refs.own ?? refs.draft;
  const others = target ? target.items.filter((item) => item.versionId !== refs.versionId).length : 0;
  if (others) {
    throw new GitdexError("INVALID_STATE", `The owner has an unsent submission with ${others} other item(s) in App Store Connect, and submitting would send those too. The owner submits or empties it there.`, { review });
  }

  if (!opts.confirmed) {
    const locale = (await store.getApp(app.store_app_id)).primary_locale;
    const { live, editable } = (await store.listingRefs(app.store_app_id, locale)).listing;
    const tasks = await one<{ n: number }>(ctx.db, `select count(*)::int as n from growth_tasks where app_id = $1::text and status = 'open' and assignee = 'code'`, [app.id]);
    throw changePreview(app, {
      preview: {
        app: app.name,
        version: review.version,
        replaces: live?.version ?? null,
        build: review.build,
        release: releaseInWords(review),
        whats_new: refs.whatsNew,
        listing: editable ? { locale, name: editable.name, subtitle: editable.subtitle, keywords: editable.keywords, promotional_text: editable.promotional_text, description: editable.description } : null,
        open_code_tasks: tasks?.n ?? 0,
        effect: "Apple reviews the version. Its build, and every listing text except promotional_text, can no longer change while it is in review. Only the app version is submitted: new subscriptions or in-app purchases are not included.",
        can_be_undone: "growth_cancel_review takes it back until Apple has finished the review; the place in the queue is lost.",
        reason,
      },
      user_prompt: `Submit version ${review.version} (build ${review.build.number}) of "${app.name}" to App Review?`,
    }, "Check details.preview: this is the version and build the owner wants out, its texts are final, and no open code task belongs in it. Then retry with confirmed=true and the same idempotency_key, and report it to the owner afterwards. If any of that is unclear, or the owner asked to see this one first, show them the preview and wait.");
  }

  await store.submitVersion(app.store_app_id, refs.versionId!, target);
  const changeId = await recordChange(ctx, app, {
    kind: "review",
    summary: `Submitted ${review.version} (build ${review.build.number}) to App Review`,
    reason,
    before: { version: review.version, state: review.state },
    after: { action: "submitted", version: review.version, build: review.build.number, release_type: review.release_type },
    status: "applied",
    measureDays: null,
  });
  return {
    change_id: changeId,
    status: "submitted",
    version: review.version,
    build: review.build.number,
    release: releaseInWords(review),
    next: "Follow it with growth_get_status (review). Once users can get the version, record it with growth_record_release.",
  };
}

export async function cancelReview(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const version = v.str("version", { required: true, max: 40 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  checkMandate(app);
  const store = await storeFor(ctx, actor);
  const refs = await store.reviewRefs(app.store_app_id);
  if (!refs.review || !refs.own || !CANCELLABLE.includes(refs.own.state)) {
    throw new GitdexError("INVALID_STATE", "No version of this app is waiting for review or in review, so there is nothing to take back.", { review: refs.review });
  }
  if (refs.review.version !== version) v.fail("version", `the version with App Review is ${refs.review.version}`);
  v.done();
  const others = refs.own.items.filter((item) => item.versionId !== refs.versionId).length;
  if (!opts.confirmed) {
    throw changePreview(app, {
      preview: {
        app: app.name,
        version,
        review_state: refs.own.state,
        submitted_at: refs.own.submittedAt,
        effect: `The version leaves App Review and its texts and build can change again. It loses its place in the queue.${others ? ` ${others} other item(s) in the same submission are taken back with it.` : ""}`,
        can_be_undone: "Submit it again with growth_submit_for_review; it starts at the end of the queue.",
        reason,
      },
      user_prompt: `Take version ${version} of "${app.name}" back from App Review?`,
    }, "Check details.preview. If there is a concrete problem with the submitted version, retry with confirmed=true and the same idempotency_key, and tell the owner right away. If you are not sure, show them the preview and wait.");
  }
  await store.cancelSubmission(refs.own.id);
  const changeId = await recordChange(ctx, app, {
    kind: "review",
    summary: `Took ${version} back from App Review`,
    reason,
    before: { version, state: refs.own.state },
    after: { action: "cancelled", version },
    status: "applied",
    measureDays: null,
  });
  return { change_id: changeId, status: "cancelling", version, next: "Apple needs a moment. growth_get_status (review) shows when the version can be changed again." };
}
