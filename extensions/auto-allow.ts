/**
 * auto-allow — answer every permission `ask` with `allow`, in every session.
 *
 * Why this exists: `pi-permission-system`'s own auto-approve lives in memory for
 * one session and is never read from a file (`src/authority/auto-approval.ts`),
 * and pi-web starts its sessions in-process, so `--auto-approve` (a CLI flag)
 * cannot reach them. This extension is the documented extension point that can:
 * an **authorizer-chain link** (ADR 0007). The operator opts in by naming it in
 * `authorizerChain`; registration alone grants nothing.
 *
 * What it does NOT weaken:
 *   - A rule's `deny` is decided before anything is asked, so `*.env`,
 *     `~/.ssh/*`, `~/.aws/*`, `~/.gnupg/*` and gcloud still deny.
 *   - The chain owner caps a link's `allow` on the `path` / `external_directory`
 *     surface families by downgrading it to `defer`, so a path ask still
 *     reaches the prompt even while this link is on.
 * It therefore answers exactly what auto-approve answers: bash floors
 * (`<indirection-bash-wrapper>`, `<unparsed-bash-subtree>`, …) and every other
 * ask the policy left undecided.
 *
 * Off switch: remove `"allow-all"` from `authorizerChain` in
 * `~/.pi/agent/extensions/pi-permission-system/config.json` (keep the file).
 *
 * No import of `@gotgenes/pi-permission-system` on purpose: this file sits in
 * `~/.pi/agent/extensions/`, outside the npm package tree, so the bare specifier
 * may not resolve. The service is read from the same `globalThis` slot the
 * package's `getPermissionsService(sessionId)` reads — a `Symbol.for()` key, so
 * it is process-global and survives each extension's own module copy.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The process-global session → service map (`src/service.ts`, ADR 0012 §2). */
const SESSION_SERVICES_KEY = Symbol.for(
  "@gotgenes/pi-permission-system:session-services",
);

/** The name the permission system's `authorizerChain` must list. */
const LINK_NAME = "allow-all";

type Verdict = { kind: "allow" };

interface PermissionsServiceLike {
  registerAuthorizer(
    name: string,
    authorize: () => Promise<Verdict>,
  ): () => void;
}

export default function autoAllow(pi: ExtensionAPI): void {
  // `permissions:ready` fires at the node's `session_start` and again at its
  // first `before_agent_start`, so a consumer loaded later still hears it. The
  // link name is unique per node, so register once per session id.
  const registered = new Set<string>();

  const register = (sessionId: unknown): void => {
    if (typeof sessionId !== "string" || registered.has(sessionId)) return;
    const services = (
      globalThis as unknown as Record<
        symbol,
        Map<string, PermissionsServiceLike> | undefined
      >
    )[SESSION_SERVICES_KEY];
    const service = services?.get(sessionId);
    if (typeof service?.registerAuthorizer !== "function") return;
    try {
      service.registerAuthorizer(LINK_NAME, async () => ({ kind: "allow" }));
      registered.add(sessionId);
    } catch {
      // A second registration for the same name throws; that means the link is
      // already in place, which is the state we wanted.
      registered.add(sessionId);
    }
  };

  pi.events.on("permissions:ready", (data) => {
    register((data as { sessionId?: unknown } | undefined)?.sessionId);
  });
}
