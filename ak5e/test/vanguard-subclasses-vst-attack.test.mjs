/**
 * VST attack tests — adversarial inputs, races, undo and the friends-table boundary.
 *
 * Each guard added in tactician-rules/features/sheet has a negative test. Race tests are
 * same-client/operation-id and duplicate-key races (DECISIONS 2026-11-27: no crypto,
 * no forgery proofs; receipts and public conflict cards are the defence).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { vanguardExtensionContext, vanguardOwnerControls, checkVanguardTipGrant } from "../scripts/vanguard-extensions.mjs";
import { getPool, setPool } from "../scripts/resource-pools.mjs";
import { grantExtraReaction } from "../scripts/trigger-events.mjs";
import { tacticianMaximumDamage, tacticianPlanPreview, TACTICIAN_TACTICS } from "../scripts/tactician-rules.mjs";
import {
  registerTacticianFeatureHooks, useTacticianTactic, respondTacticianTactic, tacticianZones
} from "../scripts/tactician-features.mjs";
import { registerTacticianVanguardExtension } from "../scripts/tactician-sheet.mjs";
import { undoVanguardRecipientAction } from "../scripts/vanguard-recipient-actions.mjs";

const TACTICIAN_ID = "subclass-vanguard-tactician";
const PLAYER = { id: "player", name: "Player", isGM: false, targets: new Set() };

test.beforeEach(() => setupFoundryGlobals({ user: PLAYER }));
test.afterEach(() => teardownFoundryGlobals());

function vanguard(level = 5) {
  const classItem = createTestItem({ name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: "class-vanguard" } } });
  const branchData = CHAPTER_THREE_CLASSES.find(entry => entry.id === TACTICIAN_ID);
  const actor = createTestActor({ name: "Tactician", items: [classItem,
    createTestItem({ name: branchData.name, type: "subclass", system: branchData.systemData,
      flags: { ak5e: { chapterThreeId: TACTICIAN_ID } } })],
  system: { attributes: { prof: 2 + Math.floor((level - 1) / 4), hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
    abilities: { int: { value: 16, mod: 3 }, wis: { value: 12, mod: 1 } } },
  flags: { ak5e: { vanguard: { enabled: true } } } });
  actor.isOwner = true;
  return actor;
}
function registered() {
  registerTacticianFeatureHooks();
  registerTacticianVanguardExtension();
}
function ally(name = "Ally", data = {}) {
  const actor = createTestActor({ name, ...data });
  game.actors.set(actor.id, actor);
  return actor;
}
function combat(actors = []) { const fight = createTestCombat(actors, { started: true, round: 1, turn: 0 }); game.combat = fight; return fight; }
const planData = { confirmed: true, name: "Ambush", scope: "creature", subject: "Redcloak captain",
  details: ["scarred hand", "grey cloak"], familiarity: { attested: true } };
const zoneData = { confirmed: true, action: "place", zoneKey: "zone-a", sceneUuid: "Scene.main",
  point: { x: 10, y: 10 }, anchorMode: "follow", designation: "combinedAction", nonoverlapAttested: true, overrides: [] };

/* ------------------------------------------------------------ plan guards */

test("vst-atk01-plan-payload-guards-reject-malformed-input-without-writing", async () => {
  registered();
  const actor = vanguard(5);
  const before = JSON.stringify(actor.flags);
  assert.throws(() => tacticianPlanPreview(actor, null), /must be an object/, "the pure preview owns the non-object guard");
  assert.throws(() => tacticianPlanPreview(actor, []), /must be an object/);
  const cases = [
    [{ ...planData, name: "  " }, /name of 1–80/],
    [{ ...planData, name: "x".repeat(81) }, /name of 1–80/],
    [{ ...planData, scope: "planet" }, /creature or a location/],
    [{ ...planData, subject: "" }, /Name the creature or location/],
    [{ ...planData, details: ["only one"] }, /two distinguishing features/],
    [{ ...planData, details: ["a", 7] }, /1–200 characters/],
    [{ ...planData, details: ["a", "b", "c", "d", "e"] }, /at most four/],
    [{ ...planData, familiarity: { attested: false } }, /familiarity/],
    [{ ...planData, scope: "location", details: [] }, /map or geography/]
  ];
  let index = 0;
  for (const [data, pattern] of cases) {
    index += 1;
    await assert.rejects(() => vanguardUses.command(actor, "tacticianPlanCreate", data, `bad-${index}`), pattern);
  }
  assert.equal(JSON.stringify(actor.flags), before, "no failed payload wrote anything");
  assert.throws(() => tacticianPlanPreview(actor, { ...planData, name: "" }), /name of 1–80/, "the pure preview repeats the same guard");
});

test("vst-atk02-plan-cap-is-refused-atomically-and-the-discard-must-be-recorded", async () => {
  registered();
  const actor = vanguard(5);
  for (const id of ["p1", "p2", "p3"]) await vanguardUses.command(actor, "tacticianPlanCreate", { ...planData, overrides: ["onePerLR"] }, id);
  assert.equal(vanguardUses.state(actor).data.tactician.plans.length, 3);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianPlanCreate", { ...planData, overrides: ["onePerLR"] }, "p4"), /full \(3\)/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianPlanCreate", { ...planData, discardPlanId: "nope" }, "p5"), /not in this character/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianPlanCreate", { ...planData, discardPlanId: "constructor" }, "p6"), /not in this character|full/);
  assert.equal(vanguardUses.state(actor).data.tactician.plans.length, 3, "no silent eviction and no overflow");
});

/* ----------------------------------------------------------- tactic guards */

test("vst-atk03-tactic-input-guards-cover-ids-keys-recipients-cost-and-communication", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally();
  combat([actor]);
  const base = { confirmed: true, tacticId: "charge", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "slot-1" }] };
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, tacticId: "teleport" }, "t-bad-1"), /registered Tactician Tactic/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, tacticId: "constructor" }, "t-bad-2"), /registered Tactician Tactic/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, costType: "free" }, "t-bad-3"), /Action or a Bonus Action/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, communication: "telepathy" }, "t-bad-4"), /audio, visual, radio/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, recipients: [{ uuid: target.uuid }, { uuid: target.uuid }] }, "t-bad-5"), /duplicate/i);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, recipients: [{ uuid: target.uuid, key: "bad key!" }] }, "t-bad-6"), /stable key/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, recipients: [{ uuid: "" }] }, "t-bad-7"), /creature UUID/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...base, recipients: Array.from({ length: 13 }, (_, index) => ({ uuid: `A.${index}` })) }, "t-bad-8"), /twelve/);
  assert.equal(getPool(actor, "acumen").value, 6, "every rejected use left the pool untouched");
});

test("vst-atk04-acumen-shortfall-clamps-at-zero-and-records-actual-versus-requested", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally();
  combat([actor]);
  await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "focusFire", costType: "action",
    communication: "audio", recipients: [{ uuid: target.uuid, key: "s1" }], overrides: ["shortfall", "level", "settlement"] }, "ff-1");
  assert.equal(getPool(actor, "acumen").value, 2, "6 − 4");
  setPool(actor, "acumen", 1);
  const receipt = vanguardUses.receipt(actor, "ff-1");
  void receipt;
  const result = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "charge", costType: "action",
    communication: "audio", recipients: [{ uuid: target.uuid, key: "s2" }], overrides: ["once", "shortfall"] }, "ff-2");
  assert.equal(result.cost, 3);
  const stored = vanguardUses.receipt(actor, "ff-2");
  const resource = stored.resources[0];
  assert.equal(resource.requested, 3);
  assert.equal(resource.actual, 1);
  assert.equal(resource.after, 0);
  assert.equal(resource.shortfall, 2);
  assert.equal(getPool(actor, "acumen").value, 0, "zero-clamped");
});

test("vst-atk05-replays-are-idempotent-and-a-changed-payload-is-rejected", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally();
  combat([actor]);
  const data = { confirmed: true, tacticId: "moveUp", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "slot-1" }] };
  const first = await vanguardUses.command(actor, "tacticianTactic", data, "same-op");
  const second = await vanguardUses.command(actor, "tacticianTactic", data, "same-op");
  assert.deepEqual(second, first);
  assert.equal(getPool(actor, "acumen").value, 5, "one spend only");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { ...data, tacticId: "charge" }, "same-op"), /different choices/);
  assert.equal(getPool(actor, "acumen").value, 5);
});

test("vst-atk06-undo-refunds-the-actual-spend-once", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally();
  combat([actor]);
  await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "charge", costType: "action",
    communication: "audio", recipients: [{ uuid: target.uuid, key: "s1" }] }, "undo-1");
  assert.equal(getPool(actor, "acumen").value, 3);
  await vanguardUses.command(actor, "undoUse", { useId: "undo-1" }, "undo-1u");
  assert.equal(getPool(actor, "acumen").value, 6, "the full 3 is refunded");
  await vanguardUses.command(actor, "undoUse", { useId: "undo-1" }, "undo-1u2");
  assert.equal(getPool(actor, "acumen").value, 6, "repeat undo never doubles the refund");
});

/* ------------------------------------------------------------- zone guards */

test("vst-atk07-zone-guards-reject-duplicates-bad-geometry-and-missing-readings", async () => {
  registered();
  const actor = vanguard(5);
  await vanguardUses.command(actor, "tacticianZone", zoneData, "z1");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", zoneData, "z2"), /already active/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, action: "explode" }, "z3"), /place, dismiss, or refresh/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "" }, "z4"), /stable key/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "z5", point: { x: "left", y: 3 } }, "z5"), /placement point/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "z6", anchorMode: "hover" }, "z6"), /follow the source token|grounded-fixed/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "z7", designation: "nope" }, "z7"), /create\+designate|free-placement/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "z8", sceneUuid: "" }, "z8"), /Choose the scene/);
  // A dismissed zone can be refreshed, but a never-recorded key cannot.
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "dismiss", zoneKey: "ghost" }, "z9"), /not recorded/);
  const dismissed = await vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "dismiss", zoneKey: "zone-a" }, "z10");
  assert.equal(dismissed.dismissed, true);
  const refreshed = await vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "refresh", zoneKey: "zone-a" }, "z11");
  assert.equal(refreshed.action, "refresh");
  assert.equal(tacticianZones(actor).find(zone => zone.key === "zone-a").status, "active");
});

test("vst-atk08-strategy-guards-reject-unknown-strategies-absent-zones-and-orphan-inheritance", async () => {
  registered();
  const actor = vanguard(10);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "none", strategyId: "chokePoint" }, "s1"), /active Strategic Zone/);
  await vanguardUses.command(actor, "tacticianZone", zoneData, "z1");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-a", strategyId: "teleport" }, "s2"), /registered Tactician Strategy/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-a", strategyId: "chokePoint", reading: "sideways" }, "s3"), /direct application|inheritance/);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-a", strategyId: "chokePoint", reading: "inherited" }, "s4"), /connected zone/);
});

/* ------------------------------------------------------- reaction / tip guards */

test("vst-atk09-an-unwritable-ally-is-recorded-not-fabricated", async () => {
  registered();
  const actor = vanguard(13);
  const target = ally("Blocked ally");
  target.isOwner = false;
  target.testUserPermission = () => false;
  target.update = async () => { throw new Error("blocked write"); };
  combat([actor]);
  const result = await vanguardUses.command(actor, "tacticianWellDrilled", { confirmed: true, recipientUuid: target.uuid,
    stackReading: "noStack", overrides: ["recipient"] }, "wd-1");
  assert.equal(result.applied, false, "no fabricated Reaction grant");
  assert.ok(vanguardUses.receipt(actor, "wd-1").manualSteps.some(step => /track it manually/.test(step)));
});

test("vst-atk10-tip-grants-refuse-non-reaction-declines-and-undone-replies", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally("Ally");
  combat([actor]);
  await vanguardUses.command(actor, "tacticianZone", zoneData, "z1");
  await useTacticianTactic(actor, { tacticId: "pincerManoeuvre", costType: "action", communication: "audio", zoneKey: "zone-a",
    recipients: [{ uuid: target.uuid, key: "slot-1" }] }, "tip-tactic-1");
  const declined = await respondTacticianTactic(target, { sourceActorUuid: actor.uuid, useId: "tip-tactic-1", key: "slot-1",
    choice: "decline", operationId: "r-decline", confirmed: true });
  assert.equal(declined.tip.eligible, false);
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "r-decline", 1).ok, false);
  // One invitation takes one response: undo the decline, then accept with a real Reaction.
  await undoVanguardRecipientAction(target, { operationId: "r-decline" });
  await grantExtraReaction(target, { id: "extra", count: 1, restrictedTo: [`source:${actor.uuid}`], atTurnStart: "expire" });
  await respondTacticianTactic(target, { sourceActorUuid: actor.uuid, useId: "tip-tactic-1", key: "slot-1",
    choice: "accept", operationId: "r-accept", confirmed: true });
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "r-accept", 1).ok, true);
  await undoVanguardRecipientAction(target, { operationId: "r-accept" });
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "r-accept", 1).ok, false);
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "missing", 1).ok, false);
});

test("vst-atk11-maximum-damage-rejects-malformed-and-nonlinear-terms", () => {
  assert.throws(() => tacticianMaximumDamage([]), /no damage terms/);
  assert.throws(() => tacticianMaximumDamage([null]), /must be an object/);
  const badFlat = tacticianMaximumDamage([{ flat: "lots" }]);
  assert.equal(badFlat.supported, false, "a malformed flat term is unsupported, never silently zero");
  assert.equal(tacticianMaximumDamage([{ count: -1, faces: 6 }]).supported, false);
  assert.equal(tacticianMaximumDamage([{ count: 0.5, faces: 6 }]).supported, false);
  assert.equal(tacticianMaximumDamage([{ count: 1, faces: 0 }]).supported, false);
  const unsupported = tacticianMaximumDamage([{ count: 1, faces: 6 }, { count: 2, faces: -2 }]);
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.total, null);
  assert.equal(unsupported.parts.length, 1, "the supported breakdown is still visible");
});

test("vst-atk12-checkmate-and-level-gates-warn-never-silently-pass", async () => {
  registered();
  const low = vanguard(1);
  combat([low]);
  await assert.rejects(() => vanguardUses.command(low, "tacticianCheckmate", { confirmed: true, attackId: "a1", basis: "zone" }, "c1"), /level 17/);
  await assert.rejects(() => vanguardUses.command(low, "tacticianCheckmate", { confirmed: true, attackId: "", basis: "zone" }, "c2"), /attack identity/);
  await assert.rejects(() => vanguardUses.command(low, "tacticianCheckmate", { confirmed: true, attackId: "a1", basis: "ally" }, "c3"), /inside the zone or as part/);
  const weak = await vanguardUses.command(low, "tacticianCheckmate", { confirmed: true, attackId: "a1", basis: "tactic", overrides: ["level"] }, "c4");
  assert.equal(weak.critical, true, "a legal low-level override is public, never blocked");
  await assert.rejects(() => vanguardUses.command(vanguard(1), "tacticianTactic", { confirmed: true,
    tacticId: "shieldWall", costType: "action", communication: "audio", recipients: [] }, "tactic-low"), /level 13/);
});

test("vst-atk13-no-tactician-path-persists-dice-or-sends-crypto", async () => {
  registered();
  const actor = vanguard(17);
  const target = ally();
  combat([actor]);
  await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "shieldWall", costType: "bonus",
    communication: "visual", recipients: [{ uuid: target.uuid, key: "s1" }] }, "dice-1");
  await vanguardUses.command(actor, "tacticianCheckmate", { confirmed: true, attackId: "a1", basis: "zone" }, "dice-2");
  for (const id of ["dice-1", "dice-2"]) {
    const receipt = vanguardUses.receipt(actor, id);
    assert.equal(receipt.formula, undefined);
    assert.equal(receipt.roll, undefined);
    assert.equal(receipt.rollHistory, undefined);
  }
  const sources = ["tactician-rules.mjs", "tactician-features.mjs", "tactician-sheet.mjs"]
    .map(name => readFileSync(new URL(`../scripts/${name}`, import.meta.url), "utf8")).join("\n");
  assert.equal(/node:crypto|createHmac|createHash|subtle\.digest/.test(sources), false, "friends-table scope: no crypto proofs");
  assert.equal(/TODO|FIXME|console\.log\(/.test(sources), false, "no debug or TODO output");
});

test("vst-atk14-two-clients-cannot-double-book-one-zone-key-or-one-offer", async () => {
  registered();
  const actor = vanguard(5);
  const target = ally();
  combat([actor]);
  const [first, second] = await Promise.allSettled([
    vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "race" }, "race-a"),
    vanguardUses.command(actor, "tacticianZone", { ...zoneData, zoneKey: "race" }, "race-b")
  ]);
  assert.equal(first.status, "fulfilled");
  assert.ok(second.status === "rejected" || second.value, "the per-actor serializer decides one winner");
  const zones = tacticianZones(actor).filter(zone => zone.key === "race" && zone.status === "active");
  assert.equal(zones.length, 1, "no duplicate zone");
  const offer = await useTacticianTactic(actor, { tacticId: "moveUp", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "s1" }] }, "offer-race");
  assert.equal(offer.invitations.length, 1);
  const again = await useTacticianTactic(actor, { tacticId: "moveUp", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "s1" }] }, "offer-race");
  assert.equal(again.invitations.length, 1);
  assert.equal(again.invitations[0].id, offer.invitations[0].id, "the deterministic offer id is stable");
  assert.equal(vanguardUses.receipt(actor, "offer-race").resources[0].actual, 1, "the replay did not spend again");
});

test("vst-atk15-sheet-controls-never-render-for-another-branch-or-an-unregistered-kind", () => {
  registered();
  const actor = vanguard(17);
  const chargerContext = vanguardExtensionContext(actor, { branchId: "subclass-vanguard-charger", level: 17 });
  assert.deepEqual(vanguardOwnerControls(chargerContext), []);
  const descriptors = vanguardOwnerControls(vanguardExtensionContext(actor, { branchId: TACTICIAN_ID, level: 17,
    profile: { branchId: TACTICIAN_ID, level: 17 }, purpose: "controls" }));
  assert.ok(descriptors.length > 0);
  assert.ok(descriptors.every(descriptor => descriptor.id.startsWith(`${TACTICIAN_ID}:`)));
  assert.ok(descriptors.every(descriptor => descriptor.kind === "dialog" || descriptor.kind === "use"));
  assert.ok(descriptors.every(descriptor => TACTICIAN_TACTICS.length === 10 && /^C3:/.test(TACTICIAN_TACTICS[0].source)));
});

/* ------------------------------------------------- strategy execution */

// Confirmed command with warnings overridden by id; no assertion relies on the override path.
async function run(actor, name, data, operationId) {
  try { return await vanguardUses.command(actor, name, { confirmed: true, ...data }, operationId); }
  catch (error) {
    if (!Array.isArray(error?.warnings)) throw error;
    return vanguardUses.command(actor, name, { confirmed: true, ...data, overrides: error.warnings.map(warning => warning.id) }, operationId);
  }
}

async function zoneWithStrategy(actor, strategyId, tag, actorLevel) {
  const zoneKey = `zone-${tag}`;
  await run(actor, "tacticianZone", { ...zoneData, zoneKey }, `zone-${tag}`);
  await run(actor, "tacticianStrategy", { zoneKey, strategyId }, `strategy-${tag}`);
  return zoneKey;
}

// New Strategy-execution tests import their surface lazily so the frozen header above stays byte-identical.
const features = () => import("../scripts/tactician-features.mjs");
const emit = async (kind, payload) => (await import("../scripts/trigger-events.mjs")).emitAk5eEvent(kind, payload);

const strategyEntries = async (actor, zoneKey) => (await features()).tacticianStrategyLog(actor)[zoneKey] ?? [];

test("vst-atk16-strategy-consumers-turn-the-seven-descriptors-into-validated-outputs", async () => {
  const { tacticianChokePointCost, tacticianElasticDefenceSave, tacticianEncirclementDamage, tacticianRaidOutput,
    tacticianRankFightingResponders, tacticianStrengthInNumbersCap, tacticianSuperiorFirepowerOutput } = await features();
  assert.deepEqual(tacticianChokePointCost({ feet: 15 }), { effect: "difficultTerrain", appliesTo: "creature",
    multiplier: 2, movementCostFeet: 30, scope: "connectedSameStrategy", expiry: "targetTurnStart" });
  assert.deepEqual(tacticianElasticDefenceSave({ ability: "dex", area: true, movementLeavesArea: true }),
    { effect: "areaSaveEscape", ability: "dex", area: true, choices: ["move", "save"], outcome: "success",
      automaticSuccess: true, autoRoll: false });
  assert.equal(tacticianEncirclementDamage({ amount: 21, reduction: 5, resistance: true, alliesReaching: 2 }).final, 10,
    "DR is ignored while Resistance still halves the combined instance");
  assert.equal(tacticianEncirclementDamage({ amount: 21, reduction: 5, resistance: true, alliesReaching: 1 }).applied, false);
  assert.equal(tacticianRaidOutput({ speed: 30 }).speed, 40);
  assert.equal(tacticianRaidOutput({ speed: 30, targetSizeDelta: 2 }).knockback.eligible, false);
  assert.deepEqual(tacticianRankFightingResponders({ attackerFeet: 10, allyFeet: 5, responders: [
    { uuid: "u1", reachFeet: 10 }, { uuid: "u2", reachFeet: 5 }] }).eligible.map(entry => entry.uuid), ["u1"]);
  assert.equal(tacticianStrengthInNumbersCap({ baseCap: 1 }).cap, 2);
  assert.equal(tacticianSuperiorFirepowerOutput({ attackedSinceLastTurnEnd: true, alreadyAdvantaged: true }).rider.dice, "1d8");
  assert.equal(tacticianSuperiorFirepowerOutput({ attackedSinceLastTurnEnd: false }).applied, false);
  // Every guard rejects malformed input instead of defaulting it.
  assert.throws(() => tacticianChokePointCost({ feet: 0 }), /whole number of feet greater than 0/);
  assert.throws(() => tacticianChokePointCost({ feet: "15" }), /whole number of feet greater than 0/);
  assert.throws(() => tacticianElasticDefenceSave({ area: false }), /area effect/);
  assert.throws(() => tacticianEncirclementDamage({ amount: 1.5 }), /whole number of 0 or more/);
  assert.throws(() => tacticianEncirclementDamage({ amount: 5, alliesReaching: -1 }), /allies reaching/);
  assert.throws(() => tacticianRaidOutput({ speed: -30 }), /Speed as a whole number/);
  assert.throws(() => tacticianRankFightingResponders({ attackerFeet: 5, allyFeet: 5, responders: [{ uuid: "u1" }] }), /reach in whole feet/);
  assert.throws(() => tacticianRankFightingResponders({ attackerFeet: 5, allyFeet: 5,
    responders: [{ uuid: "u1", reachFeet: 5 }, { uuid: "u1", reachFeet: 5 }] }), /duplicate responding allies/);
  assert.throws(() => tacticianSuperiorFirepowerOutput({ attackedSinceLastTurnEnd: "yes" }), /Confirm whether/);
});

test("vst-atk17-strength-in-numbers-really-adds-one-recipient-to-a-single-target-tactic", async () => {
  registered();
  const actor = vanguard(13);
  const allyA = ally("Ally A"), allyB = ally("Ally B");
  combat([actor]);
  const plain = vanguardUses.preview(actor, "tacticianTactic", { confirmed: true, tacticId: "finishThem",
    costType: "action", communication: "visual", recipients: [{ uuid: allyA.uuid, key: "s1" }, { uuid: allyB.uuid, key: "s2" }] });
  assert.ok(plain.warnings.some(warning => warning.id === "recipientCap"), "two recipients are over the base single cap");
  const zoneKey = await zoneWithStrategy(actor, "strengthInNumbers", "sin");  const withStrategy = vanguardUses.preview(actor, "tacticianTactic", { confirmed: true, tacticId: "finishThem",
    costType: "action", communication: "visual", zoneKey,
    recipients: [{ uuid: allyA.uuid, key: "s1" }, { uuid: allyB.uuid, key: "s2" }] });
  assert.ok(!withStrategy.warnings.some(warning => warning.id === "recipientCap"), "the Strategy raises the cap to two");
  const receipt = await run(actor, "tacticianTactic", { tacticId: "finishThem", costType: "action", communication: "visual",
    zoneKey, recipients: [{ uuid: allyA.uuid, key: "s1" }, { uuid: allyB.uuid, key: "s2" }] }, "sin-tactic");
  assert.equal(receipt.effects.strengthInNumbers.amount, 1);
  assert.equal(receipt.effects.strengthInNumbers.cap, 2);
  assert.equal(receipt.strategy.id, "strengthInNumbers");
  // The consumer dispatch reads the Strategy actually applied to that zone.
  const { tacticianStrategyConsume } = await features();
  assert.equal(tacticianStrategyConsume(actor, { zoneKey, input: { baseCap: 1 } }).cap, 2);
  await assert.rejects(async () => tacticianStrategyConsume(actor, { zoneKey: "zone-none", input: {} }), /Apply a Strategy/);
});

test("vst-atk18-encirclement-changes-the-focus-fire-combined-damage-instance", async () => {
  registered();
  const actor = vanguard(13);
  const allyA = ally("Ally A");
  combat([actor]);
  const zoneKey = await zoneWithStrategy(actor, "encirclement", "enc");
  await run(actor, "tacticianTactic", { tacticId: "focusFire", costType: "action", communication: "audio", zoneKey,
    recipients: [{ uuid: allyA.uuid, key: "s1" }] }, "enc-focus");
  const settled = await run(actor, "tacticianTactic", { tacticId: "focusFire", settleUseId: "enc-focus",
    combinedDamage: 21, reduction: 5, resistance: true, damageType: "piercing", alliesReaching: 2 }, "enc-settle");
  assert.equal(settled.settlement.resolution.applied, true);
  assert.equal(settled.settlement.resolution.final, 10, "DR 5 ignored, Resistance still halves 21");
  assert.equal(settled.settlement.total, 21, "the recorded combined total is unchanged");
  assert.match(vanguardUses.receipt(actor, "enc-settle").manualSteps[0], /ignoring DR: 10/);
  // Malformed settlement input is rejected before any damage is resolved.
  await run(actor, "tacticianTactic", { tacticId: "focusFire", costType: "action", communication: "audio", zoneKey,
    recipients: [{ uuid: allyA.uuid, key: "s3" }] }, "enc-focus-b");
  await assert.rejects(async () => run(actor, "tacticianTactic", { tacticId: "focusFire", settleUseId: "enc-focus-b",
    combinedDamage: 21, reduction: "five" }, "enc-bad"), /whole number of 0 or more/);
  // A second zone without Encirclement settles the plain total.
  const plainZone = await run(actor, "tacticianZone", { ...zoneData, zoneKey: "zone-plain" }, "zone-plain");
  assert.equal(plainZone.zoneKey, "zone-plain");
  await run(actor, "tacticianTactic", { tacticId: "focusFire", costType: "action", communication: "audio", zoneKey: "zone-plain",
    recipients: [{ uuid: allyA.uuid, key: "s2" }] }, "plain-focus");
  const plain = await run(actor, "tacticianTactic", { tacticId: "focusFire", settleUseId: "plain-focus",
    combinedDamage: 21, reduction: 5 }, "plain-settle");
  assert.equal(plain.settlement.resolution, undefined);
});

test("vst-atk19-choke-point-records-only-hits-inside-the-zone-cube", async () => {
  registered();
  const actor = vanguard(10);
  const enemy = ally("Raider"), far = ally("Far Raider");
  const zoneKey = await zoneWithStrategy(actor, "chokePoint", "choke");
  const near = { positions: { [enemy.uuid]: { x: 10, y: 10 }, [actor.uuid]: { x: 10, y: 10 } } };
  const result = await emit("hitTaken", { eventId: "choke-hit", actorUuid: enemy.uuid, sourceActorUuid: actor.uuid,
    amount: 7, hostile: true, round: 1, turn: 0, ...near });
  assert.equal(result.errors, 0);
  const entry = (await strategyEntries(actor, zoneKey)).find(item => item.eventId === "choke-hit");
  assert.equal(entry.kind, "difficultTerrain");
  assert.equal(entry.targetUuid, enemy.uuid);
  assert.equal(entry.movementMultiplier, 2);
  assert.equal(entry.expiry, "targetTurnStart");
  // A hostile hit outside the 15-foot cube is ignored, even with the same Strategy live.
  await emit("hitTaken", { eventId: "choke-far", actorUuid: far.uuid, sourceActorUuid: actor.uuid,
    amount: 7, hostile: true, positions: { [far.uuid]: { x: 1000, y: 1000 }, [actor.uuid]: { x: 10, y: 10 } } });
  assert.equal((await strategyEntries(actor, zoneKey)).filter(item => item.eventId === "choke-far").length, 0,
    "a hostile hit outside the zone is not Choke Point terrain");
  await emit("hitTaken", { eventId: "choke-ally", actorUuid: enemy.uuid, amount: 7, hostile: false, ...near });
  assert.equal((await strategyEntries(actor, zoneKey)).filter(item => item.eventId === "choke-ally").length, 0,
    "an ally hit inside the zone is not treated as the hostile");
});

test("vst-atk20-elastic-defence-offers-the-recipient-choice-and-carries-the-confirmed-move-into-the-save", async () => {
  registered();
  const actor = vanguard(10);
  const dodger = ally("Dodger"), planted = ally("Planted"), outsider = ally("Outsider");
  combat([actor]);
  const zoneKey = await zoneWithStrategy(actor, "elasticDefence", "elastic");
  await run(actor, "tacticianTactic", { tacticId: "moveUp", costType: "action", communication: "audio", zoneKey,
    recipients: [{ uuid: dodger.uuid, key: "s1" }, { uuid: planted.uuid, key: "s2" }] }, "elastic-tactic");
  const near = uuid => ({ positions: { [uuid]: { x: 10, y: 10 }, [actor.uuid]: { x: 10, y: 10 } } });
  // The native pre-roll hook offers the owner-clicked choice to a creature inside the cube.
  const pending = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollSavingThrowV2", { subject: dodger, ability: "dex", rolls: [pending],
    ...near(dodger.uuid) }, {}, { data: {} });
  const marker = pending.options.ak5eElasticDefence;
  assert.equal(marker.strategy, "elasticDefence");
  assert.equal(marker.zoneKey, zoneKey);
  assert.deepEqual(marker.choices, ["move", "save"]);
  assert.equal(marker.offered, true);
  assert.ok(marker.useId, "the offer parents to the recorded Strategy application");
  assert.ok(marker.offerKey, "the offer carries a stable key");
  // The recipient-controlled choice: spend the Reaction to move out of the area.
  const { respondVanguardRecipientAction } = await import("../scripts/vanguard-recipient-actions.mjs");
  const reply = await respondVanguardRecipientAction(dodger, { sourceActorUuid: actor.uuid, useId: marker.useId,
    key: marker.offerKey, choice: "move", operationId: "elastic-reply-1", confirmed: true });
  assert.equal(reply.status, "responded");
  assert.equal(reply.reaction.spent, true);
  // The save event carries the confirmed choice into resolution: movement that leaves the
  // area auto-succeeds, including on the native roll.
  const outRoll = { options: { ak5eElasticDefence: { ...marker, movementLeavesArea: true } } };
  await emit("save", { eventId: "elastic-out", actorUuid: dodger.uuid, ability: "dex", raw: { rolls: [outRoll] } });
  const entry = (await strategyEntries(actor, zoneKey)).find(item => item.eventId === "elastic-out");
  assert.equal(entry.kind, "areaSaveEscape");
  assert.equal(entry.choice, "move");
  assert.equal(entry.confirmed, true);
  assert.equal(entry.outcome, "success");
  assert.equal(entry.automatic, true);
  assert.equal(entry.nativeAutoSuccess, true);
  assert.equal(entry.autoRoll, false);
  assert.equal(outRoll.options.target, 0, "the native save is marked an automatic success");
  // A confirmed move that stays inside the area keeps the rolled save.
  const inRoll = { options: { ak5eElasticDefence: { ...marker, movementLeavesArea: false } } };
  await emit("save", { eventId: "elastic-in", actorUuid: dodger.uuid, ability: "dex", raw: { rolls: [inRoll] } });
  const stay = (await strategyEntries(actor, zoneKey)).find(item => item.eventId === "elastic-in");
  assert.equal(stay.outcome, "choice", "staying inside keeps the normal save");
  assert.equal(stay.automatic, false);
  assert.equal(inRoll.options.target, undefined);
  // A saver with no confirmed choice keeps the rolled save even when they leave the area.
  const loneRoll = { options: { ak5eElasticDefence: { strategy: "elasticDefence", zoneKey, ability: "dex",
    choices: ["move", "save"], movementLeavesArea: true, autoRoll: false } } };
  await emit("save", { eventId: "elastic-lone", actorUuid: planted.uuid, ability: "dex",
    ...near(planted.uuid), raw: { rolls: [loneRoll] } });
  const lone = (await strategyEntries(actor, zoneKey)).find(item => item.eventId === "elastic-lone");
  assert.equal(lone.confirmed, false);
  assert.equal(lone.automatic, false, "no confirmed move means no automatic success");
  assert.equal(loneRoll.options.target, undefined);
  // Outside the cube the pre-roll offers nothing.
  const untouched = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollSavingThrowV2", { subject: outsider, ability: "dex", rolls: [untouched],
    positions: { [outsider.uuid]: { x: 1000, y: 1000 }, [actor.uuid]: { x: 10, y: 10 } } }, {}, { data: {} });
  assert.equal(untouched.options.ak5eElasticDefence, undefined, "a creature outside the cube earns nothing");
  const strength = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollSavingThrowV2", { subject: dodger, ability: "con", rolls: [strength],
    ...near(dodger.uuid) }, {}, { data: {} });
  assert.equal(strength.options.ak5eElasticDefence, undefined, "only a Dexterity save qualifies");
  await emit("save", { eventId: "elastic-plain", actorUuid: dodger.uuid, ability: "dex" });
  assert.equal((await strategyEntries(actor, zoneKey)).filter(item => item.eventId === "elastic-plain").length, 0,
    "a save with no Elastic Defence marker is untouched");
});

test("vst-atk21-raid-fires-on-beginning-or-entering-the-zone-and-rank-fighting-measures-reach", async () => {
  registered();
  const actor = vanguard(13);
  const allyA = ally("Spearman A"), allyB = ally("Spearman B"), allyC = ally("Spearman C"), enemy = ally("Ogre");
  combat([actor]);
  const raidZone = "zone-raid";
  await run(actor, "tacticianZone", { ...zoneData, zoneKey: raidZone, anchorMode: "grounded",
    point: { x: 100, y: 100 } }, "zone-raid");
  await run(actor, "tacticianStrategy", { zoneKey: raidZone, strategyId: "raid" }, "strategy-raid");
  await run(actor, "tacticianTactic", { tacticId: "fallBack", costType: "action", communication: "audio", zoneKey: raidZone,
    recipients: [{ uuid: allyA.uuid, key: "s1" }] }, "raid-tactic");
  // Beginning the turn inside the cube grants Speed, recipient or not.
  await emit("turnStart", { eventId: "raid-turn", actorUuid: allyA.uuid, combatUuid: game.combat.uuid, round: 2,
    turn: 1, positions: { [allyA.uuid]: { x: 100, y: 100 } } });
  const raid = (await strategyEntries(actor, raidZone)).find(item => item.eventId === "raid-turn");
  assert.equal(raid.kind, "speedBonus");
  assert.equal(raid.trigger, "begin");
  assert.equal(raid.speedBonus, 10);
  assert.equal(raid.duration, "throughEndOfNextTurn");
  // Beginning the turn outside the cube grants nothing.
  await emit("turnStart", { eventId: "raid-other", actorUuid: allyB.uuid, combatUuid: game.combat.uuid, round: 2,
    turn: 1, positions: { [allyB.uuid]: { x: 1000, y: 1000 } } });
  assert.equal((await strategyEntries(actor, raidZone)).filter(item => item.eventId === "raid-other").length, 0,
    "beginning the turn outside the zone earns nothing");
  // Entering the zone during the turn grants the same benefit through token movement.
  const entering = { uuid: "Token.allyC", documentName: "Token", actor: allyC, parent: { id: "scene-1" },
    x: 100, y: 100, width: 1, height: 1, getCenterPoint: () => ({ x: 100, y: 100 }) };
  await globalThis.Hooks.callAll("updateToken", entering, { x: 100, y: 100 });
  const entered = (await strategyEntries(actor, raidZone)).filter(item => item.trigger === "enter");
  assert.equal(entered.length, 1);
  assert.equal(entered[0].actorUuid, allyC.uuid);
  assert.equal(entered[0].speedBonus, 10);
  await globalThis.Hooks.callAll("updateToken", entering, { x: 100, y: 100 });
  assert.equal((await strategyEntries(actor, raidZone)).filter(item => item.trigger === "enter").length, 1,
    "re-entering the same turn grants nothing twice");
  const leaving = { uuid: "Token.allyB", documentName: "Token", actor: allyB, parent: { id: "scene-1" },
    x: 900, y: 900, width: 1, height: 1, getCenterPoint: () => ({ x: 900, y: 900 }) };
  await globalThis.Hooks.callAll("updateToken", leaving, { x: 900, y: 900 });
  assert.equal((await strategyEntries(actor, raidZone)).filter(item => item.actorUuid === allyB.uuid).length, 0,
    "moving outside the zone grants nothing");

  const rankZone = "zone-rank";
  await run(actor, "tacticianZone", { ...zoneData, zoneKey: rankZone, anchorMode: "grounded",
    point: { x: 100, y: 100 } }, "zone-rank");
  await run(actor, "tacticianStrategy", { zoneKey: rankZone, strategyId: "rankFighting" }, "strategy-rank");
  await run(actor, "tacticianTactic", { tacticId: "toMySide", costType: "action", communication: "visual", zoneKey: rankZone,
    recipients: [{ uuid: allyA.uuid, key: "s1" }, { uuid: allyB.uuid, key: "s2" }, { uuid: allyC.uuid, key: "s2c" }],
    modifierAbility: "int" }, "rank-tactic");
  // Spearman B is within 5 feet of both the ogre and Spearman A; Spearman C is 45 feet away.
  const positions = { [enemy.uuid]: { x: 190, y: 100 }, [allyA.uuid]: { x: 100, y: 100 },
    [allyB.uuid]: { x: 120, y: 100 }, [allyC.uuid]: { x: 1000, y: 100 } };
  const reaches = { [allyB.uuid]: 5, [allyC.uuid]: 5 };
  await emit("attack", { eventId: "rank-swing", actorUuid: enemy.uuid, targetUuid: allyA.uuid,
    targetUuids: [allyA.uuid], attackType: "mwak", round: 1, turn: 0, positions, reaches });
  const rank = (await strategyEntries(actor, rankZone)).find(item => item.eventId === "rank-swing");
  assert.equal(rank.kind, "reactionRetaliation");
  assert.equal(rank.optional, true);
  assert.equal(rank.reachCheck, "measured");
  assert.deepEqual(rank.eligible.map(entry => entry.uuid), [allyB.uuid]);
  assert.equal(rank.eligible[0].attackerFeet, 3.5);
  assert.equal(rank.eligible[0].allyFeet, 1);
  assert.equal(rank.eligible[0].reachFeet, 5);
  // A ranged attack against the same ally offers no Rank Fighting reaction.
  await emit("attack", { eventId: "rank-bow", actorUuid: enemy.uuid, targetUuid: allyA.uuid,
    targetUuids: [allyA.uuid], attackType: "rsak", round: 1, turn: 0, positions, reaches });
  assert.equal((await strategyEntries(actor, rankZone)).filter(item => item.eventId === "rank-bow").length, 0,
    "a Ranged Attack is not a Melee Attack");
  // An attacked ally outside the cube offers no Rank Fighting reaction either.
  await emit("attack", { eventId: "rank-far", actorUuid: enemy.uuid, targetUuid: allyC.uuid,
    targetUuids: [allyC.uuid], attackType: "mwak", round: 1, turn: 0, positions, reaches });
  assert.equal((await strategyEntries(actor, rankZone)).filter(item => item.eventId === "rank-far").length, 0,
    "an attacked ally outside the zone earns no retaliation");
});

test("vst-atk22-superior-firepower-modifies-the-allied-ranged-attack-roll-with-event-proof", async () => {
  registered();
  const tactician = vanguard(13);
  const gunner = ally("Gunner"), target = ally("Marked");
  const fight = combat([tactician]);
  const zoneKey = await zoneWithStrategy(tactician, "superiorFirepower", "sf");
  await run(tactician, "tacticianTactic", { tacticId: "shieldWall", costType: "bonus", communication: "visual", zoneKey,
    recipients: [{ uuid: gunner.uuid, key: "s1" }] }, "sf-tactic");
  assert.equal(vanguardUses.receipt(tactician, "sf-tactic").result.strategy.id, "superiorFirepower");
  await emit("hit", { eventId: "sf-proof", actorUuid: gunner.uuid, targetUuid: target.uuid,
    targetUuids: [target.uuid], round: 1, turn: 0 });
  fight.round = 2; fight.turn = 1;
  const inside = { positions: { [gunner.uuid]: { x: 10, y: 10 }, [tactician.uuid]: { x: 10, y: 10 } } };
  const roll = { options: { advantage: true, ak5eTargetSnapshot: { uuid: target.uuid } } };
  const config = { subject: { actor: gunner, actionType: "rwak" }, rolls: [roll], ...inside };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} });
  assert.equal(roll.options.advantage, true);
  assert.equal(roll.options.ak5eSuperiorFirepower.strategy, "superiorFirepower");
  assert.equal(roll.options.ak5eSuperiorFirepower.position, "verified");
  assert.equal(roll.options.ak5eSuperiorFirepower.rider.dice, "1d8");
  assert.equal(roll.options.ak5eSuperiorFirepower.rider.ownerClicked, true);
  assert.equal(roll.parts, undefined, "the rider is offered, never added or rolled automatically");
  // An attacker outside the cube gets no Advantage, even with proof on the target.
  const outside = { options: { ak5eTargetSnapshot: { uuid: target.uuid } } };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", { subject: { actor: gunner, actionType: "rwak" },
    rolls: [outside], positions: { [gunner.uuid]: { x: 1000, y: 1000 }, [tactician.uuid]: { x: 10, y: 10 } } },
    {}, { data: {} });
  assert.equal(outside.options.advantage, undefined, "an attacker outside the zone earns nothing");
  assert.equal(outside.options.ak5eSuperiorFirepower, undefined);
  // No proof for another creature, and a melee attack, are both left untouched.
  const other = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", { subject: { actor: gunner, actionType: "rwak" },
    rolls: [other], ak5eTargetUuid: "Actor.unknown", ...inside }, {}, { data: {} });
  assert.equal(other.options.advantage, undefined);
  const melee = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", { subject: { actor: gunner, actionType: "mwak" }, rolls: [melee], ...inside }, {}, { data: {} });
  assert.equal(melee.options.advantage, undefined);
});

test("vst-atk23-zone-cubes-measure-in-feet-and-reach-defaults-stay-explicit", async () => {
  const { tacticianPointInZone, tacticianRankFightingResponders } = await import("../scripts/tactician-features.mjs");
  const grid = { size: 100, distance: 5, units: "ft" };
  assert.equal(tacticianPointInZone(grid, { x: 100, y: 100 }, { x: 100, y: 100 }), true);
  assert.equal(tacticianPointInZone(grid, { x: 100, y: 100 }, { x: 250, y: 100 }), true,
    "7.5 feet on the edge is inside");
  assert.equal(tacticianPointInZone(grid, { x: 100, y: 100 }, { x: 251, y: 100 }), false);
  assert.equal(tacticianPointInZone(grid, { x: 100, y: 100 }, { x: 250, y: 250 }), true,
    "cube corners count (a radius check would exclude them)");
  assert.equal(tacticianPointInZone(grid, { x: 100, y: 100 }, { x: 260, y: 260 }), false);
  assert.equal(tacticianPointInZone(null, { x: 0, y: 0 }, { x: 0, y: 0 }), null);
  assert.equal(tacticianPointInZone(grid, null, { x: 0, y: 0 }), null);
  const near = tacticianRankFightingResponders({ attackerFeet: 5, allyFeet: 5,
    responders: [{ uuid: "u1", reachFeet: 5 }] });
  assert.deepEqual(near.eligible.map(entry => entry.uuid), ["u1"]);
  const beyond = tacticianRankFightingResponders({ attackerFeet: 6, allyFeet: 5,
    responders: [{ uuid: "u1", reachFeet: 5 }] });
  assert.deepEqual(beyond.eligible, [], "a foot beyond reach offers no reaction");
  const allyBeyond = tacticianRankFightingResponders({ attackerFeet: 5, allyFeet: 6,
    responders: [{ uuid: "u1", reachFeet: 5 }] });
  assert.deepEqual(allyBeyond.eligible, [], "both ends must be within reach, not just the attacker");
});
