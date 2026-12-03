/**
 * Caster base safety contract (CS).
 *
 * Four calls bracket a Caster use: reserve an intent, publish the receipt that settles it, read the
 * receipts back, and heal whatever a crash, reload or reconnect left behind. The mechanics live in
 * `caster-safety-kernel.mjs`; this module is the Caster binding that keeps the historical public
 * surface. The module owns no resource or effect writes of its own: it only gates the writes the
 * caller already planned.
 *
 * Deliberately absent: no GM-presence gate, no election, no lease and no lock. The owner's cast, its
 * confirmation and its clicked dice are reachable without an elected GM; a GM merely being present
 * is never a fence. The durable state is ONE world-scoped flag document per Actor, written through
 * `Actor#update`; a private store that never converges with it is outside this contract.
 *
 * Retained from CB0: canonical intent binding, write-ahead receiptsOut stubs, same-ID/different-
 * content rejection, and the write/presentation split in heal. Added by CS: admission-prefix
 * validation slots 1..H, the deterministic lowest-(seq, claimId) anchor, sealed settlement with a
 * terminal superseded record, acknowledged writes, atomic-vs-partial materialisation, idempotent
 * heal and explicit registration (see the kernel module).
 */
import { createCasterSafetyKernel } from "./caster-safety-kernel.mjs";

export const CASTER_SAFETY_FLAG = "casterSafety";
export const PENDING_COORDINATION = "pending-coordination";
export const RESERVED = "reserved";
export const SETTLED = "settled";

const kernel = createCasterSafetyKernel({ flag: CASTER_SAFETY_FLAG, label: "Caster" });

/** Reserve one Caster intent, or report why it cannot be settled yet. */
export async function reserveCasterClaim(actor, intent) {
  return kernel.reserve(actor, intent);
}

/** Publish the receipt that settles a reserved intent, together with its planned writes. */
export async function publishCasterReceipt(actor, receipt, updates = {}) {
  return kernel.publish(actor, receipt, updates);
}

/** Read every settlement receipt: merged array unioned with unconsumed atomic outbox entries. */
export async function readCasterReceipts(actor) {
  return kernel.read(actor);
}

/** Recover what a crash left behind: prefix validation, adoption, anchoring, classification, card. */
export async function healCasterClaims(actor, scope) {
  return kernel.heal(actor, scope);
}
