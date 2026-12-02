/**
 * Charger uses, native strike bridge and event records. C3:8297-8375.
 *
 * Flag layout under flags.ak5e.charger. Every key below a map is written alone, and a cleared entry is a null tombstone
 * (never a "-=" key), so undoing one write cannot clash with a later write to a sibling (play-uses "value changed" note):
 *   marks.<opaque target>            { targetUuid, sourceUuid, eventId, useId, turnKey, advantage }
 *   damaged.<opaque target>          true   (hit by this Charger since the beginning of its last Turn)
 *   tipOpportunities.<opaque kill>   { targetUuid, eventId, status:"available", useId }
 *   movement / lastMovedAttack / lastQualifiedAttack / lastKill / turn / renewTurn / couchArmed / expiredAtTurnStart
 *   renewClaims.<turnKey>.<claim>     one dotted claim per kill; the Turn's single gain is folded from them
 *   couchReservation                 the roll that reserved the Couch bonus (released or finalized with that roll)
 *   geirskogulUsed                   true until a Long Rest
 * No dice are ever rolled here: the Strike dice are added to the owner's own native damage roll, every save is an
 * owner-clicked native save and collision damage is applied only through the reviewed Apply controls.
 */
import { vanguardUses } from './vanguard-uses.mjs';
import { vanguardLevel, martialDC, vanguardState } from './vanguard-rules.mjs';
import { getPool, getPoolDefinition, definePool } from './resource-pools.mjs';
import { onAk5eEvent } from './trigger-events.mjs';
import { need, opaqueKey, keyedSerial, values } from './operation-kernel.mjs';
import { registerVanguardTipGrantSource } from './vanguard-extensions.mjs';
import { marksmanAttackTarget } from './marksman-context.mjs';
import { isLocked, requireOverrides, resolveReading } from './play-undo.mjs';

export const CHARGER_TIP_GRANT_KIND = 'charger-mark';
const BRANCH_ID = 'subclass-vanguard-charger';
const MAX_MOMENTUM = 6;
const DAMAGE_TYPES = new Set(['acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic', 'piercing', 'poison',
  'psychic', 'radiant', 'slashing', 'thunder']);

const level = actor => vanguardLevel(actor) ?? 0;
const isCharger = actor => values(actor?.items).some(item => item.type === 'subclass' && item.flags?.ak5e?.chapterThreeId === BRANCH_ID);
const str = value => typeof value === 'string' && value.length ? value : null;
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const live = receipt => Boolean(receipt) && receipt.status !== 'undone';
const entryOf = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const cid = (kind, key) => `charger-${kind}-${opaqueKey(key)}`;
const warnUser = text => globalThis.ui?.notifications?.warn?.(text);
const serial = keyedSerial();

function resolve(uuid) {
  if (typeof uuid !== 'string' || !uuid) return null;
  try { return globalThis.fromUuidSync?.(uuid) ?? null; } catch { return null; }
}
function resolveActor(uuid) {
  const document = resolve(uuid);
  return document?.documentName === 'Token' ? document.actor ?? null : document;
}
const nameOf = uuid => resolve(uuid)?.name ?? uuid;
const turnKeyOf = event => `${str(event?.combatUuid) ?? null}:${finite(event?.round)}:${finite(event?.turn)}`;
function currentTurnKey() {
  const combat = globalThis.game?.combat;
  return combat?.started ? `${str(combat.uuid) ?? null}:${finite(combat.round)}:${finite(combat.turn)}` : null;
}
const undoList = actor => vanguardUses.state(actor).undo;
const child = (actor, parentId, command) => undoList(actor).find(entry => entry.parentUseId === parentId && entry.command === command && live(entry));
const half = total => Math.floor(Math.max(0, Number(total) || 0) / 2);

/* ---------------------------------------------------------------- canonical projection
 * One validated read of the Charger state for every consumer. The sheet, the event writer and the tests
 * consume this projection instead of re-deriving typed values from raw flags. Malformed entries are dropped,
 * never coerced; a projection is a pure read and writes nothing. */
const TIP_STATUS = new Set(['available', 'expired', 'claimed']);
const readString = value => (typeof value === 'string' && value.trim().length ? value : null);
const readWhole = (value, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
const objectOf = value => entryOf(value) ?? {};
// Record keys come from table data; prototype-shaped keys are never readings the projector should emit.
const UNSAFE_RECORD_KEY = new Set(['__proto__', 'prototype', 'constructor']);

function typedMovement(value) {
  const record = entryOf(value);
  if (!record) return null;
  const targetUuid = readString(record.targetUuid), eventId = readString(record.eventId);
  if (!targetUuid && !eventId) return null;
  return Object.freeze({ sourceActorUuid: readString(record.sourceActorUuid), feet: readWhole(record.feet),
    straight: record.straight === true, hostile: record.hostile === true, targetUuid, eventId,
    turnKey: readString(record.turnKey), touchedByAttackId: readString(record.touchedByAttackId) });
}
function typedMark(value) {
  const record = entryOf(value);
  const targetUuid = readString(record?.targetUuid);
  if (!targetUuid) return null;
  return Object.freeze({ targetUuid, sourceUuid: readString(record.sourceUuid), eventId: readString(record.eventId),
    useId: readString(record.useId), turnKey: readString(record.turnKey), advantage: record.advantage === true });
}
function typedOpportunity(value) {
  const record = entryOf(value);
  const eventId = readString(record?.eventId), targetUuid = readString(record?.targetUuid);
  if (!eventId || !targetUuid || !TIP_STATUS.has(record.status)) return null;
  return Object.freeze({ eventId, targetUuid, useId: readString(record.useId), status: record.status });
}
function typedAttack(value) {
  const record = entryOf(value);
  const targetUuid = readString(record?.targetUuid);
  if (!targetUuid) return null;
  return Object.freeze({ targetUuid, eventId: readString(record.eventId), moveEventId: readString(record.moveEventId),
    attackId: readString(record.attackId), activityUuid: readString(record.activityUuid) });
}
function typedKill(value) {
  const record = entryOf(value);
  const targetUuid = readString(record?.targetUuid);
  if (!targetUuid) return null;
  return Object.freeze({ eventId: readString(record.eventId), targetUuid, turnKey: readString(record.turnKey) });
}
function typedTurn(value) {
  const key = readString(entryOf(value)?.key);
  return key ? Object.freeze({ key, eventId: readString(value.eventId) }) : null;
}
function typedCouchArmed(value) {
  const record = entryOf(value);
  const useId = readString(record?.useId);
  if (!useId) return null;
  return Object.freeze({ useId, bonus: readWhole(record.bonus, 0, MAX_MOMENTUM) ?? 0, turnKey: readString(record.turnKey) });
}
function momentumOf(actor) {
  if (!getPoolDefinition('momentum')) return Object.freeze({ value: 0, max: MAX_MOMENTUM });
  const pool = getPool(actor, 'momentum');
  return Object.freeze({ value: readWhole(pool?.value, 0, MAX_MOMENTUM) ?? 0, max: MAX_MOMENTUM });
}
function typedStrike(actor, receipts, strike) {
  void actor;
  const momentum = readWhole(strike.result?.momentum, 0, MAX_MOMENTUM) ?? 0;
  const die = [6, 8, 10].includes(strike.result?.die) ? strike.result.die : 6;
  const attack = receipts.find(entry => entry.parentUseId === strike.id && entry.command === 'chargerStrikeAttack' && live(entry)) ?? null;
  const damage = receipts.find(entry => entry.parentUseId === strike.id && entry.command === 'chargerStrikeDamage' && live(entry)) ?? null;
  const miss = receipts.find(entry => entry.parentUseId === strike.id && entry.command === 'chargerStrikeMiss' && live(entry)) ?? null;
  return Object.freeze({ useId: strike.id, status: readString(strike.status) ?? 'applied', momentum, die,
    deathblow: strike.result?.deathblow === true, missReading: strike.result?.missReading === 'refundMiss' ? 'refundMiss' : 'attempt',
    activityUuid: readString(strike.result?.activityUuid), targetUuid: readString(strike.result?.targetUuid),
    resolvedMiss: strike.result?.resolvedMiss === true,
    attack: attack ? Object.freeze({ childId: attack.id, messageUuid: readString(attack.result?.messageUuid), total: readWhole(attack.result?.total) }) : null,
    damage: damage ? Object.freeze({ childId: damage.id, messageUuid: readString(damage.result?.messageUuid),
      total: readWhole(damage.result?.total), damageType: readString(damage.result?.damageType) }) : null,
    miss: miss ? Object.freeze({ childId: miss.id, refund: readWhole(miss.result?.refund) ?? 0 }) : null });
}
function typedGeirskogul(receipts, geir) {
  const collisions = receipts.filter(entry => entry.parentUseId === geir.id && entry.command === 'chargerGeirskogulCollision' && live(entry))
    .map(entry => Object.freeze({ useId: entry.id, kind: entry.result?.kind === 'object' ? 'object' : 'creature',
      otherUuid: readString(entry.result?.otherUuid), ally: entry.result?.ally === true, crash: entry.result?.crash === true,
      basis: entry.result?.basis === 'dealt' ? 'dealt' : entry.result?.basis === 'rolled' ? 'rolled' : null,
      amount: readWhole(entry.result?.amount), appliedAmount: readWhole(entry.result?.appliedAmount), status: readString(entry.status) ?? 'applied' }));
  return Object.freeze({ useId: geir.id, status: readString(geir.status) ?? 'applied', dc: readWhole(geir.result?.dc, 0, 60),
    momentumSpent: readWhole(geir.result?.momentumSpent, 0, MAX_MOMENTUM), targetUuid: readString(geir.result?.targetUuid),
    autoFail: geir.result?.autoFail === true, damageTotal: readWhole(geir.result?.damageTotal), collisions: Object.freeze(collisions) });
}

/**
 * Canonical, typed Charger state. `records` mirrors the persisted map layout for the event writer, while the
 * top-level fields are the validated arrays/objects downstream consumers and the tests use.
 * @returns {Readonly<object>}
 */
export function chargerProjection(actor) {
  const raw = objectOf(actor?.flags?.ak5e?.charger);
  const receipts = undoList(actor);
  const movement = typedMovement(raw.movement);
  const marks = [], marksByKey = {};
  for (const [key, value] of Object.entries(objectOf(raw.marks))) {
    if (UNSAFE_RECORD_KEY.has(key)) continue;
    const typed = typedMark(value);
    if (typed) { marks.push(typed); marksByKey[key] = typed; }
  }
  const opportunities = [], opportunitiesByKey = {};
  for (const [key, value] of Object.entries(objectOf(raw.tipOpportunities))) {
    if (UNSAFE_RECORD_KEY.has(key)) continue;
    const typed = typedOpportunity(value);
    if (typed) { opportunities.push(typed); opportunitiesByKey[key] = typed; }
  }
  const damaged = {};
  for (const [key, value] of Object.entries(objectOf(raw.damaged))) if (value === true && !UNSAFE_RECORD_KEY.has(key)) damaged[key] = true;
  const strikes = receipts.filter(entry => entry.command === 'chargerMomentousStrike' && live(entry))
    .map(entry => typedStrike(actor, receipts, entry));
  const geirskogul = receipts.filter(entry => entry.command === 'chargerGeirskogul' && live(entry))
    .map(entry => typedGeirskogul(receipts, entry));
  const couchReceipt = receipts.filter(entry => entry.command === 'chargerCouch' && live(entry)).at(-1) ?? null;
  const couchArmed = typedCouchArmed(raw.couchArmed);
  const couch = couchReceipt || couchArmed ? Object.freeze({ useId: couchReceipt?.id ?? couchArmed?.useId ?? null,
    bonus: readWhole(couchArmed?.bonus ?? couchReceipt?.result?.bonus, 0, MAX_MOMENTUM) ?? 0,
    usedTurnKey: readString(couchReceipt?.result?.useTurnKey), armedForTurnKey: couchArmed?.turnKey ?? null,
    spent: Boolean(couchReceipt) && receipts.some(entry => entry.parentUseId === couchReceipt.id && entry.command === 'chargerCouchSpent' && live(entry)),
    snapshotReading: couchReceipt?.result?.snapshotReading === 'afterGain' ? 'afterGain' : 'beforeGain' }) : null;
  const renewTurn = readString(raw.renewTurn);
  const records = Object.freeze({ movement, marks: Object.freeze(marksByKey), damaged: Object.freeze(damaged),
    tipOpportunities: Object.freeze(opportunitiesByKey), lastKill: typedKill(raw.lastKill), lastMovedAttack: typedAttack(raw.lastMovedAttack),
    lastQualifiedAttack: typedAttack(raw.lastQualifiedAttack), turn: typedTurn(raw.turn), renewTurn,
    couchArmed, expiredAtTurnStart: readString(raw.expiredAtTurnStart), geirskogulUsed: raw.geirskogulUsed === true });
  return Object.freeze({ actorUuid: readString(actor?.uuid), level: level(actor), momentum: momentumOf(actor), movement,
    marks: Object.freeze(marks), tipOpportunities: Object.freeze(opportunities), couch,
    lastKill: records.lastKill, lastMovedAttack: records.lastMovedAttack, lastQualifiedAttack: records.lastQualifiedAttack,
    turnKey: records.turn?.key ?? null, renewTurn, geirskogulUsed: raw.geirskogulUsed === true,
    native: Object.freeze({ strikes: Object.freeze(strikes), geirskogul: Object.freeze(geirskogul) }), records });
}
const state = actor => chargerProjection(actor).records;

/* ---------------------------------------------------------------- strict whole-number input */
/** A canonical whole number, or null when the value is not one. Undefined is never accepted. */
function strictWholeValue(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  }
  return null;
}
/** Numbers are always accepted as whole numbers; canonical digit strings only when `allowString` names a dialog source. */
function strictWhole(value, label, { allowString = false } = {}) {
  need(value !== undefined, `${label} is required.`);
  const number = typeof value === 'string' && !allowString ? null : strictWholeValue(value);
  need(number !== null, `${label} must be a whole number of 0 or more.`);
  return number;
}

/* ---------------------------------------------------------------- readings through the GM ruling API */
function recordedRuling(actor, key) {
  const record = vanguardState(actor).rulings?.[key];
  return record && typeof record.source === 'string' && record.source.trim().length > 0 && record.value !== undefined
    ? record.value : undefined;
}
/** Recorded GM ruling -> the per-use reading -> the plan's existing default. Unsupported values are technical errors. */
function resolveChargerReading(actor, key, data, fallback) {
  const definition = readings[key];
  need(definition, `The ${key} reading is not registered.`);
  const explicit = data && typeof data === 'object' ? (data.readings?.[key] ?? data.reading) : undefined;
  const ruling = recordedRuling(actor, key);
  const resolved = resolveReading(ruling, explicit === undefined ? fallback : explicit, key, definition.label, definition.options);
  need(definition.options.some(option => option.value === resolved.value), `The recorded ${definition.label} reading is not supported.`);
  return { value: resolved.value, source: ruling !== undefined ? 'ruling' : explicit === undefined ? 'default' : resolved.source,
    label: definition.options.find(option => option.value === resolved.value)?.label ?? String(resolved.value) };
}

function damageType(value) {
  const text = str(value);
  return text && DAMAGE_TYPES.has(text) ? text : 'slashing';
}
function activityOf(event) {
  const raw = event?.raw?.subject;
  if (raw && typeof raw === 'object') return raw;
  return entryOf(resolve(str(event?.activityUuid)));
}
function activityMode(activity) {
  return str(activity?.actionType) ?? str(activity?.attack?.type) ?? str(activity?.system?.actionType);
}
function isMeleeActivity(activity) {
  const mode = activityMode(activity);
  return mode === null || /^m[ws]ak$/.test(mode);
}
function activityWeaponType(activity, roll) {
  const optionTypes = [roll?.options?.type, ...(Array.isArray(roll?.options?.types) ? roll.options.types : [])].filter(Boolean);
  const itemTypes = activity?.item?.system?.damage?.base?.types ?? activity?.item?.system?.damage?.types ?? [];
  const partTypes = values(activity?.damage?.parts).flatMap(part => part?.types ?? []);
  for (const candidate of [...optionTypes, ...itemTypes, ...partTypes]) {
    if (DAMAGE_TYPES.has(candidate)) return candidate;
  }
  return 'slashing';
}

function poolUpdate(actor, receipt, value) {
  const current = getPool(actor, 'momentum');
  const after = Math.max(0, Math.min(MAX_MOMENTUM, value));
  const path = 'flags.ak5e.resourcePools.momentum.value';
  (receipt.resources ??= []).push({ pool: 'momentum', path, before: current.value, after, max: MAX_MOMENTUM, label: 'Momentum' });
  return { [path]: after };
}

/* ---------------------------------------------------------------- shared flag reads */
/** Read a dotted `flags.…` path without trusting prototype-shaped segments. */
function flagAt(source, path) {
  if (typeof path !== 'string' || !path.startsWith('flags.')) return undefined;
  let cursor = { flags: source?.flags };
  for (const part of path.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}
/** A point-in-time read of the shared Actor document, so a claim fold never trusts a plan-time snapshot. */
async function freshChargerScope(actor) {
  try {
    const fresh = await globalThis.fromUuid?.(actor?.uuid);
    if (fresh && (fresh.documentName === 'Actor' || fresh.uuid === actor?.uuid)) return fresh;
  } catch { /* a stale scope still heals on the next read */ }
  return actor;
}
const momentumValue = source => Math.max(0, Math.min(MAX_MOMENTUM, readWhole(getPool(source, 'momentum').value, 0, MAX_MOMENTUM) ?? 0));

/* ---------------------------------------------------------------- Renewing Momentum claims
 * Every confirmed kill publishes its own dotted claim before the Momentum write, so Foundry's recursive flag
 * merge keeps concurrent claims from two clients of the same Charger. The Turn's single gain is granted by the
 * anchor: the claim whose confirmSeq equals the per-Turn minimum reserved seq (turnMin). Only that anchor writes
 * the absolute Momentum total; every other claim publishes with share 0 and never writes. Undo subtracts only
 * the recorded share. Claims remain readable until the Turn start clears the map. */
const RENEW_CLAIM_ROOT = 'flags.ak5e.charger.renewClaims';
const RENEW_SETTLE_ATTEMPTS = 2;
const RENEW_COUNTER_KEY = 'chargerRenewConfirmSeq';
const RENEW_TURN_MIN_KEY = 'chargerRenewTurnMin';
const RENEW_SOCKET_EVENT = 'module.ak5e';

/** Serialize elected-GM requests per realm. World flags, not these local queues, arbitrate browser handover. */
const gmReservationQueue = new WeakMap();
const legacyRequestCache = new WeakMap();
const legacyTurnMins = new WeakMap();
const RENEW_RESERVATION_KEY = 'chargerRenewReservations';
function electedGM() {
  const gm = globalThis.game?.users?.activeGM;
  return gm?.id ? gm : null;
}
function isElectedGM() {
  const gm = electedGM();
  return Boolean(gm && globalThis.game?.user?.isGM && globalThis.game.user.id === gm.id);
}
const reservationKey = (requestId, turnKey) => `${turnKey}::${requestId}`;
function legacyMap(store) {
  let map = store.get(globalThis.game);
  if (!map) { map = new Map(); store.set(globalThis.game, map); }
  return map;
}
/** Fresh World snapshots matter: a handover replaces the GM's realm, not the shared flags. Never silently
 * substitute a stale realm cache when a World UUID exists; its flags arbitrate every client. */
async function renewWorld() {
  const local = globalThis.game?.world;
  if (!local || (typeof local.update !== 'function' && typeof local.getFlag !== 'function')) return null;
  if (typeof local.uuid === 'string' && local.uuid) {
    try {
      const fresh = await globalThis.fromUuid?.(local.uuid);
      if (fresh && (fresh.documentName === 'World' || fresh.uuid === local.uuid) &&
          (typeof fresh.update === 'function' || typeof fresh.getFlag === 'function')) return fresh;
    } catch { return null; }
    return null;
  }
  return local;
}
async function reserveDurableReservation(world, requestId, turnKey, attempts = 2) {
  let latest = world;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!latest) return null;
    const entry = durableReservation(latest, requestId, turnKey);
    if (entry) return { world: latest, entry };
    latest = await renewWorld();
  }
  return null;
}
function worldFlag(world, key) {
  return world?.getFlag?.('ak5e', key) ?? flagAt(world, `flags.ak5e.${key}`);
}
function durableTurnMin(world, turnKey) {
  const keyed = worldFlag(world, `${RENEW_TURN_MIN_KEY}.${opaqueKey(turnKey)}`);
  if (readWhole(keyed) !== null) return keyed;
  // Accept the literal root spelling as well; dotted writes and real Foundry reads produce this nested shape.
  const union = entryOf(worldFlag(world, RENEW_TURN_MIN_KEY));
  return readWhole(union?.[opaqueKey(turnKey)]);
}
function durableReservation(world, requestId, turnKey) {
  const key = reservationKey(requestId, turnKey), hash = opaqueKey(key);
  const record = entryOf(worldFlag(world, `${RENEW_RESERVATION_KEY}.${hash}`)) ??
    entryOf(entryOf(worldFlag(world, RENEW_RESERVATION_KEY))?.[hash]);
  if (record?.requestId !== requestId || record.turnKey !== turnKey ||
      readWhole(record.seq) === null || readWhole(record.turnMin) === null) return null;
  return { seq: record.seq, turnMin: record.turnMin };
}
/** Merge every durable candidate, never letting a stale higher minimum hide the earliest confirmed claim. */
function persistedTurnMin(world, turnKey, fallback = null) {
  const minima = [durableTurnMin(world, turnKey)];
  const reservations = entryOf(worldFlag(world, RENEW_RESERVATION_KEY)) ?? {};
  for (const record of Object.values(reservations)) {
    if (record?.turnKey !== turnKey || readWhole(record.turnMin) === null) continue;
    minima.push(record.turnMin);
    if (readString(record.requestId) && readWhole(record.seq) !== null) {
      const dotted = durableReservation(world, record.requestId, turnKey);
      if (dotted) minima.push(dotted.turnMin);
    }
  }
  if (readWhole(fallback) !== null) minima.push(fallback);
  const valid = minima.filter(value => readWhole(value) !== null);
  return valid.length ? Math.min(...valid) : null;
}
async function freshTurnMin(turnKey, fallback = null) {
  const world = await renewWorld();
  return world ? persistedTurnMin(world, turnKey, fallback) : legacyMap(legacyTurnMins).get(turnKey) ?? fallback;
}
function socketEmit(request) {
  return new Promise((resolve, reject) => {
    const socket = globalThis.game?.socket;
    if (!socket) { reject(new Error('No socket available.')); return; }
    socket.emit(RENEW_SOCKET_EVENT, request, (response) => {
      if (response && Number.isFinite(response.confirmSeq)) resolve(response);
      else reject(new Error('GM reservation failed.'));
    });
  });
}
/** Only the elected GM allocates. Non-GMs use the socket; an absent socket/GM means pending -1, never local seq 1. */
async function reserveConfirmSeq(requestId, turnKey) {
  if (!electedGM() || !readString(requestId) || !readString(turnKey)) return null;
  if (!isElectedGM()) {
    if (!globalThis.game?.socket) return null;
    try {
      const response = await socketEmit({ action: 'chargerRenewReserve', requestId, turnKey });
      const seq = Number(response.confirmSeq), turnMin = Number(response.turnMin);
      if (readWhole(seq) === null || readWhole(turnMin) === null || turnMin > seq) return null;
      const world = await renewWorld();
      const confirmed = await reserveDurableReservation(world, requestId, turnKey);
      // With a World backend, a reply alone is insufficient: the fresh request record must agree.
      if (world) {
        if (!confirmed || confirmed.entry.seq !== seq || confirmed.entry.turnMin > turnMin) return null;
        const freshMin = persistedTurnMin(confirmed.world, turnKey, confirmed.entry.turnMin);
        return { seq, turnMin: Math.min(turnMin, freshMin ?? turnMin) };
      }
      const freshMin = await freshTurnMin(turnKey, turnMin);
      return { seq, turnMin: Math.min(turnMin, freshMin ?? turnMin) };
    } catch { return null; }
  }
  return gmLocalReserve(requestId, turnKey);
}
/** GM-local serialized reservation with durable per-request and per-Turn records. */
async function gmLocalReserve(requestId, turnKey) {
  need(readString(requestId) && readString(turnKey), 'Invalid Renewing Momentum reservation.');
  const cacheKey = reservationKey(requestId, turnKey);
  let queue = gmReservationQueue.get(globalThis.game);
  if (!queue) { queue = Promise.resolve(); gmReservationQueue.set(globalThis.game, queue); }
  const result = queue.then(async () => {
    let world = await renewWorld();
    const cache = legacyMap(legacyRequestCache);
    // Compatibility is limited to test hosts without a World document; real World flags never consult this cache.
    if (!world && cache.has(cacheKey)) return cache.get(cacheKey);
    const existing = world ? durableReservation(world, requestId, turnKey) : null;
    if (existing) return { ...existing, turnMin: persistedTurnMin(world, turnKey, existing.turnMin) ?? existing.turnMin };
    const currentValue = world ? worldFlag(world, RENEW_COUNTER_KEY) : globalThis.game?.settings?.get?.('ak5e', RENEW_COUNTER_KEY);
    const legacyValue = globalThis.game?.settings?.get?.('ak5e', RENEW_COUNTER_KEY);
    const persisted = currentValue === false || currentValue === undefined ? 0 : readWhole(currentValue);
    const legacy = legacyValue === false || legacyValue === undefined ? 0 : readWhole(legacyValue);
    if (persisted === null || legacy === null) throw new Error('Renewing Momentum sequence is unavailable.');
    // Migrate an existing settings counter into World flags without moving backwards after handover.
    const current = world ? Math.max(persisted, legacy) : legacy;
    if (!readWhole(current + 1)) throw new Error('Renewing Momentum sequence is exhausted.');
    const next = current + 1;
    if (world) await world.update({ [`flags.ak5e.${RENEW_COUNTER_KEY}`]: next });
    else await globalThis.game.settings.set('ak5e', RENEW_COUNTER_KEY, next);
    const previousMin = world ? persistedTurnMin(world, turnKey) : legacyMap(legacyTurnMins).get(turnKey) ?? null;
    const turnMin = previousMin === null ? next : Math.min(previousMin, next);
    if (!world) {
      legacyMap(legacyTurnMins).set(turnKey, turnMin);
      const entry = { seq: next, turnMin };
      cache.set(cacheKey, entry);
      return entry;
    }
    const reservationPath = `flags.ak5e.${RENEW_RESERVATION_KEY}.${opaqueKey(cacheKey)}`;
    const turnMinPath = `flags.ak5e.${RENEW_TURN_MIN_KEY}.${opaqueKey(turnKey)}`;
    // Keep the existing setting for recovery compatibility, but the World record is authoritative for new reservations.
    await globalThis.game?.settings?.set?.('ak5e', RENEW_COUNTER_KEY, next);
    await world.update({ [turnMinPath]: turnMin, [reservationPath]: { requestId, turnKey, seq: next, turnMin } });
    // A delayed callback may run before another realm's World update becomes visible. Retry once, and verify
    // the actual request ID/seq, rather than accepting whichever record shares this Turn.
    const confirmed = await reserveDurableReservation(world, requestId, turnKey);
    if (!confirmed || confirmed.entry.seq !== next) throw new Error('Renewing Momentum reservation was not persisted.');
    if (durableTurnMin(confirmed.world, turnKey) === null) throw new Error('Renewing Momentum Turn minimum was not persisted.');
    // A fresh lower minimum wins. Never raise it from this reservation's older response.
    return { seq: next, turnMin: persistedTurnMin(confirmed.world, turnKey, turnMin) ?? turnMin };
  });
  gmReservationQueue.set(globalThis.game, result.catch(() => {}));
  return result;
}
/** GM-side socket handler: durable request IDs survive GM handover. */
async function gmHandleReservation(request) {
  if (!isElectedGM()) return { requestId: request?.requestId, error: 'Only the elected GM may reserve.' };
  const requestId = readString(request?.requestId), turnKey = readString(request?.turnKey);
  if (!requestId || !turnKey) return { requestId, error: 'Invalid Renewing Momentum reservation.' };
  try {
    const { seq, turnMin } = await gmLocalReserve(requestId, turnKey);
    return { requestId, confirmSeq: seq, turnMin };
  } catch { return { requestId, error: 'Renewing Momentum reservation was not persisted.' }; }
}

function typedRenewClaim(key, value) {
  const record = entryOf(value);
  const claimId = readString(record?.claimId), turnKey = readString(record?.turnKey);
  const before = readWhole(record?.before, 0, MAX_MOMENTUM);
  const at = readWhole(record?.at), confirmSeq = readWhole(record?.confirmSeq, -1);
  if (!claimId || claimId !== readString(record?.useId) || !turnKey || before === null || at === null || confirmSeq === null || record?.grant !== 1) return null;
  return Object.freeze({ key, claimId, turnKey, before, at, confirmSeq, eventId: readString(record.eventId) });
}
/** Live claims for one Turn: a claim whose receipt was undone no longer reserves the Turn's gain. */
function liveRenewClaims(source, turnKey) {
  const bucket = objectOf(flagAt(source, `${RENEW_CLAIM_ROOT}.${opaqueKey(turnKey)}`));
  const claims = [];
  for (const [key, value] of Object.entries(bucket)) {
    if (UNSAFE_RECORD_KEY.has(key)) continue;
    const claim = typedRenewClaim(key, value);
    if (!claim || claim.turnKey !== turnKey) continue;
    const receipt = vanguardUses.receipt(source, claim.claimId);
    if (receipt?.status === 'undone') continue;
    claims.push(claim);
  }
  return claims;
}
/**
 * Publish this kill's claim, then write Momentum only when this claim is the Turn's anchor.
 * Anchor = the claim whose reserved seq equals the per-Turn minimum (turnMin).
 * No GM → seq -1 (pending, never writes). Non-anchor → share 0, no write.
 * Returns the share this use actually added (0 or 1) for undo.
 */
async function settleRenewTurn(actor, receipt, turnKey, eventId) {
  const claimId = receipt.id;
  const claimPath = `${RENEW_CLAIM_ROOT}.${opaqueKey(turnKey)}.${opaqueKey(claimId)}`;
  const before = momentumValue(actor);
  const at = receipt.createdAt;
  need(readWhole(at) !== null, 'A Renewing Momentum claim needs its confirmation time.');

  const reservation = await reserveConfirmSeq(claimId, turnKey).catch(() => null);
  const isPending = reservation === null;
  const seq = isPending ? -1 : reservation.seq;
  const turnMin = isPending ? null : reservation.turnMin;

  const claim = { claimId, useId: claimId, eventId: typeof eventId === 'string' ? eventId : null, turnKey,
    at, confirmSeq: seq, before, grant: 1 };

  try {
    for (let attempt = 0; attempt < RENEW_SETTLE_ATTEMPTS; attempt += 1) {
      const scope = await freshChargerScope(actor);
      const writer = typeof actor?.update === 'function' ? actor : scope;
      // Publish claim if not already persisted.
      if (entryOf(flagAt(scope, claimPath))?.claimId !== claimId) {
        try { await writer.update({ [claimPath]: claim }); } catch { continue; }
      }
      const fresh = await freshChargerScope(actor);
      if (!liveRenewClaims(fresh, turnKey).some(entry => entry.claimId === claimId)) continue;
      // Pending claims never grant.
      if (isPending) return { claimPath, turnKey, share: 0 };
      // Settler rule: only the claim whose seq equals the per-Turn minimum writes.
      if (seq !== turnMin) return { claimPath, turnKey, share: 0 };
      // Re-read the durable union before the grant: this realm may have received a stale reservation response.
      const latestMin = await freshTurnMin(turnKey, turnMin);
      if (latestMin !== null && latestMin < seq) return { claimPath, turnKey, share: 0 };
      const expected = Math.min(MAX_MOMENTUM, before + 1);
      const appliedGain = Math.max(0, expected - before);
      const current = momentumValue(fresh);
      let didWritePool = false;
      if (current === before && current < expected) {
        try { await writer.update({ 'flags.ak5e.resourcePools.momentum.value': expected }); didWritePool = true; } catch { continue; }
      }
      // Confirm both the pool and the anchor from fresh documents. An anchor change retries without granting twice.
      const confirmedScope = await freshChargerScope(actor);
      const confirmed = momentumValue(confirmedScope);
      const confirmedMin = await freshTurnMin(turnKey, turnMin);
      if (confirmedMin !== null && confirmedMin < seq) return { claimPath, turnKey, share: 0 };
      // Only credit the renewShare when THIS receipt's own pool write was performed. A concurrent
      // legal gain that already brought the pool to expected must not be claimed by undo later.
      if (appliedGain > 0 && confirmed >= expected && didWritePool) {
        return { claimPath, turnKey, share: appliedGain };
      }
      if (confirmed >= expected || appliedGain === 0 || confirmed !== before) return { claimPath, turnKey, share: 0 };
    }
    return { claimPath, turnKey, share: 0 };
  } catch { return { claimPath, turnKey, share: 0 }; }
}

/**
 * Heal pending claims for one Turn: when a GM is now reachable, assign real seqs to
 * pending (seq -1) claims, settle the anchor, and update the stored receipt.
 * Called before chargerEvent re-runs so an offline retry can heal on GM reconnect.
 */
async function healPendingRenewClaims(actor, turnKey) {
  if (!electedGM()) return;
  const bucket = objectOf(flagAt(actor, `${RENEW_CLAIM_ROOT}.${opaqueKey(turnKey)}`));
  const pending = [];
  for (const [key, value] of Object.entries(bucket)) {
    if (UNSAFE_RECORD_KEY.has(key)) continue;
    const claim = typedRenewClaim(key, value);
    if (!claim || claim.turnKey !== turnKey || claim.confirmSeq !== -1) continue;
    const receipt = vanguardUses.receipt(actor, claim.claimId);
    if (!receipt || receipt.status === 'undone') continue;
    pending.push(claim);
  }
  for (const claim of pending) {
    const reservation = await reserveConfirmSeq(claim.claimId, turnKey);
    if (!reservation) continue;
    const { seq, turnMin } = reservation;
    const latestMin = await freshTurnMin(turnKey, turnMin);
    const claimPath = `${RENEW_CLAIM_ROOT}.${opaqueKey(turnKey)}.${opaqueKey(claim.claimId)}`;
    const updatedClaim = { claimId: claim.claimId, useId: claim.claimId, eventId: claim.eventId, turnKey,
      at: claim.at, confirmSeq: seq, before: claim.before, grant: 1 };
    try { await actor.update({ [claimPath]: updatedClaim }); } catch { continue; }
    // Settle: only the anchor writes.
    if (seq !== turnMin || latestMin !== null && latestMin < seq) continue;
    const fresh = await freshChargerScope(actor);
    const expected = Math.min(MAX_MOMENTUM, claim.before + 1);
    const appliedGain = Math.max(0, expected - claim.before);
    const current = momentumValue(fresh);
    let didWritePool = false;
    if (current === claim.before && current < expected) {
      try { await actor.update({ 'flags.ak5e.resourcePools.momentum.value': expected }); didWritePool = true; } catch { continue; }
    }
    const confirmedMin = await freshTurnMin(turnKey, turnMin);
    if (confirmedMin !== null && confirmedMin < seq) continue;
    // Update the stored receipt's renewShare. Publish through the merge-safe per-receipt outbox
    // FIRST (a dotted key), so a concurrent whole-array write from another realm cannot destroy
    // the share. Then update the main undo array under a readback-merge loop: if a racing receipt
    // landed between our fresh read and the whole-array write, the outbox union in readState
    // recovers it on the next iteration, and the loop re-merges instead of clobbering.
    const receipt = vanguardUses.state(actor).undo.find(entry => entry.id === claim.claimId);
    if (receipt && receipt.renewShare === 0) {
      const confirmedScope = await freshChargerScope(actor);
      const confirmed = momentumValue(confirmedScope);
      // Only credit the renewShare when THIS heal's own pool write was performed (R2 fix).
      if (appliedGain > 0 && confirmed >= expected && didWritePool) {
        const updated = structuredClone(receipt);
        updated.renewShare = appliedGain;
        updated.result = { ...updated.result, renewMomentum: appliedGain };
        // 1. Merge-safe outbox publish (dotted per-receipt key).
        await actor.update({
          [`flags.ak5e.vanguardUsesOut.${opaqueKey(claim.claimId)}`]: { receipt: updated, updates: {} },
        });
        // 2. Merge into the main undo array. Re-read state fresh each attempt so any receipt
        //    published through the outbox by a racing realm is carried into the rewrite.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const freshState = vanguardUses.state(actor);
          const nextUndo = freshState.undo.map(entry => entry.id === claim.claimId ? updated : entry);
          await actor.update({ 'flags.ak5e.vanguardUses.undo': nextUndo });
          const after = vanguardUses.state(actor);
          const myEntry = after.undo.find(e => e.id === claim.claimId);
          // Every receipt the fresh read carried must still be present after the write; if a
          // racing whole-array write from another realm clobbered us, retry with a new merge.
          const intact = myEntry?.renewShare === appliedGain
            && freshState.undo.every(e => after.undo.some(c => c.id === e.id));
          if (intact) break;
        }
      }
    }
  }
}

/* ---------------------------------------------------------------- plan record paths */
const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;
const RECORD_ROOTS = new Set(['movement', 'lastMovedAttack', 'lastQualifiedAttack', 'lastKill', 'turn', 'renewTurn', 'couchArmed',
  'expiredAtTurnStart', 'marks', 'damaged', 'tipOpportunities', 'renewClaims']);
function recordPath(relative) {
  const parts = String(relative).split('.');
  need(parts.length >= 1 && parts.length <= 2 && parts.every(part => SAFE_SEGMENT.test(part)) && RECORD_ROOTS.has(parts[0]), 'Invalid Charger record path.');
  return `flags.ak5e.charger.${parts.join('.')}`;
}

function strikeResult(actor, strike) {
  return { momentum: Number(strike?.result?.momentum ?? 0), die: Number(strike?.result?.die ?? 6) };
}

const MISS_READING_LABELS = Object.freeze({
  attempt: 'Attempt: the Momentum is spent even if the attack misses',
  refundMiss: 'Refund: a confirmed miss refunds this spend once'
});
const SUCCESS_READING_LABELS = Object.freeze({
  preventsPush: 'Prevents the push: a successful save stops the drive-back',
  tableContinuation: 'Table continuation: a successful save still continues the push'
});

/* ---------------------------------------------------------------- plans */
const plans = {
  chargerCouch(actor, _state, data) {
    ensureNativeHooks();
    const snapshotReading = resolveChargerReading(actor, 'chargerCouchSnapshot', data, 'beforeGain');
    const snapshot = snapshotReading.value;
    return { title: 'Couch', warnings: [], apply(_next, receipt) {
      const before = getPool(actor, 'momentum').value;
      const bonus = snapshot === 'afterGain' ? Math.min(MAX_MOMENTUM, before + 1) : before;
      receipt.result = { momentumBefore: before, bonus, useTurnKey: currentTurnKey(), snapshotReading: snapshot };
      receipt.reading = snapshotReading.label;
      receipt.readingSource = snapshotReading.source;
      receipt.summary = `Couch: Speed 0 until the beginning of your next Turn; during that Turn Speed +10 feet and your first Melee Attack Roll gets +${bonus} (the Momentum snapshot taken ${snapshot === 'afterGain' ? 'after' : 'before'} Couch's gain).`;
      receipt.manualSteps = ['Track both Speed phases yourself. The first Melee Attack Roll of your next Turn receives the bonus automatically from your own roll.'];
      return poolUpdate(actor, receipt, before + 1);
    } };
  },
  chargerCouchSpent(actor, _state, data) {
    const couch = vanguardUses.receipt(actor, data.couchId);
    need(couch?.command === 'chargerCouch' && live(couch), 'The Couch must remain active.');
    if (child(actor, couch.id, 'chargerCouchSpent')) return { title: 'Couch: first melee attack', warnings: [], apply() { return {}; } };
    return { title: 'Couch: first melee attack', warnings: [],
      undoNotes: () => ['The attack roll already made keeps its Couch bonus. Undoing this only makes the bonus available to your next melee attack roll.'],
      apply(_next, receipt) {
        receipt.parentUseId = couch.id;
        receipt.result = { couchId: couch.id, bonus: Number(couch.result?.bonus ?? 0), activityUuid: str(data.activityUuid) };
        receipt.summary = `Couch bonus +${receipt.result.bonus} added to the first Melee Attack Roll of the Turn.`;
        return {};
      } };
  },
  chargerMomentousStrike(actor, _state, data) {
    ensureNativeHooks();
    const missReading = resolveChargerReading(actor, 'chargerMomentumOnMiss', data, 'attempt');
    const reading = missReading.value;
    const activityUuid = data.activityUuid === undefined ? null : str(data.activityUuid);
    need(data.activityUuid === undefined || activityUuid, 'The nominated source activity must be a non-empty ID.');
    const targetUuid = data.targetUuid === undefined ? null : str(data.targetUuid);
    need(data.targetUuid === undefined || targetUuid, 'The nominated target must be a non-empty ID.');
    return { title: 'Momentous Strike', get warnings() {
      return getPool(actor, 'momentum').value > 0 ? [] : [{ id: 'noMomentum', text: 'You have no Momentum: this Momentous Strike adds no damage dice.' }];
    }, previewTargets: targetUuid ? [{ uuid: targetUuid, name: nameOf(targetUuid) }] : [], apply(_next, receipt) {
      const amount = getPool(actor, 'momentum').value, lvl = level(actor), die = lvl >= 14 ? 10 : lvl >= 7 ? 8 : 6;
      const deathblow = lvl >= 10 && amount >= 5;
      receipt.summary = `Spend ${amount} Momentum on a single attack: +${amount}d${die} Weapon Damage on a hit. ${deathblow ? 'On a hit this attack ignores Resistances.' : ''} Miss reading: ${MISS_READING_LABELS[reading]}.`.trim();
      receipt.reading = missReading.label;
      receipt.readingSource = missReading.source;
      receipt.result = { momentum: amount, die, deathblow, turnKey: currentTurnKey(), missReading: reading, activityUuid, targetUuid };
      // The canonical card has no competing generic Roll: the dice enter the owner's native Damage roll (C06/C07).
      // The legacy `charger:` descriptor keeps its historical owner-clicked feature roll for compatibility.
      if (amount && data.legacyFeatureRoll === true) { receipt.formula = `${amount}d${die}`; receipt.rollLabel = 'Additional Weapon Damage'; }
      receipt.manualSteps = [`Make the single weapon attack with its native control, then click Damage on that card: ${amount}d${die} is added to the weapon damage roll. Dice are rolled only by you.`];
      return poolUpdate(actor, receipt, 0);
    } };
  },
  chargerStrikeAttack: (actor, _state, data) => nativeStrikeRecord(actor, data, 'attack'),
  chargerStrikeDamage: (actor, _state, data) => nativeStrikeRecord(actor, data, 'damage'),
  chargerPushOnThrough(actor) {
    const S = state(actor), kill = entryOf(S.lastKill);
    const warnings = [];
    if (!kill) warnings.push({ id: 'kill', text: 'No creature you reduced to 0 Hit Points on this Turn is recorded. Confirm that you did.' });
    else if (S.turn?.key && kill.turnKey !== S.turn.key) warnings.push({ id: 'kill', text: 'The recorded 0 Hit Point reduction was not on your current Turn. Confirm that you reduced a creature to 0 Hit Points on your Turn.' });
    const killEventId = str(kill?.eventId) ?? null, turnKey = currentTurnKey();
    const liveUses = undoList(actor).filter(entry => entry.command === 'chargerPushOnThrough' && live(entry));
    need(!(killEventId && liveUses.some(entry => entry.result?.killEventId === killEventId)),
      'That kill already granted its Push on Through Bonus Action; undo the earlier use only if it did not happen.');
    need(turnKey === null || !liveUses.some(entry => entry.result?.turnKey === turnKey),
      'Push on Through is one Bonus Action per Turn; this Turn already used it.');
    return { title: 'Push on Through', warnings, apply(_next, receipt) {
      receipt.result = { killEventId, killedUuid: kill?.targetUuid ?? null, turnKey };
      receipt.summary = 'Make one melee weapon attack as a Bonus Action this Turn using its native control.';
      return {};
    } };
  },
  chargerGeirskogul: (actor, _state, data) => geirskogulPlan(actor, data),
  chargerGeirskogulCollision: (actor, _state, data) => collisionPlan(actor, data),
  chargerStrikeApply: (actor, _state, data) => strikeApplyPlan(actor, data),
  chargerStrikeMiss: (actor, _state, data) => strikeMissPlan(actor, data),
  chargerCollisionApply: (actor, _state, data) => collisionApplyPlan(actor, data),
  chargerEvent(actor, _state, data) {
    const set = data.set && typeof data.set === 'object' && !Array.isArray(data.set) ? data.set : {};
    const updates = {};
    for (const [relative, value] of Object.entries(set)) {
      need(value === null || ['string', 'number', 'boolean', 'object'].includes(typeof value), 'Invalid Charger record value.');
      updates[recordPath(relative)] = value === null ? null : structuredClone(value);
    }
    const gain = data.gain === undefined ? 0 : data.gain;
    need(Number.isInteger(gain) && gain >= 0 && gain <= MAX_MOMENTUM, 'Invalid Momentum gain.');
    need(data.setMomentum === undefined || (Number.isInteger(data.setMomentum) && data.setMomentum >= 0 && data.setMomentum <= MAX_MOMENTUM), 'Invalid Momentum amount.');
    need(data.tip === undefined || typeof data.tip === 'boolean', 'Invalid Tip opportunity marker.');
    const warnings = data.warnings === undefined ? [] : data.warnings;
    need(Array.isArray(warnings) && warnings.every(warning => warning && typeof warning.id === 'string' && typeof warning.text === 'string'),
      'Invalid Charger prerequisite warnings.');
    const markMultiplicity = data.markMultiplicity === undefined ? null : str(data.markMultiplicity);
    need(data.markMultiplicity === undefined || ['perTarget', 'latestOnly'].includes(markMultiplicity), 'Invalid multiple-Mark reading.');
    const eventId = str(data.eventId);
    const tipTargetUuid = data.tip === true ? str(data.tipTargetUuid) : null;
    need(data.tip !== true || (eventId && tipTargetUuid), 'A Tip opportunity needs its source event and target.');
    const renewTurnKey = data.renewTurnKey === undefined ? null : str(data.renewTurnKey);
    need(data.renewTurnKey === undefined || renewTurnKey, 'A Renewing Momentum claim needs a non-empty Turn key.');
    return { title: String(data.title ?? 'Charger event').slice(0, 80), warnings: structuredClone(warnings), async apply(_next, receipt) {
      receipt.summary = String(data.summary ?? data.title ?? 'Charger event').slice(0, 300);
      receipt.result = { recorded: true, kind: str(data.kind), eventId, sourceKill: data.sourceKill === true, tip: data.tip === true };
      if (markMultiplicity) {
        receipt.result.markMultiplicity = markMultiplicity;
        receipt.result.markMultiplicitySource = str(data.markMultiplicitySource) ?? 'default';
        receipt.reading = readings.chargerMarkMultiplicity.options.find(option => option.value === markMultiplicity)?.label ?? markMultiplicity;
        receipt.readingSource = receipt.result.markMultiplicitySource;
      }
      if (str(data.parentUseId)) receipt.parentUseId = data.parentUseId;
      const writes = { ...updates };
      if (data.tip === true) {
        writes[`flags.ak5e.charger.tipOpportunities.${opaqueKey(eventId)}`] = { targetUuid: tipTargetUuid, eventId, status: 'available', useId: receipt.id };
      }
      if (data.setMomentum !== undefined) Object.assign(writes, poolUpdate(actor, receipt, data.setMomentum));
      else if (gain) Object.assign(writes, poolUpdate(actor, receipt, getPool(actor, 'momentum').value + gain));
      else if (data.gain === 0 && data.kind === 'initiative') Object.assign(writes, poolUpdate(actor, receipt, getPool(actor, 'momentum').value));
      if (renewTurnKey) {
        const renew = await settleRenewTurn(actor, receipt, renewTurnKey, eventId);
        receipt.renewClaimPath = renew.claimPath;
        receipt.renewShare = renew.share;
        receipt.result.renewMomentum = renew.share;
        // The trigger is consumed for this Turn even when the pool is already at its cap.
        writes[recordPath('renewTurn')] = renewTurnKey;
        if (renew.share > 0) {
          receipt.summary = `${receipt.summary} Renewing Momentum: gain 1 Momentum.`.trim();
          receipt.result.renewMomentum = renew.share;
        }
      }
      return writes;
    } };
  }
};

/** Undo of a Mark map entry is prior-live aware: a later Mark that superseded it is left alone. */
plans.chargerEvent.undoUpdates = (actor, _state, receipt) => {
  const updates = {};
  const renewPath = str(receipt.renewClaimPath);
  if (renewPath) {
    const claim = entryOf(flagAt(actor, renewPath));
    if (claim?.claimId === receipt.id) updates[renewPath] = null;
    // The GM-reconnect heal publishes its share through the merge-safe outbox (a dotted per-receipt
    // key) instead of rewriting the whole undo array. readState prefers main-state entries by id,
    // so the outbox copy is not returned by vanguardUses.receipt(); undo must consult it directly
    // so the healed share is still removed exactly once.
    const outEntry = flagAt(actor, `flags.ak5e.vanguardUsesOut.${opaqueKey(receipt.id)}`);
    const outShare = readWhole(outEntry?.receipt?.renewShare, 0, MAX_MOMENTUM) ?? 0;
    const mainShare = readWhole(receipt.renewShare, 0, MAX_MOMENTUM) ?? 0;
    const share = Math.max(mainShare, outShare);
    if (share > 0) updates['flags.ak5e.resourcePools.momentum.value'] = Math.max(0, momentumValue(actor) - share);
  }
  for (const change of receipt.flagChanges ?? []) {
    const match = /^flags\.ak5e\.charger\.marks\.([^.]+)$/.exec(change.path);
    if (!match) continue;
    const current = entryOf(actor?.flags?.ak5e?.charger?.marks?.[match[1]]);
    // A later Mark for the same target already superseded this entry: leaving it alone is the safe undo.
    if (current?.useId !== receipt.id) continue;
    const before = entryOf(change.before);
    const beforeUse = before?.useId ? vanguardUses.receipt(actor, before.useId) : null;
    if (before && live(beforeUse)) updates[change.path] = structuredClone(before);
    else updates[`flags.ak5e.charger.marks.-=${match[1]}`] = null;
  }
  return updates;
};

/** Re-derive a reviewed Strike Apply from the persisted Strike/damage evidence. Never trust the Apply receipt's numbers. */
function strikeApplyFacts(actor, receipt) {
  const result = entryOf(receipt?.result);
  if (receipt?.command !== 'chargerStrikeApply' || !result) return null;
  const strike = vanguardUses.receipt(actor, str(result.strikeId));
  if (strike?.command !== 'chargerMomentousStrike' || !live(strike)) return null;
  const damage = undoList(actor).find(entry => entry.id === result.damageChildId && entry.parentUseId === strike.id
    && entry.command === 'chargerStrikeDamage' && live(entry));
  if (!damage) return null;
  const total = finite(damage.result?.total);
  if (total === null || total < 0) return null;
  const messageUuid = str(damage.result?.messageUuid);
  if (messageUuid) {
    const message = resolve(messageUuid);
    if (message?.documentName === 'ChatMessage' && Array.isArray(message.rolls) && message.rolls.length > 0) {
      const messageTotal = message.rolls.reduce((sum, roll) => sum + (Number.isFinite(Number(roll?.total)) ? Number(roll.total) : NaN), 0);
      if (!Number.isFinite(messageTotal) || messageTotal !== total) return null;
    }
  }
  const dr = strictWholeValue(result.reviewedDR);
  if (dr === null) return null;
  const amount = total > 0 ? Math.max(1, total - dr) : 0;
  if (result.amount !== amount) return null;
  const damageTypeRecorded = str(damage.result?.damageType);
  if (!damageTypeRecorded || !DAMAGE_TYPES.has(damageTypeRecorded) || result.damageType !== damageTypeRecorded) return null;
  const nominatedTarget = str(strike.result?.targetUuid);
  if (nominatedTarget && result.targetUuid !== nominatedTarget) return null;
  const targetUuid = nominatedTarget ?? str(result.targetUuid);
  const strikeSpend = Number(strike.result?.momentum ?? 0);
  if (!Number.isInteger(strikeSpend) || strikeSpend < 0 || strikeSpend > MAX_MOMENTUM) return null;
  const deathblow = strikeSpend >= 5 && level(actor) >= 10;
  if (result.deathblow !== deathblow || result.ignoreResistance !== deathblow) return null;
  return { strike, damage, total, reviewedDR: dr, amount, damageType: damageTypeRecorded, deathblow, targetUuid };
}
function strikeApplyEntryValid(facts, entry, target) {
  return Boolean(facts) && entry?.kind === 'chargerDamage' && target?.documentName === 'Actor' &&
    entry.uuid === facts.targetUuid && target.uuid === entry.uuid &&
    Array.isArray(entry.parts) && entry.parts.length === 1 &&
    entry.parts[0].value === facts.amount && entry.parts[0].type === facts.damageType &&
    entry.ignoreResistance === facts.deathblow;
}

/** The shared relay reads `validateTarget` from the registered plan function, not from a plan instance. */
plans.chargerStrikeApply.validateTarget = (source, receipt, entry, target) =>
  strikeApplyEntryValid(strikeApplyFacts(source, receipt), entry, target);
// Revert is the same identity check: only the recorded typed entry may be restored, and the kind's own revert
// still refuses when the target's HP moved after the application.
plans.chargerStrikeApply.validateRevert = plans.chargerStrikeApply.validateTarget;
plans.chargerCollisionApply.validateTarget = (source, receipt, entry, target) => {
  const result = receipt.result;
  return entry.kind === 'chargerDamage' && target?.documentName === 'Actor' && entry.uuid === target.uuid &&
    Array.isArray(result?.targets) && result.targets.some(item => item.uuid === entry.uuid) &&
    Array.isArray(entry.parts) && entry.parts.length === 1 && entry.parts[0].value === result?.appliedAmount &&
    entry.parts[0].type === 'bludgeoning' && entry.ignoreResistance !== true;
};
plans.chargerCollisionApply.validateRevert = plans.chargerCollisionApply.validateTarget;

/** A native chat message made by the owner for one Strike stage is recorded as an undoable child of the Strike. */
function nativeStrikeRecord(actor, data, stage) {
  const strike = vanguardUses.receipt(actor, data.useId);
  need(strike?.command === 'chargerMomentousStrike' && live(strike), 'Choose an active Momentous Strike.');
  if (stage === 'damage') {
    need(strike.result?.resolvedMiss !== true && !child(actor, strike.id, 'chargerStrikeMiss'),
      'This Momentous Strike was confirmed as a miss; its damage cannot be recorded.');
  }
  const message = resolve(data.messageUuid), marker = message?.flags?.ak5e?.chargerNative;
  need(message?.documentName === 'ChatMessage' && message.uuid === data.messageUuid, 'The native roll message is missing.');
  need(message.speaker?.actor === actor.id, 'The native roll message does not belong to this actor.');
  const authorId = typeof message.author === 'string' ? message.author : message.author?.id ?? message.user?.id ?? message.user;
  need(authorId === globalThis.game?.user?.id && actor.isOwner, 'Only the owner who made this roll may record it.');
  need(marker?.actorUuid === actor.uuid && marker.useId === strike.id && marker.stage === stage, 'The native message marker does not match this Strike.');
  const nativeType = message.flags?.dnd5e?.roll?.type;
  need((nativeType === undefined || nativeType === stage) && Array.isArray(message.rolls) && message.rolls.length > 0,
    'The native message must contain the expected rolled dice.');
  need(!child(actor, strike.id, stage === 'attack' ? 'chargerStrikeAttack' : 'chargerStrikeDamage'), `This Strike already has a recorded ${stage} roll.`);
  const total = Array.from(message.rolls, roll => Number(roll.total)).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
  const type = damageType(marker.damageType ?? activityWeaponType(resolve(marker.activityUuid), message.rolls?.[0]));
  return { title: `Momentous Strike: native ${stage}`, warnings: [],
    undoNotes: () => [`The native ${stage} chat message${stage === 'damage' ? ' and any damage already applied to the target' : ''} cannot be unrolled; reverse ${stage === 'damage' ? 'the damage' : 'the attack'} yourself if needed.`],
    apply(next, receipt) {
      receipt.parentUseId = strike.id;
      receipt.result = { stage, messageUuid: message.uuid, targetUuid: str(marker.targetUuid), activityUuid: str(marker.activityUuid), total,
        momentum: Number(strike.result?.momentum ?? 0), die: Number(strike.result?.die ?? 6), damageType: stage === 'damage' ? type : null };
      receipt.summary = stage === 'attack' ? `Strike attack recorded against ${nameOf(marker.targetUuid) ?? 'the target'}. Review the result on the native card.`
        : `Strike damage recorded: ${total} (includes ${receipt.result.momentum}d${receipt.result.die} Momentous dice). Review it before applying it.`;
      if (stage === 'damage') {
        const parent = next.undo.find(entry => entry.id === strike.id);
        if (parent && parent.roll === undefined) {
          // `roll` is the consumption guard; `result.nativeDamage` is the immutable rolled-fact evidence that
          // survives undo (DECISIONS:2607-2613).
          parent.roll = total; parent.diceMessagePublished = true; parent.nativeDamageChild = receipt.id; parent.status = 'complete';
          parent.result = { ...(parent.result ?? {}), nativeDamage: { messageUuid: message.uuid, total, damageType: type } };
        }
      }
      return {};
    } };
}

/** The Strike's own roll is open again once its native damage record is undone. */
function cleanup(next, receipt, actor) {
  if (receipt.command === 'chargerStrikeDamage') {
    const parent = next.undo.find(entry => entry.id === receipt.parentUseId);
    if (parent && parent.nativeDamageChild === receipt.id) {
      delete parent.roll; delete parent.diceMessagePublished; delete parent.nativeDamageChild;
      if (parent.status === 'complete') parent.status = 'awaitingRoll';
    }
  }
  if (receipt.command === 'chargerStrikeMiss') {
    const parent = next.undo.find(entry => entry.id === receipt.parentUseId);
    if (parent?.result?.resolvedMiss === true) {
      const result = { ...parent.result };
      delete result.resolvedMiss; delete result.resolvedMissUseId;
      parent.result = result;
    }
  }
  void actor;
}

/* ---------------------------------------------------------------- Geirskogul */
function sourceKilledTarget(actor, targetUuid) {
  const kill = entryOf(state(actor).lastKill);
  return Boolean(kill && kill.targetUuid === targetUuid);
}
function geirskogulPlan(actor, data) {
  const lvl = level(actor), S = state(actor);
  const targetUuid = str(data.targetUuid);
  need(targetUuid, 'Choose the Creature hit by your Momentous Strike (target it first), then use Geirskögul.');
  const targetDoc = resolve(targetUuid), saveActor = targetDoc?.documentName === 'Token' ? targetDoc.actor : targetDoc;
  const saveUuid = saveActor?.uuid ?? targetUuid, targetName = data.targetName ?? saveActor?.name ?? targetUuid;
  const successReading = resolveChargerReading(actor, 'chargerGeirskogulSuccess', data, 'preventsPush');
  const success = successReading.value;
  if (data.bodyRemains !== undefined) need(typeof data.bodyRemains === 'boolean', 'Confirm whether the body remains with true or false.');
  if (data.martialDcAbility !== undefined) need(['str', 'dex'].includes(data.martialDcAbility), 'Choose the Martial DC ability: Strength or Dexterity.');
  const strikeId = str(data.strikeId) ?? str(data.strikeUseId);
  const found = strikeId ? vanguardUses.receipt(actor, strikeId) : null;
  const strike = found?.command === 'chargerMomentousStrike' && live(found) ? found : null;
  const unlinkedSpent = data.momentumSpent === undefined ? null : strictWhole(data.momentumSpent, 'The Momentum consumed');
  if (unlinkedSpent !== null) need(unlinkedSpent <= MAX_MOMENTUM, `The Momentum consumed cannot exceed ${MAX_MOMENTUM}.`);
  const spent = strike ? Number(strike.result?.momentum ?? 0) : unlinkedSpent;
  const damage = strike ? child(actor, strike.id, 'chargerStrikeDamage') : null;
  const martial = martialDC(actor, data.martialDcAbility);
  const dc = martial !== null && spent !== null ? martial + spent : null;
  const killedBySource = sourceKilledTarget(actor, targetUuid);
  const autoFail = killedBySource && data.bodyRemains === true;
  const warnings = [];
  if (lvl < 17) warnings.push({ id: 'level', text: `Geirskögul is a 17th-level Charger Feature and this Vanguard is level ${lvl}.` });
  if (!strike) warnings.push({ id: 'strike', text: 'No active Momentous Strike is linked to this use. Confirm that a Strike hit this Creature and consumed 5 or more Momentum.' });
  if (spent !== null && spent < 5) warnings.push({ id: 'weak', text: `The Momentum consumed was only ${spent}; Geirskögul needs a Strike that consumed 5 or more.` });
  if (strike && !damage) warnings.push({ id: 'hit', text: 'No native damage roll is recorded for the linked Strike. Confirm that it hit this Creature.' });
  if (S.geirskogulUsed === true) warnings.push({ id: 'used', text: 'Geirskögul was already used since your last Long Rest.' });
  if (martial === null) warnings.push({ id: 'dc', text: 'Your Martial DC ability (Strength or Dexterity) is not set, so the save DC cannot be calculated.' });
  else if (spent === null) warnings.push({ id: 'spent', text: 'The Momentum consumed is unknown without a linked Strike, so the save DC cannot be calculated.' });
  if (killedBySource && data.bodyRemains === undefined) warnings.push({ id: 'body', text: 'This Creature was reduced to 0 Hit Points by your Strike and whether its body remains was not confirmed. Confirm the body/geometry before deciding the automatic save failure.' });
  const total = finite(damage?.result?.total);
  return { title: 'Geirskögul', warnings,
    saves: dc !== null && !autoFail ? [{ id: 'geirskogul-str', saveId: 'geirskogul-str', uuid: saveUuid, name: targetName, ability: 'str', dc }] : [],
    undoNotes: () => ['The push, any crash and collision damage already applied cannot be reversed automatically; move the Creatures back and restore Hit Points yourself.'],
    resolveSave(_actor, receipt, _next, outcome) {
      receipt.result = { ...(receipt.result ?? {}), saveOutcome: { total: outcome.total, success: outcome.success, messageUuid: outcome.messageUuid } };
      receipt.summary = `${receipt.summary} ${targetName} rolled ${outcome.total} against DC ${receipt.result.dc}: ${outcome.success ? 'success' : 'failure'}. Success reading: ${SUCCESS_READING_LABELS[receipt.result.successReading]}.`;
    },
    apply(_next, receipt) {
      if (strike) receipt.parentUseId = strike.id;
      const speed = Number(actor.system?.attributes?.movement?.walk ?? 0);
      receipt.reading = successReading.label;
      receipt.readingSource = successReading.source;
      receipt.result = { strikeId: strike?.id ?? null, targetUuid: saveUuid, momentumSpent: spent, martialDC: martial, dc, ability: 'str', autoFail,
        bodyRemains: data.bodyRemains === true, successReading: success, speed, damageTotal: total, collisionDamage: total === null ? null : half(total) };
      receipt.summary = `Geirskögul on ${targetName}: Strength Saving Throw against Martial DC ${martial ?? 'unset'}${spent === null ? '' : ` + ${spent} Momentum consumed = DC ${dc ?? 'unset'}`}. ${autoFail ? 'The Creature is reduced to 0 Hit Points by your Strike and its body remains: it automatically fails. ' : ''}You drive the Creature back a distance equal to your Speed${speed ? ` (${speed} feet)` : ''}, pushing it the whole way and moving with it. A crash into a Creature or Object deals Bludgeoning collision damage to both equal to half the damage dealt by the triggering Strike${total === null ? '' : ` (half of ${total} is ${half(total)})`}. Success reading: ${SUCCESS_READING_LABELS[success]}.`;
      receipt.manualSteps = [
        autoFail ? 'The Creature is at 0 Hit Points: it automatically fails the Strength save; no save is rolled.' : 'The Creature\'s owner clicks the Strength save on this card.',
        'Move the Creature and yourself along the push path (Speed movement) yourself. If it would enter another Creature, use the Collision control: that Creature makes a Dexterity save against the same DC (allies automatically succeed).',
        'Collision damage is not rolled or applied for you: use the Collision control for the amount and apply it with the reviewed Apply control.'
      ];
      return { 'flags.ak5e.charger.geirskogulUsed': true };
    } };
}

function collisionPlan(actor, data) {
  const geirskogul = vanguardUses.receipt(actor, data.geirskogulId);
  need(geirskogul?.command === 'chargerGeirskogul' && live(geirskogul), 'Choose an active Geirskögul use.');
  const kind = data.kind === 'object' ? 'object' : data.kind === 'creature' ? 'creature' : null;
  need(kind, 'Choose whether the push crashed into a Creature or an Object.');
  const otherUuid = str(data.otherUuid), otherName = str(data.otherName) ?? (otherUuid ? nameOf(otherUuid) : 'the Object');
  need(kind === 'object' || otherUuid, 'Choose the Creature that was crashed into.');
  need(data.ally === undefined || typeof data.ally === 'boolean', 'Confirm whether the crashed-into Creature is an ally.');
  const dealt = data.dealtDamage === undefined ? null : strictWhole(data.dealtDamage, 'The damage the Strike actually dealt');
  const dc = geirskogul.result?.dc ?? null, ally = data.ally === true;
  const rolled = finite(geirskogul.result?.damageTotal);
  const warnings = dc === null ? [{ id: 'dc', text: 'The Geirskögul save DC was not calculated, so the Dexterity save has no DC.' }] : [];
  if (dealt !== null && rolled !== null && dealt > rolled) {
    warnings.push({ id: 'dealtAboveRoll', text: `The damage entered as dealt (${dealt}) exceeds the Strike's recorded damage roll (${rolled}); confirm that a table fact raised it before applying crash damage.` });
  }
  const needsSave = kind === 'creature' && !ally && dc !== null;
  const saveActor = otherUuid ? resolveActor(otherUuid) : null;
  // C14: an Object always collides; an ally automatically succeeds; a creature's crash waits for its DEX save.
  const crash = kind === 'object' ? true : ally ? false : null;
  return { title: 'Geirskögul: collision', warnings, reading: 'chargerCollisionDamage',
    saves: needsSave ? [{ id: 'collision-dex', saveId: 'collision-dex', uuid: saveActor?.uuid ?? otherUuid, name: otherName, ability: 'dex', dc }] : [],
    undoNotes: () => ['Collision damage already applied to either Creature cannot be reversed automatically; restore Hit Points yourself.'],
    resolveSave(_actor, receipt, _next, outcome) {
      receipt.result = { ...(receipt.result ?? {}), saveOutcome: { total: outcome.total, success: outcome.success, messageUuid: outcome.messageUuid }, crash: !outcome.success };
      receipt.summary = outcome.success ? `${otherName} rolled ${outcome.total} against DC ${dc} and succeeds: no crash.`
        : `${otherName} rolled ${outcome.total} against DC ${dc} and fails: crash them together. Both take ${receipt.result.amount} Bludgeoning damage.`;
    },
    apply(_next, receipt, basis) {
      receipt.parentUseId = geirskogul.id;
      need(basis === 'rolled' || basis === 'dealt', 'Choose the collision damage basis.');
      if (basis === 'dealt') need(dealt !== null, 'Enter the damage the Strike actually dealt.');
      const base = basis === 'dealt' ? dealt : rolled;
      const rawHalf = base === null ? null : base / 2;
      const amount = rawHalf === null ? null : half(base);
      const fractional = rawHalf !== null && !Number.isInteger(rawHalf);
      const basisLabel = readings.chargerCollisionDamage.options.find(option => option.value === basis)?.label ?? null;
      receipt.result = { geirskogulId: geirskogul.id, kind, otherUuid, otherName, ally, dc, basis, dealt,
        rawHalf, fractional, amount, crash };
      if (basisLabel) {
        receipt.reading = basisLabel;
        receipt.readingSource = recordedRuling(actor, 'chargerCollisionDamage') !== undefined ? 'ruling' : 'player';
      }
      if (kind === 'creature' && ally) { receipt.result.crash = false; receipt.result.amount = 0; }
      receipt.summary = `Collision with ${otherName}: ${needsSave ? `${otherName} makes a Dexterity save against DC ${dc}. ` : kind === 'creature' ? `${otherName} ${ally ? 'is an ally and automatically succeeds the Dexterity save, so there is no crash. ' : 'is crashed into. '}` : 'The Object stops the push. '}`
        + `${amount === null ? 'No Strike damage is recorded, so enter the amount yourself.' : `On a crash both Creatures take ${amount} Bludgeoning damage${fractional ? ` (half of ${base} is ${rawHalf}; choose the reviewed rounding on the Apply step)` : ''}.`}`;
      receipt.manualSteps = [amount === null ? 'Work out half of the damage dealt by the triggering Strike and apply it as Bludgeoning damage to both with the reviewed Apply control.'
        : `If they crash, apply ${amount} Bludgeoning damage to both with the reviewed Apply control. Nothing is applied for you.`,
        kind === 'object' ? 'An Object has no invented Actor or statistics: use the table\'s own Object Hardness and Hit Points if it has them, or record the manual result.' : 'Stops and continued pushes follow your Speed and the table\'s geometry; no token movement is automated.'];
      return {};
    } };
}

/* ---------------------------------------------------------------- reviewed Apply */

function reviewedDR(data) {
  return data.reviewedDR === undefined ? 0 : strictWhole(data.reviewedDR, 'The reviewed DR');
}
function applyTarget(source, uuidValue, name, parts, ignoreResistance, key) {
  return { uuid: uuidValue, name, kind: 'chargerDamage', key, ready: true, parts, ignoreResistance: ignoreResistance === true };
}

function strikeApplyPlan(actor, data) {
  const strikeId = str(data.strikeId);
  need(strikeId, 'Choose the Momentous Strike whose native damage you are applying.');
  const strike = vanguardUses.receipt(actor, strikeId);
  need(strike?.command === 'chargerMomentousStrike' && live(strike), 'Choose an active Momentous Strike.');
  const damage = child(actor, strike.id, 'chargerStrikeDamage');
  need(damage && live(damage), 'Record the Strike\'s native damage roll before applying it.');
  need(data.damageChildId === undefined || data.damageChildId === damage.id, 'The recorded native damage roll does not match this Strike.');
  const total = finite(damage.result?.total);
  need(total !== null && total >= 0, 'The recorded native damage total is missing.');
  const targetUuid = str(data.targetUuid);
  need(targetUuid, 'Target the Creature that takes the reviewed Strike damage.');
  const targetActor = resolveActor(targetUuid);
  need(targetActor?.documentName === 'Actor' && !targetActor.pack, 'The reviewed damage target must be a live Actor.');
  const dr = reviewedDR(data);
  need(!child(actor, strike.id, 'chargerStrikeApply'), 'This Strike damage was already applied; undo that Apply before retrying.');
  const amount = total > 0 ? Math.max(1, total - dr) : 0;
  // Deathblow is recomputed from the persisted spend, the Charger's level and the live damage record.
  const deathblow = Number(strike.result?.momentum ?? 0) >= 5 && level(actor) >= 10 && Boolean(damage);
  const recordedType = str(damage.result?.damageType);
  need(recordedType && DAMAGE_TYPES.has(recordedType), 'The recorded native damage roll has no valid damage type.');
  const type = recordedType;
  const name = targetActor.name ?? nameOf(targetUuid);
  return { title: 'Apply reviewed Strike damage', warnings: [],
    previewTargets: [{ uuid: targetActor.uuid, name }],
    validateTarget(source, receipt, entry, target) {
      return strikeApplyEntryValid(strikeApplyFacts(source, receipt), entry, target);
    },
    validateRevert(source, receipt, entry, target) {
      return strikeApplyEntryValid(strikeApplyFacts(source, receipt), entry, target);
    },
    apply(_next, receipt) {
      receipt.parentUseId = strike.id;
      receipt.result = { strikeId: strike.id, damageChildId: damage.id, targetUuid: targetActor.uuid, total, reviewedDR: dr, amount,
        damageType: type, deathblow, ignoreResistance: deathblow, messageUuid: damage.result?.messageUuid ?? null };
      receipt.summary = `Apply ${amount} ${type} damage from the recorded Strike roll (${total}${dr ? ` less ${dr} reviewed DR` : ''}) to ${name}${deathblow ? '; a qualifying Deathblow ignores Resistances only' : ''}.`;
      receipt.manualSteps = ['This Apply subtracts the reviewed DR once, then hands the typed damage to the native applyDamage control. Immunity, vulnerability and Temporary Hit Points remain native.'];
      receipt.targets = [applyTarget(actor, targetActor.uuid, name, [{ value: amount, type }], deathblow, 'strike')];
      return {};
    } };
}

/** Owner-confirmed miss with the refund-on-miss reading: refunds the recorded spend once and closes the Strike to damage. */
function strikeMissPlan(actor, data) {
  const strikeId = str(data.strikeId);
  need(strikeId, 'Choose the Momentous Strike that missed.');
  const strike = vanguardUses.receipt(actor, strikeId);
  need(strike?.command === 'chargerMomentousStrike' && live(strike), 'Choose an active Momentous Strike.');
  need(strike.result?.missReading === 'refundMiss', 'This Momentous Strike did not select the refund-on-miss reading.');
  need(!child(actor, strike.id, 'chargerStrikeDamage'), 'The Strike already has a recorded damage roll; a miss cannot be confirmed.');
  need(!child(actor, strike.id, 'chargerStrikeMiss') && strike.result?.resolvedMiss !== true,
    'This Strike already refunded its miss; the spend can only be refunded once.');
  const spent = Number(strike.result?.momentum ?? 0);
  need(Number.isInteger(spent) && spent >= 0 && spent <= MAX_MOMENTUM, 'The Strike does not record the Momentum it spent.');
  const refund = Math.min(spent, MAX_MOMENTUM);
  return { title: 'Record Strike miss', warnings: [], apply(next, receipt) {
    receipt.parentUseId = strike.id;
    receipt.result = { strikeId: strike.id, refund, missReading: 'refundMiss' };
    receipt.summary = `Confirmed miss: refund ${refund} Momentum once. This Strike is resolved as a miss; no damage roll can be recorded for it.`;
    receipt.manualSteps = ['If the attack was in fact a hit, undo this miss before recording its native damage.'];
    const parent = next.undo.find(entry => entry.id === strike.id);
    if (parent) parent.result = { ...(parent.result ?? {}), resolvedMiss: true, resolvedMissUseId: receipt.id };
    return poolUpdate(actor, receipt, getPool(actor, 'momentum').value + refund);
  } };
}

function collisionApplyPlan(actor, data) {
  const collisionId = str(data.collisionId);
  need(collisionId, 'Choose the recorded Geirskögul collision.');
  const collision = vanguardUses.receipt(actor, collisionId);
  need(collision?.command === 'chargerGeirskogulCollision' && live(collision), 'Choose an active Geirskögul collision.');
  need(!child(actor, collision.id, 'chargerCollisionApply'), 'This collision damage was already applied; undo that Apply before retrying.');
  const geir = vanguardUses.receipt(actor, collision.parentUseId ?? collision.result?.geirskogulId);
  need(geir?.command === 'chargerGeirskogul' && live(geir), 'The collision\'s Geirskögul use is no longer active.');
  const basis = str(collision.result?.basis);
  const dealt = finite(collision.result?.dealt);
  const rolled = finite(geir.result?.damageTotal);
  const base = basis === 'dealt' ? dealt : basis === 'rolled' ? rolled : null;
  need(base !== null && base >= 0, 'The collision has no recorded Strike damage basis.');
  const dr = reviewedDR(data);
  const rawHalf = base / 2, fractional = !Number.isInteger(rawHalf);
  const origin = str(geir.result?.targetUuid), other = str(collision.result?.otherUuid);
  const kind = collision.result?.kind === 'object' ? 'object' : 'creature';
  const crash = collision.result?.crash;
  // A table-reviewed fractional amount (whole amount + reason) is itself the table's confirmation of the crash,
  // so only that explicit review suppresses the unresolved-save warning.
  const tableReviewed = (recordedRuling(actor, 'chargerCollisionRounding') ?? (data.readings?.chargerCollisionRounding ?? data.reading)) === 'tableReviewed';
  const warnings = [];
  if ((crash === null || crash === undefined) && !tableReviewed) {
    warnings.push({ id: 'unresolvedCrash', text: 'The Dexterity save is unresolved — confirm the crash before applying collision damage.' });
  }
  if (basis === 'dealt' && dealt !== null && rolled !== null && dealt > rolled) {
    warnings.push({ id: 'dealtAboveRoll', text: `The recorded dealt damage (${dealt}) exceeds the Strike's recorded damage roll (${rolled}); confirm this table fact before applying.` });
  }
  return { title: 'Apply reviewed collision damage', warnings,
    ...(fractional ? { reading: 'chargerCollisionRounding' } : {}),
    previewTargets: [origin ? { uuid: origin, name: nameOf(origin) } : null, other ? { uuid: other, name: nameOf(other) } : null].filter(Boolean),
    validateTarget(source, receipt, entry, target) {
      return entry.kind === 'chargerDamage' && entry.uuid === receipt.result?.targets?.find(item => item.uuid === entry.uuid)?.uuid &&
        target.uuid === entry.uuid && Array.isArray(entry.parts) && entry.parts.length === 1 &&
        entry.parts[0].type === 'bludgeoning' && entry.ignoreResistance !== true;
    },
    validateRevert(source, receipt, entry, target) {
      return entry.kind === 'chargerDamage' && entry.uuid === receipt.result?.targets?.find(item => item.uuid === entry.uuid)?.uuid &&
        target.uuid === entry.uuid && Array.isArray(entry.parts) && entry.parts.length === 1 &&
        entry.parts[0].type === 'bludgeoning' && entry.ignoreResistance !== true;
    },
    apply(_next, receipt, rounding) {
      // C14: no crash -> hard refusal; an unresolved save warns through the plan (Use anyway) and never silently applies.
      need(crash !== false, 'There is no crash: the successful save or the ally\'s automatic success applies no collision damage.');
      let amount;
      let reviewedAmount = null, reviewedReason = null;
      if (!fractional) amount = rawHalf;
      else {
        need(['floor', 'ceil', 'tableReviewed'].includes(rounding), 'Choose how the fractional half is rounded.');
        if (rounding === 'tableReviewed') {
          reviewedAmount = data.reviewedAmount === undefined ? null : strictWhole(data.reviewedAmount, 'The reviewed collision amount');
          need(reviewedAmount !== null && reviewedAmount <= Math.ceil(rawHalf), 'The reviewed collision amount must be a whole number from 0 to the rounded-up half.');
          reviewedReason = str(data.reviewedReason)?.trim() ?? '';
          need(reviewedReason.length > 0, 'Record the reason for the table-reviewed collision amount.');
          amount = reviewedAmount;
        } else amount = rounding === 'ceil' ? Math.ceil(rawHalf) : Math.floor(rawHalf);
      }
      receipt.parentUseId = collision.id;
      const value = amount > 0 ? Math.max(1, amount - dr) : 0;
      const targets = [];
      if (kind === 'creature') {
        for (const [key, uuidValue] of [['pushed', origin], ['crashed', other]]) {
          if (!uuidValue) continue;
          const target = resolveActor(uuidValue);
          if (!target || target.documentName !== 'Actor') continue;
          targets.push(applyTarget(actor, target.uuid, target.name ?? uuidValue, [{ value, type: 'bludgeoning' }], false, key));
        }
      } else if (origin) {
        const target = resolveActor(origin);
        if (target?.documentName === 'Actor') targets.push(applyTarget(actor, target.uuid, target.name ?? origin, [{ value, type: 'bludgeoning' }], false, 'pushed'));
      }
      need(targets.length > 0, 'No HP-bearing target could be resolved for this collision; use the stated manual object procedure.');
      const roundingSource = recordedRuling(actor, 'chargerCollisionRounding') !== undefined ? 'ruling' : 'player';
      if (fractional) {
        receipt.reading = readings.chargerCollisionRounding.options.find(option => option.value === rounding)?.label ?? rounding;
        receipt.readingSource = roundingSource;
      }
      receipt.result = { collisionId: collision.id, geirskogulId: geir.id, basis, dealt, rolled, rawHalf,
        rounding: fractional ? rounding : 'exact', amount, reviewedAmount, reviewedReason, reviewedDR: dr, appliedAmount: value,
        targets: targets.map(target => ({ uuid: target.uuid, name: target.name })) };
      receipt.summary = `Apply ${value} Bludgeoning collision damage to ${targets.map(target => target.name).join(' and ')}. Basis: ${basis}${fractional ? `; half of ${base} is ${rawHalf}, rounded ${rounding}${reviewedReason ? ` because ${reviewedReason}` : ''}` : '; half is exact'}.`;
      receipt.targets = targets;
      return {};
    } };
}

const pendingApplications = new WeakMap();
function applicationMemory(target) {
  let map = pendingApplications.get(target);
  if (!map) { map = new Map(); pendingApplications.set(target, map); }
  return map;
}

const CHARGE_DAMAGE_KIND = {
  documentName: 'Actor',
  async apply(source, useId, entry, target) {
    const key = opaqueKey(`${useId}:${source.uuid}`);
    const path = `flags.ak5e.${vanguardUses.appliedFlag}.${key}`;
    const memory = applicationMemory(target);
    const stored = memory.get(key) ?? target.flags?.ak5e?.[vanguardUses.appliedFlag]?.[key];
    if (stored && stored.pending !== true) {
      memory.delete(key);
      return stored;
    }
    need(Array.isArray(entry.parts) && entry.parts.length > 0, 'The reviewed damage has no typed parts.');
    const damages = entry.parts.map(part => {
      const value = Number(part?.value), type = str(part?.type);
      need(Number.isFinite(value) && value >= 0 && type && DAMAGE_TYPES.has(type), 'The reviewed damage part is malformed.');
      return { value, type, properties: new Set(Array.isArray(part.properties) ? part.properties : []) };
    });
    const hp = target.system?.attributes?.hp;
    need(hp && typeof target.applyDamage === 'function', 'The target has no native applyDamage/HP interface.');
    const snapshot = () => ({ value: Number(target.system?.attributes?.hp?.value ?? 0), temp: Number(target.system?.attributes?.hp?.temp ?? 0) });
    let applied = stored;
    const unchanged = current => current.value === stored.before.value && current.temp === stored.before.temp;
    if (applied) {
      // A pending marker without an `after` snapshot is a pre-apply interruption: unchanged HP applies normally.
      const current = snapshot();
      if (applied.after && current.value === applied.after.value && current.temp === applied.after.temp) {
        const finalized = { ...applied, pending: false };
        memory.set(key, finalized);
        await target.update({ [path]: finalized });
        memory.delete(key);
        return finalized;
      }
      if (!applied.after && !unchanged(current)) {
        // The process restarted between applyDamage and the acknowledgement: current HP is the only post-state.
        const finalized = { ...applied, after: current, pending: false };
        memory.set(key, finalized);
        await target.update({ [path]: finalized });
        memory.delete(key);
        return finalized;
      }
      need(unchanged(current), 'The target\'s Hit Points changed while this reviewed damage was pending; reconcile the application before retrying.');
    }
    const before = snapshot();
    const pending = { before, parts: damages.map(part => ({ value: part.value, type: part.type })), ignoreResistance: entry.ignoreResistance === true, pending: true };
    memory.set(key, pending);
    try { await target.update({ [path]: pending }); } catch { /* the in-process marker still protects this retry */ }
    const options = entry.ignoreResistance === true ? { ignore: { resistance: true } } : {};
    await target.applyDamage(damages, options);
    const after = snapshot();
    // `pending: false` is written explicitly: document updates merge object leaves, so an omitted key would
    // leave the pre-apply pending marker in place and make every later revert refuse.
    const record = { before, after, parts: damages.map(part => ({ value: part.value, type: part.type })),
      ignoreResistance: entry.ignoreResistance === true, pending: false };
    memory.set(key, record);
    await target.update({ [path]: record });
    memory.delete(key);
    return record;
  },
  async revert(source, useId, entry, target) {
    const key = opaqueKey(`${useId}:${source.uuid}`), path = `flags.ak5e.${vanguardUses.appliedFlag}.${key}`;
    const applied = target.flags?.ak5e?.[vanguardUses.appliedFlag]?.[key];
    if (!applied || applied.pending === true || !applied.after) return { removed: 0 };
    const hp = target.system?.attributes?.hp ?? {};
    if (Number(hp.value ?? 0) !== applied.after.value || Number(hp.temp ?? 0) !== applied.after.temp) return { conflict: true };
    await target.update({ 'system.attributes.hp.value': applied.before.value, 'system.attributes.hp.temp': applied.before.temp, [path]: null });
    return { restored: true };
  },
  preview(_source, _receipt, entry, target) {
    const hp = target?.system?.attributes?.hp;
    return `Restores the exact HP/Temporary HP before this reviewed ${entry.parts?.map(part => part.type).join('/') ?? ''} damage only if they are unchanged (current HP ${hp?.value ?? '?'}, Temporary HP ${hp?.temp ?? 0}).`;
  }
};

/* ---------------------------------------------------------------- Mark -> Tip of the Spear grant */
function validateMarkTip(actor, sourceEventId, grantIndex) {
  if (grantIndex !== 1) return { ok: false, reason: 'A Charger Mark grants a single Tip of the Spear use.' };
  const opportunity = typeof sourceEventId === 'string' ? entryOf(state(actor).tipOpportunities?.[opaqueKey(sourceEventId)]) : null;
  if (!opportunity || opportunity.status !== 'available' || opportunity.eventId !== sourceEventId) {
    return { ok: false, reason: 'No Marked creature was reduced to 0 Hit Points by that event, or its Mark has expired.' };
  }
  const kill = str(opportunity.useId) ? vanguardUses.receipt(actor, opportunity.useId) : null;
  need(kill?.command === 'chargerEvent' && live(kill), 'The Marked kill receipt is no longer active; retry the kill or undo its history.');
  return { ok: true, parentUseId: kill.id };
}

/* ---------------------------------------------------------------- Unbalancing Charge + native attack hooks */
function chargerActors() {
  const found = new Map();
  const add = actor => { if (actor?.uuid && !found.has(actor.uuid) && isCharger(actor)) found.set(actor.uuid, actor); };
  for (const actor of values(globalThis.game?.actors)) add(actor);
  for (const turn of values(globalThis.game?.combat?.turns)) add(turn?.actor);
  for (const token of values(globalThis.canvas?.tokens?.placeables)) add(token?.actor);
  return [...found.values()];
}

function applyUnbalancing(config, roll) {
  const target = marksmanAttackTarget(config);
  const uuid = target.actor?.uuid ?? target.uuid;
  if (!uuid) return false;
  const key = opaqueKey(uuid);
  for (const actor of chargerActors()) {
    if (level(actor) < 4) continue;
    const mark = entryOf(state(actor).marks?.[key]);
    if (mark?.advantage === true && mark.targetUuid === uuid) {
      config.advantage = true;
      roll.options ??= {};
      roll.options.advantage = true;
      roll.options.advantageMode = 1;
      return true;
    }
  }
  return false;
}

/* ---------------------------------------------------------------- Couch roll reservation
 * The Couch bonus is decided while the native attack roll is configured, but the spend receipt is only
 * recorded when the roll's chat message is created. Two rolls started before either message would both read
 * "unspent" and both add the bonus, so the bonus follows a claim-first protocol: this roll publishes its own
 * dotted per-roll claim key and awaits the commit BEFORE the bonus part is added, then confirms against a
 * fresh read of the shared union. Overlapping rolls on any client converge on one deterministic winner (earliest
 * claim, token tie-break); the loser withdraws its claim and takes no bonus. A newer roll on this client still
 * supersedes the earlier unrecorded attempt, and the single-slot legacy reservation of an older client still
 * blocks. Claims are finalized into the chargerCouchSpent receipt when that roll's message lands, withdrawn
 * when superseded or losing, and released if the write fails or the roll is abandoned (TTL). */
const couchReservations = new Map();
const COUCH_RESERVATION_TTL = 60000;
const COUCH_CLAIM_ROOT = 'flags.ak5e.charger.couchClaims';
const couchReservationKey = (actor, useId) => `${actor?.uuid ?? ''}:${useId}`;
const couchClaimPath = token => `${COUCH_CLAIM_ROOT}.${opaqueKey(token)}`;
function typedCouchClaim(key, value) {
  const record = entryOf(value);
  const useId = readString(record?.useId), token = readString(record?.token);
  const at = Number.isSafeInteger(record?.at) && record.at >= 0 ? record.at : null;
  if (!useId || !token || at === null || token !== readString(record?.claimId)) return null;
  return Object.freeze({ key, useId, token, at, activityUuid: readString(record.activityUuid) });
}
/** Live per-roll claims for one Couch use: withdrawn (nulled) and TTL-abandoned claims never block. */
function liveCouchClaims(source, useId, now = Date.now()) {
  const bucket = objectOf(flagAt(source, COUCH_CLAIM_ROOT));
  const claims = [];
  for (const [key, value] of Object.entries(bucket)) {
    if (UNSAFE_RECORD_KEY.has(key)) continue;
    const claim = typedCouchClaim(key, value);
    if (!claim || claim.useId !== useId || now - claim.at >= COUCH_RESERVATION_TTL) continue;
    claims.push(claim);
  }
  return claims;
}
const couchClaimWinner = claims => claims.slice().sort((a, b) => (a.at - b.at) || a.token.localeCompare(b.token))[0] ?? null;
function pruneCouchReservations(now = Date.now()) {
  for (const [key, entry] of couchReservations) if (!entry || now - entry.at >= COUCH_RESERVATION_TTL) couchReservations.delete(key);
}
function sharedCouchReservation(actor) {
  const record = entryOf(actor?.flags?.ak5e?.charger?.couchReservation);
  const useId = readString(record?.useId), token = readString(record?.token);
  const at = Number.isSafeInteger(record?.at) && record.at >= 0 ? record.at : null;
  if (!useId || !token || at === null) return null;
  return { useId, token, at, activityUuid: readString(record.activityUuid) };
}
/** Withdraw an earlier, still-unrecorded roll's bonus so a newer roll on this client is the only one that keeps it. */
function retractCouchReservation(entry) {
  if (!entry?.marker) return;
  const { marker, bonus } = entry;
  if (Array.isArray(entry.roll?.parts)) {
    const index = entry.roll.parts.lastIndexOf(String(bonus));
    if (index !== -1) entry.roll.parts.splice(index, 1);
  }
  if (entry.config && entry.config._ak5eChargerCouch === marker) {
    delete entry.config._ak5eChargerCouch;
    // Keep an unrelated Advantage grant for the superseded config; drop the withdrawn Couch entry only.
    const pending = pendingAttacks.get(entry.config);
    if (pending) { pending.couch = null; if (!pending.advantage) pendingAttacks.delete(entry.config); }
  }
  if (entry.roll?.options?._ak5eChargerCouch === marker) delete entry.roll.options._ak5eChargerCouch;
  const flags = entry.message?.data?.flags?.ak5e;
  if (flags?.chargerCouch === marker) delete flags.chargerCouch;
  marker.claimedInParts = false;
}
/** Publish this roll's dotted per-roll claim and await the commit, so a fresh read afterwards sees it. */
async function publishCouchClaim(actor, couch, activity, now = Date.now()) {
  const key = couchReservationKey(actor, couch.id);
  const token = `${couch.id}:${globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2)}`;
  const entry = { useId: couch.id, token, at: now, activityUuid: str(activity?.uuid) };
  couchReservations.set(key, entry);
  try {
    await actor?.update?.({ [couchClaimPath(token)]: { ...entry, claimId: token } });
  } catch {
    const current = couchReservations.get(key);
    if (current?.token === token) couchReservations.delete(key);
    return null;
  }
  return entry;
}
/** Withdraw a published per-roll claim so it never blocks the winner or a later roll. */
async function withdrawCouchClaim(actor, entry) {
  if (!entry?.token) return;
  try { await actor?.update?.({ [couchClaimPath(entry.token)]: null }); } catch { /* the TTL releases it */ }
}
function releaseCouchRoll(actor, useId, token) {
  const key = couchReservationKey(actor, useId);
  const current = couchReservations.get(key);
  if (current?.token === token) couchReservations.delete(key);
  if (token) {
    Promise.resolve(actor?.update?.({ [couchClaimPath(token)]: null })).catch(() => { /* the TTL releases it */ });
  }
  const shared = sharedCouchReservation(actor);
  if (shared?.useId === useId && shared.token === token) {
    Promise.resolve(actor?.update?.({ 'flags.ak5e.charger.couchReservation': null })).catch(() => { /* the TTL releases it */ });
  }
}

async function couchBonus(actor, config, roll, activity, message, { applyParts = true } = {}) {
  if (config._ak5eChargerCouch || !isMeleeActivity(activity)) return null;
  const armed = entryOf(state(actor).couchArmed);
  const couch = armed?.useId ? vanguardUses.receipt(actor, armed.useId) : null;
  if (!live(couch) || isLocked(couch) || couch.command !== 'chargerCouch') return null;
  if (child(actor, couch.id, 'chargerCouchSpent')) return null;
  const bonus = Number(armed.bonus ?? couch.result?.bonus ?? 0);
  if (!Number.isInteger(bonus) || bonus <= 0) return null;
  const now = Date.now();
  pruneCouchReservations(now);
  const key = couchReservationKey(actor, couch.id);
  // A newer roll on this client supersedes the earlier unrecorded attempt: that attempt's evidence is
  // withdrawn (including its published claim) so only one roll can carry the bonus.
  const local = couchReservations.get(key);
  if (local) {
    retractCouchReservation(local);
    couchReservations.delete(key);
    await withdrawCouchClaim(actor, local);
  }
  // Another client's live single-slot reservation still blocks this roll.
  const shared = sharedCouchReservation(actor);
  if (shared && shared.useId === couch.id && shared.token !== local?.token && now - shared.at < COUCH_RESERVATION_TTL) return null;
  // Claim first: publish this roll's dotted key and await the commit before the bonus is added, then
  // confirm against a fresh read of the shared union. The loser withdraws its claim and takes no bonus.
  const reservation = await publishCouchClaim(actor, couch, activity, now);
  if (!reservation) return null;
  const fresh = await freshChargerScope(actor);
  const winner = couchClaimWinner(liveCouchClaims(fresh, couch.id, Date.now()));
  if (!winner || winner.token !== reservation.token) {
    couchReservations.delete(key);
    await withdrawCouchClaim(actor, reservation);
    return null;
  }
  const target = marksmanAttackTarget(config);
  const marker = { actorUuid: actor.uuid, useId: couch.id, activityUuid: str(activity?.uuid), targetUuid: target.actor?.uuid ?? target.uuid ?? null, bonus,
    token: reservation.token };
  Object.assign(reservation, { bonus, marker, roll, config, message });
  config._ak5eChargerCouch = marker;
  roll.options ??= {};
  roll.options._ak5eChargerCouch = marker;
  if (applyParts && Array.isArray(roll.parts)) {
    roll.parts.push(String(bonus));
    marker.claimedInParts = true;
  }
  if (message && typeof message === 'object') {
    message.create = true;
    message.data ??= {}; message.data.flags ??= {}; message.data.flags.ak5e ??= {};
    message.data.flags.ak5e.chargerCouch = marker;
  }
  return { marker, bonus };
}

/** The native attack configuration has no roll parts until the configuration dialog builds them. */
const pendingAttacks = new WeakMap();
export function chargerPostBuildAttack(config, rollConfig) {
  const pending = pendingAttacks.get(config);
  if (!pending || !rollConfig || !Array.isArray(rollConfig.parts)) return;
  rollConfig.options ??= {};
  if (pending.advantage) { rollConfig.options.advantage = true; rollConfig.options.advantageMode = 1; }
  if (pending.couch) {
    rollConfig.options._ak5eChargerCouch = pending.couch.marker;
    if (pending.couch.marker.claimedInParts !== true) {
      rollConfig.parts.push(String(pending.couch.bonus));
      pending.couch.marker.claimedInParts = true;
    }
  }
}

/** The next attack after a Momentous Strike is the Strike's single attack: stamp its card so the owner's Damage click finds the Strike. */
function openStrike(actor) {
  const strikes = undoList(actor).filter(entry => entry.command === 'chargerMomentousStrike' && live(entry) && !isLocked(entry));
  const strike = strikes.at(-1);
  return strike && strike.roll === undefined && !child(actor, strike.id, 'chargerStrikeAttack') && !child(actor, strike.id, 'chargerStrikeDamage') ? strike : null;
}
function stampStrikeAttack(actor, config, message, activity) {
  const strike = openStrike(actor);
  if (!strike || config._ak5eChargerStrikeAttack || !message || typeof message !== 'object') return;
  const nominatedActivity = str(strike.result?.activityUuid), nominatedTarget = str(strike.result?.targetUuid);
  if (nominatedActivity && activity?.uuid !== nominatedActivity) return;
  const target = marksmanAttackTarget(config);
  const targetUuid = target.actor?.uuid ?? target.uuid ?? null;
  if (nominatedTarget && targetUuid !== nominatedTarget) return;
  const marker = { actorUuid: actor.uuid, useId: strike.id, stage: 'attack', activityUuid: str(activity?.uuid), targetUuid };
  config._ak5eChargerStrikeAttack = marker;
  message.create = true;
  message.data ??= {}; message.data.flags ??= {}; message.data.flags.ak5e ??= {};
  message.data.flags.ak5e.chargerNative = marker;
}

export async function chargerPreRollAttack(config, _dialog, message) {
  try {
    const roll = config?.rolls?.[0];
    if (!roll) return undefined;
    const activity = config.subject, actor = activity?.actor ?? activity?.item?.actor;
    const advantage = applyUnbalancing(config, roll);
    if (!actor?.isOwner || !isCharger(actor)) return undefined;
    const couch = await couchBonus(actor, config, roll, activity, message, { applyParts: Array.isArray(roll.parts) });
    if (advantage || couch) pendingAttacks.set(config, { advantage, couch });
    stampStrikeAttack(actor, config, message, activity);
    return undefined;
  } catch (error) { console.error('AK5e | Charger attack hook', error); return undefined; }
}

function damageMarker(config, message) {
  const direct = config?.flags?.ak5e?.chargerNative ?? message?.data?.flags?.ak5e?.chargerNative ?? message?.flags?.ak5e?.chargerNative;
  if (direct) return direct;
  // The native Damage control lives on the item activation card, while the attack roll message is a
  // separate card. dnd5e records the activation card as `flags.dnd5e.originatingMessage`, so resolve the
  // attack marker from the attack roll made by that same card.
  const id = config?.event?.target?.closest?.('[data-message-id]')?.dataset?.messageId;
  if (!id) return null;
  const messages = globalThis.game?.messages;
  const card = messages?.get?.(id);
  const directCard = card?.flags?.ak5e?.chargerNative;
  if (directCard) return directCard;
  const origin = values(messages).find(entry => entry?.flags?.dnd5e?.originatingMessage === id
    && entry?.flags?.ak5e?.chargerNative?.stage === 'attack');
  return origin?.flags?.ak5e?.chargerNative ?? null;
}

export function chargerPreRollDamage(config, _dialog, message) {
  try {
    const roll = config?.rolls?.[0];
    if (!roll || !Array.isArray(roll.parts)) return;
    const activity = config.subject, actor = activity?.actor ?? activity?.item?.actor;
    const marker = damageMarker(config, message);
    if (!marker || !actor?.isOwner || marker.actorUuid !== actor.uuid || !isCharger(actor)) return;
    const strike = vanguardUses.receipt(actor, marker.useId);
    if (strike?.command !== 'chargerMomentousStrike' || !live(strike) || isLocked(strike)) return;
    if (str(marker.activityUuid) && activity?.uuid !== marker.activityUuid) {
      warnUser('This native Damage roll belongs to a different activity than the armed Momentous Strike; no Strike dice were added.');
      return;
    }
    if (str(strike.result?.activityUuid) && activity?.uuid !== strike.result.activityUuid) {
      warnUser('This native Damage roll is not the activity nominated by the armed Momentous Strike; no Strike dice were added.');
      return;
    }
    if (config._ak5eChargerStrike?.useId === strike.id || roll.options?._ak5eChargerStrike?.useId === strike.id) return;
    if (strike.roll !== undefined || child(actor, strike.id, 'chargerStrikeDamage')) {
      warnUser('This Momentous Strike already has its damage recorded, so no more Strike dice were added.');
      return;
    }
    const { momentum, die } = strikeResult(actor, strike);
    const stamped = { actorUuid: actor.uuid, useId: strike.id, stage: 'damage', activityUuid: str(marker.activityUuid) ?? str(activity?.uuid),
      targetUuid: str(marker.targetUuid), damageType: activityWeaponType(activity, roll) };
    roll.options ??= {};
    if (momentum > 0) roll.parts.push(`${momentum}d${die}`);
    roll.options._ak5eChargerStrike = stamped;
    config._ak5eChargerStrike = stamped;
    config.flags ??= {}; config.flags.ak5e ??= {};
    config.flags.ak5e.chargerNative = stamped;
    if (message && typeof message === 'object') {
      message.create = true;
      message.data ??= {}; message.data.flags ??= {}; message.data.flags.ak5e ??= {};
      message.data.flags.ak5e.chargerNative = stamped;
    }
    if (strike.result?.deathblow === true) {
      roll.options.flags ??= {}; roll.options.flags.ak5e ??= {};
      roll.options.flags.ak5e.ignoreResistance = true;
      roll.options.bypassResistance = true;
      roll.options.ak5eMarksman = { ...(roll.options.ak5eMarksman ?? {}), ignoreResistance: true };
      config.flags.ak5e.ignoreResistance = true;
    } else if (level(actor) >= 10 && momentum < 5) {
      warnUser(`Deathblow needs a Strike that consumed 5 or more Momentum; this one consumed ${momentum}, so its damage does not ignore Resistances.`);
    }
  } catch (error) { console.error('AK5e | Charger damage hook', error); }
}

async function recordCouchMessage(message, userId) {
  const marker = message?.flags?.ak5e?.chargerCouch ?? message?.data?.flags?.ak5e?.chargerCouch;
  if (!marker || userId !== globalThis.game?.user?.id) return;
  const actor = resolveActor(marker.actorUuid);
  if (!actor?.isOwner || !isCharger(actor)) return;
  const couch = vanguardUses.receipt(actor, marker.useId);
  if (!live(couch) || isLocked(couch) || couch.command !== 'chargerCouch') return;
  if (child(actor, couch.id, 'chargerCouchSpent')) return;
  await vanguardUses.command(actor, 'chargerCouchSpent', { confirmed: true, couchId: couch.id, activityUuid: marker.activityUuid },
    cid('couchSpent', couch.id));
  // Finalize this roll's reservation. A failed write already released it, and the TTL covers an abandoned roll.
  releaseCouchRoll(actor, couch.id, str(marker.token));
}

async function recordChargerMessage(message, _options, userId) {
  const marker = message?.flags?.ak5e?.chargerNative;
  if (!marker || userId !== globalThis.game?.user?.id) return;
  const command = marker.stage === 'attack' ? 'chargerStrikeAttack' : marker.stage === 'damage' ? 'chargerStrikeDamage' : null;
  const actor = resolveActor(marker.actorUuid);
  if (!command || !actor?.isOwner || !isCharger(actor)) return;
  const strike = vanguardUses.receipt(actor, marker.useId);
  if (strike?.command !== 'chargerMomentousStrike' || !live(strike)) return;
  if (child(actor, strike.id, command)) return;
  await vanguardUses.command(actor, command, { confirmed: true, useId: strike.id, messageUuid: message.uuid }, cid(marker.stage, `${strike.id}:${message.uuid}`));
}

function resetGeirskogul(actor, result, config) {
  if ((config?.type ?? result?.type) !== 'long') return undefined;
  if (!actor?.isOwner || !isCharger(actor) || state(actor).geirskogulUsed !== true) return undefined;
  return actor.update({ 'flags.ak5e.charger.geirskogulUsed': false });
}

/* ---------------------------------------------------------------- trigger events */
function killEvidenceEstablished(event) {
  const target = str(event.actorUuid);
  if (!target) return false;
  const hasHpFields = event.hpBefore !== undefined || event.hpAfter !== undefined;
  if (hasHpFields) {
    const before = Number(event.hpBefore), after = Number(event.hpAfter);
    return Number.isFinite(before) && before > 0 && Number.isFinite(after) && after <= 0;
  }
  const targetActor = resolveActor(target);
  if (!targetActor) return true; // legacy fieldless events with no resolvable actor are tolerated
  const hp = targetActor.system?.attributes?.hp?.value;
  return !(Number.isFinite(hp) && hp > 0);
}
function expireTipOpportunities(S, set, except = null) {
  for (const [name, value] of Object.entries(S.tipOpportunities ?? {})) {
    if (name === except) continue;
    if (entryOf(value)?.status === 'available') set[`tipOpportunities.${name}`] = { ...structuredClone(value), status: 'expired' };
  }
}

function eventSpec(actor, event, meta = {}) {
  const S = state(actor), key = turnKeyOf(event), id = kind => cid(kind, event.eventId);
  const base = { confirmed: true, kind: event.kind, eventId: event.eventId };
  if (event.kind === 'initiative') return { ...base, id: id('initiative'), title: 'Gathering Momentum', summary: 'Initiative: gain 1 Momentum.', gain: 1 };
  if (event.kind === 'combatEnd') {
    const set = {};
    for (const name of ['movement', 'lastMovedAttack', 'lastQualifiedAttack', 'lastKill', 'couchArmed', 'renewTurn']) if (entryOf(S[name]) || (name === 'renewTurn' && S.renewTurn)) set[name] = null;
    if (entryOf(actor?.flags?.ak5e?.charger?.renewClaims)) set.renewClaims = null;
    for (const map of ['marks', 'damaged', 'tipOpportunities']) for (const [name, value] of Object.entries(S[map] ?? {})) if (value) set[`${map}.${name}`] = null;
    if (!getPool(actor, 'momentum').value && !Object.keys(set).length) return null;
    return { ...base, id: id('combatEnd'), title: 'Combat ended', summary: 'Combat ended: lose all Momentum.', setMomentum: 0, set };
  }
  if (event.kind === 'attack') {
    const movement = entryOf(S.movement);
    if (!movement) return null;
    const attackId = str(event.attackId) ?? str(event.eventId);
    if (!attackId) return null;
    const touched = str(movement.touchedByAttackId);
    if (touched === attackId) return null;
    if (!touched) {
      return { ...base, id: id('attack'), title: 'Movement witness claimed',
        set: { movement: { ...structuredClone(movement), touchedByAttackId: attackId } },
        summary: 'The attested movement is now tied to this attack; a later hit from another attack cannot reuse it.' };
    }
    return { ...base, id: id('attack'), title: 'Movement witness expired',
      set: { movement: null },
      summary: 'The attested movement is no longer immediately before this attack: another attack rolled in between, so the witness is cleared.' };
  }
  if (event.kind === 'hit') {
    const target = str(event.targetUuid), movement = entryOf(S.movement);
    if (!target || !movement) return null;
    const activity = activityOf(event);
    const melee = !activity || isMeleeActivity(activity);
    const touched = str(movement.touchedByAttackId), attackId = str(event.attackId);
    const interrupted = touched !== null && attackId !== null && touched !== attackId;
    const matched = movement.targetUuid === target && !interrupted;
    const k = opaqueKey(target);
    const qualifies = matched && melee && movement.hostile === true && S.damaged?.[k] !== true;
    const set = { movement: null };
    if (matched && melee) {
      set.lastMovedAttack = { targetUuid: target, eventId: event.eventId, moveEventId: str(movement.eventId),
        attackId: str(event.attackId), activityUuid: str(event.activityUuid) };
    }
    if (qualifies) {
      set.lastQualifiedAttack = { attackId: str(event.attackId), targetUuid: target, eventId: event.eventId };
      set[`damaged.${k}`] = true;
    }
    return { ...base, id: id('hit'), title: 'Gathering Momentum', set, gain: qualifies ? 1 : 0,
      summary: qualifies ? 'Confirmed straight movement and a hostile melee hit on an undamaged Creature: gain 1 Momentum.'
        : interrupted ? 'Another attack followed the attested movement before this hit, so the movement is no longer immediately before it: no Momentum.'
          : matched ? 'The confirmed movement was used by this attack, but the target was not a hostile, undamaged Creature: no Momentum.'
            : 'The attested movement was toward another creature, so this hit cannot claim it: no Momentum.' };
  }
  if (event.kind === 'hitTaken') {
    const target = str(event.actorUuid);
    if (!target || target === actor.uuid) return null;
    const k = opaqueKey(target), moved = entryOf(S.lastMovedAttack);
    const advantage = level(actor) >= 4 && moved?.targetUuid === target;
    const multiplicity = resolveChargerReading(actor, 'chargerMarkMultiplicity', {}, 'perTarget');
    const set = { [`damaged.${k}`]: true,
      [`marks.${k}`]: { targetUuid: target, sourceUuid: actor.uuid, eventId: event.eventId, useId: id('hitTaken'), turnKey: key, advantage } };
    if (multiplicity.value === 'latestOnly') expireTipOpportunities(S, set);
    if (moved?.targetUuid === target) set.lastMovedAttack = null;
    const messageUuid = str(event.messageUuid);
    const strikeDamage = messageUuid ? undoList(actor).find(entry => entry.command === 'chargerStrikeDamage' && live(entry) && entry.result?.messageUuid === messageUuid) : null;
    return { ...base, id: id('hitTaken'), title: 'Mark for Elimination', set, ...(strikeDamage ? { parentUseId: strikeDamage.id } : {}),
      markMultiplicity: multiplicity.value, markMultiplicitySource: multiplicity.source,
      summary: `Marked ${nameOf(target)} until the beginning of your next Turn${advantage ? ' with Unbalancing Charge' : ''}.` };
  }
  if (event.kind === 'kill') {
    const target = str(event.actorUuid);
    if (!target || target === actor.uuid) return null;
    if (!killEvidenceEstablished(event)) return null;
    const k = opaqueKey(target), mark = entryOf(S.marks?.[k]);
    const sourceKill = meta.sourceKill === true;
    const multiplicity = resolveChargerReading(actor, 'chargerMarkMultiplicity', {}, 'perTarget');
    const set = {}, notes = [];
    if (sourceKill) set.lastKill = { eventId: event.eventId, targetUuid: target, turnKey: key };
    if (mark) {
      set[`marks.${k}`] = null;
      notes.push(`Marked ${nameOf(target)} reached 0 Hit Points: you can use Tip of the Spear.`);
      if (multiplicity.value === 'latestOnly') expireTipOpportunities(S, set, opaqueKey(event.eventId));
    }
    let gain = 0;
    const renewTurnKey = sourceKill && level(actor) >= 13 ? key : null;
    if (!sourceKill && !mark) return null;
    const markReceipt = mark?.useId ? vanguardUses.receipt(actor, mark.useId) : null;
    return { ...base, id: id('kill'), title: sourceKill ? 'Creature reduced to 0 Hit Points' : 'Marked creature reduced to 0 Hit Points', set, gain,
      sourceKill, tip: Boolean(mark), tipTargetUuid: target, markMultiplicity: multiplicity.value, markMultiplicitySource: multiplicity.source,
      ...(renewTurnKey ? { renewTurnKey } : {}),
      ...(live(markReceipt) ? { parentUseId: markReceipt.id } : {}),
      summary: notes.join(' ') || `${nameOf(target)} was reduced to 0 Hit Points.` };
  }
  if (event.kind === 'turnStart') {
    const set = { turn: { key, eventId: event.eventId }, expiredAtTurnStart: event.eventId };
    if (entryOf(actor?.flags?.ak5e?.charger?.renewClaims)) set.renewClaims = null;
    for (const name of ['movement', 'lastMovedAttack', 'lastQualifiedAttack', 'lastKill']) if (entryOf(S[name])) set[name] = null;
    for (const map of ['marks', 'damaged', 'tipOpportunities']) for (const [name, value] of Object.entries(S[map] ?? {})) if (value) set[`${map}.${name}`] = null;
    const couch = undoList(actor).filter(entry => entry.command === 'chargerCouch' && live(entry) && !isLocked(entry)).at(-1);
    const spent = couch && undoList(actor).some(entry => entry.command === 'chargerCouchSpent' && entry.parentUseId === couch.id && live(entry));
    const arm = couch && !spent && couch.id !== S.couchArmed?.useId && couch.result?.useTurnKey !== key
      ? { useId: couch.id, bonus: Number(couch.result?.bonus ?? 0), turnKey: key } : null;
    if (arm) set.couchArmed = arm; else if (entryOf(S.couchArmed)) set.couchArmed = null;
    return { ...base, id: id('turnStart'), title: 'Your Turn begins', set, summary: `Marks expired at the beginning of your Turn.${arm ? ` Couch is armed: your first Melee Attack Roll gets +${arm.bonus}.` : ''}` };
  }
  return null;
}

async function processFor(actor, event, meta = {}) {
  ensureNativeHooks();
  if (!actor?.isOwner || !isCharger(actor) || !str(event.eventId)) return;
  await serial(actor, async () => {
    const spec = eventSpec(actor, event, meta);
    if (!spec || vanguardUses.receipt(actor, spec.id)) return;
    const { id, ...data } = spec;
    await vanguardUses.command(actor, 'chargerEvent', data, id);
  });
}

async function handleEvent(event) {
  if (!event || typeof event.kind !== 'string') return;
  if (event.kind === 'combatEnd') {
    for (const uuid of Array.isArray(event.actorUuids) ? event.actorUuids : []) await processFor(resolveActor(uuid), event);
    return;
  }
  if (event.kind === 'kill') {
    const target = str(event.actorUuid);
    const killer = resolveActor(event.sourceActorUuid);
    const candidates = new Map();
    if (killer?.uuid && isCharger(killer)) candidates.set(killer.uuid, { actor: killer, sourceKill: true });
    for (const actor of chargerActors()) {
      if (candidates.has(actor.uuid)) continue;
      if (target && entryOf(state(actor).marks?.[opaqueKey(target)])) candidates.set(actor.uuid, { actor, sourceKill: false });
    }
    for (const candidate of candidates.values()) await processFor(candidate.actor, event, { sourceKill: candidate.sourceKill });
    return;
  }
  await processFor(resolveActor(event.kind === 'hitTaken' ? event.sourceActorUuid : event.actorUuid), event);
}

const nativeHookRegistries = new WeakSet();
const renewSocketRegistries = new WeakSet();
let registered = false;

/** Idempotent per Hooks registry, so the native bridge is also present after the host replaces its Hooks object. */
function ensureNativeHooks() {
  if (!globalThis.Hooks || nativeHookRegistries.has(Hooks)) return;
  nativeHookRegistries.add(Hooks);
  Hooks.on('dnd5e.preRollAttackV2', chargerPreRollAttack);
  Hooks.on('dnd5e.postBuildAttackRollConfig', chargerPostBuildAttack);
  Hooks.on('dnd5e.preRollDamageV2', chargerPreRollDamage);
  Hooks.on('dnd5e.restCompleted', resetGeirskogul);
  Hooks.on('createChatMessage', (message, options, userId) => {
    Promise.resolve().then(() => recordCouchMessage(message, userId)).catch(error => {
      console.error('AK5e | Charger Couch message', error);
      globalThis.ui?.notifications?.error?.('Charger could not record the Couch consumption. Retry the attack.');
    });
    Promise.resolve(recordChargerMessage(message, options, userId)).catch(error => {
      console.error('AK5e | Charger native message', error);
      globalThis.ui?.notifications?.error?.('Charger could not record the native roll. Review the roll and retry.');
    });
  });
}

const readings = {
  chargerCouchSnapshot: {
    label: 'Couch Momentum snapshot',
    options: [{ value: 'beforeGain', label: 'Before Couch\'s own Momentum gain (the pre-gain reading)' },
      { value: 'afterGain', label: 'After Couch\'s own Momentum gain' }]
  },
  chargerMomentumOnMiss: {
    label: 'Momentous Strike Momentum on a miss (the source does not print a miss case)',
    options: [{ value: 'attempt', label: 'Attempt: the Momentum is spent even if the attack misses.' },
      { value: 'refundMiss', label: 'Refund: a confirmed miss refunds this spend once.' }]
  },
  chargerMarkMultiplicity: {
    label: 'Multiple Mark reading',
    options: [{ value: 'perTarget', label: 'Per target: every Marked creature keeps its own Tip opportunity.' },
      { value: 'latestOnly', label: 'Latest only: retire only prior same-source Mark contributions.' }]
  },
  chargerGeirskogulSuccess: {
    label: 'Geirskögul success consequence (the printed source does not state one)',
    options: [{ value: 'preventsPush', label: 'Prevents the push: a successful Strength save stops the drive-back.' },
      { value: 'tableContinuation', label: 'Table continuation: the push continues as the table reads it.' }]
  },
  chargerCollisionDamage: {
    label: 'Collision damage: "half of the Damage dealt by the triggering Momentous Strike"',
    options: [{ value: 'rolled', label: 'Half of the Strike\'s native damage roll total' },
      { value: 'dealt', label: 'Half of the damage actually dealt after Resistances and Temporary HP (you enter it)' }]
  },
  chargerCollisionRounding: {
    label: 'Fractional collision half (the printed source does not specify rounding)',
    options: [{ value: 'floor', label: 'Floor: round the fractional half down.' },
      { value: 'ceil', label: 'Ceil: round the fractional half up.' },
      { value: 'tableReviewed', label: 'Table reviewed: record the whole amount and reason chosen at the table.' }]
  }
};

export function registerChargerFeatureHooks() {
  if (!getPoolDefinition('momentum')) definePool({ id: 'momentum', label: 'Momentum', max: MAX_MOMENTUM, initial: 0 });
  vanguardUses.register({ plans, readings, targetKinds: { chargerDamage: CHARGE_DAMAGE_KIND }, cleanup });
  registerVanguardTipGrantSource(CHARGER_TIP_GRANT_KIND, validateMarkTip);
  ensureNativeHooks();
  installRenewHealWrapper();
  // Each browser realm has its own socket. Registration remains idempotent per socket even when the test host
  // replaces its game object after this module's one-time event registration.
  const socket = globalThis.game?.socket;
  if (socket && !renewSocketRegistries.has(socket)) {
    renewSocketRegistries.add(socket);
    socket.on(RENEW_SOCKET_EVENT, async (request, reply) => {
      if (request?.action !== 'chargerRenewReserve' || !isElectedGM()) return;
      const response = await gmHandleReservation(request);
      await reply?.(response);
    });
  }
  if (registered) return;
  registered = true;
  for (const kind of ['initiative', 'attack', 'hit', 'hitTaken', 'kill', 'turnStart', 'combatEnd']) onAk5eEvent(kind, handleEvent);
}

/** Wrap vanguardUses.command so chargerEvent retries heal pending claims when a GM reconnects. */
let renewHealWrapped = false;
function installRenewHealWrapper() {
  if (renewHealWrapped) return;
  renewHealWrapped = true;
  const originalCommand = vanguardUses.command.bind(vanguardUses);
  vanguardUses.command = async function(actor, name, data = {}, operationId, requester) {
    if (name === 'chargerEvent' && data?.renewTurnKey) {
      try { await healPendingRenewClaims(actor, data.renewTurnKey); } catch { /* best-effort heal */ }
    }
    return originalCommand(actor, name, data, operationId, requester);
  };
}

/** The owner attests a straight, 15-foot move toward a creature before the attack that follows it. Validation happens before any write. */
export async function recordChargerMovement(actor, data) {
  ensureNativeHooks();
  need(actor?.isOwner && isCharger(actor), 'Choose an owned Charger.');
  need(data && typeof data === 'object' && !Array.isArray(data), 'A movement attestation payload is required.');
  need(data.confirmed === true, 'Confirm movement first.');
  const feet = strictWhole(data.feet, 'Movement feet', { allowString: true });
  need(typeof data.straight === 'boolean', 'Confirm whether the movement was straight with true or false.');
  need(data.hostile === undefined || typeof data.hostile === 'boolean', 'Confirm whether the target is hostile with true or false.');
  const straight = data.straight === true;
  const hostile = data.hostile === undefined ? true : data.hostile;
  const eventId = str(data.eventId) ?? globalThis.foundry?.utils?.randomID?.() ?? `move-${Date.now()}`;
  const warnings = [];
  if (feet < 15) warnings.push({ id: 'minimum', text: `A qualifying Charge needs at least 15 feet of straight movement immediately before the attack; ${feet} feet is short.` });
  if (!straight) warnings.push({ id: 'straight', text: 'Movement must be straight; confirm that the path was straight before this attack.' });
  const targetUuid = str(data.targetUuid);
  // Legacy callers without a resolvable target still receive the public prerequisite warning (Use anyway) first;
  // a technically invalid identity with no prerequisite warning is a hard refusal and writes nothing.
  const targetActor = targetUuid ? resolveActor(targetUuid) : null;
  if (!targetUuid || targetActor?.documentName !== 'Actor') {
    if (warnings.length) requireOverrides(warnings, data.overrides);
    need(targetUuid, 'Choose the creature you moved toward.');
    need(targetActor?.documentName === 'Actor', 'The attested movement target must resolve to a Creature.');
  }
  const targetName = targetActor.name ?? nameOf(targetUuid);
  return vanguardUses.command(actor, 'chargerEvent', { confirmed: true, kind: 'movement', eventId, title: 'Charger movement',
    summary: `Owner confirms ${feet} feet of ${straight ? 'straight' : 'non-straight'} movement toward ${targetName}${hostile ? '' : ' (not hostile)'}.`,
    warnings, overrides: data.overrides,
    set: { movement: { sourceActorUuid: actor.uuid, feet, straight, hostile, targetUuid, eventId,
      turnKey: currentTurnKey() } } }, cid('move', eventId));
}
