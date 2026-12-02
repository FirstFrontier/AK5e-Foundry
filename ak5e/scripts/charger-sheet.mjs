/** Charger contributions to the Vanguard progression and owner controls. C3:8297-8375. */
import { registerVanguardExtension } from './vanguard-extensions.mjs';
import { vanguardUses } from './vanguard-uses.mjs';
import { CHAPTER_FOUR_EQUIPMENT } from './chapter-four-content.mjs';
import { esc, values, opaqueKey, need } from './operation-kernel.mjs';
import { CHARGER_TIP_GRANT_KIND, chargerProjection, recordChargerMovement } from './charger-features.mjs';

const BRANCH = 'subclass-vanguard-charger';
const CHARGER_BRANCHES = ['charger', BRANCH];
const option = (value, label, details = {}) => ({ value, label, ...details });
const field = (key, label, options, count = 1, selected = null, requiredAt = 1) => ({ key, label, options, count, selected, requiredAt });
const selectedTarget = () => values(globalThis.game?.user?.targets)[0]?.actor ?? null;
const openWait = options => foundry.applications.api.DialogV2.wait(options);
const operationId = suffix => `charger-${suffix}-${globalThis.foundry?.utils?.randomID?.() ?? Date.now().toString(36)}`;

/**
 * One complete details form with an explicit affirmative Use is the §2 confirmation. A bare action string
 * (Foundry DialogV2's cancel/nullish resolution) or any non-object answer is a cancellation, never a payload.
 */
async function choose(title, content, callback, { useLabel = 'Use' } = {}) {
  const result = await openWait({ window: { title }, rejectClose: false, content,
    buttons: [{ action: 'continue', label: useLabel, callback: (_event, button) => callback(button.form) },
      { action: 'cancel', label: 'Cancel', callback: () => null }] });
  return result && typeof result === 'object' && !Array.isArray(result) ? result : null;
}

/**
 * Non-interactive: the most recent live Momentous Strike (the one with a recorded native damage roll when there is one)
 * and the targeted creature are offered to the plan, which warns (never blocks) if they do not fit.
 */
function geirskogulPrepare({ actor }) {
  const projection = chargerProjection(actor);
  const withDamage = projection.native.strikes.filter(strike => strike.damage);
  const strike = withDamage.at(-1) ?? projection.native.strikes.at(-1) ?? null;
  const target = selectedTarget();
  const data = {};
  if (strike) data.strikeId = strike.useId;
  const targetUuid = target?.uuid ?? strike?.damage?.targetUuid ?? strike?.targetUuid;
  if (targetUuid) { data.targetUuid = targetUuid; if (target?.name) data.targetName = target.name; }
  return data;
}

/** Target/activity nomination for a canonical Momentous Strike preparation. */
function strikePrepare({ actor }) {
  const target = selectedTarget();
  const data = {};
  if (target?.uuid) { data.targetUuid = target.uuid; data.targetName = target.name; }
  void actor;
  return data;
}

/** Guided collision step after a Geirskögul: the owner names what was crashed into; nothing is rolled or applied here. */
export async function openChargerCollision({ actor }) {
  need(actor?.isOwner, 'Choose an owned Charger.');
  const projection = chargerProjection(actor);
  const geirskogul = projection.native.geirskogul.at(-1) ?? null;
  need(geirskogul, 'Use Geirskögul first.');
  const target = selectedTarget();
  const choices = await choose('Geirskögul: collision',
    `<p>The pushed Creature crashes into another Creature or an Object. A Creature makes a Dexterity Saving Throw against DC ${esc(geirskogul.dc ?? '?')} (an ally automatically succeeds). On a crash both take Bludgeoning damage equal to half the damage dealt by the triggering Strike. Nothing is rolled or applied for you.</p>
     <label>Crashed into <select name="kind"><option value="creature">A Creature</option><option value="object">An Object</option></select></label>
     <p>Targeted Creature: ${esc(target?.name ?? 'none (target it first for a Creature)')}</p>
     <label><input type="checkbox" name="ally"> It is an ally (automatically succeeds the save)</label>
     <label>Damage the Strike actually dealt, if you want to use that instead of the rolled total <input type="number" name="dealt" min="0" step="1"></label>`,
    form => ({ kind: form.elements.kind.value, ally: form.elements.ally.checked, dealt: form.elements.dealt.value === '' ? undefined : Number(form.elements.dealt.value) }));
  if (!choices) return null;
  // An empty form or a bare action string is a Cancel, never a crash choice.
  if (choices.kind !== 'creature' && choices.kind !== 'object') return null;
  need(choices.kind === 'object' || target, 'Target the Creature that was crashed into.');
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  const operation = operationId('collision');
  const data = { geirskogulId: geirskogul.useId, kind: choices.kind, ally: choices.ally === true, otherUuid: target?.uuid, otherName: target?.name,
    ...(choices.dealt === undefined ? {} : { dealtDamage: choices.dealt }) };
  return confirmPlayUse('Geirskögul: collision', extra => vanguardUses.command(actor, 'chargerGeirskogulCollision', { ...data, ...extra }, operation),
    { confirmed: true, preview: () => vanguardUses.preview(actor, 'chargerGeirskogulCollision', data) });
}

/** A kill of a Marked creature offers one Tip of the Spear use; the shared Tip flow validates and records it. */
export async function openChargerMarkTip({ actor }) {
  need(actor?.isOwner, 'Choose an owned Charger.');
  const projection = chargerProjection(actor);
  const claimed = new Set(vanguardUses.uses(actor).filter(use => use.command === 'tipOfTheSpear' && use.status !== 'undone'
    && use.data?.grantKind === CHARGER_TIP_GRANT_KIND).map(use => use.data?.sourceEventId));
  const open = projection.tipOpportunities.filter(entry => entry.status === 'available' && !claimed.has(entry.eventId));
  if (!open.length) { globalThis.ui?.notifications?.warn?.('No Marked creature has been reduced to 0 Hit Points this Turn. Mark one by damaging it, then reduce it to 0 Hit Points.'); return null; }
  let pick = open[0];
  if (open.length > 1) {
    // The picker answer must be an object: a bare string is indistinguishable from Foundry's cancel resolution.
    const picked = await choose('Mark for Elimination: Tip of the Spear',
      `<label>Marked creature reduced to 0 Hit Points <select name="event">${open.map(entry => `<option value="${esc(entry.eventId)}">${esc(globalThis.fromUuidSync?.(entry.targetUuid)?.name ?? entry.targetUuid)}</option>`).join('')}</select></label>`,
      form => ({ event: form.elements.event.value }));
    pick = picked ? open.find(entry => entry.eventId === picked.event) : null;
  }
  if (!pick) return null;
  const { chooseTipTarget, useGrantedTip } = await import('./vanguard-sheet.mjs');
  const target = await chooseTipTarget(actor, 'Mark for Elimination: Tip of the Spear');
  if (!target) return null;
  return useGrantedTip(actor, target, `charger-tip-${opaqueKey(pick.eventId)}`, { grantKind: CHARGER_TIP_GRANT_KIND, sourceEventId: pick.eventId, grantIndex: 1 });
}

/** Owner attestation of the straight movement immediately before a named melee attack. */
export async function openChargerMovement({ actor }) {
  need(actor?.isOwner, 'Choose an owned Charger.');
  const target = selectedTarget();
  const choices = await choose('Record straight movement',
    `<p>Attest the straight movement made immediately before the attack. The source requires at least 15 feet toward the named hostile creature.</p>
     <label>Feet moved <input name="feet" type="number" min="0" step="1" value="15"></label>
     <label><input type="checkbox" name="straight" checked> The movement was straight</label>
     <label><input type="checkbox" name="hostile" checked> The target is hostile</label>
     <p>Targeted Creature: ${esc(target?.name ?? 'none (target it first)')}</p>`,
    form => ({ feet: form.elements.feet.value, straight: form.elements.straight.checked, hostile: form.elements.hostile.checked }));
  if (!choices) return null;
  need(target?.uuid, 'Target the creature you moved toward first.');
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Record straight movement', extra => recordChargerMovement(actor, { ...choices, targetUuid: target.uuid,
    targetName: target.name, ...extra }), { confirmed: true });
}

/** Owner Apply for stored native Strike damage; the plan derives the typed amount from the recorded roll. */
export async function openChargerStrikeDamage({ actor }) {
  need(actor?.isOwner, 'Choose an owned Charger.');
  const strikes = chargerProjection(actor).native.strikes.filter(entry => entry.damage);
  if (!strikes.length) { globalThis.ui?.notifications?.warn?.('Record a Momentous Strike native damage roll before applying its damage.'); return null; }
  const target = selectedTarget();
  const choices = await choose('Apply reviewed Strike damage',
    `<p>Apply the stored typed damage from a recorded native Strike roll once. The reviewed DR is a table fact, not a global rule.</p>
     <label>Strike <select name="strike">${strikes.map(entry => `<option value="${esc(entry.useId)}">${esc(`${entry.momentum}d${entry.die} for ${entry.damage.total}`)}</option>`).join('')}</select></label>
     <label>Reviewed DR <input name="dr" type="number" min="0" step="1" value="0"></label>
     <p>Targeted Creature: ${esc(target?.name ?? 'none (target the Creature first)')}</p>`,
    form => ({ strikeId: form.elements.strike.value, reviewedDR: Number(form.elements.dr.value) }));
  if (!choices) return null;
  need(target?.uuid, 'Target the Creature that takes the reviewed Strike damage first.');
  const operation = operationId('strike-apply');
  const data = { strikeId: choices.strikeId, targetUuid: target.uuid, reviewedDR: choices.reviewedDR };
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Apply reviewed Strike damage', extra => vanguardUses.command(actor, 'chargerStrikeApply', { ...data, ...extra }, operation),
    { confirmed: true, preview: () => vanguardUses.preview(actor, 'chargerStrikeApply', data) });
}

/** Owner confirmation that a refund-on-miss Strike missed; refunds its spend once and closes the Strike to damage. */
export async function openChargerStrikeMiss({ actor }) {
  need(actor?.isOwner, 'Choose an owned Charger.');
  const strikes = chargerProjection(actor).native.strikes.filter(entry => entry.missReading === 'refundMiss'
    && entry.resolvedMiss !== true && !entry.damage && !entry.miss);
  if (!strikes.length) {
    globalThis.ui?.notifications?.warn?.('No Momentous Strike with the refund-on-miss reading is waiting for a confirmed miss.');
    return null;
  }
  const choices = await choose('Record Strike miss — refund once',
    `<p>A confirmed miss refunds the Momentum that Strike spent, once. Record it only after the attack roll has missed.</p>
     <label>Strike <select name="strike">${strikes.map(entry => `<option value="${esc(entry.useId)}">${esc(`${entry.momentum}d${entry.die} Momentous Strike`)}</option>`).join('')}</select></label>`,
    form => ({ strikeId: form.elements.strike.value }));
  if (!choices) return null;
  need(strikes.some(entry => entry.useId === choices.strikeId), 'Choose one of the listed Momentous Strikes.');
  const operation = operationId('strike-miss');
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Record Strike miss — refund once', extra => vanguardUses.command(actor, 'chargerStrikeMiss',
    { strikeId: choices.strikeId, ...extra }, operation), { confirmed: true });
}

const heavyMelee = () => CHAPTER_FOUR_EQUIPMENT.filter(entry => entry.kind === 'weapon' && entry.tableData?.category === 'Heavy Melee Weapons');

function legacyControls(context) {
  const controls = [
    { id: 'charger:couch', kind: 'use', command: 'chargerCouch', label: 'Couch' },
    { id: 'charger:strike', kind: 'use', command: 'chargerMomentousStrike', label: 'Momentous Strike',
      prepare: () => ({ legacyFeatureRoll: true }) },
    { id: 'charger:mark-tip', kind: 'dialog', label: 'Tip of the Spear (Marked kill)', open: openChargerMarkTip }
  ];
  if (context.level >= 4) controls.push({ id: 'charger:push-on-through', kind: 'use', command: 'chargerPushOnThrough', label: 'Push on Through' },
    { id: 'charger:push', kind: 'use', command: 'chargerPushOnThrough', label: 'Push on Through' });
  if (context.level >= 17) controls.push(
    { id: 'charger:geirskogul', kind: 'use', command: 'chargerGeirskogul', label: 'Geirskögul', prepare: geirskogulPrepare },
    { id: 'charger:geirskogul-collision', kind: 'dialog', label: 'Geirskögul collision', open: openChargerCollision });
  return controls;
}

function canonicalControls(context) {
  const controls = [
    { id: `${BRANCH}:move`, kind: 'dialog', label: 'Record straight movement', open: openChargerMovement },
    { id: `${BRANCH}:couch`, kind: 'use', command: 'chargerCouch', label: 'Couch' },
    { id: `${BRANCH}:strike`, kind: 'use', command: 'chargerMomentousStrike', label: 'Momentous Strike', prepare: strikePrepare },
    { id: `${BRANCH}:apply-strike`, kind: 'dialog', label: 'Apply reviewed Strike damage', open: openChargerStrikeDamage },
    { id: `${BRANCH}:miss`, kind: 'dialog', label: 'Record Strike miss — refund once', open: openChargerStrikeMiss },
    { id: `${BRANCH}:mark-tip`, kind: 'dialog', label: 'Tip of the Spear (Marked kill)', open: openChargerMarkTip }
  ];
  if (context.level >= 4) controls.push({ id: `${BRANCH}:push`, kind: 'use', command: 'chargerPushOnThrough', label: 'Push on Through' });
  if (context.level >= 17) controls.push(
    { id: `${BRANCH}:geirskogul`, kind: 'use', command: 'chargerGeirskogul', label: 'Geirskögul', prepare: geirskogulPrepare },
    { id: `${BRANCH}:geirskogul-collision`, kind: 'dialog', label: 'Geirskögul collision', open: openChargerCollision });
  return controls;
}

export function registerChargerVanguardExtension() {
  registerVanguardExtension('charger', {
    progressionContribution(context) {
      if (!CHARGER_BRANCHES.includes(context.branchId)) return null;
      const contribution = { proficiencies: { weaponCategories: ['Heavy Melee'] } };
      const choices = context.branchChoices ?? {};
      if (context.phase === 'fields' && context.choices?.startingEquipment?.mode === 'items') {
        const prefix = `branches.${context.branchId}`;
        contribution.fields = [
          field(`${prefix}.exchangeSlot`, 'Equipment Exchange: exchange 1x Light Melee Weapon or 1x Light Shield from your Starting Equipment for 1x Heavy Melee Weapon (or keep it)',
            [option('keep', 'Keep it'), option('weapon1', 'Exchange the first Light Melee Weapon'), option('weapon2', 'Exchange the second Light Melee Weapon or Light Shield')], 1, choices.exchangeSlot ?? null),
          field(`${prefix}.exchangeWeapon`, 'Equipment Exchange: Heavy Melee Weapon received',
            heavyMelee().map(entry => option(entry.id, entry.name, { sourceId: entry.id })), 1, choices.exchangeWeapon ?? null)
        ];
      }
      if (['weapon1', 'weapon2'].includes(choices.exchangeSlot) && heavyMelee().some(entry => entry.id === choices.exchangeWeapon)) {
        contribution.equipmentExchange = { slot: choices.exchangeSlot, sourceId: choices.exchangeWeapon };
      }
      return contribution;
    },
    ownerControls(context) {
      if (context.branchId === BRANCH) return canonicalControls(context);
      if (context.branchId === 'charger') return legacyControls(context);
      return [];
    }
  });
}
