/**
 * merge.mjs — serial merge with a post-merge gate and rollback.
 *
 * Merge is deliberately boring: one branch at a time, into the branch the user
 * configured, with a full checker run on the merged tree. A failed gate resets
 * the target branch to the pre-merge commit, so the branch a later task is
 * based on never contains an unverified merge.
 *
 * The worker branch is kept after a rollback (evidence); only the target
 * branch is reset.
 */
import { mergeBranch, resetHard } from "./git.mjs";
import { verifyTask } from "./verify.mjs";

export async function mergeTask({
  repo, target, run, task, attempt, branch, taskJson, evidenceDir,
  requireGate = true, checksRoot = undefined, rollback = false,
}) {
  const message = `fleet: merge ${run}/${task.id}${attempt ? ` a${attempt}` : ""}`;
  const merged = mergeBranch({ repo, target, branch, message });
  if (!merged.ok) {
    return { ok: false, reason: merged.reason, detail: merged.detail, rolled_back: false };
  }
  if (!requireGate) {
    return { ok: true, merge_commit: merged.head, pre: merged.pre, gate: null };
  }
  const gate = await verifyTask({
    repo,
    base: merged.head,
    patch: null,
    task,
    taskJson,
    evidenceDir,
    checksRoot,
    label: `merge-a${attempt}`,
  });
  if (gate.status === "PASS") {
    return { ok: true, merge_commit: merged.head, pre: merged.pre, gate };
  }
  // Rollback is explicit: the dispatcher's own branch is not something this
  // library resets behind its back. Without --rollback the caller gets the
  // evidence and decides.
  if (rollback) resetHard(repo, merged.pre);
  return {
    ok: false,
    reason: gate.status === "NOT_ASSESSED" ? "post_merge_not_assessed" : "post_merge_gate",
    gate_status: gate.status,
    gate_reason: gate.reason,
    detail: gate.reason,
    rolled_back: rollback,
    pre: merged.pre,
    head: merged.head,
    gate,
  };
}