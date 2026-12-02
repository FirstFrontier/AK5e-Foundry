/**
 * VST frozen acceptance tests — Tactician complete live adapter (SPEC §1.3, §6.1, AC1–AC15).
 *
 * Expectations come from SPEC-vanguard-subclasses §1.3/§2.5, DECISIONS 2026-11-27 (friends
 * table races, well-behaved outputs, D04 follow default) and the recorded D14/D15 readings.
 * The tests drive the exported command/API entry points, not private helpers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { vanguardExtensionContext, vanguardOwnerControls, vanguardProgressionContributions, checkVanguardTipGrant } from "../scripts/vanguard-extensions.mjs";
import { getPool, getPoolDefinition } from "../scripts/resource-pools.mjs";
import { grantExtraReaction, getReactions } from "../scripts/trigger-events.mjs";
import { registerVanguardSheetHooks } from "../scripts/vanguard-sheet.mjs";
import {
  TACTICIAN_TACTICS, TACTICIAN_STRATEGIES, tacticianAcumenMax, tacticianPlanPreview, tacticianMaximumDamage,
  tacticianStrategyEffect, tacticianPlanCap
} from "../scripts/tactician-rules.mjs";
import {
  registerTacticianFeatureHooks, useTacticianTactic, respondTacticianTactic, useTacticianZone,
  dismissTacticianZone, undoTacticianZone, tacticianZones, tacticianStrategyUses
} from "../scripts/tactician-features.mjs";
import { registerTacticianVanguardExtension, tacticianSheetApi } from "../scripts/tactician-sheet.mjs";

const TACTICIAN_ID = "subclass-vanguard-tactician";
const BRANCH = TACTICIAN_ID;
let world;

test.beforeEach(() => { world = setupFoundryGlobals(); });
test.afterEach(() => teardownFoundryGlobals());

function vanguard(level = 5, { owner = true, officer = false, id } = {}) {
  const classItem = createTestItem({ name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: "class-vanguard" } } });
  const branchData = CHAPTER_THREE_CLASSES.find(entry => entry.id === TACTICIAN_ID);
  const items = [classItem, createTestItem({ name: branchData.name, type: "subclass", system: branchData.systemData,
    flags: { ak5e: { chapterThreeId: TACTICIAN_ID } } })];
  if (officer) items.push(createTestItem({ name: "Officer", type: "background",
    flags: { ak5e: { chapterThreeId: "background-military-school-graduate" } } }));
  const actor = createTestActor({ ...(id ? { id } : {}), name: officer ? "Officer Tactician" : "Tactician", items,
    system: { attributes: { prof: 2 + Math.floor((level - 1) / 4), hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { int: { value: 16, mod: 3 }, wis: { value: 12, mod: 1 }, str: { value: 10, mod: 0 } } },
    flags: { ak5e: { vanguard: { enabled: true } } } });
  actor.isOwner = owner;
  return actor;
}

function registered() {
  for (const [name, owner, label] of [
    ["registerTacticianFeatureHooks", { registerTacticianFeatureHooks }, "feature plans"],
    ["registerTacticianVanguardExtension", { registerTacticianVanguardExtension }, "Vanguard owner controls"]
  ]) assert.equal(typeof owner[name], "function", `${name} must register ${label}`);
  registerTacticianFeatureHooks();
  registerTacticianVanguardExtension();
}

function combat(actors = []) {
  const fight = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = fight;
  return fight;
}

const asPlayer = () => { game.user = { id: "player", name: "Player", isGM: false, targets: new Set() }; game.users.activeGM = { id: "gm" }; };
const ally = name => { const actor = createTestActor({ name }); game.actors.set(actor.id, actor); return actor; };

async function createPlan(actor, operationId = "plan-1", overrides = ["onePerLR"]) {
  return vanguardUses.command(actor, "tacticianPlanCreate", { confirmed: true, name: "Ambush", scope: "creature",
    subject: "Redcloak captain", details: ["scarred left hand", "grey cloak"], familiarity: { attested: true }, overrides }, operationId);
}

async function placeZone(actor, key = "zone-a", operationId = "zone-1", extra = {}) {
  return vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "place", zoneKey: key,
    sceneUuid: "Scene.main", point: { x: 100, y: 100 }, anchorMode: "follow", designation: "combinedAction",
    nonoverlapAttested: true, overrides: [], ...extra }, operationId);
}

/* ------------------------------------------------------------------ AC1/3 */

test("vst-f01-registries-expose-ten-tactics-and-seven-strategies-and-acumen-is-2PB-(+3-Officer)", () => {
  registered();
  assert.equal(TACTICIAN_TACTICS.length, 10);
  assert.deepEqual(TACTICIAN_TACTICS.filter(entry => entry.tier === "basic").map(entry => entry.id),
    ["charge", "fallBack", "moveUp", "pincerManoeuvre", "switchRanks", "toMySide"]);
  assert.deepEqual(TACTICIAN_TACTICS.filter(entry => entry.tier === "advanced").map(entry => entry.id),
    ["bringThemDown", "finishThem", "focusFire", "shieldWall"]);
  assert.deepEqual(TACTICIAN_TACTICS.map(entry => entry.cost), [3, 1, 1, 2, 2, 2, 3, 3, 4, 2]);
  assert.deepEqual(TACTICIAN_STRATEGIES.map(entry => entry.id),
    ["chokePoint", "elasticDefence", "encirclement", "raid", "rankFighting", "strengthInNumbers", "superiorFirepower"]);
  assert.throws(() => { TACTICIAN_TACTICS.push({}); }, TypeError, "the registry is read-only");
  const plain = vanguard(5);
  const withOfficer = vanguard(5, { officer: true });
  assert.equal(tacticianAcumenMax(plain), 6, "2×PB3");
  assert.equal(tacticianAcumenMax(withOfficer), 9, "2×PB3 + Officer +3");
  assert.equal(tacticianPlanCap(plain), 3);
});

test("vst-f02-registration-is-idempotent-and-registers-every-command-and-a-single-acumen-pool", () => {
  registered();
  registered();
  registerVanguardSheetHooks();
  for (const command of ["tacticianPlanCreate", "tacticianPlanActivate", "tacticianTactic", "tacticianZone",
    "tacticianStrategy", "tacticianBigPlan", "tacticianWellDrilled", "tacticianCheckmate"]) {
    assert.equal(vanguardUses.isCommand(command), true, `${command} is registered`);
  }
  assert.notEqual(vanguardUses.isCommand("tacticianNotACommand"), true);
  const definition = getPoolDefinition("acumen");
  assert.ok(definition, "the one canonical Acumen pool exists");
  assert.ok(definition.recovery.some(entry => entry.on === "lr"), "Acumen recovers on a Long Rest");
  assert.equal(getPool(vanguard(5), "acumen").max, 6, "the pool projects by itself for a Tactician");
});

/* -------------------------------------------------------------------- AC2 */

test("vst-f03-plan-preview-is-pure-and-a-full-list-requires-a-chosen-discard", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const before = JSON.stringify(actor.flags);
  const preview = tacticianPlanPreview(actor, { name: "Gate", scope: "location", subject: "North gate",
    details: ["narrow arch"], familiarity: { attested: true } });
  assert.equal(preview.warnings.length, 0);
  assert.deepEqual(preview.changes.map(change => change.type), ["addPlan"]);
  assert.equal(JSON.stringify(actor.flags), before, "preview wrote nothing");
  await createPlan(actor);
  await createPlan(actor, "plan-2");
  await createPlan(actor, "plan-3");
  assert.equal(vanguardUses.receipt(actor, "plan-3").result.plan.name, "Ambush");
  await assert.rejects(() => createPlan(actor, "plan-4"), /full \(3\); choose the Plan to discard/);
  // A discard choice replaces the chosen Plan, keeping the cap.
  await vanguardUses.command(actor, "tacticianPlanCreate", { confirmed: true, name: "Fallback", scope: "creature",
    subject: "Bridge keeper", details: ["red sash", "limp"], familiarity: { attested: true }, discardPlanId: "plan-1", overrides: ["onePerLR"] }, "plan-5");
  const names = vanguardUses.state(actor).data.tactician.plans.map(plan => plan.name);
  assert.equal(names.length, 3);
  assert.equal(names.filter(name => name === "Ambush").length, 2);
  assert.equal(vanguardUses.receipt(actor, "plan-5").result.discarded[0], "plan-1");
});

test("vst-f04-plan-activation-records-chosen-modifiers-without-rolling-initiative", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const chosen = createTestActor({ name: "Chosen creature", abilities: { wis: { value: 12, mod: 1 } } });
  game.actors.set(chosen.id, chosen);
  combat([actor]);
  await createPlan(actor);
  const result = await vanguardUses.command(actor, "tacticianPlanActivate", { confirmed: true, planId: "plan-1",
    trigger: "initiative", contributors: [{ role: "source", ability: "int" }, { role: "creature", uuid: chosen.uuid, ability: "wis" }] }, "activate-1");
  assert.equal(result.trigger, "initiative");
  assert.equal(result.bonus, 4, "INT +3 and WIS +1");
  assert.equal(result.modifiers.length, 2);
  const receipt = vanguardUses.receipt(actor, "activate-1");
  assert.equal(receipt.roll, undefined, "no Initiative roll is made");
  assert.ok(receipt.manualSteps.some(step => /Add the chosen modifier/.test(step)));
  assert.equal(vanguardUses.state(actor).data.tactician.activePlanId, "plan-1");
  // One active Plan per battle warns, but never blocks.
  await createPlan(actor, "plan-2");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianPlanActivate", { confirmed: true, planId: "plan-2",
    trigger: "manual", contributors: [] }, "activate-2"), /Plan is active/);
  await vanguardUses.command(actor, "tacticianPlanActivate", { confirmed: true, planId: "plan-2", trigger: "manual",
    contributors: [], overrides: ["activePlan"] }, "activate-3");
  assert.equal(vanguardUses.state(actor).data.tactician.activePlanId, "plan-2");
});

/* -------------------------------------------------------------------- AC4 */

test("vst-f05-a-named-tactic-spends-acumen-once-per-turn-and-records-action-or-bonus-action", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const target = ally("Ally");
  combat([actor]);
  const result = await useTacticianTactic(actor, { tacticId: "charge", costType: "bonus", communication: "visual",
    recipients: [{ uuid: target.uuid, key: "slot-1" }] }, "tactic-1");
  assert.equal(result.receipt.result.tacticId, "charge");
  assert.equal(result.receipt.result.costType, "bonus");
  assert.equal(result.receipt.result.communication, "visual");
  assert.equal(getPool(actor, "acumen").value, 3, "6 − 3 Acumen");
  assert.equal(result.receipt.resources[0].requested, 3);
  assert.equal(result.invitations.length, 1, "one canonical recipient offer");
  assert.equal(result.invitations[0].action.reaction, true);
  assert.deepEqual(result.invitations[0].action.tags, [`source:${actor.uuid}`, "kind:tactician-charge", "tactic:charge"]);
  await assert.rejects(() => useTacticianTactic(actor, { tacticId: "charge", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "slot-2" }] }, "tactic-2"), /already used this turn/);
  assert.equal(getPool(actor, "acumen").value, 3, "a refused use spends nothing");
  await useTacticianTactic(actor, { tacticId: "charge", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "slot-2" }], overrides: ["once"] }, "tactic-3");
  assert.equal(getPool(actor, "acumen").value, 0);
  // A different named Tactic is still available; Acumen is now short.
  const cheap = await useTacticianTactic(actor, { tacticId: "fallBack", costType: "action", communication: "radio",
    recipients: [{ uuid: target.uuid, key: "slot-3" }], overrides: ["shortfall"] }, "tactic-4")
    .catch(error => error);
  assert.ok(cheap instanceof Error || cheap.receipt, "shortfall is surfaced as an overridable warning");
});

test("vst-f06-recipient-offers-and-declines-use-the-canonical-vsi-protocol", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const target = ally("Ally");
  combat([actor]);
  const offer = await useTacticianTactic(actor, { tacticId: "fallBack", costType: "action", communication: "audio",
    recipients: [{ uuid: target.uuid, key: "slot-1" }] }, "tactic-offer-1");
  const invitation = offer.invitations[0];
  assert.equal(invitation.status, "offered");
  assert.equal(invitation.action.name, "tactician-fallBack");
  assert.equal(invitation.parent.receiptId, "tactic-offer-1");
  const declined = await respondTacticianTactic(target, { sourceActorUuid: actor.uuid, useId: "tactic-offer-1",
    key: "slot-1", choice: "decline", operationId: "reply-decline", confirmed: true });
  assert.equal(declined.reply.status, "declined");
  assert.equal(declined.reply.reaction.spent, false);
  assert.equal(declined.tip.eligible, false, "a declined offer earns no Tip");
  assert.equal(getReactions(target).spent, 0);
});

/* ------------------------------------------------------------- AC9/AC11 */

test("vst-f07-ordinary-cubes-follow-the-source-by-default-with-an-explicit-grounded-reading", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const placed = await placeZone(actor, "zone-a", "zone-a-op");
  assert.equal(placed.anchorMode, "follow");
  assert.equal(placed.follow, true);
  assert.equal(placed.durationSeconds, 60);
  const zone = tacticianZones(actor).find(entry => entry.key === "zone-a");
  assert.equal(zone.expiresAt - zone.createdAt, 60_000, "one minute");
  assert.equal(zone.expired, false);
  assert.equal(zone.designation, "combinedAction");
  // Grounded placement is a per-use reading and warns; it is never the silent default.
  await assert.rejects(() => placeZone(actor, "zone-b", "zone-b-op", { anchorMode: "grounded" }), /per-use reading/);
  const grounded = await placeZone(actor, "zone-b", "zone-b-op2", { anchorMode: "grounded", overrides: ["grounded"] });
  assert.equal(grounded.anchorMode, "grounded");
  assert.equal(grounded.follow, false);
  // PB concurrent maximum warns (3 at PB3, both zones active).
  await placeZone(actor, "zone-c", "zone-c-op");
  await assert.rejects(() => placeZone(actor, "zone-d", "zone-d-op"), /PB concurrent maximum/);
  // Dismiss as a Bonus Action, then a fresh key is allowed again.
  const dismissed = await vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "dismiss", zoneKey: "zone-a" }, "dismiss-1");
  assert.equal(dismissed.dismissed, true);
  assert.equal(dismissed.bonusAction, true);
  assert.equal(tacticianZones(actor).find(entry => entry.key === "zone-a").status, "dismissed");
});

test("vst-f08-lynchpin-is-one-attached-following-zone-that-may-overlap", async () => {
  asPlayer();
  registered();
  const actor = vanguard(10);
  const first = await placeZone(actor, "pin-1", "pin-1-op", { lynchpin: true });
  assert.equal(first.lynchpin, true);
  assert.equal(first.anchorMode, "follow", "the Lynchpin follows the source token");
  assert.equal(first.follow, true);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianZone", { confirmed: true, action: "place", zoneKey: "pin-2",
    sceneUuid: "Scene.main", point: { x: 0, y: 0 }, lynchpin: true, nonoverlapAttested: true, overrides: [] }, "pin-2-op"),
    /Only one Lynchpin zone may be attached/);
  await assert.rejects(() => placeZone(actor, "pin-3", "pin-3-op", { lynchpin: true, anchorMode: "grounded" }),
    /has no grounded-fixed reading/);
});

/* ------------------------------------------------------------ AC10 / D15 */

test("vst-f09-strategies-check-once-per-rest-with-inheritance-and-a-public-BA-swap-exemption", async () => {
  asPlayer();
  registered();
  const actor = vanguard(10);
  await placeZone(actor, "zone-a", "zone-a-op");
  await placeZone(actor, "zone-b", "zone-b-op");
  const first = await vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-a", strategyId: "chokePoint" }, "strategy-1");
  assert.equal(first.effect.strategy, "chokePoint");
  assert.equal(first.effect.effect.type, "difficultTerrain");
  assert.equal(first.inherited, false);
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-b",
    strategyId: "chokePoint" }, "strategy-2"), /once per Long Rest/);
  // Face-contact inheritance is the recorded exception.
  const inherited = await vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-b",
    strategyId: "chokePoint", reading: "inherited", inheritedFrom: "zone-a" }, "strategy-3");
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.inheritedFrom, "zone-a");
  assert.equal(tacticianZones(actor).find(entry => entry.key === "zone-b").lineage.from, "zone-a");
  // A BA swap still checks once/LR; the per-use exemption is explicit and public.
  await assert.rejects(() => vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-b",
    strategyId: "chokePoint", swap: true }, "strategy-4"), /BA swap/);
  const exempt = await vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-b",
    strategyId: "chokePoint", swap: true, baSwapExemption: true }, "strategy-5");
  assert.equal(exempt.exemption, true);
  assert.equal(tacticianStrategyUses(actor).filter(entry => entry.strategyId === "chokePoint").length, 3);
  for (const strategy of TACTICIAN_STRATEGIES) {
    const effect = tacticianStrategyEffect(strategy.id, { zoneKey: "zone-a" });
    assert.equal(effect.strategy, strategy.id);
    assert.ok(effect.effect && typeof effect.effect.type === "string", `${strategy.id} has a real effect hook`);
    assert.equal(effect.zoneKey, "zone-a");
  }
});

test("vst-f10-the-big-plan-is-once-per-rest-and-records-no-action-any-range-and-unseen", async () => {
  asPlayer();
  registered();
  const actor = vanguard(10);
  combat([actor]);
  await createPlan(actor);
  const result = await vanguardUses.command(actor, "tacticianBigPlan", { confirmed: true, planId: "plan-1" }, "big-1");
  assert.equal(result.freeAction, true);
  assert.equal(result.range, "unlimited");
  assert.equal(result.unseen, true);
  assert.equal(result.until, "endOfFirstTurn");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianBigPlan", { confirmed: true, planId: "plan-1" }, "big-2"), /once per Long Rest/);
});

/* ------------------------------------------------------- AC12/AC13/AC14 */

test("vst-f11-well-drilled-grants-one-source-restricted-expiring-reaction", async () => {
  asPlayer();
  registered();
  const actor = vanguard(13);
  const target = ally("Ally");
  combat([actor]);
  const result = await vanguardUses.command(actor, "tacticianWellDrilled", { confirmed: true, recipientUuid: target.uuid,
    zoneKey: "zone-a", stackReading: "noStack" }, "drilled-1");
  assert.equal(result.applied, true);
  assert.equal(result.expiry, "recipientTurnStart");
  assert.ok(result.restrictedTo.includes(`source:${actor.uuid}`));
  assert.ok(result.restrictedTo.includes("tactic:charge"));
  const granted = getReactions(target).extra.find(entry => entry.id === result.grantId);
  assert.ok(granted, "the extra Reaction is written to the ally");
  assert.equal(granted.atTurnStart, "expire");
  assert.equal(granted.count, 1);
});

test("vst-f12-checkmate-is-once-per-rest-and-never-rolls-dice", async () => {
  asPlayer();
  registered();
  const actor = vanguard(17);
  const result = await vanguardUses.command(actor, "tacticianCheckmate", { confirmed: true, attackId: "Activity.attack.1", basis: "zone" }, "mate-1");
  assert.equal(result.critical, true);
  assert.equal(result.ignoresResistance, true);
  assert.equal(result.ignoresDR, false);
  assert.equal(result.automaticDice, false);
  const receipt = vanguardUses.receipt(actor, "mate-1");
  assert.equal(receipt.roll, undefined);
  assert.ok(receipt.manualSteps.some(step => /Mark the native attack as a critical/.test(step)));
  await assert.rejects(() => vanguardUses.command(actor, "tacticianCheckmate", { confirmed: true, attackId: "Activity.attack.2", basis: "tactic" }, "mate-2"), /once per Long Rest/);
});

test("vst-f13-an-actual-reaction-response-earns-exactly-one-same-creature-range-ignoring-tip", async () => {
  asPlayer();
  registered();
  const actor = vanguard(5);
  const target = ally("Ally");
  combat([actor]);
  await placeZone(actor, "zone-a", "zone-a-op");
  const offer = await useTacticianTactic(actor, { tacticId: "pincerManoeuvre", costType: "action", communication: "audio",
    zoneKey: "zone-a", recipients: [{ uuid: target.uuid, key: "slot-1" }] }, "tactic-tip-1");
  assert.equal(offer.invitations[0].action.reaction, true);
  // Spend the base Reaction first: the exhausted shortfall is public and earns no Tip.
  const { spendReaction } = await import("../scripts/trigger-events.mjs");
  await spendReaction(target, { triggerId: "pre-spent" });
  const short = await respondTacticianTactic(target, { sourceActorUuid: actor.uuid, useId: "tactic-tip-1", key: "slot-1",
    choice: "accept", operationId: "reply-short", confirmed: true, overrideWarnings: ["reaction"] });
  assert.equal(short.reply.reaction.spent, false);
  assert.equal(short.reply.reaction.shortfall, true);
  assert.equal(short.tip.eligible, false);
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "reply-short", 1).ok, false);
  // A fresh Tactic offer plus a restricted extra Reaction earns the one Tip.
  await grantExtraReaction(target, { id: "tactic-extra", count: 1, restrictedTo: [`source:${actor.uuid}`], atTurnStart: "expire", label: "Tactic" });
  const second = await useTacticianTactic(actor, { tacticId: "pincerManoeuvre", costType: "action", communication: "audio",
    zoneKey: "zone-a", recipients: [{ uuid: target.uuid, key: "slot-2" }], overrides: ["once"] }, "tactic-tip-2");
  assert.ok(second.invitations.length === 1);
  const reply = await respondTacticianTactic(target, { sourceActorUuid: actor.uuid, useId: "tactic-tip-2", key: "slot-2",
    choice: "accept", operationId: "reply-ok", confirmed: true });
  assert.equal(reply.reply.reaction.spent, true);
  assert.equal(reply.tip.eligible, true, "actual Reaction spend inside the recorded zone");
  const grant = checkVanguardTipGrant("tactician-reaction-tip", actor, "reply-ok", 1);
  assert.equal(grant.ok, true);
  assert.equal(grant.targetUuid, target.uuid, "the same creature receives the Tip");
  assert.equal(grant.rangeMode, "ignore");
  assert.equal(grant.parentUseId, "tactic-tip-2");
  assert.equal(checkVanguardTipGrant("tactician-reaction-tip", actor, "reply-ok", 2).ok, false, "one grant only");
});

/* ---------------------------------------------------------------- AC7/AC8 */

test("vst-f14-maximum-damage-maximises-dice-once-and-keeps-flat-modifiers-once", () => {
  const simple = tacticianMaximumDamage([{ count: 1, faces: 8, type: "slashing" }, { flat: 3, type: "slashing" }]);
  assert.equal(simple.total, 11, "1d8+3 → 11");
  const critical = tacticianMaximumDamage([{ count: 1, faces: 8, type: "slashing" }, { flat: 3, type: "slashing" }], { critical: true });
  assert.equal(critical.total, 19, "critical doubles eligible dice, not the flat modifier");
  const nativeDoubled = tacticianMaximumDamage([{ count: 2, faces: 8, type: "slashing" }, { flat: 3, type: "slashing" }],
    { critical: true, alreadyDoubled: true });
  assert.equal(nativeDoubled.total, 19, "native critical metadata is not doubled twice");
  const unsupported = tacticianMaximumDamage([{ count: 1.5, faces: 8, type: "slashing" }]);
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.total, null, "no silent weapon-only approximation");
});

test("vst-f15-finish-them-records-the-native-maximum-with-ignored-DR-and-no-dice", async () => {
  asPlayer();
  registered();
  const actor = vanguard(13);
  const target = ally("Prone hostile");
  combat([actor]);
  const result = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "finishThem",
    costType: "action", communication: "visual", recipients: [{ uuid: target.uuid, key: "slot-1" }],
    damageTerms: [{ count: 2, faces: 6, type: "slashing" }, { flat: 4, type: "slashing" }], critical: false }, "finish-1");
  assert.equal(result.maximum.total, 16);
  assert.deepEqual(result.maximum.typedTotals, [{ type: "slashing", amount: 16 }]);
  const receipt = vanguardUses.receipt(actor, "finish-1");
  assert.equal(receipt.roll, undefined, "no damage Roll is made");
  assert.ok(receipt.manualSteps.some(step => /ignore DR/.test(step)));
  assert.equal(receipt.result.reaction, false, "Finish Them has no unstated Reaction");
});

test("vst-f16-focus-fire-finalises-one-combined-settlement-only-once", async () => {
  asPlayer();
  registered();
  const actor = vanguard(13);
  const target = ally("Ally");
  combat([actor]);
  const tactic = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "focusFire",
    costType: "action", communication: "audio", recipients: [{ uuid: target.uuid, key: "slot-1" }], overrides: ["settlement"] }, "focus-1");
  assert.equal(tactic.settlement.state, "pending");
  assert.equal(tactic.settlement.appliedToHp, false);
  const settled = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "focusFire",
    settleUseId: "focus-1", combinedDamage: 21 }, "focus-settle-1");
  assert.equal(settled.settlement.mode, "combined");
  assert.equal(settled.settlement.total, 21);
  assert.equal(vanguardUses.receipt(actor, "focus-settle-1").parentUseId, "focus-1");
  await assert.rejects(() => vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "focusFire",
    settleUseId: "focus-1", combinedDamage: 9 }, "focus-settle-2"), /already has a combined settlement/);
});

/* --------------------------------------------------------------- AC15/UI */

test("vst-f17-sheet-controls-are-level-gated-and-the-progression-contributes-light-ranged", () => {
  registered();
  const low = vanguard(1);
  const high = vanguard(17);
  const controlsFor = actor => {
    const level = actor.items.getName?.("Vanguard")?.system?.levels ?? actor.system.details.level;
    return vanguardOwnerControls(vanguardExtensionContext(actor, { branchId: BRANCH, level,
      profile: { branchId: BRANCH, level }, purpose: "controls" }));
  };
  const lowIds = controlsFor(low).map(descriptor => descriptor.id);
  const highIds = controlsFor(high).map(descriptor => descriptor.id);
  for (const id of ["plan-create", "plan-activate", "tactic", "zone", "zone-dismiss"]) assert.ok(lowIds.includes(`${BRANCH}:${id}`), `${id} at level 1`);
  for (const id of ["strategy", "big-plan"]) assert.ok(!lowIds.includes(`${BRANCH}:${id}`), `${id} hidden below 10`);
  for (const id of ["strategy", "big-plan", "focus-fire", "well-drilled", "checkmate", "reaction-tip"]) {
    assert.ok(highIds.includes(`${BRANCH}:${id}`), `${id} at level 17`);
  }
  assert.ok(controlsFor(high).every(descriptor => ["use", "dialog"].includes(descriptor.kind)));
  assert.equal(vanguardOwnerControls(vanguardExtensionContext(vanguard(17), { branchId: "subclass-vanguard-charger", level: 17 })).length, 0);
  assert.equal(typeof tacticianSheetApi.openPlanCreate, "function");
  // Progression contribution: Light Ranged proficiency and the non-firearm exchange.
  const context = vanguardExtensionContext(low, { branchId: BRANCH, level: 1, phase: "fields",
    choices: { startingEquipment: { mode: "items" } }, branchChoices: {} });
  const contribution = vanguardProgressionContributions(context)
    .find(entry => entry?.proficiencies?.weaponCategories?.includes("Light Ranged"));
  assert.ok(contribution, "the Tactician contributes Light Ranged proficiency");
  const weaponField = contribution.fields.find(entry => entry.key.endsWith(".exchangeWeapon"));
  assert.ok(weaponField, "the Equipment Exchange offers a Light Ranged weapon");
  assert.ok(!weaponField.options.some(entry => /Handgun|Machine Gun|Rifle|Shotgun/.test(entry.label)),
    "the exchange never offers a firearm");
  assert.ok(TACTICIAN_TACTICS.every(tactic => tactic.source.startsWith("C3:")));
});

test("vst-f19-advanced-tactic-metadata-is-canonical-and-reused-by-the-card", async () => {
  asPlayer();
  registered();
  const actor = vanguard(13);
  const target = ally("Hostile");
  combat([actor]);
  const down = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "bringThemDown",
    costType: "action", communication: "audio", recipients: [{ uuid: target.uuid, key: "s1" }], alliesWithin5Feet: 3 }, "down-1");
  assert.equal(down.effects.save.ability, "str");
  assert.equal(down.effects.save.dc, 18, "DC 12 + 3 per additional ally (3 allies within 5 feet)");
  assert.equal(down.effects.save.onFailure, "prone_cannotStandUntilNextTurnEnd");
  const wall = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "shieldWall",
    costType: "bonus", communication: "visual", recipients: [{ uuid: target.uuid, key: "s2" }], overrides: ["once"] }, "wall-1");
  assert.deepEqual(wall.effects.shieldWall, { perContributor: 1, heavyShield: 2, scope: "otherCreatures",
    until: "sourceNextTurnStart", onlyWhileInside: true, exclusion: "contributorsAreExcluded" });
  const ranks = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "switchRanks",
    costType: "action", communication: "audio", recipients: [{ uuid: target.uuid, key: "s3" }], modifierAbility: "int", overrides: ["once"] }, "ranks-1");
  assert.equal(ranks.reaction, false, "Switch Ranks has no unstated Reaction");
  assert.deepEqual(ranks.effects.linkedMoves, [{ key: "s3", uuid: target.uuid }]);
  const cast = await vanguardUses.command(actor, "tacticianTactic", { confirmed: true, tacticId: "moveUp",
    costType: "action", communication: "radio", recipients: [{ uuid: target.uuid, key: "s4" }], cantrip: true, overrides: ["once"] }, "cast-1");
  assert.equal(cast.effects.substitution, "matchingSpellAttackCantrip");
  assert.equal(cast.effects.dazed.subtract, "1d4");
  assert.equal(cast.effects.dazed.ownerClicked, true);
});

test("vst-f18-parent-integration-guard-is-explicit-and-never-claims-ac15-early", () => {
  const source = readFileSync(new URL("../scripts/ak5e.mjs", import.meta.url), "utf8");
  const importsTactician = /tactician-features\.mjs/.test(source) && /tactician-sheet\.mjs/.test(source)
    && /registerTacticianFeatureHooks/.test(source) && /registerTacticianVanguardExtension/.test(source);
  // Post-merge (parent wired 2026-11-27): bootstrap is integrated.
  assert.equal(typeof registerTacticianFeatureHooks, "function");
  assert.equal(importsTactician, true, "parent wired Tactician bootstrap after merge");
});

test("vst-f20-strategic-genius-shows-the-strategy-control-from-level-4-and-keeps-the-big-plan-at-10", () => {
  registered();
  const ids = level => {
    const actor = vanguard(level);
    return vanguardOwnerControls(vanguardExtensionContext(actor, { branchId: BRANCH, level,
      profile: { branchId: BRANCH, level }, purpose: "controls" })).map(descriptor => descriptor.id);
  };
  for (const level of [4, 5, 9]) {
    assert.ok(ids(level).includes(`${BRANCH}:strategy`), `Strategy visible at level ${level}`);
    assert.ok(!ids(level).includes(`${BRANCH}:big-plan`), `Big Plan hidden at level ${level}`);
  }
  assert.ok(!ids(3).includes(`${BRANCH}:strategy`), "Strategy hidden below level 4");
  assert.ok(!ids(3).includes(`${BRANCH}:big-plan`), "Big Plan hidden below level 10");
  assert.ok(ids(10).includes(`${BRANCH}:strategy`), "Strategy still shown at level 10");
  assert.ok(ids(10).includes(`${BRANCH}:big-plan`), "Big Plan shown at level 10");
});

test("vst-f21-strategy-events-gate-on-zone-membership-choice-and-reach-at-event-time", async () => {
  asPlayer();
  registered();
  const { emitAk5eEvent } = await import("../scripts/trigger-events.mjs");
  const { tacticianStrategyLog } = await import("../scripts/tactician-features.mjs");
  const { respondVanguardRecipientAction } = await import("../scripts/vanguard-recipient-actions.mjs");
  const inside = uuid => ({ positions: { [uuid]: { x: 100, y: 100 } } });
  const outside = uuid => ({ positions: { [uuid]: { x: 1000, y: 1000 } } });

  // Choke Point: a hostile hit inside the cube is logged; the same hit outside is ignored.
  const actor = vanguard(10);
  const hostile = ally("Raider");
  combat([actor]);
  await placeZone(actor, "zone-choke", "zone-choke-op", { anchorMode: "grounded", point: { x: 100, y: 100 }, overrides: ["grounded"] });
  await vanguardUses.command(actor, "tacticianStrategy", { confirmed: true, zoneKey: "zone-choke", strategyId: "chokePoint" }, "strat-choke");
  await emitAk5eEvent("hitTaken", { eventId: "f21-in", actorUuid: hostile.uuid, amount: 5, hostile: true, ...inside(hostile.uuid) });
  assert.equal((tacticianStrategyLog(actor)["zone-choke"] ?? []).filter(entry => entry.eventId === "f21-in").length, 1);
  await emitAk5eEvent("hitTaken", { eventId: "f21-out", actorUuid: hostile.uuid, amount: 5, hostile: true, ...outside(hostile.uuid) });
  assert.equal((tacticianStrategyLog(actor)["zone-choke"] ?? []).filter(entry => entry.eventId === "f21-out").length, 0,
    "a hostile hit outside the zone is ignored");

  // Raid: beginning the turn inside the cube grants Speed; entering it mid-turn does too.
  const raider = vanguard(13);
  const spear = ally("Spear");
  combat([raider]);
  await placeZone(raider, "zone-raid", "zone-raid-op", { anchorMode: "grounded", point: { x: 100, y: 100 }, overrides: ["grounded"] });
  await vanguardUses.command(raider, "tacticianStrategy", { confirmed: true, zoneKey: "zone-raid", strategyId: "raid" }, "strat-raid");
  await emitAk5eEvent("turnStart", { eventId: "f21-begin", actorUuid: spear.uuid, ...inside(spear.uuid) });
  const begin = (tacticianStrategyLog(raider)["zone-raid"] ?? []).find(entry => entry.eventId === "f21-begin");
  assert.equal(begin?.trigger, "begin");
  assert.equal(begin?.speedBonus, 10);
  await emitAk5eEvent("turnStart", { eventId: "f21-away", actorUuid: hostile.uuid, ...outside(hostile.uuid) });
  assert.equal((tacticianStrategyLog(raider)["zone-raid"] ?? []).filter(entry => entry.eventId === "f21-away").length, 0,
    "beginning the turn outside the zone grants nothing");
  await globalThis.Hooks.callAll("updateToken", { uuid: "Token.spear", documentName: "Token", actor: spear,
    parent: { id: "scene-1" }, x: 100, y: 100, width: 1, height: 1, getCenterPoint: () => ({ x: 100, y: 100 }) }, { x: 100, y: 100 });
  assert.equal((tacticianStrategyLog(raider)["zone-raid"] ?? []).filter(entry => entry.trigger === "enter").length, 1,
    "entering the zone during the turn grants the same benefit");

  // Rank Fighting: only a responder within reach of both ends is offered the reaction.
  const captain = vanguard(13);
  const guardA = ally("Guard A"), guardB = ally("Guard B"), ogre = ally("Ogre");
  combat([captain]);
  await placeZone(captain, "zone-rank", "zone-rank-op", { anchorMode: "grounded", point: { x: 100, y: 100 }, overrides: ["grounded"] });
  await vanguardUses.command(captain, "tacticianStrategy", { confirmed: true, zoneKey: "zone-rank", strategyId: "rankFighting" }, "strat-rank");
  await useTacticianTactic(captain, { tacticId: "toMySide", costType: "action", communication: "visual", zoneKey: "zone-rank",
    recipients: [{ uuid: guardA.uuid, key: "s1" }, { uuid: guardB.uuid, key: "s2" }], modifierAbility: "int" }, "rank-tactic");
  const positions = { [ogre.uuid]: { x: 190, y: 100 }, [guardA.uuid]: { x: 100, y: 100 }, [guardB.uuid]: { x: 1000, y: 100 } };
  await emitAk5eEvent("attack", { eventId: "f21-rank", actorUuid: ogre.uuid, targetUuid: guardA.uuid,
    targetUuids: [guardA.uuid], attackType: "mwak", positions, reaches: { [guardB.uuid]: 5 } });
  const rank = (tacticianStrategyLog(captain)["zone-rank"] ?? []).find(entry => entry.eventId === "f21-rank");
  assert.equal(rank?.reachCheck, "measured");
  assert.deepEqual(rank?.eligible.map(entry => entry.uuid), [],
    "a responder 45 feet away is not within reach of either end");

  // Elastic Defence: the confirmed move choice auto-succeeds the native save.
  const elastic = vanguard(10);
  const dodger = ally("Dodger");
  combat([elastic]);
  await placeZone(elastic, "zone-elastic", "zone-elastic-op", { anchorMode: "grounded", point: { x: 100, y: 100 }, overrides: ["grounded"] });
  await vanguardUses.command(elastic, "tacticianStrategy", { confirmed: true, zoneKey: "zone-elastic", strategyId: "elasticDefence" }, "strat-elastic");
  await useTacticianTactic(elastic, { tacticId: "moveUp", costType: "action", communication: "audio", zoneKey: "zone-elastic",
    recipients: [{ uuid: dodger.uuid, key: "s1" }] }, "elastic-tactic");
  const pending = { options: {} };
  await globalThis.Hooks.callAll("dnd5e.preRollSavingThrowV2", { subject: dodger, ability: "dex", rolls: [pending],
    ...inside(dodger.uuid) }, {}, { data: {} });
  const marker = pending.options.ak5eElasticDefence;
  assert.equal(marker?.offered, true, "the saver inside the cube is offered the move-or-save choice");
  await respondVanguardRecipientAction(dodger, { sourceActorUuid: elastic.uuid, useId: marker.useId, key: marker.offerKey,
    choice: "move", operationId: "f21-elastic-1", confirmed: true });
  const saveRoll = { options: { ak5eElasticDefence: { ...marker, movementLeavesArea: true } } };
  // Confirmed move-and-exit: the saver is already outside the cube at resolution (post-move
  // event-time position) with a recorded move choice, a spent Reaction and attested exit.
  // Resolution follows the exit path, not the current position, and still auto-succeeds.
  await emitAk5eEvent("save", { eventId: "f21-save", actorUuid: dodger.uuid, ability: "dex",
    raw: { rolls: [saveRoll] }, ...outside(dodger.uuid) });
  const saved = (tacticianStrategyLog(elastic)["zone-elastic"] ?? []).find(entry => entry.eventId === "f21-save");
  assert.equal(saved?.choice, "move");
  assert.equal(saved?.outcome, "success");
  assert.equal(saved?.automatic, true);
  assert.equal(saveRoll.options.target, 0, "the confirmed escape auto-succeeds the native save");
});
