import { registerVanguardExtension } from './vanguard-extensions.mjs';
import { checkVanguardTipGrant } from './vanguard-extensions.mjs';
import { vanguardLevel } from './vanguard-rules.mjs';
import { recordVanguardRuling } from './vanguard-uses.mjs';
import { agentState, trackAgentActor, agentLevelRuling, agentCaseLevelRuling, agentAttackActionBonus, agentCaseLevelOptions, AGENT_TIP_GRANT_KIND } from './agent-features.mjs';
import { useGrantedTip } from './vanguard-sheet.mjs';

const id = 'subclass-vanguard-agent';
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const option = (value, label) => `<option value="${esc(value)}">${esc(label)}</option>`;
const isSnapshot = context => context.purpose === 'controls';
const choice = async (title, content, read) => {
  const result = await foundry.applications.api.DialogV2.wait({ window: { title }, position: { width: 560 }, rejectClose: false, content,
    buttons: [{ action: 'continue', label: 'Review use', callback: (_event, button) => {
      if (button.form.reportValidity && !button.form.reportValidity()) return false;
      return read(button.form);
    } }, { action: 'cancel', label: 'Cancel', default: true, callback: () => null }] });
  return result && typeof result === 'object' ? result : null;
};
const targetOptions = () => [...(game.user?.targets ?? [])].filter(token => token.actor?.uuid).map(token => option(token.actor.uuid, token.name ?? token.actor.name)).join('');
const targetField = (required = true) => `<label>Target <select name="targetUuid" ${required ? 'required' : ''}><option value="">Select a targeted creature</option>${targetOptions()}</select></label>`;
const agentItems = actor => typeof actor?.items?.values === 'function' ? [...actor.items.values()] : Object.values(actor?.items ?? {});
const agentThrownWeapons = actor => agentItems(actor).filter(item => item?.type === 'weapon'
  && (item.system?.properties?.has?.('thr') === true || item.system?.properties?.includes?.('thr') === true));
// Second Strike only: the source never defines "Agent Level", so it stays a public per-use choice
// unless a recorded GM ruling applies, in which case the prompt is skipped and the ruling is used.
const levelField = actor => agentLevelRuling(actor) !== undefined
  ? '<p>A recorded GM ruling defines Agent Level for this feature; it is applied automatically.</p>'
  : `<label>Agent Level for this use (choose your reading) <input name="agentLevel" type="number" min="1" max="20" step="1" required value="${esc(vanguardLevel(actor) ?? 1)}"></label>`;
const levelRead = form => form.elements.agentLevel ? { agentLevel: Number(form.elements.agentLevel.value) } : {};
const defenseFields = '<details><summary>Optional table-reviewed damage details</summary><p>Multiple applicable DR sources offer a public choice at confirmation. You may instead supply a reviewed DR total for this use, before adjustments and Corroded. Leave blank to use equipped DR.</p><label>Reviewed DR total <input name="reviewedDR" type="number" min="0" step="1"></label><p>Only select damage properties the table applies to this feature damage; none are assigned automatically.</p><label><input name="mgc" type="checkbox"> Magical</label><label><input name="sil" type="checkbox"> Silvered</label><label><input name="ada" type="checkbox"> Adamantine</label></details>';
const defenseRead = form => ({ ...(form.elements.reviewedDR.value === '' ? {} : { reviewedDR: Number(form.elements.reviewedDR.value) }), damageProperties: ['mgc', 'sil', 'ada'].filter(key => form.elements[key].checked) });

/**
 * GM-only public ruling for the source's undefined "Agent Level". This is a sheet
 * descriptor over the existing recordVanguardRuling authority, never a player
 * preference and never a saved per-use choice.
 */
export async function openAgentLevelRuling({ actor } = {}) {
  if (!actor?.isOwner || !game.user?.isGM) throw new Error('Only the GM may record the Agent Level ruling.');
  const values = [{ value: 'vanguard', label: 'Agent Level is your Vanguard class level.' },
    { value: 'character', label: 'Agent Level is your total character level.' }];
  const selected = await foundry.applications.api.DialogV2.prompt({
    window: { title: `Agent Level ruling — ${actor.name}` }, position: { width: 560 }, rejectClose: false,
    content: `<p>Record the table's ruling for Second Strike's undefined Agent Level. The ruling applies to every use and suppresses the per-use player choice; Closing the Case scaling is unaffected.</p><label>Agent Level <select name="value">${values.map(entry => option(entry.value, entry.label)).join('')}</select></label><label>Source and reason <input name="source" type="text" minlength="10" value="Table ruling: Agent Level definition." required></label>`,
    ok: { label: 'Record ruling', callback: (_event, button) => {
      const form = button?.form ?? button, value = form?.elements?.value?.value, source = String(form?.elements?.source?.value ?? '').trim();
      return values.some(entry => entry.value === value) && source.length >= 10 ? { value, source } : false;
    } }
  });
  if (!selected || typeof selected !== 'object') return null;
  return recordVanguardRuling(actor, 'agentLevel', selected.value, selected.source);
}

/**
 * GM-only public ruling for Closing the Case's undefined "Level 14" basis. Distinct from the
 * Second Strike Agent Level ruling; a player's per-use reading is shown but never saved.
 */
export async function openAgentCaseLevelRuling({ actor } = {}) {
  if (!actor?.isOwner || !game.user?.isGM) throw new Error('Only the GM may record the Closing the Case level ruling.');
  const selected = await foundry.applications.api.DialogV2.prompt({
    window: { title: `Closing the Case level ruling — ${actor.name}` }, position: { width: 560 }, rejectClose: false,
    content: `<p>Record the table's ruling for Closing the Case's undefined Level 14. The ruling applies to every use and suppresses the per-use player reading; Second Strike's Agent Level is separate.</p><label>Level basis <select name="value">${agentCaseLevelOptions.map(entry => option(entry.value, entry.label)).join('')}</select></label><label>Source and reason <input name="source" type="text" minlength="10" value="Table ruling: Closing the Case Level definition." required></label>`,
    ok: { label: 'Record ruling', callback: (_event, button) => {
      const form = button?.form ?? button, value = form?.elements?.value?.value, source = String(form?.elements?.source?.value ?? '').trim();
      return agentCaseLevelOptions.some(entry => entry.value === value) && source.length >= 10 ? { value, source } : false;
    } }
  });
  if (!selected || typeof selected !== 'object') return null;
  return recordVanguardRuling(actor, 'agentCaseLevel', selected.value, selected.source);
}

/** One owner-confirmed Tip of the Spear use for a recorded Shadowstrike hit. */
const selectedTarget = value => value && typeof value === 'object' && typeof value.uuid === 'string' ? value : null;
export async function openAgentShadowstrikeTip({ actor, sourceEventId } = {}) {
  if (!actor?.isOwner) throw new Error('Shadowstrike Tip grants are available to the Agent\'s owner.');
  const grant = Object.values(agentState(actor).shadowstrikeGrants ?? {}).find(record => record?.eventId === sourceEventId);
  if (!grant) throw new Error('Choose a recorded Shadowstrike hit grant.');
  const checked = checkVanguardTipGrant(AGENT_TIP_GRANT_KIND, actor, sourceEventId, 1);
  if (!checked.ok) throw new Error(checked.reason);
  const tokens = [...(globalThis.canvas?.tokens?.placeables ?? [])].filter(token => token?.actor?.uuid && token.actor.uuid !== actor.uuid && !token.document?.hidden && token.isVisible !== false);
  if (!tokens.length) throw new Error('Place or reveal an allied target token before claiming this Tip of the Spear.');
  const target = await foundry.applications.api.DialogV2.wait({
    window: { title: 'Shadowstrike: Tip of the Spear' }, position: { width: 560 }, rejectClose: false,
    content: `<p>Each Shadowstrike hit grants one Tip of the Spear. Choose its recipient; the recipient still chooses any required native die results.</p><label>Recipient <select name="target" required>${tokens.map(entry => option(entry.actor.uuid, entry.name ?? entry.actor.name)).join('')}</select></label>`,
    buttons: [{ action: 'claim', label: 'Confirm Tip use', default: true, callback: (_event, button) => {
      const uuid = button.form?.elements.target?.value, chosen = tokens.find(entry => entry.actor.uuid === uuid);
      return chosen ? { uuid: uuid, name: chosen.name ?? chosen.actor.name } : false;
    } }, { action: 'cancel', label: 'Cancel', callback: () => null }]
  });
  if (!selectedTarget(target)) return null;
  return useGrantedTip(actor, target, `agent-shadowstrike-${sourceEventId}`, { grantKind: AGENT_TIP_GRANT_KIND, sourceEventId, grantIndex: 1 });
}

/** Dialog descriptor that lists this Agent's live Shadowstrike hit grants. */
async function openShadowstrikeGrantList({ actor } = {}) {
  if (!actor?.isOwner) throw new Error('Shadowstrike Tip grants are available to the Agent\'s owner.');
  const grants = Object.values(agentState(actor).shadowstrikeGrants ?? {}).filter(grant => grant?.status === 'active');
  if (!grants.length) throw new Error('There is no live Shadowstrike hit grant to claim.');
  const grant = grants.length === 1 ? grants[0] : await foundry.applications.api.DialogV2.wait({
    window: { title: 'Shadowstrike: choose a hit grant' }, position: { width: 560 }, rejectClose: false,
    content: `<p>Each qualifying hit grants one Tip of the Spear.</p><label>Hit grant <select name="eventId" required>${grants.map(entry => option(entry.eventId, `${entry.targetUuid} — ${entry.eventId}`)).join('')}</select></label>`,
    buttons: [{ action: 'choose', label: 'Review grant', default: true, callback: (_event, button) => button.form?.elements.eventId?.value || null }, { action: 'cancel', label: 'Cancel', callback: () => null }]
  });
  const eventId = typeof grant === 'string' ? grant : grant?.eventId;
  return eventId ? openAgentShadowstrikeTip({ actor, sourceEventId: eventId }) : null;
}

export function registerAgentVanguardExtension() {
  registerVanguardExtension(id, {
    progressionContribution(c) {
      if (c.branchId !== id) return null;
      return { branchId: id, proficiencies: c.level >= 13 ? { tools: [{ key: 'ak5emechanismkit', minimum: 1 }] } : {},
        features: ['Strike from the Shadows', 'Secret Agent', ...(c.level >= 4 ? ['Surgical Strike'] : []), ...(c.level >= 10 ? ['Closing the Case'] : []), ...(c.level >= 13 ? ['Consummate Professional: Mechanism Kit proficiency and unlimited virtual access'] : []), ...(c.level >= 17 ? ['Smoke and Mirrors'] : [])] };
    },
    attackActionBonus(context) {
      if (context.branchId !== id) return 0;
      return agentAttackActionBonus(context.actor);
    },
    ownerControls(c) {
      if (c.branchId !== id) return [];
      trackAgentActor(c.actor);
      const controls = [
        { id: `${id}:quicklaunch`, label: 'Quicklaunch: draw a Thrown weapon', hint: 'After a Thrown Attack Roll, draw a different existing Thrown weapon as part of that Attack; records only that weapon\'s drawn state. No Item is created and no attack is made.', command: 'agentQuicklaunch',
          prepare: async x => { const thrown = agentThrownWeapons(x.actor), last = agentState(x.actor).quicklaunch?.lastAttack ?? null;
            const base = { weapons: thrown.map(item => ({ uuid: item.uuid, name: item.name, equipped: item.system?.equipped === true })), lastAttackItemUuid: last?.itemUuid ?? null, guidance: 'Choose an existing Thrown weapon to draw; the weapon used for the Thrown Attack Roll is listed separately.' };
            if (isSnapshot(x)) return base;
            if (!thrown.length) throw new Error('This Agent owns no existing Thrown weapon to draw. Add the weapon to the inventory first; Quicklaunch never creates one.');
            const options = thrown.map(item => option(item.uuid, `${item.name}${item.system?.equipped === true ? ' (already drawn)' : ''}`)).join('');
            return choice('Quicklaunch: draw a Thrown weapon', `<p>Draw a different Weapon with the Thrown property as part of the Thrown Attack. This changes only the chosen weapon's drawn state; it creates no Item and makes no attack.</p><label>Thrown weapon used for that Attack Roll <select name="attackItemUuid">${thrown.map(item => option(item.uuid, item.name)).join('')}</select></label><label>Thrown weapon to draw <select name="weaponUuid" required>${options}</select></label>`, f => ({ ...base, weaponUuid: f.elements.weaponUuid.value, attackItemUuid: f.elements.attackItemUuid.value || undefined })); } },
        { id: `${id}:shadowstrike`, label: 'Strike from the Shadows', hint: 'Quicklaunch: draw a different Thrown weapon. Shadowstrike: Invisible at Attack Action start grants one additional attack (shown by the Attack Action count) and a Tip of the Spear grant on each hit, even after Invisibility breaks.', command: 'agentShadowstrike',
          prepare: async x => isSnapshot(x) ? { invisibleAtActionStart: false, guidance: 'Choose whether Invisible at Attack Action start.' } : choice('Shadowstrike', '<p>Quicklaunch: draw a different Thrown weapon during an attack with a Thrown weapon. Shadowstrike: make one additional attack as part of the Attack Action; each hit offers Tip of the Spear with no action.</p><label><input type="checkbox" name="invisible"> I was Invisible when this Attack Action began</label>', f => ({ invisibleAtActionStart: f.elements.invisible.checked })) },
        { id: `${id}:expertise`, label: 'Secret Agent: Expertise', hint: 'Choose one proficient Skill.', command: 'agentExpertise',
          prepare: async x => { const options = Object.entries(x.actor.system.skills ?? {}).sort(([,a], [,b]) => (Number(b.value) === 1) - (Number(a.value) === 1)).map(([skillId, v]) => ({ skillId, proficient: Number(v.value) === 1 })); const base = { expertiseChoice: { count: 1, options }, priorSkillId: agentState(x.actor).expertiseSkill ?? null }; if (isSnapshot(x)) return base; return choice('Secret Agent Expertise', `<p>Choose one proficient skill (an unproficient skill is warned about and may be used anyway).</p><label>Skill <select name="skillId" required><option value="">Choose</option>${options.map(o => option(o.skillId, o.proficient ? o.skillId : `${o.skillId} (not proficient)`)).join('')}</select></label>`, f => ({ ...base, skillId: f.elements.skillId.value })); } },
        { id: `${id}:fade`, label: 'Secret Agent: Fade', hint: 'Bonus Action; Invisible until end of next Turn. Ends on attack or forced save.', command: 'agentFade',
          prepare: async x => { const base = { inDarkness: false, expiry: 'endOfNextTurn', guidance: 'Darkness costs no use; Proficiency Bonus uses per Long Rest. Choose turn expiry reading; manually end when forcing a save.' }; if (isSnapshot(x)) return base; return choice('Fade', `<p>Bonus Action. Invisible until the end of your next Turn; ends early on an Attack Roll or when you force a save. Use End Fade after you force a save. You have Proficiency Bonus uses per Long Rest; Darkness costs no use.</p><label><input type="checkbox" name="darkness"> In Darkness</label><label>Expiry tracking <select name="expiry">${option('endOfNextTurn', 'End of next turn (tracked)')}${option('manual', 'Confirm expiry manually')}</select></label>`, f => ({ ...base, inDarkness: f.elements.darkness.checked, expiry: f.elements.expiry.value })); } },
        { id: `${id}:endfade`, label: 'End Fade', hint: 'Use after forcing a saving throw or to end manually.', command: 'agentEndFade', prepare: async () => ({}) }
      ];
      if (c.level >= 4) controls.push({ id: `${id}:surgical`, label: 'Surgical Strike', hint: 'Pay it Forward once per Turn after a ranged Thrown hit: move half Speed. Second Strike: next melee attack against that creature, same target; choose Agent Level damage reading.', command: 'agentSurgical',
        prepare: async x => { const base = { targetUuid: x.targetUuid, benefit: 'payItForward', guidance: 'Choose benefit and Agent Level reading.' }; if (isSnapshot(x)) return base; return choice('Surgical Strike', `<p>Pay it Forward: move up to half Speed once per Turn after a ranged Thrown weapon hit. Second Strike: add the chosen Agent Level to the next melee attack against that creature this Turn.</p><label>Benefit <select name="benefit">${option('payItForward','Pay it Forward')}${option('secondStrike','Second Strike')}</select></label>${targetField(false)}${levelField(x.actor)}`, f => ({ ...base, benefit: f.elements.benefit.value, targetUuid: f.elements.targetUuid.value, ...levelRead(f) })); } });
      if (c.level >= 10) controls.push({ id: `${id}:case`, label: 'Closing the Case', hint: 'Bonus Action; choose a visible creature within 30 feet after Shadowstrike. Pick the per-use Vanguard/total-character Level reading.', command: 'agentCase',
        prepare: async x => { const vanguard = vanguardLevel(x.actor) ?? x.level ?? 1, character = Math.min(20, Number(x.actor.system?.details?.level) || vanguard || 0);
          const ruled = agentCaseLevelRuling(x.actor), diceFor = basis => (basis === 'character' ? character : vanguard) >= 14 ? 2 : 1;
          const make = (targetUuid, extra = {}) => { const count = agentState(x.actor).hits.find(hit => hit.uuid === targetUuid)?.count ?? 0; const basis = extra.caseLevel ?? ruled ?? 'vanguard'; return { targetUuid, qualifyingHitCount: count, levelBasis: basis, level: basis === 'character' ? character : vanguard, damageFormula: `${count * diceFor(basis)}d8`, damageFormulas: { vanguard: `${count * diceFor('vanguard')}d8`, character: `${count * diceFor('character')}d8` }, readings: agentCaseLevelOptions.map(entry => entry.value), levelOptions: agentCaseLevelOptions, guidance: 'Damage is 1d8 per qualifying hit, or 2d8 at Vanguard level 14 or higher under the selected per-use level reading; Shadowstrike required this Turn; count qualifying hits against the visible target within 30 feet.', ...extra }; };
          if (isSnapshot(x)) return make(x.targetUuid, { targetVisible: x.targetVisible, targetDistanceFeet: x.targetDistanceFeet, reviewedDR: x.reviewedDR, damageProperties: x.damageProperties, caseLevel: x.caseLevel });
          const levelFields = ruled ? `<p>A recorded GM ruling defines the Closing the Case Level basis (${esc(agentCaseLevelOptions.find(entry => entry.value === ruled)?.label ?? ruled)}); it applies automatically.</p>`
            : `<fieldset><legend>Level 14 reading for this use</legend><label><input type="radio" name="caseLevel" value="vanguard" checked> Vanguard class level (${vanguard}): ${make(x.targetUuid).damageFormulas.vanguard} per this target's hits</label><label><input type="radio" name="caseLevel" value="character"> Total character level (${character}): ${make(x.targetUuid).damageFormulas.character}</label></fieldset>`;
          return choice('Closing the Case', `<p>Choose a creature you can see within 30 feet after Shadowstrike this Turn. Damage is based on qualifying hits against that creature and is Piercing. Your reading is public and saved for this use only, not as a ruling.</p>${targetField()}<label><input type="checkbox" name="visible"> Target is visible</label><label>Distance in feet <input type="number" name="distance" min="0" required></label>${levelFields}${defenseFields}`, f => make(f.elements.targetUuid.value, { targetVisible: f.elements.visible.checked, targetDistanceFeet: Number(f.elements.distance.value), caseLevel: f.elements.caseLevel?.value || undefined, ...defenseRead(f) })); } });
      if (c.level >= 13) controls.push({ id: `${id}:professional`, label: 'Consummate Professional', hint: 'Mechanism Kit proficiency; always considered to have unlimited virtual charges.', command: 'agentProfessional', prepare: async () => ({ guidance: 'Mechanism Kit proficiency and unlimited virtual access.' }) });
      controls.push({ id: `${id}:tip`, label: 'Shadowstrike: Tip of the Spear', hint: 'Claim one Tip of the Spear for each recorded Shadowstrike hit (owner-confirmed; the recipient chooses the die).', kind: 'dialog', open: openShadowstrikeGrantList });
      if (game.user?.isGM) controls.push({ id: `${id}:ruling`, label: 'Agent Level ruling (GM)', hint: 'Record the table ruling for the undefined Agent Level; it supersedes the per-use player choice.', kind: 'dialog', open: openAgentLevelRuling });
      if (game.user?.isGM) controls.push({ id: `${id}:case-ruling`, label: 'Closing the Case level ruling (GM)', hint: 'Record the table ruling for Closing the Case\'s undefined Level 14 basis; it supersedes the per-use reading and is separate from Agent Level.', kind: 'dialog', open: openAgentCaseLevelRuling });
      controls.push({ id: `${id}:smoke`, label: 'Smoke and Mirrors', hint: 'Level 17: 10 foot magical Darkness sphere; Short Rest.', command: 'agentSmoke',
        prepare: async x => { const base = { timing: 'turn', guidance: '10 foot sphere centered on self; see through it. Choose during your Turn or Reaction timing. Recover on Short Rest; kill reducing a creature to 0 HP grants a free use. A native sphere is placed when your token is on a Scene; otherwise an awaiting-placement use is recorded.' }; if (isSnapshot(x)) return base; return choice('Smoke and Mirrors', `<p>Create a 10-foot sphere of magical Darkness centered on yourself until the start of your next Turn; you can see through it. Foundry places the native sphere from your token when possible; otherwise the use records an awaiting-placement sphere. Recovers after a Short Rest; reducing a creature to 0 HP can allow a free use.</p><label>Timing <select name="timing">${option('turn','During your Turn, no action')}${option('reaction','Reaction')}</select></label><label><input type="checkbox" name="kill" ${agentState(x.actor).smoke.freeKillUseAvailable ? 'checked' : ''}> Use an available kill exemption</label>`, f => ({ ...base, timing: f.elements.timing.value, useKillExemption: f.elements.kill.checked })); } });
      controls.push({ id: `${id}:smoke-place`, label: 'Smoke and Mirrors: place sphere', hint: 'Place the native 10-foot sphere for a Smoke use recorded while no token existed.', command: 'agentSmokePlace', prepare: async x => isSnapshot(x) ? { guidance: 'Place the pending Smoke sphere from your token.' } : choice('Smoke and Mirrors: place sphere', '<p>Place the native 10-foot sphere for the Smoke use that could not locate a source token when it was confirmed. The source use is not spent again.</p>', () => ({})) });
      return controls.map(control => ({ kind: 'use', ...control }));
    }
  });
}
