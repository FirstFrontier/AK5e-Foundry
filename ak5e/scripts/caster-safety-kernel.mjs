/**
 * Caster safety kernel (CS / R3-R4).
 *
 * One durable engine behind the four Caster safety calls: reserve an intent, publish the receipt
 * that settles it, read receipts back, and heal whatever a crash, a reload or a reconnect left
 * behind. The module owns no Caster resource or effect semantics of its own; it only gates and
 * records the writes the caller already planned.
 *
 * Deliberately absent:
 * - No GM-presence gate, no election, no lease and no exclusive lock. An owned, unshared Caster
 *   action is reachable without an elected GM, and a flag lease never fences a client that never
 *   observed the document.
 * - No crypto and no anti-cheat expansion. Integrity is a deterministic payload hash over the
 *   canonical claim and its planned writes.
 *
 * Sync channel: the durable state is ONE world-scoped flag document per Actor
 * (`flags.ak5e.<flag>`), written through `Actor#update`. `Actor#update` resolves with the document
 * the server actually holds, so every admission is re-inspected after its own commit. A private
 * store that never converges with that document is outside this contract.
 *
 * Admission prefix H (R4):
 * - H is the acknowledged serialized admission counter (`state.seq`), never the maximum observed
 *   sequence. Every slot 1..H must be accounted for by a durable, indexed record: a reservation or
 *   a terminal record (superseded/cancelled/settled). A missing slot, a duplicate sequence, an
 *   unindexed allocation, unreadable evidence, an allocation above the acknowledged counter or an
 *   unclosed lower live allocation elsewhere in the World leaves the claim `pending-coordination`
 *   with share 0, no refund and no dependent effect.
 *
 * Authoritative anchor:
 * - Within one canonical scope (world + event + command + target set) the anchor is the
 *   reservation with the MINIMUM (seq, claimId) tuple, never the first publication and never the
 *   client that wrote last. Every other live reservation in that scope is terminal `superseded`
 *   with share 0, and a sealed settlement can never be replaced by a stale authority.
 *
 * Crash policy: before intent nothing changed; a persisted reservation resumes with the same ID and
 * anchor; a gap between effect and publication recovers only from an atomic outbox stub whose
 * before/after values still prove the contribution; ambiguity stays pending and is never blindly
 * re-applied. A failed public card is presentation-only repair: never a respend and never a reroll.
 *
 * Registration is explicit: importing this module registers nothing. `registerCasterSafety` binds
 * the kernel's adapter to a target exactly once and is inert on every later call.
 */
import { flag, need, opaqueKey, keyedSerial } from "./operation-kernel.mjs";

export const PENDING_COORDINATION = "pending-coordination";
export const RESERVED = "reserved";
export const PREPARED = "prepared";
export const SETTLED = "settled";
export const CONFLICT = "conflict";
export const SUPERSEDED = "superseded";
export const UNDONE = "undone";
export const CANCELLED = "cancelled";

export const CASTER_SAFETY_STATES = Object.freeze({
  PENDING_COORDINATION, RESERVED, PREPARED, SETTLED, CONFLICT, SUPERSEDED, UNDONE, CANCELLED
});

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const UPDATE_KEY = /^flags\.ak5e\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;
const LIVE = new Set([RESERVED, PREPARED]);
const ANCHOR = new Set([RESERVED, PREPARED, SETTLED]);
const TERMINAL = new Set([SUPERSEDED, CANCELLED, UNDONE]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const clone = value => structuredClone(value);
const deletePath = path => { const parts = path.split("."), leaf = parts.pop(); return `${parts.join(".")}.-=${leaf}`; };
const idOf = (value, label) => { need(typeof value === "string" && ID.test(value), `${label} must be a stable identifier.`); return value; };
const getPath = (root, path) => path.split(".").reduce((value, key) => value?.[key], root);
const readWhole = value => (Number.isInteger(value) && value >= 0 ? value : null);

/** JSON-safe value check shared by readings, overrides and planned writes. */
function safeValue(value, where, depth = 0) {
  need(depth <= 6, `${where} is nested too deeply.`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") { need(Number.isFinite(value), `${where} must be a finite number.`); return value; }
  need(typeof value === "object", `${where} must be JSON data.`);
  if (Array.isArray(value)) return value.map((entry, index) => safeValue(entry, `${where}[${index}]`, depth + 1));
  need(isObject(value), `${where} must be plain JSON data.`);
  const out = {};
  for (const key of Object.keys(value)) {
    need(!UNSAFE_KEYS.has(key) && !key.includes(".") && key.length <= 80, `${where} contains an unsafe key.`);
    out[key] = safeValue(value[key], `${where}.${key}`, depth + 1);
  }
  return out;
}

/** Sort object keys at every level; keep array order (targets and overrides are ordered). */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    need(!UNSAFE_KEYS.has(key), "A value contains an unsafe key.");
    out[key] = canonical(value[key]);
  }
  return out;
}

const same = (left, right) => {
  const norm = value => (value === undefined ? null : value);
  return JSON.stringify(canonical(norm(left))) === JSON.stringify(canonical(norm(right)));
};

const jsonSafe = value => { try { return JSON.parse(JSON.stringify(value ?? null)); } catch { return null; } };

/** Durable snapshot of a current value: exact when cloneable, JSON data for a live document handle. */
function snapshotValue(value) {
  if (value === undefined) return undefined;
  try { return structuredClone(value); } catch { return jsonSafe(value); }
}

/** JSON-only copy of a caller value; a live document handle is reduced to its JSON data. */
function jsonValue(value, where) {
  const data = jsonSafe(value);
  need(isObject(data), `${where} must be JSON data.`);
  return data;
}

/* ---------------------------------------------------------------- durable event ownership */

/**
 * D-EVENT: one durable owner for every underlying event, acquired before reserve and before any
 * engine receipt, resource, target, Item, card or RNG effect.
 *
 * Authority (R1): a client-chosen embedded Item `_id` created on the owned Actor with
 * `keepId: true`. Foundry refuses a second create of the same `_id`, so the create is the
 * create-if-absent operation. The document stores the full canonical tuple and the exact choice
 * binding; a duplicate acknowledgement is resolved by reading the stored document and comparing
 * the tuple and binding, never by trusting the caller. A digest collision therefore becomes a
 * visible conflict: two different tuples can share an id, but they can never share an owner.
 *
 * The gate is opt-in. Legacy reserve/publish/read/heal calls keep their signatures and behaviour;
 * callers that need event fencing call `acquireCasterEvent` first and proceed only on `owned`.
 */
export const EVENT_OWNED = "owned";
export const EVENT_DUPLICATE = "duplicate";
export const EVENT_CONFLICT = "conflict";

const EVENT_FLAG = "casterEvent";
const EVENT_ITEM_TYPE = "Item";
const EVENT_ITEM_NAME = "AK5e Event Ownership";
const EVENT_ITEM_IMG = "icons/svg/aura.svg";
const EVENT_PHASES = new Set(["acquired", "reserved", "effect-uncertain", "settled", "undone"]);
const EVENT_PHASE_RANK = Object.freeze({ acquired: 0, reserved: 1, "effect-uncertain": 2, settled: 3, undone: 4 });
const EVENT_UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

const eventIdOf = tuple => opaqueKey(JSON.stringify(tuple));

function canonicalBindingValue(value) {
  if (Array.isArray(value)) return value.map(canonicalBindingValue);
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    need(!EVENT_UNSAFE.has(key), "A choice binding contains an unsafe key.");
    out[key] = canonicalBindingValue(value[key]);
  }
  return out;
}

function validateChoiceBinding(text) {
  need(typeof text === "string" && text.length > 0 && text.length <= 1_000_000,
    "A choice binding must be a nonempty canonical JSON string.");
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  need(isObject(parsed), "A choice binding must be a JSON object.");
  need(JSON.stringify(canonicalBindingValue(parsed)) === text, "A choice binding must be canonical JSON.");
  return text;
}

function eventStableId(value, label) {
  need(typeof value === "string" && ID.test(value) && !EVENT_UNSAFE.has(value),
    `${label} must be a stable identifier.`);
  return value;
}

function eventTargetIdentity(value) {
  if (value === null) return null;
  need(typeof value === "string" && ID.test(value) && !EVENT_UNSAFE.has(value),
    "A target identity must be null or one stable identifier.");
  return value;
}

function eventRecordOf(doc) {
  const record = doc?.getFlag?.("ak5e", EVENT_FLAG) ?? doc?.flags?.ak5e?.[EVENT_FLAG];
  return isObject(record) ? record : null;
}

/** Every embedded ownership document visible to this client, deduplicated by document id. */
function eventDocs(actor) {
  const out = [], seen = new Set();
  const collections = [actor?.items, globalThis.game?.actors?.get?.(actor?.id)?.items];
  for (const collection of collections) {
    for (const doc of collection?.values?.() ?? []) {
      const docId = doc?.id ?? doc?._id;
      if (seen.has(docId)) continue;
      const record = eventRecordOf(doc);
      if (!record) continue;
      seen.add(docId);
      out.push({ doc, record });
    }
  }
  return out;
}

function embeddedEvent(actor, id) {
  const collections = [actor?.items, globalThis.game?.actors?.get?.(actor?.id)?.items];
  for (const collection of collections) {
    const doc = collection?.get?.(id);
    if (doc) return doc;
  }
  for (const { doc } of eventDocs(actor)) if ((doc.id ?? doc._id) === id) return doc;
  try {
    return globalThis.fromUuidSync?.(`${actor?.uuid}.${EVENT_ITEM_TYPE}.${id}`) ?? null;
  } catch { return null; }
}

function validEventRecord(record) {
  return isObject(record)
    && Array.isArray(record.eventKey) && record.eventKey.length === 4 && record.eventKey.every(part => typeof part === "string")
    && typeof record.worldId === "string" && typeof record.eventId === "string" && typeof record.command === "string"
    && typeof record.targetKey === "string" && (record.targetIdentity === null || typeof record.targetIdentity === "string")
    && typeof record.actorUuid === "string" && typeof record.claimId === "string"
    && typeof record.choiceBinding === "string" && typeof record.phase === "string" && EVENT_PHASES.has(record.phase)
    && record.eventKey[0] === record.worldId && record.eventKey[1] === record.eventId
    && record.eventKey[2] === record.command && record.eventKey[3] === record.targetKey
    && record.targetKey === JSON.stringify([record.actorUuid, record.targetIdentity]);
}

function resolveEventOwner(actor, doc, expected) {
  const record = eventRecordOf(doc);
  if (!validEventRecord(record)) {
    return { status: PENDING_COORDINATION, eventKey: expected.eventKey, ownerClaimId: null, phase: null,
      reason: "Stored ownership evidence is unreadable or malformed." };
  }
  if (record.actorUuid !== actor.uuid) {
    return { status: PENDING_COORDINATION, eventKey: expected.eventKey, ownerClaimId: null, phase: null,
      reason: "Stored ownership evidence belongs to another Actor." };
  }
  const sameTuple = record.eventKey.every((part, index) => part === expected.eventKey[index]);
  if (!sameTuple) {
    return { status: EVENT_CONFLICT, eventKey: expected.eventKey, ownerClaimId: record.claimId, phase: null,
      reason: "The deterministic event id is already held by a different event tuple." };
  }
  if (record.choiceBinding !== expected.choiceBinding) {
    return { status: EVENT_CONFLICT, eventKey: expected.eventKey, ownerClaimId: record.claimId, phase: record.phase,
      reason: "The event is already owned with a different choice binding." };
  }
  if (record.claimId !== expected.claimId) {
    return { status: EVENT_DUPLICATE, eventKey: expected.eventKey, ownerClaimId: record.claimId, phase: record.phase,
      reason: "Another claim already owns this event." };
  }
  return { status: EVENT_OWNED, eventKey: expected.eventKey, ownerClaimId: record.claimId, phase: record.phase, reason: null };
}

/** Advance the stored phase, never backwards. A failed phase write never changes ownership. */
async function advanceLinkedEvent(actor, claim, phase) {
  const rank = EVENT_PHASE_RANK[phase];
  if (rank === undefined || !claim || typeof claim.id !== "string") return;
  for (const { doc, record } of eventDocs(actor)) {
    if (!record || record.claimId !== claim.id || record.worldId !== claim.worldId
      || record.eventId !== claim.eventId || record.command !== claim.command) continue;
    if ((EVENT_PHASE_RANK[record.phase] ?? -1) >= rank || typeof doc.update !== "function") continue;
    try { await doc.update({ [`flags.ak5e.${EVENT_FLAG}.phase`]: phase }); } catch { /* evidence may lag; ownership survives */ }
  }
}

async function advanceClaimEventPhase(actor, claim) {
  if (!claim) return;
  if (claim.status === SETTLED) return advanceLinkedEvent(actor, claim, "settled");
  if (claim.status === UNDONE) return advanceLinkedEvent(actor, claim, "undone");
  if (claim.status === CONFLICT) return advanceLinkedEvent(actor, claim, "effect-uncertain");
  if (claim.status === RESERVED || claim.status === PREPARED) return advanceLinkedEvent(actor, claim, "reserved");
}

/** Ownership documents that bind the same world/event/command as this claim. */
function eventOwnersFor(actor, claim) {
  const owners = [];
  for (const { doc, record } of eventDocs(actor)) {
    if (!record || !validEventRecord(record)) continue;
    if (record.worldId !== claim.worldId || record.eventId !== claim.eventId || record.command !== claim.command) continue;
    if (record.actorUuid !== actor.uuid) continue;
    if (record.targetIdentity !== null && !(claim.targets ?? []).some(entry => entry?.uuid === record.targetIdentity)) continue;
    owners.push({ doc, record });
  }
  return owners;
}

function foreignEventOwner(actor, claim) {
  return eventOwnersFor(actor, claim).find(({ record }) => record.claimId !== claim.id) ?? null;
}

function ownEventOwner(actor, claim) {
  return eventOwnersFor(actor, claim).find(({ record }) => record.claimId === claim.id) ?? null;
}

/**
 * Acquire durable ownership of one underlying event. Status is `owned` only after the durable
 * record exists or an exact owner replay is proven by reading it back. Validation errors throw;
 * unavailable or ambiguous authority returns `pending-coordination` and never `owned`.
 */
export async function acquireCasterEvent(actor, input = {}) {
  need(isObject(input), "An event gate request is required.");
  const allowed = new Set(["claimId", "command", "eventId", "targetIdentity", "choiceBinding"]);
  for (const key of Object.keys(input)) need(allowed.has(key) && !EVENT_UNSAFE.has(key), `Unknown event gate field ${key}.`);
  need(actor && typeof actor === "object" && typeof actor.uuid === "string" && actor.uuid.length > 0,
    "Choose a live Actor to own the event.");
  need(!actor.pack, "A compendium Actor cannot own an event.");
  need(actor.documentName === undefined || actor.documentName === "Actor", "Choose a live Actor to own the event.");
  let worldId = "";
  try { worldId = typeof game?.world?.id === "string" ? game.world.id : ""; } catch { worldId = ""; }
  need(worldId.length > 0, "The world id is unavailable; the event cannot be owned.");

  need(Object.hasOwn(input, "targetIdentity"), "A target identity is required (use null for an actor-wide event).");
  const claimId = eventStableId(input.claimId, "An event owner claim id");
  const command = eventStableId(input.command, "An event command");
  const eventId = eventStableId(input.eventId, "An event id");
  const targetIdentity = eventTargetIdentity(input.targetIdentity);
  const choiceBinding = validateChoiceBinding(input.choiceBinding);
  const targetKey = JSON.stringify([actor.uuid, targetIdentity]);
  const eventKey = [worldId, eventId, command, targetKey];
  const expected = { eventKey, claimId, choiceBinding };
  const id = eventIdOf(eventKey);

  // A claim id is bound to the first event it owns. Reusing it for another event is a conflict,
  // not a second ownership, even though the new tuple hashes to a different id.
  for (const { record } of eventDocs(actor)) {
    if (!record || !validEventRecord(record) || record.claimId !== claimId || record.actorUuid !== actor.uuid) continue;
    if (!record.eventKey.every((part, index) => part === eventKey[index])) {
      return { status: EVENT_CONFLICT, eventKey, ownerClaimId: record.claimId, phase: null,
        reason: "This claim id is already bound to a different event." };
    }
    if (record.choiceBinding !== choiceBinding) {
      return { status: EVENT_CONFLICT, eventKey, ownerClaimId: record.claimId, phase: record.phase,
        reason: "This claim id is already bound with a different choice binding." };
    }
  }

  const existing = embeddedEvent(actor, id);
  if (existing) return resolveEventOwner(actor, existing, expected);

  try {
    await actor.createEmbeddedDocuments(EVENT_ITEM_TYPE, [{
      _id: id,
      name: EVENT_ITEM_NAME,
      type: "loot",
      img: EVENT_ITEM_IMG,
      system: {},
      flags: { ak5e: { [EVENT_FLAG]: {
        version: 1, eventKey, worldId, eventId, command, targetKey,
        actorUuid: actor.uuid, targetIdentity, claimId, choiceBinding, phase: "acquired"
      } } }
    }], { keepId: true });
  } catch (error) {
    // A refused create can be a duplicate (another client won) or a lost acknowledgement after a
    // durable insert. Read the id back; without a durable record the result is pending, not owned.
    const raced = embeddedEvent(actor, id);
    if (raced) return resolveEventOwner(actor, raced, expected);
    return { status: PENDING_COORDINATION, eventKey, ownerClaimId: null, phase: null,
      reason: `The event authority did not confirm ownership: ${error?.message ?? "unknown failure"}.` };
  }

  // A resolved create is only trusted after the document is read back from the durable collection.
  const stored = embeddedEvent(actor, id);
  if (!stored) {
    return { status: PENDING_COORDINATION, eventKey, ownerClaimId: null, phase: null,
      reason: "The event authority returned without durable ownership evidence." };
  }
  return resolveEventOwner(actor, stored, expected);
}

/**
 * Build one Caster safety engine. `flag` names the Actor flag leaf (`casterSafety` for Caster);
 * `label` only shapes error text. Nothing here runs until a caller invokes the returned calls.
 */
export function createCasterSafetyKernel({ flag: flagName = "casterSafety", label = "Caster" } = {}) {
  const SAFETY_PATH = `flags.ak5e.${flagName}`;
  const CLAIMS_PATH = `${SAFETY_PATH}.claims`;
  const RECEIPTS_PATH = `${SAFETY_PATH}.receipts`;
  const OUTBOX_PATH = `${SAFETY_PATH}.receiptsOut`;
  const CARD_PATH = `${SAFETY_PATH}.card`;
  const SEQ_PATH = `${SAFETY_PATH}.seq`;
  const SCOPES_PATH = `${SAFETY_PATH}.scopes`;
  const TERMINALS_PATH = `${SAFETY_PATH}.terminals`;
  const serial = keyedSerial();

  const claimKey = id => opaqueKey(`claim:${id}`);
  const receiptKey = id => opaqueKey(`receipt:${id}`);

  const namespaces = Object.freeze({
    actor: SAFETY_PATH,
    claims: CLAIMS_PATH,
    receipts: RECEIPTS_PATH,
    outbox: OUTBOX_PATH,
    scopes: SCOPES_PATH,
    terminals: TERMINALS_PATH
  });

  function actorOf(actor) {
    need(actor && typeof actor === "object" && typeof actor.uuid === "string" && actor.uuid.length > 0, `Choose a live ${label} Actor.`);
    need(!actor.pack, "A compendium Actor cannot be changed; use a world Actor.");
    return actor;
  }

  function currentWorldId() {
    try { return typeof game?.world?.id === "string" && game.world.id ? game.world.id : "world"; }
    catch { return "world"; }
  }

  function currentUserId() {
    try { return typeof game?.user?.id === "string" ? game.user.id : null; }
    catch { return null; }
  }

  function readState(actor) {
    const stored = flag(actor, flagName);
    const state = isObject(stored) ? clone(stored) : {};
    const claims = isObject(state.claims) ? state.claims : {};
    const scopes = isObject(state.scopes) ? state.scopes : {};
    const terminals = isObject(state.terminals) ? state.terminals : {};
    return {
      seq: readWhole(state.seq) ?? 0,
      claims: Object.fromEntries(Object.entries(claims).filter(([key, value]) => !UNSAFE_KEYS.has(key) && isObject(value))),
      receipts: Array.isArray(state.receipts) ? state.receipts.filter(entry => isObject(entry) && typeof entry.id === "string") : [],
      outbox: isObject(state.receiptsOut) ? Object.fromEntries(Object.entries(state.receiptsOut).filter(([key, value]) => !UNSAFE_KEYS.has(key) && isObject(value))) : {},
      scopes: Object.fromEntries(Object.entries(scopes).filter(([key, value]) => !UNSAFE_KEYS.has(key) && isObject(value))),
      terminals: Object.fromEntries(Object.entries(terminals).filter(([key, value]) => !UNSAFE_KEYS.has(key) && isObject(value))),
      card: isObject(state.card) ? state.card : null
    };
  }

  /** Foundry resolves a no-op update to `undefined`; only an explicit `false` is a refusal. */
  async function commit(actor, updates) {
    need(updates && Object.keys(updates).length > 0, "There is nothing to save.");
    const result = await actor.update(updates, actor.isToken ? { diff: false } : {});
    need(result !== false, `The ${label} safety state could not be saved.`);
    return result;
  }

  /* ---------------------------------------------------------------- canonical intent */

  function canonicalIntent(actor, intent) {
    need(isObject(intent), `A ${label} intent is required.`);
    const allowed = new Set(["id", "claimId", "requester", "actorUuid", "command", "eventId", "parentId",
      "itemId", "activityId", "level", "targets", "readings", "overrides"]);
    for (const key of Object.keys(intent)) need(allowed.has(key), `Unknown ${label} intent field ${key}.`);
    need(intent.id === undefined || intent.claimId === undefined || intent.id === intent.claimId,
      `A ${label} intent cannot carry two different IDs.`);
    const id = idOf(intent.id ?? intent.claimId, `A ${label} intent ID`);
    const requester = idOf(intent.requester ?? currentUserId(), `The ${label} intent requester`);
    const actorUuid = actor.uuid;
    if (intent.actorUuid !== undefined) need(intent.actorUuid === actorUuid, `A ${label} intent cannot target a different Actor.`);
    const command = idOf(intent.command, `A ${label} intent command`);
    const eventId = idOf(intent.eventId ?? intent.parentId, `A ${label} intent event or parent`);
    const parentId = intent.parentId === undefined ? null : idOf(intent.parentId, `The ${label} intent parent`);
    const itemId = intent.itemId === undefined ? null : idOf(intent.itemId, `The ${label} intent item`);
    const activityId = intent.activityId === undefined ? null : idOf(intent.activityId, `The ${label} intent activity`);
    need(typeof intent.level === "number" && Number.isInteger(intent.level) && intent.level >= 0 && intent.level <= 30,
      `A ${label} intent needs an integer level from 0 to 30.`);
    const rawTargets = intent.targets === undefined ? [] : intent.targets;
    need(Array.isArray(rawTargets), `${label} intent targets must be an array.`);
    const seen = new Set();
    const targets = rawTargets.map(entry => {
      const uuid = typeof entry === "string" ? entry : entry?.uuid ?? entry?.id;
      const target = idOf(uuid, `A ${label} intent target`);
      need(!seen.has(target), `A ${label} intent lists the same target twice.`);
      seen.add(target);
      return { uuid: target };
    });
    const rawReadings = intent.readings === undefined ? {} : intent.readings;
    need(isObject(rawReadings), `${label} intent readings must be an object.`);
    const readings = {};
    for (const key of Object.keys(rawReadings)) {
      need(ID.test(key) && !UNSAFE_KEYS.has(key), `A ${label} reading key is invalid.`);
      const value = rawReadings[key];
      need(value === null || ["string", "number", "boolean"].includes(typeof value), `A ${label} reading must be a named value.`);
      if (typeof value === "number") need(Number.isFinite(value), `A ${label} reading must be finite.`);
      readings[key] = value;
    }
    const rawOverrides = intent.overrides === undefined ? [] : intent.overrides;
    need(Array.isArray(rawOverrides), `${label} intent overrides must be an array.`);
    const ordered = [];
    for (const entry of rawOverrides) { const override = idOf(entry, `A ${label} override`); if (!ordered.includes(override)) ordered.push(override); }
    return canonical({ id, requester, actorUuid, command, eventId, parentId, itemId, activityId,
      level: intent.level, targets, readings, overrides: ordered, worldId: currentWorldId() });
  }

  const fingerprintOf = intent => JSON.stringify(canonical(intent));
  const targetKeyOf = targets => ((targets ?? []).length ? targets.map(entry => entry.uuid).sort().join("|") : "*");
  const scopeKeyOf = bound => opaqueKey(JSON.stringify([bound.worldId, bound.eventId, bound.command, targetKeyOf(bound.targets)]));

  const anchorOf = claim => (isObject(claim.anchor) && Number.isInteger(claim.anchor.seq) && claim.anchor.seq > 0
    && typeof claim.anchor.eventId === "string" ? { seq: claim.anchor.seq, eventId: claim.anchor.eventId } : null);

  function baseClaim(bound, fingerprint) {
    return {
      id: bound.id, requester: bound.requester, actorUuid: bound.actorUuid, command: bound.command,
      eventId: bound.eventId, parentId: bound.parentId, itemId: bound.itemId, activityId: bound.activityId,
      level: bound.level, targets: bound.targets, readings: bound.readings, overrides: bound.overrides,
      worldId: bound.worldId, scopeKey: scopeKeyOf(bound), targetKey: targetKeyOf(bound.targets),
      fingerprint, status: PENDING_COORDINATION, terminal: null, seq: null, anchor: null, receiptId: null,
      sealed: false, sealedAnchor: null, watermark: null, share: 0, credit: { credited: false, share: 0 },
      conflicts: [], reason: null, revision: 1
    };
  }

  function claimView(claim, extra = {}) {
    return {
      status: claim.status, claimId: claim.id, fingerprint: claim.fingerprint,
      anchor: claim.anchor ?? null, seq: readWhole(claim.seq) ?? null, terminal: claim.terminal ?? null,
      share: readWhole(claim.share) ?? 0, watermark: readWhole(claim.watermark) ?? null,
      conflicts: clone(claim.conflicts ?? []), reason: claim.reason ?? null, claim: clone(claim), resumed: false,
      ...extra
    };
  }

  /* ---------------------------------------------------------------- scope + anchor arithmetic */

  function compareAlloc(left, right) {
    return (left.seq - right.seq) || (left.claimId < right.claimId ? -1 : left.claimId > right.claimId ? 1 : 0);
  }

  function allocationsOf(state, scopeKey = null) {
    const out = [];
    for (const [key, scope] of Object.entries(state.scopes)) {
      if (scopeKey && key !== scopeKey) continue;
      for (const [allocKey, entry] of Object.entries(scope.allocations ?? {})) {
        if (isObject(entry) && typeof entry.claimId === "string" && Number.isInteger(entry.seq)) out.push({ ...entry, key: allocKey, scopeKey: key });
      }
    }
    return out;
  }

  function winnerOf(state, scopeKey, extra = null) {
    const live = allocationsOf(state, scopeKey).filter(entry => ANCHOR.has(entry.status));
    if (extra) live.push(extra);
    return live.sort(compareAlloc)[0] ?? null;
  }

  function liveWinnerOf(state, scopeKey, extra = null) {
    const live = allocationsOf(state, scopeKey).filter(entry => LIVE.has(entry.status));
    if (extra) live.push(extra);
    return live.sort(compareAlloc)[0] ?? null;
  }

  function emptyScope(claim) {
    return { worldId: claim.worldId, eventId: claim.eventId, command: claim.command, targetKey: claim.targetKey,
      anchor: null, H: 0, allocations: {}, seqs: {} };
  }

  /**
   * The admission prefix. See the module header: H is the acknowledged counter, every issued slot
   * needs one durable indexed record, and a lower live allocation elsewhere blocks closure.
   */
  function watermarkPlan(state, mine = null) {
    const allocs = [];
    for (const [scopeKey, scope] of Object.entries(state.scopes)) {
      const seqs = isObject(scope.seqs) ? scope.seqs : {};
      const allocations = isObject(scope.allocations) ? scope.allocations : {};
      for (const [seqText, key] of Object.entries(seqs)) {
        const seq = Number(seqText);
        if (!Number.isInteger(seq) || seq < 1) return { ok: false, reason: "invalid-sequence-index" };
        const entry = allocations[key];
        if (!isObject(entry) || typeof entry.claimId !== "string" || readWhole(entry.seq) !== seq)
          return { ok: false, reason: "missing-allocated-reservation" };
        const claim = state.claims[key];
        if (!isObject(claim) || claim.id !== entry.claimId) return { ok: false, reason: "unreadable-evidence" };
        allocs.push({ ...entry, key, scopeKey });
      }
      for (const [key, entry] of Object.entries(allocations)) {
        if (!isObject(entry) || typeof entry.claimId !== "string" || !Number.isInteger(entry.seq))
          return { ok: false, reason: "unreadable-evidence" };
        if (!seqs[String(entry.seq)] && ANCHOR.has(entry.status)) return { ok: false, reason: "unindexed-allocation" };
      }
    }
    const counts = new Map();
    for (const entry of allocs) counts.set(entry.seq, (counts.get(entry.seq) ?? 0) + 1);
    for (const count of counts.values()) if (count !== 1) return { ok: false, reason: "duplicate-sequence" };
    const admitted = readWhole(state.seq) ?? 0;
    for (const entry of allocs) if (entry.seq > admitted) return { ok: false, reason: "allocation-above-admission" };
    const durable = new Set(allocs.map(entry => entry.seq));
    for (let seq = 1; seq <= admitted; seq += 1) if (!durable.has(seq)) return { ok: false, reason: "missing-issued-slot" };
    if (mine) {
      for (const entry of allocs) {
        if (entry.claimId === mine.id || entry.seq >= mine.seq) continue;
        if (LIVE.has(entry.status)) return { ok: false, reason: "open-lower-reservation" };
      }
    }
    return { ok: true, H: admitted };
  }

  /* ---------------------------------------------------------------- reservation */

  async function reserve(actor, intent) {
    actorOf(actor);
    const bound = canonicalIntent(actor, intent);
    const fingerprint = fingerprintOf(bound);
    return serial(actor, async () => {
      const state = readState(actor);
      const key = claimKey(bound.id);
      const existing = state.claims[key];
      if (existing) {
        need(existing.id === bound.id, `A ${label} intent ID cannot be reused with different choices.`);
        need(existing.fingerprint === fingerprint, `A ${label} intent ID cannot be reused with different choices or a different author.`);
        if (existing.status === SETTLED) {
          const receipt = readReceiptsFrom(state).find(entry => entry.claimId === existing.id || entry.id === existing.receiptId);
          await advanceClaimEventPhase(actor, existing);
          return { ...claimView(existing), receipt: receipt ? clone(receipt) : null, resumed: true };
        }
        if (existing.terminal || existing.status === PENDING_COORDINATION) {
          return claimView({ ...existing, share: 0, credit: { credited: false, share: 0 } }, { resumed: true });
        }
        await advanceClaimEventPhase(actor, existing);
        return claimView(existing, { resumed: true });
      }

      const claim = baseClaim(bound, fingerprint);
      const seq = state.seq + 1;
      claim.seq = seq;
      const scopeKey = claim.scopeKey;
      const rivals = allocationsOf(state, scopeKey).filter(entry => LIVE.has(entry.status));
      const winner = [...rivals, { claimId: bound.id, seq, eventId: bound.eventId }].sort(compareAlloc)[0];
      const anchored = winner.claimId === bound.id;
      claim.status = anchored ? RESERVED : PENDING_COORDINATION;
      claim.terminal = anchored ? null : SUPERSEDED;
      claim.anchor = anchored ? { seq, eventId: bound.eventId } : null;
      claim.conflicts = anchored ? [] : [winner.claimId];
      claim.share = 0;
      claim.credit = { credited: false, share: 0 };
      const allocation = { claimId: bound.id, eventId: bound.eventId, seq,
        status: anchored ? RESERVED : SUPERSEDED, terminal: anchored ? null : SUPERSEDED };
      const scopePath = `${SCOPES_PATH}.${scopeKey}`;
      const updates = {
        [SEQ_PATH]: seq,
        [`${scopePath}.worldId`]: claim.worldId,
        [`${scopePath}.eventId`]: claim.eventId,
        [`${scopePath}.command`]: claim.command,
        [`${scopePath}.targetKey`]: claim.targetKey,
        [`${scopePath}.allocations.${key}`]: allocation,
        [`${scopePath}.seqs.${seq}`]: key,
        [`${CLAIMS_PATH}.${key}`]: claim
      };
      if (!anchored) {
        updates[`${TERMINALS_PATH}.${key}`] = { claimId: bound.id, seq, status: SUPERSEDED, supersededBy: winner.claimId, atSeq: seq };
      }
      await commit(actor, updates);

      // Acknowledged admission: re-inspect the document the server actually holds.
      const fresh = readState(actor);
      const admitted = readWhole(fresh.seq) ?? 0;
      if (admitted < seq) {
        const demoted = { ...claim, status: PENDING_COORDINATION, terminal: SUPERSEDED, anchor: null, conflicts: claim.conflicts,
          reason: "The admission counter was not acknowledged." };
        await commit(actor, { [`${CLAIMS_PATH}.${key}`]: demoted,
          [`${scopePath}.allocations.${key}.status`]: SUPERSEDED, [`${TERMINALS_PATH}.${key}`]:
            { claimId: bound.id, seq, status: SUPERSEDED, supersededBy: null, atSeq: admitted } });
        return claimView(demoted);
      }
      const authoritative = liveWinnerOf(fresh, scopeKey);
      if (anchored && authoritative && authoritative.claimId !== bound.id) {
        const demoted = { ...claim, status: PENDING_COORDINATION, terminal: SUPERSEDED, anchor: null, share: 0,
          conflicts: [authoritative.claimId], reason: "A lower (seq, claimId) reservation is the authoritative anchor." };
        await commit(actor, { [`${CLAIMS_PATH}.${key}`]: demoted,
          [`${scopePath}.allocations.${key}.status`]: SUPERSEDED,
          [`${TERMINALS_PATH}.${key}`]: { claimId: bound.id, seq, status: SUPERSEDED, supersededBy: authoritative.claimId, atSeq: admitted } });
        return claimView(demoted);
      }
      await advanceClaimEventPhase(actor, claim);
      return claimView(claim);
    });
  }

  /* ---------------------------------------------------------------- receipts */

  /** Main receipts first, then write-ahead entries whose receipt has not reached the array. */
  function readReceiptsFrom(state) {
    const out = [], ids = new Set();
    for (const receipt of state.receipts) { if (!ids.has(receipt.id)) { out.push(clone(receipt)); ids.add(receipt.id); } }
    for (const key of Object.keys(state.outbox)) {
      const receipt = state.outbox[key]?.receipt;
      if (isObject(receipt) && typeof receipt.id === "string" && !ids.has(receipt.id)) { out.push(clone(receipt)); ids.add(receipt.id); }
    }
    return out;
  }

  async function read(actor) {
    actorOf(actor);
    try { return readReceiptsFrom(readState(actor)); }
    catch { return []; }
  }

  function checkUpdates(updates) {
    need(isObject(updates), `${label} receipt updates must be an object.`);
    const keys = Object.keys(updates);
    need(keys.length <= 64, `A ${label} receipt carries too many planned writes.`);
    for (const key of keys) {
      need(UPDATE_KEY.test(key) && !key.startsWith(`${SAFETY_PATH}.`) && key !== SAFETY_PATH,
        `${key} is not a permitted ${label} write path.`);
      safeValue(updates[key], key);
    }
    return canonical(updates);
  }

  function acknowledgedPaths(actor, planned) {
    return Object.keys(planned).filter(path => same(getPath(actor, path), planned[path]));
  }

  /**
   * Publish the receipt that settles a reserved intent, together with its planned writes.
   * The write-ahead stub is saved first; the merged receipt array, the planned writes, the settled
   * claim and its sealed anchor land in one update. A retry with the same receipt is a replay.
   */
  async function publish(actor, receipt, updates = {}) {
    actorOf(actor);
    need(isObject(receipt), `A ${label} receipt is required.`);
    const receiptId = idOf(receipt.id, `A ${label} receipt ID`);
    const claimId = idOf(receipt.claimId ?? receipt.intentId, `A ${label} receipt claim`);
    const planned = checkUpdates(updates);
    return serial(actor, async () => {
      const state = readState(actor);
      const claim = state.claims[claimKey(claimId)];
      if (!claim) {
        const orphan = allocationsOf(state).find(entry => entry.claimId === claimId);
        if (orphan) {
          return canonical({ ...jsonValue(receipt, `A ${label} receipt`), claimId, id: receiptId, anchor: null, fingerprint: null,
            status: PENDING_COORDINATION, terminal: null, settled: false, reason: "Watermark H is unverifiable (unreadable-evidence).",
            credit: { credited: false, share: 0 } });
        }
      }
      need(claim && claim.id === claimId, `Only an anchored ${label} reservation can settle.`);
      if (receipt.fingerprint !== undefined) need(receipt.fingerprint === claim.fingerprint, `A ${label} receipt cannot settle a different intent.`);
      const anchor = anchorOf(claim);
      const ownWrite = receipt.confirmed === true && receipt.requester === claim.requester && claim.actorUuid === actor.uuid;
      const credited = ownWrite && !claim.terminal;
      const stored = canonical({ ...jsonValue(receipt, `A ${label} receipt`), claimId, id: receiptId, anchor: receipt.anchor ?? anchor,
        fingerprint: claim.fingerprint, updates: planned, status: SETTLED, settled: true,
        watermark: readWhole(claim.watermark) ?? null, credit: { credited, share: credited ? 1 : 0 } });
      const existing = readReceiptsFrom(state).find(entry => entry.id === receiptId);
      if (existing) {
        need(same(existing, stored), `A ${label} receipt ID cannot be reused with different content.`);
        await advanceClaimEventPhase(actor, claim);
        return { ...clone(existing), replayed: true };
      }
      // An underlying event has exactly one owner. A different claim can never settle it, and a
      // settled, undone or effect-uncertain event can never be settled again through a new receipt id.
      const foreignOwner = foreignEventOwner(actor, claim);
      if (foreignOwner) {
        return refusal(stored, claim, "The underlying event is owned by another claim.",
          { conflicts: [foreignOwner.record.claimId] });
      }
      const ownOwner = eventOwnersFor(actor, claim).find(({ record }) => record.claimId === claim.id);
      if (ownOwner && ownOwner.record.phase === "effect-uncertain") {
        // A failed or acknowledged-lost partial commit may or may not have applied the effect.
        // Keep the claim pending: no credit and no new write until heal reconciles the durable
        // outbox/receipt evidence and proves the outcome.
        return refusal(stored, claim,
          "The underlying event's effect is uncertain; heal must reconcile durable evidence before settlement.");
      }
      if (ownOwner && (ownOwner.record.phase === "settled" || ownOwner.record.phase === "undone")) {
        return refusal(stored, claim, ownOwner.record.phase === "undone"
          ? "The underlying event was already undone; it cannot be settled again."
          : "The underlying event is already settled.");
      }
      if (claim.terminal || claim.status === PENDING_COORDINATION) {
        // Visible refusal: no anchor, no write, no credited share, no second settlement path.
        return canonical({ ...jsonValue(receipt, `A ${label} receipt`), claimId, id: receiptId, anchor: null, fingerprint: claim.fingerprint,
          status: PENDING_COORDINATION, terminal: claim.terminal ?? null, settled: false, reason: claim.reason ?? null,
          credit: { credited: false, share: 0 } });
      }
      need(claim.status === RESERVED || claim.status === PREPARED, `This ${label} claim does not accept a second settlement.`);
      need(anchor, `Only an anchored ${label} reservation can settle.`);
      need(same(receipt.anchor ?? anchor, anchor), `A ${label} receipt cannot settle another claim's anchor.`);

      // A sealed settlement is the authority for its scope. A live reservation that contends with it
      // at the same or an earlier admission slot can never settle, even if its (seq, claimId) sorts
      // lower: seal first, then never replace the sealed authority.
      const sealedRival = Object.values(state.claims).find(other => other.id !== claim.id
        && other.status === SETTLED && (other.scopeKey === claim.scopeKey || contests(other, claim))
        && (readWhole(other.anchor?.seq) ?? readWhole(other.seq) ?? 0) >= (readWhole(claim.seq) ?? anchor.seq));
      if (sealedRival) {
        return refusal(stored, claim, "A sealed settlement already owns this admission slot.", { conflicts: [sealedRival.id] });
      }

      let H = null;
      const scope = claim.scopeKey ? state.scopes[claim.scopeKey] : null;
      if (Object.keys(state.scopes).length) {
        if (!scope) return refusal(stored, claim, "The reservation record is missing.");
        const plan = watermarkPlan(state, { id: claim.id, seq: claim.seq ?? anchor.seq });
        if (!plan.ok) return refusal(stored, claim, `Watermark H is unverifiable (${plan.reason}).`);
        const winner = liveWinnerOf(state, claim.scopeKey);
        if (!winner || winner.claimId !== claim.id) return refusal(stored, claim, "A lower (seq, claimId) reservation is the authoritative anchor.");
        H = plan.H;
      } else {
        const rivalIds = Object.values(state.claims)
          .filter(other => other.id !== claim.id && other.status === RESERVED && anchorOf(other) && contests(other, claim));
        if (rivalIds.length) return refusal(stored, claim, "A concurrent anchored reservation holds the same scope.", { conflicts: rivalIds });
      }

      const rivals = Object.values(state.claims).filter(other => other.id !== claim.id
        && (other.scopeKey === claim.scopeKey || contests(other, claim)) && anchorOf(other) && other.status !== SETTLED);
      // The write-ahead `before` snapshot is durable data, so a live document handle stored at a
      // planned path is reduced to its JSON data here. The plan itself is applied with the caller's
      // original refs; only the snapshot needs to survive a structured clone.
      const before = Object.fromEntries(Object.keys(planned).map(path => [path, snapshotValue(getPath(actor, path))]));
      const outKey = receiptKey(receiptId), outPath = `${OUTBOX_PATH}.${outKey}`;
      await commit(actor, { [outPath]: { receipt: stored, updates: planned, before } });

      const recipients = [...state.receipts.filter(entry => entry.id !== receiptId), stored];
      stored.watermark = H ?? null;
      stored.status = SETTLED;
      stored.settled = true;
      const claimUpdate = { ...claim, status: SETTLED, share: credited ? 1 : 0, receiptId,
        sealed: true, sealedAnchor: anchor, watermark: H, plan: null, reason: null };
      const atomic = { ...planned, [RECEIPTS_PATH]: recipients,
        [`${CLAIMS_PATH}.${claimKey(claimId)}`]: claimUpdate, [deletePath(outPath)]: null };
      if (H !== null) {
        atomic[`${SCOPES_PATH}.${claim.scopeKey}.H`] = H;
        atomic[`${SCOPES_PATH}.${claim.scopeKey}.anchor`] = { seq: anchor.seq, eventId: anchor.eventId, claimId: claim.id };
        atomic[`${SCOPES_PATH}.${claim.scopeKey}.allocations.${claimKey(claimId)}.status`] = SETTLED;
        atomic[`${SCOPES_PATH}.${claim.scopeKey}.allocations.${claimKey(claimId)}.receiptId`] = receiptId;
      }
      for (const rival of rivals) {
        atomic[`${CLAIMS_PATH}.${claimKey(rival.id)}`] = { ...rival, status: rival.status === SETTLED ? SETTLED : PENDING_COORDINATION,
          terminal: rival.status === SETTLED ? rival.terminal ?? null : SUPERSEDED, share: 0, anchor: null,
          conflicts: [claim.id], reason: "Sealed settlement by the authoritative anchor." };
        atomic[`${TERMINALS_PATH}.${claimKey(rival.id)}`] = { claimId: rival.id, seq: rival.seq ?? rival.anchor?.seq ?? 0,
          status: SUPERSEDED, supersededBy: claim.id, atSeq: H ?? claim.seq };
        for (const scopeEntry of allocationsOf(state, rival.scopeKey)) {
          if (scopeEntry.claimId === rival.id && LIVE.has(scopeEntry.status))
            atomic[`${SCOPES_PATH}.${scopeEntry.scopeKey}.allocations.${scopeEntry.key}.status`] = SUPERSEDED;
        }
      }
      try { await commit(actor, atomic); }
      catch (error) {
        // The settlement may have applied before the failure. Ownership survives; phase records doubt.
        await advanceLinkedEvent(actor, claim, "effect-uncertain");
        throw error;
      }

      const acked = acknowledgedPaths(actor, planned);
      if (acked.length !== Object.keys(planned).length) {
        // A concurrent writer replaced part of the effect after our commit: preserve it, credit 0.
        const reconciled = canonical({ ...stored, acknowledged: acked, status: CONFLICT, settled: false,
          credited: false, credit: { credited: false, share: 0, paths: acked } });
        await commit(actor, { [RECEIPTS_PATH]: recipients.map(entry => (entry.id === receiptId ? reconciled : entry)),
          [`${CLAIMS_PATH}.${claimKey(claimId)}`]: { ...claimUpdate, status: CONFLICT, share: 0 } });
        await advanceLinkedEvent(actor, claim, "effect-uncertain");
        return clone(reconciled);
      }
      await advanceLinkedEvent(actor, claim, "settled");
      return clone(stored);
    });
  }

  function refusal(stored, claim, reason, extra = {}) {
    return canonical({ ...clone(stored), anchor: null, status: PENDING_COORDINATION, terminal: claim.terminal ?? null,
      settled: false, credited: false, reason, credit: { credited: false, share: 0 }, ...extra });
  }

  /* ---------------------------------------------------------------- heal */

  function normalizeScope(scope) {
    if (scope === undefined || scope === null) return {};
    if (typeof scope === "string") return { eventId: idOf(scope, `A ${label} heal scope`) };
    need(isObject(scope), `A ${label} heal scope must be an object.`);
    const out = {};
    for (const key of Object.keys(scope)) {
      need(["eventId", "claimId", "receiptId", "command"].includes(key), `Unknown ${label} heal scope field ${key}.`);
      if (scope[key] !== undefined && scope[key] !== null) out[key] = idOf(scope[key], `The ${label} heal ${key}`);
    }
    return out;
  }

  const scopeMatches = (claim, scope) =>
    (!scope.eventId || claim.eventId === scope.eventId) &&
    (!scope.command || claim.command === scope.command) &&
    (!scope.claimId || claim.id === scope.claimId) &&
    (!scope.receiptId || claim.receiptId === scope.receiptId);

  function contestKey(claim) {
    return claim.scopeKey ?? opaqueKey(JSON.stringify([claim.worldId ?? "world", claim.eventId, claim.command,
      JSON.stringify((claim.targets ?? []).map(entry => entry.uuid).sort())]));
  }

  function contests(left, right) {
    if ((left.worldId ?? "world") !== (right.worldId ?? "world") || left.eventId !== right.eventId || left.command !== right.command) return false;
    const a = new Set((left.targets ?? []).map(entry => entry?.uuid).filter(Boolean));
    const b = new Set((right.targets ?? []).map(entry => entry?.uuid).filter(Boolean));
    if (a.size === 0 || b.size === 0) return true;
    return [...a].some(uuid => b.has(uuid));
  }

  /**
   * Recover what a crash left behind, in ordered steps: validate the admission prefix, adopt atomic
   * outbox receipts, name one deterministic anchor per scope, classify each reservation, then repair
   * the public card presentation. Recovery of a stub's writes happens only with authoritative
   * evidence; anything ambiguous stays pending.
   */
  async function heal(actor, scope) {
    actorOf(actor);
    const filter = normalizeScope(scope);
    return serial(actor, async () => {
      const state = readState(actor);
      const entries = [];
      const updates = {};
      const claimed = Object.values(state.claims).filter(claim => scopeMatches(claim, filter));
      let prefix = { ok: true, H: null };

      if (Object.keys(state.scopes).length) {
        prefix = watermarkPlan(state);
        if (!prefix.ok) {
          // Unverifiable evidence: visible pending coordination, share 0, no dependent effect.
          for (const claim of claimed) {
            if (claim.status === SETTLED || claim.status === PENDING_COORDINATION) {
              entries.push({ claimId: claim.id, status: claim.status === SETTLED ? PENDING_COORDINATION : claim.status,
                action: "unverifiable-watermark", reason: prefix.reason });
              if (claim.status === SETTLED) {
                updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: PENDING_COORDINATION,
                  terminal: null, anchor: null, share: 0, reason: `Watermark H is unverifiable (${prefix.reason}).` };
              }
              continue;
            }
            updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: PENDING_COORDINATION, anchor: null,
              share: 0, reason: `Watermark H is unverifiable (${prefix.reason}).` };
            entries.push({ claimId: claim.id, status: PENDING_COORDINATION, action: "unverifiable-watermark", reason: prefix.reason });
          }
          if (Object.keys(updates).length) await commit(actor, updates);
          return summary(filter, claimed, entries, 0, prefix);
        }
      }

      // 1. Adopt outbox receipts whose claim can authoritatively carry them.
      for (const [key, stub] of Object.entries(state.outbox)) {
        const receipt = stub?.receipt;
        if (!isObject(receipt) || typeof receipt.id !== "string") continue;
        const claim = Object.values(state.claims).find(candidate => candidate.id === (receipt.claimId ?? receipt.intentId));
        if (!claim || !scopeMatches(claim, filter)) continue;
        if (claim.terminal) { entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "terminal-outbox" }); continue; }
        if (foreignEventOwner(actor, claim)) {
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "event-owner-conflict" });
          continue;
        }
        if (ownEventOwner(actor, claim)?.record.phase === "undone") {
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "event-undone" });
          continue;
        }
        const anchor = anchorOf(claim);
        if (!anchor || !same(receipt.anchor ?? null, anchor)) { entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "unanchored-outbox" }); continue; }
        if (receipt.confirmed !== true) { entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "unconfirmed-outbox" }); continue; }
        if (!state.receipts.some(entry => entry.id === receipt.id)) {
          const before = isObject(stub.before) ? stub.before : {};
          const paths = Object.keys(isObject(stub.updates) ? stub.updates : {});
          const unchanged = paths.every(path => same(getPath(actor, path), before[path]));
          const applied = paths.every(path => same(getPath(actor, path), stub.updates[path]));
          if (!unchanged && !applied) {
            entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "ambiguous-outbox" });
            continue;
          }
          if (unchanged) Object.assign(updates, stub.updates);
          const adopted = { ...clone(receipt), status: SETTLED, settled: true, watermark: prefix.H ?? null };
          updates[RECEIPTS_PATH] = [...state.receipts, adopted];
          updates[deletePath(`${OUTBOX_PATH}.${key}`)] = null;
          updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: SETTLED, receiptId: receipt.id,
            sealed: true, sealedAnchor: anchor, watermark: prefix.H };
          state.receipts.push(adopted);
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: SETTLED, action: "adopted-outbox" });
        } else {
          updates[deletePath(`${OUTBOX_PATH}.${key}`)] = null;
          updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: SETTLED, receiptId: receipt.id,
            sealed: true, sealedAnchor: anchor, watermark: prefix.H };
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: SETTLED, action: "cleaned-outbox" });
        }
      }

      // 2. At most one anchor survives a scope: the minimum (seq, claimId), deterministically.
      // A SETTLED claim is an anchored rival too: sealed authority is never demoted, and any live
      // reservation that contends with it at the same or an earlier admission slot is fenced. A
      // later distinct slot (a new intent after settlement) stays a legitimate live reservation.
      const anchored = Object.values(state.claims)
        .filter(claim => (LIVE.has(claim.status) || claim.status === SETTLED) && anchorOf(claim)
          && scopeMatches(claim, filter) && !entries.some(entry => entry.claimId === claim.id))
        .sort((left, right) => compareAlloc({ seq: left.seq ?? left.anchor?.seq ?? 0, claimId: left.id },
          { seq: right.seq ?? right.anchor?.seq ?? 0, claimId: right.id }));
      const sealed = anchored.filter(claim => claim.status === SETTLED);
      const survivors = [];
      for (const claim of anchored) {
        if (claim.status === SETTLED) { survivors.push(claim); continue; }
        const claimSeq = readWhole(claim.seq) ?? readWhole(claim.anchor?.seq) ?? 0;
        const sealedRival = sealed.find(owner => (contestKey(owner) === contestKey(claim) || contests(owner, claim))
          && (readWhole(owner.anchor?.seq) ?? readWhole(owner.seq) ?? 0) >= claimSeq);
        const rival = sealedRival ?? survivors.find(kept => LIVE.has(kept.status)
          && (contestKey(kept) === contestKey(claim) || contests(kept, claim)));
        if (!rival) { survivors.push(claim); continue; }
        const demoted = { ...claim, status: PENDING_COORDINATION, terminal: SUPERSEDED, anchor: null, share: 0,
          conflicts: [rival.id], reason: "A lower (seq, claimId) reservation is the authoritative anchor." };
        updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = demoted;
        updates[`${TERMINALS_PATH}.${claimKey(claim.id)}`] = { claimId: claim.id, seq: claim.seq ?? claim.anchor?.seq ?? 0,
          status: SUPERSEDED, supersededBy: rival.id, atSeq: prefix.H };
        for (const entry of allocationsOf(state)) {
          if (entry.claimId === claim.id && LIVE.has(entry.status))
            updates[`${SCOPES_PATH}.${entry.scopeKey}.allocations.${entry.key}.status`] = SUPERSEDED;
        }
        entries.push({ claimId: claim.id, status: PENDING_COORDINATION, terminal: SUPERSEDED,
          action: "pending-coordination", conflicts: [rival.id] });
      }

      // 3. Classify reservations that step 1/2 did not already decide.
      const receipts = state.receipts;
      for (const claim of claimed) {
        if (entries.some(entry => entry.claimId === claim.id)) continue;
        const receipt = receipts.find(entry => entry.claimId === claim.id || entry.id === claim.receiptId);
        const anchor = anchorOf(claim);
        if (claim.status === SETTLED) {
          if (receipt && anchor) {
            // A converged document can lack a write the sealed settlement acknowledged (a dropped
            // document union). Restore only paths that are entirely absent; any present value is a
            // later edit and is preserved. Credited settlements only: never mint an uncredited effect.
            const restored = [];
            if (receipt.credit?.credited === true && isObject(receipt.updates)) {
              for (const path of Object.keys(receipt.updates)) {
                if (UPDATE_KEY.test(path) && !path.startsWith(`${SAFETY_PATH}.`) && getPath(actor, path) === undefined) {
                  updates[path] = clone(receipt.updates[path]);
                  restored.push(path);
                }
              }
            }
            entries.push({ claimId: claim.id, receiptId: receipt.id, status: SETTLED, action: "intact", restored });
          } else {
            entries.push({ claimId: claim.id, status: PENDING_COORDINATION, action: "missing-evidence" });
          }
        } else if (claim.terminal || claim.status === PENDING_COORDINATION) {
          entries.push({ claimId: claim.id, status: PENDING_COORDINATION, action: "pending-coordination", terminal: claim.terminal ?? null });
        } else if (receipt && anchor && same(receipt.anchor ?? null, anchor) && receipt.confirmed === true && foreignEventOwner(actor, claim)) {
          updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: PENDING_COORDINATION, share: 0,
            reason: "The underlying event is owned by another claim." };
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "event-owner-conflict" });
        } else if (receipt && anchor && same(receipt.anchor ?? null, anchor) && receipt.confirmed === true
          && ownEventOwner(actor, claim)?.record.phase === "undone") {
          updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: PENDING_COORDINATION, share: 0,
            reason: "The underlying event was already undone." };
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "event-undone" });
        } else if (receipt && anchor && same(receipt.anchor ?? null, anchor) && receipt.confirmed === true) {
          updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`] = { ...claim, status: SETTLED, receiptId: receipt.id,
            sealed: true, sealedAnchor: anchor, watermark: prefix.H };
          if (!state.receipts.some(entry => entry.id === receipt.id)) updates[RECEIPTS_PATH] = [...state.receipts, receipt];
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: SETTLED, action: "settled-from-receipt" });
        } else if (receipt) {
          entries.push({ claimId: claim.id, receiptId: receipt.id, status: PENDING_COORDINATION, action: "unconfirmed-receipt" });
        } else {
          entries.push({ claimId: claim.id, status: RESERVED, action: "resume" });
        }
      }

      // 4. Presentation repair only: recompute the card, never respend or reroll.
      const settled = receipts.filter(entry => claimed.some(claim => claim.id === entry.claimId && (claim.status === SETTLED ||
        updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`]?.status === SETTLED)));
      if (settled.length && !filter.claimId && !filter.receiptId) {
        const card = { eventId: filter.eventId ?? null, receiptIds: settled.map(entry => entry.id).sort(), updatedSeq: state.seq };
        if (!same(state.card, card)) { updates[CARD_PATH] = card; entries.push({ status: SETTLED, action: "repaired-presentation" }); }
      }

      if (Object.keys(updates).length) await commit(actor, updates);
      for (const claim of claimed) {
        const final = updates[`${CLAIMS_PATH}.${claimKey(claim.id)}`]?.status ?? claim.status;
        const action = entries.find(entry => entry.claimId === claim.id)?.action;
        if (final === SETTLED) await advanceLinkedEvent(actor, claim, "settled");
        else if (final === UNDONE) await advanceLinkedEvent(actor, claim, "undone");
        else if (action === "ambiguous-outbox" || action === "unconfirmed-receipt")
          await advanceLinkedEvent(actor, claim, "effect-uncertain");
      }
      return summary(filter, claimed, entries, entries.filter(entry => entry.action === "repaired-presentation").length, prefix);
    });
  }

  function summary(filter, claimed, entries, repaired, prefix) {
    const count = status => entries.filter(entry => entry.status === status).length;
    return { scope: filter, H: prefix.ok ? prefix.H : null, watermark: prefix.ok ? prefix.H : null,
      sealed: prefix.ok, scanned: claimed.length, settled: count(SETTLED), resumed: count(RESERVED),
      pending: count(PENDING_COORDINATION), repaired, failed: prefix.ok ? 0 : 1, claims: entries };
  }

  return Object.freeze({
    flag: flagName,
    namespaces,
    states: CASTER_SAFETY_STATES,
    intent: canonicalIntent,
    reserve,
    publish,
    read,
    heal,
    for: actor => Object.freeze({
      reserve: intent => reserve(actor, intent),
      publish: (receipt, updates = {}) => publish(actor, receipt, updates),
      read: () => read(actor),
      heal: scope => heal(actor, scope)
    })
  });
}

const registered = new WeakMap();

/**
 * Explicit safety registration. Importing the module wires nothing. A caller (the Caster feature
 * registration) calls this once with the kernel and a target; a second call with the same kernel
 * and target is inert and reports `registered: false`. The adapter is a frozen object, not another
 * function, so the public four-call contract stays exactly four functions.
 */
export function registerCasterSafety({ kernel, target = null } = {}) {
  need(kernel && typeof kernel.reserve === "function", "A Caster safety kernel is required for registration.");
  const facade = Object.freeze({
    flag: kernel.flag,
    namespaces: kernel.namespaces,
    states: kernel.states,
    reserve: kernel.reserve,
    publish: kernel.publish,
    read: kernel.read,
    heal: kernel.heal,
    for: kernel.for
  });
  if (target && typeof target === "object") {
    const seen = registered.get(kernel) ?? new WeakSet();
    if (seen.has(target)) return Object.freeze({ registered: false, api: target.casterSafety ?? facade });
    target.casterSafety = facade;
    seen.add(target);
    registered.set(kernel, seen);
  }
  return Object.freeze({ registered: true, api: facade });
}
