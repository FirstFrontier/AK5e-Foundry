// Adversarial, black-box probes for the Medic Triage rules and their medic-uses integration.
// P1-P5 attack the pure quote boundaries; P6-P12 the plan/runtime mapping and frozen tables;
// P13-P15 branch, duplicate-application and undo seams. Each probe asserts the guard the source
// or WORKFLOW.md §3.2 promises; a failure is reported as RED with its exact runtime evidence.
import test from "node:test";
import assert from "node:assert/strict";
import {
  TRIAGE_RULES,
  TRIAGE_FEATURES as QUOTE_FEATURES,
  URGENT_CARE_ROUNDING_READING,
  urgentCareCentre,
  stopTheFlow
} from "../scripts/triage-rules.mjs";
import { TRIAGE_FEATURES as SETUP_FEATURES } from "../scripts/medic-setup.mjs";
import { medicUses, MEDIC_PLANS } from "../scripts/medic-uses.mjs";
import { defineMedicPools, setLifeSupport } from "../scripts/medic-features.mjs";
import { clearPoolRegistry } from "../scripts/resource-pools.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor } from "./base-classes-fixture.mjs";

const lifeSupportOf = actor => actor.flags.ak5e.resourcePools.lifeSupport.value;

function medic(level = 15, branch = "triage") {
  clearPoolRegistry();
  defineMedicPools();
  const actor = createTestActor({
    name: "Triage probe Medic", class: "class-medic",
    branch: `subclass-medic-${branch}`, level,
    abilities: { int: { value: 16, mod: 3 }, wis: { value: 14, mod: 2 } }
  });
  actor.flags.ak5e = { medic: { enabled: true, spellcastingAbility: "int" } };
  setLifeSupport(actor, 100, "adversarial setup");
  return actor;
}

function patient({ hp = 0, mettle = 0, dying = {} } = {}) {
  const actor = createTestActor({ name: "Triage probe patient", level: 1 });
  actor.system.attributes.hp = { value: hp, max: 30 };
  actor.flags.ak5e = { dying: { mettle, ...dying } };
  return actor;
}

const warningIds = warnings => warnings.map(warning => warning.id);

/* ---------------------------------------------------------------- P1: odd Urgent Care rounding */

test("P1 an odd Urgent Care roll leaves the amount unresolved and offers the down/up reading", () => {
  const odd = urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10 });
  assert.equal(odd.eligible, true);
  assert.equal(odd.amount, null, "an odd half must stay unresolved without a rounding reading");
  assert.ok(odd.warnings.includes("roundingUnknown"));
  assert.equal(odd.roundingReading, URGENT_CARE_ROUNDING_READING);
  assert.equal(urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10, rounding: "up" }).amount, 4);
  assert.equal(urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10, rounding: "down" }).amount, 3);
  assert.equal(urgentCareCentre({ rolledHealing: 24, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10 }).amount, 12);
});

test("P2 the runtime must not silently pick a down rounding for an odd roll after only overriding the warning", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  let result, error;
  try {
    result = await medicUses.command(actor, "urgentCareCentre", {
      confirmed: true, rolledHealing: 7, isLevelledArt: true, isSelfHeal: true,
      recipientDistanceFeet: 0, overrides: ["roundingUnknown"]
    }, "p2-odd-default");
  } catch (caught) { error = caught; }
  if (error) {
    assert.equal(error.name, "AK5eReading",
      `overriding roundingUnknown must still require a down/up reading, but the use failed as ${error.name}: ${error.message}`);
  } else {
    assert.equal(result.auraHeal, null,
      `no down/up reading was chosen, but the runtime applied ${result.auraHeal} for a roll of ${result.rolled} (silent floor default)`);
  }
});

/* ---------------------------------------------------------------- P3-P4: invented inputs */

test("P3 a missing rolled Healing must not be invented as 10 by the runtime", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  let result, error;
  try {
    result = await medicUses.command(actor, "urgentCareCentre", {
      confirmed: true, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 0
    }, "p3-missing-roll");
  } catch (caught) { error = caught; }
  if (error) {
    assert.match(error.message, /rolled|healing|amount/i,
      `a missing rolled Healing must be reported, not defaulted; got ${error.name}: ${error.message}`);
  } else {
    assert.fail(`missing rolledHealing was accepted and healed ${result.auraHeal} from an invented ${result.rolled}`);
  }
});

test("P4 a missing recipient distance must warn rangeUnknown instead of defaulting to 0 feet", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const plan = MEDIC_PLANS.urgentCareCentre(actor, {}, {
    rolledHealing: 24, isLevelledArt: true, isSelfHeal: true
  });
  assert.ok(warningIds(plan.warnings).includes("rangeUnknown"),
    `missing recipientDistanceFeet was treated as 0 ft in range; warnings were [${warningIds(plan.warnings)}]`);
});

/* ---------------------------------------------------------------- P5-P6: malformed amounts and distances */

test("P5 malformed Urgent Care amounts, rounding and distances throw in the pure quote", () => {
  for (const bad of [undefined, null, true, "7", "", NaN, Infinity, -1, 7.5]) {
    assert.throws(() => urgentCareCentre({ rolledHealing: bad, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10 }),
      `rolledHealing ${String(bad)} must throw`);
  }
  for (const bad of [-1, NaN, Infinity, "10", true]) {
    assert.throws(() => urgentCareCentre({ rolledHealing: 24, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: bad }),
      `recipientDistanceFeet ${String(bad)} must throw`);
  }
  assert.throws(() => urgentCareCentre({ rolledHealing: 24, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10, rounding: "nearest" }), RangeError);
  // Unknown range is a warning, not a throw: null is the explicit "not supplied" value.
  const unknown = urgentCareCentre({ rolledHealing: 24, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: null });
  assert.ok(unknown.warnings.includes("rangeUnknown"));
  assert.equal(unknown.amount, 12);
});

test("P6 malformed Stop the Flow touch distances throw in the pure quote", () => {
  for (const bad of [-1, NaN, Infinity, "5", true]) {
    assert.throws(() => stopTheFlow({ targetHp: 0, currentMettle: 0, lifeSupport: 20, touchDistanceFeet: bad }),
      `touchDistanceFeet ${String(bad)} must throw`);
  }
  const unknown = stopTheFlow({ targetHp: 0, currentMettle: 0, lifeSupport: 20, touchDistanceFeet: null });
  assert.ok(unknown.warnings.includes("touchRangeUnknown"));
});

test("P7 the runtime must not coerce a malformed string rolled Healing", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  await assert.rejects(
    () => medicUses.command(actor, "urgentCareCentre", {
      confirmed: true, rolledHealing: "7", isLevelledArt: true, isSelfHeal: true,
      recipientDistanceFeet: 0, overrides: ["roundingUnknown"]
    }, "p7-string-amount"),
    { name: "TypeError" },
    "the pure quote rejects \"7\"; the runtime must not coerce the same malformed amount"
  );
});

/* ---------------------------------------------------------------- P8-P9: Mettle cap and negative grant */

test("P8 current Mettle above the hard cap of 8 is rejected before any Life Support is spent", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  assert.throws(() => stopTheFlow({ targetHp: 0, currentMettle: 9, lifeSupport: 20 }), RangeError);
  const capped = stopTheFlow({ targetHp: 0, currentMettle: 8, lifeSupport: 20 });
  assert.equal(capped.mettleGranted, 0);
  assert.equal(capped.mettleAfter, 8);

  const actor = medic();
  const target = patient({ hp: 0, mettle: 9 });
  await assert.rejects(
    () => medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "p8-mettle-9"),
    RangeError
  );
  assert.equal(lifeSupportOf(actor), 100, "a rejected quote must not spend Life Support");
  assert.equal(target.flags.ak5e.dying.mettle, 9, "a rejected quote must not change Mettle");
});

test("P9 negative Mettle is rejected, not clamped into a grant", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  assert.throws(() => stopTheFlow({ targetHp: 0, currentMettle: -1, lifeSupport: 20 }), RangeError);

  const actor = medic();
  const target = patient({ hp: 0, mettle: -1 });
  await assert.rejects(
    () => medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "p9-mettle-negative"),
    RangeError
  );
  assert.equal(lifeSupportOf(actor), 100);
  assert.equal(target.flags.ak5e.dying.mettle, -1);
});

/* ---------------------------------------------------------------- P10-P12: Stop the Flow conditions */

test("P10 a target that is not Dying warns but does not spend before the override", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient({ hp: 5, mettle: 0 });
  await assert.rejects(
    () => medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "p10-not-dying"),
    error => error.name === "AK5eWarnings" && error.warnings.some(warning => warning.id === "targetDying")
  );
  assert.equal(lifeSupportOf(actor), 100, "an unconfirmed warning must not spend Life Support");
  assert.equal(target.flags.ak5e.dying.mettle, 0);
});

test("P11 a repeat while Dying warns and the repeat is blocked until explicitly overridden", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient({ hp: 0, mettle: 4 });
  const first = await medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "p11-first");
  assert.equal(first.mettleGranted, 4);
  assert.equal(lifeSupportOf(actor), 80);

  await assert.rejects(
    () => medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "p11-repeat"),
    error => error.name === "AK5eWarnings" && error.warnings.some(warning => warning.id === "repeatStopTheFlow")
  );
  assert.equal(lifeSupportOf(actor), 80, "blocked repeat must not spend a second 20 Life Support");
  assert.equal(target.flags.ak5e.dying.mettle, 8);

  const repeated = await medicUses.command(actor, "stopTheFlow", {
    confirmed: true, targetUuid: target.uuid, overrides: ["repeatStopTheFlow"]
  }, "p11-repeat-override");
  assert.equal(repeated.mettleGranted, 0, "the hard cap leaves nothing to grant");
  assert.equal(target.flags.ak5e.dying.mettle, 8);
  assert.equal(lifeSupportOf(actor), 60);
});

test("P12 an out-of-touch target warns and does not spend until the override", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient({ hp: 0, mettle: 0 });
  await assert.rejects(
    () => medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid, touchDistanceFeet: 5 }, "p12-out-of-touch"),
    error => error.name === "AK5eWarnings" && error.warnings.some(warning => warning.id === "outOfTouchRange")
  );
  assert.equal(lifeSupportOf(actor), 100);
  assert.equal(target.flags.ak5e.dying.mettle, 0);

  const applied = await medicUses.command(actor, "stopTheFlow", {
    confirmed: true, targetUuid: target.uuid, touchDistanceFeet: 5, overrides: ["outOfTouchRange"]
  }, "p12-out-of-touch-override");
  assert.equal(applied.mettleGranted, 6);
  assert.equal(lifeSupportOf(actor), 80);
});

/* ---------------------------------------------------------------- P13: frozen source rows */

test("P13 every frozen Triage row is immutable in both the quote module and the setup table", () => {
  assert.equal(Object.isFrozen(TRIAGE_RULES), true);
  for (const [name, table] of Object.entries(TRIAGE_RULES)) {
    assert.equal(Object.isFrozen(table), true, `TRIAGE_RULES.${name} must be frozen`);
  }
  assert.equal(Object.isFrozen(QUOTE_FEATURES), true);
  assert.equal(Object.isFrozen(SETUP_FEATURES), true);
  for (const row of SETUP_FEATURES) assert.equal(Object.isFrozen(row), true);

  assert.throws(() => { TRIAGE_RULES.stopTheFlow.mettleHardCap = 99; }, TypeError);
  assert.throws(() => { TRIAGE_RULES.urgentCareCentre.radiusFeet = 100; }, TypeError);
  assert.throws(() => { QUOTE_FEATURES.mobileHospital = 1; }, TypeError);
  assert.throws(() => { SETUP_FEATURES[0].level = 99; }, TypeError);
  assert.throws(() => { SETUP_FEATURES.push({ id: "forged", level: 1, name: "Forged" }); }, TypeError);

  assert.equal(TRIAGE_RULES.stopTheFlow.mettleHardCap, 8);
  assert.equal(QUOTE_FEATURES.mobileHospital, 15);
  assert.equal(SETUP_FEATURES[0].level, 1);
  assert.equal(SETUP_FEATURES.length, 5);
});

/* ---------------------------------------------------------------- P14: branch and level warnings */

test("P14 Triage plans warn on the wrong subclass and on too low a level", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const physician = medic(15, "physician");
  for (const [name, data] of [
    ["urgentCareCentre", { rolledHealing: 24 }],
    ["stopTheFlow", {}],
    ["mobileHospital", {}]
  ]) {
    const plan = MEDIC_PLANS[name](physician, {}, data);
    assert.ok(warningIds(plan.warnings).includes("branch"),
      `${name} must warn when the Actor has the physician branch; warnings were [${warningIds(plan.warnings)}]`);
  }
  const lowTriage = medic(3, "triage");
  assert.ok(warningIds(MEDIC_PLANS.urgentCareCentre(lowTriage, {}, { rolledHealing: 24 }).warnings).includes("level"));
  const midTriage = medic(5, "triage");
  assert.ok(warningIds(MEDIC_PLANS.onTheScene(midTriage, {}, { targetUuids: [], withTouchOfLifeAndDeath: true }).warnings)
    .includes("touchOfLifeAndDeathLevel"));
  const readyTriage = medic(15, "triage");
  assert.equal(warningIds(MEDIC_PLANS.urgentCareCentre(readyTriage, {}, { rolledHealing: 24 }).warnings).includes("branch"), false);
});

/* ---------------------------------------------------------------- P15: duplicate application */

test("P15 a duplicate target and a replayed operation apply once and undo once", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient({ hp: 0 });
  const data = {
    confirmed: true, targetUuids: [target.uuid, target.uuid], amount: 10,
    movedWithinReach: 5, overrides: ["duplicateTargets"]
  };
  assert.ok(warningIds(MEDIC_PLANS.onTheScene(actor, {}, data).warnings).includes("duplicateTargets"));

  const first = await medicUses.command(actor, "onTheScene", data, "p15-duplicate");
  assert.equal(target.system.attributes.hp.value, 10, "the same Creature must regain Hit Points once");
  assert.equal(lifeSupportOf(actor), 90, "the duplicate entry must not spend a second 10 Life Support");

  const replay = await medicUses.command(actor, "onTheScene", data, "p15-duplicate");
  assert.deepEqual(replay, first, "replaying the operation ID returns the recorded result");
  assert.equal(target.system.attributes.hp.value, 10);
  assert.equal(lifeSupportOf(actor), 90);

  await medicUses.command(actor, "undoUse", { useId: "p15-duplicate" });
  assert.equal(target.system.attributes.hp.value, 0, "undo restores the once-applied heal only");
  assert.equal(lifeSupportOf(actor), 100);
});

test("P16 a replayed Stop the Flow operation grants Mettle and spends Life Support once", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient({ hp: 0, mettle: 0 });
  const data = { confirmed: true, targetUuid: target.uuid };
  const first = await medicUses.command(actor, "stopTheFlow", data, "p16-replay");
  const replay = await medicUses.command(actor, "stopTheFlow", data, "p16-replay");
  assert.deepEqual(replay, first);
  assert.equal(target.flags.ak5e.dying.mettle, 6);
  assert.equal(lifeSupportOf(actor), 80);
});
