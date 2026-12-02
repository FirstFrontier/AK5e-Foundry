import test from "node:test";
import assert from "node:assert/strict";
import * as charger from "../scripts/charger-features.mjs";
import * as chargerSheet from "../scripts/charger-sheet.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { vanguardExtensionContext, vanguardOwnerControls, checkVanguardTipGrant, vanguardTipGrantSourceKinds } from "../scripts/vanguard-extensions.mjs";
import { getPool, setPool } from "../scripts/resource-pools.mjs";
import { emitAk5eEvent } from "../scripts/trigger-events.mjs";
import { isPlayWarnings } from "../scripts/play-undo.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";

/*
 * VSC rework — frozen contract (SPEC-vanguard-subclasses §VSC, §2; WORKFLOW §3.2).
 * Written from the source (C3:8297-8367) and the nine VSC acceptance criteria, not from the implementation.
 *
 *  AC1 Momentum   AC2 Couch      AC3 Strike      AC4 Marks/Tip   AC5 Unbalancing
 *  AC6 Deathblow/Renewing         AC7 Geirskögul  AC8 collision   AC9 §2 table play
 */

const BRANCH = "subclass-vanguard-charger";
const MOMENTUM = "momentum";
const LIVE = receipt => receipt && receipt.status !== "undone";

function classRecord(id) {
  return CHAPTER_THREE_CLASSES.find(entry => entry.systemData && entry.id === id);
}
function chargerActor(level = 1, { name = "Charger", gm = false, ownership } = {}) {
  const klass = classRecord("class-vanguard"), branch = classRecord(BRANCH);
  assert.ok(klass, "the source catalogue contains the Vanguard class");
  assert.ok(branch, "the source catalogue contains the Charger branch");
  const actor = createTestActor({ name, level, ownership,
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 } } },
    flags: { ak5e: { vanguard: { enabled: true, martialDCAbility: "str" } } } });
  actor.items.set("vanguard-class", createTestItem({ id: "vanguard-class", name: "Vanguard", type: "class",
    system: { levels: level }, flags: { ak5e: { chapterThreeId: "class-vanguard" } } }, actor));
  actor.items.set("vanguard-branch", createTestItem({ id: "vanguard-branch", name: branch.name, type: "subclass",
    system: branch.systemData, flags: { ak5e: { chapterThreeId: BRANCH } } }, actor));
  actor.isOwner = true;
  game.user = gm ? { id: "gm", name: "GM", isGM: true, targets: new Set() } : { id: `owner-${actor.id}`, name: "Owner", isGM: false, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  return actor;
}
function creature(name, hp = 20) {
  return createTestActor({ name, system: { attributes: { hp: { value: hp, max: hp, temp: 0 } } } });
}
function combatWith(...actors) {
  const combat = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = combat;
  return combat;
}
const momentum = actor => getPool(actor, MOMENTUM).value;
const setMomentum = (actor, value) => setPool(actor, MOMENTUM, value);
const projection = actor => charger.chargerProjection(actor);
const receipt = (actor, id) => vanguardUses.receipt(actor, id);
const undo = (actor, useId, operationId) => vanguardUses.command(actor, "undoUse", { useId }, operationId);

let registeredOnce = false;
function registered() {
  charger.registerChargerFeatureHooks();
  chargerSheet.registerChargerVanguardExtension();
  registeredOnce = true;
  void registeredOnce;
  return charger;
}

async function run(actor, command, data = {}, operationId) {
  try { return await vanguardUses.command(actor, command, { confirmed: true, ...data }, operationId); }
  catch (error) {
    if (!isPlayWarnings(error)) throw error;
    return vanguardUses.command(actor, command, { confirmed: true, ...data, overrides: error.warnings.map(warning => warning.id) }, operationId);
  }
}
const warningsOf = (actor, command, data = {}) => vanguardUses.preview(actor, command, { confirmed: true, ...data }).warnings;

async function emit(kind, payload) {
  const result = await emitAk5eEvent(kind, payload);
  assert.equal(result.errors, 0, `${kind} must not raise a handler fault`);
  return result;
}
const hitPayload = (actor, target, id, combat, activityUuid = "Activity.melee") => ({ eventId: `hit:${id}:${target.uuid}`, attackId: id,
  actorUuid: actor.uuid, itemUuid: "Item.charger-weapon", activityUuid, targetUuid: target.uuid, targetUuids: [target.uuid],
  targets: [{ uuid: target.uuid, name: target.name, ac: 12, hit: true }], combatUuid: combat.uuid, round: 1, turn: 0 });
const damagePayload = (actor, target, id, combat, amount = 5) => ({ eventId: `dmg:${id}`, sourceActorUuid: actor.uuid, actorUuid: target.uuid,
  amount, hpBefore: 20, hpAfter: 20 - amount, combatUuid: combat.uuid, round: 1, turn: 0 });
const killPayload = (actor, target, id, combat) => ({ eventId: `kill:${id}`, sourceActorUuid: actor.uuid, actorUuid: target.uuid,
  hpBefore: 5, hpAfter: 0, combatUuid: combat.uuid, round: 1, turn: 0 });
const turnPayload = (actor, id, combat, round) => ({ eventId: `turn:${id}`, actorUuid: actor.uuid, combatantId: `c-${actor.id}`,
  skipped: false, combatUuid: combat.uuid, round, turn: 0 });

function controls(actor) {
  const level = actor.items.getName("Vanguard")?.system?.levels ?? 1;
  const context = vanguardExtensionContext(actor, { branchId: "charger", level, profile: { branchId: "charger", level }, purpose: "controls" });
  return vanguardOwnerControls(context);
}

/** A native Strike whose damage child records a real message; returns the persisted IDs. */
async function recordedStrike(actor, target, operationId, { spend = 5, level = 14 } = {}) {
  void level;
  await setMomentum(actor, spend);
  await run(actor, "chargerMomentousStrike", { activityUuid: "Activity.melee", targetUuid: target.uuid }, operationId);
  const strike = receipt(actor, operationId);
  const message = await ChatMessage.implementation.create({ content: "Strike damage", speaker: { actor: actor.id },
    rolls: [{ total: 30 }],
    flags: { ak5e: { chargerNative: { actorUuid: actor.uuid, useId: strike.id, stage: "damage", activityUuid: "Activity.melee",
      targetUuid: target.uuid, damageType: "slashing" } } } });
  message.documentName = "ChatMessage";
  message.author = game.user.id;
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: message.uuid }, `${operationId}-damage`);
  return { strike, message };
}

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());

/* ---------------------------------------------------------------- AC1/state: canonical projection */

test("VSC-F01 the canonical projection is typed, frozen, complete and a pure read", async () => {
  const actor = chargerActor(4);
  registered();
  const before = structuredClone(actor.flags.ak5e);
  const empty = projection(actor);
  assert.equal(empty.actorUuid, actor.uuid);
  assert.equal(empty.level, 4);
  assert.deepEqual(empty.momentum, { value: 0, max: 6 });
  assert.deepEqual(empty.marks, []);
  assert.deepEqual(empty.tipOpportunities, []);
  assert.equal(empty.movement, null);
  assert.equal(empty.couch, null);
  assert.equal(empty.geirskogulUsed, false);
  assert.ok(Object.isFrozen(empty) && Object.isFrozen(empty.momentum) && Object.isFrozen(empty.native.strikes));
  assert.deepEqual(actor.flags.ak5e, before, "reading the projection writes nothing");

  const target = creature("Marked");
  await run(actor, "chargerEvent", { kind: "movement", eventId: "proj-move", title: "Movement",
    set: { movement: { sourceActorUuid: actor.uuid, feet: 15, straight: true, hostile: true, targetUuid: target.uuid, eventId: "proj-move" } } }, "proj-move-use");
  const typed = projection(actor);
  assert.equal(typed.movement.feet, 15);
  assert.equal(typed.movement.straight, true);
  assert.equal(typed.movement.hostile, true);
  assert.equal(typed.movement.targetUuid, target.uuid);
  assert.ok(Object.isFrozen(typed.movement));

  // Malformed entries are dropped, never coerced into a usable record.
  await actor.update({ "flags.ak5e.charger.marks.bad": { targetUuid: 7 }, "flags.ak5e.charger.marks.zero": "nope",
    "flags.ak5e.charger.tipOpportunities.odd": { eventId: "e", targetUuid: target.uuid, status: "made-up" } });
  const dirty = projection(actor);
  assert.deepEqual(dirty.marks, [], "a Mark without a string target is not a typed Mark");
  assert.deepEqual(dirty.tipOpportunities, [], "an unknown Tip status is not an opportunity");
  assert.equal(dirty.records.marks.bad, undefined, "the writer view drops the same malformed entry");
});

test("VSC-F02 the branch keeps its registration surface and its Charger identity (D17)", async () => {
  registered();
  for (const name of ["registerChargerFeatureHooks", "recordChargerMovement", "chargerPreRollAttack", "chargerPostBuildAttack",
    "chargerPreRollDamage", "chargerProjection"]) {
    assert.equal(typeof charger[name], "function", `charger-features.mjs must keep exporting ${name}`);
  }
  assert.equal(typeof chargerSheet.registerChargerVanguardExtension, "function");
  charger.registerChargerFeatureHooks();
  chargerSheet.registerChargerVanguardExtension();
  const kinds = vanguardTipGrantSourceKinds().filter(kind => kind === "charger-mark");
  assert.equal(kinds.length, 1, "the Charger Tip grant kind is registered exactly once");

  const actor = chargerActor(17);
  const legacyIds = controls(actor).map(control => control.id);
  assert.ok(legacyIds.includes("charger:couch"), "the legacy Charger Couch control ID is preserved");
  const couch = controls(actor).find(control => control.id === "charger:couch");
  assert.equal(couch.command, "chargerCouch");
  assert.equal(couch.label, "Couch");
  // D17: the Martial Acumen weapon property is a different mechanic. There is no generic property command, and the
  // Charger Couch must never be reachable through an Acumen-shaped command name.
  await assert.rejects(() => vanguardUses.command(actor, "couch", { confirmed: true }, "d17-generic"), /Unknown/);
  await assert.rejects(() => vanguardUses.command(actor, "weaponPropertyCouch", { confirmed: true }, "d17-property"), /Unknown/);
  assert.ok(legacyIds.includes("charger:strike") && legacyIds.includes("charger:geirskogul"), "the Charger's own controls remain");
  const level = 17;
  const canonical = vanguardOwnerControls(vanguardExtensionContext(actor, { branchId: BRANCH, level, profile: { branchId: BRANCH, level }, purpose: "controls" }));
  assert.ok(canonical.some(control => control.id === `${BRANCH}:move`), "the canonical branch controls exist beside the legacy descriptors");
  assert.ok(canonical.every(control => control.command === undefined || control.command.startsWith("charger")), "canonical controls never dispatch a non-Charger command");
});

/* ---------------------------------------------------------------- AC1: Momentum lifecycle */

test("VSC-F03 Momentum is gained after initiative, capped at six, and cleared outside combat", async () => {
  const actor = chargerActor(1), bystander = chargerActor(1, { name: "Other" });
  registered();
  const combat = combatWith(actor, bystander);
  await emit("initiative", { eventId: "init-1", actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
  assert.equal(momentum(actor), 1, "+1 Momentum after the initiative roll");
  assert.equal(momentum(bystander), 0, "only the attributed Charger gains it");
  for (let index = 0; index < 9; index++) await emit("initiative", { eventId: `init-cap-${index}`, actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
  assert.equal(momentum(actor), 6, "the source maximum is six");
  assert.equal(projection(actor).momentum.value, 6);
  await emit("combatEnd", { eventId: `end:${combat.uuid}`, combatUuid: combat.uuid, actorUuids: [actor.uuid] });
  assert.equal(momentum(actor), 0, "leaving combat loses all Momentum");
});

test("VSC-F04 a confirmed movement receipt feeds the qualifying hit and is consumed by that attack", async () => {
  const actor = chargerActor(1), target = creature("Hostile");
  registered();
  const combat = combatWith(actor, target);
  await setMomentum(actor, 1);
  const movement = await charger.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true,
    targetUuid: target.uuid, confirmed: true, eventId: "move-lifecycle" });
  assert.ok(movement, "the owner-confirmed movement commits");
  const moveReceipt = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerEvent" && entry.result?.kind === "movement" && entry.result?.eventId === "move-lifecycle").at(-1);
  assert.ok(LIVE(moveReceipt), "the movement attestation has its own receipt");
  assert.equal(typeof moveReceipt.id, "string");
  assert.equal(projection(actor).movement.eventId, "move-lifecycle");

  await emit("hit", hitPayload(actor, target, "attack-lifecycle", combat));
  assert.equal(momentum(actor), 2, "the hostile hit immediately after the attested move gains one");
  assert.equal(projection(actor).movement, null, "the movement witness is consumed by that attack");
  const hitReceipts = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerEvent" && entry.result?.recorded && entry.result?.kind === "hit");
  assert.equal(hitReceipts.length, 1, "the gain is a receipted event");
  assert.match(JSON.stringify(hitReceipts[0].flagChanges ?? []), /lastMovedAttack/, "the hit records the movement/attack link");

  await emit("hit", hitPayload(actor, target, "attack-lifecycle", combat));
  assert.equal(momentum(actor), 2, "a replayed event ID never grants twice");
  await chargeAndHit(actor, target, combat);
});
async function chargeAndHit(actor, target, combat) {
  await charger.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: target.uuid, confirmed: true, eventId: "move-second" });
  await emit("hit", hitPayload(actor, target, "attack-second", combat));
  assert.equal(momentum(actor), 2, "damage taken since the last turn prevents a second gain against the same creature");
}

/* ---------------------------------------------------------------- AC2: Couch */

test("VSC-F05 Couch grants one Momentum, snapshots the pre-gain bonus, and arms only the next Turn's first melee attack", async () => {
  const actor = chargerActor(1);
  registered();
  const combat = combatWith(actor);
  await setMomentum(actor, 2);
  await run(actor, "chargerCouch", {}, "couch-frozen");
  const couch = projection(actor).couch;
  assert.ok(couch, "the projection reports the active Couch");
  assert.equal(couch.bonus, 2, "the bonus is the Momentum held when the Action was used, before Couch's own gain");
  assert.equal(couch.snapshotReading, "beforeGain");
  assert.equal(momentum(actor), 3, "Couch itself grants one");
  assert.match(JSON.stringify(receipt(actor, "couch-frozen")), /Speed 0[\s\S]*10/, "both Speed phases are on the card");

  await emit("turnStart", turnPayload(actor, "couch-turn", combat, 2));
  assert.equal(projection(actor).couch.armedForTurnKey, `${combat.uuid}:2:0`, "the next Turn arms the bonus");
  await run(actor, "chargerCouchSpent", { couchId: "couch-frozen", activityUuid: "Activity.melee" }, "couch-spent-frozen");
  assert.equal(projection(actor).couch.spent, true, "only the first melee attack spends it");
  const spentChildren = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerCouchSpent" && entry.parentUseId === "couch-frozen");
  assert.equal(spentChildren.length, 1);
  await run(actor, "chargerCouchSpent", { couchId: "couch-frozen", activityUuid: "Activity.melee-2" }, "couch-spent-frozen-2");
  const again = vanguardUses.state(actor).undo.filter(entry => entry.command === "chargerCouchSpent" && entry.parentUseId === "couch-frozen");
  assert.equal(again.length, 1, "a second spend is consumed once, never recorded twice");
  assert.equal(projection(actor).couch.spent, true);
});

test("VSC-F06 the after-gain Couch reading is an explicit per-use reading, not a saved default", async () => {
  const actor = chargerActor(1);
  registered();
  combatWith(actor);
  await setMomentum(actor, 2);
  await run(actor, "chargerCouch", { readings: { chargerCouchSnapshot: "afterGain" } }, "couch-after-gain");
  const couch = receipt(actor, "couch-after-gain");
  assert.equal(couch.result.bonus, 3, "the after-gain reading includes Couch's own +1");
  assert.equal(couch.result.snapshotReading, "afterGain");
  assert.equal(couch.readingSource, "player", "it is recorded as the player's reading for this use");
});

/* ---------------------------------------------------------------- AC3/AC6: Strike, Deathblow */

test("VSC-F07 Momentous Strike spends every Momentum, scales the native weapon dice and stays owner-clicked", async () => {
  const actor = chargerActor(14);
  registered();
  await setMomentum(actor, 6);
  const rolls = [];
  const OriginalRoll = globalThis.Roll;
  globalThis.Roll = class CountingRoll extends OriginalRoll {
    constructor(formula, ...args) { rolls.push(formula); super(formula, ...args); }
    async evaluate() { this.total = 9; return this; }
  };
  try {
    await run(actor, "chargerMomentousStrike", {}, "strike-scaling");
    assert.equal(momentum(actor), 0, "the Strike expends all Momentum");
    assert.deepEqual(rolls, [], "confirmation starts no dice");
    assert.match(JSON.stringify(receipt(actor, "strike-scaling")), /6d10/, "level 14 adds one d10 per Momentum spent");
  } finally { globalThis.Roll = OriginalRoll; }
  const typed = projection(actor).native.strikes.at(-1);
  assert.equal(typed.useId, "strike-scaling");
  assert.equal(typed.momentum, 6);
  assert.equal(typed.die, 10);
  assert.equal(typed.damage, null);
});

test("VSC-F08 a native damage roll is recorded once, and undoing the record reopens exactly that one Strike", async () => {
  const actor = chargerActor(14), target = creature("Foe");
  registered();
  combatWith(actor);
  const { strike, message } = await recordedStrike(actor, target, "strike-once");
  const typed = projection(actor).native.strikes.find(entry => entry.useId === strike.id);
  assert.equal(typed.damage.childId, `${strike.id}-damage`);
  assert.equal(typed.damage.total, message.rolls.reduce((sum, roll) => sum + Number(roll.total), 0));
  assert.equal(typed.damage.messageUuid, message.uuid, "the persisted message identity is the dice identity");
  await assert.rejects(() => run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: message.uuid }, "strike-once-damage-2"),
    /already/i, "a second damage record for one Strike is refused");
  await undo(actor, `${strike.id}-damage`, "undo-strike-damage");
  assert.equal(projection(actor).native.strikes.find(entry => entry.useId === strike.id).damage, null, "the record is reopened");
  assert.ok(globalThis.fromUuidSync(message.uuid), "undo never deletes the rolled chat message: dice are immutable facts");
});

test("VSC-F09 Deathblow is a Resistance-only, attack-scoped effect at 5+ Momentum and level 10", async () => {
  const low = chargerActor(10), high = chargerActor(14), early = chargerActor(9);
  registered();
  const target = creature("Resistant");
  const combat = combatWith(low, high, early, target);
  for (const [actor, spend, id] of [[low, 5, "deathblow-low"], [high, 6, "deathblow-high"], [early, 6, "deathblow-early"]]) {
    await setMomentum(actor, spend);
    await run(actor, "chargerMomentousStrike", { activityUuid: `Activity.${id}`, targetUuid: target.uuid }, id);
  }
  assert.equal(projection(low).native.strikes.at(-1).deathblow, true, "level 10 with 5 Momentum is a Deathblow");
  assert.equal(projection(high).native.strikes.at(-1).deathblow, true, "6 Momentum qualifies");
  assert.equal(projection(early).native.strikes.at(-1).deathblow, false, "level 9 never qualifies");
  await setMomentum(low, 4);
  await run(low, "chargerMomentousStrike", {}, "deathblow-four");
  assert.equal(projection(low).native.strikes.at(-1).deathblow, false, "4 Momentum is not a Deathblow");

  // The flag is scoped to this attack's damage roll; DR remains a separate reviewed value.
  const config = { subject: { uuid: "Activity.deathblow-low", actor: low, item: { system: {} }, actionType: "mwak" },
    rolls: [{ parts: ["1d8"], options: {} }], flags: { ak5e: { chargerNative: { actorUuid: low.uuid, useId: "deathblow-low",
      stage: "damage", activityUuid: "Activity.deathblow-low", targetUuid: target.uuid, damageType: "slashing" } } } };
  await globalThis.Hooks.callAll("dnd5e.preRollDamageV2", config, {}, { data: { flags: structuredClone(config.flags) } });
  assert.equal(config.rolls[0].options.flags?.ak5e?.ignoreResistance ?? config.flags.ak5e.ignoreResistance, true,
    "the native damage options carry the Resistance bypass");
  assert.equal(projection(low).records.marks.deathblow, undefined, "Deathblow is not a global damage-reduction rule");
  void combat;
});

/* ---------------------------------------------------------------- AC4: Marks / Tip offer */

test("VSC-F10 marks are per source, re-marking refreshes one source, and a marked kill offers (never auto-rolls) a Tip", async () => {
  const first = chargerActor(4, { name: "First Charger" }), second = chargerActor(4, { name: "Second Charger" });
  const target = creature("Shared target");
  registered();
  const combat = combatWith(first, second, target);
  await emit("hitTaken", damagePayload(first, target, "mark-first", combat));
  await emit("hitTaken", damagePayload(second, target, "mark-second", combat));
  const key = projection(first).marks[0]?.targetUuid;
  assert.equal(key, target.uuid);
  assert.equal(projection(first).marks.length, 1, "the first source holds its own marker");
  assert.equal(projection(second).marks.length, 1, "a second source keeps a separate marker and receipt");

  await emit("hitTaken", damagePayload(first, target, "mark-first-again", combat));
  assert.equal(projection(first).marks.length, 1, "re-marking refreshes; it never stacks a second benefit");
  assert.notEqual(projection(first).marks[0].eventId, "mark-first", "the refreshed marker names the newer event");

  const rolls = [];
  const OriginalRoll = globalThis.Roll;
  globalThis.Roll = class CountingRoll extends OriginalRoll { constructor(f, ...a) { rolls.push(f); super(f, ...a); } async evaluate() { this.total = 3; return this; } };
  try {
    await emit("kill", killPayload(second, target, "kill-shared", combat));
    assert.deepEqual(rolls, [], "a Mark kill offers a Tip; it never auto-rolls the d6");
  } finally { globalThis.Roll = OriginalRoll; }
  const opportunities = projection(second).tipOpportunities.filter(entry => entry.status === "available");
  assert.equal(opportunities.length, 1, "the killer's own source-bound Tip opportunity is recorded");
  const tips = vanguardUses.state(second).undo.filter(entry => entry.command === "tipOfTheSpear");
  assert.equal(tips.length, 0, "the Tip is an offer, not a use");
  const other = projection(first).tipOpportunities.filter(entry => entry.status === "available");
  assert.equal(other.length, 1, "another source's Mark still yields its own opportunity (an other-killer grant)");
  assert.equal(checkVanguardTipGrant("charger-mark", second, "kill:kill-shared", 1).ok, true, "the grant registry validates exactly one use");
  assert.equal(checkVanguardTipGrant("charger-mark", second, "kill:kill-shared", 2).ok, false, "a second grant index is refused");
  assert.equal(checkVanguardTipGrant("charger-mark", second, "invented", 1).ok, false, "an invented event grants nothing");
});

test("VSC-F11 a Mark expires at the Charger's own next Turn start, not at another creature's Turn", async () => {
  const actor = chargerActor(4), target = creature("Marked");
  registered();
  const combat = combatWith(actor, target);
  await emit("hitTaken", damagePayload(actor, target, "mark-expiry", combat));
  await emit("turnStart", { eventId: "other-turn", actorUuid: target.uuid, combatantId: "c-other", skipped: false, combatUuid: combat.uuid, round: 1, turn: 1 });
  assert.equal(projection(actor).marks.length, 1, "another creature's Turn does not expire the Mark");
  await emit("turnStart", turnPayload(actor, "own-turn", combat, 2));
  assert.equal(projection(actor).marks.length, 0, "the source's own next Turn start expires it");
});

/* ---------------------------------------------------------------- AC5: Unbalancing Charge */

test("VSC-F12 Unbalancing Charge gives every creature's attack Advantage against the marked target, not only the Charger's", async () => {
  const actor = chargerActor(4), foe = creature("Marked foe"), ally = creature("Ally");
  registered();
  const combat = combatWith(actor, foe, ally);
  await charger.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid, confirmed: true, eventId: "move-unbalancing" });
  await emit("hit", hitPayload(actor, foe, "attack-unbalancing", combat));
  await emit("hitTaken", damagePayload(actor, foe, "dmg-unbalancing", combat));
  assert.equal(projection(actor).marks[0].advantage, true, "the Mark records the qualifying movement");
  for (const attacker of [ally, actor]) {
    const activity = { uuid: `Activity.${attacker.id}`, actor: attacker, item: { system: {} }, actionType: attacker === ally ? "rwak" : "mwak" };
    const config = { subject: activity, rolls: [{ parts: ["1d20"], options: {} }], ak5eTargetUuid: foe.uuid };
    await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} });
    assert.equal(config.advantage ?? config.rolls[0].options.advantage, true,
      `${attacker.name} has Advantage against the marked creature (any creature, any attack mode)`);
  }
  const other = creature("Not marked");
  const config = { subject: { uuid: "Activity.miss", actor: ally, item: { system: {} }, actionType: "rwak" },
    rolls: [{ parts: ["1d20"], options: {} }], ak5eTargetUuid: other.uuid };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} });
  assert.notEqual(config.advantage ?? config.rolls[0].options.advantage, true, "a different creature is untouched");
});

/* ---------------------------------------------------------------- GM relay harness (parent-authorized): the elected-GM reservation path
 * requires a World document + socket relay. F13/ATK16 keep their exact-once assertions; only the harness
 * gains the relay the architecture requires (same reclassification class as the Tip 1-confirm + Pioneer Recharge updates). */
function installGmRelay(tag) {
  const world = {
    documentName: "World", uuid: `World.vsc-${tag}`, flags: { ak5e: {} },
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) setPropertyByPath(this, path, structuredClone(value));
      return this;
    }
  };
  const listeners = new Map();
  const gm = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  const oldSocket = game.socket, oldWorld = game.world, oldFromUuid = globalThis.fromUuid;
  game.users.activeGM = gm;
  game.world = world;
  game.socket = {
    on(event, listener) { listeners.set(event, listener); },
    async emit(event, request, reply) {
      const user = game.user;
      game.user = gm;
      try { await listeners.get(event)?.(request, reply); }
      finally { game.user = user; }
    }
  };
  globalThis.fromUuid = async uuid => uuid === world.uuid ? world : oldFromUuid(uuid);
  return () => { game.socket = oldSocket; game.world = oldWorld; globalThis.fromUuid = oldFromUuid; };
}

/* ---------------------------------------------------------------- AC6: Renewing Momentum */

test("VSC-F13 Renewing Momentum is once per Turn at level 13 and still capped at six", async () => {
  const actor = chargerActor(13), below = chargerActor(12);
  const restoreRelay = installGmRelay("f13");
  try {
  registered();
  const combat = combatWith(actor, below);
  await setMomentum(actor, 5);
  await emit("kill", killPayload(actor, createTestActor({ name: "A" }), "renew-a", combat));
  assert.equal(momentum(actor), 6, "the first kill on the Turn grants one");
  await emit("kill", killPayload(actor, createTestActor({ name: "B" }), "renew-b", combat));
  assert.equal(momentum(actor), 6, "a second kill on the same Turn grants nothing new");
  await setMomentum(actor, 6);
  await emit("kill", killPayload(actor, createTestActor({ name: "C" }), "renew-c", combat));
  assert.equal(momentum(actor), 6, "the pool cap holds");
  const before = momentum(below);
  await emit("kill", killPayload(below, createTestActor({ name: "D" }), "renew-d", combat));
  assert.equal(momentum(below), before, "Renewing Momentum is not granted below level 13");
  assert.equal(projection(actor).renewTurn, `${combat.uuid}:1:0`, "the once-per-Turn key is durable");
  } finally { restoreRelay(); }
});

/* ---------------------------------------------------------------- AC3: miss refund */

test("VSC-F14 the refund-on-miss reading refunds the spend exactly once and closes the Strike to damage", async () => {
  const actor = chargerActor(14);
  registered();
  combatWith(actor);
  await setMomentum(actor, 5);
  await run(actor, "chargerMomentousStrike", { readings: { chargerMomentumOnMiss: "refundMiss" } }, "strike-miss-refund");
  assert.equal(momentum(actor), 0, "the Strike spends its Momentum");
  await run(actor, "chargerStrikeMiss", { strikeId: "strike-miss-refund" }, "strike-miss-refund-miss");
  assert.equal(momentum(actor), 5, "a confirmed miss refunds the recorded spend");
  assert.equal(projection(actor).native.strikes.at(-1).resolvedMiss, true);
  await assert.rejects(() => run(actor, "chargerStrikeMiss", { strikeId: "strike-miss-refund" }, "strike-miss-refund-miss-2"),
    /once|already|refund/i, "a second refund is refused");
  await assert.rejects(() => run(actor, "chargerStrikeDamage", { useId: "strike-miss-refund", messageUuid: "ChatMessage.none" }, "strike-miss-damage"),
    /miss/i, "damage cannot be recorded after a confirmed miss");
  await undo(actor, "strike-miss-refund-miss", "undo-strike-miss");
  assert.equal(momentum(actor), 0, "undoing the miss restores the exact post-Strike balance, not the refund twice");
});

/* ---------------------------------------------------------------- AC7/AC8: Geirskögul */

test("VSC-F15 Geirskögul is an owner-clicked save plus a child collision command with local validators", async () => {
  const actor = chargerActor(17), foe = creature("Pushed"), other = creature("Crashed");
  registered();
  const combat = combatWith(actor, foe, other);
  await setMomentum(actor, 6);
  await run(actor, "chargerMomentousStrike", { activityUuid: "Activity.geir", targetUuid: foe.uuid }, "strike-geir-frozen");
  const strike = receipt(actor, "strike-geir-frozen");
  const message = await ChatMessage.implementation.create({ content: "hit", speaker: { actor: actor.id }, rolls: [{ total: 31 }],
    flags: { ak5e: { chargerNative: { actorUuid: actor.uuid, useId: strike.id, stage: "damage", activityUuid: "Activity.geir",
      targetUuid: foe.uuid, damageType: "slashing" } } } });
  message.documentName = "ChatMessage"; message.author = game.user.id;
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await run(actor, "chargerStrikeDamage", { useId: strike.id, messageUuid: message.uuid }, "strike-geir-frozen-damage");
  const rolls = [];
  const OriginalRoll = globalThis.Roll;
  globalThis.Roll = class CountingRoll extends OriginalRoll { constructor(f, ...a) { rolls.push(f); super(f, ...a); } async evaluate() { this.total = 8; return this; } };
  try {
    await run(actor, "chargerGeirskogul", { strikeId: strike.id, targetUuid: foe.uuid, martialDcAbility: "str", bodyRemains: false }, "geir-frozen");
    assert.deepEqual(rolls, [], "Geirskögul rolls no dice; the target owner clicks the save");
  } finally { globalThis.Roll = OriginalRoll; }
  const geir = receipt(actor, "geir-frozen");
  assert.equal(geir.result.dc, 17 + 6, "the DC is Martial DC (8 + PB 6 + STR 3) plus the Momentum the Strike consumed");
  assert.equal(geir.saves?.[0]?.ability, "str");
  assert.equal(projection(actor).native.geirskogul.at(-1).useId, "geir-frozen");

  await run(actor, "chargerGeirskogulCollision", { geirskogulId: "geir-frozen", kind: "creature", otherUuid: other.uuid, otherName: other.name,
    ally: false, readings: { chargerCollisionDamage: "rolled" } }, "collision-frozen");
  const collision = receipt(actor, "collision-frozen");
  assert.equal(collision.parentUseId, geir.id, "the collision is a child command of the Geirskögul use");
  assert.equal(projection(actor).native.geirskogul.at(-1).collisions.length, 1, "the projection exposes the child collision");
  assert.equal(Number(collision.result?.amount), Math.floor(31 / 2), "half of the triggering Strike's recorded damage");
  void combat;

  for (const target of [foe, other]) {
    target.applyDamage = async parts => {
      const amount = parts.reduce((sum, part) => sum + Number(part.value ?? 0), 0);
      target.system.attributes.hp.value -= amount;
      return { total: amount };
    };
  }
  const foeBefore = foe.system.attributes.hp.value, otherBefore = other.system.attributes.hp.value;
  await run(actor, "chargerCollisionApply", { collisionId: "collision-frozen", reviewedDR: 0, readings: { chargerCollisionRounding: "floor" } }, "collision-frozen-apply");
  assert.ok(foe.system.attributes.hp.value < foeBefore, "the pushed creature takes the reviewed collision damage");
  assert.ok(other.system.attributes.hp.value < otherBefore, "the crashed-into creature takes it too");
  const applied = receipt(actor, "collision-frozen-apply");
  const entry = applied.targets.find(target => target.uuid === foe.uuid);
  assert.ok(entry, "the applied entry is recorded per target");

  // VSE relay revert must run the plan's mandatory validateRevert: a tampered entry value is refused.
  const gm = { id: "gm", name: "GM", isGM: true };
  const raw = actor.flags.ak5e.vanguardUses.undo.find(item => item.id === applied.id);
  const rawEntry = raw.targets.find(target => target.uuid === foe.uuid);
  const original = rawEntry.parts[0].value;
  rawEntry.parts[0].value = 999;
  await assert.rejects(() => vanguardUses.relayedTargetChange(actor, "revert", { useId: applied.id, targetUuid: foe.uuid, targetKey: "pushed" }, gm),
    /reverse|not one/i, "a forged revert entry is refused locally and through the relay");
  rawEntry.parts[0].value = original;
  const reverted = await vanguardUses.relayedTargetChange(actor, "revert", { useId: applied.id, targetUuid: foe.uuid, targetKey: "pushed" }, gm);
  assert.deepEqual(reverted, { restored: true }, `a valid revert must restore, not conflict: ${JSON.stringify(reverted)}`);
  assert.equal(foe.system.attributes.hp.value, foeBefore, "a valid revert restores the exact before-HP");
});

import { opaqueKey } from "../scripts/operation-kernel.mjs";
import { setPropertyByPath } from "./base-classes-fixture.mjs";

/* ---------------------------------------------------------------- append-only cross-realm storage fixture */

test("VSC-F16 a non-GM socket reservation persists its Turn minimum in World flags", async () => {
  const actor = chargerActor(13), target = creature("Socket Renew target");
  const combat = combatWith(actor), turnKey = `${combat.uuid}:1:0`;
  const world = {
    documentName: "World", uuid: "World.vsc-f16", flags: { ak5e: {} },
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) setPropertyByPath(this, path, structuredClone(value));
      return this;
    }
  };
  const listeners = new Map();
  const gm = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  game.users.activeGM = gm;
  game.world = world;
  game.socket = {
    on(event, listener) { listeners.set(event, listener); },
    async emit(event, request, reply) {
      const user = game.user;
      game.user = gm;
      try { await listeners.get(event)?.(request, reply); }
      finally { game.user = user; }
    }
  };
  const originalFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => uuid === world.uuid ? world : originalFromUuid(uuid);
  try {
    registered();
    await setMomentum(actor, 2);
    await run(actor, "chargerEvent", {
      confirmed: true, kind: "kill", eventId: "f16-renew", title: "Creature reduced to 0 Hit Points", sourceKill: true,
      renewTurnKey: turnKey, set: { lastKill: { eventId: "f16-renew", targetUuid: target.uuid, turnKey } },
      summary: `${target.name} was reduced to 0 Hit Points.`
    }, "f16-renew");
    assert.equal(momentum(actor), 3);
    assert.equal(world.flags.ak5e.chargerRenewTurnMin[opaqueKey(turnKey)], 1,
      "the elected GM persisted the first reservation's Turn minimum");
    assert.equal(game.user.id, `owner-${actor.id}`, "the player requester is restored after the relay");
  } finally { game.world = undefined; }
});
