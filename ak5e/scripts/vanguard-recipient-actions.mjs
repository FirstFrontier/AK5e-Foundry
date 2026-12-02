/**
 * Vanguard recipient actions (WP vanguard-subclasses-vsi, SPEC §2.3).
 *
 * A source feature (Tactician tactic/Charge, Focus Fire, Well-Drilled, ...) offers a
 * recipient an explicitly confirmed reaction-shaped response. The API is NEW under VSI:
 *
 *   registerVanguardRecipientActionKind(kind, policy)
 *   offerVanguardRecipientAction(sourceActor, {useId, key, recipientActorUuid, kind})
 *   respondVanguardRecipientAction(recipientActor, {sourceActorUuid, useId, key, choice,
 *     operationId, confirmed, overrideWarnings})
 *   getVanguardRecipientActions(actor)
 *
 * Contract notes:
 *  - The source use receipt (`flags.ak5e.vanguardUses.undo`) is the ONLY authority. The
 *    caller supplies a receipt id; the registered policy derives the legal action from the
 *    persisted receipt. Any caller-supplied action/target/range is ignored.
 *  - The offer is deterministic (`${useId}:${kind}:${key}:${recipient}`) and idempotent.
 *    Nothing is written to the recipient by the source client: an offer is a source-side
 *    record, and the recipient projection reads it back (restart-reconstructable).
 *  - A response is a recipient-local, own-use commit: one Reaction is charged through the
 *    shared trigger-events budget with a stable receipt id, so a retry/reload/repost never
 *    charges twice. Decline consumes nothing. No dice are rolled anywhere in this module.
 *  - Well-behaved outputs: every function returns the canonical projection below; the sheet
 *    and card consume those fields directly instead of re-parsing raw flags.
 */
import { flag, need, opaqueKey, keyedSerial } from "./operation-kernel.mjs";
import { spendReaction, refundReaction, getReactions } from "./trigger-events.mjs";
import { requireOverrides, isPlayWarnings, currentEpoch } from "./play-undo.mjs";

const VERSION = 1;
const STATE_FLAG = "vanguardRecipients";
const INBOX_FLAG = "vanguardRecipientInbox";
const REPLY_FLAG = "vanguardRecipientReplies";
const RELAY_FLAG = "vanguardRecipientReplyRelay";
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATION_RE = /^[A-Za-z0-9_-]{1,60}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_REPLIES = 200;

const plain = value => !!value && typeof value === "object" && !Array.isArray(value);
const clone = value => value == null ? value ?? null : JSON.parse(JSON.stringify(value));
const freeze = value => Object.freeze(clone(value));

function requireString(value, name, max = 200) {
  need(typeof value === "string" && value.trim() !== "" && value.trim().length <= max, `${name} must be a non-empty string of at most ${max} characters.`);
  return value.trim();
}
function requireId(value, name = "id", re = ID_RE) {
  const id = requireString(value, name, 80);
  need(re.test(id) && !PROTOTYPE_KEYS.has(id) && !id.includes("__"), `Invalid ${name}.`);
  return id;
}
function requireKey(value) {
  const key = requireString(value, "key", 80);
  need(KEY_RE.test(key) && !PROTOTYPE_KEYS.has(key) && !key.includes("__"), "Invalid key.");
  return key;
}
const serial = keyedSerial();
// One same-client serializer per source Actor for offer idempotency. Cross-client safety does NOT
// come from this lock (it is in-memory per client): every invitation, inbox entry, reply and
// mirror is written as a single per-ID dotted key, so concurrent whole-map writes from different
// clients can never silently drop each other's entries. Mirrors the VSE outbox pattern in
// play-uses.mjs: read the union of dotted keys (re-read before write), merge, write, re-read to
// confirm, retry once on loss. No whole-map overwrite anywhere in this module.
const SOURCE_MUTEX = keyedSerial();

/* ------------------------------------------------------------- kind registry */

let registryGame = null;
const kinds = new Map();
const usedKinds = new Set();

function ensureRegistry() {
  const game = globalThis.game ?? null;
  if (registryGame === game) return;
  registryGame = game;
  kinds.clear();
  usedKinds.clear();
}

function normalizeChoices(value) {
  const fallback = [{ value: "accept", label: "Accept" }, { value: "decline", label: "Decline" }];
  if (value === undefined) return fallback;
  need(Array.isArray(value) && value.length > 0 && value.length <= 12, "Recipient action choices must be a non-empty list of at most 12 entries.");
  const seen = new Set();
  return value.map(entry => {
    need(plain(entry), "Each recipient action choice must be an object.");
    const choice = requireId(entry.value, "choice value");
    need(!seen.has(choice), `Duplicate recipient choice ${choice}.`);
    seen.add(choice);
    return { value: choice, label: requireString(entry.label ?? choice, "choice label", 120) };
  });
}

/**
 * Register one recipient action kind. Re-registering the same policy is a no-op; a
 * different policy for the same kind before it has served an offer conflicts loudly.
 */
export function registerVanguardRecipientActionKind(kind, policy) {
  ensureRegistry();
  const id = requireId(kind, "kind");
  need(plain(policy), "A recipient action policy must be an object.");
  need(typeof policy.derive === "function", `Recipient kind ${id} needs derive(source, context).`);
  need(typeof policy.validateTarget === "function", `Recipient kind ${id} needs validateTarget(context).`);
  need(typeof policy.validateRevert === "function", `Recipient kind ${id} needs validateRevert(context).`);
  normalizeChoices(policy.choices);
  if (kinds.has(id)) {
    if (kinds.get(id) === policy) return;
    if (!usedKinds.has(id)) throw new Error(`Recipient kind ${id} is already registered with a different policy.`);
    return;
  }
  kinds.set(id, policy);
}

function policyFor(kind) {
  ensureRegistry();
  const id = requireId(kind, "kind");
  const policy = kinds.get(id);
  need(policy, `Unknown Vanguard recipient kind: ${id}`);
  return policy;
}

/* ------------------------------------------------------------------- state */

/* Merge-safe per-ID dotted storage (VSE outbox pattern). Every entry is addressed by its own
 * dotted key, so one client's write can never replace another client's entries:
 *   flags.ak5e.vanguardRecipients.invitations.<invitationId>        (source offers + reply mirrors)
 *   flags.ak5e.vanguardRecipients.invitations.<id>.replies.<opId>   (per-response mirror entries)
 *   flags.ak5e.vanguardRecipientInbox.invitations.<invitationId>   (recipient-local inbox mirror)
 *   flags.ak5e.vanguardRecipientReplies.replies.<operationId>      (recipient-local responses)
 * Reads always take the union of legacy whole-map content and dotted entries (older receipts
 * written before this change keep working); writes never overwrite a whole map. */
function mapUnion(raw, mapName, altName) {
  const out = {};
  for (const map of [plain(raw) ? raw[mapName] : null, plain(raw) ? raw[altName] : null]) {
    if (!plain(map)) continue;
    for (const [key, value] of Object.entries(map)) {
      if (plain(value) && !Object.hasOwn(out, key)) out[key] = value;
    }
  }
  return out;
}
function invitationsOf(source) {
  return mapUnion(flag(source, STATE_FLAG), "invitations", "Inv");
}
function repliesOf(actor) {
  return mapUnion(flag(actor, REPLY_FLAG), "replies", "R");
}
function inboxOf(actor) {
  return mapUnion(flag(actor, INBOX_FLAG), "invitations", "Inv");
}
function mirrorRepliesOf(invitation) {
  return plain(invitation?.replies) ? invitation.replies : {};
}
function receiptsOf(source) {
  const ledger = flag(source, "vanguardUses")?.undo;
  return Array.isArray(ledger) ? ledger : [];
}

/** Re-read the union after a dotted write; retry the single-key write once when our entry is
 * missing (a concurrent whole-map replace from an older client overwrote it). Returns true
 * when the entry is present with our content. */
async function dottedPut(actor, flagKey, mapName, id, value, readBack) {
  need(!id.includes(".") && !id.includes("$") && !id.startsWith("-"), "Invalid storage key.");
  const path = `flags.ak5e.${flagKey}.${mapName}.${id}`;
  const same = candidate => candidate !== undefined && JSON.stringify(candidate) === JSON.stringify(value);
  await actor.update({ [path]: clone(value) });
  if (typeof readBack !== "function" || same(readBack())) return true;
  await actor.update({ [path]: clone(value) });
  return same(readBack());
}

async function writeInvitationEntry(source, invitation) {
  await dottedPut(source, STATE_FLAG, "invitations", invitation.id, invitation,
    () => invitationsOf(source)?.[invitation.id]);
}

/** Write one recipient reply by dotted key, evicting the oldest entries past MAX_REPLIES so the
 * map stays bounded without a whole-map overwrite. */
async function writeReplyEntry(recipient, reply) {
  const path = `flags.ak5e.${REPLY_FLAG}.replies.${reply.operationId}`;
  const update = { [path]: clone(reply) };
  const keys = Object.keys(repliesOf(recipient)).filter(key => key !== reply.operationId
    && repliesOf(recipient)[key]?.needsRefund !== true)
    .sort((a, b) => Number(repliesOf(recipient)[a]?.createdAt ?? 0) - Number(repliesOf(recipient)[b]?.createdAt ?? 0));
  const overflow = keys.length + 1 - MAX_REPLIES;
  for (let index = 0; index < overflow; index += 1) update[`flags.ak5e.${REPLY_FLAG}.replies.-=${keys[index]}`] = null;
  await recipient.update(update);
  const seen = repliesOf(recipient)?.[reply.operationId];
  if (seen === undefined || JSON.stringify(seen) !== JSON.stringify(reply)) {
    await recipient.update(update);
  }
}

async function writeInboxEntry(recipient, invitation) {
  await dottedPut(recipient, INBOX_FLAG, "invitations", invitation.id, invitation,
    () => inboxOf(recipient)?.[invitation.id]);
}

/** The single live-terminal winner among an invitation's mirrored replies: earliest recorded
 * response wins, ties break on the smaller operation id. Deterministic for every client, so two
 * concurrent distinct responses converge on one winner instead of spending two Reactions. */
function liveTerminalReplies(invitation) {
  return Object.values(mirrorRepliesOf(invitation)).filter(isLiveReply);
}
function isLiveReply(entry) {
  // "undone" covers ordinary undos and reconciled losers (marked with supersededBy below).
  return plain(entry) && (entry.status === "responded" || entry.status === "declined");
}
function winnerOf(invitation) {
  let winner = null;
  for (const entry of liveTerminalReplies(invitation)) {
    if (entry.needsRefund === true || plain(invitation.pendingRefunds?.[entry.operationId])) continue;
    if (!winner || Number(entry.createdAt ?? 0) < Number(winner.createdAt ?? 0)
      || (Number(entry.createdAt ?? 0) === Number(winner.createdAt ?? 0) && String(entry.operationId) < String(winner.operationId))) winner = entry;
  }
  return winner;
}

/* --------------------------------------- post-write reconciliation with refund */

/* The pre-spend guards in respondVanguardRecipientAction and the confirm re-read in mirrorReply
 * each see only what this client has synced: two clients answering the same invitation from stale
 * snapshots can both spend, both write and both read back only their own mirror, so both conclude
 * they won and neither refunds (the source mutex is per-client and cannot arbitrate). The repair is
 * eventual consistency on every later read: reconcileInvitation re-derives the deterministic winner
 * over the union of all dotted mirrors and refunds+retires every other live reply through the same
 * stable receipt the original spend used, so a repeat reconcile (or a repeat refund) is a no-op.
 * Before refunding, debt is written to the recipient reply and a separate per-ID invitation
 * marker. Either copy survives a failed source reply write and prevents promotion after winner
 * undo. Debt is cleared only after refund AND source retirement succeed; scans retry even when
 * no live winner remains. Pending local debt is never evicted by the reply-map size bound. */
async function freshScopeFor(actor) {
  try {
    const fresh = await globalThis.fromUuid?.(actor.uuid);
    if (fresh && typeof fresh.uuid === "string") return fresh;
  } catch { /* a stale scope still heals on the next read */ }
  return actor;
}

async function markLoserRefundState(sourceActor, invitationId, loser, winnerOperationId, settled) {
  if (!settled && loser.needsRefund === true && loser.pendingRefund === winnerOperationId) return;
  const path = `flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.replies.${loser.operationId}`;
  const next = { ...loser, needsRefund: !settled, pendingRefund: settled ? null : winnerOperationId,
    revision: Number(loser.revision ?? 1) + 1 };
  if (settled) Object.assign(next, {
    status: "undone", supersededBy: winnerOperationId, undoneAt: Date.now(),
    reaction: { ...(plain(loser.reaction) ? loser.reaction : {}), spent: false },
  });
  await sourceActor.update({ [path]: clone(next) });
}

/* Refund one reconciled loser exactly once via its stable receipt, then mirror the retired marker
 * into the recipient-local record so every client sees the same terminal reply. Best effort: an
 * unreachable recipient keeps its spend until its own client reads (and reconciles) again. */
async function refundAndRetireLoser(recipientUuid, loser, winnerOperationId) {
  const receiptId = loser?.reaction?.receiptId;
  const spent = loser?.reaction?.spent === true;
  if (spent && !receiptId) return "failed";
  let recipient = null;
  try {
    recipient = resolveActor(recipientUuid) ?? await globalThis.fromUuid?.(recipientUuid) ?? null;
  } catch { recipient = null; }
  if (!recipient || typeof recipient.update !== "function") return spent ? "unreachable" : "skipped";
  try {
    if (spent) {
      const refund = await refundReaction(recipient, { receipt: receiptId });
      if (refund?.ok !== true) return "failed";
    }
    const local = repliesOf(recipient)?.[loser.operationId];
    if (local && isLiveReply(local)) {
      await writeReplyEntry(recipient, { ...local, status: "undone", supersededBy: winnerOperationId,
        needsRefund: true, pendingRefund: winnerOperationId,
        undoneAt: Date.now(), revision: Number(local.revision ?? 1) + 1,
        reaction: { ...(plain(local.reaction) ? local.reaction : {}), spent: false } });
    }
  } catch { return "failed"; } // Stable refund receipts make a retry after a failed local write safe.
  return spent ? "refunded" : "skipped";
}

async function syncTerminalToWinner(sourceActor, invitationId, invitation, winner) {
  if (!winner || (invitation.status === winner.status && (invitation.choice ?? null) === (winner.choice ?? null))) return false;
  await sourceActor.update({
    [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.status`]: winner.status,
    [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.choice`]: winner.choice ?? null,
    [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.revision`]: Number(invitation.revision ?? 0) + 1,
  });
  return true;
}

/* Locked core: the caller holds SOURCE_MUTEX(sourceActor) (keyedSerial is not reentrant, so this
 * never acquires the lock itself). Re-reads the union, retires every live non-winner and heals a
 * drifted terminal. Idempotent and same-ID safe: a settled invitation performs at most one
 * terminal write, and a re-run over retired losers changes nothing. */
async function reconcileLocked(sourceActor, invitationId) {
  const scope = await freshScopeFor(sourceActor);
  const stored = invitationsOf(scope)?.[invitationId] ?? invitationsOf(sourceActor)?.[invitationId] ?? null;
  if (!plain(stored)) return { status: "missing", winner: null, losers: [] };
  const invitation = clone(stored);
  let recipient = resolveActor(invitation.recipientActorUuid);
  try { recipient = recipient ? await freshScopeFor(recipient) : await globalThis.fromUuid?.(invitation.recipientActorUuid); }
  catch { /* source debt remains sufficient when the recipient is unreachable */ }
  // A failed source mirror write must not hide locally durable debt from winner selection.
  const debts = { ...(plain(invitation.pendingRefunds) ? invitation.pendingRefunds : {}) };
  for (const local of Object.values(repliesOf(recipient))) {
    if (local.invitationId === invitationId && local.needsRefund === true) {
      debts[local.operationId] = { winnerOperationId: local.pendingRefund ?? null };
    }
  }
  invitation.pendingRefunds = debts;
  const winner = winnerOf(invitation);
  // Clone up front: the dotted writes below merge into the stored mirrors in place, so a live
  // reference would observe its own retirement (spent:false) before the refund runs.
  const losers = Object.values(mirrorRepliesOf(invitation))
    .filter(entry => plain(entry) && (entry.needsRefund === true || plain(debts[entry.operationId])
      || (isLiveReply(entry) && winner && entry.operationId !== winner.operationId)))
    .sort((a, b) => String(a.operationId).localeCompare(String(b.operationId)))
    .map(entry => clone(entry));
  let pendingRefund = false;
  for (const loser of losers) {
    const winnerOperationId = debts[loser.operationId]?.winnerOperationId ?? loser.pendingRefund ?? winner?.operationId ?? null;
    const debtPath = `flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.pendingRefunds.${loser.operationId}`;
    // Write-ahead debt has independent source and recipient copies: a failure writing the
    // source reply cannot turn a previously losing spend into a new winning response.
    let durable = loser.needsRefund === true || plain(debts[loser.operationId]);
    try {
      if (recipient && typeof recipient.update === "function") {
        const local = repliesOf(recipient)?.[loser.operationId] ?? loser;
        if (local.needsRefund !== true) await writeReplyEntry(recipient, { ...local,
          needsRefund: true, pendingRefund: winnerOperationId, revision: Number(local.revision ?? 1) + 1 });
        durable = true;
      }
    } catch { /* the independent invitation debt can still preserve the obligation */ }
    try {
      await sourceActor.update({ [debtPath]: { winnerOperationId } });
      durable = true;
    } catch { /* the recipient-local debt still blocks promotion on the next reconcile */ }
    if (!durable) { pendingRefund = true; continue; }
    try { await markLoserRefundState(sourceActor, invitationId, loser, winnerOperationId, false); }
    catch { /* debt is already durable outside this mirror */ }
    const refund = await refundAndRetireLoser(invitation.recipientActorUuid ?? loser.recipientActorUuid, loser, winnerOperationId);
    const settled = refund === "refunded" || refund === "skipped";
    if (!settled) { pendingRefund = true; continue; }
    try {
      await markLoserRefundState(sourceActor, invitationId, loser, winnerOperationId, true);
      await sourceActor.update({ [debtPath]: null });
      const recipientScope = recipient ? await freshScopeFor(recipient) : null;
      const local = repliesOf(recipientScope)?.[loser.operationId];
      if (local?.needsRefund === true) await writeReplyEntry(recipientScope, { ...local,
        needsRefund: false, pendingRefund: null, revision: Number(local.revision ?? 1) + 1 });
    } catch { pendingRefund = true; } // Keep debt until refund and source retirement both persist.
  }
  let healed = false;
  try {
    healed = await syncTerminalToWinner(sourceActor, invitationId, invitation, winner);
  } catch { /* a lost terminal write heals on the next read */ }
  if (pendingRefund) return { status: "pendingRefund", winner, losers: losers.map(entry => entry.operationId) };
  if (losers.length) return { status: "reconciled", winner, losers: losers.map(entry => entry.operationId) };
  if (!winner) return { status: "settled", winner: null, losers: [] };
  return { status: healed ? "healed" : "settled", winner, losers: [] };
}

/** Reconcile one invitation from any later read: every live reply but the deterministic winner is
 * retired and refunded, and the terminal state follows the winner. Safe to call on any client at
 * any time; concurrent calls converge because every write is a per-ID dotted key and refunds use
 * stable receipts. */
export async function reconcileVanguardRecipientInvitation(sourceActor, invitationId) {
  need(sourceActor && typeof sourceActor === "object" && typeof sourceActor.uuid === "string", "A source Actor is required.");
  const id = requireString(invitationId, "invitationId", 160);
  return SOURCE_MUTEX(sourceActor, () => reconcileLocked(sourceActor, id));
}

/* --------------------------------------------------------- canonical output */

function canonicalInvitation(source, invitation) {
  return freeze({
    id: invitation.id,
    kind: invitation.kind,
    key: invitation.key,
    useId: invitation.useId,
    sourceActorUuid: invitation.sourceActorUuid,
    sourceActorName: invitation.sourceActorName ?? null,
    recipientActorUuid: invitation.recipientActorUuid,
    recipientActorName: invitation.recipientActorName ?? null,
    status: invitation.status,
    choice: invitation.choice ?? null,
    createdAt: invitation.createdAt,
    epoch: invitation.epoch,
    revision: invitation.revision,
    action: {
      name: invitation.action.name,
      label: invitation.action.label ?? invitation.action.name,
      reaction: invitation.action.reaction === true,
      tags: [...(invitation.action.tags ?? [])],
      choices: (invitation.action.choices ?? []).map(entry => ({ value: entry.value, label: entry.label })),
    },
    parent: { receiptId: invitation.useId, command: invitation.parent.command ?? null },
    warnings: [...(invitation.warnings ?? [])],
  });
}

function canonicalReply(reply) {
  return freeze({
    operationId: reply.operationId,
    id: reply.invitationId,
    kind: reply.kind,
    key: reply.key,
    useId: reply.useId,
    sourceActorUuid: reply.sourceActorUuid,
    recipientActorUuid: reply.recipientActorUuid,
    choice: reply.choice,
    status: reply.status,
    confirmed: reply.confirmed === true,
    reaction: {
      required: reply.reaction.required === true,
      spent: reply.reaction.spent === true,
      pool: reply.reaction.pool ?? null,
      shortfall: reply.reaction.shortfall === true,
      receiptId: reply.reaction.receiptId ?? null,
    },
    warnings: [...(reply.warnings ?? [])],
    createdAt: reply.createdAt,
    epoch: reply.epoch,
    updatedAt: reply.updatedAt ?? null,
    mirror: reply.mirror ?? null,
    fingerprint: reply.fingerprint,
  });
}

function invitationIdFor(useId, kind, key, recipientActorUuid) {
  return opaqueKey(`${useId}:${kind}:${key}:${recipientActorUuid}`);
}

function replyFingerprint({ sourceActorUuid, useId, key, choice }) {
  return opaqueKey(`reply:${sourceActorUuid}:${useId}:${key}:${choice}`);
}

/* -------------------------------------------------------------------- offer */

function authorizedOfferer(source) {
  const user = globalThis.game?.user;
  if (!source || !user) return false;
  if (user.isGM) return true;
  if (source.isOwner === true) return true;
  if (typeof source.testUserPermission === "function") return source.testUserPermission(user, "OWNER") === true;
  return false;
}

function resolveActor(uuid) {
  const sync = globalThis.fromUuidSync?.(uuid);
  if (sync) return sync;
  return null;
}

/**
 * Deterministic, parent-bound offer included in the source confirmation. Validates the
 * persisted receipt and the registered policy BEFORE any write; no recipient Reaction is
 * spent and no dice are rolled here.
 */
export async function offerVanguardRecipientAction(sourceActor, { useId, key, recipientActorUuid, kind } = {}) {
  need(sourceActor && typeof sourceActor === "object" && typeof sourceActor.uuid === "string", "A source Actor is required.");
  need(authorizedOfferer(sourceActor), "Only the source Actor's owner or the GM may offer a recipient action.");
  const id = requireId(useId, "useId", OPERATION_RE);
  const cleanKey = requireKey(key);
  const recipientUuid = requireString(recipientActorUuid, "recipientActorUuid", 240);
  need(recipientUuid !== sourceActor.uuid, "A recipient action must name another Actor as the recipient.");
  const policy = policyFor(kind);
  const kindId = requireId(kind, "kind");
  usedKinds.add(kindId);

  const receipt = receiptsOf(sourceActor).find(entry => entry?.id === id) ?? null;
  need(receipt, `No recorded Vanguard use ${id} on ${sourceActor.name ?? sourceActor.uuid}.`);
  need(receipt.status !== "undone", `Vanguard use ${id} was already undone; a new attempt needs a new use.`);

  const derived = await Promise.resolve(policy.derive(sourceActor, {
    receipt: clone(receipt), kind: kindId, key: cleanKey, recipientActorUuid: recipientUuid,
  }));
  need(plain(derived) && plain(derived.action), `Recipient kind ${kindId} produced no legal action for use ${id}.`);
  const actionName = requireId(derived.action.name, "action name");
  const reaction = derived.action.reaction === true;
  const tags = derived.action.tags ?? [`kind:${kindId}`];
  need(Array.isArray(tags) && tags.length <= 12 && tags.every(tag => typeof tag === "string" && tag.trim().length > 0 && tag.length <= 80), "Recipient action tags must be short strings.");
  const choices = normalizeChoices(derived.action.choices ?? policy.choices);
  const warnings = Array.isArray(derived.warnings) ? derived.warnings.filter(text => typeof text === "string" && text.length <= 400) : [];

  const recipient = resolveActor(recipientUuid);
  if (recipient) need(recipient.documentName === undefined || recipient.documentName === "Actor", "The recipient is not an Actor.");
  const invitationId = invitationIdFor(id, kindId, cleanKey, recipientUuid);
  const fingerprint = opaqueKey(`${id}:${kindId}:${cleanKey}:${recipientUuid}:${actionName}:${reaction}`);

  // The union is re-read inside the lock, immediately before the write. The write itself is one
  // per-ID dotted key, so a concurrent offer from another client (different id) merges instead
  // of being overwritten; the confirm re-read retries once when our entry is missing.
  const { invitation, created } = await SOURCE_MUTEX(sourceActor, async () => {
    const existing = invitationsOf(sourceActor)?.[invitationId] ?? null;
    if (existing) {
      need(existing.fingerprint === fingerprint, "That recipient offer already exists with different choices; start a new use with a new ID.");
      return { invitation: existing, created: false };
    }

    const next = {
      id: invitationId,
      version: VERSION,
      fingerprint,
      kind: kindId,
      key: cleanKey,
      useId: id,
      sourceActorUuid: sourceActor.uuid,
      sourceActorName: sourceActor.name ?? null,
      recipientActorUuid: recipientUuid,
      recipientActorName: recipient?.name ?? null,
      status: "offered",
      createdAt: Date.now(),
      epoch: currentEpoch(),
      revision: 1,
      action: { name: actionName, label: derived.action.label ?? actionName, reaction, tags: [...tags], choices },
      parent: { receiptId: id, command: receipt.command ?? null },
      warnings,
    };
    await writeInvitationEntry(sourceActor, next);
    return { invitation: next, created: true };
  });

  // Optional local mirror so the recipient's own client sees the inbox without scanning.
  // A failure here is a convenience gap, never a lost offer (the source record is durable).
  // Deliberately outside the source lock: never hold two Actor locks at once.
  if (created && recipient && (recipient.isOwner === true || globalThis.game?.user?.isGM) && typeof recipient.update === "function") {
    try {
      if (!Object.hasOwn(inboxOf(recipient), invitationId)) {
        await writeInboxEntry(recipient, { ...invitation, sourceActorUuid: sourceActor.uuid });
      }
    } catch { /* projection is reconstructed from the source record */ }
  }
  return canonicalInvitation(sourceActor, invitation);
}

/* ----------------------------------------------------------------- response */

function authorizedResponder(recipient) {
  return authorizedOfferer(recipient);
}

function inviteContext(invitation, policy) {
  return {
    invitation: clone(invitation),
    action: clone(invitation.action),
    choice: invitation.choice ?? null,
  };
}

async function relayReply(sourceActor, invitation, reply) {
  const create = globalThis.ChatMessage?.implementation?.create;
  if (typeof create !== "function") return false;
  try {
    await create({
      content: `<p><strong>Vanguard recipient response</strong> — ${String(reply.choice)} recorded for use <code>${String(reply.useId)}</code>; the source owner or GM must merge it into the source invitation.</p>`,
      flags: { ak5e: { [RELAY_FLAG]: clone(reply) } },
    });
    return true;
  } catch { return false; }
}

/* Merge one response mirror into the source invitation without a whole-map overwrite. The reply
 * itself is a per-ID dotted key (concurrent distinct responses merge instead of erasing each
 * other); the invitation status/choice then follows the deterministic winner, so two racing
 * distinct responses converge on one live response instead of spending two Reactions. Returns
 * "merged" (ours is live), "superseded" (a strictly earlier live response already owns the
 * invitation), "missing" (no such invitation) or the relay fallback. A stale confirm read can
 * still crown two winners at once; the reconcile pass (and every later read) retires the extra
 * live replies with a refund, so the double win heals on the next read by anyone. */
async function mirrorReply(sourceActor, invitationId, reply) {
  return SOURCE_MUTEX(sourceActor, async () => {
    const invitation = invitationsOf(sourceActor)?.[invitationId] ?? null;
    if (!invitation) return "missing";
    try {
      const replyPath = `flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.replies.${reply.operationId}`;
      await sourceActor.update({ [replyPath]: clone(reply) });
      // Confirm against a fresh union read (async resolution bypasses any stale local
      // snapshot): a concurrent whole-map replace from an older client can drop a dotted
      // key, so merge it back once before deriving the winner.
      const scope = await freshScopeFor(sourceActor);
      let current = invitationsOf(scope)?.[invitationId] ?? null;
      if (!current || !Object.hasOwn(mirrorRepliesOf(current), reply.operationId)) {
        await sourceActor.update({ [replyPath]: clone(reply) });
        const retryScope = await freshScopeFor(sourceActor);
        current = invitationsOf(retryScope)?.[invitationId] ?? current;
      }
      if (!current) return "missing";
      // Our own write above is part of the union, so the winner is derived over every live
      // terminal reply including ours; an undo simply drops out of the live set. Losers are
      // retired with a stable-receipt refund here, and again on every later read.
      const outcome = await reconcileLocked(sourceActor, invitationId);
      if (outcome.status === "missing") return "missing";
      const winner = outcome.winner ?? null;
      if (reply.status === "undone" && !winner) {
        await sourceActor.update({
          [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.status`]: "undone",
          [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.choice`]: (current.choice ?? null),
          [`flags.ak5e.${STATE_FLAG}.invitations.${invitationId}.revision`]: Number(current.revision ?? 0) + 1,
        });
        return "merged";
      }
      const mineLive = reply.status === "responded" || reply.status === "declined";
      if (mineLive && winner && winner.operationId !== reply.operationId) return `superseded:${winner.status}`;
      return "merged";
    } catch {
      const relayed = await relayReply(sourceActor, invitation, reply);
      return relayed ? "relayed" : "pending";
    }
  });
}

/**
 * Owner-confirmed recipient response. One Reaction charge per response (never per step),
 * stable operation id, decline consumes nothing, exhaustion warns with a public override.
 */
export async function respondVanguardRecipientAction(recipientActor, {
  sourceActorUuid, useId, key, choice, operationId, confirmed, overrideWarnings = [],
} = {}) {
  need(recipientActor && typeof recipientActor === "object" && typeof recipientActor.uuid === "string", "A recipient Actor is required.");
  need(authorizedResponder(recipientActor), "Only the recipient Actor's owner or the GM may respond.");
  need(confirmed === true, "Confirm this recipient response before it is recorded.");
  const sourceUuid = requireString(sourceActorUuid, "sourceActorUuid", 240);
  const id = requireId(useId, "useId", OPERATION_RE);
  const cleanKey = requireKey(key);
  const operation = requireId(operationId, "operationId", OPERATION_RE);
  need(Array.isArray(overrideWarnings) && overrideWarnings.every(entry => typeof entry === "string" && entry.length <= 80), "Warnings to override must be short strings.");
  const choiceId = requireId(choice, "choice");

  const source = resolveActor(sourceUuid);
  need(source, "The source Actor is not available on this client.");

  return serial(recipientActor, async () => {
    const invitations = invitationsOf(source);
    // Resolve the invitation by its stable tuple, not by a caller-supplied kind.
    const matches = Object.values(invitations).filter(entry => plain(entry)
      && entry.useId === id && entry.key === cleanKey && entry.recipientActorUuid === recipientActor.uuid);
    need(matches.length === 1, matches.length ? "That recipient offer key is ambiguous; reject the stale offer and re-offer." : "No recipient offer matches this use, key and recipient.");
    const invitation = matches[0];
    // A stale offer whose source use was undone can never be answered.
    const sourceReceipt = receiptsOf(source).find(entry => entry?.id === id) ?? null;
    need(sourceReceipt && sourceReceipt.status !== "undone", "The source use is no longer active; ask the source owner for a fresh offer.");
    // Heal a both-win left by racing clients before the guards below read: if two responses
    // are live, the loser is retired+refunded here, so the terminal and sibling guards see one
    // winner. Best effort: a reconcile failure never blocks a legitimate response.
    try {
      if (source.uuid !== recipientActor.uuid) await reconcileVanguardRecipientInvitation(source, invitation.id);
    } catch { /* the guards below still refuse genuinely terminal invitations */ }
    const policy = policyFor(invitation.kind);
    const offeredChoices = invitation.action.choices.map(entry => entry.value);
    need(offeredChoices.includes(choiceId), "Choose one of the offered recipient responses.");

    const fingerprint = replyFingerprint({ sourceActorUuid: sourceUuid, useId: id, key: cleanKey, choice: choiceId });
    // Same-ID replay is preserved: the stable operation id returns the recorded reply untouched.
    const early = repliesOf(recipientActor)?.[operation] ?? null;
    if (early) {
      need(early.fingerprint === fingerprint, "That response ID was already used with a different choice; start a new response.");
      return canonicalReply(early);
    }

    // One invitation takes exactly one response. Same-ID replay returned above; any other ID is
    // refused once the invitation is terminal, and also while a live local reply exists (the
    // relay path leaves the source status untouched, so the recipient record is checked too).
    // Both the invitation and the local replies are re-read here, immediately before any spend,
    // so a response mirrored by another client since this call started still refuses cleanly.
    const freshInvitation = invitationsOf(source)?.[invitation.id] ?? invitation;
    const replies = clone(repliesOf(recipientActor)) ?? {};
    const existing = Object.hasOwn(replies, operation) ? replies[operation] : null;
    if (existing) {
      need(existing.fingerprint === fingerprint, "That response ID was already used with a different choice; start a new response.");
      return canonicalReply(existing);
    }
    need(freshInvitation.status !== "responded" && freshInvitation.status !== "declined",
      `That recipient offer was already ${freshInvitation.status}; undo that response before answering again.`);
    const sibling = Object.values(replies).find(entry => plain(entry)
      && entry.invitationId === invitation.id && entry.operationId !== operation && entry.status !== "undone");
    need(!sibling, "This recipient offer already has a response; undo it before answering again.");

    const ctx = { ...inviteContext(invitation, policy), recipient: recipientActor, sourceActorUuid: sourceUuid, operationId: operation };
    const decline = choiceId === "decline";
    let valid = false;
    if (!decline) {
      if (policy.validateTarget(ctx) === false) throw new Error("This response is not legal for the recorded source use.");
      valid = true;
    }
    if (decline) {
      // Declining consumes nothing and never enters the reaction budget.
    }

    const warnings = [];
    const reaction = { required: invitation.action.reaction === true && valid, spent: false, pool: null, shortfall: false, receiptId: null };
    if (reaction.required) {
      const available = getReactions(recipientActor)?.available ?? 0;
      if (available < 1) warnings.push({ id: "reaction", text: `${recipientActor.name ?? "This creature"} has no Reaction remaining for this response.` });
      requireOverrides(warnings, overrideWarnings);
      if (!warnings.length) {
        const receiptId = `vanguardRecipient_${operation}`;
        const spent = await spendReaction(recipientActor, {
          triggerId: `${operation}:response`, tags: invitation.action.tags, receipt: receiptId, perTrigger: true,
        });
        if (spent?.ok) { reaction.spent = true; reaction.pool = spent.pool ?? null; reaction.receiptId = receiptId; }
        else warnings.push({ id: "reaction", text: `No Reaction in the source-restricted budget (${spent?.reason ?? "exhausted"}).` });
      }
      if (warnings.length) {
        requireOverrides(warnings, overrideWarnings);
        reaction.shortfall = true;
      }
    }

    const reply = {
      operationId: operation,
      invitationId: invitation.id,
      kind: invitation.kind,
      key: cleanKey,
      useId: id,
      sourceActorUuid: sourceUuid,
      recipientActorUuid: recipientActor.uuid,
      choice: choiceId,
      status: decline ? "declined" : "responded",
      confirmed: true,
      reaction,
      warnings: warnings.map(entry => entry.text ?? String(entry)),
      createdAt: Date.now(),
      epoch: currentEpoch(),
      fingerprint,
      revision: 1,
    };
    // Per-ID dotted write: concurrent distinct responses merge instead of overwriting each other.
    await writeReplyEntry(recipientActor, reply);

    if (source.uuid !== recipientActor.uuid) {
      const mirror = await mirrorReply(source, invitation.id, reply);
      if (typeof mirror === "string" && mirror.startsWith("superseded")) {
        // Reconciliation owns refund+retirement. Preserve its local result instead of
        // claiming the spend is gone after a failed refund; the live source marker retries.
        const wonStatus = mirror.includes(":") ? mirror.slice(mirror.indexOf(":") + 1) : "responded";
        const reconciled = repliesOf(recipientActor)?.[operation] ?? reply;
        await writeReplyEntry(recipientActor, { ...reconciled, mirror });
        need(false, `That recipient offer was already ${wonStatus}; undo that response before answering again.`);
      }
      reply.mirror = mirror;
      // Preserve concurrent debt/retirement: another client may have marked this reply
      // loser with needsRefund while our mirror was in flight. Re-read from a fresh
      // cross-client scope (not the stale local snapshot) and merge. If no fresh scope
      // can be obtained, defer the write — a stale write could overwrite local-only debt.
      let freshRecipient = null;
      try {
        freshRecipient = await globalThis.fromUuid?.(recipientActor.uuid) ?? null;
      } catch { freshRecipient = null; }
      if (!freshRecipient || typeof freshRecipient.uuid !== "string") {
        try {
          if (source.uuid !== recipientActor.uuid) await reconcileVanguardRecipientInvitation(source, invitation.id);
        } catch { /* healing continues on the next read */ }
        return canonicalReply(reply);
      }
      const freshDebt = repliesOf(freshRecipient)?.[reply.operationId];
      const mergedReply = { ...reply };
      if (freshDebt?.needsRefund === true) {
        mergedReply.needsRefund = true;
        mergedReply.pendingRefund = freshDebt.pendingRefund ?? mergedReply.pendingRefund ?? null;
      }
      if (freshDebt?.status === "undone") {
        mergedReply.status = "undone";
        if (freshDebt.supersededBy !== undefined) mergedReply.supersededBy = freshDebt.supersededBy;
      }
      if (freshDebt?.revision !== undefined) {
        mergedReply.revision = Math.max(Number(freshDebt.revision) || 0, Number(mergedReply.revision) || 0);
      }
      // Keep the merged/pending marker local too, so a reload does not claim a merge that did not happen.
      await writeReplyEntry(freshRecipient, mergedReply);
      // Confirm the debt survived a concurrent whole-entry write that landed after our
      // fresh read: re-read fresh, and rewrite once merged if our debt was overwritten.
      try {
        const confirmScope = await globalThis.fromUuid?.(recipientActor.uuid) ?? null;
        const confirmed = confirmScope ? repliesOf(confirmScope)?.[reply.operationId] : null;
        const missing = !confirmed;
        const debtLost = mergedReply.needsRefund === true && confirmed?.needsRefund !== true;
        const retireLost = mergedReply.status === "undone" && confirmed?.status !== "undone";
        if (confirmScope && (missing || debtLost || retireLost)) {
          const healed = { ...mergedReply };
          if (confirmed?.needsRefund === true && healed.needsRefund !== true) {
            healed.needsRefund = true;
            healed.pendingRefund = confirmed.pendingRefund ?? healed.pendingRefund ?? null;
          }
          if (confirmed?.status === "undone") {
            healed.status = "undone";
            if (confirmed.supersededBy !== undefined) healed.supersededBy = confirmed.supersededBy;
          }
          healed.revision = Math.max(Number(confirmed?.revision) || 0, Number(healed.revision) || 0);
          await writeReplyEntry(confirmScope, healed);
        }
      } catch { /* next read heals */ }
    }
    // One last best-effort pass: a peer mirror that landed after our confirm read would leave
    // two live responses behind; this read retires the loser with a refund instead. The reply
    // above is durable either way, so a failure here heals on the next read.
    try {
      if (source.uuid !== recipientActor.uuid) await reconcileVanguardRecipientInvitation(source, invitation.id);
    } catch { /* healing continues on the next read */ }
    return canonicalReply(reply);
  });
}

/* ------------------------------------------------------------------ reading */

/**
 * Restart-reconstructable recipient inbox: local mirror unioned with a read-only scan of
 * the source records. Later duplicates by id are ignored; ordering is stable.
 */
export function getVanguardRecipientActions(actor) {
  need(actor && typeof actor === "object" && typeof actor.uuid === "string", "A recipient Actor is required.");
  const seen = new Map();
  // The source record is authoritative; the local inbox mirror only fills gaps.
  const actors = Array.from(globalThis.game?.actors?.values?.() ?? globalThis.game?.actors ?? []);
  for (const source of actors) {
    if (!source || typeof source.uuid !== "string") continue;
    for (const entry of Object.values(invitationsOf(source))) {
      if (!plain(entry) || typeof entry.id !== "string") continue;
      // Every read heals: a both-win that stale clients left behind is reconciled (loser
      // retired+refunded) the next time anyone scans the source records, recipient or third
      // party alike. Fire-and-forget: the listing itself never waits on, or fails from, the
      // healing write; a settled invitation performs no write at all.
      if (typeof source.update === "function" && Object.keys(mirrorRepliesOf(entry)).length > 0) {
        void reconcileVanguardRecipientInvitation(source, entry.id).catch(() => {});
      }
      if (entry.recipientActorUuid !== actor.uuid) continue;
      seen.set(entry.id, { ...entry, sourceActorUuid: entry.sourceActorUuid ?? source.uuid });
    }
  }
  for (const entry of Object.values(inboxOf(actor))) {
    if (plain(entry) && entry.recipientActorUuid === actor.uuid && !seen.has(entry.id)) seen.set(entry.id, entry);
  }
  return freeze([...seen.values()]
    .filter(entry => entry.status === "offered")
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))
    .map(entry => canonicalInvitation({ uuid: entry.sourceActorUuid }, entry)));
}

function replyReceiptId(operationId) {
  return `vanguardRecipient_${requireId(operationId, "operationId", OPERATION_RE)}`;
}

/**
 * Undo one recorded response: refunds the single Reaction purchase once (stable receipt),
 * reverses the validated target through the huge same policy, and mirrors the new status.
 */
export async function undoVanguardRecipientAction(recipientActor, { operationId } = {}) {
  need(recipientActor && typeof recipientActor === "object", "A recipient Actor is required.");
  need(authorizedResponder(recipientActor), "Only the recipient Actor's owner or the GM may undo.");
  const operation = requireId(operationId, "operationId", OPERATION_RE);
  return serial(recipientActor, async () => {
    const replies = clone(repliesOf(recipientActor)) ?? {};
    const reply = Object.hasOwn(replies, operation) ? replies[operation] : null;
    need(reply, "No recorded recipient response matches that ID.");
    if (reply.status === "undone") return canonicalReply(reply);
    const source = resolveActor(reply.sourceActorUuid);
    const policy = policyFor(reply.kind);
    if (reply.choice !== "decline") {
      const ctx = { invitation: { ...reply, action: { name: reply.kind, reaction: reply.reaction?.required === true, tags: [] } },
        reply: clone(reply), recipient: recipientActor, sourceActorUuid: reply.sourceActorUuid, operationId: operation };
      if (policy.validateRevert(ctx) === false) throw new Error("The recorded response can no longer be reverted.");
    }
    if (reply.reaction?.receiptId) {
      const refund = await refundReaction(recipientActor, { receipt: reply.reaction.receiptId });
      need(refund?.ok || refund?.reason === "nothingSpent", "The Reaction could not be restored yet; retry this undo.");
    }
    const next = { ...reply, status: "undone", undoneAt: Date.now(), revision: Number(reply.revision ?? 1) + 1,
      reaction: { ...reply.reaction, spent: false } };
    // Per-ID dotted write: an undo never replaces the whole reply map. After this the
    // invitation is undone, so the terminal and sibling guards allow a fresh re-response.
    await writeReplyEntry(recipientActor, next);
    if (source && source.uuid !== recipientActor.uuid) await mirrorReply(source, reply.invitationId, next);
    return canonicalReply(next);
  });
}

/* -------------------------------------------------------------------- hooks */

let hooksGame = null, hooksInstalled = false;

/** Merge relayed replies on the elected GM; idempotent per game. Call from the sheet hooks. */
export function registerVanguardRecipientHooks() {
  const game = globalThis.game ?? null;
  if (hooksGame === game && hooksInstalled) return;
  hooksGame = game;
  hooksInstalled = true;
  if (typeof globalThis.Hooks?.on !== "function") return;
  Hooks.on("createChatMessage", message => {
    if (!(globalThis.game?.user?.isGM && globalThis.game.users?.activeGM?.id === globalThis.game.user.id)) return;
    const payload = message?.flags?.ak5e?.[RELAY_FLAG] ?? message?.getFlag?.("ak5e", RELAY_FLAG);
    if (!plain(payload) || typeof payload.sourceActorUuid !== "string") return;
    const source = resolveActor(payload.sourceActorUuid);
    if (!source) return;
    void (async () => {
      try {
        await SOURCE_MUTEX(source, async () => {
          const invitation = invitationsOf(source)?.[payload.invitationId] ?? null;
          if (!invitation || Number(invitation.revision) > Number(payload.revision ?? 0)) return;
          // Validate the relayed payload against the registered policy before merging: an
          // unknown kind or a choice outside the offer is refused, never merged.
          let policy = null;
          try { policy = policyFor(payload.kind); } catch { return; }
          const offered = (invitation.action?.choices ?? normalizeChoices(policy.choices)).map(entry => entry.value);
          if (!offered.includes(payload.choice)) return;
          // Merge the single reply by dotted key (never a whole-map overwrite), then reconcile:
          // the deterministic winner owns the terminal state and every other live reply is
          // retired (refunds are best effort here; the recipient's own client retries on read).
          await source.update({
            [`flags.ak5e.${STATE_FLAG}.invitations.${payload.invitationId}.replies.${payload.operationId}`]: clone(payload),
          });
          await reconcileLocked(source, payload.invitationId);
        });
      } catch { /* the durable local reply is the source of truth; retry on the next relay */ }
    })();
  });
}

/** Test/consumer access to the canonical policy registry count (no raw policy leak). */
export function vanguardRecipientActionKinds() {
  ensureRegistry();
  return freeze([...kinds.keys()]);
}

export { isPlayWarnings };
