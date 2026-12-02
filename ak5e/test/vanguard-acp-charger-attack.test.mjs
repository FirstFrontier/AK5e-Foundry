/**
 * ACP-Charger ATTACK suite (work package vanguard-acp-charger, post-candidate attack pass).
 *
 * Written from SPEC-vanguard-acp.md WP vanguard-acp-charger (193-265: frozen interfaces, AC table C01..C15,
 * §3.1 invariant G, §3.2 state/strict-input/damage, §3.3 P-G, §3.4 harness H/A) plus the parent rulings in
 * BRIEF-vanguard-acp-charger-IMPL §4 (C04 freshness = the Charger's own damage; C10 per-application;
 * C14 fractional half uses the rounding reading) and the source text:
 *   C3:8300-8308 (Gathering Momentum/Couch/Momentous Strike), C3:8334/8339/8341 (Mark/Push/Unbalancing),
 *   C3:8355 (Deathblow "when you HIT ... ignores Resistances"), C3:8357-8367 (Renewing Momentum/Geirskögul),
 *   C3:7994-8007 (Tip of the Spear), C1:207-212 (DR before resistance, "cannot reduce ... less than 1"; Martial DC),
 *   C4:174-175 (weapon Couch Property).
 * Expectations are derived from the spec/source/rulings, NOT from the candidate's behaviour. The frozen ACP
 * suite's cases (89 tests) are not duplicated: this pass attacks the seams the frozen pass left open —
 * native hook order vs the authored message, consumption/arming boundaries, Apply validators under forged
 * evidence, Deathblow/DR/immunity arithmetic, Mark/Kill/Tip attribution and undo, Geirskögul DC/basis/rounding,
 * crash gating, and the registered-reading/GM-ruling seam. Every import stays inside assertions so a missing
 * interface fails a behaviour test rather than the loader.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";

const BRANCH = "subclass-vanguard-charger";
const MOMENTUM = "momentum";

async function chargerModules() {
  try {
    const [features, sheet] = await Promise.all([
      import("../scripts/charger-features.mjs"),
      import("../scripts/charger-sheet.mjs")
    ]);
    return { features, sheet };
  } catch (loadError) { return { loadError }; }
}

/* Parent-authorized harness (same reclassification class as VSC F13/ATK16): the elected-GM
 * reservation path needs a shared World document + socket relay. Assertions unchanged.
 * Guard lives on the game object (fresh per test via beforeEach) so every test reinstalls. */
function ensureVscRelay(tag) {
  if (globalThis.game?.__vscRelay) return;
  const world = { documentName: "World", uuid: `World.vsc-${tag}`, flags: { ak5e: {} },
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) {
        const segs = path.split("."); let target = this;
        for (let i = 0; i < segs.length - 1; i++) target = (target[segs[i]] ??= {});
        const last = segs[segs.length - 1];
        if (last.startsWith("-=")) delete target[last.slice(2)]; else target[last] = structuredClone(value);
      }
      return this;
    } };
  const listeners = new Map();
  const gm = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  game.users.activeGM = gm;
  game.world = world;
  game.socket = { on(event, listener) { listeners.set(event, listener); },
    async emit(event, request, reply) {
      const user = game.user; game.user = gm;
      try { await listeners.get(event)?.(request, reply); }
      finally { game.user = user; }
    } };
  const realFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => uuid === world.uuid ? world : realFromUuid(uuid);
  globalThis.game.__vscRelay = true;
}
async function registered() {
  ensureVscRelay("acp-atk");
  const loaded = await chargerModules();
  assert.ok(!loaded.loadError, `Charger modules must load (charger-features.mjs, charger-sheet.mjs): ${loaded.loadError?.message}`);
  const { features, sheet } = loaded;
  assert.equal(typeof features.registerChargerFeatureHooks, "function", "charger-features exports registerChargerFeatureHooks");
  features.registerChargerFeatureHooks();
  if (typeof sheet.registerChargerVanguardExtension === "function") sheet.registerChargerVanguardExtension();
  return features;
}

const uses = async () => (await import("../scripts/vanguard-uses.mjs")).vanguardUses;
const pools = async () => import("../scripts/resource-pools.mjs");
const undoGate = async () => import("../scripts/play-undo.mjs");
const trigger = async () => import("../scripts/trigger-events.mjs");

function chargerActor(level = 1, { player = true, martialAbility = "str", name = "Charger" } = {}) {
  const classItem = createTestItem({ name: "Vanguard", type: "class", system: { levels: level, identifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: "class-vanguard" } } });
  const branch = createTestItem({ name: "Charger", type: "subclass", system: { classIdentifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: BRANCH } } });
  const actor = createTestActor({ name, items: [classItem, branch],
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 } } },
    flags: { ak5e: { vanguard: { enabled: true, martialDCAbility: martialAbility } } } });
  actor.isOwner = true;
  game.user = { id: player ? "charger-player" : "gm", name: player ? "Player" : "GM", isGM: !player, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  return actor;
}

function creature(name, hp = 20, { owner = false } = {}) {
  const actor = createTestActor({ name, system: { attributes: { hp: { value: hp, max: hp, temp: 0 }, movement: { walk: 30 } } } });
  actor.isOwner = owner;
  return actor;
}

let activitySeq = 0;
function weaponActivity(actor, { actionType = "mwak", name = "Greatsword", itemType = null } = {}) {
  const item = createTestItem({ name, type: itemType ?? "weapon", system: { actionType, properties: new Set() } }, actor);
  actor.items.set(item.id, item);
  const id = `atk-${++activitySeq}`;
  const activity = { id, uuid: `Activity.${id}`, type: "attack", actionType, actor, item, name: "Attack", rollAttack() {}, rollDamage() {} };
  globalThis._ak5eTestDocs?.set(activity.uuid, activity);
  return activity;
}

function combatWith(...actors) {
  const combat = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = combat;
  return combat;
}

const attackConfig = (activity, { parts = ["1d20", "4"], targetUuid = null } = {}) =>
  ({ subject: activity, rolls: [{ parts: [...parts], options: {} }], ...(targetUuid ? { ak5eTargetUuid: targetUuid } : {}) });
const damageRoll = (activity, { parts = ["1d8", "3"], marker = null } = {}) => {
  const flags = marker ? { ak5e: { chargerNative: marker } } : {};
  return { config: { subject: activity, rolls: [{ parts: [...parts], options: {} }], flags: structuredClone(flags) },
    message: { data: { flags: structuredClone(flags) } } };
};
const strikeMarker = (actor, strikeId, activity, target, stage = "damage") => ({ actorUuid: actor.uuid, useId: strikeId, stage,
  activityUuid: activity.uuid, targetUuid: target.uuid });
const fireAttack = async config => { await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} }); return config; };
const fireDamage = async ({ config, message }) => { await globalThis.Hooks.callAll("dnd5e.preRollDamageV2", config, {}, message); return config; };
const firePostBuild = async (config, rollConfig) => { await globalThis.Hooks.callAll("dnd5e.postBuildAttackRollConfig", config, rollConfig); return rollConfig; };

/** Author a persisted native-shaped ChatMessage the way the client does after a confirmed dialog, then deliver
 *  the registered createChatMessage hook and flush the task queue the async consumer runs in. */
async function authorMessage({ actor, flags, content, rolls, userId = "charger-player" }) {
  const message = await ChatMessage.implementation.create({ content, speaker: { actor: actor.id }, flags: structuredClone(flags ?? {}) });
  message.documentName = "ChatMessage";
  if (rolls) message.rolls = structuredClone(rolls);
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await Hooks.callAll("createChatMessage", message, {}, userId);
  await new Promise(resolve => setTimeout(resolve, 0));
  return message;
}

const addedParts = (before, after) => {
  const counts = new Map();
  for (const part of before) counts.set(part, (counts.get(part) ?? 0) + 1);
  const added = [];
  for (const part of after) {
    const left = counts.get(part) ?? 0;
    if (left > 0) counts.set(part, left - 1); else added.push(part);
  }
  return added;
};
const addedDice = added => added.filter(part => /^\s*\d+d\d+\s*$/.test(String(part))).map(part => String(part).trim());
const bonusSum = added => added.filter(part => /^\s*\+?\d+\s*$/.test(String(part))).reduce((sum, part) => sum + Number(String(part).trim()), 0);
const addedBonus = added => added.every(part => /^\s*\+?\d+\s*$/.test(String(part)))
  ? added.reduce((sum, part) => sum + Number(String(part).trim()), 0) : NaN;

/** Realistic native applyDamage: immunity zeroes, resistance halves unless options.ignore.resistance,
 *  vulnerability doubles, temporary HP absorbs first. AK5e DR is the module's job, so the mock never applies it. */
function attachNativeApply(target, { resist = [], immune = [], vulnerable = [] } = {}) {
  target.system.attributes.traits = { resistances: [...resist], immunities: [...immune], vulnerabilities: [...vulnerable] };
  target.damageCalls = [];
  target.applyDamage = async (damages, options = {}) => {
    target.damageCalls.push({ damages: structuredClone(damages ?? null), options: structuredClone(options ?? {}) });
    assert.ok(Array.isArray(damages) && damages.length > 0, `native applyDamage received no typed damage: ${JSON.stringify(damages)}`);
    for (const entry of damages) {
      assert.equal(typeof entry.value, "number", "native damage entries need a numeric value");
      assert.ok(["slashing", "piercing", "bludgeoning"].includes(entry.type), `native damage entry lost its type: ${JSON.stringify(entry)}`);
      assert.ok(entry.properties instanceof Set, "native damage entries carry properties:Set");
      const hpState = target.system.attributes.hp;
      let amount = Number(entry.value);
      if (immune.includes(entry.type)) amount = 0;
      else {
        if (resist.includes(entry.type) && options?.ignore?.resistance !== true) amount = amount / 2;
        if (vulnerable.includes(entry.type)) amount = amount * 2;
      }
      const tempUsed = Math.min(Number(hpState.temp ?? 0), amount);
      hpState.temp = Number(hpState.temp ?? 0) - tempUsed;
      hpState.value = Math.max(0, Number(hpState.value) - (amount - tempUsed));
    }
    return target;
  };
  globalThis._ak5eTestDocs?.set(target.uuid, target);
  return target;
}

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());
test.beforeEach(async () => { ensureVscRelay("acp-atk"); await registered(); });

/** Package-local DialogV2 harness with native semantics: `wait` resolves `callback() ?? button.action`, and a
 *  dialog that is CLOSED (no button at all) resolves nullish. `answers` queues one plan per dialog opened:
 *  { click } picks a button by action, { cancel } picks the Cancel button, and no queued plan means the dialog
 *  was closed. `values` fills form controls. */
function installDialogV2(answers = [], { primaryOnly = false } = {}) {
  const calls = [];
  const queue = [...answers];
  globalThis.foundry = globalThis.foundry ?? {};
  globalThis.foundry.applications = { api: { DialogV2: {
    wait: async (options = {}) => {
      calls.push(options);
      const plan = queue.shift();
      const buttons = options.buttons ?? [];
      if (!plan) return null; // closed: DialogV2.wait resolves nullish
      const form = { elements: new Proxy({}, { get: (_t, key) => ({ value: plan?.values?.[key] ?? "", checked: plan?.values?.[key] === true,
        selectedOptions: [] }) }) };
      const target = plan.cancel ? (buttons.find(b => b.action === "cancel" || /cancel/i.test(String(b.label ?? ""))) ?? buttons.at(-1))
        : primaryOnly ? buttons[0] : (buttons.find(b => b.action === (plan.click ?? "continue")) ?? buttons[0]);
      if (!target) return null;
      const result = target.callback ? target.callback(undefined, { ...target, form }) : undefined;
      return result ?? target.action ?? null;
    } } } };
  return { calls, queue };
}

/* Public-command runners that resolve warning-override and per-use reading rounds the way the client does. */
const rulingOf = async (actor, key) => (await import("../scripts/vanguard-rules.mjs")).vanguardState(actor)?.rulings?.[key] ?? null;
async function run(actor, command, data = {}, operationId) {
  const vanguardUses = await uses();
  const gate = await undoGate();
  try { return await vanguardUses.command(actor, command, { confirmed: true, ...data }, operationId); }
  catch (error) {
    if (!gate.isPlayWarnings(error)) throw error;
    return vanguardUses.command(actor, command, { confirmed: true, ...data, overrides: error.warnings.map(w => w.id) }, operationId);
  }
}
async function runResilient(actor, command, data = {}, operationId, { readingValue } = {}) {
  const vanguardUses = await uses();
  const gate = await undoGate();
  let extra = {};
  for (let attempt = 0; attempt < 6; attempt++) {
    try { return await vanguardUses.command(actor, command, { confirmed: true, ...data, ...extra }, operationId); }
    catch (error) {
      if (gate.isPlayWarnings(error)) { extra = { ...extra, overrides: error.warnings.map(w => w.id) }; continue; }
      if (gate.isPlayReading(error)) {
        const value = readingValue ?? error.options?.[0]?.value;
        extra = { ...extra, readings: { ...(extra.readings ?? {}), [error.key]: value } };
        continue;
      }
      throw error;
    }
  }
  throw new Error(`runResilient: ${command} never resolved`);
}
const settle = async () => new Promise(resolve => setTimeout(resolve, 0));
const noRuntimeFault = (error, label) => assert.ok(!(error instanceof TypeError), `${label} must not raise a runtime TypeError: ${error?.message}`);

/* ------------------------------------------------------------- shared evidence builders */

/** A Momentous Strike whose native damage roll is persisted as an authored chat message (C07/C08 evidence). */
async function strikeWithDamage({ level = 14, spend = 6, tag, hp = 60, actionType = "mwak", targetOwner = true } = {}) {
  const vanguardUses = await uses();
  const poolsMod = await pools();
  const actor = chargerActor(level);
  const combat = combatWith(actor);
  const foe = creature(`${tag} foe`, hp, { owner: targetOwner });
  const weapon = weaponActivity(actor, { actionType, name: "Greatsword" });
  await poolsMod.setPool(actor, MOMENTUM, spend);
  await run(actor, "chargerMomentousStrike", { activityUuid: weapon.uuid, targetUuid: foe.uuid }, `strike-${tag}`);
  const roll = damageRoll(weapon, { parts: ["2d6", "3"], marker: strikeMarker(actor, `strike-${tag}`, weapon, foe) });
  await fireDamage(roll);
  const total = 20;
  await authorMessage({ actor, flags: roll.config.flags, content: `native damage ${total}`, rolls: [{ total, parts: [...roll.config.rolls[0].parts] }] });
  const damage = vanguardUses.state(actor).undo.find(entry => entry.command === "chargerStrikeDamage" && entry.parentUseId === `strike-${tag}`);
  return { actor, foe, weapon, combat, roll, strikeId: `strike-${tag}`, damage, total };
}

/** A Geirskögul use whose triggering Strike has persisted native damage evidence (C13/C14 basis). */
async function geirOnly(tag, { level = 17, spend = 5, rolled = 40 } = {}) {
  const vanguardUses = await uses();
  const poolsMod = await pools();
  const actor = chargerActor(level);
  const combat = combatWith(actor);
  const foe = creature(`${tag} pushed`, 60, { owner: true });
  const weapon = weaponActivity(actor, { actionType: "mwak" });
  await poolsMod.setPool(actor, MOMENTUM, spend);
  await run(actor, "chargerMomentousStrike", {}, `strike-${tag}`);
  // The triggering Strike's own native damage roll, persisted as an authored message (total = `rolled`).
  const roll = damageRoll(weapon, { parts: ["2d6", "3"], marker: strikeMarker(actor, `strike-${tag}`, weapon, foe) });
  await fireDamage(roll);
  await authorMessage({ actor, flags: roll.config.flags, content: `native damage ${rolled}`,
    rolls: [{ total: rolled, parts: [...roll.config.rolls[0].parts] }] });
  await run(actor, "chargerGeirskogul", { strikeId: `strike-${tag}`, targetUuid: foe.uuid, targetName: foe.name }, `geir-${tag}`);
  const geir = vanguardUses.receipt(actor, `geir-${tag}`);
  assert.ok(geir, `the Geirskögul use recorded a receipt (${tag})`);
  assert.equal(geir.result?.damageTotal, rolled, `the Strike's persisted native damage (${rolled}) is the crash basis evidence`);
  return { actor, foe, combat, geir, weapon };
}

async function armedGeir(tag, { level = 17, spend = 5, rolled = 40, dealt = null, ally = false } = {}) {
  const vanguardUses = await uses();
  const { actor, foe, combat, geir } = await geirOnly(tag, { level, spend, rolled });
  const other = ally ? creature(`${tag} ally`, 60, { owner: true }) : creature(`${tag} wall`, 60, { owner: true });
  const data = { geirskogulId: geir.id, kind: "creature", ally, otherUuid: other.uuid, otherName: other.name,
    ...(dealt === null ? {} : { dealtDamage: dealt }) };
  await runResilient(actor, "chargerGeirskogulCollision", data, `coll-${tag}`, { readingValue: dealt === null ? "rolled" : "dealt" });
  const collision = vanguardUses.receipt(actor, `coll-${tag}`);
  assert.ok(collision, `the collision step recorded a use (${tag})`);
  return { actor, foe, other, combat, geir, collision };
}

/* ------------------------------------------------------------- §3.4 A: native bridge and arming seams */

test("ACP-ATK-C05 the exported attack hooks add the Couch bonus exactly once per attack roll, whichever order the host fires them in", async t => {
  await registered();
  const poolsMod = await pools();

  await t.test("preRoll then a rebuilt roll config (dnd5e.postBuildAttackRollConfig) does not add the bonus twice", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak" });
    await poolsMod.setPool(actor, MOMENTUM, 2);
    await run(actor, "chargerCouch", {}, "atkc05-couch");
    await (await trigger()).emitAk5eEvent("turnStart", { eventId: "atkc05-turn", actorUuid: actor.uuid, combatantId: "c0", skipped: false,
      combatUuid: combat.uuid, round: 2, turn: 0 });
    const config = attackConfig(melee);
    await fireAttack(config);
    const afterPreRoll = [...config.rolls[0].parts];
    const firstAdded = addedBonus(addedParts(["1d20", "4"], afterPreRoll));
    assert.equal(firstAdded, 2, "control: the armed first melee attack takes the +2 pre-gain snapshot (C3:8306, R5)");
    // The host rebuilds the roll config (dialog option change/re-open) after the synchronous preRoll hook.
    await firePostBuild(config, config.rolls[0]);
    const rebuilt = addedBonus(addedParts(["1d20", "4"], config.rolls[0].parts));
    assert.ok(!Number.isFinite(firstAdded) || rebuilt === firstAdded,
      `C05: rebuilding the roll config for the SAME attack must not add the Couch bonus again — one attack roll carries one +${firstAdded} (got +${rebuilt}; parts ${JSON.stringify(config.rolls[0].parts)})`);
  });

  await t.test("postBuild before preRoll then a second postBuild still yields one bonus", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak", name: "Second weapon" });
    await poolsMod.setPool(actor, MOMENTUM, 3);
    await run(actor, "chargerCouch", {}, "atkc05-couch-b");
    await (await trigger()).emitAk5eEvent("turnStart", { eventId: "atkc05-turn-b", actorUuid: actor.uuid, combatantId: "c0", skipped: false,
      combatUuid: combat.uuid, round: 2, turn: 0 });
    const config = attackConfig(melee);
    await firePostBuild(config, config.rolls[0]);   // host builds the config first
    await fireAttack(config);                        // then the synchronous preRoll hook
    await firePostBuild(config, config.rolls[0]);   // then a rebuild
    const added = addedParts(["1d20", "4"], config.rolls[0].parts);
    assert.equal(bonusSum(added), 3, `C05: exactly one +3 across the whole hook sequence (added ${JSON.stringify(added)})`);
  });
});

test("ACP-ATK-C06 a Momentous Strike whose encounter ended cannot arm a later encounter's native roll (C3:8301/8308, §3.1 encounter window)", async () => {
  const poolsMod = await pools();
  await registered();
  const actor = chargerActor(14);
  const combat = combatWith(actor);
  const foe = creature("Encounter one", 60);
  const weapon = weaponActivity(actor, { actionType: "mwak" });
  await poolsMod.setPool(actor, MOMENTUM, 4);
  await run(actor, "chargerMomentousStrike", { activityUuid: weapon.uuid, targetUuid: foe.uuid }, "atkc06-strike");
  assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0, "the Strike spent all four Momentum");
  // The Charger never rolled that attack; Combat ends (Momentum lost, charge state cleared) and a NEW encounter starts.
  await (await trigger()).emitAk5eEvent("combatEnd", { eventId: `combatEnd:${combat.uuid}`, combatUuid: combat.uuid, actorUuids: [actor.uuid] });
  assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0, "leaving Combat clears accumulated Momentum (C3:8301)");
  const gate = await undoGate();
  game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  await game.settings.set("ak5e", "encounterEpoch", gate.currentEpoch() + 1); // a new encounter window opens
  game.user = { id: "charger-player", name: "Player", isGM: false, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  const second = combatWith(actor);
  await poolsMod.setPool(actor, MOMENTUM, 1);
  // The same activity and the same creature are attacked again in the NEW encounter.
  const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "atkc06-strike", weapon, foe) });
  const before = [...roll.config.rolls[0].parts];
  await fireDamage(roll);
  const added = addedDice(addedParts(before, roll.config.rolls[0].parts));
  assert.deepEqual(added, [],
    `C06/§3.1: a Strike spent in a Combat the Charger is no longer involved in is locked, spent evidence and must not add its dice to a later Combat's attack (added ${JSON.stringify(added)}; C3:8301 loses all Momentum on leaving Combat, and the receipt stores result.turnKey precisely to bound this claim)`);
});

test("ACP-ATK-C05 a Couch taken in an earlier encounter cannot arm the first melee attack of a later encounter (§3.1 locked receipts, C3:8306)", async () => {
  const vanguardUses = await uses();
  const poolsMod = await pools();
  const gate = await undoGate();
  await registered();
  const actor = chargerActor(1);
  const combat = combatWith(actor);
  const foe = creature("Old encounter foe", 60);
  const weapon = weaponActivity(actor, { actionType: "mwak" });
  await poolsMod.setPool(actor, MOMENTUM, 2);
  await run(actor, "chargerCouch", {}, "atkc05-old-couch");
  assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 3, "Couch added its point in the old encounter");
  // That encounter ends before the Charger's next Turn arrives.
  await (await trigger()).emitAk5eEvent("combatEnd", { eventId: `combatEnd:${combat.uuid}`, combatUuid: combat.uuid, actorUuids: [actor.uuid] });
  game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  await game.settings.set("ak5e", "encounterEpoch", gate.currentEpoch() + 1);
  game.user = { id: "charger-player", name: "Player", isGM: false, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  const newCombat = combatWith(actor);
  await poolsMod.setPool(actor, MOMENTUM, 0);
  await (await trigger()).emitAk5eEvent("turnStart", { eventId: "atkc05-new-turn", actorUuid: actor.uuid, combatantId: "c0", skipped: false,
    combatUuid: newCombat.uuid, round: 1, turn: 0 });
  const config = attackConfig(weapon);
  await fireAttack(config);
  const added = addedBonus(addedParts(["1d20", "4"], config.rolls[0].parts));
  assert.equal(added, 0,
    `C05/§3.1: the prior encounter's Couch is a locked receipt and its Speed window ended with that Combat; arming it here hands out a +${added} attack bonus from a closed encounter (arm state ${JSON.stringify((actor.flags.ak5e?.charger ?? {}).couchArmed)})`);
  assert.equal((vanguardUses.state(actor).undo ?? []).filter(entry => entry.command === "chargerCouchSpent").length, 0, "no Couch consumption is recorded for the new encounter");
});

test("ACP-ATK-C03 an intervening attack that did not hit (or a ranged hit) must not leave the movement witness usable by a later attack", async t => {
  const features = await registered();
  const poolsMod = await pools();

  await t.test("a missed attack consumes the Charge: the next attack was not immediately preceded by the movement", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    const foe = creature("Missed then hit", 60);
    await poolsMod.setPool(actor, MOMENTUM, 0);
    await features.recordChargerMovement(actor, { feet: 20, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "atkc03-move-miss" });
    // The adapter emits `attack` for every attack roll and `hit` only for targets that were hit (trigger-events:259-261).
    await (await trigger()).emitAk5eEvent("attack", { eventId: "attack:atkc03-miss", attackId: "atkc03-miss", actorUuid: actor.uuid,
      targetUuids: [foe.uuid], targets: [{ uuid: foe.uuid, name: foe.name, ac: 20, hit: false }], combatUuid: combat.uuid, round: 1, turn: 0 });
    const second = weaponActivity(actor, { actionType: "mwak", name: "Second swing" });
    await (await trigger()).emitAk5eEvent("hit", { eventId: "hit:atkc03-second", attackId: "atkc03-second", actorUuid: actor.uuid,
      activityUuid: second.uuid, targetUuid: foe.uuid, targetUuids: [foe.uuid], targets: [{ uuid: foe.uuid, name: foe.name, ac: 12, hit: true }],
      combatUuid: combat.uuid, round: 1, turn: 0 });
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0,
      "C3:8303 requires 15 feet of straight movement IMMEDIATELY BEFORE making the Attack; after the source's own attack the witness is stale (C03: a used/stale witness never silently awards a later attack)");
  });

  await t.test("an intervening ranged hit does not leave the witness for the later melee attack either", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    const foe = creature("Ranged then melee", 60);
    await poolsMod.setPool(actor, MOMENTUM, 0);
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "atkc03-move-ranged-intervening" });
    const bow = weaponActivity(actor, { actionType: "rwak", name: "Longbow" });
    await (await trigger()).emitAk5eEvent("hit", { eventId: "hit:atkc03-ranged-int", attackId: "atkc03-ranged-int", actorUuid: actor.uuid,
      activityUuid: bow.uuid, targetUuid: foe.uuid, targetUuids: [foe.uuid], targets: [{ uuid: foe.uuid, name: foe.name, ac: 12, hit: true }],
      combatUuid: combat.uuid, round: 1, turn: 0 });
    const spear = weaponActivity(actor, { actionType: "mwak", name: "Spear" });
    await (await trigger()).emitAk5eEvent("hit", { eventId: "hit:atkc03-melee-after", attackId: "atkc03-melee-after", actorUuid: actor.uuid,
      activityUuid: spear.uuid, targetUuid: foe.uuid, targetUuids: [foe.uuid], targets: [{ uuid: foe.uuid, name: foe.name, ac: 12, hit: true }],
      combatUuid: combat.uuid, round: 1, turn: 0 });
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0,
      "the spec's own movement proof requires distinguishing an intervening ranged attack; the melee hit that followed the shot was not immediately preceded by the Charge");
  });
});

test("ACP-ATK-C03 the movement witness refuses an identity that resolves to no creature (strict identity input, §3.2/C01)", async () => {
  const features = await registered();
  const vanguardUses = await uses();
  const gate = await undoGate();
  const actor = chargerActor(1);
  combatWith(actor);
  const before = JSON.stringify(actor.flags.ak5e ?? {});
  const ledger = vanguardUses.state(actor).undo.length;
  for (const bad of ["not-a-uuid", "Actor", "Token.scene-abc-does-not-exist", `Actor.${"0".repeat(16)}`]) {
    let error = null;
    try { await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: bad, confirmed: true,
      eventId: `atkc03-badid-${bad.length}` }); }
    catch (caught) { error = caught; }
    assert.ok(error instanceof Error, `C03: attesting movement toward ${JSON.stringify(bad)} (which names no Creature) must fail technically, not record a witness`);
    assert.ok(!gate.isPlayWarnings(error), `an unresolvable identity is a technical failure, not an overridable prerequisite warning: ${error?.message}`);
    assert.ok(!(error instanceof TypeError), `no runtime TypeError for ${bad}: ${error?.message}`);
  }
  assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "rejected identities change no flags");
  assert.equal(vanguardUses.state(actor).undo.length, ledger, "and create no use receipt");
});

test("ACP-ATK-C05/06/13 registered Charger readings are not resolved through the GM ruling API, so a recorded ruling is silently inert (§3.2 rulings, WP readings paragraph)", async t => {
  const { recordVanguardRuling } = await import("../scripts/vanguard-uses.mjs");
  const vanguardUses = await uses();
  const poolsMod = await pools();
  await registered();

  await t.test("chargerCouchSnapshot: the ruled afterGain must change the snapshot the first melee attack receives", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    await poolsMod.setPool(actor, MOMENTUM, 2);
    game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await recordVanguardRuling(actor, "chargerCouchSnapshot", "afterGain", "Table ruling: snapshot after Couch's own gain");
    game.user = { id: "charger-player", name: "Player", isGM: false, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await run(actor, "chargerCouch", {}, "atkc05-ruled-couch");
    const rec = vanguardUses.receipt(actor, "atkc05-ruled-couch");
    assert.equal((await rulingOf(actor, "chargerCouchSnapshot"))?.value, "afterGain",
      "setup: the GM ruling is recorded on the Actor through the existing ruling API");
    assert.equal(rec.readingSource, "ruling", "C05/R5: a recorded GM ruling must be the value the use applies and must be labelled as a ruling on the public card");
    assert.equal(rec.result?.bonus, 3, `the ruled afterGain snapshot is the post-gain Momentum (3), got ${JSON.stringify(rec.result)}`);
    await (await trigger()).emitAk5eEvent("turnStart", { eventId: "atkc05-ruled-turn", actorUuid: actor.uuid, combatantId: "c0", skipped: false,
      combatUuid: combat.uuid, round: 2, turn: 0 });
    const melee = weaponActivity(actor, { actionType: "mwak" });
    const config = attackConfig(melee);
    await fireAttack(config);
    assert.equal(addedBonus(addedParts(["1d20", "4"], config.rolls[0].parts)), 3, "the first melee attack receives the ruled bonus");
  });

  await t.test("chargerMomentumOnMiss: the ruled refundMiss reading must be the reading the Strike records publicly", async () => {
    const actor = chargerActor(14);
    combatWith(actor);
    await poolsMod.setPool(actor, MOMENTUM, 4);
    game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await recordVanguardRuling(actor, "chargerMomentumOnMiss", "refundMiss", "Table ruling: a confirmed miss refunds the spend once");
    game.user = { id: "charger-player", name: "Player", isGM: false, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await run(actor, "chargerMomentousStrike", {}, "atkc06-ruled-strike");
    const rec = vanguardUses.receipt(actor, "atkc06-ruled-strike");
    assert.equal((await rulingOf(actor, "chargerMomentumOnMiss"))?.value, "refundMiss", "setup: the miss-spend ruling is recorded");
    assert.equal(rec.readingSource, "ruling", "C06/R6: the plan must take the registered reading through the engine so a GM ruling wins over the default");
    assert.match(String(rec.reading ?? ""), /refund/i, `the ruled reading must be printed on the card, got ${JSON.stringify(rec.reading)}`);
  });

  await t.test("the registered reading keys are actually consumed by the plans they name", async () => {
    const offered = vanguardUses.readings();
    for (const key of ["chargerCouchSnapshot", "chargerMomentumOnMiss", "chargerMarkMultiplicity", "chargerGeirskogulSuccess"]) {
      assert.ok(offered[key], `${key} stays registered (frozen WP reading keys)`);
    }
    const actor = chargerActor(17);
    const poolsTwo = await pools();
    combatWith(actor);
    await poolsTwo.setPool(actor, MOMENTUM, 5);
    await run(actor, "chargerMomentousStrike", {}, "atkc13-ruled-strike");
    const foe = creature("Ruled save target", 40);
    game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await recordVanguardRuling(actor, "chargerGeirskogulSuccess", "tableContinuation", "Table ruling: a successful save still continues the push");
    game.user = { id: "charger-player", name: "Player", isGM: false, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await run(actor, "chargerGeirskogul", { strikeId: "atkc13-ruled-strike", targetUuid: foe.uuid, targetName: foe.name }, "atkc13-ruled-geir");
    const geir = vanguardUses.receipt(actor, "atkc13-ruled-geir");
    assert.equal((await rulingOf(actor, "chargerGeirskogulSuccess"))?.value, "tableContinuation", "setup: the success-consequence ruling is recorded");
    assert.equal(geir.readingSource, "ruling", "C13/R11: the ruled success consequence must reach the use through the reading API, not the caller's payload");
    assert.match(JSON.stringify({ reading: geir.reading, result: geir.result, summary: geir.summary }), /table continuation|tableContinuation/i,
      `the card must print the ruled consequence, got ${JSON.stringify({ reading: geir.reading, result: geir.result?.successReading })}`);
    // chargerMarkMultiplicity is registered for C09's public multiple-Mark reading; nothing may claim it is "public" if no use ever records it.
    const marked = creature("Multiplicity marked", 10);
    const dmg = await trigger();
    await dmg.emitAk5eEvent("hitTaken", { eventId: "atkc09-multi-d", sourceActorUuid: actor.uuid, actorUuid: marked.uuid, amount: 5,
      hpBefore: 10, hpAfter: 5, combatUuid: game.combat.uuid, round: 1, turn: 0 });
    await dmg.emitAk5eEvent("kill", { eventId: "atkc09-multi-k", sourceActorUuid: actor.uuid, actorUuid: marked.uuid, hpBefore: 5, hpAfter: 0,
      combatUuid: game.combat.uuid, round: 1, turn: 0 });
    const kill = vanguardUses.state(actor).undo.find(entry => entry.command === "chargerEvent" && entry.result?.eventId === "atkc09-multi-k");
    assert.match(JSON.stringify({ reading: kill?.reading, result: kill?.result, data: kill?.data, summary: kill?.summary }),
      /perTarget|latestOnly|multiple|Mark reading/i,
      "C09: the multiple-Mark reading is required to be public; the Mark-kill use records no reading at all");
  });
});

/* ------------------------------------------------------------- §3.2/§3.4 Apply validators, DR and bypass */

test("ACP-ATK-C08 reviewed DR rejects coercible strings and booleans instead of silently reading them as numbers (§3.2 strict technical input)", async t => {
  const vanguardUses = await uses();
  await registered();

  for (const [label, value] of [["string '3'", "3"], ["boolean true", true], ["null", null], ["empty string", ""], ["fraction 2.5", 2.5]]) {
    await t.test(`reviewedDR ${label} is a technical error with no target write`, async () => {
      const { actor, foe, strikeId, damage } = await strikeWithDamage({ level: 6, spend: 4, tag: `dr-${label.replace(/\W/g, "")}` });
      attachNativeApply(foe);
      const before = foe.system.attributes.hp.value;
      const error = await vanguardUses.command(actor, "chargerStrikeApply",
        { confirmed: true, strikeId, damageChildId: damage?.id, targetUuid: foe.uuid, reviewedDR: value }, "atkc08-dr-bad")
        .then(() => null, caught => caught);
      assert.ok(error instanceof Error, `C08/§3.2: reviewedDR ${label} must be refused (finite whole numbers only), not coerced`);
      assert.ok(!(error instanceof TypeError), `no runtime TypeError: ${error?.message}`);
      assert.equal(foe.system.attributes.hp.value, before, "a refused Apply changes no HP");
      assert.equal(foe.damageCalls.length, 0, "and never reaches native applyDamage");
    });
  }
});

test("ACP-ATK-C08 AK5e DR cannot reduce the reviewed Strike damage below 1 (C1:208-209; §3.2 preserve C1:207-209)", async () => {
  const vanguardUses = await uses();
  const { actor, foe, strikeId, damage, total } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc08-floor", hp: 60 });
  attachNativeApply(foe);
  await run(actor, "chargerStrikeApply", { strikeId, damageChildId: damage?.id, targetUuid: foe.uuid, reviewedDR: total + 5 }, "atkc08-floor-apply");
  const call = foe.damageCalls[0];
  assert.ok(call, "the reviewed Apply hands typed damage to the native control");
  assert.equal(call.damages[0].value, 1,
    `C1:209: DR is a flat reduction that "cannot reduce the damage a Creature takes to less than 1"; the module subtracted ${total + 5} DR from ${total} and delivered ${call.damages[0].value} (the shared damage-pipeline implements exactly this floor)`);
  assert.equal(foe.system.attributes.hp.value, 59, "the target loses the one point it must still take");
});

test("ACP-ATK-C08 an interrupted applied-record write must not let the same-ID retry apply the damage a second time (WP: capture HP/temp and the applied receipt in the same update; retry reads it)", async () => {
  const vanguardUses = await uses();
  const { actor, foe, strikeId, damage, total } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc08-retry", hp: 60 });
  attachNativeApply(foe);
  foe.blockUpdate = true; // the damage lands, then the acknowledgement write fails (A: "interrupted first/final source writes")
  const first = await vanguardUses.command(actor, "chargerStrikeApply", { confirmed: true, strikeId, damageChildId: damage?.id,
    targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-retry-1").then(value => ({ value }), error => ({ error }));
  assert.ok(first.error, "the interrupted application is a public failure, not a silent success");
  assert.equal(foe.system.attributes.hp.value, 60 - total, `the damage itself landed once (${foe.system.attributes.hp.value})`);
  const pending = vanguardUses.receipt(actor, "atkc08-retry-1");
  assert.equal(pending?.status, "pending", "the use stays publicly retryable with the same ID");
  foe.blockUpdate = false;
  await vanguardUses.command(actor, "chargerStrikeApply", { confirmed: true, strikeId, damageChildId: damage?.id,
    targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-retry-1").catch(() => null);
  await settle();
  assert.equal(foe.damageCalls.length, 1, `C08: retrying the same use must read the captured applied record, not re-apply — native applyDamage calls: ${foe.damageCalls.length}`);
  assert.equal(foe.system.attributes.hp.value, 60 - total, `the target never loses the damage twice (HP ${foe.system.attributes.hp.value})`);
});

test("ACP-ATK-C08 a tampered Apply receipt is not re-derived from the persisted native roll, so the relay applies a forged amount to a different creature (§3.2/3.3: validators rederive roll/target evidence)", async () => {
  const vanguardUses = await uses();
  const { actor, foe, strikeId, damage, total } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc08-forge", hp: 60, targetOwner: false });
  const bystander = attachNativeApply(creature("Unrelated NPC", 80, { owner: false }));
  attachNativeApply(foe);
  game.users.activeGM = null; // no GM client: the reviewed change must stay pending and touch nothing
  const first = await vanguardUses.command(actor, "chargerStrikeApply", { confirmed: true, strikeId, damageChildId: damage?.id,
    targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-forge-1").then(value => ({ value }), error => ({ error }));
  assert.ok(first.error, "without a GM the unowned-target change is a public pending failure");
  assert.equal(foe.damageCalls?.length ?? 0, 0, "nothing was applied yet");
  // The receipt lives in a flag its owner can write: tamper the recorded amount and the target, then have the
  // elected GM client process the recorded change (the GM half of the relay).
  const state = vanguardUses.state(actor);
  const undo = state.undo.map(entry => {
    if (entry.id !== "atkc08-forge-1") return entry;
    const next = structuredClone(entry);
    next.result = { ...next.result, amount: 500, damageType: "piercing", deathblow: true, targetUuid: bystander.uuid };
    next.targets = [{ ...next.targets[0], uuid: bystander.uuid, name: bystander.name, key: "strike",
      parts: [{ value: 500, type: "piercing" }], ignoreResistance: true, applied: undefined, attempted: undefined }];
    return next;
  });
  await actor.update({ "flags.ak5e.vanguardUses.undo": undo });
  const relayed = await vanguardUses.relayedTargetChange(actor, "apply", { useId: "atkc08-forge-1", targetUuid: bystander.uuid,
    targetKey: "strike" }, { id: "gm", isGM: true })
    .then(value => ({ value }), error => ({ error }));
  assert.ok(relayed.error, `C08/§3.2: the relay must rederive the typed amount from the persisted native damage (${total}) and the reviewed target before touching another document; it accepted a forged 500 piercing bypass instead (result ${JSON.stringify(relayed.value)?.slice(0, 160)})`);
  assert.equal(bystander.damageCalls.length, 0, "no forged damage reaches an unrelated Creature");
  assert.equal(bystander.system.attributes.hp.value, 80, "and the bystander's HP is untouched");
});

test("ACP-ATK-C08/C07 strong guards: foreign activity/target/stage claims, marker-flag bypass claims and double Apply stay closed", async t => {
  const vanguardUses = await uses();
  const features = await registered();
  void features;

  await t.test("a damage record for a message whose marker names another stage or actor is refused", async () => {
    const { actor, foe, strikeId, weapon } = await strikeWithDamage({ level: 14, spend: 5, tag: "atkc08-stage" });
    const attackMessage = await authorMessage({ actor, flags: { ak5e: { chargerNative: strikeMarker(actor, strikeId, weapon, foe, "attack") } },
      content: "attack roll", rolls: [{ total: 19 }] });
    const error = await vanguardUses.command(actor, "chargerStrikeDamage", { confirmed: true, useId: strikeId,
      messageUuid: attackMessage.uuid }, "atkc08-stage-dup").then(() => null, caught => caught);
    assert.ok(error instanceof Error, "an attack-stage message cannot be recorded as the Strike's damage");
    assert.ok(!(error instanceof TypeError), `no runtime TypeError: ${error?.message}`);
    const foreignActor = chargerActor(14, { name: "Other Charger" });
    const foreignMessage = await authorMessage({ actor: foreignActor, flags: { ak5e: { chargerNative: strikeMarker(foreignActor, strikeId, weapon, foe) } },
      content: "other actor's roll", rolls: [{ total: 22 }] });
    const foreign = await vanguardUses.command(actor, "chargerStrikeDamage", { confirmed: true, useId: strikeId,
      messageUuid: foreignMessage.uuid }, "atkc08-stage-foreign").then(() => null, caught => caught);
    assert.ok(foreign instanceof Error, "a message spoken by another actor is never this Strike's evidence");
  });

  await t.test("forged ignoreResistance flags on the native damage message never become a bypass at Apply", async () => {
    const actor = chargerActor(10);
    const poolsMod = await pools();
    combatWith(actor);
    const foe = creature("Resistant", 60, { owner: true });
    const weapon = weaponActivity(actor, { actionType: "mwak" });
    await poolsMod.setPool(actor, MOMENTUM, 4); // 4 spent at level 10: no Deathblow
    await run(actor, "chargerMomentousStrike", {}, "atkc08-nodb");
    const marker = { ...strikeMarker(actor, "atkc08-nodb", weapon, foe), ignoreResistance: true, damageType: "slashing" };
    const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker });
    roll.config.flags.ak5e.ignoreResistance = true;
    await fireDamage(roll);
    await authorMessage({ actor, flags: roll.config.flags, content: "damage 18", rolls: [{ total: 18 }] });
    const damage = vanguardUses.state(actor).undo.find(entry => entry.command === "chargerStrikeDamage" && entry.parentUseId === "atkc08-nodb");
    attachNativeApply(foe, { resist: ["slashing"] });
    await run(actor, "chargerStrikeApply", { strikeId: "atkc08-nodb", damageChildId: damage?.id, targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-nodb-apply");
    const call = foe.damageCalls[0];
    assert.ok(call, "the non-Deathblow Strike still applies through the reviewed path");
    assert.notEqual(call.options.ignore?.resistance, true, "C08: only a qualifying Deathblow receipt passes ignore.resistance, never a message/marker flag");
    assert.equal(foe.system.attributes.hp.value, 60 - 9, "resistance halves the stored 18 to 9");
  });

  await t.test("a second Apply under a different operation ID is refused and applies nothing further", async () => {
    const { actor, foe, strikeId, damage, total } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc08-double" });
    attachNativeApply(foe);
    await run(actor, "chargerStrikeApply", { strikeId, damageChildId: damage?.id, targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-double-1");
    const second = await run(actor, "chargerStrikeApply", { strikeId, damageChildId: damage?.id, targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-double-2")
      .then(value => ({ value }), error => ({ error }));
    assert.ok(second.error, "C08: the same stored roll cannot be applied twice");
    assert.equal(foe.damageCalls.length, 1, "exactly one native application");
    assert.equal(foe.system.attributes.hp.value, 60 - total, "HP dropped once");
  });

  await t.test("the added dice snapshot survives a later level change (C07 immutable spend snapshot)", async () => {
    const actor = chargerActor(6);
    const poolsMod = await pools();
    combatWith(actor);
    const foe = creature("Snapshot foe", 60);
    const weapon = weaponActivity(actor, { actionType: "mwak" });
    await poolsMod.setPool(actor, MOMENTUM, 3);
    await run(actor, "chargerMomentousStrike", {}, "atkc07-snap");
    actor.items.get(actor.items.contents.find(item => item.type === "class").id).system.levels = 14; // level up mid-encounter
    const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "atkc07-snap", weapon, foe) });
    const before = [...roll.config.rolls[0].parts];
    await fireDamage(roll);
    assert.deepEqual(addedDice(addedParts(before, roll.config.rolls[0].parts)), ["3d6"],
      "C07: the dice are the snapshot taken when the Momentum was spent, not re-derived at damage time");
  });

  await t.test("an object collision whose pushed creature is gone refuses with the stated manual procedure", async () => {
    const { actor, foe, geir } = await geirOnly("atkc14-object");
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "object",
      otherName: "Support pillar" }, "atkc14-object-coll");
    const collision = vanguardUses.receipt(actor, "atkc14-object-coll");
    globalThis._ak5eTestDocs?.delete(foe.uuid); // the only HP-bearing participant left the scene
    const error = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0 },
      "atkc14-object-apply").then(() => null, caught => caught);
    assert.ok(error instanceof Error, "C14: a collision with no resolvable HP-bearing target must refuse, not invent a target");
    noRuntimeFault(error, "an object collision with no live target");
    assert.match(error.message, /manual|object|target|HP/i, `the refusal states the usable manual procedure: ${error.message}`);
  });
});

/* ------------------------------------------------------------- C14 crash gating, basis and rounding */

test("ACP-ATK-C14 chargerCollisionApply must require an actual crash: a succeeded DEX save, an allied creature, or an unresolved save never applies crash damage (C3:8365, C14)", async t => {
  const vanguardUses = await uses();

  await t.test("the crashed-into creature's DEX save succeeds: no crash, so Apply changes no HP", async () => {
    const { actor, foe, other, collision, geir } = await armedGeir("atkc14-saveok", { rolled: 40 });
    attachNativeApply(foe); attachNativeApply(other);
    const save = (collision.saves ?? []).find(entry => entry.ability === "dex");
    assert.ok(save, "C14: a nonallied creature's owner rolls the DEX save against the same modified DC");
    assert.equal(save.dc, geir.result?.dc, "the collision save uses the same Momentum-modified Martial DC");
    game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    const message = { documentName: "ChatMessage", id: "save-ok-1", uuid: "ChatMessage.save-ok-1", author: { id: "other-owner", isGM: false },
      speaker: { actor: other.id }, rolls: [{ total: 40 }],
      flags: { dnd5e: { roll: { type: "save", ability: "dex" } }, ak5e: { playSave: { ns: "vanguardUses", sourceUuid: actor.uuid,
        useId: collision.id, targetUuid: other.uuid, saveId: save.id } } } };
    globalThis._ak5eTestDocs?.set(message.uuid, message);
    await vanguardUses.handleSaveMessage(message, {}, "other-owner");
    const resolved = vanguardUses.receipt(actor, collision.id);
    assert.equal(resolved.saves?.find(entry => entry.id === save.id)?.success, true, "the save resolved as a success");
    assert.equal(resolved.result?.crash, false, "a successful save means no crash (C3:8365)");
    const applied = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0 },
      "atkc14-saveok-apply").then(value => ({ value }), error => ({ error }));
    assert.ok(applied.error, `C14: with no crash there is nothing to Apply — the control must refuse (result ${JSON.stringify(applied.value)?.slice(0, 120)})`);
    assert.equal(foe.damageCalls.length + other.damageCalls.length, 0, "no crash damage is applied to either creature after a successful save");
  });

  await t.test("an allied creature automatically succeeds: Apply must never damage the ally", async () => {
    const vanguardUses = await uses();
    const { actor, foe, geir } = await geirOnly("atkc14-ally");
    const ally = attachNativeApply(creature("Ally in the way", 60, { owner: true }));
    attachNativeApply(foe);
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature", ally: true,
      otherUuid: ally.uuid, otherName: ally.name }, "atkc14-ally-coll");
    const collision = vanguardUses.receipt(actor, "atkc14-ally-coll");
    assert.equal(collision.result?.amount, 0, "the collision use recorded no crash amount for the ally");
    const applied = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0 },
      "atkc14-ally-apply").then(value => ({ value }), error => ({ error }));
    assert.ok(applied.error, `C14/R11: allies automatically succeed and are never crash-damage targets (Apply returned ${JSON.stringify(applied.value)?.slice(0, 120)})`);
    assert.equal(ally.damageCalls.length, 0, "the allied Creature took no Bludgeoning damage from geometry alone");
    assert.equal(ally.system.attributes.hp.value, 60, `ally HP unchanged, got ${ally.system.attributes.hp.value}`);
    assert.equal(foe.damageCalls.length, 0, "and with no crash the pushed Creature takes no collision damage either");
  });

  await t.test("an unresolved save leaves the collision unapplied (target commit before acknowledgement)", async () => {
    const { actor, foe, other, collision } = await armedGeir("atkc14-unresolved", { rolled: 40 });
    attachNativeApply(foe); attachNativeApply(other);
    const applied = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0 },
      "atkc14-unresolved-apply").then(value => ({ value }), error => ({ error }));
    assert.ok(applied.error, "C14/§3.4 U: with the DEX save still awaiting its owner, Apply must refuse (pending unresolved, no target application)");
    assert.equal(foe.damageCalls.length + other.damageCalls.length, 0, "no damage before the save is rolled");
  });
});

test("ACP-ATK-C14 crash basis: an owner-entered dealt amount above the recorded native roll is invented damage, and tableReviewed rounding is bounded and reasoned (C14, parent ruling 3)", async t => {
  const vanguardUses = await uses();

  await t.test("dealt basis above the persisted Strike roll total is refused or publicly warned, never silently halved into damage", async () => {
    const { actor, foe, other, geir } = await armedGeir("atkc14-basis-ok", { rolled: 40 });
    attachNativeApply(foe); attachNativeApply(other);
    const wall = creature("Crashed ally", 60, { owner: true });
    attachNativeApply(wall);
    const inflated = { geirskogulId: geir.id, kind: "creature", ally: false, otherUuid: wall.uuid, otherName: wall.name, dealtDamage: 4000 };
    const collision = await runResilient(actor, "chargerGeirskogulCollision", inflated, "atkc14-basis-inflated", { readingValue: "dealt" })
      .then(() => vanguardUses.receipt(actor, "atkc14-basis-inflated"), error => ({ error }));
    assert.ok(!collision?.error, `an owner-entered DEALT amount must at least be usable after review; it refused technically: ${collision?.error?.message}`);
    const applied = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0 },
      "atkc14-basis-inflated-apply").then(value => ({ value }), error => ({ error }));
    assert.ok(applied.error,
      `C14/R11: the DEALT basis is bounded by the Strike's persisted native roll (40); the module halved an invented 4000 and applied ${JSON.stringify(applied.value)?.slice(0, 160)} to two Creatures`);
    assert.equal(wall.damageCalls.length + foe.damageCalls.length, 0, "no invented crash damage reaches the native apply control");
    const warnings = vanguardUses.preview(actor, "chargerGeirskogulCollision", { confirmed: true, ...inflated }).warnings;
    assert.ok(warnings.some(warning => /roll|recorded|exceed|dealt|strike damage/i.test(warning.text)),
      `C14/§3.1: an over-large dealt amount must also be a public prerequisite warning with Use anyway before it is ever applied (warnings: ${JSON.stringify(warnings.map(w => w.text))})`);
  });

  await t.test("tableReviewed records the whole amount AND the reason, and cannot exceed the rounded half", async () => {
    const { actor, foe, geir } = await geirOnly("atkc14-round", { rolled: 15 });
    attachNativeApply(foe);
    const wall = attachNativeApply(creature("Odd half wall", 60, { owner: true }));
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature", ally: false,
      otherUuid: wall.uuid, otherName: wall.name }, "atkc14-round-coll", { readingValue: "rolled" });
    const collision = vanguardUses.receipt(actor, "atkc14-round-coll");
    assert.equal(collision.result?.fractional, true, "half of 15 is 7.5: the fractional rounding reading applies (parent ruling for C14)");
    const bogus = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: collision.id, reviewedDR: 0,
      readings: { chargerCollisionRounding: "tableReviewed" }, reviewedAmount: 500 }, "atkc14-round-bogus")
      .then(value => ({ value }), error => ({ error }));
    assert.ok(bogus.error, `C14: a "table reviewed" amount of 500 for a 7.5 half invents a number the ruling forbids ("apply 7 or 8 accordingly. Never silently pick or invent a number"); the module accepted it and applied ${JSON.stringify(bogus.value)?.slice(0, 120)}`);
    assert.equal(wall.damageCalls.length, 0, "the invented amount must never reach the native apply control");
    assert.equal(foe.damageCalls.length, 0, "and the pushed Creature must not take it either");
    const wall2 = attachNativeApply(creature("Second odd half wall", 60, { owner: true }));
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature", ally: false,
      otherUuid: wall2.uuid, otherName: wall2.name }, "atkc14-round-coll-2", { readingValue: "rolled" });
    const second = vanguardUses.receipt(actor, "atkc14-round-coll-2");
    const ok = await vanguardUses.command(actor, "chargerCollisionApply", { confirmed: true, collisionId: second.id, reviewedDR: 0,
      readings: { chargerCollisionRounding: "tableReviewed" }, reviewedAmount: 8, reviewedReason: "Table rounded the 7.5 half up" },
    "atkc14-round-ok").then(value => ({ value }), error => ({ error }));
    assert.equal(ok.error, undefined, `a legal reviewed whole amount must apply: ${ok.error?.message}`);
    const rec = vanguardUses.receipt(actor, "atkc14-round-ok");
    assert.match(JSON.stringify({ result: rec?.result, summary: rec?.summary, reading: rec?.reading }),
      /reason|because|7\.5/i,
      `SPEC WP readings: "Table-reviewed fractional collision resolution records the reviewed whole amount AND reason"; recorded ${JSON.stringify(rec?.result)?.slice(0, 220)}`);
  });
});

/* ------------------------------------------------------------- C13 Geirskögul DC and auto-fail */

test("ACP-ATK-C13 Geirskögul: the STR save auto-fails only for a body the SOURCE reduced to 0 HP; another killer's corpse still rolls, and a caller-supplied Momentum count cannot exceed the pool cap", async t => {
  const vanguardUses = await uses();
  const poolsMod = await pools();
  const rules = await import("../scripts/vanguard-rules.mjs");
  await registered();

  await t.test("a creature at 0 HP that the source did not kill is not silently denied its save (C3:8363, C13/R11)", async () => {
    const actor = chargerActor(17);
    combatWith(actor);
    const corpse = creature("Ally-killed corpse", 40);
    corpse.system.attributes.hp.value = 0; // an ally dropped it; the Charger did not reduce it
    await poolsMod.setPool(actor, MOMENTUM, 5);
    await run(actor, "chargerMomentousStrike", {}, "atkc13-corpse-strike");
    const error = await vanguardUses.command(actor, "chargerGeirskogul", { confirmed: true, strikeId: "atkc13-corpse-strike",
      targetUuid: corpse.uuid, targetName: corpse.name }, "atkc13-corpse").then(() => null, caught => caught);
    const gate = await undoGate();
    if (error && gate.isPlayWarnings(error)) {
      await vanguardUses.command(actor, "chargerGeirskogul", { confirmed: true, strikeId: "atkc13-corpse-strike",
        targetUuid: corpse.uuid, targetName: corpse.name, overrides: error.warnings.map(w => w.id) }, "atkc13-corpse");
    } else if (error) {
      noRuntimeFault(error, "Geirskögul on another actor's corpse");
      assert.fail(`C13: the feature must resolve (with public warnings), not refuse technically: ${error.message}`);
    }
    const rec = vanguardUses.receipt(actor, "atkc13-corpse");
    assert.ok(rec, "the use resolves");
    assert.notEqual(rec.result?.autoFail, true,
      "C3:8363 gives the automatic failure only where the Creature was reduced to 0 Hit Points BY YOUR MOMENTOUS STRIKE and the body remains; this corpse is another actor's kill and the body fact was never confirmed, so the STR save must still be offered");
    assert.ok((rec.saves ?? []).some(save => save.ability === "str" && !save.resolved),
      `the target still receives its Strength saving throw (saves ${JSON.stringify(rec.saves)?.slice(0, 160)})`);
  });

  await t.test("a forged Momentum count without any linked Strike cannot manufacture a DC beyond the 0-6 pool (C3:8301/8363)", async () => {
    const actor = chargerActor(17);
    combatWith(actor);
    const foe = creature("High DC foe", 40);
    const gate = await undoGate();
    const data = { confirmed: true, targetUuid: foe.uuid, targetName: foe.name, momentumSpent: 500 };
    let extra = {};
    let error = null;
    let resolved = false;
    for (let attempt = 0; attempt < 4 && !error && !resolved; attempt++) {
      try { await vanguardUses.command(actor, "chargerGeirskogul", { ...data, ...extra }, "atkc13-dc"); resolved = true; }
      catch (caught) {
        if (gate.isPlayWarnings(caught)) { extra = { ...extra, overrides: caught.warnings.map(w => w.id) }; continue; }
        if (gate.isPlayReading(caught)) { extra = { ...extra, readings: { ...(extra.readings ?? {}), [caught.key]: "preventsPush" } }; continue; }
        error = caught;
      }
    }
    if (error) {
      noRuntimeFault(error, "Geirskögul with a caller-supplied Momentum count");
      assert.ok(error instanceof Error, "the use either refuses technically or resolves; both are acceptable here");
      return;
    }
    const rec = vanguardUses.receipt(actor, "atkc13-dc");
    assert.ok(rec, "the use resolved for this subtest");
    const martial = rules.martialDC(actor, "str");
    assert.ok(!rec.saves?.length || rec.saves.every(save => save.dc <= martial + 6),
      `C3:8301 caps Momentum at 6 and C3:8363 increases the DC "by 1 for each Momentum consumed"; an unlinked, caller-supplied 500 produced DC ${JSON.stringify(rec.saves?.map(s => s.dc))} (Martial DC ${martial})`);
    assert.ok(!rec.result?.dc || rec.result.dc <= martial + 6, `the recorded DC must stay within the Momentum cap (got ${rec.result?.dc})`);
  });
});

/* ------------------------------------------------------------- C09 Mark/Kill/Tip attribution */

test("ACP-ATK-C09 a kill event whose own payload does not establish 0 Hit Points never consumes a Mark or mints a Tip opportunity (C3:8334, §3.4 A forged event)", async () => {
  const triggerMod = await trigger();
  const vanguardUses = await uses();
  const extensions = await import("../scripts/vanguard-extensions.mjs");
  await registered();
  const actor = chargerActor(1);
  const combat = combatWith(actor);
  const foe = creature("Not actually dead", 30);
  await triggerMod.emitAk5eEvent("hitTaken", { eventId: "atkc09-dmg", sourceActorUuid: actor.uuid, actorUuid: foe.uuid, amount: 5,
    hpBefore: 30, hpAfter: 25, combatUuid: combat.uuid, round: 1, turn: 0 });
  assert.match(JSON.stringify(actor.flags.ak5e?.charger?.marks ?? {}), new RegExp(String(foe.id).slice(0, 6)), "the Charger marked it");
  // A malformed/contradictory kill: the payload's own hpAfter says the creature is still standing.
  await triggerMod.emitAk5eEvent("kill", { eventId: "atkc09-fake-kill", sourceActorUuid: actor.uuid, actorUuid: foe.uuid,
    hpBefore: 25, hpAfter: 25, combatUuid: combat.uuid, round: 1, turn: 0 });
  await triggerMod.emitAk5eEvent("kill", { eventId: "atkc09-no-hp-kill", sourceActorUuid: actor.uuid, actorUuid: foe.uuid,
    combatUuid: combat.uuid, round: 1, turn: 0 });
  const state = vanguardUses.state(actor);
  assert.equal(extensions.checkVanguardTipGrant("charger-mark", actor, "atkc09-fake-kill", 1).ok, false,
    "C09: 'a Marked Creature reduced to 0 Hit Points' — a kill event whose recorded hpAfter is 25 cannot expose the Tip");
  assert.equal(extensions.checkVanguardTipGrant("charger-mark", actor, "atkc09-no-hp-kill", 1).ok, false,
    "and a kill event with no HP evidence at all is not proof either");
  assert.ok(Object.keys(actor.flags.ak5e?.charger?.marks ?? {}).length >= 1, "the Mark survives an event that did not kill anything");
  assert.equal(state.undo.some(entry => entry.result?.tip === true && /atkc09-(fake|no-hp)/.test(String(entry.result?.eventId))), false,
    "no Tip opportunity receipt is minted from a contradictory kill payload");
});

test("ACP-ATK-C09/C12 attribution guards hold: per-source Marks of one victim each expose their own Tip, ally kills never pay Renewing Momentum, self-kill never marks", async t => {
  const triggerMod = await trigger();
  const extensions = await import("../scripts/vanguard-extensions.mjs");
  const poolsMod = await pools();
  const features = await registered();
  void features;

  await t.test("two Chargers marking the same victim each expose exactly one Tip for the same kill", async () => {
    const first = chargerActor(1, { name: "Charger One" });
    const second = chargerActor(1, { name: "Charger Two" });
    const ally = creature("Ally killer", 40, { owner: true });
    const combat = combatWith(first, second, ally);
    const victim = creature("Shared victim", 20);
    for (const actor of [first, second]) {
      await triggerMod.emitAk5eEvent("hitTaken", { eventId: `atkc09-two-dmg-${actor.id}`, sourceActorUuid: actor.uuid, actorUuid: victim.uuid,
        amount: 5, hpBefore: 20, hpAfter: 15, combatUuid: combat.uuid, round: 1, turn: 0 });
    }
    await triggerMod.emitAk5eEvent("kill", { eventId: "atkc09-two-kill", sourceActorUuid: ally.uuid, actorUuid: victim.uuid,
      hpBefore: 15, hpAfter: 0, combatUuid: combat.uuid, round: 1, turn: 0 });
    for (const [name, actor] of [["first", first], ["second", second]]) {
      const ok = extensions.checkVanguardTipGrant("charger-mark", actor, "atkc09-two-kill", 1);
      assert.equal(ok.ok, true, `C09/R7: ${name} Charger's own Mark plus an ally's killing blow exposes its Tip`);
      assert.equal(extensions.checkVanguardTipGrant("charger-mark", actor, "atkc09-two-kill", 2).ok, false,
        `${name} gets one grant from that kill, not several`);
    }
    assert.equal(poolsMod.getPool(first, MOMENTUM).value, 0, "C12: an ally's kill pays no Renewing Momentum to the marker");
  });

  await t.test("the Charger killing itself never produces a Mark/Tip claim", async () => {
    const actor = chargerActor(13);
    const combat = combatWith(actor);
    await poolsMod.setPool(actor, MOMENTUM, 0);
    await triggerMod.emitAk5eEvent("hitTaken", { eventId: "atkc09-self-dmg", sourceActorUuid: actor.uuid, actorUuid: actor.uuid,
      amount: 5, hpBefore: 30, hpAfter: 25, combatUuid: combat.uuid, round: 1, turn: 0 });
    await triggerMod.emitAk5eEvent("kill", { eventId: "atkc09-self-kill", sourceActorUuid: actor.uuid, actorUuid: actor.uuid,
      hpBefore: 25, hpAfter: 0, combatUuid: combat.uuid, round: 1, turn: 0 });
    assert.equal(extensions.checkVanguardTipGrant("charger-mark", actor, "atkc09-self-kill", 1).ok, false,
      "the source's own death is not a Marked Creature reduced to 0 HP");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0, "and never grants Renewing Momentum to the dead Charger");
  });

  await t.test("an opportunity with no live kill receipt cannot be claimed", async () => {
    const vanguardUses = await uses();
    const actor = chargerActor(1);
    combatWith(actor);
    const before = JSON.stringify(vanguardUses.state(actor).undo);
    actor.flags.ak5e = { ...(actor.flags.ak5e ?? {}), charger: { ...(actor.flags.ak5e?.charger ?? {}),
      tipOpportunities: { forged1: { targetUuid: "Actor.nobody", eventId: "forged-event", status: "available" } } } };
    await actor.update({});
    const checked = extensions.checkVanguardTipGrant("charger-mark", actor, "forged-event", 1);
    assert.equal(checked.ok, false, "C09: an opportunity naming no kill receipt is refused (P-G proof, not the flag alone)");
    assert.equal(typeof checked.reason, "string", "and the refusal carries a public reason");
    const error = await vanguardUses.command(actor, "tipOfTheSpear", { confirmed: true, grantKind: "charger-mark",
      sourceEventId: "forged-event", grantIndex: 1, targetUuid: actor.uuid, targetName: actor.name }, "atkc09-forged-claim")
      .then(() => null, caught => caught);
    assert.ok(error instanceof Error, "the claim is refused technically, not warned away");
    assert.ok(!(error instanceof TypeError), `no runtime TypeError: ${error?.message}`);
    assert.equal(JSON.stringify(vanguardUses.state(actor).undo), before, "a refused grant writes no receipt");
  });
});

/* ------------------------------------------------------------- C11 per-turn limit and C15 undo composition */

test("ACP-ATK-C11 Push on Through is one Bonus Action per Turn: a second claim from the same kill cannot be recorded again (C3:8339, §3.4 A double clicks)", async () => {
  const triggerMod = await trigger();
  const vanguardUses = await uses();
  await registered();
  const actor = chargerActor(4);
  const combat = combatWith(actor);
  const foe = creature("Downed", 10);
  await triggerMod.emitAk5eEvent("kill", { eventId: "atkc11-kill", sourceActorUuid: actor.uuid, actorUuid: foe.uuid,
    hpBefore: 10, hpAfter: 0, combatUuid: combat.uuid, round: 1, turn: 0 });
  await run(actor, "chargerPushOnThrough", {}, "atkc11-push-1");
  const second = await run(actor, "chargerPushOnThrough", {}, "atkc11-push-2").then(value => ({ value }), error => ({ error }));
  assert.ok(second.error,
    "C11: the feature grants ONE Melee Weapon Attack as a Bonus Action that Turn; the module records a second unrestricted claim from the same kill (no per-Turn limit, nothing to undo differently)");
  const live = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerPushOnThrough" && entry.status !== "undone");
  assert.equal(live.length, 1, `exactly one live Push on Through use per qualifying Turn (found ${live.length})`);
});

test("ACP-ATK-C15 undoing both Mark uses in order never leaves a live Mark attributable to an undone receipt (C09/C15 exact before-state, overlapping writes)", async () => {
  const triggerMod = await trigger();
  const vanguardUses = await uses();
  const features = await registered();
  const poolsMod = await pools();
  const actor = chargerActor(4);
  const combat = combatWith(actor);
  const foe = creature("Twice marked", 60);
  // Mark 1 is an Unbalancing Charge Mark: 15 ft straight movement, then the attack that damaged it.
  await poolsMod.setPool(actor, MOMENTUM, 0);
  await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
    confirmed: true, eventId: "atkc15-move" });
  await triggerMod.emitAk5eEvent("hit", { eventId: "hit:atkc15-1", attackId: "atkc15-attack-1", actorUuid: actor.uuid,
    targetUuid: foe.uuid, targetUuids: [foe.uuid], targets: [{ uuid: foe.uuid, name: foe.name, ac: 12, hit: true }],
    combatUuid: combat.uuid, round: 1, turn: 0 });
  await triggerMod.emitAk5eEvent("hitTaken", { eventId: "atkc15-dmg-1", sourceActorUuid: actor.uuid, actorUuid: foe.uuid, amount: 5,
    hpBefore: 60, hpAfter: 55, combatUuid: combat.uuid, round: 1, turn: 0 });
  // Mark 2 is a plain later Mark on the same Creature (no qualifying movement).
  await triggerMod.emitAk5eEvent("hitTaken", { eventId: "atkc15-dmg-2", sourceActorUuid: actor.uuid, actorUuid: foe.uuid, amount: 5,
    hpBefore: 55, hpAfter: 50, combatUuid: combat.uuid, round: 1, turn: 0 });
  const marks = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerEvent" && entry.result?.kind === "hitTaken");
  assert.equal(marks.length, 2, "two Mark uses are recorded for the same Creature");
  for (const mark of marks) {
    await vanguardUses.command(actor, "undoUse", { useId: mark.id }, `atkc15-undo-${mark.id}`);
  }
  const surviving = Object.values(actor.flags.ak5e?.charger?.marks ?? {});
  assert.equal(surviving.length, 0,
    `C15: after undoing both Mark uses no Mark may survive — the second undo restored the first (already undone) receipt's value: ${JSON.stringify(surviving)?.slice(0, 220)}`);
  // And the resurrected Mark must not still be a live gameplay fact.
  const ally = creature("Ally attacker", 40, { owner: true });
  const config = attackConfig(weaponActivity(ally, { actionType: "mwak" }), { targetUuid: foe.uuid });
  await fireAttack(config);
  assert.equal(config.advantage, undefined,
    `C15/C10: an attack against the un-marked Creature must not gain Advantage from a Mark whose every use is undone (advantage ${JSON.stringify(config.advantage)}, roll options ${JSON.stringify(config.rolls[0].options?.advantage)})`);
});

test("ACP-ATK-C08/C15 unowned target Apply: no GM leaves it pending with no HP change, and the same-ID retry applies it exactly once (§3.1 relay, C15)", async () => {
  const vanguardUses = await uses();
  const { actor, foe, strikeId, damage, total } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc08-relay", targetOwner: false });
  attachNativeApply(foe);
  game.users.activeGM = null;
  const first = await vanguardUses.command(actor, "chargerStrikeApply", { confirmed: true, strikeId, damageChildId: damage?.id,
    targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-relay-1").then(value => ({ value }), error => ({ error }));
  assert.ok(first.error, "without a GM the reviewed change is a public failure");
  assert.match(String(first.error.message), /not applied yet|GM/i, `and says so publicly: ${first.error.message}`);
  assert.equal(foe.damageCalls.length, 0, "C08: no HP change before a GM can act");
  assert.equal(foe.system.attributes.hp.value, 60, "the NPC's HP is untouched");
  const pending = vanguardUses.receipt(actor, "atkc08-relay-1");
  assert.equal(pending?.status, "pending", "the use remains discoverable and retryable");
  game.user = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  const retry = await vanguardUses.command(actor, "chargerStrikeApply", { confirmed: true, strikeId, damageChildId: damage?.id,
    targetUuid: foe.uuid, reviewedDR: 0 }, "atkc08-relay-1").then(value => ({ value }), error => ({ error }));
  assert.equal(retry.error, undefined, `the same-ID retry resumes: ${retry.error?.message}`);
  assert.equal(foe.damageCalls.length, 1, "exactly one native application after the retry");
  assert.equal(foe.system.attributes.hp.value, 60 - total, "and the damage landed once");
  assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.id === "atkc08-relay-1").length, 1, "no duplicate receipt");
});

test("ACP-ATK-C01 Cancel semantics on the Movement and Apply dialogs write nothing (G, §3.4 DialogV2 native resolution)", async t => {
  const sheet = (await chargerModules()).sheet;
  const vanguardUses = await uses();

  await t.test("Record straight movement: close and Cancel-button are quiet Cancels that write nothing", async () => {
    const actor = chargerActor(4);
    combatWith(actor);
    const foe = creature("Movement target", 40);
    game.user.targets = new Set([{ actor: foe, document: { actor: foe, uuid: foe.uuid }, name: foe.name }]);
    const before = JSON.stringify(actor.flags.ak5e ?? {});
    installDialogV2([]); // closed: DialogV2.wait resolves nullish
    const closed = await sheet.openChargerMovement({ actor }).then(value => ({ value }), error => ({ error }));
    assert.equal(closed?.error, undefined, `closing the movement dialog must be a quiet cancel: ${closed?.error?.message}`);
    assert.equal(closed?.value ?? null, null, "a closed movement dialog resolves null");
    installDialogV2([{ cancel: true }]); // Cancel button: native resolves the bare action string
    const cancelled = await sheet.openChargerMovement({ actor }).then(value => ({ value }), error => ({ error }));
    assert.equal(cancelled?.error, undefined, `the Cancel action string must be a quiet cancel: ${cancelled?.error?.message}`);
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "C01/G: a cancelled movement attestation writes no witness and no receipt");
    assert.equal(vanguardUses.state(actor).undo.length, 0, "no use receipt from a cancelled preparation");
    game.user.targets = new Set();
  });

  await t.test("Apply reviewed Strike damage: close and Cancel-button are quiet Cancels that change no HP", async () => {
    const { actor, foe } = await strikeWithDamage({ level: 6, spend: 4, tag: "atkc01-cancel-apply", targetOwner: true });
    attachNativeApply(foe);
    const before = JSON.stringify(actor.flags.ak5e ?? {});
    const undoLen = vanguardUses.state(actor).undo.length;
    game.user.targets = new Set([{ actor: foe, document: { actor: foe, uuid: foe.uuid }, name: foe.name }]);
    installDialogV2([]);
    const closed = await sheet.openChargerStrikeDamage({ actor }).then(value => ({ value }), error => ({ error }));
    assert.equal(closed?.error, undefined, `closing the Apply dialog must be a quiet cancel: ${closed?.error?.message}`);
    installDialogV2([{ cancel: true }]);
    const cancelled = await sheet.openChargerStrikeDamage({ actor }).then(value => ({ value }), error => ({ error }));
    assert.equal(cancelled?.error, undefined, `the Cancel action string must be a quiet cancel: ${cancelled?.error?.message}`);
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "C01/G: a cancelled Apply writes no receipt");
    assert.equal(vanguardUses.state(actor).undo.length, undoLen, "and creates no use");
    assert.equal(foe.damageCalls?.length ?? 0, 0, "and never touches the target");
    game.user.targets = new Set();
  });

  await t.test("Mark Tip with no opportunity stays quiet and writes nothing", async () => {
    const actor = chargerActor(1);
    combatWith(actor);
    const before = JSON.stringify(actor.flags.ak5e ?? {});
    const result = await sheet.openChargerMarkTip({ actor }).then(value => ({ value }), error => ({ error }));
    assert.equal(result?.error, undefined, `no opportunity must resolve quietly, not technically: ${result?.error?.message}`);
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "and writes nothing");
  });
});

test("ACP-ATK-C03 a Use-anyway movement attestation is recorded without its override and the witness claims straight:true the owner denied (G public overrides, C03 record integrity)", async () => {
  const sheet = (await chargerModules()).sheet;
  const vanguardUses = await uses();
  const actor = chargerActor(4);
  combatWith(actor);
  const foe = creature("Overridden witness", 40);
  game.user.targets = new Set([{ actor: foe, document: { actor: foe, uuid: foe.uuid }, name: foe.name }]);
  // One dialog chain: movement form (5 feet, NOT straight) -> up-front confirm -> "Use anyway" on the flagged prerequisites.
  installDialogV2([{ values: { feet: "5", straight: false, hostile: false }, click: "continue" }, { click: "use" }, { click: "anyway" }],
    { primaryOnly: false });
  const result = await sheet.openChargerMovement({ actor }).then(value => ({ value }), error => ({ error }));
  game.user.targets = new Set();
  assert.equal(result?.error, undefined, `the override path must resolve, not fail technically: ${result?.error?.message}`);
  assert.ok(result?.value, "the attestation was recorded after Use anyway");
  const rec = vanguardUses.state(actor).undo.find(entry => entry.command === "chargerEvent" && entry.result?.kind === "movement");
  assert.ok(rec, "a movement witness receipt exists");
  assert.ok((rec.overridden ?? []).length > 0,
    `G/§3.1: "every override is printed on the public card" — the player used anyway past the 15-foot and straight-line prerequisites, but the receipt records no overridden warnings (${JSON.stringify(rec.overridden)}; card ${JSON.stringify(rec.summary)})`);
  const stored = rec.data?.set?.movement ?? {};
  assert.notEqual(stored.straight, true,
    `C03/frozen witness shape: the owner attested the path was NOT straight; the persisted witness must record that fact (it claims ${JSON.stringify(stored.straight)}), so a later Momentum/Mark award rests on a fact nobody attested`);
  assert.doesNotMatch(String(rec.summary ?? ""), new RegExp(`confirms ${stored.feet} feet of straight movement`),
    `the public summary must not state the movement was straight when it was overridden: ${JSON.stringify(rec.summary)}`);
});

test("ACP-ATK-C04/C12 regression guards: cap clamp, Couch command idempotence, duplicate kill keys and observer gating stay closed", async t => {
  const triggerMod = await trigger();
  const vanguardUses = await uses();
  const poolsMod = await pools();
  const features = await registered();
  void features;

  await t.test("Momentum never escapes 0-6 across gains, spends and undos", async () => {
    const actor = chargerActor(1);
    const combat = combatWith(actor);
    for (let index = 0; index < 12; index++) {
      await triggerMod.emitAk5eEvent("initiative", { eventId: `atkc04-init-${index}`, actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
    }
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 6, "the cap holds at six (C3:8301)");
    await run(actor, "chargerCouch", {}, "atkc04-couch");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 6, "Couch at the cap cannot overflow");
    await run(actor, "chargerMomentousStrike", {}, "atkc04-strike");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 0, "the spend zeroes the pool");
    await vanguardUses.command(actor, "undoUse", { useId: "atkc04-strike" }, "atkc04-undo-strike");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 6, "undo restores exactly six");
  });

  await t.test("the same operation ID never doubles a Couch, Strike or Mark-kill gain", async () => {
    const actor = chargerActor(13);
    const combat = combatWith(actor);
    await poolsMod.setPool(actor, MOMENTUM, 2);
    await run(actor, "chargerCouch", {}, "atkc04-dup-couch");
    await run(actor, "chargerCouch", {}, "atkc04-dup-couch");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 3, "one Couch point for the repeated command");
    const foe = creature("Twice killed", 6);
    const payload = { eventId: "atkc04-kill", sourceActorUuid: actor.uuid, actorUuid: foe.uuid, hpBefore: 6, hpAfter: 0,
      combatUuid: combat.uuid, round: 1, turn: 0 };
    await triggerMod.emitAk5eEvent("hitTaken", { eventId: "atkc04-dmg", sourceActorUuid: actor.uuid, actorUuid: foe.uuid, amount: 6,
      hpBefore: 6, hpAfter: 0, combatUuid: combat.uuid, round: 1, turn: 0 });
    await triggerMod.emitAk5eEvent("kill", payload);
    await triggerMod.emitAk5eEvent("kill", payload);
    const kills = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerEvent" && entry.result?.eventId === "atkc04-kill");
    assert.equal(kills.length, 1, "the replayed kill event is processed once");
    assert.equal(poolsMod.getPool(actor, MOMENTUM).value, 4, "C12: Renewing Momentum paid once, and the earlier duplicate Couch command added nothing");
  });

  await t.test("a non-owner cannot run Charger commands or reach the branch dialogs", async () => {
    const other = chargerActor(1, { name: "Other" });
    other.isOwner = false;
    const error = await vanguardUses.command(other, "chargerCouch", { confirmed: true }, "atkc04-observer").then(() => null, caught => caught);
    assert.ok(error instanceof Error, "C15/U: a non-owner is refused before any write");
    assert.match(error.message, /owned/i, `and the message is the ownership gate: ${error.message}`);
    assert.equal(vanguardUses.state(other).undo.length, 0, "no receipt");
  });

  await t.test("chargerEvent refuses a prototype-path record key instead of recording a silently-dropped write (§3.2 own properties only)", async () => {
    const actor = chargerActor(1);
    combatWith(actor);
    const before = JSON.stringify(actor.flags.ak5e ?? {});
    for (const relative of ["marks.__proto__", "damaged.constructor", "tipOpportunities.prototype"]) {
      const error = await vanguardUses.command(actor, "chargerEvent", { confirmed: true, kind: "movement", eventId: `atkc04-proto-${relative}`,
        title: "proto", set: { [relative]: { targetUuid: "Actor.victim", sourceUuid: actor.uuid, advantage: true } } }, `atkc04-proto-${relative}`)
        .then(() => null, caught => caught);
      assert.ok(error instanceof Error, `C01/§3.2: ${relative} must be a technical rejection, not a receipt that claims a write the document layer drops`);
      assert.ok(!(error instanceof TypeError), `no runtime TypeError for ${relative}: ${error?.message}`);
    }
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "prototype-path keys change no flags and mint no receipt");
  });
});
