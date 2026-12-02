/**
 * Tactician uses and live adapters (WP vanguard-subclasses-vst, SPEC §1.3, §2.2–§2.5).
 *
 * State (`vanguardUses.data.tactician`, version 1):
 *   plans[]            { id, name, scope, subject, details, familiarity, createdAt }
 *   activePlanId       one active Plan per battle
 *   strategyUses{}     Strategy id → [{ zoneKey, inherited, inheritedFrom, turnKey }] this Long Rest
 *   zones{}            zoneKey → canonical zone record (follow/grounded, strategy, expiry, lineage)
 *   turn{ key, tactics[] }   named Tactics already used until the source's next-turn start
 *   rest{ cycle, plans, strategies[], bigPlan, checkmate }  Long-Rest-scoped counters
 *   bigPlan / checkmate      the live once-per-rest markers
 *   eventGrants{}      reaction-earned Tip grants (derived from canonical recipient replies)
 *
 * Strategy consumers (`tacticianStrategyConsume`) turn each of the seven Strategy descriptors
 * into a concrete output: Choke Point movement cost, Elastic Defence save outcome, Encirclement
 * DR-ignoring damage, Raid Speed, Rank Fighting retaliation, Strength in Numbers recipients and
 * Superior Firepower Advantage. Native `hit`/`hitTaken`/`save`/`attack`/`turnStart` events and
 * the attack/save pre-roll hooks feed `flags.ak5e.tactician.strategyLog` (ephemeral proof, no dice).
 * Every event consumer gates on token-vs-zone-cube membership at event time (spatial state, never
 * the stale Tactic recipient list): verified-outside is ignored, verified-inside applies, and an
 * unverifiable position is logged with a `position: 'unverified'` marker for the table. Pre-roll
 * hooks that would modify a native roll fail closed when presence is unverified.
 *
 * The single Acumen pool is `resourcePools.acumen` (2×PB, +3 with Officer). Spatial zones reuse
 * the VSI canonical `vanguardZone` deployable (follow default, explicit grounded reading = D04).
 * Recipient offers reuse the VSI canonical recipient API; nothing here re-implements it.
 */
import { vanguardUses } from './vanguard-uses.mjs';
import { distanceFeet } from './standard-bearer-rules.mjs';
import { vanguardLevel } from './vanguard-rules.mjs';
import {
  TACTICIAN_TACTICS, TACTICIAN_STRATEGIES, tacticianStrategy, tacticianPlanCap,
  tacticianAcumenMax, tacticianPlanPreview, tacticianMaximumDamage, tacticianStrategyEffect,
  TACTICIAN_ACUMEN_POOL
} from './tactician-rules.mjs';
import { definePool, getPoolDefinition, getPool } from './resource-pools.mjs';
import { spendResource, warn } from './play-uses.mjs';
import { need, opaqueKey, values, flag } from './operation-kernel.mjs';
import { registerVanguardRecipientActionKind, offerVanguardRecipientAction } from './vanguard-recipient-actions.mjs';
import { registerVanguardTipGrantSource } from './vanguard-extensions.mjs';
import { grantExtraReaction, getReactions, onAk5eEvent } from './trigger-events.mjs';
import { resolveDamage } from './damage-pipeline.mjs';
import {
  registerVanguardSpatialKinds, previewVanguardSpatial, useVanguardSpatial, undoVanguardSpatial, vanguardSpatialUses
} from './vanguard-uses.mjs';

const VERSION = 1;
const BRANCH_ID = 'subclass-vanguard-tactician';
const TACTICIAN_TIP_KIND = 'tactician-reaction-tip';
const COMMUNICATIONS = new Set(['audio', 'visual', 'radio', 'messenger']);
const ZONE_ACTIONS = new Set(['place', 'dismiss', 'refresh']);
const DESIGNATION_READINGS = ['combinedAction', 'freePlacement'];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ZONE_MS = 60_000;

const str = value => typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
const int = value => typeof value === 'number' && Number.isInteger(value) ? value : null;
const entryOf = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const live = receipt => Boolean(receipt) && receipt.status !== 'undone';
const warnUser = text => globalThis.ui?.notifications?.warn?.(text);
const isTactician = actor => values(actor?.items).some(item => item?.type === 'subclass'
  && (flag(item, 'chapterThreeId') === BRANCH_ID || item?.system?.identifier === 'tactician' || item?.name === 'Tactician'));

function resolve(uuid) {
  if (typeof uuid !== 'string' || !uuid) return null;
  try { return globalThis.fromUuidSync?.(uuid) ?? null; } catch { return null; }
}
function resolveActor(uuid) {
  const document = resolve(uuid);
  return document?.documentName === 'Token' ? document.actor ?? null : document;
}
const nameOf = uuid => resolveActor(uuid)?.name ?? resolve(uuid)?.name ?? uuid;

/** Combat-round turn key; null when no started combat exists. */
export function tacticianTurnKey() {
  const combat = globalThis.game?.combat;
  if (!combat?.started) return null;
  const round = int(combat.round), turn = int(combat.turn);
  return round === null || turn === null ? null : `${str(combat.uuid) ?? 'combat'}:${round}:${turn}`;
}

/** Long-Rest cycle marker: a new id is written by the rest hook, so every LR-scoped counter ends. */
export function tacticianRestCycle(actor) {
  const stored = flag(actor, 'tactician');
  return str(stored?.restCycle) ?? 'initial';
}

function restScope(state, actor) {
  ensureState(state);
  const cycle = tacticianRestCycle(actor);
  const current = state.data.tactician.rest;
  if (!entryOf(current) || current.cycle !== cycle) {
    state.data.tactician.rest = { cycle, plans: 0, strategies: [], bigPlan: 0, checkmate: 0 };
  }
  return state.data.tactician.rest;
}

function turnScope(state) {
  ensureState(state);
  const key = tacticianTurnKey();
  const current = entryOf(state.data.tactician.turn);
  if (!current || current.key !== key) state.data.tactician.turn = { key, tactics: [] };
  return state.data.tactician.turn;
}

function ensureState(state) {
  const data = entryOf(state.data) ? state.data : (state.data = {});
  if (!entryOf(data.tactician)) {
    data.tactician = { version: VERSION, plans: [], activePlanId: null, strategyUses: {}, zones: {},
      turn: { key: null, tactics: [] }, rest: { cycle: 'initial', plans: 0, strategies: [], bigPlan: 0, checkmate: 0 },
      bigPlan: null, checkmate: null, eventGrants: {} };
  }
  const tactician = data.tactician;
  if (!Array.isArray(tactician.plans)) tactician.plans = [];
  if (!entryOf(tactician.strategyUses)) tactician.strategyUses = {};
  if (!entryOf(tactician.zones)) tactician.zones = {};
  if (!entryOf(tactician.turn)) tactician.turn = { key: null, tactics: [] };
  if (!entryOf(tactician.rest)) tactician.rest = { cycle: 'initial', plans: 0, strategies: [], bigPlan: 0, checkmate: 0 };
  if (!entryOf(tactician.eventGrants)) tactician.eventGrants = {};
  tactician.version = VERSION;
  return tactician;
}

const readTactician = (actor) => entryOf(flag(actor, 'vanguardUses')?.data?.tactician) ?? null;

/** The canonical, validated zone list. Reading never writes. */
export function tacticianZones(actor) {
  const stored = readTactician(actor)?.zones;
  if (!entryOf(stored)) return [];
  const now = Date.now();
  return Object.entries(stored).filter(([, zone]) => entryOf(zone) && typeof zone.key === 'string').map(([key, zone]) => ({
    key, sceneUuid: str(zone.sceneUuid), anchorMode: zone.anchorMode === 'grounded' ? 'grounded' : 'follow',
    anchorTokenUuid: str(zone.anchorTokenUuid),
    point: entryOf(zone.point) && Number.isFinite(Number(zone.point.x)) && Number.isFinite(Number(zone.point.y))
      ? { x: Number(zone.point.x), y: Number(zone.point.y) } : null,
    strategyId: str(zone.strategyId),
    designation: str(zone.designation) ?? 'combinedAction',
    status: zone.status === 'dismissed' ? 'dismissed' : 'active',
    createdAt: Number(zone.createdAt) || 0, expiresAt: Number(zone.expiresAt) || 0,
    expired: zone.status !== 'dismissed' && Number(zone.expiresAt) > 0 && Number(zone.expiresAt) <= now,
    lineage: entryOf(zone.lineage) ? { ...zone.lineage } : null
  }));
}

/** Canonical Strategy applications for the current Long Rest. */
export function tacticianStrategyUses(actor) {
  const stored = readTactician(actor)?.strategyUses;
  if (!entryOf(stored)) return [];
  return Object.entries(stored).flatMap(([strategyId, entries]) => (Array.isArray(entries) ? entries : [])
    .filter(entry => entryOf(entry) && str(entry.zoneKey))
    .map(entry => ({ strategyId, zoneKey: entry.zoneKey, inherited: entry.inherited === true,
      inheritedFrom: str(entry.inheritedFrom), turnKey: str(entry.turnKey) })));
}

/* ------------------------------------------------------------------ pool */

let poolRegistered = false;
function ensureAcumenPool() {
  if (poolRegistered || getPoolDefinition(TACTICIAN_ACUMEN_POOL)) { poolRegistered = true; return; }
  definePool({ id: TACTICIAN_ACUMEN_POOL, label: 'Acumen', max: actor => tacticianAcumenMax(actor),
    appliesTo: actor => isTactician(actor), initial: 'max', recovery: [{ on: 'lr', amount: 'full' }] });
  poolRegistered = true;
}

/**
 * The pool's first value must exist before a spend: the shared pool kernel compares the
 * receipt against the live stored value, so a never-stored pool would reconcile 8→0. The
 * initialization is the canonical full value, never a spend, and no Confirmation has been
 * skipped (warnings and Cancel run before any plan applies).
 */
export async function initializeTacticianAcumen(actor) {
  ensureAcumenPool();
  const def = getPoolDefinition(TACTICIAN_ACUMEN_POOL);
  if (!def) return 0;
  const stored = entryOf(flag(actor, 'resourcePools')) ? flag(actor, 'resourcePools')[TACTICIAN_ACUMEN_POOL] : null;
  if (entryOf(stored) && Number.isInteger(stored.value)) return getPool(actor, TACTICIAN_ACUMEN_POOL).value;
  const max = tacticianAcumenMax(actor);
  await actor.update({ [`flags.ak5e.resourcePools.${TACTICIAN_ACUMEN_POOL}.value`]: max });
  return max;
}

/** Spend Acumen; the shared kernel records requested/actual/shortfall and clamps at 0. */
async function spendAcumen(actor, receipt, amount, label) {
  ensureAcumenPool();
  await initializeTacticianAcumen(actor);
  return spendResource(actor, receipt, { pool: TACTICIAN_ACUMEN_POOL, amount, label });
}

/* ------------------------------------------------------ recipient kinds */

const KIND_BY_TACTIC = new Map(TACTICIAN_TACTICS.map(tactic => [`tactician-${tactic.id}`, tactic]));
const ELASTIC_KIND = 'tactician-elasticDefence';
let tacticKindsGame = null;
const tacticKindsRegistered = new Set();

function registerTacticKinds() {
  // The recipient registry resets when the Foundry global (game) changes (tests, reconnect).
  if (tacticKindsGame !== globalThis.game) { tacticKindsGame = globalThis.game; tacticKindsRegistered.clear(); }
  for (const [kind, tactic] of KIND_BY_TACTIC) {
    if (tacticKindsRegistered.has(kind)) continue;
    registerVanguardRecipientActionKind(kind, {
      choices: [{ value: 'accept', label: 'Take the Tactic response' }, { value: 'decline', label: 'Decline' }],
      derive(source, { receipt, kind: offeredKind }) {
        need(receipt?.command === 'tacticianTactic' && receipt.result?.tacticId === tactic.id,
          `That use is not a ${tactic.name} Tactic.`);
        need(offeredKind === kind, 'The recipient kind does not match the recorded Tactic.');
        return { action: { name: `tactician-${tactic.id}`, label: tactic.name, reaction: tactic.reaction === true,
          tags: [`source:${source.uuid}`, `kind:${kind}`, `tactic:${tactic.id}`] }, warnings: [] };
      },
      validateTarget(context) {
        const invitation = context?.invitation;
        return Boolean(invitation && invitation.kind === kind && invitation.action?.name === `tactician-${tactic.id}`);
      },
      validateRevert() { return true; }
    });
    tacticKindsRegistered.add(kind);
  }
  if (!tacticKindsRegistered.has(ELASTIC_KIND)) {
    // Elastic Defence answers a recorded Strategy application, not a Tactic: the saver chooses
    // (owner-clicked) whether to spend their Reaction to move or keep the rolled save. The
    // confirmed reply is carried into the save resolution by the save event consumer below.
    registerVanguardRecipientActionKind(ELASTIC_KIND, {
      choices: [{ value: 'move', label: 'Use Reaction: move up to half Speed' }, { value: 'save', label: 'Keep the rolled save' }],
      derive(source, { receipt, kind: offeredKind }) {
        need(isTactician(source), 'Elastic Defence answers a Tactician\'s Strategy.');
        need(receipt?.command === 'tacticianStrategy' && receipt.result?.strategyId === 'elasticDefence',
          'Elastic Defence answers a recorded Elastic Defence Strategy application.');
        need(offeredKind === ELASTIC_KIND, 'The recipient kind does not match the recorded Strategy.');
        return { action: { name: ELASTIC_KIND, label: 'Elastic Defence', reaction: true,
          tags: [`source:${source.uuid}`, `kind:${ELASTIC_KIND}`, 'strategy:elasticDefence'] }, warnings: [] };
      },
      validateTarget(context) {
        const invitation = context?.invitation;
        return Boolean(invitation && invitation.kind === ELASTIC_KIND && invitation.action?.name === ELASTIC_KIND);
      },
      validateRevert() { return true; }
    });
    tacticKindsRegistered.add(ELASTIC_KIND);
  }
}

/** The recipient reply records that carry an actual Reaction spend for this source. */
function reactionReplies(sourceActor) {
  const replies = [];
  for (const candidate of values(globalThis.game?.actors)) {
    const stored = flag(candidate, 'vanguardRecipientReplies')?.replies;
    if (!entryOf(stored)) continue;
    for (const [operationId, reply] of Object.entries(stored)) {
      if (!entryOf(reply) || reply.sourceActorUuid !== sourceActor.uuid) continue;
      if (reply.status !== 'responded' || reply.reaction?.spent !== true) continue;
      replies.push({ operationId, reply, recipient: candidate });
    }
  }
  return replies;
}

/**
 * Level-4 Reaction-earned Tip: a Tactic recipient who actually spent their Reaction answers
 * inside the source zone earns ONE Tip on the same creature, ignoring range. The canonical
 * recipient reply is the grant proof; the shared Tip command enforces one use per grant.
 */
function validateTacticianReactionTip(actor, sourceEventId, grantIndex) {
  if (grantIndex !== 1) return { ok: false, reason: 'A Tactician Reaction response grants a single Tip of the Spear use.' };
  const found = reactionReplies(actor).find(entry => entry.operationId === sourceEventId);
  if (!found) return { ok: false, reason: 'No recorded Tactic response with an actual Reaction spend matches that event.' };
  const receipt = vanguardUses.receipt(actor, found.reply.useId);
  if (!live(receipt) || receipt.command !== 'tacticianTactic') return { ok: false, reason: 'The source Tactic use is no longer active.' };
  const slot = (receipt.result?.recipients ?? []).find(entry => entry.key === found.reply.key && entry.uuid === found.reply.recipientActorUuid);
  const zoneKey = str(slot?.zoneKey) ?? str(receipt.result?.zoneKey);
  if (!zoneKey) return { ok: false, reason: 'That Tactic response was not delivered inside a recorded Strategic Zone.' };
  const zone = tacticianZones(actor).find(candidate => candidate.key === zoneKey && candidate.status === 'active' && !candidate.expired);
  if (!zone) return { ok: false, reason: 'The Strategic Zone recorded with that Tactic response is no longer active.' };
  return { ok: true, targetUuid: found.reply.recipientActorUuid ?? found.recipient.uuid, rangeMode: 'ignore', parentUseId: receipt.id };
}

/* ---------------------------------------------------------------- plans */

/** Tactic-specific canonical effect metadata reused by the sheet and the public card. */
function tacticEffects(tactic, data, cleanRecipients) {
  const effects = {};
  if (tactic.linkedMoves) effects.linkedMoves = cleanRecipients.map(recipient => ({ key: recipient.key, uuid: recipient.uuid }));
  if (tactic.shieldWall) effects.shieldWall = { perContributor: 1, heavyShield: 2, scope: 'otherCreatures',
    until: 'sourceNextTurnStart', onlyWhileInside: true, exclusion: 'contributorsAreExcluded' };
  if (tactic.save) {
    const allies = data.alliesWithin5Feet === undefined ? null : Number(data.alliesWithin5Feet);
    need(data.alliesWithin5Feet === undefined || (Number.isInteger(allies) && allies >= 0 && allies <= 12),
      'Record the allies within 5 feet of the target as a whole number from 0 to 12.');
    effects.save = { ability: tactic.save.ability, baseDC: tactic.save.baseDC,
      dc: allies === null ? null : tactic.save.baseDC + tactic.save.perAdditionalAlly * Math.max(0, allies - 1),
      perAdditionalAlly: tactic.save.perAdditionalAlly, alliesWithin5Feet: allies,
      onFailure: 'prone_cannotStandUntilNextTurnEnd' };
  }
  if (data.cantrip === true) {
    effects.substitution = 'matchingSpellAttackCantrip';
    effects.dazed = { until: 'endOfTargetNextTurn', subtract: '1d4', ownerClicked: true, appliesTo: 'attacksAndSaves' };
  } else if (data.cantrip !== undefined) {
    need(typeof data.cantrip === 'boolean', 'Confirm whether the matching spell-attack cantrip was substituted.');
  }
  return effects;
}

/* --------------------------------------------------- strategy consumers */

/**
 * A Strategy descriptor does nothing until something consumes it. Each of the seven
 * registered Strategies has exactly one consumer here that turns the descriptor into a
 * concrete table output: a movement cost, a save outcome, a resolved damage instance, a
 * Speed patch, a retaliation opportunity, a recipient allowance or an attack modifier.
 * Consumers validate their input, never roll dice and never apply HP.
 */
const positiveWhole = value => Number.isInteger(value) && value > 0 ? value : null;
const wholeNumber = value => Number.isInteger(value) && value >= 0 ? value : null;

/** Choke Point: a hostile hit in the zone pays double movement through connected zones. */
export function tacticianChokePointCost({ feet } = {}) {
  const amount = positiveWhole(feet);
  need(amount !== null, 'Record the creature\'s movement as a whole number of feet greater than 0.');
  return { effect: 'difficultTerrain', appliesTo: 'creature', multiplier: 2, movementCostFeet: amount * 2,
    scope: 'connectedSameStrategy', expiry: 'targetTurnStart' };
}

/** Elastic Defence: an area Dexterity save auto-succeeds when the Reaction movement leaves the area. */
export function tacticianElasticDefenceSave({ ability = 'dex', area = false, movementLeavesArea = false } = {}) {
  need(ability === 'dex', 'Elastic Defence applies to a Dexterity save.');
  need(area === true, 'Elastic Defence applies only to an area effect.');
  const escaped = movementLeavesArea === true;
  return { effect: 'areaSaveEscape', ability: 'dex', area: true, choices: ['move', 'save'],
    outcome: escaped ? 'success' : 'choice', automaticSuccess: escaped, autoRoll: false };
}

/** Encirclement: an allied attack ignores DR (never Resistance) when two other allies reach the target. */
export function tacticianEncirclementDamage({ amount, type, reduction = 0, resistance = false, alliesReaching = 0 } = {}) {
  const total = wholeNumber(amount);
  need(total !== null, 'Record the attack damage as a whole number of 0 or more.');
  const dr = wholeNumber(reduction);
  need(dr !== null, 'Record any damage reduction as a whole number of 0 or more.');
  const reach = wholeNumber(alliesReaching);
  need(reach !== null, 'Record the allies reaching the target as a whole number of 0 or more.');
  need(typeof resistance === 'boolean', 'Confirm whether the target has Resistance.');
  if (reach < 2) return { effect: 'ignoreDR', appliesTo: 'allyAttack', applied: false, amount: total,
    final: total, reason: 'Two other allies must reach the target.' };
  const resolved = resolveDamage({ amount: total, type: typeof type === 'string' && type ? type : undefined,
    reduction: dr, resistance, ignoreDR: true, hp: { value: total, max: total, temp: 0 } });
  return { effect: 'ignoreDR', appliesTo: 'allyAttack', applied: true, amount: total, reduction: dr,
    ignoresResistance: false, resistance, final: resolved.final, drBypassed: true };
}

/** Raid: +10 Speed through the end of the next turn, plus a 10-foot knockback on a target at most one size larger. */
export function tacticianRaidOutput({ speed, targetSizeDelta = 0 } = {}) {
  const base = speed === undefined ? null : positiveWhole(speed);
  need(speed === undefined || base !== null, 'Record the current Speed as a whole number of feet greater than 0.');
  const delta = wholeNumber(targetSizeDelta);
  need(delta !== null, 'Record the target size difference as a whole number of 0 or more.');
  return { effect: 'speedBonus', speedBonus: 10, speed: base === null ? null : base + 10,
    duration: 'throughEndOfNextTurn',
    knockback: { feet: 10, maxSizeDelta: 1, eligible: delta <= 1, movement: 'confirmed' } };
}

/** Rank Fighting: other allies in reach of both the attacker and the attacked ally may react. */
export function tacticianRankFightingResponders({ attackerFeet, allyFeet, responders = [] } = {}) {
  const attacker = wholeNumber(attackerFeet);
  const ally = wholeNumber(allyFeet);
  need(attacker !== null && ally !== null, 'Record the attacker and ally distances as whole feet of 0 or more.');
  need(Array.isArray(responders), 'The responding allies must be a list.');
  const eligible = [], seen = new Set();
  for (const responder of responders) {
    need(entryOf(responder), 'Each responding ally must be an object.');
    const uuid = str(responder.uuid);
    need(uuid, 'Each responding ally needs a creature UUID.');
    need(!seen.has(uuid), 'Remove duplicate responding allies.');
    seen.add(uuid);
    const reach = wholeNumber(responder.reachFeet);
    need(reach !== null, 'Each responding ally needs a reach in whole feet of 0 or more.');
    if (attacker <= reach && ally <= reach) eligible.push({ uuid, name: str(responder.name) ?? nameOf(uuid) });
  }
  return { effect: 'reactionRetaliation', appliesTo: 'otherAllies', optional: true,
    requires: { attackerInReach: true, allyInReach: true }, eligible };
}

/** Strength in Numbers: one additional recipient for a single-target Tactic. */
export function tacticianStrengthInNumbersCap({ baseCap = 1 } = {}) {
  const base = positiveWhole(baseCap);
  need(base !== null, 'A single-target Tactic has a recipient cap of at least 1.');
  return { effect: 'extraRecipient', appliesTo: 'singleTargetTactic', amount: 1, baseCap: base, cap: base + 1 };
}

/** Superior Firepower: Advantage against a creature attacked since the end of that ally's last turn. */
export function tacticianSuperiorFirepowerOutput({ alreadyAdvantaged = false, attackedSinceLastTurnEnd = false } = {}) {
  need(typeof alreadyAdvantaged === 'boolean', 'Confirm whether the attack already had Advantage.');
  need(typeof attackedSinceLastTurnEnd === 'boolean', 'Confirm whether the creature was attacked since the end of that ally\'s last turn.');
  if (!attackedSinceLastTurnEnd) return { effect: 'attackAdvantage', appliesTo: 'allyRangedAttack', applied: false,
    advantage: false, rider: null, condition: 'attackedSinceAllyLastTurnEnd' };
  return { effect: 'attackAdvantage', appliesTo: 'allyRangedAttack', applied: true, advantage: true,
    condition: 'attackedSinceAllyLastTurnEnd',
    rider: alreadyAdvantaged ? { dice: '1d8', oncePerTurn: true, ownerClicked: true, autoRoll: false } : null };
}

const STRATEGY_CONSUMERS = Object.freeze({
  chokePoint: input => tacticianChokePointCost(input),
  elasticDefence: input => tacticianElasticDefenceSave(input),
  encirclement: input => tacticianEncirclementDamage(input),
  raid: input => tacticianRaidOutput(input),
  rankFighting: input => tacticianRankFightingResponders(input),
  strengthInNumbers: input => tacticianStrengthInNumbersCap(input),
  superiorFirepower: input => tacticianSuperiorFirepowerOutput(input)
});

/** The active zone and the registered Strategy applied to it, or null. */
function zoneStrategyOf(actor, zoneKey) {
  const key = str(zoneKey);
  if (!key) return null;
  const stored = readTactician(actor)?.zones?.[key];
  if (!entryOf(stored) || stored.status === 'dismissed') return null;
  const strategy = tacticianStrategy(str(stored.strategyId));
  return strategy ? { strategy, key, zone: stored } : null;
}

/** Run the registered consumer for the Strategy applied to `zoneKey`. */
export function tacticianStrategyConsume(actor, { zoneKey, input = {} } = {}) {
  const found = zoneStrategyOf(actor, zoneKey);
  need(found, 'Apply a Strategy to that active Strategic Zone first.');
  need(entryOf(input), 'A Strategy consumer input must be an object.');
  const consumer = STRATEGY_CONSUMERS[found.strategy.id];
  need(consumer, `The ${found.strategy.name} Strategy has no registered consumer.`);
  return { strategy: found.strategy.id, zoneKey: found.key, ...consumer(input) };
}

/* ------------------------------------- strategy event/output consumers */

const STRATEGY_LOG_LIMIT = 20;

/** Ephemeral Strategy proof/output log, keyed by zone. It spends nothing and is not a receipt. */
export function tacticianStrategyLog(actor) {
  const stored = entryOf(flag(actor, 'tactician')?.strategyLog) ? flag(actor, 'tactician').strategyLog : {};
  const out = {};
  for (const [key, entries] of Object.entries(stored)) {
    if (!Array.isArray(entries)) continue;
    out[key] = entries.filter(entryOf).map(entry => ({ ...entry }));
  }
  return out;
}

async function appendStrategyLog(actor, zoneKey, entry) {
  if (!actor?.isOwner || !entryOf(entry)) return null;
  const key = str(zoneKey);
  const eventId = str(entry.eventId);
  if (!key || !eventId) return null;
  const stored = tacticianStrategyLog(actor);
  const current = stored[key] ?? [];
  const replay = current.find(item => item.eventId === eventId);
  if (replay) return replay;
  const next = { ...stored, [key]: [...current, { ...entry, eventId }].slice(-STRATEGY_LOG_LIMIT) };
  await actor.update({ 'flags.ak5e.tactician.strategyLog': next });
  return next[key].at(-1);
}

function tacticianActors() {
  const found = new Map();
  const add = actor => { if (actor?.uuid && isTactician(actor) && !found.has(actor.uuid)) found.set(actor.uuid, actor); };
  for (const actor of values(globalThis.game?.actors)) add(actor);
  for (const turn of values(globalThis.game?.combat?.turns)) add(turn?.actor);
  for (const token of values(globalThis.canvas?.tokens?.placeables)) add(token?.actor);
  return [...found.values()];
}

function activeStrategyZones(actor) {
  return tacticianZones(actor).filter(zone => zone.status === 'active' && !zone.expired && zone.strategyId)
    .map(zone => ({ zone, strategy: tacticianStrategy(zone.strategyId) }))
    .filter(entry => Boolean(entry.strategy));
}

/** Creatures recorded as recipients of a live Tactic delivered from this zone. This is only the
 * candidate pool for Rank Fighting responders: zone membership at event time is always measured
 * spatially below, never taken from this list. */
function tacticRecipientsFromZone(actor, zoneKey) {
  const recipients = new Map();
  for (const receipt of vanguardUses.state(actor).undo) {
    if (!live(receipt) || receipt.command !== 'tacticianTactic' || receipt.result?.settlement) continue;
    if (str(receipt.result?.zoneKey) !== str(zoneKey)) continue;
    for (const recipient of Array.isArray(receipt.result?.recipients) ? receipt.result.recipients : []) {
      if (str(recipient?.uuid)) recipients.set(recipient.uuid, str(recipient.name) ?? nameOf(recipient.uuid));
    }
  }
  return recipients;
}

/** Resolve a token or actor UUID to the creature's Actor UUID. */
function creatureUuid(value) {
  if (typeof value !== 'string' || !value) return null;
  const document = resolve(value);
  if (document?.documentName === 'Token') return document.actor?.uuid ?? value;
  return document?.uuid ?? value;
}

/* -------------------------------- spatial membership at event time ------- */

const ZONE_SIZE_FEET = 15;
const DEFAULT_GRID = Object.freeze({ size: 100, distance: 5, units: 'ft' });

/** Scene grid for a zone: the zone scene when it resolves, else the viewed canvas scene, else the Foundry default. */
function zoneGrid(zone) {
  let grid = null;
  try { grid = resolve(str(zone?.sceneUuid))?.grid ?? null; } catch { grid = null; }
  grid ??= globalThis.canvas?.scene?.grid ?? globalThis.canvas?.grid ?? null;
  if (grid && Number.isFinite(Number(grid.size)) && Number.isFinite(Number(grid.distance))
    && Number(grid.size) > 0 && Number(grid.distance) > 0) return { grid, assumed: false };
  return { grid: DEFAULT_GRID, assumed: true };
}

/** Centre of a token-like in scene pixels: live centre API, else top-left plus token extents. */
function tokenCenterLike(token, gridSize) {
  if (!token || typeof token !== 'object') return null;
  try {
    const centre = token.getCenterPoint?.();
    if (centre && Number.isFinite(Number(centre.x)) && Number.isFinite(Number(centre.y)))
      return { x: Number(centre.x), y: Number(centre.y) };
  } catch { /* fall through to extents */ }
  const size = Number.isFinite(Number(gridSize)) && Number(gridSize) > 0 ? Number(gridSize) : 100;
  if (!Number.isFinite(Number(token.x)) || !Number.isFinite(Number(token.y))) return null;
  const width = Number.isFinite(Number(token.width)) ? Number(token.width) : 1;
  const height = Number.isFinite(Number(token.height)) ? Number(token.height) : 1;
  return { x: Number(token.x) + width * size / 2, y: Number(token.y) + height * size / 2 };
}

/**
 * A creature's scene point at event time. Event payloads may carry an explicit table-attested
 * `positions` map ({ [actorOrTokenUuid]: { x, y } } scene-pixel centres on the zone scene);
 * otherwise live token documents, the actor's active tokens and the viewed canvas are read.
 * Returns null when no position can be resolved (the caller marks the outcome unverified).
 */
function resolveCreaturePoint(ref = {}, event = null) {
  const actorUuid = str(ref.actorUuid), tokenUuid = str(ref.tokenUuid);
  const positions = entryOf(event?.positions) ? event.positions : null;
  if (positions) {
    for (const key of [actorUuid, tokenUuid]) {
      const point = key ? positions[key] : null;
      if (entryOf(point) && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)))
        return { x: Number(point.x), y: Number(point.y), origin: 'event' };
    }
  }
  for (const key of [tokenUuid, actorUuid]) {
    if (!key) continue;
    try {
      const document = resolve(key);
      if (document?.documentName === 'Token') {
        const centre = tokenCenterLike(document, document.parent?.grid?.size);
        if (centre) return { ...centre, origin: 'live' };
      }
    } catch { /* keep resolving */ }
  }
  try {
    const actor = actorUuid ? resolve(actorUuid) : null;
    const centre = tokenCenterLike(actor?.getActiveTokens?.()?.[0], actor?.parent?.grid?.size);
    if (centre) return { ...centre, origin: 'live' };
  } catch { /* keep resolving */ }
  for (const placeable of values(globalThis.canvas?.tokens?.placeables)) {
    const ownerUuid = placeable?.actor?.uuid ?? placeable?.document?.actor?.uuid ?? null;
    if (!actorUuid || ownerUuid !== actorUuid) continue;
    const centre = tokenCenterLike(placeable?.document ?? placeable, globalThis.canvas?.scene?.grid?.size);
    if (centre) return { ...centre, origin: 'canvas' };
  }
  return null;
}

/** Centre of a zone cube: the grounded point, or the source token for a following zone. */
function tacticianZoneCenter(tactician, zone, event = null) {
  if (zone.anchorMode === 'grounded') return zone.point ? { ...zone.point, origin: 'grounded' } : null;
  const follow = resolveCreaturePoint({ actorUuid: tactician?.uuid }, event);
  return follow ? { ...follow, origin: 'follow' } : null;
}

/** Axis-aligned cube test: |dx| and |dy| in feet are both within half the cube size. */
export function tacticianPointInZone(grid, center, point, sizeFeet = ZONE_SIZE_FEET) {
  const size = Number(grid?.size), dist = Number(grid?.distance);
  if (!entryOf(center) || !entryOf(point)) return null;
  if (!Number.isFinite(size) || !Number.isFinite(dist) || size <= 0 || dist <= 0) return null;
  if (!Number.isFinite(Number(center.x)) || !Number.isFinite(Number(center.y))) return null;
  if (!Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return null;
  if (!Number.isFinite(Number(sizeFeet)) || Number(sizeFeet) <= 0) return null;
  const halfPx = Number(sizeFeet) / 2 / (dist / size);
  return Math.abs(Number(point.x) - Number(center.x)) <= halfPx + 1e-6
    && Math.abs(Number(point.y) - Number(center.y)) <= halfPx + 1e-6;
}

/**
 * Zone membership at event time. `inside` is true/false when both ends resolve and null when
 * either end is unverifiable; callers ignore false, apply true, and mark null `unverified`.
 */
export function tacticianZoneContains(tactician, zone, ref = {}, event = null) {
  const { grid, assumed } = zoneGrid(zone);
  const center = tacticianZoneCenter(tactician, zone, event);
  const point = resolveCreaturePoint(ref, event);
  if (!center || !point) return { inside: null, center, point, grid, gridAssumed: assumed, origin: point?.origin ?? center?.origin ?? null };
  const inCube = tacticianPointInZone(grid, center, point);
  return { inside: inCube, center, point, grid, gridAssumed: assumed, origin: point.origin };
}

/** Feet between two scene points on the zone grid (the canonical distance output, reused). */
function tacticianFeetBetween(a, b, grid) {
  const feet = distanceFeet({ grid: grid ?? DEFAULT_GRID }, a, b);
  return Math.round(feet * 100) / 100;
}

/** Latest live Strategy application receipt for a zone, the parent of recipient offers. */
function strategyReceiptFor(tactician, strategyId, zoneKey) {
  const matches = vanguardUses.state(tactician).undo.filter(entry => live(entry) && entry.command === 'tacticianStrategy'
    && entry.result?.strategyId === strategyId && str(entry.result?.zoneKey) === str(zoneKey));
  return matches.at(-1) ?? null;
}

/** Responder reach in feet: table-attested per-event map, else the standard 5-foot melee reach. */
function reachFor(event, uuid) {
  const raw = entryOf(event?.reaches) ? event.reaches[uuid] : undefined;
  if (Number.isInteger(raw) && raw >= 0) return { feet: raw, assumed: false };
  return { feet: 5, assumed: true };
}

/** A confirmed Elastic Defence reply for one save offer (exact key first, then the latest for the saver). */
function elasticReplyFor(tactician, useId, key, saverUuid) {
  if (!saverUuid || !useId) return null;
  let fallback = null;
  for (const candidate of values(globalThis.game?.actors)) {
    const stored = flag(candidate, 'vanguardRecipientReplies')?.replies;
    if (!entryOf(stored)) continue;
    for (const reply of Object.values(stored)) {
      if (!entryOf(reply) || reply.kind !== ELASTIC_KIND) continue;
      if (reply.recipientActorUuid !== saverUuid || reply.status !== 'responded') continue;
      if (reply.useId !== useId) continue;
      if (reply.key === key) return reply;
      fallback = reply;
    }
  }
  return fallback;
}

async function strategyHitTaken(event) {
  if (event?.hostile !== true) return;
  const target = creatureUuid(event.actorUuid);
  if (!target) return;
  for (const tactician of tacticianActors()) {
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'chokePoint') continue;
      // Choke Point fires only while the hit hostile creature is inside this zone cube.
      const where = tacticianZoneContains(tactician, zone, { actorUuid: target, tokenUuid: str(event.tokenUuid) }, event);
      if (where.inside === false) continue;
      await appendStrategyLog(tactician, zone.key, { eventId: event.eventId, kind: 'difficultTerrain',
        targetUuid: target, amount: Number(event.amount) || 0, expiry: 'targetTurnStart', movementMultiplier: 2,
        turnKey: tacticianTurnKey(), position: where.inside === null ? 'unverified' : 'verified' });
    }
  }
}

async function strategySave(event) {
  const marker = event?.raw?.rolls?.[0]?.options?.ak5eElasticDefence;
  if (!marker || marker.strategy !== 'elasticDefence') return;
  if (event?.ability !== undefined && event.ability !== 'dex') return;
  const actorUuid = creatureUuid(event?.actorUuid);
  if (!actorUuid) return;
  // The table attests the post-move position on the resolution roll (or the event): the marker
  // alone is stale once the owner moves the token after the pre-roll offer.
  const escaped = marker.movementLeavesArea === true || event?.movementLeavesArea === true;
  for (const tactician of tacticianActors()) {
    const zoneKey = str(marker.zoneKey);
    if (!zoneKey) continue;
    const found = activeStrategyZones(tactician)
      .find(entry => entry.zone.key === zoneKey && entry.strategy.id === 'elasticDefence');
    if (!found) continue;
    // The recipient-controlled choice (move vs save) confirmed before resolution is carried
    // into the outcome: a confirmed move with a spent Reaction that leaves the area succeeds
    // automatically, including on the native roll. Anything else keeps the rolled save.
    const reply = elasticReplyFor(tactician, str(marker.useId), str(marker.offerKey), actorUuid);
    const choseMove = reply?.choice === 'move' && reply.reaction?.spent === true;
    // Confirmed exit path: a recorded move choice plus a spent Reaction plus attested exit
    // (movementLeavesArea) resolves on the exit path, not the current position, so the saver
    // may already be outside the cube at resolution. Anything else still gates on
    // inside-at-resolution; outside without a confirmed exit is ignored.
    const confirmedExit = choseMove && escaped;
    const where = tacticianZoneContains(tactician, found.zone, { actorUuid, tokenUuid: str(event.tokenUuid) }, event);
    if (where.inside === false && !confirmedExit) continue;
    const position = where.inside === null ? 'unverified' : 'verified';
    if (confirmedExit) {
      const output = tacticianElasticDefenceSave({ ability: 'dex', area: true, movementLeavesArea: true });
      let nativeAutoSuccess = false;
      try {
        for (const roll of event.raw.rolls ?? []) {
          if (!roll || typeof roll !== 'object') continue;
          roll.options ??= {};
          roll.options.target = 0;
          roll.options.ak5eElasticDefence = { ...(roll.options.ak5eElasticDefence ?? {}),
            resolved: { outcome: 'success', choice: 'move', confirmed: true, ownerClicked: true, autoRoll: false } };
        }
        nativeAutoSuccess = true;
      } catch { nativeAutoSuccess = false; }
      await appendStrategyLog(tactician, zoneKey, { eventId: event.eventId, kind: output.effect, actorUuid,
        choice: 'move', confirmed: true, outcome: output.outcome, automatic: output.automaticSuccess,
        autoRoll: false, nativeAutoSuccess, position, movementLeavesArea: true, exitConfirmed: true });
      continue;
    }
    // Without the confirmed move (choice plus a spent Reaction) the resolution keeps the rolled
    // save, even when the area was left: an unattested escape never auto-succeeds.
    const output = tacticianElasticDefenceSave({ ability: 'dex', area: true, movementLeavesArea: false });
    await appendStrategyLog(tactician, zoneKey, { eventId: event.eventId, kind: output.effect, actorUuid,
      choice: reply?.choice ?? null, confirmed: reply != null, outcome: output.outcome,
      automatic: output.automaticSuccess, autoRoll: false, nativeAutoSuccess: false, position });
  }
}

async function strategyAttack(event) {
  const attacker = creatureUuid(event?.actorUuid);
  const target = creatureUuid(event?.targetUuid) ?? creatureUuid(event?.targetUuids?.[0]);
  if (!target) return;
  // Rank Fighting answers a Melee Attack; an explicit non-melee attack type is not one.
  const attackType = event?.attackType ?? event?.actionType ?? null;
  if (attackType !== null && attackType !== undefined && !/^(mwak|melee)$/i.test(String(attackType))) return;
  for (const tactician of tacticianActors()) {
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'rankFighting') continue;
      // The attacked ally must be inside this zone cube; outside is ignored.
      const targetIn = tacticianZoneContains(tactician, zone, { actorUuid: target, tokenUuid: str(event.targetTokenUuid) }, event);
      if (targetIn.inside === false) continue;
      const attackerPt = resolveCreaturePoint({ actorUuid: attacker, tokenUuid: str(event.tokenUuid) }, event);
      const allyPt = resolveCreaturePoint({ actorUuid: target, tokenUuid: str(event.targetTokenUuid) }, event);
      const recipients = tacticRecipientsFromZone(tactician, zone.key);
      const eligible = [];
      for (const [uuid, name] of recipients) {
        if (uuid === target || uuid === attacker) continue;
        const responderPt = resolveCreaturePoint({ actorUuid: uuid }, event);
        const reach = reachFor(event, uuid);
        const attackerFeet = attackerPt && responderPt ? tacticianFeetBetween(attackerPt, responderPt, targetIn.grid) : null;
        const allyFeet = allyPt && responderPt ? tacticianFeetBetween(allyPt, responderPt, targetIn.grid) : null;
        if (attackerFeet !== null && allyFeet !== null) {
          // Both the attacker and the attacked ally must be within the responder's reach.
          if (attackerFeet <= reach.feet + 1e-6 && allyFeet <= reach.feet + 1e-6) {
            eligible.push({ uuid, name, attackerFeet, allyFeet, reachFeet: reach.feet,
              ...(reach.assumed ? { reachAssumed: true } : {}) });
          }
          continue;
        }
        eligible.push({ uuid, name, attackerFeet, allyFeet, reachFeet: reach.feet, unverified: true,
          ...(reach.assumed ? { reachAssumed: true } : {}) });
      }
      await appendStrategyLog(tactician, zone.key, { eventId: event.eventId, kind: 'reactionRetaliation',
        attackerUuid: attacker, targetUuid: target, optional: true, eligible, reachCheck: 'measured',
        melee: attackType === null || attackType === undefined ? 'unverified' : 'melee',
        position: targetIn.inside === null ? 'unverified' : 'verified' });
    }
  }
}

async function strategyHitProof(event) {
  const target = creatureUuid(event?.targetUuid) ?? creatureUuid(event?.targetUuids?.[0]);
  if (!target) return;
  for (const tactician of tacticianActors()) {
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'superiorFirepower') continue;
      await appendStrategyLog(tactician, zone.key, { eventId: event.eventId, kind: 'attacked', targetUuid: target,
        round: Number(event.round) || 0, turn: Number(event.turn) || 0, turnKey: tacticianTurnKey() });
    }
  }
}

async function strategyTurnStart(event) {
  const actor = creatureUuid(event?.actorUuid);
  if (!actor) return;
  for (const tactician of tacticianActors()) {
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'raid') continue;
      // Raid fires when the ally begins their turn inside this zone cube, not on any recipient turn.
      const where = tacticianZoneContains(tactician, zone, { actorUuid: actor, tokenUuid: str(event.tokenUuid) }, event);
      if (where.inside === false) continue;
      const output = tacticianRaidOutput({});
      await appendStrategyLog(tactician, zone.key, { eventId: event.eventId, kind: output.effect, actorUuid: actor,
        trigger: 'begin', speedBonus: output.speedBonus, duration: output.duration, applied: false,
        position: where.inside === null ? 'unverified' : 'verified',
        manual: 'Add 10 feet of Speed to that ally through the end of their next turn.' });
    }
  }
}

/** Raid also fires when an allied creature enters the zone during its turn (token movement). */
function strategyZoneEntry(...args) {
  const change = args.find(entry => entry && typeof entry === 'object' && !entry.actor && !entry.actorUuid
    && ['x', 'y', 'elevation'].some(key => key in entry)) ?? null;
  const token = args.find(entry => entry && typeof entry === 'object' && (entry.actor || entry.actorUuid)) ?? null;
  if (!token || !change) return Promise.resolve();
  const actorUuid = token.actor?.uuid ?? str(token.actorUuid) ?? creatureUuid(str(token.uuid));
  if (!actorUuid) return Promise.resolve();
  return (async () => {
    for (const tactician of tacticianActors()) {
      if (tactician.uuid === actorUuid) continue;
      for (const { zone, strategy } of activeStrategyZones(tactician)) {
        if (strategy.id !== 'raid') continue;
        const { grid } = zoneGrid(zone);
        const size = Number(grid?.size) > 0 ? Number(grid.size) : 100;
        const point = tokenCenterLike(token, size);
        if (!point) continue;
        const center = tacticianZoneCenter(tactician, zone, null);
        if (!center) continue;
        if (tacticianPointInZone(grid, center, point) !== true) continue;
        const turnKey = tacticianTurnKey();
        const seen = (tacticianStrategyLog(tactician)[zone.key] ?? []).some(entry => entry.kind === 'speedBonus'
          && entry.actorUuid === actorUuid && (entry.trigger === 'begin' || entry.trigger === 'enter')
          && (turnKey === null || entry.turnKey === turnKey));
        if (seen) continue;
        const output = tacticianRaidOutput({});
        await appendStrategyLog(tactician, zone.key, { eventId: `zoneEnter:${zone.key}:${actorUuid}:${turnKey ?? 'no-turn'}`,
          kind: output.effect, actorUuid, trigger: 'enter', speedBonus: output.speedBonus,
          duration: output.duration, applied: false, turnKey, position: 'verified',
          manual: 'Add 10 feet of Speed to that ally through the end of their next turn.' });
      }
    }
  })().catch(() => {});
}

/** The ranged-attack target UUID the native roll presents (snapshot, explicit target, or the selected token). */
function attackTargetUuid(config) {
  const snapshot = config?.rolls?.[0]?.options?.ak5eTargetSnapshot;
  if (str(snapshot?.uuid)) return creatureUuid(snapshot.uuid);
  if (str(snapshot?.actorUuid)) return creatureUuid(snapshot.actorUuid);
  if (str(config?.ak5eTargetUuid)) return creatureUuid(config.ak5eTargetUuid);
  const selected = values(globalThis.game?.user?.targets)[0];
  return creatureUuid(selected?.document?.uuid ?? selected?.actor?.uuid ?? null);
}

/** The Actor a pre-roll configuration is for: an activity subject, an Actor subject, or `config.actor`. */
function configActor(config) {
  const subject = config?.subject;
  if (subject?.actor) return subject.actor;
  if (subject?.documentName === 'Actor') return subject;
  return config?.actor ?? null;
}

/**
 * Elastic Defence on the saver's own area Dexterity save: marks the pending roll with the
 * Reaction offer (move and auto-succeed, or keep the save) for the owner to click. Nothing
 * is rolled or decided here.
 */
export async function tacticianPreRollSavingThrow(config) {
  const saver = creatureUuid(configActor(config)?.uuid);
  if (!saver) return undefined;
  const ability = str(config?.ability) ?? str(config?.rolls?.[0]?.options?.ability);
  if (ability !== 'dex') return undefined;
  const roll = config.rolls?.[0];
  if (!roll || typeof roll !== 'object') return undefined;
  for (const tactician of tacticianActors()) {
    if (tactician.uuid === saver) continue;
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'elasticDefence') continue;
      // The saver must be inside the zone cube when the save is rolled; pre-rolls fail closed.
      const where = tacticianZoneContains(tactician, zone, { actorUuid: saver },
        entryOf(config?.positions) ? { positions: config.positions } : null);
      if (where.inside !== true) continue;
      const receipt = strategyReceiptFor(tactician, 'elasticDefence', zone.key);
      if (!receipt) continue;
      const suffix = globalThis.foundry?.utils?.randomID?.() ?? `e${Date.now().toString(36)}`;
      const offerKey = `elastic-${String(suffix).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`;
      roll.options ??= {};
      const marker = roll.options.ak5eElasticDefence = { strategy: 'elasticDefence', zoneKey: zone.key, ability: 'dex',
        choices: ['move', 'save'], movementLeavesArea: roll.options.movementLeavesArea === true, autoRoll: false,
        useId: receipt.id, offerKey, position: 'verified', offered: false };
      // The recipient-controlled choice (dialog/inbox, owner-clicked): move with a Reaction or
      // keep the save. The confirmed reply is carried into the save event resolution. An offer
      // this client cannot write (or a second pre-roll) never breaks the native save.
      try {
        registerTacticKinds();
        await offerVanguardRecipientAction(tactician, { useId: receipt.id, key: offerKey,
          recipientActorUuid: saver, kind: ELASTIC_KIND });
        marker.offered = true;
      } catch { marker.offered = false; }
      return marker;
    }
  }
  return undefined;
}

/**
 * Superior Firepower on an ally's own ranged attack: Advantage against a creature that a
 * recorded hit proves was attacked since that ally's last turn ended. When the attack
 * already had Advantage the one-per-turn 1d8 rider is offered as an owner-clicked marker;
 * no die is added or rolled here.
 */
export function tacticianPreRollAttack(config) {
  const activity = config?.subject;
  const attacker = creatureUuid(activity?.actor?.uuid);
  if (!attacker || activity?.actionType !== 'rwak') return undefined;
  const roll = config.rolls?.[0];
  if (!roll || typeof roll !== 'object') return undefined;
  const target = attackTargetUuid(config);
  if (!target) return undefined;
  for (const tactician of tacticianActors()) {
    if (tactician.uuid === attacker) continue;
    for (const { zone, strategy } of activeStrategyZones(tactician)) {
      if (strategy.id !== 'superiorFirepower') continue;
      // The attacker must be inside the zone cube when the shot is rolled; pre-rolls fail closed.
      const where = tacticianZoneContains(tactician, zone, { actorUuid: attacker },
        entryOf(config?.positions) ? { positions: config.positions } : null);
      if (where.inside !== true) continue;
      const current = tacticianTurnKey();
      const proof = (tacticianStrategyLog(tactician)[zone.key] ?? []).find(entry => entry.kind === 'attacked'
        && entry.targetUuid === target && (current === null || entry.turnKey !== current)) ?? null;
      if (!proof) continue;
      const alreadyAdvantaged = roll.options?.advantage === true || roll.options?.advantageMode === 1;
      const output = tacticianSuperiorFirepowerOutput({ alreadyAdvantaged, attackedSinceLastTurnEnd: true });
      roll.options ??= {};
      roll.options.advantage = true;
      roll.options.advantageMode = 1;
      roll.options.ak5eSuperiorFirepower = { strategy: 'superiorFirepower', zoneKey: zone.key, targetUuid: target,
        eventId: proof.eventId, advantage: true, rider: output.rider, ownerClicked: true, autoRoll: false,
        position: 'verified' };
      return roll.options.ak5eSuperiorFirepower;
    }
  }
  return undefined;
}

let strategyEventsRegistered = false;
let strategyHooks = null;
function registerStrategyConsumers() {
  if (!strategyEventsRegistered) {
    strategyEventsRegistered = true;
    onAk5eEvent('hitTaken', strategyHitTaken);
    onAk5eEvent('save', strategySave);
    onAk5eEvent('attack', strategyAttack);
    onAk5eEvent('hit', strategyHitProof);
    onAk5eEvent('turnStart', strategyTurnStart);
  }
  if (globalThis.Hooks && strategyHooks !== globalThis.Hooks) {
    strategyHooks = globalThis.Hooks;
    globalThis.Hooks.on('dnd5e.preRollAttackV2', tacticianPreRollAttack);
    globalThis.Hooks.on('dnd5e.preRollSavingThrowV2', tacticianPreRollSavingThrow);
    // Raid's entering trigger: an ally moving into the zone cube during its turn.
    globalThis.Hooks.on('updateToken', (...args) => { void strategyZoneEntry(...args); });
  }
}

const plans = {
  tacticianPlanCreate(actor, state, data) {
    const preview = tacticianPlanPreview(actor, data);
    const warnings = [...preview.warnings];
    const rest = restScope(state, actor);
    if (rest.plans >= 1) warn(warnings, 'onePerLR', 'A Long Rest creates one Plan; this Long Rest already created a Plan.');
    return { title: 'Create a Plan', warnings, apply(_next, receipt) {
      const tactician = ensureState(state);
      const plan = { ...preview.plan, id: receipt.id, createdAt: Date.now() };
      if (preview.changes.some(change => change.type === 'discardPlan')) {
        const discard = preview.changes.find(change => change.type === 'discardPlan');
        tactician.plans = tactician.plans.filter(entry => entry.id !== discard.planId);
      }
      tactician.plans.push(plan);
      rest.plans += 1;
      receipt.result = { plan: clone(plan), cap: preview.cap, familiarity: plan.familiarity,
        discarded: preview.changes.filter(change => change.type === 'discardPlan').map(change => change.planId) };
      receipt.summary = `Planned "${plan.name}" (${plan.scope}: ${plan.subject}). Plans held: ${tactician.plans.length}/${preview.cap}.`;
      return {};
    } };
  },
  tacticianPlanActivate(actor, state, data) {
    const tactician = ensureState(state);
    const plan = tactician.plans.find(entry => entry.id === data.planId) ?? null;
    const warnings = [];
    if (!plan) throw new Error('Choose one of this character\'s recorded Plans to activate.');
    const trigger = str(data.trigger) ?? 'manual';
    need(['initiative', 'sighting', 'manual'].includes(trigger), 'Choose an initiative, sighting, or manual activation.');
    const contributors = Array.isArray(data.contributors) ? data.contributors : [];
    need(contributors.length <= 4, 'Record at most four Plan contributors.');
    const modifiers = [];
    for (const contributor of contributors) {
      need(entryOf(contributor), 'Each Plan contributor must be an object.');
      const ability = contributor.ability;
      need(['int', 'wis'].includes(ability), 'A Plan contributor uses INT or WIS.');
      const role = contributor.role ?? 'source';
      need(['source', 'creature'].includes(role), 'A Plan contributor is the source or a chosen creature.');
      let mod = null, name = actor.name;
      const subject = role === 'source' ? actor : resolveActor(str(contributor.uuid));
      if (subject) { mod = int(subject.system?.abilities?.[ability]?.mod); name = subject.name ?? name; }
      if (mod === null) { warn(warnings, 'modifier', `The ${ability.toUpperCase()} modifier for ${name ?? 'a contributor'} could not be read; add it to the Initiative roll yourself.`); mod = 0; }
      modifiers.push({ role, actorUuid: subject?.uuid ?? null, ability, modifier: mod });
    }
    const bonus = modifiers.reduce((sum, entry) => sum + entry.modifier, 0);
    if (tactician.activePlanId && tactician.activePlanId !== plan.id) {
      warn(warnings, 'activePlan', 'One Plan is active for a battle; another Plan is currently active.');
    }
    return { title: `Activate Plan: ${plan.name}`, warnings, apply(_next, receipt) {
      const current = ensureState(state);
      current.activePlanId = plan.id;
      receipt.result = { planId: plan.id, name: plan.name, trigger, modifiers: clone(modifiers), bonus,
        turnKey: tacticianTurnKey() };
      receipt.summary = `Plan "${plan.name}" active (${trigger}); chosen INT/WIS modifiers total ${bonus >= 0 ? '+' : ''}${bonus} on the Initiative roll, added by the owner.`;
      receipt.manualSteps = ['No Initiative roll is made here. Add the chosen modifier total to your own native Initiative roll.'];
      return {};
    } };
  },
  tacticianTactic(actor, state, data) {
    const tactic = TACTICIAN_TACTICS.find(entry => entry.id === data.tacticId) ?? null;
    if (!tactic) throw new Error('Choose a registered Tactician Tactic.');
    const warnings = [];
    const level = vanguardLevel(actor) ?? 1;
    if (level < tactic.minLevel) warn(warnings, 'level', `${tactic.name} is a Vanguard level ${tactic.minLevel} feature; this character is level ${level}.`);
    if (data.settleUseId !== undefined) {
      need(tactic.settlement === 'combined', 'Only Focus Fire records a combined settlement.');
      need(!data.recipients && !data.costType, 'A Focus Fire settlement records only the single combined total.');
      const parent = vanguardUses.receipt(actor, data.settleUseId);
      need(parent?.command === 'tacticianTactic' && parent.result?.tacticId === 'focusFire' && live(parent),
        'The Focus Fire settlement needs its recorded Focus Fire use.');
      const total = Number(data.combinedDamage);
      need(Number.isFinite(total) && Number.isInteger(total) && total >= 0, 'Enter the confirmed combined damage as a whole number of 0 or more.');
      const settled = vanguardUses.state(actor).undo.filter(entry => entry.parentUseId === parent.id
        && entry.command === 'tacticianTactic' && entry.result?.settlement && live(entry));
      if (settled.length) throw new Error('That Focus Fire use already has a combined settlement; undo it before recording another.');
      // Encirclement is consumed here: the combined instance ignores DR, never Resistance.
      const parentZone = str(parent.result?.zoneKey);
      const delivered = zoneStrategyOf(actor, parentZone);
      let resolution = null;
      if (delivered?.strategy.id === 'encirclement') {
        const reduction = data.reduction === undefined ? 0 : Number(data.reduction);
        need(Number.isInteger(reduction) && reduction >= 0, 'Record any damage reduction as a whole number of 0 or more.');
        const alliesReaching = data.alliesReaching === undefined ? 0 : Number(data.alliesReaching);
        need(Number.isInteger(alliesReaching) && alliesReaching >= 0, 'Record the allies reaching the target as a whole number of 0 or more.');
        resolution = { ...tacticianEncirclementDamage({ amount: total, type: str(data.damageType) ?? undefined,
          reduction, resistance: data.resistance === true, alliesReaching }), strategy: 'encirclement', zoneKey: parentZone };
        if (!resolution.applied) warn(warnings, 'encirclement', 'Encirclement needs two other allies reaching the target; the combined damage is unchanged.');
      }
      return { title: 'Focus Fire: combined settlement', warnings, apply(_next, receipt) {
        receipt.parentUseId = parent.id;
        receipt.result = { tacticId: tactic.id, settlement: { mode: 'combined', parentUseId: parent.id,
          total, appliedToHp: false, confirmed: true, ...(resolution ? { resolution } : {}) } };
        receipt.summary = resolution?.applied
          ? `Focus Fire finalised as one combined ${total} damage instance; Encirclement ignores DR, so ${resolution.final} lands (Resistance still applies).`
          : `Focus Fire finalised as one combined ${total} damage instance; apply it once to the target's HP.`;
        receipt.manualSteps = resolution?.applied
          ? [`Apply the single combined total once, ignoring DR: ${resolution.final} after Resistance. Do not apply each owner\'s individual result separately.`]
          : ['Apply the single combined total once. Do not apply each owner\'s individual result separately.'];
        return {};
      } };
    }
    const costType = str(data.costType) ?? 'action';
    need(['action', 'bonus'].includes(costType), 'A Tactic costs an Action or a Bonus Action.');
    const communication = str(data.communication) ?? null;
    need(data.communication === undefined || COMMUNICATIONS.has(communication), 'Choose audio, visual, radio, or messenger as the clear communication.');
    if (communication === null) warn(warnings, 'communication', 'The Tactic needs clear audio or visual communication (or a radio/Messenger equivalent); confirm how it was delivered.');
    const turn = turnScope(state);
    if (turn.key === null) warn(warnings, 'turn-unverified', 'No started combat turn is recorded, so "once until your next turn" cannot be verified.');
    else if (turn.tactics.includes(tactic.id)) warn(warnings, 'once', `${tactic.name} was already used this turn; each named Tactic applies once until your next turn starts.`);

    const zoneKey = str(data.zoneKey);
    if (zoneKey) {
      const zone = ensureState(state).zones[zoneKey];
      if (!entryOf(zone) || zone.status === 'dismissed') warn(warnings, 'zone', 'The named Strategic Zone is not active; confirm the Tactic is delivered from a zone.');
    }
    // A Strategy applied to the delivery zone is consumed by the Tactic output below.
    const delivered = zoneStrategyOf(actor, zoneKey);
    const strategyId = delivered?.strategy.id ?? null;

    const recipients = Array.isArray(data.recipients) ? data.recipients : [];
    need(recipients.length <= 12, 'Record at most twelve Tactic recipients.');
    const seen = new Set();
    const cleanRecipients = recipients.map(recipient => {
      need(entryOf(recipient), 'Each Tactic recipient must be an object.');
      const uuid = str(recipient.uuid);
      need(uuid, 'Each Tactic recipient needs a creature UUID.');
      need(!seen.has(uuid), 'Remove duplicate Tactic recipients.');
      seen.add(uuid);
      const key = str(recipient.key) ?? `slot-${seen.size}`;
      need(ID_RE.test(key), 'Each Tactic recipient needs a stable key of letters, digits, _ or -.');
      return { uuid, key, name: str(recipient.name) ?? nameOf(uuid) };
    });
    if (!cleanRecipients.length) warn(warnings, 'recipients', 'No recipient was recorded; the Tactic does nothing without one.');
    const countModel = tactic.countModel;
    let cap = null;
    if (countModel === 'modifier') {
      const ability = str(data.modifierAbility) ?? 'int';
      need(['int', 'wis'].includes(ability), 'Choose INT or WIS for the recipient count.');
      const mod = int(actor.system?.abilities?.[ability]?.mod);
      cap = Math.max(0, mod ?? 0);
      if (mod === null || mod < 0) warn(warnings, 'modifier', `The ${ability.toUpperCase()} modifier is unavailable or negative; no source minimum is invented, so confirm the recipients.`);
      if (cleanRecipients.length > cap) warn(warnings, 'recipientCap', `${tactic.name} may affect up to ${cap} allies with the chosen ${ability.toUpperCase()} modifier.`);
    }
    if (countModel === 'single') {
      // Strength in Numbers adds one recipient to a single-target Tactic.
      const extra = strategyId === 'strengthInNumbers' ? 1 : 0;
      if (cleanRecipients.length > 1 + extra) warn(warnings, 'recipientCap', `${tactic.name} affects one ally${extra ? ' plus one from Strength in Numbers' : ''}.`);
    }
    if (tactic.settlement === 'combined' && cleanRecipients.length && data.settleUseId === undefined) {
      warn(warnings, 'settlement', 'Focus Fire settles as ONE confirmed combined damage instance; record the finalisation after the owners roll.');
    }

    let maximum = null;
    if (tactic.attack === 'maximumDamage' && data.damageTerms !== undefined) {
      maximum = tacticianMaximumDamage(data.damageTerms, { critical: data.critical === true, alreadyDoubled: data.alreadyDoubled === true });
      if (!maximum.supported) warn(warnings, 'maximum', 'Some native damage terms are not supported; use a visible guided maximum with the breakdown instead.');
    }

    const effects = tacticEffects(tactic, data, cleanRecipients);
    if (strategyId === 'strengthInNumbers' && countModel === 'single') {
      effects.strengthInNumbers = { ...tacticianStrengthInNumbersCap({ baseCap: 1 }), strategy: strategyId, zoneKey };
    }
    if (strategyId === 'raid' && tactic.movement) {
      const speed = data.speedFeet === undefined ? undefined : Number(data.speedFeet);
      need(data.speedFeet === undefined || (Number.isInteger(speed) && speed > 0), 'Record the ally\'s Speed as a whole number of feet greater than 0.');
      const sizeDelta = data.targetSizeDelta === undefined ? 0 : Number(data.targetSizeDelta);
      effects.raid = { ...tacticianRaidOutput({ speed, targetSizeDelta: sizeDelta }), strategy: strategyId, zoneKey };
    }

    return { title: tactic.name, warnings, previewTargets: cleanRecipients.map(recipient => ({ uuid: recipient.uuid, name: recipient.name })), async apply(_next, receipt) {
      ensureState(state);
      const spent = await spendAcumen(actor, receipt, tactic.cost, `Acumen — ${tactic.name}`);
      const scope = turnScope(state);
      if (!scope.tactics.includes(tactic.id)) scope.tactics.push(tactic.id);
      receipt.result = {
        tacticId: tactic.id, name: tactic.name, tier: tactic.tier, cost: tactic.cost, costType,
        communication: communication ?? 'unrecorded',
        recipients: cleanRecipients.map(recipient => ({ ...recipient, zoneKey: zoneKey ?? null })), zoneKey: zoneKey ?? null,
        reaction: tactic.reaction === true, caps: { recipientCap: cap },
        ...(maximum ? { maximum: clone(maximum) } : {}),
        ...(tactic.settlement === 'combined' ? { settlement: { mode: 'combined', state: 'pending', appliedToHp: false } } : {}),
        effects: clone(effects),
        ...(strategyId ? { strategy: { id: strategyId, zoneKey } } : {}),
        turnKey: tacticianTurnKey()
      };
      receipt.summary = `${tactic.name} (${costType === 'bonus' ? 'Bonus Action' : 'Action'}, ${tactic.cost} Acumen) for ${cleanRecipients.length} recipient${cleanRecipients.length === 1 ? '' : 's'}.`;
      if (tactic.reaction) receipt.manualSteps = ['Each accepting recipient must be offered this Tactic response and spends at most ONE Reaction for the whole response.'];
      if (maximum?.supported) receipt.manualSteps = [`Maximum damage total ${maximum.total}: no damage dice are rolled. Apply the shown typed subtotals once and ignore DR for this attack.`];
      return spent;
    } };
  },
  tacticianZone(actor, state, data) {
    const action = str(data.action) ?? 'place';
    need(ZONE_ACTIONS.has(action), 'Choose place, dismiss, or refresh for the Strategic Zone.');
    const key = str(data.zoneKey);
    need(key && ID_RE.test(key), 'A Strategic Zone needs a stable key of letters, digits, _ or -.');
    const tactician = ensureState(state);
    const zones = tactician.zones;
    const existing = entryOf(zones[key]) ? zones[key] : null;
    const warnings = [];
    const lynchpin = data.lynchpin === true;
    if (lynchpin) {
      const level = vanguardLevel(actor) ?? 1;
      if (level < 10) warn(warnings, 'level', 'Lynchpin is a Vanguard level 10 feature.');
      const attached = Object.values(zones).filter(zone => entryOf(zone) && zone.lynchpin === true && zone.status !== 'dismissed' && zone.key !== key);
      if (action === 'place' && attached.length) warn(warnings, 'lynchpin', 'Only one Lynchpin zone may be attached at a time; dismiss the current one first.');
      if (str(data.anchorMode) === 'grounded') throw new Error('The Lynchpin is centred on and follows the selected source token; it has no grounded-fixed reading.');
    }
    if (action === 'place') {
      need(!existing || existing.status === 'dismissed', 'That Strategic Zone key is already active; dismiss or undo it first, or use refresh.');
      const sceneUuid = str(data.sceneUuid);
      need(sceneUuid, 'Choose the scene for the Strategic Zone.');
      const anchorMode = lynchpin ? 'follow' : (str(data.anchorMode) ?? 'follow');
      need(['follow', 'grounded'].includes(anchorMode), 'Use the owner default (follow the source token) or the explicit grounded-fixed reading.');
      const point = data.point === undefined ? null : data.point;
      need(entryOf(point) && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)), 'Choose the zone placement point.');
      const designation = str(data.designation) ?? 'combinedAction';
      need(DESIGNATION_READINGS.includes(designation), 'Choose the one-Action create+designate reading or the free-placement alternative.');
      if (anchorMode === 'grounded') warn(warnings, 'grounded', 'Grounded-fixed placement is an explicit per-use reading; the standing default is that the zone follows the source token.');
      if (!lynchpin && data.nonoverlapAttested !== true) warn(warnings, 'nonoverlap', 'Confirm the new cube does not overlap another of this Tactician\'s ordinary zones (interconnected zones are treated as one for requirements only).');
      const active = Object.values(zones).filter(zone => entryOf(zone) && zone.status !== 'dismissed');
      const cap = tacticianPlanCap(actor);
      if (!lynchpin && active.length >= cap) warn(warnings, 'zoneCap', `${cap} Strategic Zones is the PB concurrent maximum; confirm before placing another.`);
      return { title: lynchpin ? 'Place the Lynchpin' : 'Place a Strategic Zone', warnings, apply(_next, receipt) {
        const current = ensureState(state);
        const now = Date.now();
        current.zones[key] = { key, sceneUuid, anchorMode, anchorTokenUuid: str(data.anchorTokenUuid),
          point: { x: Number(point.x), y: Number(point.y) }, designation, strategyId: null, status: 'active',
          lynchpin, createdAt: now, expiresAt: now + ZONE_MS, lineage: null };
        receipt.result = { zoneKey: key, action, anchorMode, sceneUuid, designation, expiresAt: now + ZONE_MS,
          durationSeconds: ZONE_MS / 1000, follow: anchorMode === 'follow', lynchpin, lineage: null };
        receipt.summary = lynchpin
          ? `Lynchpin "${key}" attached to the source token (one attached zone; it may overlap your own zones), 1 minute.`
          : `Strategic Zone "${key}" placed (${anchorMode === 'grounded' ? 'grounded-fixed per-use' : 'follows the source token'}), 15-foot cube, 1 minute.`;
        receipt.manualSteps = ['The 15-foot cube is visible within 60 feet. Dismiss it as a Bonus Action, or undo it here.'];
        return {};
      } };
    }
    if (!existing) throw new Error('That Strategic Zone is not recorded on this character.');
    if (action === 'dismiss') {
      return { title: `Dismiss Zone: ${key}`, warnings, apply(_next, receipt) {
        const current = ensureState(state);
        current.zones[key] = { ...current.zones[key], status: 'dismissed', dismissedAt: Date.now() };
        receipt.result = { zoneKey: key, action, dismissed: true, bonusAction: true };
        receipt.summary = `Strategic Zone "${key}" dismissed as a Bonus Action.`;
        return {};
      } };
    }
    return { title: `Refresh Zone: ${key}`, warnings, apply(_next, receipt) {
      const current = ensureState(state);
      const now = Date.now();
      current.zones[key] = { ...current.zones[key], status: 'active', createdAt: now, expiresAt: now + ZONE_MS };
      receipt.result = { zoneKey: key, action, expiresAt: now + ZONE_MS, durationSeconds: ZONE_MS / 1000 };
      receipt.summary = `Strategic Zone "${key}" refreshed for one minute.`;
      return {};
    } };
  },
  tacticianStrategy(actor, state, data) {
    const strategy = tacticianStrategy(str(data.strategyId));
    if (!strategy) throw new Error('Choose a registered Tactician Strategy.');
    const tactician = ensureState(state);
    const key = str(data.zoneKey);
    const zone = key ? entryOf(tactician.zones[key]) ? tactician.zones[key] : null : null;
    if (!zone || zone.status === 'dismissed') throw new Error('Choose an active Strategic Zone for this Strategy.');
    const warnings = [];
    const level = vanguardLevel(actor) ?? 1;
    if (level < 4) warn(warnings, 'level', 'Strategic Genius (Strategic Zones and Strategies) is a Vanguard level 4 feature.');
    const inherited = data.reading === 'inherited';
    const inheritedFrom = str(data.inheritedFrom);
    const contact = str(data.contact) ?? 'face';
    need(['face', 'gap'].includes(contact), 'Choose the face-contact reading or the corner/gap reading for the inheritance.');
    if (inherited && contact === 'gap') warn(warnings, 'contact', 'A corner/gap reading does not permit face-contact inheritance; no corner=face rule is invented.');
    if (data.reading !== undefined) need(['direct', 'inherited'].includes(data.reading), 'Choose the direct application or the face-contact inheritance reading.');
    if (inherited && !inheritedFrom) throw new Error('Face-contact inheritance needs the connected zone it inherits from.');
    if (inherited && inheritedFrom && !entryOf(tactician.zones[inheritedFrom])) warn(warnings, 'lineage', 'The inherited-from zone is not recorded; confirm the face contact and connected component.');
    const swap = data.swap === true;
    const exemption = data.baSwapExemption === true;
    const rest = restScope(state, actor);
    const usedThisRest = rest.strategies.includes(strategy.id);
    if (usedThisRest && !inherited && !(swap && exemption)) {
      warn(warnings, 'oncePerLR', `${strategy.name} was already applied this Long Rest; a fresh application (including a BA swap) checks once per Long Rest unless the GM records the BA-swap exemption.`);
    }
    const activeZones = Object.entries(tactician.zones).filter(([, entry]) => entryOf(entry) && entry.status !== 'dismissed').map(([zoneKey]) => zoneKey);
    const effect = tacticianStrategyEffect(strategy.id, { zoneKey: key, zones: activeZones, inherited });
    return { title: `Strategy: ${strategy.name}`, warnings, apply(_next, receipt) {
      const current = ensureState(state);
      current.zones[key] = { ...current.zones[key], strategyId: strategy.id };
      const scope = restScope(state, actor);
      if (!scope.strategies.includes(strategy.id)) scope.strategies.push(strategy.id);
      if (!Array.isArray(current.strategyUses[strategy.id])) current.strategyUses[strategy.id] = [];
      current.strategyUses[strategy.id].push({ zoneKey: key, inherited, inheritedFrom: inherited ? inheritedFrom : null, turnKey: tacticianTurnKey() });
      if (inherited && inheritedFrom) {
        current.zones[key] = { ...current.zones[key], lineage: { from: inheritedFrom, direction: 'chosen', faceContact: true } };
      }
      receipt.result = { strategyId: strategy.id, zoneKey: key, effect: clone(effect), swap, contact,
        inherited, inheritedFrom: inherited ? inheritedFrom : null, exemption: swap && exemption };
      receipt.summary = `${strategy.name} applied to zone "${key}"${inherited ? ` by face-contact inheritance from "${inheritedFrom}"` : ''}${swap ? ' (Bonus Action swap)' : ''}.`;
      return {};
    } };
  },
  tacticianBigPlan(actor, state, data) {
    const tactician = ensureState(state);
    const plan = tactician.plans.find(entry => entry.id === data.planId) ?? null;
    if (!plan) throw new Error('Choose a recorded Plan for the Big Plan.');
    const warnings = [];
    const level = vanguardLevel(actor) ?? 1;
    if (level < 10) warn(warnings, 'level', 'The Big Plan is a Vanguard level 10 feature.');
    const rest = restScope(state, actor);
    if (rest.bigPlan >= 1) warn(warnings, 'oncePerLR', 'The Big Plan may be used once per Long Rest.');
    return { title: 'The Big Plan', warnings, apply(_next, receipt) {
      const current = ensureState(state);
      const scope = restScope(state, actor);
      scope.bigPlan += 1;
      current.activePlanId = plan.id;
      current.bigPlan = { planId: plan.id, useId: receipt.id, active: true, turnKey: tacticianTurnKey() };
      const zones = Object.entries(current.zones).filter(([, zone]) => entryOf(zone) && zone.status !== 'dismissed').map(([key]) => key);
      receipt.result = { planId: plan.id, name: plan.name, freeAction: true, range: 'unlimited', unseen: true,
        until: 'endOfFirstTurn', zones };
      receipt.summary = `The Big Plan: "${plan.name}" activates with no Action; through the end of your first turn the Plan's zones need no Action and work at any range, even against unseen creatures.`;
      return {};
    } };
  },
  tacticianWellDrilled(actor, state, data, operationId) {
    const recipientUuid = str(data.recipientUuid);
    need(recipientUuid, 'Choose the ally who starts its turn in the zone.');
    const zoneKey = str(data.zoneKey);
    const warnings = [];
    const level = vanguardLevel(actor) ?? 1;
    if (level < 13) warn(warnings, 'level', 'Well-Drilled is a Vanguard level 13 feature.');
    const stack = str(data.stackReading) ?? 'noStack';
    need(['noStack', 'stack'].includes(stack), 'Choose the no-stack default or the per-use stack reading.');
    const recipient = resolveActor(recipientUuid);
    if (!recipient) warn(warnings, 'recipient', 'The ally could not be resolved on this client; the extra Reaction is recorded as not applied.');
    else if (recipient.isOwner !== true && globalThis.game?.user?.isGM !== true) {
      warn(warnings, 'recipient', 'Only the ally\'s owner or the GM can write that Reaction budget; it will be recorded as not applied.');
    }
    const turnKey = tacticianTurnKey();
    // noStack re-grants the same slot (the engine replaces the same id); stack keeps per-use ids.
    const slot = stack === 'stack' ? operationId : `${recipientUuid}:${zoneKey ?? ''}:${turnKey ?? 'no-turn'}`;
    const grantId = `wellDrilled_${opaqueKey(slot)}`;
    const restrictedTo = [`source:${actor.uuid}`].concat(TACTICIAN_TACTICS.map(tactic => `tactic:${tactic.id}`));
    return { title: 'Well-Drilled', warnings, previewTargets: [{ uuid: recipientUuid, name: recipient?.name ?? recipientUuid }], async apply(_next, receipt) {
      let applied = false;
      if (recipient && typeof recipient.update === 'function') {
        try {
          const granted = await grantExtraReaction(recipient, { id: grantId, count: 1, restrictedTo,
            atTurnStart: 'expire', label: 'Well-Drilled', sourceActorUuid: actor.uuid });
          applied = granted?.ok === true;
        } catch { applied = false; }
      }
      receipt.result = { recipientUuid, recipientName: recipient?.name ?? null, zoneKey: zoneKey ?? null,
        stackReading: stack, grantId, applied, restrictedTo: [...restrictedTo], turnKey, expiry: 'recipientTurnStart' };
      receipt.summary = `Well-Drilled: ${recipient?.name ?? recipientUuid} ${applied ? 'has' : 'is recorded as owed'} one extra Reaction restricted to this Tactician's Strategies and Tactics, expiring at the start of that ally's turn.`;
      if (!applied) receipt.manualSteps = ['The extra Reaction could not be written to the ally; track it manually, restricted to this source\'s Strategies/Tactics.'];
      return {};
    } };
  },
  tacticianCheckmate(actor, state, data) {
    const warnings = [];
    const level = vanguardLevel(actor) ?? 1;
    if (level < 17) warn(warnings, 'level', 'Checkmate is a Vanguard level 17 feature.');
    const attackId = str(data.attackId);
    need(attackId, 'Record the creature\'s native attack identity for Checkmate.');
    const basis = str(data.basis) ?? 'zone';
    need(['zone', 'tactic'].includes(basis), 'Checkmate applies to an attack roll inside the zone or as part of a Tactic.');
    const rest = restScope(state, actor);
    if (rest.checkmate >= 1) warn(warnings, 'oncePerLR', 'Checkmate may be used once per Long Rest.');
    return { title: 'Checkmate', warnings, apply(_next, receipt) {
      const current = ensureState(state);
      const scope = restScope(state, actor);
      scope.checkmate += 1;
      current.checkmate = { useId: receipt.id, attackId, basis, turnKey: tacticianTurnKey() };
      receipt.result = { attackId, basis, critical: true, ignoresResistance: true, ignoresDR: false,
        automaticDice: false, reaction: true, oncePerRest: true };
      receipt.summary = 'Checkmate: the creature\'s attack roll counts as a critical hit and ignores Resistance. Roll the dice yourself on the native card.';
      receipt.manualSteps = ['Mark the native attack as a critical yourself; no dice are rolled here and DR is not ignored.'];
      return {};
    } };
  }
};

/* ------------------------------------------------------------ wrappers */

/**
 * One confirmed Tactic use: the command records the Tactic, Acumen spend, once-per-turn
 * marker and recipient list; then each recipient receives the deterministic canonical offer.
 * Returns `{ receipt, invitations }` with the canonical VSI invitation outputs.
 */
export async function useTacticianTactic(actor, data = {}, operationId = globalThis.foundry?.utils?.randomID?.()) {
  need(actor?.isOwner && isTactician(actor), 'Choose an owned Tactician.');
  ensureAcumenPool();
  registerTacticKinds();
  await vanguardUses.command(actor, 'tacticianTactic', { ...data, confirmed: true }, operationId);
  const receipt = vanguardUses.receipt(actor, operationId);
  const invitations = [];
  const recipients = Array.isArray(receipt?.result?.recipients) ? receipt.result.recipients : [];
  if (receipt?.result?.settlement?.state === 'pending' || data.settleUseId !== undefined) return { receipt, invitations };
  for (const recipient of recipients) {
    const kind = `tactician-${receipt.result.tacticId}`;
    invitations.push(await offerVanguardRecipientAction(actor, { useId: receipt.id, key: recipient.key,
      recipientActorUuid: recipient.uuid, kind }));
  }
  return { receipt, invitations };
}

/** Confirm and respond as the recipient, then report the Reaction-earned Tip eligibility. */
export async function respondTacticianTactic(recipientActor, { sourceActorUuid, useId, key, choice, operationId, confirmed, overrideWarnings = [] } = {}) {
  const { respondVanguardRecipientAction } = await import('./vanguard-recipient-actions.mjs');
  const reply = await respondVanguardRecipientAction(recipientActor, { sourceActorUuid, useId, key, choice, operationId, confirmed, overrideWarnings });
  const source = resolveActor(sourceActorUuid);
  const tipEligible = reply.status === 'responded' && reply.reaction?.spent === true && Boolean(source && isTactician(source));
  return { reply, tip: { eligible: tipEligible, grantKind: TACTICIAN_TIP_KIND, sourceEventId: reply.operationId, grantIndex: 1 } };
}

/** Place a zone through the shared VSI spatial command and record the canonical zone state. */
export async function useTacticianZone(actor, options = {}, operationId = globalThis.foundry?.utils?.randomID?.()) {
  need(actor?.isOwner && isTactician(actor), 'Choose an owned Tactician.');
  registerVanguardSpatialKinds();
  const zoneKey = str(options.zoneKey);
  need(zoneKey, 'A Strategic Zone needs a stable key.');
  const spatial = await previewVanguardSpatial(actor, { kind: 'vanguardZone', key: zoneKey, action: 'place',
    anchorMode: options.anchorMode ?? 'follow', sceneUuid: options.sceneUuid, anchorTokenUuid: options.anchorTokenUuid,
    point: options.point, expectedRevision: 0 });
  await vanguardUses.command(actor, 'tacticianZone', { ...options, action: 'place', confirmed: true }, operationId);
  const receipt = vanguardUses.receipt(actor, operationId);
  try {
    const spatialUse = await useVanguardSpatial(actor, { kind: 'vanguardZone', key: zoneKey, action: 'place',
      anchorMode: options.anchorMode ?? 'follow', sceneUuid: options.sceneUuid, anchorTokenUuid: options.anchorTokenUuid,
      point: options.point, expectedRevision: 0 }, `${operationId}S`);
    return { receipt, spatial: spatialUse, preview: spatial.preview };
  } catch (error) {
    try { await vanguardUses.command(actor, 'undoUse', { useId: receipt.id }, `${operationId}U`); } catch { /* the recorded zone stays undoable */ }
    throw error;
  }
}

/** Dismiss as a Bonus Action: records the dismissal and removes the world anchor. */
export async function dismissTacticianZone(actor, { zoneKey } = {}, operationId = globalThis.foundry?.utils?.randomID?.()) {
  need(actor?.isOwner && isTactician(actor), 'Choose an owned Tactician.');
  await vanguardUses.command(actor, 'tacticianZone', { action: 'dismiss', zoneKey, confirmed: true }, operationId);
  const receipt = vanguardUses.receipt(actor, operationId);
  const spatial = vanguardSpatialUses(actor).find(use => use.key === zoneKey) ?? null;
  if (spatial) {
    try { await undoVanguardSpatial(actor, { kind: 'vanguardZone', key: zoneKey, sceneUuid: spatial.sceneUuid,
      targetUseId: spatial.id, anchorMode: spatial.anchorMode }, `${operationId}S`); } catch { warnUser('The zone record was dismissed; its world anchor could not be removed yet.'); }
  }
  return { receipt };
}

/** Undo a whole zone operation: the trade receipt and its world anchor together. */
export async function undoTacticianZone(actor, { zoneKey } = {}, operationId = globalThis.foundry?.utils?.randomID?.()) {
  need(actor?.isOwner && isTactician(actor), 'Choose an owned Tactician.');
  const spatial = vanguardSpatialUses(actor).find(use => use.key === zoneKey) ?? null;
  if (spatial) {
    try { await undoVanguardSpatial(actor, { kind: 'vanguardZone', key: zoneKey, sceneUuid: spatial.sceneUuid,
      targetUseId: spatial.id, anchorMode: spatial.anchorMode }, `${operationId}S`); } catch { warnUser('The world anchor could not be removed; retry the undo.'); }
  }
  const receipt = vanguardUses.state(actor).undo.filter(entry => entry.command === 'tacticianZone'
    && entry.result?.zoneKey === zoneKey && live(entry)).at(-1) ?? null;
  if (!receipt) return { undone: null, spatial };
  return { undone: await vanguardUses.command(actor, 'undoUse', { useId: receipt.id }, operationId), spatial };
}

/* -------------------------------------------------------- registration */

const hookRegistries = new WeakSet();

async function resetRestCycle(actor, _result, config) {
  if ((config?.type ?? _result?.type) !== 'long') return undefined;
  if (!actor?.isOwner || !isTactician(actor)) return undefined;
  await actor.update({ 'flags.ak5e.tactician.restCycle': globalThis.foundry?.utils?.randomID?.() ?? `lr-${Date.now()}` });
  // The Long Rest also establishes the canonical full Acumen value if the pool was never stored.
  try { await initializeTacticianAcumen(actor); } catch { /* the next use initializes it */ }
  return undefined;
}

/** Idempotent feature registration: pool, plans, recipient kinds, Tip grant, rest cycle, spatial kinds. */
export function registerTacticianFeatureHooks() {
  ensureAcumenPool();
  registerTacticKinds();
  registerVanguardSpatialKinds();
  registerStrategyConsumers();
  vanguardUses.register({ plans });
  registerVanguardTipGrantSource(TACTICIAN_TIP_KIND, validateTacticianReactionTip);
  if (globalThis.Hooks && !hookRegistries.has(Hooks)) {
    hookRegistries.add(Hooks);
    Hooks.on('dnd5e.restCompleted', resetRestCycle);
  }
}

export { TACTICIAN_TACTICS, TACTICIAN_STRATEGIES, TACTICIAN_TIP_KIND, BRANCH_ID, tacticianMaximumDamage, tacticianPlanPreview, tacticianAcumenMax, tacticianPlanCap };