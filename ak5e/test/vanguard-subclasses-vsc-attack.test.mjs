import test from "node:test";
import assert from "node:assert/strict";
import * as charger from "../scripts/charger-features.mjs";
import * as chargerSheet from "../scripts/charger-sheet.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { vanguardExtensionContext, vanguardOwnerControls } from "../scripts/vanguard-extensions.mjs";
import { getPool, setPool } from "../scripts/resource-pools.mjs";
import { emitAk5eEvent } from "../scripts/trigger-events.mjs";
import { isPlayWarnings } from "../scripts/play-undo.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat, setPropertyByPath } from "./base-classes-fixture.mjs";

/*
 * VSC rework — adversarial attack suite (SPEC §4 attack matrix, WORKFLOW §3.2).
 * Every case drives a registered command, the sheet entry or the native hook, never an import-only check.
 */

const BRANCH = "subclass-vanguard-charger";
const MOMENTUM = "momentum";

const classRecord = id => CHAPTER_THREE_CLASSES.find(entry => entry.systemData && entry.id === id);
function chargerActor(level = 1, { name = "Charger", ownership } = {}) {
  const klass = classRecord("class-vanguard"), branch = classRecord(BRANCH);
  const actor = createTestActor({ name, level, ownership,
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 } } },
    flags: { ak5e: { vanguard: { enabled: true, martialDCAbility: "str" } } } });
  actor.items.set("vanguard-class", createTestItem({ id: "vanguard-class", name: "Vanguard", type: "class",
    system: { levels: level }, flags: { ak5e: { chapterThreeId: "class-vanguard" } } }, actor));
  actor.items.set("vanguard-branch", createTestItem({ id: "vanguard-branch", name: branch.name, type: "subclass",
    system: branch.systemData, flags: { ak5e: { chapterThreeId: BRANCH } } }, actor));
  actor.isOwner = true;
  game.user = { id: `owner-${actor.id}`, name: "Owner", isGM: false, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  return actor;
}
function creature(name, { hp = 20, owner = false } = {}) {
  const actor = createTestActor({ name, ownership: owner ? { default: 3 } : { default: 0 },
    system: { attributes: { hp: { value: hp, max: hp, temp: 0 } } } });
  actor.isOwner = owner;
  actor.applyDamage = async parts => {
    const amount = parts.reduce((sum, part) => sum + Number(part.value ?? 0), 0);
    actor.system.attributes.hp.value -= amount;
    return { total: amount };
  };
  return actor;
}
function combatWith(...actors) {
  const combat = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = combat;
  return combat;
}
const momentum = actor => getPool(actor, MOMENTUM).value;
const setMomentum = (actor, value) => setPool(actor, MOMENTUM, value);
const projection = actor => charger.chargerProjection(actor);
const stored = (actor, id) => vanguardUses.receipt(actor, id);
const rawReceipt = (actor, id) => actor.flags.ak5e.vanguardUses.undo.find(entry => entry.id === id);

charger.registerChargerFeatureHooks();
chargerSheet.registerChargerVanguardExtension();

async function run(actor, command, data = {}, operationId) {
  try { return await vanguardUses.command(actor, command, { confirmed: true, ...data }, operationId); }
  catch (error) {
    if (!isPlayWarnings(error)) throw error;
    return vanguardUses.command(actor, command, { confirmed: true, ...data, overrides: error.warnings.map(warning => warning.id) }, operationId);
  }
}
async function emit(kind, payload) {
  const result = await emitAk5eEvent(kind, payload);
  assert.equal(result.errors, 0, `${kind} must not raise a handler fault`);
}
const damagePayload = (actor, target, id, combat, amount = 5) => ({ eventId: `dmg:${id}`, sourceActorUuid: actor.uuid, actorUuid: target.uuid,
  amount, hpBefore: 20, hpAfter: 20 - amount, combatUuid: combat.uuid, round: 1, turn: 0 });
const killPayload = (killer, target, id, combat, { hpAfter = 0 } = {}) => ({ eventId: `kill:${id}`, sourceActorUuid: killer?.uuid ?? null,
  actorUuid: target.uuid, hpBefore: 5, hpAfter, combatUuid: combat.uuid, round: 1, turn: 0 });
const hitPayload = (actor, target, id, combat) => ({ eventId: `hit:${id}:${target.uuid}`, attackId: id, actorUuid: actor.uuid,
  itemUuid: "Item.weapon", activityUuid: "Activity.melee", targetUuid: target.uuid, targetUuids: [target.uuid],
  targets: [{ uuid: target.uuid, name: target.name, ac: 12, hit: true }], combatUuid: combat.uuid, round: 1, turn: 0 });

async function recordStrike(actor, target, id, { spend = 5, total = 31 } = {}) {
  await setMomentum(actor, spend);
  await run(actor, "chargerMomentousStrike", { activityUuid: "Activity.melee", targetUuid: target.uuid }, id);
  const strike = stored(actor, id);
  const message = await ChatMessage.implementation.create({ content: "hit", speaker: { actor: actor.id }, rolls: [{ total }],
    flags: { ak5e: { chargerNative: { actorUuid: actor.uuid, useId: strike.id, stage: "damage", activityUuid: "Activity.melee",
      targetUuid: target.uuid, damageType: "slashing" } } } });
  message.documentName = "ChatMessage"; message.author = game.user.id;
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: message.uuid }, `${id}-damage`);
  return { strike, message };
}
async function geirSetup(actor, foe, other, id, { total = 31, kind = "creature", ally = false } = {}) {
  const { strike } = await recordStrike(actor, foe, id, { total });
  await run(actor, "chargerGeirskogul", { strikeId: strike.id, targetUuid: foe.uuid, martialDcAbility: "str", bodyRemains: false }, `${id}-geir`);
  await run(actor, "chargerGeirskogulCollision", { geirskogulId: `${id}-geir`, kind, otherUuid: kind === "object" ? undefined : other?.uuid,
    otherName: other?.name, ally, readings: { chargerCollisionDamage: "rolled" } }, `${id}-collision`);
  return { strike, geir: stored(actor, `${id}-geir`), collision: stored(actor, `${id}-collision`) };
}
function stubDialogs({ pickEvent } = {}) {
  const waits = [], prompts = [];
  foundry.applications = { api: { DialogV2: {
    async wait({ window, buttons }) {
      waits.push(window.title);
      const continueButton = buttons.find(button => button.action === "continue");
      const form = { elements: { event: { value: pickEvent ?? "" } } };
      return (await continueButton.callback(null, { form })) ?? null;
    },
    async prompt({ window }) { prompts.push(window.title); return null; }
  } } };
  return { waits, prompts };
}

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());

/* ---------------------------------------------------------------- confirmation / IDs */

test("VSC-ATK1 Cancel writes nothing; a real confirmation commits once; a reused ID with different choices is refused", async () => {
  const actor = chargerActor(1);
  combatWith(actor);
  await setMomentum(actor, 2);
  const before = structuredClone(actor.flags.ak5e);
  await assert.rejects(() => vanguardUses.command(actor, "chargerCouch", { confirmed: false }, "couch-cancel"), /Confirm/);
  await assert.rejects(() => vanguardUses.command(actor, "chargerCouch", { confirmed: null }, "couch-null"), /Confirm/);
  assert.deepEqual(actor.flags.ak5e, before, "false/null confirmation writes no Actor, pool or receipt state");

  await run(actor, "chargerCouch", {}, "couch-atk");
  assert.equal(momentum(actor), 3, "the confirmed Couch commits");
  const again = await run(actor, "chargerCouch", {}, "couch-atk");
  assert.ok(again, "the same ID replays its recorded result");
  assert.equal(momentum(actor), 3, "a replayed ID never spends a second time");
  const targetA = creature("A"), targetB = creature("B");
  await run(actor, "chargerMomentousStrike", { targetUuid: targetA.uuid }, "strike-id-choice");
  await assert.rejects(() => vanguardUses.command(actor, "chargerMomentousStrike", { confirmed: true, targetUuid: targetB.uuid }, "strike-id-choice"),
    /different choices/i, "the same ID with a different target is refused");
});

test("VSC-ATK2 malformed movement data is rejected before any write", async () => {
  const actor = chargerActor(4), target = creature("Target");
  const before = structuredClone(actor.flags.ak5e);
  const attempts = [
    { feet: -1, straight: true, targetUuid: target.uuid },
    { feet: "15.5", straight: true, targetUuid: target.uuid },
    { feet: 1e300, straight: true, targetUuid: target.uuid },
    { feet: Number.NaN, straight: true, targetUuid: target.uuid },
    { feet: 15, targetUuid: target.uuid },
    { feet: 15, straight: true, targetUuid: "Actor.does-not-exist" },
    { feet: 15, straight: true, targetUuid: "" }
  ];
  for (const [index, data] of attempts.entries()) {
    await assert.rejects(() => charger.recordChargerMovement(actor, { ...data, confirmed: true, eventId: `bad-move-${index}` }),
      /whole number|straight|Creature|Choose/i, `attempt ${index} is refused`);
  }
  assert.deepEqual(actor.flags.ak5e, before, "no malformed attestation writes anything");
});

test("VSC-ATK3 a short or bent Charge warns and only an explicit override records it", async () => {
  const actor = chargerActor(4), target = creature("Target");
  await assert.rejects(() => charger.recordChargerMovement(actor, { feet: 10, straight: true, hostile: true, targetUuid: target.uuid,
    confirmed: true, eventId: "short" }), /15|short/i, "10 feet is warned, not silently accepted");
  assert.equal(projection(actor).movement, null, "the refused attempt wrote no movement witness");
  await charger.recordChargerMovement(actor, { feet: 10, straight: true, hostile: true, targetUuid: target.uuid, confirmed: true,
    eventId: "short", overrides: ["minimum"] });
  assert.equal(projection(actor).movement.feet, 10, "Use anyway records the table's override");
  assert.match(JSON.stringify(stored(actor, vanguardUses.state(actor).undo.at(-1).id)), /short|15/);
  await assert.rejects(() => charger.recordChargerMovement(actor, { feet: 20, straight: false, hostile: true, targetUuid: target.uuid,
    confirmed: true, eventId: "bent" }), /straight/i);
});

test("VSC-ATK4 the Mark picker returns the chosen opportunity, not a bare action string", async () => {
  const actor = chargerActor(4);
  const first = creature("First marked"), second = creature("Second marked"), ally = creature("Ally", { owner: true });
  const combat = combatWith(actor, first, second, ally);
  await emit("hitTaken", damagePayload(actor, first, "picker-first", combat));
  await emit("hitTaken", damagePayload(actor, second, "picker-second", combat));
  await emit("kill", killPayload(actor, first, "picker-kill-first", combat));
  await emit("kill", killPayload(actor, second, "picker-kill-second", combat));
  const open = projection(actor).tipOpportunities.filter(entry => entry.status === "available");
  assert.equal(open.length, 2, "two kills leave two opportunities for the picker");
  globalThis.canvas = { tokens: { placeables: [{ actor: ally, name: ally.name, document: { hidden: false }, isVisible: true }] } };
  const dialogs = stubDialogs({ pickEvent: open[1].eventId });
  game.user.targets = new Set();
  const result = await chargerSheet.openChargerMarkTip({ actor });
  assert.equal(result, null, "the Tip flow stops at the cancelled recipient picker");
  assert.equal(dialogs.waits.filter(title => /Mark for Elimination/.test(title)).length, 1, "the picker opened once");
  assert.equal(dialogs.prompts.length, 1, "the chosen opportunity reached the recipient picker; a string answer would cancel here");
});

/* ---------------------------------------------------------------- marks / sources */

test("VSC-ATK5 forged Mark advantage never applies: the recorded target must match the marked creature", async () => {
  const actor = chargerActor(4), ally = creature("Ally"), foe = creature("Marked"), other = creature("Other");
  combatWith(actor, foe, other, ally);
  await actor.update({ [`flags.ak5e.charger.marks.${opaqueKey(foe.uuid)}`]: { targetUuid: other.uuid, sourceUuid: actor.uuid,
    eventId: "forged", useId: "forged", turnKey: null, advantage: true } });
  const config = { subject: { uuid: "Activity.forged", actor: ally, item: { system: {} }, actionType: "rwak" },
    rolls: [{ parts: ["1d20"], options: {} }], ak5eTargetUuid: foe.uuid };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} });
  assert.notEqual(config.advantage ?? config.rolls[0].options.advantage, true, "a mismatched target gains no Advantage");
});

test("VSC-ATK6 re-mark and two-source overlap never duplicate a grant or erase another source", async () => {
  const first = chargerActor(4, { name: "First" }), second = chargerActor(4, { name: "Second" });
  const target = creature("Shared");
  const combat = combatWith(first, second, target);
  await emit("hitTaken", damagePayload(first, target, "overlap-a", combat));
  await emit("hitTaken", damagePayload(second, target, "overlap-b", combat));
  await emit("hitTaken", damagePayload(first, target, "overlap-a2", combat));
  assert.equal(projection(first).marks.length, 1);
  assert.equal(projection(second).marks.length, 1);
  const refreshed = projection(first).marks[0];
  await vanguardUses.command(first, "undoUse", { useId: refreshed.useId }, "undo-first-mark");
  assert.equal(projection(first).marks[0]?.eventId, "dmg:overlap-a", "undoing the refresh restores the prior live Mark, not a double benefit");
  await vanguardUses.command(first, "undoUse", { useId: projection(first).marks[0].useId }, "undo-first-mark-original");
  assert.equal(projection(first).marks.length, 0, "undoing the original removes that source's marker");
  assert.equal(projection(second).marks.length, 1, "and never touches the other source's marker");
});

test("VSC-ATK7 a replay, a non-lethal event and an unrelated creature grant no second Tip opportunity", async () => {
  const actor = chargerActor(4), target = creature("Marked"), unrelated = creature("Unrelated");
  const combat = combatWith(actor, target, unrelated);
  await emit("hitTaken", damagePayload(actor, target, "kill-offer-a", combat));
  await emit("kill", killPayload(actor, target, "kill-offer", combat));
  await emit("kill", killPayload(actor, target, "kill-offer", combat));
  const opportunities = () => projection(actor).tipOpportunities.filter(entry => entry.status === "available");
  assert.equal(opportunities().length, 1, "a replayed kill event grants one opportunity");
  await emit("kill", killPayload(actor, unrelated, "kill-offer-nonlethal", combat, { hpAfter: 1 }));
  assert.equal(opportunities().length, 1, "a non-lethal event grants none");
  await emit("hitTaken", damagePayload(actor, target, "kill-offer-b", combat));
  await emit("kill", killPayload(null, target, "kill-offer-other", combat));
  assert.equal(opportunities().length, 2, "a creature killed by anyone still yields the Marked source's own offer");
  assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.command === "tipOfTheSpear").length, 0, "no Tip was auto-used");
});

/* ---------------------------------------------------------------- native Strike / miss */

test("VSC-ATK8 a second damage record is refused; a miss after damage is refused; undo reopens one record without new dice", async () => {
  const actor = chargerActor(14), target = creature("Foe");
  const { strike, message } = await recordStrike(actor, target, "strike-tamper");
  const second = await ChatMessage.implementation.create({ content: "again", speaker: { actor: actor.id }, rolls: [{ total: 10 }],
    flags: { ak5e: { chargerNative: { actorUuid: actor.uuid, useId: strike.id, stage: "damage", activityUuid: "Activity.melee",
      targetUuid: target.uuid, damageType: "slashing" } } } });
  second.documentName = "ChatMessage"; second.author = game.user.id;
  globalThis._ak5eTestDocs?.set(second.uuid, second);
  await assert.rejects(() => run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: second.uuid }, "strike-tamper-damage-2"),
    /already/i, "one Strike records one damage roll");
  await assert.rejects(() => run(actor, "chargerStrikeMiss", { strikeId: strike.id }, "strike-tamper-miss"),
    /damage roll|miss reading/i, "a Strike with damage cannot be declared a miss");
  await vanguardUses.command(actor, "undoUse", { useId: `${strike.id}-damage` }, "undo-strike-tamper");
  const total = message.rolls.reduce((sum, roll) => sum + Number(roll.total), 0);
  await run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: message.uuid }, "strike-tamper-damage-3");
  const typed = projection(actor).native.strikes.find(entry => entry.useId === strike.id);
  assert.equal(typed.damage.total, total, "the re-recorded dice are the same persisted facts");
});

test("VSC-ATK9 a tampered applied Strike entry is refused by the mandatory revert validator (local and relay)", async () => {
  const actor = chargerActor(14), target = creature("Foe", { owner: true });
  combatWith(actor, target);
  const { strike } = await recordStrike(actor, target, "strike-relay");
  await run(actor, "chargerStrikeApply", { strikeId: strike.id, targetUuid: target.uuid, reviewedDR: 0 }, "strike-relay-apply");
  const applied = stored(actor, "strike-relay-apply");
  const entry = applied.targets[0];
  const raw = rawReceipt(actor, applied.id);
  const rawEntry = raw.targets[0];
  rawEntry.parts[0].value = 999;
  const gm = { id: "gm", name: "GM", isGM: true };
  await assert.rejects(() => vanguardUses.relayedTargetChange(actor, "revert", { useId: applied.id, targetUuid: target.uuid, targetKey: entry.key }, gm),
    /reverse|not one/i, "a forged entry cannot be reverted through VSE");
  rawEntry.parts[0].value = entry.parts[0].value;
  const reverted = await vanguardUses.relayedTargetChange(actor, "revert", { useId: applied.id, targetUuid: target.uuid, targetKey: entry.key }, gm);
  assert.deepEqual(reverted, { restored: true }, "the recorded entry reverts exactly");
});

test("VSC-ATK10 no GM: an unowned target stays pending with no HP change, and the SAME ID retry applies once", async () => {
  const actor = chargerActor(14), target = creature("Unowned", { owner: false });
  combatWith(actor, target);
  const { strike } = await recordStrike(actor, target, "strike-pending", { total: 21 });
  game.users = {};
  await assert.rejects(() => run(actor, "chargerStrikeApply", { strikeId: strike.id, targetUuid: target.uuid, reviewedDR: 0 }, "strike-pending-apply"),
    /no GM|Not applied/i, "the unowned write is visibly pending, never silently queued");
  assert.equal(target.system.attributes.hp.value, 20, "no HP changed without a GM");
  assert.equal(rawReceipt(actor, "strike-pending-apply").status, "pending", "the receipt records the pending state");
  // The GM's client can write the target: the SAME pending ID completes exactly once (no new receipt, no double apply).
  game.users = { activeGM: { id: "gm" } };
  target.isOwner = true;
  await run(actor, "chargerStrikeApply", { strikeId: strike.id, targetUuid: target.uuid, reviewedDR: 0 }, "strike-pending-apply");
  assert.equal(target.system.attributes.hp.value, 20 - 21, "the retried SAME ID applies the reviewed damage once");
  const receipts = vanguardUses.state(actor).undo.filter(entry => entry.id === "strike-pending-apply");
  assert.equal(receipts.length, 1, "the retry never creates a second receipt");
  await run(actor, "chargerStrikeApply", { strikeId: strike.id, targetUuid: target.uuid, reviewedDR: 0 }, "strike-pending-apply");
  assert.equal(target.system.attributes.hp.value, 20 - 21, "a further replay does not double-apply");
});

/* ---------------------------------------------------------------- Geirskögul / collision */

test("VSC-ATK11 an ally collision is a hard no-crash refusal; an object collision touches only the pushed creature", async () => {
  const allyActor = chargerActor(17, { name: "Ally Charger" }), ally = creature("Ally", { owner: true });
  combatWith(allyActor, ally);
  await geirSetup(allyActor, ally, ally, "collision-ally", { ally: true });
  await assert.rejects(() => run(allyActor, "chargerCollisionApply", { collisionId: "collision-ally-collision", reviewedDR: 0,
    readings: { chargerCollisionRounding: "floor" } }, "collision-ally-apply"), /no crash/i, "an ally's automatic success is not a crash");

  const actor = chargerActor(17, { name: "Object Charger" }), foe = creature("Pushed", { owner: true });
  combatWith(actor, foe);
  await geirSetup(actor, foe, null, "collision-object", { kind: "object" });
  const before = foe.system.attributes.hp.value;
  await run(actor, "chargerCollisionApply", { collisionId: "collision-object-collision", reviewedDR: 0,
    readings: { chargerCollisionRounding: "floor" } }, "collision-object-apply");
  const applied = stored(actor, "collision-object-apply");
  assert.equal(applied.targets.length, 1, "an Object has no invented Actor: only the pushed creature is a target");
  assert.ok(foe.system.attributes.hp.value < before);
});

test("VSC-ATK12 fractional collision amounts need an explicit rounding; a reviewed amount above the rounded-up half is refused", async () => {
  const actor = chargerActor(17), foe = creature("Pushed"), other = creature("Crashed");
  combatWith(actor, foe, other);
  await geirSetup(actor, foe, other, "collision-round", { total: 15 });
  await assert.rejects(() => run(actor, "chargerCollisionApply", { collisionId: "collision-round-collision", reviewedDR: 0 }, "collision-round-apply"),
    /rounding|reading/i, "a 7.5 half needs a per-use rounding reading");
  await assert.rejects(() => run(actor, "chargerCollisionApply", { collisionId: "collision-round-collision", reviewedDR: 0,
    readings: { chargerCollisionRounding: "tableReviewed" }, reviewedAmount: 9, reviewedReason: "table said 9" }, "collision-round-reviewed"),
    /rounding|whole number|0 to the rounded-up/i, "9 exceeds ceil(7.5) and is malformed");
  await assert.rejects(() => run(actor, "chargerCollisionApply", { collisionId: "collision-round-collision", reviewedDR: 0,
    readings: { chargerCollisionRounding: "tableReviewed" }, reviewedAmount: 7, reviewedReason: "" }, "collision-round-reason"),
    /reason/i, "a table-reviewed amount needs its reason");
});

test("VSC-ATK13 undoing Geirskögul cascades to its collision child and restores the Long Rest use", async () => {
  const actor = chargerActor(17), foe = creature("Pushed", { owner: true }), other = creature("Crashed", { owner: true });
  combatWith(actor, foe, other);
  await geirSetup(actor, foe, other, "cascade");
  await run(actor, "chargerCollisionApply", { collisionId: "cascade-collision", reviewedDR: 0,
    readings: { chargerCollisionRounding: "floor" } }, "cascade-apply");
  assert.ok(projection(actor).native.geirskogul.length === 1);
  await vanguardUses.command(actor, "undoUse", { useId: "cascade-geir" }, "undo-cascade-geir");
  assert.equal(projection(actor).native.geirskogul.length, 0, "the parent is no longer live");
  assert.equal(stored(actor, "cascade-collision").status, "undone", "the child collision is undone with its parent");
  assert.equal(stored(actor, "cascade-apply").status, "undone", "the child's apply is undone too");
  assert.equal(projection(actor).geirskogulUsed, false, "the once-per-Long-Rest use is restored");
});

/* ---------------------------------------------------------------- projection / undo safety */

test("VSC-ATK14 the projection ignores hostile flag shapes without prototype pollution and never throws", async () => {
  const actor = chargerActor(4);
  const raw = actor.flags.ak5e.charger ??= {};
  raw.marks = { constructor: { targetUuid: "Actor.x" }, arrayish: ["Actor.y"] };
  raw.tipOpportunities = { __proto__: { eventId: "e", targetUuid: "Actor.z", status: "available" }, odd: { eventId: 5 } };
  raw.movement = "not an object";
  raw.couchArmed = { useId: 5 };
  let typed;
  assert.doesNotThrow(() => { typed = projection(actor); });
  assert.deepEqual(typed.marks, [], "inherited/array Mark shapes are dropped");
  assert.deepEqual(typed.tipOpportunities, [], "a prototype-polluted opportunity is never an own record");
  assert.equal(typed.movement, null);
  assert.equal(typed.couch, null);
  assert.equal({}.polluted, undefined, "no prototype pollution");
});

test("VSC-ATK15 older-receipt undo preserves a later Momentum gain and cannot refund a sibling use", async () => {
  const actor = chargerActor(1);
  const combat = combatWith(actor);
  await setMomentum(actor, 2);
  await run(actor, "chargerCouch", {}, "undo-order-couch");
  assert.equal(momentum(actor), 3);
  await emit("initiative", { eventId: "undo-order-init", actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
  assert.equal(momentum(actor), 4);
  await vanguardUses.command(actor, "undoUse", { useId: "undo-order-couch" }, "undo-order-couch-undo");
  assert.equal(momentum(actor), 3, "the later initiative gain survives; only the Couch's own +1 is removed");
});

/* ---------------------------------------------------------------- shared-commit races */

/**
 * Two stale clients over one shared document (the Vanguard Pioneer race harness): each view is a
 * point-in-time snapshot whose writes reach the bearer and whose committed broadcasts reach every
 * registered view. `fromUuid` returns a disposable snapshot of the shared document, so a fresh read
 * sees another client's committed claim.
 */
function raceBackend(bearer) {
  const views = new Set();
  const baseUpdate = bearer.update.bind(bearer);
  bearer.update = async (changes = {}, options = {}) => {
    const out = await baseUpdate(changes, options);
    for (const view of views) for (const [path, value] of Object.entries(changes)) setPropertyByPath(view, path, structuredClone(value));
    return out;
  };
  const viewOf = suffix => {
    const view = { ...bearer, uuid: bearer.uuid + suffix, flags: structuredClone(bearer.flags), ownership: structuredClone(bearer.ownership) };
    view.update = async (changes = {}, options = {}) => { await bearer.update(changes, options); return view; };
    views.add(view);
    return view;
  };
  const snapshot = () => {
    const view = { ...bearer, flags: structuredClone(bearer.flags) };
    view.update = async (changes = {}, options = {}) => { await bearer.update(changes, options); return view; };
    return view;
  };
  const realFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => String(uuid).startsWith(bearer.uuid) ? snapshot() : realFromUuid(uuid);
  return { viewOf, restore: () => { globalThis.fromUuid = realFromUuid; } };
}

const couchRollConfig = (actor, target, id) => ({ subject: { uuid: `Activity.${id}`, actor, item: { system: {} }, actionType: "mwak" },
  rolls: [{ parts: ["1d20"], options: {} }], ak5eTargetUuid: target.uuid });
const couchTurn = (actor, combat, id) => ({ eventId: `turn:${id}`, actorUuid: actor.uuid, combatantId: `c-${actor.id}`,
  skipped: false, combatUuid: combat.uuid, round: 2, turn: 0 });

test("VSC-ATK16 two clients reducing different creatures in the same Turn grant Renewing Momentum exactly once", async () => {
  const actor = chargerActor(13), firstTarget = creature("Race kill A"), secondTarget = creature("Race kill B");
  const combat = combatWith(actor);
  await setMomentum(actor, 3);
  // Parent-authorized harness upgrade (same reclassification class as F13): the elected-GM
  // reservation path needs the serialized socket relay. Assertion unchanged: exact-once.
  const backend = atomicBackend(actor);
  const clientA = backend.viewOf("#a"), clientB = backend.viewOf("#b");
  const turnKey = `${combat.uuid}:1:0`;
  const kill = (target, eventId) => ({ confirmed: true, kind: "kill", eventId, title: "Creature reduced to 0 Hit Points", sourceKill: true,
    renewTurnKey: turnKey, set: { lastKill: { eventId, targetUuid: target.uuid, turnKey } }, summary: `${target.name} was reduced to 0 Hit Points.` });
  // Both clients settle overlapping kills with no gating: neither plans, publishes nor writes after the other.
  await Promise.all([
    vanguardUses.command(clientA, "chargerEvent", kill(firstTarget, "race-renew-a"), "race-renew-a"),
    vanguardUses.command(clientB, "chargerEvent", kill(secondTarget, "race-renew-b"), "race-renew-b")
  ]);
  backend.restore();
  assert.equal(momentum(actor), 4, "two kills in one Turn share the single +1, never two");
  const entries = vanguardUses.state(actor).undo.filter(entry => ["race-renew-a", "race-renew-b"].includes(entry.id));
  assert.equal(entries.length, 2, "both overlapping kills committed a receipt");
  const shares = entries.map(entry => entry.renewShare);
  assert.equal(shares.reduce((sum, share) => sum + (Number.isInteger(share) ? share : 0), 0), 1, "one commit owns the Turn's gain");
  assert.equal(projection(actor).renewTurn, turnKey, "the once-per-Turn key is durable");
  const winner = entries.find(entry => entry.renewShare === 1), loser = entries.find(entry => entry.renewShare !== 1);
  assert.ok(winner && loser && loser.renewShare === 0, "the Turn's gain has exactly one owning share");
  await vanguardUses.command(actor, "undoUse", { useId: loser.id }, `${loser.id}-undo`);
  assert.equal(momentum(actor), 4, "undoing the non-owning kill removes nothing");
  await vanguardUses.command(actor, "undoUse", { useId: winner.id }, `${winner.id}-undo`);
  assert.equal(momentum(actor), 3, "undoing the granting kill reverses exactly its own +1");
});

test("VSC-ATK17 two attack rolls started before either Couch receipt records add the bonus once", async () => {
  const actor = chargerActor(4), foe = creature("Couch race foe");
  const combat = combatWith(actor, foe);
  await setMomentum(actor, 2);
  await run(actor, "chargerCouch", {}, "couch-race");
  await emit("turnStart", couchTurn(actor, combat, "couch-race"));
  assert.equal(projection(actor).couch.armedForTurnKey, `${combat.uuid}:2:0`, "the Couch is armed for this Turn");
  const first = couchRollConfig(actor, foe, "couch-race-a"), second = couchRollConfig(actor, foe, "couch-race-b");
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", first, {}, { data: {} });
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", second, {}, { data: {} });
  assert.equal(first._ak5eChargerCouch, undefined, "the superseded roll's reservation is withdrawn");
  assert.deepEqual(first.rolls[0].parts, ["1d20"], "the superseded roll keeps only its own part");
  assert.ok(second._ak5eChargerCouch, "the roll still in flight owns the single Couch bonus");
  assert.ok(second.rolls[0].parts.includes("2"), "exactly one of the two rolls carries the +2");
  const marker = second._ak5eChargerCouch;
  const message = await ChatMessage.implementation.create({ content: "Couch attack", speaker: { actor: actor.id }, rolls: [{ total: 17 }],
    flags: { ak5e: { chargerCouch: marker } } });
  message.documentName = "ChatMessage"; message.author = game.user.id;
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await globalThis.Hooks.callAll("createChatMessage", message, {}, game.user.id);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(projection(actor).couch.spent, true, "the roll's message finalizes exactly one consumption receipt");
  assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerCouchSpent").length, 1,
    "two rolls never record two spends");
  const third = couchRollConfig(actor, foe, "couch-race-c");
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", third, {}, { data: {} });
  assert.equal(third._ak5eChargerCouch, undefined, "the spent Couch grants no later bonus");

  // Simultaneous claims from two clients: neither roll waits for the other, exactly one carries the bonus.
  await run(actor, "chargerCouch", {}, "couch-race-2");
  await emit("turnStart", { eventId: "turn:couch-race-2", actorUuid: actor.uuid, combatUuid: combat.uuid, round: 3, turn: 0 });
  assert.equal(projection(actor).couch.armedForTurnKey, `${combat.uuid}:3:0`, "the second Couch is armed for the new Turn");
  const couchBackend = raceBackend(actor);
  const couchA = couchBackend.viewOf("#a"), couchB = couchBackend.viewOf("#b");
  const simultaneousA = couchRollConfig(couchA, foe, "couch-sim-a"), simultaneousB = couchRollConfig(couchB, foe, "couch-sim-b");
  await Promise.all([
    globalThis.Hooks.callAll("dnd5e.preRollAttackV2", simultaneousA, {}, { data: {} }),
    globalThis.Hooks.callAll("dnd5e.preRollAttackV2", simultaneousB, {}, { data: {} })
  ]);
  const winners = [simultaneousA, simultaneousB].filter(config => config._ak5eChargerCouch);
  const losers = [simultaneousA, simultaneousB].filter(config => !config._ak5eChargerCouch);
  assert.equal(winners.length, 1, "overlapping rolls converge on one deterministic winner");
  assert.equal(losers.length, 1, "the losing roll takes no bonus");
  assert.ok(winners[0].rolls[0].parts.includes(String(winners[0]._ak5eChargerCouch.bonus)), "the winner carries the bonus");
  assert.deepEqual(losers[0].rolls[0].parts, ["1d20"], "the loser keeps only its own part");
  // The winner's message lands on the shared document (the canonical Actor UUID the real message bus carries).
  const simMarker = { ...winners[0]._ak5eChargerCouch, actorUuid: actor.uuid };
  const simMessage = await ChatMessage.implementation.create({ content: "Couch attack", speaker: { actor: actor.id }, rolls: [{ total: 18 }],
    flags: { ak5e: { chargerCouch: simMarker } } });
  simMessage.documentName = "ChatMessage"; simMessage.author = game.user.id;
  globalThis._ak5eTestDocs?.set(simMessage.uuid, simMessage);
  await globalThis.Hooks.callAll("createChatMessage", simMessage, {}, game.user.id);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  couchBackend.restore();
  assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerCouchSpent").length, 2,
    "the two Couch uses record exactly one spend each");
});

test("VSC-ATK18 another client's live Couch reservation blocks and its abandonment is released by the TTL", async () => {
  const actor = chargerActor(4), foe = creature("Abandoned foe");
  const combat = combatWith(actor, foe);
  await setMomentum(actor, 1);
  await run(actor, "chargerCouch", {}, "couch-abandon");
  await emit("turnStart", couchTurn(actor, combat, "couch-abandon"));
  // A different client published a live reservation for this Couch use and then went away.
  await actor.update({ "flags.ak5e.charger.couchReservation": { useId: "couch-abandon", token: "other-client", at: Date.now(),
    activityUuid: "Activity.other" } });
  const during = couchRollConfig(actor, foe, "couch-abandon-b");
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", during, {}, { data: {} });
  assert.equal(during._ak5eChargerCouch, undefined, "another client's in-flight reservation still blocks this roll");
  const realNow = Date.now;
  Date.now = () => realNow() + 61000;
  try {
    const after = couchRollConfig(actor, foe, "couch-abandon-c");
    await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", after, {}, { data: {} });
    assert.ok(after._ak5eChargerCouch, "the reservation TTL releases a roll that never produced a message");
  } finally { Date.now = realNow; }
});

/* ---------------------------------------------------------------- atomic confirmation sequence (append-only renewal)
 * These cases alone install the serialized elected-GM socket and durable world store. No shared WeakMap clock is
 * involved: each invocation changes globals to model a separate client realm, and the server queue is the sole writer.
 */
const ATOMIC_COUNTER = "ak5e.chargerRenewConfirmSeq";
const ATOMIC_CLAIM_ROOT = "flags.ak5e.charger.renewClaims";
function atomicBackend(actor, { initialCounter = 0 } = {}) {
  const settings = new Map([[ATOMIC_COUNTER, initialCounter]]), requests = new Map();
  const writes = { counter: 0, claim: 0, settle: 0 };
  const views = new Set();
  const baseUpdate = actor.update.bind(actor);
  const propagate = (changes, source = null) => {
    for (const view of views) if (view !== source) for (const [path, value] of Object.entries(changes)) setPropertyByPath(view, path, structuredClone(value));
  };
  actor.update = async (changes = {}, options = {}) => {
    for (const [path, value] of Object.entries(changes)) {
      if (path.includes("renewClaims")) writes.claim += 1;
      if (path === "flags.ak5e.resourcePools.momentum.value") writes.settle += 1;
    }
    const result = await baseUpdate(changes, options);
    propagate(changes);
    return result;
  };
  const snapshot = () => {
    const copy = { ...actor, flags: structuredClone(actor.flags), ownership: structuredClone(actor.ownership) };
    copy.update = async (changes, options) => { await actor.update(changes, options); return copy; };
    return copy;
  };
  const viewOf = id => {
    const view = { ...actor, flags: structuredClone(actor.flags), ownership: structuredClone(actor.ownership) };
    view.update = async (changes, options) => { await actor.update(changes, options); propagate(changes, view); return view; };
    view.clientId = id;
    views.add(view);
    return view;
  };
  const turnMins = new Map();
  const reserve = (request, { persist = true } = {}) => {
    if (requests.has(request.requestId)) return requests.get(request.requestId);
    const confirmSeq = Number(settings.get(ATOMIC_COUNTER)) + 1;
    const turnKey = request.turnKey ?? "";
    const prevMin = turnMins.get(turnKey);
    const turnMin = prevMin !== undefined ? Math.min(prevMin, confirmSeq) : confirmSeq;
    turnMins.set(turnKey, turnMin);
    const response = { requestId: request.requestId, confirmSeq, turnMin };
    requests.set(request.requestId, response);
    if (persist) { settings.set(ATOMIC_COUNTER, confirmSeq); writes.counter += 1; }
    return response;
  };
  let chain = Promise.resolve();
  const socket = {
    on() {},
    emit(event, request, reply) {
      if (event !== "module.ak5e") return;
      chain = chain.then(async () => {
        const response = request.action === "chargerRenewHeal"
          ? { requestId: request.requestId, confirmSeq: Number(request.claim?.confirmSeq) }
          : reserve(request);
        await reply?.(response);
      });
      return chain;
    }
  };
  const originalFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => uuid === actor.uuid ? snapshot() : originalFromUuid(uuid);
  const originalGet = game.settings.get, originalSet = game.settings.set;
  game.settings.get = (ns, key) => settings.has(`${ns}.${key}`) ? settings.get(`${ns}.${key}`) : originalGet(ns, key);
  game.settings.set = async (ns, key, value) => { settings.set(`${ns}.${key}`, value); if (key === "chargerRenewConfirmSeq") writes.counter += 1; };
  const oldSocket = game.socket;
  game.socket = socket;
  const electedGM = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  const asGM = () => { game.user = electedGM; game.users.activeGM = electedGM; };
  return { actor, viewOf, socket, writes, requests, settings, asGM, reserve,
    restore() { game.socket = oldSocket; globalThis.fromUuid = originalFromUuid; game.settings.get = originalGet; game.settings.set = originalSet; } };
}
function atomicKill(actor, target, turnKey, eventId) {
  return { confirmed: true, kind: "kill", eventId, title: "Creature reduced to 0 Hit Points", sourceKill: true,
    renewTurnKey: turnKey, set: { lastKill: { eventId, targetUuid: target.uuid, turnKey } }, summary: `${target.name} was reduced to 0 Hit Points.` };
}
function atomicClaim(actor, turnKey, id) {
  return actor.flags.ak5e?.charger?.renewClaims?.[opaqueKey(turnKey)]?.[opaqueKey(id)] ?? null;
}

test("VSC-ATK19 same-ms reversed publication: the earlier confirm wins, never the later publish or misleading claim ID", async () => {
  const actor = chargerActor(13), firstTarget = creature("Confirmed first"), secondTarget = creature("Published first");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 3);
  const backend = atomicBackend(actor), early = backend.viewOf("early"), late = backend.viewOf("late");
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    // Request IDs deliberately order opposite the confirmations. The GM grants the early request first;
    // its Actor claim publication is delayed until after the later request has published.
    backend.reserve({ requestId: "z-early", turnKey });
    await run(late, "chargerEvent", atomicKill(late, secondTarget, turnKey, "kill-late"), "a-late");
    await run(early, "chargerEvent", atomicKill(early, firstTarget, turnKey, "kill-early"), "z-early");
    assert.equal(momentum(actor), 4);
    assert.equal(atomicClaim(actor, turnKey, "z-early").confirmSeq, 1);
    assert.ok(atomicClaim(actor, turnKey, "a-late").confirmSeq > 1);
    assert.equal(stored(actor, "z-early").renewShare, 1, "sequence 1 owns the gain despite publishing last");
    assert.equal(stored(actor, "a-late").renewShare, 0, "lexically earlier request ID does not steal the anchor");
    await vanguardUses.command(actor, "undoUse", { useId: "a-late" }, "undo-atomic-late");
    assert.equal(momentum(actor), 4, "non-anchor undo removes zero");
    await vanguardUses.command(actor, "undoUse", { useId: "z-early" }, "undo-atomic-early");
    assert.equal(momentum(actor), 3, "the canonical applied anchor subtracts exactly one");
  } finally { Date.now = realNow; backend.restore(); }
});

test("VSC-ATK20 no GM socket publishes pending -1 with no grant; GM heals once, same-ID retry and pending undo remove zero", async () => {
  const actor = chargerActor(13), target = creature("Offline kill");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 2);
  const backend = atomicBackend(actor);
  delete game.socket;
  game.users.activeGM = null;
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-offline"), "offline-renew");
  assert.equal(momentum(actor), 2, "no usable GM socket means no immediate grant");
  assert.equal(atomicClaim(actor, turnKey, "offline-renew").confirmSeq, -1, "the durable pending claim is explicit");
  assert.equal(stored(actor, "offline-renew").renewShare, 0);
  const beforeRetry = backend.writes.settle;
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-offline"), "offline-renew");
  assert.equal(momentum(actor), 2);
  assert.equal(backend.writes.settle, beforeRetry, "an offline retry does not resurrect a gain");
  game.socket = backend.socket;
  backend.asGM();
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-offline"), "offline-renew");
  assert.equal(momentum(actor), 3, "the GM scan heals the pending claim exactly once");
  assert.ok(atomicClaim(actor, turnKey, "offline-renew").confirmSeq >= 0);
  assert.equal(stored(actor, "offline-renew").renewShare, 1);
  const afterHeal = backend.writes.settle;
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-offline"), "offline-renew");
  assert.equal(backend.writes.settle, afterHeal, "duplicate retry applies no second gain");

  await setMomentum(actor, 2);
  game.users.activeGM = null; delete game.socket;
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-pending-undo"), "pending-undo");
  await vanguardUses.command(actor, "undoUse", { useId: "pending-undo" }, "undo-pending-claim");
  assert.equal(momentum(actor), 2, "pending undo removes zero");
  assert.equal(atomicClaim(actor, turnKey, "pending-undo"), null, "pending undo withdraws the durable claim");
  backend.restore();
});

test("VSC-ATK21 a spend between claim and settlement cannot resurrect Momentum; cap and no-CAS failure stay bounded", async () => {
  const actor = chargerActor(13), target = creature("Spend race");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 5);
  const backend = atomicBackend(actor);
  const originalUpdate = actor.update;
  let spent = false;
  actor.update = async (changes, options) => {
    const result = await originalUpdate(changes, options);
    if (!spent && Object.keys(changes).some(path => path.includes("renewClaims"))) {
      spent = true;
      await setMomentum(actor, 1, { reason: "Momentous Strike between reservation and settlement" });
    }
    return result;
  };
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-spend-between"), "spend-between");
  assert.equal(momentum(actor), 1, "a stale anchor baseline cannot add Momentum after a later spend");
  assert.equal(stored(actor, "spend-between").renewShare, 0, "no applied gain means no undo debit");
  await setMomentum(actor, 6);
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "kill-at-cap"), "at-cap");
  assert.equal(momentum(actor), 6, "the source cap is preserved");
  assert.equal(stored(actor, "at-cap").renewShare, 0);
  backend.restore();
});

test("VSC-ATK22 duplicate reservation, GM handover and durable counter persistence keep one sequence per request", async () => {
  const actor = chargerActor(13), first = creature("Handover A"), second = creature("Handover B");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 3);
  const backend = atomicBackend(actor, { initialCounter: 41 });
  backend.asGM();
  const firstRequest = { requestId: "durable-same-id", turnKey };
  assert.deepEqual(backend.reserve(firstRequest), { requestId: "durable-same-id", confirmSeq: 42, turnMin: 42 });
  assert.deepEqual(backend.reserve(firstRequest), { requestId: "durable-same-id", confirmSeq: 42, turnMin: 42 }, "request-ID retry is idempotent");
  assert.equal(backend.settings.get(ATOMIC_COUNTER), 42, "the counter persisted before the response");
  const originalSet = game.settings.set;
  let reads = 0;
  game.settings.get = (ns, key) => { if (key === "chargerRenewConfirmSeq") reads += 1; return backend.settings.get(`${ns}.${key}`); };
  game.users.activeGM = { id: "gm-2", name: "New GM", isGM: true };
  assert.deepEqual(backend.reserve({ requestId: "handover-next", turnKey }), { requestId: "handover-next", confirmSeq: 43, turnMin: 42 },
    "a GM handover continues the durable counter rather than a local WeakMap");
  assert.equal(reads, 0, "the queue uses durable state, not a per-client sequence cache");
  game.settings.set = originalSet;
  await run(actor, "chargerEvent", atomicKill(actor, first, turnKey, "kill-handover-a"), "durable-same-id");
  await run(actor, "chargerEvent", atomicKill(actor, second, turnKey, "kill-handover-b"), "handover-next");
  assert.equal(momentum(actor), 4);
  assert.equal(stored(actor, "durable-same-id").renewShare, 1);
  assert.equal(stored(actor, "handover-next").renewShare, 0);
  assert.equal(atomicClaim(actor, turnKey, "durable-same-id").confirmSeq, 42);
  assert.equal(atomicClaim(actor, turnKey, "handover-next").confirmSeq, 43);
  assert.equal(backend.settings.get(ATOMIC_COUNTER), 43, "publishing claims never advances the reserved counter again");
  backend.restore();
});

test("VSC-ATK23 GM handover to a separate client realm keeps the persisted Turn anchor and exact undo", async () => {
  const actor = chargerActor(13), first = creature("Cross-realm handover A"), second = creature("Cross-realm handover B");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 3);
  const actors = raceBackend(actor);
  const settings = new Map([[ATOMIC_COUNTER, 41]]);
  const persistedWorld = { flags: { ak5e: {} } };
  const worldUuid = "World.vsc-cross-realm-handover";
  const worldView = () => ({
    documentName: "World", uuid: worldUuid, flags: structuredClone(persistedWorld.flags),
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) setPropertyByPath(persistedWorld, path, structuredClone(value));
      return worldView();
    }
  });
  const originalFromUuid = globalThis.fromUuid;
  const client = (realm, gmId) => {
    const view = actors.viewOf(`#${realm}`);
    const world = worldView();
    const clientGame = { ...game,
      user: { id: gmId, name: gmId, isGM: true, targets: new Set() },
      users: { activeGM: { id: gmId, name: gmId, isGM: true } },
      settings: {
        get: (ns, key) => settings.get(`${ns}.${key}`) ?? false,
        set: async (ns, key, value) => { settings.set(`${ns}.${key}`, value); }
      }, world };
    delete clientGame.socket;
    return { actor: view, game: clientGame };
  };
  const clientA = client("a", "gm-a"), clientB = client("b", "gm-b");
  const inClient = async (selected, callback) => {
    game = selected.game;
    globalThis.fromUuid = async uuid => uuid === worldUuid ? worldView() : originalFromUuid(uuid);
    return callback();
  };
  try {
    // Query-distinct module instances have distinct WeakMaps, just like separate browser realms.
    const featuresA = await import("../scripts/charger-features.mjs?cross-realm-a");
    const featuresB = await import("../scripts/charger-features.mjs?cross-realm-b");
    await inClient(clientA, () => featuresA.registerChargerFeatureHooks());
    await inClient(clientB, () => featuresB.registerChargerFeatureHooks());
    await inClient(clientA, () => run(clientA.actor, "chargerEvent",
      atomicKill(clientA.actor, first, turnKey, "kill-cross-realm-a"), "cross-realm-a"));
    assert.equal(atomicClaim(actor, turnKey, "cross-realm-a").confirmSeq, 42);
    assert.equal(stored(actor, "cross-realm-a").renewShare, 1);
    assert.equal(momentum(actor), 4);

    // Only the persisted backend survives handover: no module realm, game object or actor view is shared.
    await inClient(clientB, () => run(clientB.actor, "chargerEvent",
      atomicKill(clientB.actor, second, turnKey, "kill-cross-realm-b"), "cross-realm-b"));
    assert.equal(settings.get(ATOMIC_COUNTER), 43);
    assert.equal(persistedWorld.flags.ak5e.chargerRenewTurnMin?.[opaqueKey(turnKey)], 42,
      "the new GM reads and preserves the persisted same-Turn minimum");
    assert.equal(atomicClaim(actor, turnKey, "cross-realm-b").confirmSeq, 43);
    assert.equal(stored(actor, "cross-realm-a").renewShare, 1);
    assert.equal(stored(actor, "cross-realm-b").renewShare, 0, "sequence 43 is not the Turn anchor");
    assert.equal(momentum(actor), 4, "handover cannot produce a second same-Turn gain");
    await inClient(clientB, () => vanguardUses.command(clientB.actor, "undoUse", { useId: "cross-realm-b" }, "undo-cross-realm-b"));
    assert.equal(momentum(actor), 4, "non-anchor undo removes zero");
    await inClient(clientB, () => vanguardUses.command(clientB.actor, "undoUse", { useId: "cross-realm-a" }, "undo-cross-realm-a"));
    assert.equal(momentum(actor), 3, "anchor undo removes exactly its recorded gain");
  } finally { actors.restore(); }
});

test("VSC-ATK24 non-GM without a socket stays pending; malformed socket replies never allocate", async () => {
  const actor = chargerActor(13), target = creature("Non-GM pending target");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  const gm = { id: "gm", name: "GM", isGM: true };
  game.users.activeGM = gm;
  game.socket = {
    on() {},
    emit(_event, request, reply) { reply({ requestId: request.requestId, confirmSeq: "forged", turnMin: null }); }
  };
  await setMomentum(actor, 2);
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "non-gm-bad-reply"), "non-gm-bad-reply");
  assert.equal(atomicClaim(actor, turnKey, "non-gm-bad-reply").confirmSeq, -1, "a malformed reply stays pending");
  assert.equal(momentum(actor), 2, "no allocation or grant occurs without a validated GM reservation");
  delete game.socket;
  await run(actor, "chargerEvent", atomicKill(actor, target, turnKey, "non-gm-no-socket"), "non-gm-no-socket");
  assert.equal(atomicClaim(actor, turnKey, "non-gm-no-socket").confirmSeq, -1, "no socket and a non-GM user is pending -1");
  assert.equal(momentum(actor), 2, "a local non-GM cannot allocate seq 1");
  assert.equal(game.settings.get("ak5e", "chargerRenewConfirmSeq"), false, "the shared counter was untouched");
});

test("VSC-ATK25 overlapping separate GM realms serialize durable counter, minimum and grant", async () => {
  const actor = chargerActor(13), first = creature("Parallel realm A"), second = creature("Parallel realm B");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  await setMomentum(actor, 3);
  const actors = raceBackend(actor);
  const worldUuid = "World.vsc-parallel-realms";
  const persistedWorld = { flags: { ak5e: { chargerRenewConfirmSeq: 41 } } };
  let counter = 41, write;
  const worldView = () => ({
    documentName: "World", uuid: worldUuid, flags: structuredClone(persistedWorld.flags),
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    update(changes) {
      const transaction = write.then(async () => {
        await new Promise(resolve => setImmediate(resolve));
        for (const [path, value] of Object.entries(changes)) setPropertyByPath(persistedWorld, path, structuredClone(value));
      });
      write = transaction.catch(() => {});
      return transaction;
    }
  });
  write = Promise.resolve();
  const originalFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => uuid === worldUuid ? worldView() : originalFromUuid(uuid);
  const client = (realm, gmId) => ({
    actor: actors.viewOf(`#${realm}`),
    game: { ...game, user: { id: gmId, isGM: true }, users: { activeGM: { id: gmId } }, world: worldView(),
      settings: { get: () => counter, set: async (_ns, _key, value) => { counter = value; } } }
  });
  const a = client("a", "parallel-gm-a"), b = client("b", "parallel-gm-b");
  try {
    const featuresA = await import("../scripts/charger-features.mjs?parallel-realm-a");
    const featuresB = await import("../scripts/charger-features.mjs?parallel-realm-b");
    game = a.game; featuresA.registerChargerFeatureHooks();
    game = b.game; featuresB.registerChargerFeatureHooks();
    await Promise.all([
      (async () => { game = a.game; return run(a.actor, "chargerEvent", atomicKill(a.actor, first, turnKey, "parallel-a"), "parallel-a"); })(),
      (async () => { game = b.game; return run(b.actor, "chargerEvent", atomicKill(b.actor, second, turnKey, "parallel-b"), "parallel-b"); })()
    ]);
    const firstClaim = atomicClaim(actor, turnKey, "parallel-a"), secondClaim = atomicClaim(actor, turnKey, "parallel-b");
    assert.deepEqual([firstClaim.confirmSeq, secondClaim.confirmSeq].sort((x, y) => x - y), [42, 43]);
    assert.equal(persistedWorld.flags.ak5e.chargerRenewConfirmSeq, 43);
    assert.equal(persistedWorld.flags.ak5e.chargerRenewTurnMin[opaqueKey(turnKey)], 42);
    assert.equal(momentum(actor), 4, "only the durable minimum's claim grants");
    assert.equal(stored(actor, "parallel-a").renewShare + stored(actor, "parallel-b").renewShare, 1);
  } finally { actors.restore(); }
});
