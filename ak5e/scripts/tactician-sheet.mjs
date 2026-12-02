/**
 * Tactician sheet/token controls and progression contribution (WP vanguard-subclasses-vst).
 *
 * Every control reaches the same `vanguardUses` command and receipt as the (parent-generated)
 * native Activity. Confirmation is the shared `confirmPlayUse` step: warnings are still shown
 * with Use anyway, and a Cancel or a nullish dialog answer writes nothing.
 */
import { registerVanguardExtension } from './vanguard-extensions.mjs';
import { vanguardUses } from './vanguard-uses.mjs';
import { CHAPTER_FOUR_EQUIPMENT } from './chapter-four-content.mjs';
import { esc, values, need } from './operation-kernel.mjs';
import {
  TACTICIAN_TACTICS, TACTICIAN_STRATEGIES, tacticianPlanCap, tacticianAcumenMax, BRANCH_ID,
  registerTacticianFeatureHooks, useTacticianTactic, useTacticianZone, dismissTacticianZone, undoTacticianZone,
  tacticianZones, tacticianStrategyUses
} from './tactician-features.mjs';

const BRANCHES = [BRANCH_ID, 'tactician'];
const live = receipt => Boolean(receipt) && receipt.status !== 'undone';
const openWait = options => foundry.applications.api.DialogV2.wait(options);
const operationId = suffix => `tactician-${suffix}-${globalThis.foundry?.utils?.randomID?.() ?? Date.now().toString(36)}`;

const option = (value, label, details = {}) => ({ value, label, ...details });
const field = (key, label, options, count = 1, selected = null) => ({ key, label, options, count, selected });

function ensureHooks() {
  registerTacticianFeatureHooks();
}

/** A dialog answer is a real payload; the bare action string a nullish callback resolves to is a Cancel. */
async function choose(title, content, callback, buttons = null) {
  const result = await openWait({ window: { title }, rejectClose: false, content,
    buttons: buttons ?? [{ action: 'continue', label: 'Continue', callback: (_event, button) => callback(button.form) },
      { action: 'cancel', label: 'Cancel', callback: () => null }] });
  return result && typeof result === 'object' && !Array.isArray(result) ? result : null;
}

const selectedTargets = () => values(globalThis.game?.user?.targets).map(entry => entry?.actor ?? entry).filter(actor => actor?.uuid);
const sceneUuid = () => globalThis.canvas?.scene?.uuid ?? globalThis.game?.scenes?.active?.uuid ?? null;

function lightRanged() {
  return CHAPTER_FOUR_EQUIPMENT.filter(entry => entry.kind === 'weapon' && entry.tableData?.category === 'Light Ranged Weapons'
    && !/Firearm/i.test(String(entry.tableData?.properties ?? '')));
}

/* --------------------------------------------------------------- dialogs */

export async function openTacticianPlanCreate({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const plans = vanguardUses.state(actor).undo.filter(entry => entry.command === 'tacticianPlanCreate' && live(entry));
  const cap = tacticianPlanCap(actor);
  const choices = await choose('Forward Planning: record a Plan',
    `<p>A Long Rest creates one Plan; you may hold up to your proficiency bonus (${cap}). Record a creature's two distinguishing features, or a location's map/geography.</p>
     <label>Name <input name="name" maxlength="80" required></label>
     <label>Subject <select name="scope"><option value="creature">A creature</option><option value="location">A location</option></select></label>
     <label>Creature or location <input name="subject" maxlength="200" required></label>
     <label>First distinguishing feature / geography <input name="detail1" maxlength="200" required></label>
     <label>Second distinguishing feature (creatures) <input name="detail2" maxlength="200"></label>
     ${plans.length >= cap ? `<label>Discard this Plan first <select name="discardPlanId">${plans.map(entry => `<option value="${esc(entry.id)}">${esc(entry.result?.plan?.name ?? entry.id)}</option>`).join('')}</select></label>` : ''}
     <label><input type="checkbox" name="familiarity"> I am familiar with this subject.</label>`,
    form => ({ name: form.elements.name.value, scope: form.elements.scope.value, subject: form.elements.subject.value,
      details: [form.elements.detail1.value, form.elements.detail2.value].filter(value => value.trim() !== ''),
      discardPlanId: form.elements.discardPlanId?.value || undefined, familiarity: { attested: form.elements.familiarity.checked } }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  const data = { ...choices };
  return confirmPlayUse('Forward Planning: create a Plan', extra => vanguardUses.command(actor, 'tacticianPlanCreate', { ...data, ...extra },
    operationId('plan-create')), { preview: () => vanguardUses.preview(actor, 'tacticianPlanCreate', data) });
}

export async function openTacticianPlanActivate({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const plans = vanguardUses.state(actor).undo.filter(entry => entry.command === 'tacticianPlanCreate' && live(entry));
  if (!plans.length) { globalThis.ui?.notifications?.warn?.('Record a Plan first.'); return null; }
  const choices = await choose('Activate a Plan',
    `<p>Activation is optional and costs no action when you roll Initiative at the Plan's location or first see the named hostile creature. No Initiative roll is made here.</p>
     <label>Plan <select name="planId">${plans.map(entry => `<option value="${esc(entry.id)}">${esc(entry.result?.plan?.name ?? entry.id)}</option>`).join('')}</select></label>
     <label>Trigger <select name="trigger"><option value="initiative">Rolling Initiative at the location</option><option value="sighting">Seeing the named hostile creature</option><option value="manual">Table confirmation</option></select></label>
     <label>Your modifier <select name="sourceAbility"><option value="int">INT</option><option value="wis">WIS</option></select></label>
     <label><input type="checkbox" name="creature"> A chosen creature also adds its modifier</label>
     <label>That creature's modifier <select name="creatureAbility"><option value="int">INT</option><option value="wis">WIS</option></select></label>`,
    form => ({ planId: form.elements.planId.value, trigger: form.elements.trigger.value,
      contributors: [{ role: 'source', ability: form.elements.sourceAbility.value },
        ...(form.elements.creature.checked ? [{ role: 'creature', ability: form.elements.creatureAbility.value, uuid: selectedTargets()[0]?.uuid ?? null }] : [])] }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Activate a Plan', extra => vanguardUses.command(actor, 'tacticianPlanActivate', { ...choices, ...extra },
    operationId('plan-activate')));
}

export async function openTacticianTactic({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const targets = selectedTargets();
  const tactics = TACTICIAN_TACTICS.filter(tactic => tactic.settlement !== 'combined');
  const choices = await choose('Use a Tactic',
    `<p>Each named Tactic applies once until the start of your next turn. It costs an Action or a Bonus Action and its Acumen cost. Acumen: ${esc(tacticianAcumenMax(actor))} maximum.</p>
     <label>Tactic <select name="tacticId">${tactics.map(tactic => `<option value="${esc(tactic.id)}">${esc(tactic.name)} — ${tactic.cost} Acumen</option>`).join('')}</select></label>
     <label>Cost <select name="costType"><option value="action">Action</option><option value="bonus">Bonus Action</option></select></label>
     <label>Communication <select name="communication"><option value="audio">Clear audio</option><option value="visual">Clear visual</option><option value="radio">Radio</option><option value="messenger">Messenger</option></select></label>
     <label>Recipient count ability (where used) <select name="modifierAbility"><option value="int">INT</option><option value="wis">WIS</option></select></label>
     <p>Recipients: ${targets.length ? targets.map(target => esc(target.name)).join(', ') : 'none targeted — target the allies first'}</p>
     <label>Strategic Zone key (optional) <input name="zoneKey" maxlength="64"></label>`,
    form => ({ tacticId: form.elements.tacticId.value, costType: form.elements.costType.value,
      communication: form.elements.communication.value, modifierAbility: form.elements.modifierAbility.value,
      zoneKey: form.elements.zoneKey.value.trim() || undefined,
      recipients: targets.map((target, index) => ({ uuid: target.uuid, name: target.name, key: `slot-${index + 1}` })) }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  const data = { ...choices };
  return confirmPlayUse(`Tactic: ${data.tacticId}`, extra => useTacticianTactic(actor, { ...data, ...extra }, operationId('tactic')),
    { preview: () => vanguardUses.preview(actor, 'tacticianTactic', data) });
}

/** Focus Fire finalisation: one combined total, never per-owner HP. */
export async function openTacticianFocusFireSettle({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const pending = vanguardUses.state(actor).undo.filter(entry => entry.command === 'tacticianTactic'
    && entry.result?.tacticId === 'focusFire' && entry.result?.settlement?.state === 'pending' && live(entry));
  if (!pending.length) { globalThis.ui?.notifications?.warn?.('No Focus Fire use is waiting for its combined settlement.'); return null; }
  const choices = await choose('Focus Fire: combined settlement',
    `<p>Enter the ONE combined damage total after every owner has rolled. Do not apply individual results to HP first.</p>
     <label>Focus Fire use <select name="settleUseId">${pending.map(entry => `<option value="${esc(entry.id)}">${esc(entry.summary ?? entry.id)}</option>`).join('')}</select></label>
     <label>Combined damage <input name="combinedDamage" type="number" min="0" step="1" required></label>`,
    form => ({ tacticId: 'focusFire', settleUseId: form.elements.settleUseId.value, combinedDamage: Number(form.elements.combinedDamage.value) }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Focus Fire: combined settlement', extra => vanguardUses.command(actor, 'tacticianTactic', { ...choices, ...extra },
    operationId('focus-fire')));
}

export async function openTacticianZone({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const scene = sceneUuid();
  if (!scene) throw new Error('Open a scene before placing a Strategic Zone.');
  const token = values(globalThis.canvas?.tokens?.controlled)[0] ?? null;
  const point = token ? { x: Number(token.document?.x ?? token.x) + 50, y: Number(token.document?.y ?? token.y) + 50 } : { x: 0, y: 0 };
  const choices = await choose('Place a Strategic Zone',
    `<p>A native 15-foot cube, visible within 60 feet, lasting one minute. Ordinary zones do not overlap; interconnected zones count as one for requirements only.</p>
     <label>Zone key <input name="zoneKey" maxlength="64" required></label>
     <label>Reading <select name="anchorMode"><option value="follow">Follow the source token (owner default)</option><option value="grounded">Grounded-fixed placement (per-use)</option></select></label>
     <label>Designation <select name="designation"><option value="combinedAction">One Action creates and designates</option><option value="freePlacement">Free placement, separate designation</option></select></label>
     <p>Placement point: ${esc(point.x)}, ${esc(point.y)} (from the controlled token; edit in the canvas afterwards).</p>
     <label><input type="checkbox" name="nonoverlap"> The cube does not overlap another ordinary zone.</label>`,
    form => ({ zoneKey: form.elements.zoneKey.value.trim(), sceneUuid: scene, point, anchorMode: form.elements.anchorMode.value,
      anchorTokenUuid: token?.document?.uuid ?? undefined, designation: form.elements.designation.value,
      nonoverlapAttested: form.elements.nonoverlap.checked }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Place a Strategic Zone', extra => useTacticianZone(actor, { ...choices, ...extra }, operationId('zone')),
    { preview: () => vanguardUses.preview(actor, 'tacticianZone', { ...choices, action: 'place' }) });
}

export async function openTacticianZoneDismiss({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const zones = tacticianZones(actor).filter(zone => zone.status === 'active');
  if (!zones.length) { globalThis.ui?.notifications?.warn?.('No Strategic Zone is active.'); return null; }
  const choices = await choose('Dismiss a Strategic Zone',
    `<p>Dismissing costs a Bonus Action.</p><label>Zone <select name="zoneKey">${zones.map(zone => `<option value="${esc(zone.key)}">${esc(zone.key)}</option>`).join('')}</select></label>
     <label><input type="checkbox" name="undo"> Undo the whole zone operation instead of dismissing it</label>`,
    form => ({ zoneKey: form.elements.zoneKey.value, undo: form.elements.undo.checked }));
  if (!choices) return null;
  if (choices.undo) return undoTacticianZone(actor, { zoneKey: choices.zoneKey }, operationId('zone-undo'));
  return dismissTacticianZone(actor, { zoneKey: choices.zoneKey }, operationId('zone-dismiss'));
}

export async function openTacticianStrategy({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const zones = tacticianZones(actor).filter(zone => zone.status === 'active');
  if (!zones.length) { globalThis.ui?.notifications?.warn?.('Place a Strategic Zone first.'); return null; }
  const used = tacticianStrategyUses(actor);
  const choices = await choose('Apply a Strategy',
    `<p>A Strategy applies once per Long Rest except through face-contact inheritance. Changing a Strategy costs a Bonus Action; a BA swap still checks the once-per-rest rule unless the GM records the per-use exemption.</p>
     <label>Zone <select name="zoneKey">${zones.map(zone => `<option value="${esc(zone.key)}">${esc(zone.key)}${zone.strategyId ? ` — ${esc(zone.strategyId)}` : ''}</option>`).join('')}</select></label>
     <label>Strategy <select name="strategyId">${TACTICIAN_STRATEGIES.map(strategy => `<option value="${esc(strategy.id)}">${esc(strategy.name)}${used.some(entry => entry.strategyId === strategy.id) ? ' (used this rest)' : ''}</option>`).join('')}</select></label>
     <label>Reading <select name="reading"><option value="direct">Direct application</option><option value="inherited">Face-contact inheritance</option></select></label>
     <label>Inherited from zone <input name="inheritedFrom" maxlength="64"></label>
     <label><input type="checkbox" name="swap"> Change a Strategy (Bonus Action)</label>
     <label><input type="checkbox" name="baSwapExemption"> GM records the BA-swap exemption for this use</label>`,
    form => ({ zoneKey: form.elements.zoneKey.value, strategyId: form.elements.strategyId.value,
      reading: form.elements.reading.value, inheritedFrom: form.elements.inheritedFrom.value.trim() || undefined,
      swap: form.elements.swap.checked, baSwapExemption: form.elements.baSwapExemption.checked }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Apply a Strategy', extra => vanguardUses.command(actor, 'tacticianStrategy', { ...choices, ...extra },
    operationId('strategy')));
}

export async function openTacticianBigPlan({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const plans = vanguardUses.state(actor).undo.filter(entry => entry.command === 'tacticianPlanCreate' && live(entry));
  if (!plans.length) { globalThis.ui?.notifications?.warn?.('Record a Plan first.'); return null; }
  const choices = await choose('The Big Plan',
    `<p>Activate a linked Plan with no Action, once per Long Rest. Through the end of your first turn its zones need no Action and work at any range, even against unseen creatures.</p>
     <label>Plan <select name="planId">${plans.map(entry => `<option value="${esc(entry.id)}">${esc(entry.result?.plan?.name ?? entry.id)}</option>`).join('')}</select></label>`,
    form => ({ planId: form.elements.planId.value }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('The Big Plan', extra => vanguardUses.command(actor, 'tacticianBigPlan', { ...choices, ...extra },
    operationId('big-plan')));
}

export async function openTacticianWellDrilled({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const target = selectedTargets()[0] ?? null;
  need(target?.uuid, 'Target the ally who starts its turn in the zone.');
  const zones = tacticianZones(actor).filter(zone => zone.status === 'active');
  const choices = await choose('Well-Drilled',
    `<p>One extra Reaction, restricted to THIS Tactician's Strategies and Tactics, expiring at the start of that ally's turn.</p>
     <p>Ally: ${esc(target.name)}</p>
     <label>Zone <select name="zoneKey">${zones.map(zone => `<option value="${esc(zone.key)}">${esc(zone.key)}</option>`).join('') || '<option value="">none recorded</option>'}</select></label>
     <label>Stacking <select name="stackReading"><option value="noStack">No stack (default)</option><option value="stack">Stack with an existing grant</option></select></label>`,
    form => ({ recipientUuid: target.uuid, zoneKey: form.elements.zoneKey.value || undefined, stackReading: form.elements.stackReading.value }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Well-Drilled', extra => vanguardUses.command(actor, 'tacticianWellDrilled', { ...choices, ...extra },
    operationId('well-drilled')));
}

export async function openTacticianCheckmate({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const choices = await choose('Checkmate',
    `<p>Once per Long Rest as a Reaction: the creature's attack roll counts as a critical hit and ignores Resistance. No dice are rolled here, and DR is not ignored.</p>
     <label>Native attack identity <input name="attackId" maxlength="200" required></label>
     <label>Basis <select name="basis"><option value="zone">Attack inside the Strategic Zone</option><option value="tactic">As part of a source Tactic</option></select></label>`,
    form => ({ attackId: form.elements.attackId.value.trim(), basis: form.elements.basis.value }));
  if (!choices) return null;
  const { confirmPlayUse } = await import('./play-uses-sheet.mjs');
  return confirmPlayUse('Checkmate', extra => vanguardUses.command(actor, 'tacticianCheckmate', { ...choices, ...extra },
    operationId('checkmate')));
}

export async function openTacticianReactionTip({ actor } = {}) {
  need(actor?.isOwner, 'Choose an owned Tactician.');
  ensureHooks();
  const target = selectedTargets()[0] ?? null;
  const replies = [];
  for (const candidate of values(globalThis.game?.actors)) {
    const stored = candidate.flags?.ak5e?.vanguardRecipientReplies?.replies ?? {};
    for (const [id, reply] of Object.entries(stored)) {
      if (reply?.sourceActorUuid === actor.uuid && reply.status === 'responded' && reply.reaction?.spent === true) replies.push({ id, reply });
    }
  }
  const open = replies.filter(entry => !vanguardUses.uses(actor).some(use => use.command === 'tipOfTheSpear'
    && use.data?.grantKind === 'tactician-reaction-tip' && use.data?.sourceEventId === entry.id && use.status !== 'undone'));
  if (!open.length) { globalThis.ui?.notifications?.warn?.('No Tactic response has spent a Reaction yet.'); return null; }
  if (!target) throw new Error('Target the creature that earned the Tip first.');
  const picked = open.length === 1 ? open[0] : null;
  if (!picked) { globalThis.ui?.notifications?.warn?.('Choose the reaction reply from the recipient action inbox first.'); return null; }
  const { useGrantedTip } = await import('./vanguard-sheet.mjs');
  return useGrantedTip(actor, { uuid: target.uuid, name: target.name }, `tactician-tip-${picked.id}`,
    { grantKind: 'tactician-reaction-tip', sourceEventId: picked.id, grantIndex: 1 });
}

/* ------------------------------------------------------------- controls */

function tacticControls(context, prefix) {
  return [
    { id: `${prefix}:plan-create`, kind: 'dialog', label: 'Forward Planning: record a Plan', open: openTacticianPlanCreate },
    { id: `${prefix}:plan-activate`, kind: 'dialog', label: 'Activate a Plan', open: openTacticianPlanActivate },
    { id: `${prefix}:tactic`, kind: 'dialog', label: 'Use a Tactic', open: openTacticianTactic },
    { id: `${prefix}:zone`, kind: 'dialog', label: 'Place a Strategic Zone', open: openTacticianZone },
    { id: `${prefix}:zone-dismiss`, kind: 'dialog', label: 'Dismiss or undo a Strategic Zone', open: openTacticianZoneDismiss }
  ];
}

function advancedControls(context, prefix) {
  if ((context.level ?? 1) < 13) return [];
  return [
    { id: `${prefix}:focus-fire`, kind: 'dialog', label: 'Focus Fire: combined settlement', open: openTacticianFocusFireSettle },
    { id: `${prefix}:well-drilled`, kind: 'dialog', label: 'Well-Drilled', open: openTacticianWellDrilled }
  ];
}

function strategicControls(context, prefix) {
  const level = context.level ?? 1;
  const controls = [];
  // Strategic Genius (zones and Strategies) is a level 4 feature; The Big Plan is level 10.
  if (level >= 4) controls.push({ id: `${prefix}:strategy`, kind: 'dialog', label: 'Apply a Strategy', open: openTacticianStrategy });
  if (level >= 10) controls.push({ id: `${prefix}:big-plan`, kind: 'dialog', label: 'The Big Plan', open: openTacticianBigPlan });
  return controls;
}

function checkmateControls(context, prefix) {
  if ((context.level ?? 1) < 17) return [];
  return [{ id: `${prefix}:checkmate`, kind: 'dialog', label: 'Checkmate', open: openTacticianCheckmate }];
}

function tipControl(context, prefix) {
  if ((context.level ?? 1) < 4) return [];
  return [{ id: `${prefix}:reaction-tip`, kind: 'dialog', label: 'Reaction-earned Tip of the Spear', open: openTacticianReactionTip }];
}

function canonicalControls(context) {
  const prefix = context.branchId;
  return [
    ...tacticControls(context, prefix),
    ...strategicControls(context, prefix),
    ...advancedControls(context, prefix),
    ...checkmateControls(context, prefix),
    ...tipControl(context, prefix)
  ];
}

function legacyControls(context) {
  return canonicalControls({ ...context, branchId: 'tactician' });
}

/* -------------------------------------------------------- progression */

function equipmentExchangeFields(context) {
  const choices = context.branchChoices ?? {};
  if (context.phase !== 'fields' || context.choices?.startingEquipment?.mode !== 'items') return null;
  const prefix = `branches.${context.branchId}`;
  return [
    field(`${prefix}.exchangeSlot`, 'Equipment Exchange: exchange 1x Light Melee Weapon or 1x Light Shield from your Starting Equipment for 1x non-firearm Light Ranged Weapon (or keep it)',
      [option('keep', 'Keep it'), option('weapon1', 'Exchange the first Light Melee Weapon'), option('weapon2', 'Exchange the second Light Melee Weapon or Light Shield')],
      1, choices.exchangeSlot ?? null),
    field(`${prefix}.exchangeWeapon`, 'Equipment Exchange: Light Ranged Weapon received',
      lightRanged().map(entry => option(entry.id, entry.name, { sourceId: entry.id })), 1, choices.exchangeWeapon ?? null)
  ];
}

/** Register the Tactician branch contribution and owner controls (idempotent per registry). */
export function registerTacticianVanguardExtension() {
  registerVanguardExtension('tactician', {
    progressionContribution(context) {
      if (!BRANCHES.includes(context.branchId)) return null;
      const contribution = { proficiencies: { weaponCategories: ['Light Ranged'] } };
      const fields = equipmentExchangeFields(context);
      if (fields) contribution.fields = fields;
      const choices = context.branchChoices ?? {};
      if (['weapon1', 'weapon2'].includes(choices.exchangeSlot) && lightRanged().some(entry => entry.id === choices.exchangeWeapon)) {
        contribution.equipmentExchange = { slot: choices.exchangeSlot, sourceId: choices.exchangeWeapon };
      }
      return contribution;
    },
    ownerControls(context) {
      if (context.branchId === BRANCH_ID) return canonicalControls(context);
      if (context.branchId === 'tactician') return legacyControls(context);
      return [];
    }
  });
}

export const tacticianSheetApi = Object.freeze({
  openPlanCreate: openTacticianPlanCreate, openPlanActivate: openTacticianPlanActivate,
  openTactic: openTacticianTactic, openZone: openTacticianZone, openZoneDismiss: openTacticianZoneDismiss,
  openStrategy: openTacticianStrategy, openBigPlan: openTacticianBigPlan, openWellDrilled: openTacticianWellDrilled,
  openCheckmate: openTacticianCheckmate, openReactionTip: openTacticianReactionTip,
  openFocusFireSettle: openTacticianFocusFireSettle
});
export { BRANCH_ID };
