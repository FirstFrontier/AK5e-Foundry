import { vanguardUses, registerTipTemporaryHpHooks } from './vanguard-uses.mjs';
import { registerVanguardTipGrantSource } from './vanguard-extensions.mjs';
import { warn } from './play-uses.mjs';
import { onAk5eEvent, getReactions, emitAk5eEvent } from './trigger-events.mjs';
import { vanguardEnabled, vanguardLevel, vanguardProfile, vanguardState } from './vanguard-rules.mjs';
import { resolveReading, isLocked } from './play-undo.mjs';
import { resolveDamage } from './damage-pipeline.mjs';
import { tagActors } from './feature-tags.mjs';
import { need, opaqueKey, keyedSerial, values, esc } from './operation-kernel.mjs';

export const initialAgentState = () => ({
  fade: { usesSpent: 0, remaining: 0, active: false, expiry: null, turnStarts: 0, generation: 0, useId: null },
  surgical: {
    payItForwardAvailable: false, payItForwardUsedThisTurn: false, payItForwardTurnKey: null, payItForward: null,
    secondStrike: { pendingTargetUuid: null, awaitingLevelChoice: false, attackEventId: null, queuedTargets: [], queuedChoices: [] }
  },
  smoke: { usesSpent: 0, generation: 0, active: null, areas: [], freeKillUseAvailable: false, freeKillCreditId: null, freeKillTurnKey: null },
  quicklaunch: { lastAttack: null },
  hits: [], seenEvents: [], caseKillCredits: {},
  shadowstrike: null, shadowstrikeUsed: false, shadowstrikeGrants: {},
  expertiseSkill: null, professional: null
});
// Read-only view with defaults: stored flags may be partial (the first confirmed
// use writes only the leaves it changes), so missing branches return their default
// instead of making later event handlers fault. No write happens here.
const withDefaults = (stored, defaults) => {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return defaults;
  const merged = { ...defaults };
  for (const [key, value] of Object.entries(stored)) {
    const base = defaults[key];
    merged[key] = base && value && typeof base === 'object' && !Array.isArray(base) && typeof value === 'object' && !Array.isArray(value)
      ? withDefaults(value, base) : value;
  }
  return merged;
};
export const agentState = actor => structuredClone(withDefaults(actor?.flags?.ak5e?.agent, initialAgentState()));
/* ------------------------------------------------------------ shared item helpers */
const hasProperty = (properties, key) => properties?.has?.(key) === true || properties?.includes?.(key) === true;
/** A weapon Item with the source's Thrown property. */
export const isThrownWeapon = item => item?.type === 'weapon' && hasProperty(item.system?.properties, 'thr');
/** Resolve one of this Actor's own embedded Items by UUID or ID. */
export const agentItem = (actor, reference) => {
  if (!actor || typeof reference !== 'string' || !reference) return null;
  const own = values(actor.items).find(item => item?.uuid === reference || item?.id === reference) ?? null;
  if (own) return own;
  const resolved = globalThis.fromUuidSync?.(reference) ?? null;
  return resolved?.documentName === 'Item' && resolved?.parent?.uuid === actor.uuid ? resolved : null;
};
const trackedActors = new Map(), serial = keyedSerial(), initializations = new Map();
const isAgent = actor => {
  const profile = vanguardProfile(actor);
  if (profile.branch) return profile.branch === 'agent';
  // Older imported branch Items can lack their classIdentifier link.
  return profile.applicable && !profile.blocked.length && !profile.branchItem && values(actor?.items).some(item =>
    item.type === 'subclass' && (item.flags?.ak5e?.chapterThreeId === 'subclass-vanguard-agent' || /^(?:Vanguard:\s*)?Agent$/i.test(item.name ?? '')));
};
export function trackAgentActor(actor) { if (actor?.uuid) trackedActors.set(actor.uuid, actor); }
// A confirmed use writes only leaves, but its write can overlap a slower
// initialization write of the whole default state. Remember the newest live
// state so initialization can never leave its defaults on top of a use.
const latestStates = new Map(), stateWrites = new Map();
function sameState(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameState(a[key], b[key]));
}
export function initializeAgent(actor) {
  need(actor && typeof actor === 'object' && typeof actor.uuid === 'string' && actor.uuid.length > 0, 'Choose an Agent Actor to initialize.');
  if (initializations.has(actor.uuid)) return initializations.get(actor.uuid);
  if (actor.flags?.ak5e?.agent) return Promise.resolve();
  const initial = initialAgentState(), generation = stateWrites.get(actor.uuid) ?? 0;
  const pending = actor.update({ 'flags.ak5e.agent': initial }).then(async () => {
    // Initialization is additive: if a confirmed use wrote while this slower
    // whole-state write was in flight, its state is newer and must survive.
    const live = latestStates.get(actor.uuid);
    if (!live || (stateWrites.get(actor.uuid) ?? 0) === generation) return;
    if (!sameState(actor.flags?.ak5e?.agent, live)) await actor.update({ 'flags.ak5e.agent': structuredClone(live) });
  }).finally(() => initializations.delete(actor.uuid));
  initializations.set(actor.uuid, pending);
  return pending;
}
function changedLeaves(before, after, path, changes = {}) {
  if (JSON.stringify(before) === JSON.stringify(after)) return changes;
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!Object.hasOwn(after, key)) changes[`${path}.-=${key}`] = null;
      else changedLeaves(before[key], after[key], `${path}.${key}`, changes);
    }
  } else changes[path] = after;
  return changes;
}
const update = (actor, before, state) => {
  const changes = changedLeaves(before, state, 'flags.ak5e.agent');
  if (!Object.keys(changes).length) return Promise.resolve();
  latestStates.set(actor.uuid, structuredClone(state));
  stateWrites.set(actor.uuid, (stateWrites.get(actor.uuid) ?? 0) + 1);
  return actor.update(changes);
};
// Reads and writes are separate: preview/descriptor/rejected commands never
// initialize, and a valid confirmed use writes only the leaves it changes.
const agentUndoKinds = {
  agentCase: ['agentCaseDamage'],
  agentFade: ['agentFadeEffect'],
  agentEndFade: ['agentEndFadeEffect'],
  agentQuicklaunch: ['agentQuicklaunchDraw'],
  agentSmoke: ['agentSmokeArea'],
  agentSmokePlace: ['agentSmokeArea']
};
// A receipt lives in an owner-writable flag. Before a local undo reverses a
// use or any of its descendants, re-check that every recorded target still
// derives from that use's own identity; the shared local-undo path has no
// per-entry validator hook.
function assertAgentUndoTargets(actor, receipt) {
  const state = vanguardUses.state(actor), seen = new Set(), queue = [receipt.id];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of state.undo) if (child.parentUseId === id && child.status !== 'undone' && !seen.has(child.id)) queue.push(child.id);
  }
  for (const use of state.undo.filter(entry => seen.has(entry.id))) {
    const kinds = agentUndoKinds[use.command];
    if (!kinds) continue;
    for (const entry of use.targets ?? []) {
      if (!entry.applied && !entry.attempted) continue;
      need(kinds.includes(entry.kind), 'The recorded change does not match this use; the undo was refused.');
      if (['agentCase', 'agentQuicklaunch', 'agentSmoke', 'agentSmokePlace'].includes(use.command)) {
        const target = caseTarget(entry.uuid);
        if (!target) continue; // Deleted target: the engine reports it as missing and writes nothing.
        need(plans[use.command]?.validateRevert?.(actor, use, entry, target) === true,
          'The recorded change does not derive from this use; the undo was refused.');
      } else {
        need(entry.uuid === actor.uuid, 'The recorded effect target does not match its source; the undo was refused.');
      }
    }
  }
}
const originalCommand = vanguardUses.command;
// A confirmed Agent command writes its leaves outside `update()`; remember the
// resulting state so an interleaved initialization can never reset it.
const rememberAgentState = actor => {
  if (!actor?.uuid || !actor.flags?.ak5e?.agent) return;
  latestStates.set(actor.uuid, agentState(actor));
  stateWrites.set(actor.uuid, (stateWrites.get(actor.uuid) ?? 0) + 1);
};
vanguardUses.command = (actor, name, data, ...rest) => {
  if (!actor || typeof actor !== 'object' || typeof name !== 'string') return originalCommand(actor, name, data, ...rest);
  const receipt = ['undoUse', 'useRoll'].includes(name) ? vanguardUses.receipt(actor, data?.useId) : null;
  if (!name.startsWith('agent') && !receipt?.command?.startsWith('agent')) return originalCommand(actor, name, data, ...rest);
  if (name === 'agentCase' && data?.targetDistanceFeet != null && strictDistanceFeet(data.targetDistanceFeet) === null) {
    return Promise.reject(new Error('Enter the target distance in feet as a number from 0 to 30.'));
  }
  return serial(actor, async () => {
    if (name === 'undoUse' && receipt?.command?.startsWith('agent')) assertAgentUndoTargets(actor, receipt);
    if (name === 'undoUse' && receipt?.command === 'agentCase' && receipt.status !== 'undone' && !vanguardUses.previewUndo(actor, receipt.id).blocked) {
      need(actor.isOwner && !actor.pack && vanguardEnabled(actor), 'Choose an owned, configured Vanguard.');
      await prepareCaseUndo(actor, receipt, data);
    }
    if (name === 'useRoll' && receipt?.command === 'agentCase') {
      need(!isLocked(receipt) || (rest[1] ?? game.user).isGM, 'This use is locked: its encounter window has ended.');
    }
    const result = await originalCommand(actor, name, data, ...rest);
    // Native damage events are asynchronous. Settle this use's credit before
    // returning, using the same identity as its native kill event on either client.
    const useId = receipt?.id ?? rest[0], use = vanguardUses.receipt(actor, useId);
    if (use?.command === 'agentCase' && use.status !== 'undone') {
      const target = globalThis.fromUuidSync?.(use.targetUuid) ?? await globalThis.fromUuid?.(use.targetUuid);
      const applied = target?.flags?.ak5e?.vanguardUsesApplied?.[keyFor(actor, useId)];
      if (applied?.killed && !applied.undone) await grantCaseKill(actor, useId);
    }
    rememberAgentState(actor);
    return result;
  });
};

const drReading = 'agentCaseDamageReduction';
const drOptions = [
  { value: 'highest', label: 'Use the highest applicable Damage Reduction source for this use.' },
  { value: 'sum', label: 'Add applicable Damage Reduction sources for this use.' }
];
// Source: Second Strike deals damage "equal to your Agent Level", which the book never defines.
const levelReading = 'agentLevel';
const levelOptions = [
  { value: 'vanguard', label: 'Agent Level is your Vanguard class level.' },
  { value: 'character', label: 'Agent Level is your total character level.' }
];
// R1's numeric compatibility covers genuine table-reviewed numbers. A supplied
// Agent Level must be an own-property whole number in 1..20, or a canonical
// decimal string; arrays, booleans, hex, exponents and padded strings reject.
const validAgentLevel = value => {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 && value <= 20;
  if (typeof value === 'string') return /^\d{1,2}$/.test(value) && Number(value) >= 1 && Number(value) <= 20;
  return false;
};
const agentLevelValue = value => typeof value === 'string' ? Number(value) : value;
// Table-reviewed DR is another user-supplied whole number; reject the same
// non-numeric shapes as Agent Level instead of coercing them with Number().
const validReviewedDR = value => {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  if (typeof value === 'string') return /^\d+$/.test(value) && Number(value) >= 0;
  return false;
};
// The visible-target rule is 0-30 feet. Only a finite number or a canonical
// decimal string is usable evidence; anything else is a technical rejection.
const strictDistanceFeet = value => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d{1,2}(?:\.\d+)?$/.test(value)) return Number(value);
  return null;
};
/** The recorded GM ruling for Agent Level (an option value), or undefined when none is recorded. */
export function agentLevelRuling(actor) {
  const record = vanguardState(actor).rulings?.[levelReading];
  return record?.source?.trim?.() && record.value !== undefined ? record.value : undefined;
}
function agentLevelFor(actor, reading) {
  const vanguard = vanguardLevel(actor);
  if (reading === 'character') return Math.min(20, Number(actor.system?.details?.level) || vanguard || 0);
  return vanguard;
}
// Closing the Case says "2d8 at Level 14" without naming the basis. Its per-use
// reading is distinct from Second Strike's undefined Agent Level (D12): the
// Vanguard level is the proposed reading, the total character level the other
// supported one. A separate GM ruling key keeps the two controls independent.
const caseLevelReading = 'agentCaseLevel';
export const agentCaseLevelOptions = [
  { value: 'vanguard', label: 'Closing the Case Level is your Vanguard class level (2d8 per hit at Vanguard level 14).' },
  { value: 'character', label: 'Closing the Case Level is your total character level (2d8 per hit at character level 14).' }
];
/** The recorded GM ruling for the Closing the Case level basis, or undefined. */
export function agentCaseLevelRuling(actor) {
  const record = vanguardState(actor).rulings?.[caseLevelReading];
  return record?.source?.trim?.() && agentCaseLevelOptions.some(option => option.value === record.value) ? record.value : undefined;
}
function caseLevelFor(actor, basis) {
  const vanguard = vanguardLevel(actor) ?? 0;
  if (basis === 'character') return Math.min(20, Number(actor.system?.details?.level) || vanguard || 0);
  return vanguard;
}
const caseDiceFor = level => Number(level) >= 14 ? 2 : 1;

/* ------------------------------------------------------- Shadowstrike Tip grants */
export const AGENT_TIP_GRANT_KIND = 'agent-shadowstrike';
/** Stable identity for the Turn/Attack-Action window in which each grant was earned. */
function agentTurnKey(actor) {
  const combat = globalThis.game?.combat;
  if (combat?.started) return `combat:${combat.uuid ?? combat.id ?? 'combat'}:${combat.round ?? 0}:${combat.turn ?? 'none'}`;
  return `world:${Number(globalThis.game?.time?.worldTime) || 0}`;
}
const shadowstrikeWindow = state => state?.shadowstrike && typeof state.shadowstrike === 'object' ? state.shadowstrike : null;
const shadowstrikeGrants = state => state?.shadowstrikeGrants && typeof state.shadowstrikeGrants === 'object' && !Array.isArray(state.shadowstrikeGrants) ? state.shadowstrikeGrants : {};
/** The live Shadowstrike window for the current Turn, or null. Read-only. */
export function agentShadowstrikeWindow(actor) {
  const window = shadowstrikeWindow(agentState(actor));
  return window && window.active === true && window.turnKey === agentTurnKey(actor) ? structuredClone(window) : null;
}
/** Extra attacks the Attack Action shows while an Invisible-start Shadowstrike window is open (0 or 1). */
export function agentAttackActionBonus(actor) {
  const window = agentShadowstrikeWindow(actor);
  return window && window.invisibleAtStart === true && window.bonusAttackAvailable !== false ? 1 : 0;
}
/**
 * One Tip of the Spear claim per qualifying Shadowstrike hit. The validator is
 * synchronous and answers only from the durable grant plus the live parent use
 * and its Attack-Action/Turn window; index 1 is the only claim the hit grants.
 */
function validateShadowstrikeGrant(actor, sourceEventId, grantIndex) {
  if (!actor?.uuid) return { ok: false, reason: 'A Shadowstrike grant needs its owning Agent.' };
  if (grantIndex !== 1) return { ok: false, reason: 'Each Shadowstrike hit grants exactly one Tip of the Spear (index 1).' };
  if (typeof sourceEventId !== 'string' || !sourceEventId) return { ok: false, reason: 'Choose a recorded Shadowstrike hit.' };
  const state = agentState(actor), grant = shadowstrikeGrants(state)[opaqueKey(sourceEventId)];
  if (!grant || grant.eventId !== sourceEventId || grant.status !== 'active' || !grant.shadowstrikeUseId) {
    return { ok: false, reason: 'That Shadowstrike hit has no live Tip of the Spear grant.' };
  }
  const window = shadowstrikeWindow(state);
  if (!window || window.active !== true || window.useId !== grant.shadowstrikeUseId || window.turnKey !== grant.turnKey) {
    return { ok: false, reason: 'The Shadowstrike Attack-Action window for that hit has closed.' };
  }
  const parent = vanguardUses.receipt(actor, grant.shadowstrikeUseId);
  if (!parent || parent.command !== 'agentShadowstrike' || parent.status === 'undone' || parent.data?.invisibleAtActionStart !== true) {
    return { ok: false, reason: 'The Shadowstrike use that earned that hit is no longer active.' };
  }
  return { ok: true, parentUseId: grant.shadowstrikeUseId };
}
registerVanguardTipGrantSource(AGENT_TIP_GRANT_KIND, validateShadowstrikeGrant);
function caseDefenses(target) {
  const reductions = values(target?.items).filter(item => item.system?.equipped).map(item => String(item.flags?.ak5e?.tableData?.['damage reduction'] ?? '').match(/^(\d+)\s*\((Physical|All|Piercing)\)$/i)).filter(Boolean).map(match => Number(match[1]));
  const adjustment = values(target?.effects).filter(effect => !effect.disabled).reduce((sum, effect) => sum + (Number(effect.flags?.ak5e?.drAdjustment) || 0), 0);
  return { reductions, adjustment, corroded: target?.statuses?.has?.('ak5e-corroded') ?? false };
}
// The persisted dice record is the immutable fact of a Case use. Receipt fields
// are owner-writable and may be tampered in flight, so the dealt amount is
// always re-derived from the serialized roll, never from `receipt.roll`/`entry.amount`.
function caseRolledTotal(receipt) {
  const roll = receipt?.serializedRoll;
  if (!roll || typeof roll !== 'object' || Array.isArray(roll)) return null;
  const total = Number(roll.total);
  if (!Number.isInteger(total) || total < 0) return null;
  if (typeof roll.formula === 'string' && roll.formula !== receipt.formula) return null;
  return total;
}
const completeDefenseSnapshot = snapshot => Boolean(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) &&
  Number.isInteger(snapshot.reduction) && snapshot.reduction >= 0 && Array.isArray(snapshot.damageProperties) &&
  (snapshot.reviewedDR === null || snapshot.reviewedDR === undefined || Number.isInteger(snapshot.reviewedDR) && snapshot.reviewedDR >= 0));
// A roll-time snapshot is authoritative. If it is missing or incomplete, the
// defense evidence is rederived from the live target and this use's recorded
// policy: DR is never skipped just because the snapshot cannot be read.
function caseDefenseEvidence(receipt, entry, target) {
  const snapshot = receipt?.defenseSnapshot;
  if (completeDefenseSnapshot(snapshot)) return { reduction: snapshot.reduction, damageProperties: [...snapshot.damageProperties], reviewedDR: snapshot.reviewedDR ?? null, source: 'snapshot' };
  const { reductions } = caseDefenses(target);
  const reviewed = Number.isInteger(entry?.reviewedDR) && entry.reviewedDR >= 0 ? entry.reviewedDR : null;
  const reduction = reviewed ?? (entry?.drPolicy === 'sum' ? reductions.reduce((sum, value) => sum + value, 0) : Math.max(0, ...reductions));
  return { reduction, damageProperties: [...(entry?.damageProperties ?? [])], reviewedDR: reviewed, source: 'live' };
}
const caseTarget = uuid => globalThis.fromUuidSync?.(uuid);
const caseCreditId = (source, useId) => `agentCase:${source.uuid}:${useId}`;
function caseCreditParent(actor, creditId) {
  const prefix = `agentCase:${actor.uuid}:`;
  if (!creditId?.startsWith(prefix)) return null;
  const useId = creditId.slice(prefix.length), use = vanguardUses.receipt(actor, useId);
  return use?.command === 'agentCase' && use.status !== 'undone' ? useId : null;
}
async function grantCaseKill(actor, useId) {
  const id = caseCreditId(actor, useId), s = agentState(actor), before = structuredClone(s);
  if (Object.hasOwn(s.caseKillCredits ?? {}, opaqueKey(useId))) return;
  (s.caseKillCredits ??= {})[opaqueKey(useId)] = 'active';
  s.seenEvents = [...(s.seenEvents ?? []).slice(-199), id];
  s.smoke.freeKillUseAvailable = true; s.smoke.killCreditId = id; s.smoke.freeKillCreditId = id; s.smoke.freeKillTurnKey = agentTurnKey(actor);
  await update(actor, before, s);
}
/* ------------------------------------------------------- Smoke and Mirrors area */
function smokeAreaSource(actor) {
  const active = typeof actor?.getActiveTokens === 'function' ? values(actor.getActiveTokens()) : [];
  let token = active[0] ?? null;
  if (!token) {
    const placeable = values(globalThis.canvas?.tokens?.placeables).find(candidate => candidate?.actor?.uuid === actor.uuid);
    token = placeable?.document ?? placeable ?? null;
  }
  const document = token?.uuid ? token : token?.document?.uuid ? token.document : token;
  const scene = document?.parent ?? token?.scene ?? globalThis.canvas?.scene ?? null;
  const tokenUuid = document?.uuid ?? (scene?.uuid && document?.id ? `${scene.uuid}.Token.${document.id}` : null);
  return { token: document, tokenUuid, scene: scene?.documentName === 'Scene' || scene?.createEmbeddedDocuments ? scene : null };
}
function smokeAreaTarget(actor, useId, { token, tokenUuid, scene }, { pending = false } = {}) {
  const radiusFeet = 10;
  if (pending || !token || !scene) {
    return { uuid: scene?.uuid ?? null, name: scene?.name ?? 'Scene', kind: 'agentSmokeArea', ready: false,
      status: 'awaitingPlacement', sourceUseId: useId, sourceTokenUuid: tokenUuid ?? null, radiusFeet };
  }
  return { uuid: scene.uuid, name: scene.name ?? 'Scene', kind: 'agentSmokeArea', ready: true,
    sourceUseId: useId, sourceTokenUuid: tokenUuid ?? token.uuid ?? null, radiusFeet,
    x: Number(token.center?.x ?? token.x) || 0, y: Number(token.center?.y ?? token.y) || 0 };
}
function pendingSmokeUse(actor, requestedId) {
  const state = vanguardUses.state(actor).undo;
  const matches = entry => entry?.command === 'agentSmoke' && entry.status !== 'undone'
    && (entry.targets ?? []).some(target => target.kind === 'agentSmokeArea' && target.ready !== true);
  if (typeof requestedId === 'string' && requestedId) {
    const direct = state.find(entry => entry.id === requestedId);
    return direct && matches(direct) ? direct : null;
  }
  return [...state].reverse().find(matches) ?? null;
}
const plans = {
  agentQuicklaunch(actor, _state, data) {
    const warnings = [];
    const references = [data.weaponUuid, data.drawItemUuid, data.itemUuid, data.itemId, data.drawItemId, data.weaponId, data.targetItemUuid, data.targetUuid]
      .filter(reference => typeof reference === 'string' && reference.length > 0);
    need(references.length > 0, 'Choose an existing Thrown weapon to draw.');
    const weapon = references.map(reference => agentItem(actor, reference)).find(Boolean) ?? null;
    need(weapon && weapon.type === 'weapon', 'Choose an existing weapon this Agent owns to draw; Quicklaunch never creates an Item.');
    if (!isThrownWeapon(weapon)) warn(warnings, 'thrown', 'Quicklaunch draws a Weapon with the Thrown property.');
    const last = agentState(actor).quicklaunch?.lastAttack ?? null, currentTurn = agentTurnKey(actor);
    const attackReference = data.attackItemUuid ?? data.usedWeaponUuid ?? data.thrownWeaponUuid ?? data.attackWeaponUuid ?? data.usedItemUuid ?? last?.itemUuid ?? null;
    const attackItem = attackReference ? agentItem(actor, attackReference) : null;
    if (attackReference && !attackItem) warn(warnings, 'attack-weapon', 'The weapon used for the Thrown Attack Roll could not be found on this Agent.');
    if (attackItem && !isThrownWeapon(attackItem)) warn(warnings, 'attack-thrown', 'The Attack Roll that allows this draw must use a Weapon with the Thrown property.');
    if (attackItem && attackItem.uuid === weapon.uuid) warn(warnings, 'different', 'Quicklaunch draws a different Thrown weapon, not the one used for that Attack Roll.');
    const evidence = attackReference
      ? { itemUuid: attackItem?.uuid ?? attackReference, eventId: data.attackEventId ?? null, turnKey: last?.turnKey === currentTurn ? last.turnKey : currentTurn }
      : last?.turnKey === currentTurn ? { ...last } : null;
    if (!evidence) warn(warnings, 'attack-roll', 'No Thrown Attack Roll was recorded this Turn; confirm this draw follows one.');
    const equipped = weapon.system?.equipped === true;
    if (equipped) warn(warnings, 'already-drawn', 'That Thrown weapon is already drawn/equipped; this use records no inventory change.');
    return { title: 'Quicklaunch: draw a Thrown weapon', warnings, apply(_next, receipt) {
      receipt.weaponUuid = weapon.uuid; receipt.weaponId = weapon.id;
      receipt.attackItemUuid = evidence?.itemUuid ?? null; receipt.attackEventId = evidence?.eventId ?? null; receipt.turnKey = currentTurn;
      receipt.inventory = { path: 'system.equipped', before: equipped, after: true };
      receipt.targets = [{ uuid: actor.uuid, name: actor.name, kind: 'agentQuicklaunchDraw', ready: true,
        itemUuid: weapon.uuid, itemId: weapon.id, beforeEquipped: equipped }];
      receipt.summary = `Draw the existing ${weapon.name} as part of the Thrown Attack. No Item is created and no attack is made or rolled.`;
      const quicklaunch = { ...(agentState(actor).quicklaunch ?? {}), lastUseId: receipt.id, lastWeaponUuid: weapon.uuid, lastTurnKey: currentTurn, lastInventory: { itemUuid: weapon.uuid, path: 'system.equipped', before: equipped, after: true } };
      return { 'flags.ak5e.agent.quicklaunch': quicklaunch };
    } };
  },
  agentExpertise(actor, _state, data) {
    const skills = actor.system?.skills;
    need(skills && typeof skills === 'object' && !Array.isArray(skills), 'This Agent has no Skill list for Expertise.');
    need(typeof data.skillId === 'string' && data.skillId.length > 0 && Object.hasOwn(skills, data.skillId),
      'Choose a real Skill for Expertise.');
    const warnings = [], skill = skills[data.skillId], current = agentState(actor), prior = current.expertiseSkill ?? null;
    if (prior && prior !== data.skillId) warn(warnings, 'expertise-used', 'Secret Agent grants one Expertise choice; this replaces the recorded choice for the table.');
    if (Number(skill?.value) === 2) warn(warnings, 'already-expertise', 'That Skill already has Expertise; its value stays 2 (Expertise is never multiplied).');
    else if (Number(skill?.value) < 1) warn(warnings, 'skill', 'Choose a proficient Skill for Expertise.');
    return { title: 'Secret Agent: Expertise', warnings, apply(_next, receipt) {
      const live = Number(actor.system?.skills?.[data.skillId]?.value) || 0;
      receipt.skillId = data.skillId; receipt.skillBefore = live; receipt.priorExpertise = prior;
      receipt.summary = `Native Expertise in ${data.skillId}: the Skill's value becomes 2, never 3 or a doubled bonus.`;
      current.expertiseSkill = data.skillId;
      return { [`system.skills.${data.skillId}.value`]: 2, 'flags.ak5e.agent.expertiseSkill': current.expertiseSkill };
    } };
  },
  agentFade(actor, _state, data) {
    const s = agentState(actor), pb = Math.max(0, Number(actor.system.attributes.prof) || 0), warnings = [];
    const inDarkness = data.inDarkness === true;
    const combat = globalThis.game?.combat, turnActor = combat?.started && Array.isArray(combat.turns) ? combat.turns[Number(combat.turn) || 0]?.actor ?? null : null;
    if (turnActor && turnActor.uuid !== actor.uuid) warn(warnings, 'turn', 'Fade is a Bonus Action during your own Turn.');
    if (!inDarkness && s.fade.usesSpent >= pb) warn(warnings, 'fade-uses', 'Fade uses exhausted until Long Rest.');
    return { title: 'Secret Agent: Fade', warnings, costs: inDarkness ? [] : [{ label: 'Fade uses', amount: 1 }], apply(_next, receipt) {
      const remaining = Math.max(0, pb - s.fade.usesSpent);
      if (!inDarkness) {
        const after = Math.max(0, remaining - 1), actual = remaining - after, shortfall = 1 - actual;
        receipt.resources = [{ path: 'flags.ak5e.agent.fade.remaining', before: remaining, after, requested: 1, actual, shortfall, max: pb, label: 'Fade uses' }];
        if (shortfall > 0) receipt.shortfalls = [...(receipt.shortfalls ?? []), `Fade uses short by ${shortfall} (0 of ${pb} left)`];
        s.fade.usesSpent = Math.min(pb, s.fade.usesSpent + 1); s.fade.remaining = Math.max(0, pb - s.fade.usesSpent);
        receipt.resource = { requested: 1, actual, shortfall, before: remaining, after };
      } else {
        receipt.attestation = 'darkness';
        receipt.resources = [];
        receipt.resource = { requested: 0, actual: 0, shortfall: 0, before: remaining, after: remaining };
      }
      receipt.fadeGeneration = s.fade.generation ?? 0; s.fade.active = true; s.fade.expiry = data.expiry ?? 'endOfNextTurn'; s.fade.turnStarts = 0;
      receipt.fadeUseId = receipt.id; receipt.fadeExpiry = s.fade.expiry; receipt.effectName = 'Fade: Invisible'; s.fade.useId = receipt.id;
      receipt.targets = [{ uuid: actor.uuid, name: actor.name, kind: 'agentFadeEffect', ready: true, fadeUseId: receipt.id }];
      receipt.summary = data.inDarkness === true
        ? 'Invisible until the end of your next Turn (attested Darkness: no use expended); ends early on an Attack Roll or when you force a save. End Fade after forcing a save.'
        : 'Invisible until the end of your next Turn; ends early on an Attack Roll or when you force a save. End Fade after forcing a save.';
      return { 'flags.ak5e.agent.fade.active': true, 'flags.ak5e.agent.fade.expiry': s.fade.expiry, 'flags.ak5e.agent.fade.turnStarts': 0, 'flags.ak5e.agent.fade.usesSpent': s.fade.usesSpent, 'flags.ak5e.agent.fade.remaining': s.fade.remaining, 'flags.ak5e.agent.fade.useId': receipt.id };
    } };
  },
  agentShadowstrike(actor, _state, data) {
    const warnings = data.invisibleAtActionStart ? [] : [{ id: 'invisible', text: 'Confirm Invisible when the Attack Action began.' }];
    return { title: 'Strike from the Shadows: Shadowstrike', warnings, apply(_next, receipt) {
      const s = agentState(actor), turnKey = agentTurnKey(actor), actionId = data.actionId ?? data.attackActionId ?? null;
      s.shadowstrikeUsed = true;
      s.shadowstrike = { useId: receipt.id, turnKey, active: true, invisibleAtStart: data.invisibleAtActionStart === true, bonusAttackAvailable: true, ...(actionId ? { actionId } : {}) };
      receipt.invisibleAtActionStart = data.invisibleAtActionStart === true; receipt.turnKey = turnKey; receipt.windowUseId = receipt.id; if (actionId) receipt.actionId = actionId;
      receipt.summary = 'One additional attack in this Attack Action; each hit offers Tip of the Spear even after Invisibility ends. Quicklaunch: draw a different Thrown weapon (separate control).';
      return { 'flags.ak5e.agent.shadowstrikeUsed': true, 'flags.ak5e.agent.shadowstrike': s.shadowstrike };
    } };
  },
  agentSurgical(actor, _state, data) {
    const s = agentState(actor), warnings = [];
    if (data.benefit === 'payItForward' && !Number.isFinite(Number(actor.system.attributes.movement?.walk))) warn(warnings, 'speed', 'Walking Speed is unavailable; measure up to half your Speed manually.');
    if (data.benefit === 'payItForward' && (s.surgical.payItForwardUsedThisTurn || !s.surgical.payItForwardAvailable)) warn(warnings, 'pay', 'Pay it Forward requires a qualifying Ranged Thrown hit and is once per Turn.');
    if (data.benefit === 'secondStrike' && !(s.surgical.secondStrike.awaitingLevelChoice && s.surgical.secondStrike.pendingTargetUuid === data.targetUuid) && !(s.surgical.secondStrike.queuedChoices ?? []).some(choice => choice.targetUuid === data.targetUuid)) warn(warnings, 'strike', 'Second Strike requires the next melee attack against that creature.');
    // A supplied Agent Level is input, never a suggestion: a malformed shape is
    // rejected technically before any reading or receipt exists.
    if (data.benefit === 'secondStrike' && Object.hasOwn(data, 'agentLevel') && data.agentLevel !== undefined && !validAgentLevel(data.agentLevel))
      need(false, 'Enter a whole-number Agent Level from 1 to 20.');
    // A recorded GM ruling always supersedes the per-use Agent Level choice; without one, a valid
    // numeric per-use choice applies, and otherwise the player is asked for a public reading.
    const useReading = data.benefit === 'secondStrike' && (agentLevelRuling(actor) !== undefined || !validAgentLevel(data.agentLevel));
    return { title: 'Surgical Strike', warnings, ...(useReading ? { reading: levelReading } : {}), apply(_next, receipt, reading) {
      if (data.benefit === 'secondStrike') {
        const level = reading ? agentLevelFor(actor, reading) : agentLevelValue(data.agentLevel); need(validAgentLevel(level), 'Choose Agent Level.');
        if (reading) { receipt.reading = levelOptions.find(option => option.value === reading)?.label; receipt.readingSource = agentLevelRuling(actor) !== undefined ? 'ruling' : 'player'; }
        else { receipt.reading = `Agent Level chosen for this use: ${level}`; receipt.readingSource = 'player'; }
        const p = s.surgical.secondStrike, queued = (p.queuedChoices ?? []).find(choice => choice.targetUuid === data.targetUuid);
        const live = Boolean(queued || (p.awaitingLevelChoice && p.pendingTargetUuid === data.targetUuid));
        const damage = live ? level : 0;
        receipt.claim = { kind: 'secondStrike', targetUuid: data.targetUuid, attackEventId: queued?.attackEventId ?? p.attackEventId ?? null, live };
        if (!live) { receipt.denied = true; receipt.summary = 'No live Second Strike claim matches that target and melee attack; no additional damage is granted.'; }
        else {
          p.lastApplied = { targetUuid: data.targetUuid, agentLevelDamage: damage, attackEventId: receipt.claim.attackEventId };
          if (queued) p.queuedChoices = p.queuedChoices.filter(choice => choice !== queued);
          else { p.pendingTargetUuid = p.queuedTargets?.shift() ?? null; p.awaitingLevelChoice = false; }
          receipt.summary = `Add ${damage} damage to the matching melee attack manually.`;
        }
        return { 'flags.ak5e.agent.surgical.secondStrike': s.surgical.secondStrike };
      }
      const used = s.surgical.payItForwardUsedThisTurn || !s.surgical.payItForwardAvailable;
      const claim = s.surgical.payItForward ?? null;
      const allowance = used ? 0 : (Number(actor.system.attributes.movement?.walk) || 0) / 2;
      receipt.claim = { kind: 'payItForward', turnKey: agentTurnKey(actor), targetUuid: claim?.targetUuid ?? data.targetUuid ?? null,
        hitEventId: claim?.hitEventId ?? null, live: !used };
      receipt.movementAllowanceFeet = allowance; receipt.doubleAward = used;
      s.surgical.payItForwardUsedThisTurn = true;
      s.surgical.payItForward = { movementAllowanceFeet: allowance, useId: receipt.id, turnKey: receipt.claim.turnKey, claim: receipt.claim };
      receipt.summary = used
        ? 'Pay it Forward was already used this Turn; no additional movement is granted.'
        : `Move up to ${allowance} feet (half your Speed) once this Turn. Movement is manual.`;
      return { 'flags.ak5e.agent.surgical.payItForwardUsedThisTurn': true, 'flags.ak5e.agent.surgical.payItForward': s.surgical.payItForward };
    } };
  },
  agentCase(actor, _state, data, operationId) {
    const s = agentState(actor), warnings = [];
    if (!s.shadowstrikeUsed && data.shadowstrikeUsed !== true) warn(warnings, 'shadowstrike', 'Confirm Shadowstrike was used this Turn.');
    if (data.targetVisible === false) warn(warnings, 'visible', 'The target must be visible.');
    else if (data.targetVisible !== true) warn(warnings, 'visibility-unknown', 'Confirm the target is visible.');
    if (data.targetDistanceFeet == null) warn(warnings, 'distance-unknown', 'Confirm the target is within 30 feet.');
    else {
      const feet = strictDistanceFeet(data.targetDistanceFeet);
      if (feet === null) warn(warnings, 'distance-invalid', 'Enter the target distance in feet as a number from 0 to 30.');
      else if (feet > 30) warn(warnings, 'range', 'The target must be within 30 feet.');
    }
    need(data.targetUuid, 'Choose a target.');
    const count = Math.max(0, Number(s.hits.find(h => h.uuid === data.targetUuid)?.count) || 0);
    if (!count) warn(warnings, 'case-hits', 'No qualifying hit against this target was recorded this Turn.');
    const defenses = caseDefenses(caseTarget(data.targetUuid));
    const reviewed = data.reviewedDR !== undefined && data.reviewedDR !== '';
    if (reviewed) need(validReviewedDR(data.reviewedDR), 'Reviewed DR must be a nonnegative whole number.');
    // Per-use level basis (D12): a recorded GM ruling wins; otherwise the sheet's
    // explicit reading; otherwise the proposed Vanguard-level reading (legacy calls).
    const ruledBasis = agentCaseLevelRuling(actor);
    const requestedBasis = data.readings?.[caseLevelReading] ?? data.caseLevel ?? data.caseLevelBasis ?? data.levelBasis ?? data.readings?.[levelReading];
    let basis = 'vanguard', basisSource = 'default';
    if (ruledBasis !== undefined) { basis = ruledBasis; basisSource = 'ruling'; }
    else if (requestedBasis !== undefined && requestedBasis !== null) {
      need(agentCaseLevelOptions.some(option => option.value === requestedBasis), 'Choose the supported Vanguard-level or total-character-level reading for Closing the Case.');
      basis = requestedBasis; basisSource = 'player';
    }
    const level = caseLevelFor(actor, basis), dice = caseDiceFor(level);
    // Preview advertises the per-use basis; a confirmed command may rely on the
    // proposed Vanguard reading when the caller supplied no choice (legacy callers).
    const offerBasis = operationId === undefined && basisSource !== 'player';
    return { title: 'Closing the Case', warnings, ...(offerBasis ? { reading: caseLevelReading } : {}), ...(defenses.reductions.length > 1 && !reviewed ? { reading: drReading } : {}), apply(_next, receipt, reading) {
      receipt.formula = `${count * dice}d8`; receipt.rollLabel = 'Piercing damage'; receipt.targetUuid = data.targetUuid;
      receipt.qualifyingHits = count; receipt.dicePerHit = dice; receipt.levelBasis = basis; receipt.level = level; receipt.levelReadingSource = basisSource;
      const readings = [];
      if (basisSource !== 'default') readings.push(agentCaseLevelOptions.find(option => option.value === basis)?.label);
      receipt.summary = `Closing the Case at ${basis === 'character' ? 'total character' : 'Vanguard'} level ${level}: ${dice}d8 per qualifying hit; ${count} qualifying hits. Roll piercing damage for ${data.targetUuid}.`;
      receipt.targets = [{ uuid: data.targetUuid, name: data.targetName ?? 'Target', kind: 'agentCaseDamage', ready: false,
        damageProperties: Array.from(data.damageProperties ?? []).filter(property => typeof property === 'string' && /^[a-z][a-z0-9_-]{0,30}$/i.test(property)),
        ...(reading ? { drPolicy: reading } : {}), ...(reviewed ? { reviewedDR: Number(data.reviewedDR) } : {}) }];
      if (reading) {
        readings.push(drOptions.find(option => option.value === reading)?.label);
        receipt.readingSource = vanguardState(actor).rulings?.[drReading]?.source?.trim?.() ? 'ruling' : 'player';
      }
      if (readings.length) receipt.reading = readings.filter(Boolean).join(' ');
      if (!receipt.readingSource && basisSource === 'player') receipt.readingSource = 'player';
      if (reviewed) receipt.manualSteps.push(`Reviewed DR total for this use: ${Number(data.reviewedDR)} before adjustments and Corroded. No ruling is saved.`);
      return {};
    } };
  },
  agentProfessional(actor) {
    const warnings = [];
    if ((vanguardLevel(actor) ?? 1) < 13) warn(warnings, 'level', 'Consummate Professional is a level 13 feature.');
    return { title: 'Consummate Professional', warnings, apply(_next, receipt) {
      const before = Math.max(0, Number(actor.system?.tools?.ak5emechanismkit?.value) || 0);
      const prior = agentState(actor).professional ?? null;
      receipt.tool = { path: 'system.tools.ak5emechanismkit.value', before, after: Math.max(1, before) };
      receipt.priorProfessional = prior;
      receipt.virtualKit = { tool: 'ak5emechanismkit', unlimitedCharges: true, createdItem: false };
      receipt.summary = 'Mechanism Kit proficiency; always considered to have a virtual Mechanism Kit with unlimited Charges. No Item is created and no charge value is set to Infinity.';
      return { ...(before < 1 ? { 'system.tools.ak5emechanismkit.value': 1, 'system.tools.ak5emechanismkit.ability': actor.system?.tools?.ak5emechanismkit?.ability ?? 'int' } : {}),
        'flags.ak5e.agent.professional': { useId: receipt.id, virtualMechanismKit: true, unlimitedCharges: true, priorUseId: prior?.useId ?? null } };
    } };
  },
  agentEndFade(actor) { return { title: 'End Fade', warnings: [], async apply(_next, receipt) { const s = agentState(actor); s.fade.active = false; receipt.endsFadeUseId = s.fade.useId ?? null; receipt.fadeGeneration = s.fade.generation ?? 0; receipt.summary = 'End Fade after you force a saving throw, or to end it manually.'; receipt.targets = [{ uuid: actor.uuid, name: actor.name, kind: 'agentEndFadeEffect', ready: true, fadeUseId: receipt.endsFadeUseId }]; s.fade.useId = null; return { 'flags.ak5e.agent.fade.active': false, 'flags.ak5e.agent.fade.useId': null }; } }; },
  agentSmoke(actor, _state, data) { const s = agentState(actor), warnings = [];
    const combat = globalThis.game?.combat, turnActor = combat?.started && Array.isArray(combat.turns) ? combat.turns[Number(combat.turn) || 0]?.actor ?? null : null;
    if (data.timing !== 'reaction' && turnActor && turnActor.uuid !== actor.uuid) warn(warnings, 'turn', 'Smoke and Mirrors is used during your own Turn (no Action) or as a Reaction.');
    const useFree = s.smoke.freeKillUseAvailable === true && data.useKillExemption !== false;
    if ((vanguardLevel(actor) ?? 1) < 17) warn(warnings, 'level', 'Smoke and Mirrors is a level 17 feature.');
    if (data.timing === 'reaction' && getReactions(actor)?.available < 1) warn(warnings, 'reaction', 'No Reaction remains.');
    if (data.useKillExemption === true && s.smoke.freeKillUseAvailable !== true) warn(warnings, 'kill-exemption', 'No qualifying kill exemption is available; this use spends the Short Rest use.');
    if (s.smoke.usesSpent && !useFree) warn(warnings, 'smoke-use', 'Smoke and Mirrors use spent until Short Rest.');
    return { title: 'Smoke and Mirrors', warnings, costs: [{ label: 'Short Rest use', amount: useFree ? 0 : 1 }], apply(_next, receipt) { receipt.smokeGeneration = s.smoke.generation ?? 0; receipt.smokeKillCreditId = s.smoke.killCreditId ?? null; receipt.smokeSpent = !useFree && !s.smoke.usesSpent; receipt.smokeFree = useFree; receipt.smokeUseId = receipt.id; receipt.radiusFeet = 10; receipt.selfCanSee = true; receipt.centre = 'self';
      const remaining = s.smoke.usesSpent ? 0 : 1;
      receipt.shortfall = useFree ? 0 : Math.max(0, 1 - remaining);
      if (receipt.shortfall > 0) receipt.shortfalls = [...(receipt.shortfalls ?? []), `Smoke and Mirrors short by 1 (0 of 1 left)`];
      const parent = useFree && caseCreditParent(actor, receipt.smokeKillCreditId);
      if (parent) { receipt.parentUseId = parent; receipt.manualSteps.push('Undoing the Closing the Case kill also undoes this free Smoke use and the native sphere it created.'); }
      const source = smokeAreaSource(actor), waitForPlacement = !source.token || !source.scene, turnKey = agentTurnKey(actor);
      receipt.targets = [smokeAreaTarget(actor, receipt.id, source, { pending: waitForPlacement })];
      if (data.timing === 'reaction') receipt.reaction = { requested: true, spent: false, triggerId: `${receipt.id}-agentSmoke` };
      if (useFree) { s.smoke.freeKillUseAvailable = false; s.smoke.freeKillCreditId = null; s.smoke.freeKillTurnKey = null; }
      else s.smoke.usesSpent = 1;
      s.smoke.active = { radiusFeet: 10, centerActorUuid: actor.uuid, centerTokenUuid: source.tokenUuid ?? null, selfCanSee: true, expiry: 'startOfNextTurn', useId: receipt.id, sourceActorUuid: actor.uuid, turnKey };
      s.smoke.areas = [...(Array.isArray(s.smoke.areas) ? s.smoke.areas : []).filter(area => area?.useId !== receipt.id), { useId: receipt.id, radiusFeet: 10 }];
      receipt.summary = waitForPlacement
        ? `Magical Darkness in a 10-foot sphere centered on you; you can see through it. No source token/Scene was available, so the native sphere is awaiting placement from this use. Timing: ${data.timing ?? 'during your Turn'}.`
        : `Magical Darkness in a 10-foot sphere centered on you; you can see through it. The native Foundry sphere is created on the Scene from your token. Timing: ${data.timing ?? 'during your Turn'}.`;
      return { 'flags.ak5e.agent.smoke.usesSpent': s.smoke.usesSpent, 'flags.ak5e.agent.smoke.freeKillUseAvailable': s.smoke.freeKillUseAvailable, 'flags.ak5e.agent.smoke.freeKillCreditId': s.smoke.freeKillCreditId, 'flags.ak5e.agent.smoke.freeKillTurnKey': s.smoke.freeKillTurnKey, 'flags.ak5e.agent.smoke.active': s.smoke.active, 'flags.ak5e.agent.smoke.areas': s.smoke.areas }; } };
  },
  agentSmokePlace(actor, _state, data) {
    const use = pendingSmokeUse(actor, data.useId);
    need(use, 'Choose a recorded Smoke and Mirrors use whose native sphere is awaiting placement.');
    return { title: 'Smoke and Mirrors: place sphere', warnings: [], apply(_next, receipt) {
      const source = smokeAreaSource(actor);
      need(source.token && source.scene, 'Place the source token on a Scene before placing its Smoke sphere.');
      receipt.parentUseId = use.id;
      receipt.targets = [smokeAreaTarget(actor, use.id, source)];
      receipt.summary = `Place the 10-foot magical Darkness sphere for Smoke use ${use.id} from your token on ${source.scene.name ?? 'the Scene'}.`;
      return {};
    } };
  }
};
plans.agentFade.undoUpdates = (actor, _state, receipt) => {
  const fade = actor.flags?.ak5e?.agent?.fade ?? {}, updates = {};
  const active = [...(actor.effects?.values?.() ?? [])].some(effect => effect.flags?.ak5e?.agentFadeUse);
  if (!active) updates['flags.ak5e.agent.fade.active'] = false;
  if (fade.useId === receipt.id) updates['flags.ak5e.agent.fade.useId'] = null;
  if (receipt.resources?.length) {
    const spent = receipt.resources[0].before - receipt.resources[0].after;
    const used = (fade.generation ?? 0) === receipt.fadeGeneration ? Math.max(0, (Number(fade.usesSpent) || 0) - spent) : Number(fade.usesSpent) || 0;
    updates['flags.ak5e.agent.fade.usesSpent'] = used;
    updates['flags.ak5e.agent.fade.remaining'] = Math.max(0, (Number(actor.system.attributes.prof) || 0) - used);
  }
  return updates;
};
plans.agentSmoke.undoUpdates = (actor, _state, receipt) => {
  const smoke = actor.flags?.ak5e?.agent?.smoke ?? {}, updates = { 'flags.ak5e.agent.smoke.usesSpent': Number(smoke.usesSpent) || 0, 'flags.ak5e.agent.smoke.freeKillUseAvailable': Boolean(smoke.freeKillUseAvailable) };
  if ((smoke.generation ?? 0) === receipt.smokeGeneration && receipt.smokeSpent) updates['flags.ak5e.agent.smoke.usesSpent'] = Math.max(0, (Number(smoke.usesSpent) || 0) - 1);
  if (receipt.smokeFree && (smoke.generation ?? 0) === receipt.smokeGeneration) {
    const prefix = `agentCase:${actor.uuid}:`, id = receipt.smokeKillCreditId;
    const creditUndone = id?.startsWith(prefix) && actor.flags?.ak5e?.agent?.caseKillCredits?.[opaqueKey(id.slice(prefix.length))] === 'undone';
    if (!creditUndone) { updates['flags.ak5e.agent.smoke.freeKillUseAvailable'] = true; updates['flags.ak5e.agent.smoke.freeKillCreditId'] = id ?? null; }
  }
  if (smoke.active?.useId === receipt.id) updates['flags.ak5e.agent.smoke.active'] = null;
  if ((smoke.areas ?? []).some(area => area?.useId === receipt.id)) updates['flags.ak5e.agent.smoke.areas'] = smoke.areas.filter(area => area?.useId !== receipt.id);
  return updates;
};
plans.agentSmoke.undoNotes = (_actor, _state, receipt) => [`The native Smoke and Mirrors sphere created by use ${receipt.id} is removed when this use is undone; later spheres remain. This use's Reaction, if spent and not already refreshed, is restored.`];
plans.agentShadowstrike.undoUpdates = (actor, _state, receipt) => {
  const state = agentState(actor), grants = state.shadowstrikeGrants ?? {}, updates = {};
  // Deletions must be emitted as `-=` keys: a whole-object write is recursively merged by
  // Foundry (and the fixture), so the removed grant records would survive as stale state.
  for (const [key, grant] of Object.entries(grants)) {
    if (grant?.shadowstrikeUseId === receipt.id) updates[`flags.ak5e.agent.shadowstrikeGrants.-=${key}`] = null;
  }
  if (state.shadowstrike?.useId === receipt.id) {
    updates['flags.ak5e.agent.shadowstrike'] = null;
    updates['flags.ak5e.agent.shadowstrikeUsed'] = false;
  }
  return updates;
};
const smokeAreaTemplates = target => values(target?.templates ?? target?.embedded ?? []).filter(doc => doc?.flags?.ak5e?.agentSmokeArea);
function smokeAreaIdentity(source, receipt, entry, target) {
  if (entry?.kind !== 'agentSmokeArea' || target?.documentName !== 'Scene' || entry.uuid !== target.uuid) return false;
  if (![receipt.id, receipt.parentUseId].includes(entry.sourceUseId) || Number(entry.radiusFeet) !== 10) return false;
  const recorded = typeof entry.templateId === 'string' && entry.templateId ? entry.templateId : null;
  return smokeAreaTemplates(target).filter(doc => doc?.flags?.ak5e?.agentSmokeArea?.useId === entry.sourceUseId)
    .every(doc => doc?.flags?.ak5e?.agentSmokeArea?.sourceActorUuid === source.uuid && (recorded === null || doc?.id === recorded));
}
plans.agentSmoke.validateTarget = (source, receipt, entry, target) => smokeAreaIdentity(source, receipt, entry, target) &&
  Boolean(entry.sourceTokenUuid) && receipt.status !== 'undone';
plans.agentSmoke.validateRevert = (source, receipt, entry, target) => smokeAreaIdentity(source, receipt, entry, target);
plans.agentSmokePlace.validateTarget = plans.agentSmoke.validateTarget;
plans.agentSmokePlace.validateRevert = plans.agentSmoke.validateRevert;
plans.agentExpertise.undoUpdates = (actor, _state, receipt) => {
  const updates = {};
  if (actor.system.skills?.[receipt.skillId]?.value === 2) updates[`system.skills.${receipt.skillId}.value`] = receipt.skillBefore;
  if (actor.flags?.ak5e?.agent?.expertiseSkill === receipt.skillId) updates['flags.ak5e.agent.expertiseSkill'] = receipt.priorExpertise ?? null;
  return updates;
};
plans.agentProfessional.undoUpdates = (actor, _state, receipt) => {
  const updates = {};
  if (receipt.tool && Number(actor.system?.tools?.ak5emechanismkit?.value) === receipt.tool.after) updates[receipt.tool.path] = receipt.tool.before;
  if (actor.flags?.ak5e?.agent?.professional?.useId === receipt.id) updates['flags.ak5e.agent.professional'] = receipt.priorProfessional ?? null;
  return updates;
};
plans.agentQuicklaunch.validateTarget = (source, receipt, entry, target) => {
  if (!receipt || receipt.command !== 'agentQuicklaunch' || receipt.status === 'undone') return false;
  if (entry?.kind !== 'agentQuicklaunchDraw' || entry.uuid !== source.uuid || target?.uuid !== source.uuid) return false;
  if (typeof receipt.weaponUuid !== 'string' || entry.itemUuid !== receipt.weaponUuid) return false;
  const item = agentItem(source, receipt.weaponUuid);
  return Boolean(item && item.type === 'weapon');
};
plans.agentQuicklaunch.validateRevert = plans.agentQuicklaunch.validateTarget;
plans.agentCase.beforeRoll = async (actor, receipt, data) => {
  const entry = receipt.targets[0];
  if (entry.reduction !== undefined || receipt.roll !== undefined) return;
  const { reductions } = caseDefenses(caseTarget(entry.uuid));
  if (reductions.length > 1 && entry.reviewedDR === undefined && !entry.drPolicy) {
    const record = vanguardState(actor).rulings?.[drReading];
    let choice = data.readings?.[drReading] ?? data.reading;
    // The shared card Roll button does not forward confirmation-loop extras.
    // Ask here on the initiating client if defenses changed since confirmation.
    if (!choice && !record?.source?.trim?.() && globalThis.foundry?.applications?.api?.DialogV2) {
      choice = await foundry.applications.api.DialogV2.wait({ window: { title: 'Closing the Case: Damage Reduction for this use' }, rejectClose: false,
        content: '<p>Multiple Damage Reduction sources now apply. Choose for this use only; your choice is public and saves no ruling.</p>',
        buttons: [...drOptions.map(option => ({ action: option.value, label: option.label, callback: () => option.value })), { action: 'cancel', label: 'Cancel', default: true, callback: () => false }] });
      if (!drOptions.some(option => option.value === choice)) throw new Error('Damage roll cancelled; nothing was rolled or applied.');
    }
    const reading = resolveReading(record?.source?.trim?.() ? record.value : undefined, choice, drReading, 'Multiple applicable Damage Reduction sources', drOptions);
    entry.drPolicy = reading.value;
    const drText = drOptions.find(option => option.value === reading.value)?.label;
    receipt.readings = { ...(receipt.readings ?? {}), ...(receipt.reading && !receipt.readings?.[caseLevelReading] ? { [caseLevelReading]: receipt.reading } : {}), [drReading]: drText };
    receipt.reading = [receipt.reading, drText].filter(Boolean).filter((text, index, values) => values.indexOf(text) === index).join(' ');
    receipt.readingSource = reading.source;
  }
  entry.reduction = entry.reviewedDR ?? (entry.drPolicy === 'sum' ? reductions.reduce((sum, value) => sum + value, 0) : Math.max(0, ...reductions));
  receipt.defenseSnapshot = { reduction: entry.reduction, damageProperties: [...(entry.damageProperties ?? [])], reviewedDR: entry.reviewedDR ?? null };
  receipt.manualSteps.push(`DR for this damage roll: ${entry.reduction} before adjustments and Corroded${entry.reviewedDR !== undefined ? ' (reviewed total)' : entry.drPolicy ? ` (${entry.drPolicy}, ${receipt.readingSource === 'ruling' ? 'GM ruling' : 'this use only'})` : ' (single applicable source)'}. Damage properties: ${entry.damageProperties?.join(', ') || 'none'}.`);
  return true;
};
plans.agentCase.validateTarget = (source, receipt, entry, target) => {
  if (!receipt || receipt.command !== 'agentCase' || receipt.status === 'undone') return false;
  if (entry?.kind !== 'agentCaseDamage' || entry.uuid !== receipt.targetUuid || target?.uuid !== receipt.targetUuid) return false;
  // Both validators rederive the result from the persisted dice record; the
  // mutable roll/amount fields are never the evidence for what was rolled.
  if (caseRolledTotal(receipt) === null) return false;
  if (!Number.isInteger(entry.amount) || entry.amount < 0) return false;
  if (!Number.isInteger(entry.reduction) || entry.reduction < 0) return false;
  const snapshot = receipt.defenseSnapshot;
  if (snapshot !== undefined && snapshot !== null) {
    if (!completeDefenseSnapshot(snapshot) || snapshot.reduction !== entry.reduction) return false;
    if (JSON.stringify(snapshot.damageProperties) !== JSON.stringify(entry.damageProperties ?? [])) return false;
    if ((snapshot.reviewedDR ?? null) !== (entry.reviewedDR ?? null)) return false;
  }
  if (!Number.isInteger(receipt.qualifyingHits) || receipt.qualifyingHits < 0 || !Number.isInteger(receipt.dicePerHit) || receipt.dicePerHit < 1) return false;
  if (receipt.levelBasis !== undefined && !agentCaseLevelOptions.some(option => option.value === receipt.levelBasis)) return false;
  if (receipt.level !== undefined && (!Number.isInteger(receipt.level) || receipt.level < 0 || receipt.level > 20)) return false;
  if (receipt.level !== undefined && receipt.dicePerHit !== caseDiceFor(receipt.level)) return false;
  return receipt.formula === `${receipt.qualifyingHits * receipt.dicePerHit}d8`;
};
plans.agentCase.validateRevert = (source, receipt, entry, target) => {
  if (!plans.agentCase.validateTarget(source, receipt, entry, target)) return false;
  const applied = target.flags?.ak5e?.vanguardUsesApplied?.[keyFor(source, receipt.id)];
  return Boolean(applied?.agentCaseDamage && !applied.undone && applied.before && applied.after &&
    Number.isFinite(Number(applied.before.value)) && Number.isFinite(Number(applied.after.value)));
};
const keyFor = (source, useId) => opaqueKey(`${useId}:${source.uuid}`);
const targetSerial = keyedSerial();
const tempSnapshot = target => ({ temp: Number(target.system.attributes.hp.temp) || 0, revision: target.flags?.ak5e?.tipTemporaryHpRevision ?? null });
function caseReversal(source, useId, target, entry) {
  const applied = target?.flags?.ak5e?.vanguardUsesApplied?.[keyFor(source, useId)];
  if (!applied || applied.undone) return null;
  const hp = target.system.attributes.hp, value = Number(hp.value) || 0, temp = Number(hp.temp) || 0;
  const hpLoss = applied.before.value - applied.after.value, tempLoss = applied.before.temp - applied.after.temp;
  const restoredValue = Math.max(value, Math.min(Math.max(Number(hp.max) || 0, applied.before.value), value + hpLoss));
  const snapshot = tempSnapshot(target), resolution = entry?.undoTempResolution;
  const conflict = tempLoss > 0 && (temp !== applied.after.temp || snapshot.revision !== (applied.expectedRevision ?? null));
  // A replacement cannot be distinguished from later damage from the pool's
  // numeric value alone. Never manufacture a second pool without a table choice.
  const reconciled = conflict && (resolution?.mode === 'preserve' ||
    ['restoreLoss', 'reviewed'].includes(resolution?.mode) && resolution.expectedTemp === temp && resolution.expectedRevision === snapshot.revision &&
    (resolution.mode !== 'reviewed' || Number.isInteger(resolution.total) && resolution.total >= 0));
  const restoredTemp = !conflict ? temp + tempLoss : !reconciled || resolution.mode === 'preserve' ? temp : resolution.mode === 'reviewed' ? resolution.total : temp + tempLoss;
  return { applied, before: { value, temp }, after: { value: restoredValue, temp: restoredTemp },
    hpLoss, tempLoss, conflict, needsReconciliation: conflict && !reconciled,
    ...(reconciled ? { reconciliation: { ...resolution, actualTempBefore: temp, actualRevision: snapshot.revision } } : {}),
    changed: value !== applied.after.value || temp !== applied.after.temp };
}
function caseUndoText(source, useId, entry, target) {
  const reversal = caseReversal(source, useId, target, entry);
  if (!reversal) return `${entry.name}: no outstanding damage to reverse.`;
  const { before, after, changed, hpLoss } = reversal;
  const reconciliation = reversal.needsReconciliation ? ' Temporary HP was written later. Before undo, choose to keep the current replacement pool, confirm only subsequent damage affected the same pool, or enter a reviewed total. No temporary HP is restored without that choice.' : reversal.reconciliation ? ` Temporary HP reconciliation for this undo: ${reversal.reconciliation.mode === 'preserve' ? 'keep the current pool (later replacement)' : reversal.reconciliation.mode === 'restoreLoss' ? 'table confirms later damage to the same pool; restore this use\'s consumed temporary HP' : `use table-reviewed total ${after.temp}`}.` : '';
  return `${entry.name}: ${changed ? 'Later HP changes are preserved by restoring only this use\'s recorded HP loss, capped at the HP maximum. ' : ''}HP ${before.value} → ${after.value}; temporary HP ${before.temp} → ${after.temp}. ${hpLoss - (after.value - before.value)} HP will not be restored because of the HP maximum.${reconciliation}${reversal.applied.killed ? ' Revoke this kill\'s Smoke and Mirrors exemption; also undo free Smoke uses dependent on this kill and remove their manually placed spheres. Preserve later kills and independent spheres.' : ''}`;
}
plans.agentCase.undoNotes = (source, _state, receipt) => receipt.targets.filter(entry => entry.applied || entry.attempted).map(entry => caseUndoText(source, receipt.id, entry, caseTarget(entry.uuid)));

async function prepareCaseUndo(source, receipt, data) {
  const resolutions = new Map();
  for (const entry of receipt.targets ?? []) {
    if (!entry.applied && !entry.attempted) continue;
    const target = caseTarget(entry.uuid) ?? await globalThis.fromUuid?.(entry.uuid);
    const reversal = caseReversal(source, receipt.id, target, entry);
    if (!reversal?.needsReconciliation) continue;
    const snapshot = tempSnapshot(target);
    let choice = data.temporaryHpReconciliation?.[entry.uuid] ?? data.temporaryHpReconciliation;
    if (!choice) {
      const dialog = globalThis.foundry?.applications?.api?.DialogV2;
      need(dialog, 'Temporary HP changed later. Retry Undo with temporaryHpReconciliation: {mode: "preserve"}, {mode: "restoreLoss"}, or {mode: "reviewed", total: N}.');
      choice = await dialog.wait({ window: { title: 'Closing the Case: reconcile temporary HP before undo' }, rejectClose: false,
        content: `<p>${esc(entry.name)} currently has ${snapshot.temp} temporary HP. This use consumed ${reversal.tempLoss}; the pool was written later. Choose how this undo should treat the pool. Your choice is public and saves no ruling.</p><p>Keep the current pool if it was replaced. Restore the consumed amount only if later damage affected the same pool.</p><label>Optional table-reviewed final temporary HP <input name="total" type="number" min="0" step="1"></label>`,
        buttons: [
          { action: 'preserve', label: 'Undo; keep current temporary HP', callback: () => ({ mode: 'preserve' }) },
          { action: 'restoreLoss', label: `Undo; same pool, restore ${reversal.tempLoss}`, callback: () => ({ mode: 'restoreLoss' }) },
          { action: 'reviewed', label: 'Undo; use reviewed total', callback: (_event, button) => { const field = button.form.elements.total; return field.value !== '' && Number.isInteger(Number(field.value)) && Number(field.value) >= 0 ? { mode: 'reviewed', total: Number(field.value) } : false; } },
          { action: 'cancel', label: 'Cancel', default: true, callback: () => false }
        ] });
      need(choice, 'Undo cancelled; nothing was reversed.');
    }
    need(['preserve', 'restoreLoss', 'reviewed'].includes(choice.mode) && (choice.mode !== 'reviewed' || Number.isInteger(choice.total) && choice.total >= 0), 'Choose how to reconcile temporary HP for this undo.');
    resolutions.set(entry.uuid, { mode: choice.mode, ...(choice.mode === 'reviewed' ? { total: choice.total } : {}), expectedTemp: snapshot.temp, expectedRevision: snapshot.revision });
  }
  // Stage choices in the durable source receipt, under the shared ledger lock,
  // before any dependent Smoke or relayed target reversal can change documents.
  if (resolutions.size) await vanguardUses.serial(source, async () => {
    const state = vanguardUses.state(source), use = state.undo.find(use => use.id === receipt.id);
    need(use && use.status !== 'undone', 'This use was already undone.');
    for (const entry of use.targets) if (resolutions.has(entry.uuid)) entry.undoTempResolution = resolutions.get(entry.uuid);
    await source.update({ 'flags.ak5e.vanguardUses': state });
  });
}

// Non-Foundry document adapters (including the unit fixture) have no native
// damage method. Keep this fallback type-aware; production uses applyDamage.
function fallbackDefenses(target, properties) {
  const has = (collection, key) => collection?.has?.(key) || collection?.includes?.(key);
  const applies = trait => !properties.some(property => has(trait?.bypasses, property)) && (has(trait?.value, 'piercing') || has(trait?.value, 'ALL'));
  const traits = target.system?.traits ?? {};
  return { immune: Boolean(applies(traits.di)), resistance: Boolean(applies(traits.dr)), vulnerability: Boolean(applies(traits.dv)) };
}
const targetKinds = {
  agentQuicklaunchDraw: {
    local: true,
    documentName: 'Actor',
    async apply(source, useId, entry, target) {
      need(target?.uuid === source.uuid, 'Quicklaunch draws only a weapon on the Agent who made the Thrown Attack.');
      const key = keyFor(source, useId), path = `flags.ak5e.vanguardUsesApplied.${key}`;
      const previous = target.flags?.ak5e?.vanguardUsesApplied?.[key];
      if (previous) return previous;
      const item = agentItem(source, entry.itemUuid ?? entry.itemId);
      need(item && item.type === 'weapon', 'The recorded weapon no longer exists on this Agent.');
      const record = { agentQuicklaunchDraw: true, itemUuid: item.uuid, itemId: item.id, before: item.system?.equipped === true, after: true, thrown: isThrownWeapon(item) };
      if (record.before !== true) await item.update({ 'system.equipped': true });
      await target.update({ [path]: record });
      return record;
    },
    async revert(source, useId, entry, target) {
      const key = keyFor(source, useId), path = `flags.ak5e.vanguardUsesApplied.${key}`;
      const applied = target.flags?.ak5e?.vanguardUsesApplied?.[key];
      if (!applied) return { missing: true };
      need(applied.itemUuid === entry.itemUuid, 'The recorded draw does not derive from this use; the undo was refused.');
      const item = agentItem(source, applied.itemUuid);
      if (item && item.system?.equipped === applied.after) await item.update({ 'system.equipped': applied.before === true });
      await target.update({ [path]: null });
      return { restored: true, itemUuid: applied.itemUuid };
    },
    preview(source, receipt, entry) {
      const item = agentItem(source, entry.itemUuid);
      if (!item) return `${entry.name}: the Thrown weapon was deleted; nothing to restore.`;
      return item.system?.equipped === true
        ? `${entry.name}: stows ${item.name} again (restores its prior drawn state).`
        : `${entry.name}: ${item.name} is no longer drawn; nothing to restore.`;
    }
  },
  agentSmokeArea: {
    documentName: 'Scene',
    async apply(source, useId, entry, target) {
      need(target?.documentName === 'Scene', 'The Smoke sphere needs its Scene.');
      const sourceUseId = entry.sourceUseId ?? useId;
      const existing = values(target.templates ?? target.embedded ?? []).find(doc => doc?.flags?.ak5e?.agentSmokeArea?.useId === sourceUseId && doc?.flags?.ak5e?.agentSmokeArea?.sourceActorUuid === source.uuid);
      if (existing) { entry.templateId = existing.id; return { templateId: existing.id }; }
      const [document] = await target.createEmbeddedDocuments('MeasuredTemplate', [{
        t: globalThis.CONST?.MEASURED_TEMPLATE_TYPES?.CIRCLE ?? 'r',
        x: Number(entry.x) || 0, y: Number(entry.y) || 0, radius: Number(entry.radiusFeet) || 10,
        distance: Number(entry.radiusFeet) || 10,
        flags: { ak5e: { agentSmokeArea: { sourceActorUuid: source.uuid, useId: sourceUseId, sourceTokenUuid: entry.sourceTokenUuid ?? null } } }
      }]);
      need(document, 'The Scene did not create the Smoke sphere template.');
      entry.templateId = document.id;
      return { templateId: document.id };
    },
    async revert(source, useId, entry, target) {
      const receipt = vanguardUses.receipt(source, useId);
      need(receipt && plans[receipt.command]?.validateRevert?.(source, receipt, entry, target) === true,
        'The recorded Smoke sphere does not derive from this use; the removal was refused.');
      const sourceUseId = entry.sourceUseId ?? useId;
      const recorded = typeof entry.templateId === 'string' && entry.templateId ? entry.templateId : null;
      const documents = values(target.templates ?? target.embedded ?? []).filter(doc =>
        doc?.flags?.ak5e?.agentSmokeArea?.useId === sourceUseId &&
        doc?.flags?.ak5e?.agentSmokeArea?.sourceActorUuid === source.uuid &&
        (recorded === null || doc.id === recorded));
      const ids = documents.map(document => document.id).filter(Boolean);
      if (ids.length) await target.deleteEmbeddedDocuments('MeasuredTemplate', ids);
      return { removed: ids.length };
    },
    preview(source, receipt, entry, target) {
      const sourceUseId = entry.sourceUseId ?? receipt.id;
      const present = values(target?.templates ?? target?.embedded ?? []).some(doc => doc?.flags?.ak5e?.agentSmokeArea?.useId === sourceUseId);
      return present ? `${entry.name}: removes the native 10-foot Smoke sphere created by this use.` : `${entry.name}: the Smoke sphere is already gone; nothing to remove.`;
    }
  },
  agentFadeEffect: {
    local: true,
    async apply(source, useId, _entry, target) {
      need(source.uuid === target.uuid, 'Fade applies to its owner.');
      const existing = [...(target.effects?.values?.() ?? [])].find(effect => effect.flags?.ak5e?.agentFadeUse === useId);
      if (existing) return true;
      await target.createEmbeddedDocuments('ActiveEffect', [{ name: 'Fade: Invisible', img: 'icons/svg/invisible.svg', statuses: ['invisible'], flags: { ak5e: { agentFadeUse: useId } } }]);
      return true;
    },
    async revert(_source, useId, _entry, target) { const ids = [...(target.effects?.values?.() ?? [])].filter(e => e.flags?.ak5e?.agentFadeUse === useId).map(e => e.id); if (ids.length) await target.deleteEmbeddedDocuments('ActiveEffect', ids); return { removed: ids.length }; },
    preview() { return 'Remove the Invisible effect created by this Fade use.'; }
  },
  agentEndFadeEffect: {
    local: true,
    async apply(_source, useId, _entry, target) {
      const key = opaqueKey(useId), path = `flags.ak5e.agentEndedFade.${key}`;
      const effects = [...(target.effects?.values?.() ?? [])].filter(e => e.flags?.ak5e?.agentFadeUse);
      const saved = effects.map(e => ({ name: e.name, img: e.img, statuses: [...(e.statuses ?? ['invisible'])], flags: { ak5e: { agentFadeUse: e.flags.ak5e.agentFadeUse } } }));
      await target.update({ [path]: saved }); if (effects.length) await target.deleteEmbeddedDocuments('ActiveEffect', effects.map(e => e.id)); return true;
    },
    async revert(_source, useId, _entry, target) { const key = opaqueKey(useId), path = `flags.ak5e.agentEndedFade.${key}`, saved = target.flags?.ak5e?.agentEndedFade?.[key] ?? []; if (saved.length) await target.createEmbeddedDocuments('ActiveEffect', saved); await target.update({ [path]: null }); return { restored: saved.length }; },
    preview() { return 'Restore the Fade effects ended by this use.'; }
  },
  agentCaseDamage: {
    async apply(source, useId, entry, target) {
      return targetSerial(target, async () => {
      const key = keyFor(source, useId), path = `flags.ak5e.vanguardUsesApplied.${key}`, previous = target.flags?.ak5e?.vanguardUsesApplied?.[key];
      if (previous) return previous;
      const receipt = vanguardUses.receipt(source, useId);
      need(receipt && plans.agentCase.validateTarget(source, receipt, entry, target) === true,
        'The recorded Closing the Case change does not derive from this use; nothing was applied.');
      const rolled = caseRolledTotal(receipt);
      need(rolled !== null, 'The recorded damage roll is missing; nothing was applied.');
      const evidence = caseDefenseEvidence(receipt, entry, target);
      const hp = target.system.attributes.hp, value = Number(hp.value) || 0, temp = Number(hp.temp) || 0;
      const { adjustment, corroded } = caseDefenses(target), properties = entry.damageProperties ?? [];
      const amount = resolveDamage({ amount: rolled, type: 'piercing', reduction: evidence.reduction, adjustment, corroded }).final;
      const origin = values(game.messages).find(message => message.flags?.ak5e?.[vanguardUses.cardFlag]?.useId === useId && message.flags.ak5e[vanguardUses.cardFlag].actorUuid === source.uuid);
      const creditBefore = { available: Boolean(source.flags?.ak5e?.agent?.smoke?.freeKillUseAvailable), id: source.flags?.ak5e?.agent?.smoke?.killCreditId ?? null };
      const makeRecord = (amount, updates) => ({ agentCaseDamage: true, expectedRevision: tempSnapshot(target).revision, before: { value, temp }, after: { value: Number(updates['system.attributes.hp.value']), temp: Number(updates['system.attributes.hp.temp']) }, amount, damageType: 'piercing',
        killed: value > 0 && Number(updates['system.attributes.hp.value']) <= 0, creditBefore });
      if (typeof target.applyDamage === 'function') {
        const options = { originatingMessage: origin, invertHealing: false };
        // Put the receipt into the *same* native HP update. If interrupted after
        // the write, a relay retry finds it and cannot damage or kill twice.
        const capture = (actor, total, updates, nativeOptions) => {
          if (actor.uuid === target.uuid && nativeOptions === options) updates[path] = makeRecord(total, updates);
        };
        Hooks.on('dnd5e.preApplyDamage', capture);
        try { await target.applyDamage([{ value: amount, type: 'piercing', properties: new Set(properties) }], options); }
        finally { Hooks.off('dnd5e.preApplyDamage', capture); }
        const applied = target.flags?.ak5e?.vanguardUsesApplied?.[key];
        need(applied, 'Native damage was cancelled before its HP update; no damage was recorded.');
        return applied;
      }
      const { immune, resistance, vulnerability } = fallbackDefenses(target, properties);
      const result = immune ? { newHp: value, newTemp: temp, final: 0 } : resolveDamage({ amount, type: 'piercing', ignoreDR: true, resistance, vulnerability, hp: { value, temp } });
      const updates = { 'system.attributes.hp.value': result.newHp, 'system.attributes.hp.temp': result.newTemp };
      const applied = makeRecord(result.final, updates);
      await target.update({ ...updates, [path]: applied });
      // The fallback has no native hooks. Emit once after the atomic write;
      // native applications exclusively use trigger-events' native adapter.
      const event = { actorUuid: target.uuid, sourceActorUuid: source.uuid, hpBefore: value, hpAfter: result.newHp, amount: result.final, raw: { actor: target, message: origin } };
      if (result.final > 0) void emitAk5eEvent('hitTaken', { ...event, eventId: `hitTaken:${caseCreditId(source, useId)}` });
      if (applied.killed) void emitAk5eEvent('kill', { ...event, eventId: caseCreditId(source, useId) });
      return applied;
      });
    },
    async revert(source, useId, entry, target) {
      return targetSerial(target, async () => {
      const key = keyFor(source, useId), path = `flags.ak5e.vanguardUsesApplied.${key}`, applied = target.flags?.ak5e?.vanguardUsesApplied?.[key];
      const receipt = vanguardUses.receipt(source, useId);
      need(receipt && plans.agentCase.validateTarget(source, receipt, entry, target) === true,
        'The recorded Closing the Case change does not derive from this use; the undo was refused.');
      if (!applied) return { missing: true };
      if (!applied.undone) {
        const reversal = caseReversal(source, useId, target, entry);
        need(!reversal.needsReconciliation, 'Temporary HP changed after review. Retry Undo to choose how to reconcile the current pool.');
        const { applied: _prior, ...restoration } = reversal;
        await target.update({
          ...(reversal.after.value !== reversal.before.value ? { 'system.attributes.hp.value': reversal.after.value } : {}),
          ...(reversal.after.temp !== reversal.before.temp ? { 'system.attributes.hp.temp': reversal.after.temp } : {}),
          [path]: { ...applied, undone: true, reversal: restoration }
        });
      }
      const smoke = source.flags?.ak5e?.agent?.smoke;
      if (applied.killed) {
        const updates = { [`flags.ak5e.agent.caseKillCredits.${opaqueKey(useId)}`]: 'undone' };
        if (smoke?.killCreditId === caseCreditId(source, useId)) {
          const previousId = applied.creditBefore?.id, prefix = `agentCase:${source.uuid}:`;
          const previousUndone = previousId?.startsWith(prefix) && source.flags?.ak5e?.agent?.caseKillCredits?.[opaqueKey(previousId.slice(prefix.length))] === 'undone';
          updates['flags.ak5e.agent.smoke.freeKillUseAvailable'] = Boolean(smoke.freeKillUseAvailable && applied.creditBefore?.available && !previousUndone);
          updates['flags.ak5e.agent.smoke.killCreditId'] = previousUndone ? null : previousId ?? null;
        }
        await source.update(updates);
      }
      return { restored: true };
      });
    },
    preview(source, receipt, entry, target) { return caseUndoText(source, receipt.id, entry, target); }
  }
};
vanguardUses.register({ plans, targetKinds, readings: { [drReading]: { label: 'Closing the Case: multiple applicable Damage Reduction sources', options: drOptions }, [levelReading]: { label: 'Second Strike: the undefined "Agent Level"', options: levelOptions }, [caseLevelReading]: { label: 'Closing the Case: the undefined "Level 14" basis', options: agentCaseLevelOptions } } });
async function clearFadeEffects(actor) { const ids = [...(actor.effects?.values?.() ?? [])].filter(e => e.flags?.ak5e?.agentFadeUse).map(e => e.id); if (ids.length) await actor.deleteEmbeddedDocuments('ActiveEffect', ids); }
async function clearSmokeAreas(actor, useIds) {
  const scenes = new Set();
  for (const token of values(globalThis.canvas?.tokens?.placeables)) if (token?.actor?.uuid === actor.uuid) scenes.add(token.scene ?? token.parent);
  for (const scene of values(globalThis.game?.scenes)) scenes.add(scene);
  for (const scene of scenes) {
    if (!scene?.deleteEmbeddedDocuments) continue;
    const ids = values(scene.templates ?? scene.embedded).filter(doc => useIds.has(doc?.flags?.ak5e?.agentSmokeArea?.useId) && doc?.flags?.ak5e?.agentSmokeArea?.sourceActorUuid === actor.uuid).map(doc => doc.id).filter(Boolean);
    if (ids.length) await scene.deleteEmbeddedDocuments('MeasuredTemplate', ids);
  }
}
let eventsRegistered = false; const hookSets = new WeakSet();
export function registerAgentFeatureHooks() {
  // Reuse the shared native-pool revision tracker so even equal-valued writes
  // and A → B → A replacements require an explicit reconciliation.
  registerTipTemporaryHpHooks();
  if (!eventsRegistered) {
    eventsRegistered = true;
    for (const kind of ['attack', 'hit', 'kill', 'turnStart', 'turnEnd']) onAk5eEvent(kind, async event => {
      const uuid = kind === 'kill' ? event.sourceActorUuid : event.actorUuid;
      const actor = uuid && (globalThis.fromUuidSync?.(uuid) ?? await globalThis.fromUuid?.(uuid));
      if (kind === 'turnStart') {
        const candidates = new Map([...tagActors(), ...trackedActors.values()].map(candidate => [candidate.uuid, candidate]));
        for (const candidate of candidates.values()) {
          if (!candidate?.isOwner || !isAgent(candidate)) continue;
          await serial(candidate, async () => {
          await initializeAgent(candidate);
          const state = agentState(candidate), before = structuredClone(state);
          if (state.lastTurnStart === event.eventId) return;
          state.lastTurnStart = event.eventId;
          state.surgical.payItForwardAvailable = false; state.surgical.payItForwardUsedThisTurn = false;
          state.surgical.payItForwardTurnKey = null; state.surgical.payItForward = null;
          state.surgical.secondStrike = { pendingTargetUuid: null, awaitingLevelChoice: false, attackEventId: null, queuedTargets: [], queuedChoices: [] };
          state.hits = []; state.shadowstrikeUsed = false;
          state.shadowstrike = null; state.shadowstrikeGrants = {};
          // A free kill use is event-bound, never a bank: it expires at the next Turn start.
          state.smoke.freeKillUseAvailable = false; state.smoke.freeKillCreditId = null; state.smoke.freeKillTurnKey = null;
          const areas = Array.isArray(state.smoke.areas) ? state.smoke.areas : [];
          const expiredSmoke = candidate.uuid === event.actorUuid
            ? [...new Set([...areas.map(area => area?.useId), state.smoke.active?.useId].filter(id => typeof id === 'string' && id))]
            : [];
          if (candidate.uuid === event.actorUuid) { if (state.fade.active) state.fade.turnStarts = (state.fade.turnStarts ?? 0) + 1; state.smoke.active = null; state.smoke.areas = []; }
          await update(candidate, before, state);
          if (expiredSmoke.length) await clearSmokeAreas(candidate, new Set(expiredSmoke));
          });
        }
        return;
      }
      if (!actor?.isOwner || !isAgent(actor)) return;
      trackAgentActor(actor);
      await serial(actor, async () => {
      await initializeAgent(actor);
      const s = agentState(actor), before = structuredClone(s);
      s.seenEvents ??= [];
      const card = kind === 'kill' ? event.raw?.message?.flags?.ak5e?.[vanguardUses.cardFlag] : null;
      const caseUseId = card?.actorUuid === actor.uuid && vanguardUses.receipt(actor, card.useId)?.command === 'agentCase' ? card.useId : null;
      const eventId = caseUseId ? caseCreditId(actor, caseUseId) : event.eventId;
      if (eventId && s.seenEvents.includes(eventId) || caseUseId && s.caseKillCredits?.[opaqueKey(caseUseId)]) return;
      if (eventId) s.seenEvents = [...s.seenEvents.slice(-199), eventId];
      if (kind === 'attack' && s.fade.active) { s.fade.active = false; s.fade.useId = null; await clearFadeEffects(actor); }
      if (kind === 'attack' || kind === 'hit') {
        const item = globalThis.fromUuidSync?.(event.itemUuid) ?? await globalThis.fromUuid?.(event.itemUuid);
        const activity = event.raw?.subject ?? (event.activityUuid ? (globalThis.fromUuidSync?.(event.activityUuid) ?? await globalThis.fromUuid?.(event.activityUuid)) : null);
        const attack = activity?.attack ?? activity?.system?.attack, type = item?.system?.actionType, props = item?.system?.properties;
        const weaponAttack = item?.type === 'weapon' && (!attack?.type?.classification || attack.type.classification === 'weapon');
        const ranged = type === 'rwak' || attack?.type?.value === 'ranged';
        const thrown = weaponAttack && ranged && (props?.has?.('thr') || props?.includes?.('thr'));
        const meleeWeapon = weaponAttack && (type === 'mwak' || attack?.type?.value === 'melee');
        if (thrown) s.quicklaunch.lastAttack = { eventId: event.eventId, attackId: String(event.attackId ?? event.eventId), itemUuid: event.itemUuid ?? item?.uuid ?? null, turnKey: agentTurnKey(actor) };
        // C3:8265 says "your next Melee Attack" (weapon or spell), while C3:8272
        // names Melee Weapon Attacks for the Case hit aggregate; keep them distinct.
        // A native unarmed Strike has no Item but is still a melee attack.
        const meleeSpell = item?.type === 'spell' && (type === 'msak' || attack?.type?.value === 'melee');
        const unarmed = attack?.type?.classification === 'unarmed' && attack?.type?.value !== 'ranged';
        const meleeAttack = meleeWeapon || meleeSpell || unarmed;
        if (kind === 'attack' && meleeAttack && s.surgical.secondStrike.pendingTargetUuid) {
          const target = event.targets?.find(t => t.uuid === s.surgical.secondStrike.pendingTargetUuid);
          if (target && !s.surgical.secondStrike.awaitingLevelChoice) {
            if (target.hit === false) { s.surgical.secondStrike.pendingTargetUuid = s.surgical.secondStrike.queuedTargets?.shift() ?? null; s.surgical.secondStrike.claim = null; }
            else { s.surgical.secondStrike.awaitingLevelChoice = true; s.surgical.secondStrike.attackEventId = event.eventId; }
          }
          const queued = s.surgical.secondStrike.queuedTargets ?? [];
          for (const snapshot of event.targets ?? []) if (queued.includes(snapshot.uuid)) {
            s.surgical.secondStrike.queuedTargets = s.surgical.secondStrike.queuedTargets.filter(uuid => uuid !== snapshot.uuid);
            if (snapshot.hit !== false) (s.surgical.secondStrike.queuedChoices ??= []).push({ targetUuid: snapshot.uuid, attackEventId: event.eventId });
          }
        }
        if (kind === 'hit') {
          if ((thrown || meleeWeapon) && event.targetUuid) { const hit = s.hits.find(h => h.uuid === event.targetUuid); if (hit) hit.count++; else s.hits.push({ uuid: event.targetUuid, count: 1 }); }
          if (thrown) {
            const strike = s.surgical.secondStrike;
            // Pay it Forward is once per Turn; a later hit cannot re-arm or double-award it.
            if (!s.surgical.payItForwardUsedThisTurn) {
              if (!s.surgical.payItForwardAvailable) s.surgical.payItForward = { hitEventId: event.eventId ?? null, targetUuid: event.targetUuid ?? null, turnKey: agentTurnKey(actor) };
              s.surgical.payItForwardAvailable = true;
            }
            if (!strike.pendingTargetUuid) { strike.pendingTargetUuid = event.targetUuid; strike.claim = { hitEventId: event.eventId ?? null, targetUuid: event.targetUuid, turnKey: agentTurnKey(actor) }; }
            else if (strike.pendingTargetUuid !== event.targetUuid && !(strike.queuedTargets ?? []).includes(event.targetUuid)) (strike.queuedTargets ??= []).push(event.targetUuid);
          }
          const window = shadowstrikeWindow(s);
          if (window?.active === true && window.useId && typeof event.eventId === 'string' && event.eventId && event.targetUuid) {
            const grantKey = opaqueKey(event.eventId);
            const grants = (s.shadowstrikeGrants ??= {});
            if (!Object.hasOwn(grants, grantKey)) grants[grantKey] = {
              eventId: event.eventId, attackId: String(event.attackId ?? event.eventId), targetUuid: event.targetUuid,
              shadowstrikeUseId: window.useId, turnKey: window.turnKey, status: 'active'
            };
          }
        }
      }
      if (kind === 'kill') {
        s.smoke.freeKillUseAvailable = true; s.smoke.killCreditId = eventId; s.smoke.freeKillCreditId = eventId; s.smoke.freeKillTurnKey = agentTurnKey(actor);
        if (caseUseId) (s.caseKillCredits ??= {})[opaqueKey(caseUseId)] = 'active';
      }
      if (kind === 'turnEnd' && s.fade.active && s.fade.expiry !== 'manual' && s.fade.turnStarts > 0) { s.fade.active = false; s.fade.useId = null; await clearFadeEffects(actor); }
      if (kind === 'turnEnd' && s.shadowstrike?.active) { s.shadowstrike = null; }
      await update(actor, before, s);
      });
    });
  }
  if (globalThis.Hooks && !hookSets.has(Hooks)) {
    hookSets.add(Hooks);
    Hooks.on('preUpdateActor', (_actor, changes) => {
      const revision = changes['flags.ak5e.tipTemporaryHpRevision'] ?? changes.flags?.ak5e?.tipTemporaryHpRevision;
      if (!revision) return;
      const stamp = (object, prefix = '') => {
        for (const [key, value] of Object.entries(object ?? {})) {
          const path = prefix ? `${prefix}.${key}` : key;
          if (!value || typeof value !== 'object') continue;
          if (path.startsWith('flags.ak5e.vanguardUsesApplied.') && value.agentCaseDamage && !value.undone) value.expectedRevision = revision;
          else if (path === 'flags' || path.startsWith('flags.')) stamp(value, path);
        }
      };
      stamp(changes);
    });
    Hooks.on('dnd5e.restCompleted', async (actor, _result, config) => { if (!actor.isOwner || !isAgent(actor)) return; await serial(actor, async () => { await initializeAgent(actor); const s = agentState(actor), before = structuredClone(s); if (config?.type === 'long') { s.fade.usesSpent = 0; s.fade.remaining = Number(actor.system.attributes.prof) || 0; s.fade.generation = (s.fade.generation ?? 0) + 1; } if (['short', 'long'].includes(config?.type)) { s.smoke.usesSpent = 0; s.smoke.generation = (s.smoke.generation ?? 0) + 1; s.smoke.freeKillUseAvailable = false; s.smoke.freeKillCreditId = null; s.smoke.freeKillTurnKey = null; } await update(actor, before, s); }); });
  }
}
