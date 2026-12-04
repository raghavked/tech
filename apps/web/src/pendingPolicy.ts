import type { SessionPolicyPatch } from "@henosis/protocol";

/**
 * The choices made for a session this browser is creating, until the session is seen to
 * exist. The session page's own join carries them too (client.ts): on a busy server the page
 * can arrive before `session.create` was answered, and the session must still be made with
 * its plan-first setting and its budget, not with the defaults.
 */
const pendingPolicies = new Map<string, SessionPolicyPatch>();

/** The policy a session this browser is creating should be made with, if any is still pending. */
export function pendingPolicy(sessionId: string): SessionPolicyPatch | undefined {
  return pendingPolicies.get(sessionId);
}

/** The session exists now: its policy is whatever it was made with. */
export function settlePolicy(sessionId: string): void {
  pendingPolicies.delete(sessionId);
}

/** Remember the policy a session is being created with, until the session is seen to exist. */
export function holdPolicy(sessionId: string, policy: SessionPolicyPatch): void {
  pendingPolicies.set(sessionId, policy);
}
