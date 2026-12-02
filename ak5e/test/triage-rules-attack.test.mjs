// Five post-candidate attacks: input boundaries, purity and existing Medic-plan dispatch.
import test from "node:test";
import assert from "node:assert/strict";
import {
  onTheScene,
  urgentCareCentre,
  stopTheFlow,
  touchOfLifeAndDeath,
  mobileHospital,
  mobileHospitalTick,
  TRIAGE_FEATURES
} from "../scripts/triage-rules.mjs";
import { medicUses, MEDIC_PLANS } from "../scripts/medic-uses.mjs";
import { defineMedicPools, setLifeSupport } from "../scripts/medic-features.mjs";
import { clearPoolRegistry } from "../scripts/resource-pools.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor } from "./base-classes-fixture.mjs";

const scene = (overrides = {}) => ({
  medicLevel: 1, proficiencyBonus: 2, targetCount: 1,
  lifeSupport: 20, movedWithinReach: 5, ...overrides
});
const clone = value => structuredClone(value);

function medic(level = 15, branch = "triage") {
  clearPoolRegistry();
  defineMedicPools();
  const actor = createTestActor({
    name: "Triage quote probe", class: "class-medic",
    branch: `subclass-medic-${branch}`, level,
    abilities: { int: { value: 16, mod: 3 }, wis: { value: 14, mod: 2 } }
  });
  actor.flags.ak5e = { medic: { enabled: true, spellcastingAbility: "int" } };
  setLifeSupport(actor, 100, "test setup");
  return actor;
}

function patient() {
  const target = createTestActor({ name: "Dying quote probe", level: 1 });
  target.system.attributes.hp = { value: 0, max: 30 };
  target.flags.ak5e = { dying: { mettle: 4 } };
  return target;
}

test("A1 frozen inputs remain unchanged and hostile global objects cannot be read or written", () => {
  const input = Object.freeze(scene());
  const before = clone(input);
  const original = Object.getOwnPropertyDescriptor(globalThis, "game");
  let touched = 0;
  Object.defineProperty(globalThis, "game", {
    configurable: true,
    get() { touched++; throw new Error("pure Triage quotes read game"); }
  });
  try {
    assert.deepEqual(onTheScene(input), onTheScene(input));
    assert.deepEqual(input, before);
    assert.equal(touched, 0);
    assert.throws(() => { TRIAGE_FEATURES.mobileHospital = 1; }, TypeError);
    assert.equal(TRIAGE_FEATURES.mobileHospital, 15);
  } finally {
    if (original) Object.defineProperty(globalThis, "game", original);
    else delete globalThis.game;
  }
});

test("A2 malformed numeric and enum inputs throw instead of coercing or overflowing", () => {
  for (const bad of [undefined, null, true, "7", "", NaN, Infinity, 1.5, -1, Number.MAX_VALUE]) {
    assert.throws(() => urgentCareCentre({ rolledHealing: bad, isLevelledArt: true, isSelfHeal: true }));
  }
  for (const bad of [0, 21, -1, 1.5, "7", NaN]) assert.throws(() => onTheScene(scene({ medicLevel: bad })));
  assert.throws(() => onTheScene(scene({ mode: "damage" })), RangeError);
  assert.throws(() => onTheScene(scene({ proficiencyBonus: 1 })), RangeError);
  assert.throws(() => urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, rounding: "nearest" }), RangeError);
  assert.throws(() => stopTheFlow({ targetHp: 0, currentMettle: -1, lifeSupport: 20 }), RangeError);
  assert.throws(() => mobileHospital({ usesRemaining: 0.5 }), RangeError);
});

test("A3 unresolved source, range and repeat conditions warn without inventing eligibility", () => {
  const urgent = urgentCareCentre({ rolledHealing: 9, isLevelledArt: false, isSelfHeal: false });
  assert.equal(urgent.eligible, false);
  assert.equal(urgent.amount, null);
  assert.deepEqual(urgent.warnings, ["requiresLevelledArt", "requiresSelfHeal", "rangeUnknown"]);
  assert.ok(onTheScene(scene({ targetCount: 3, movementKnown: false, movedWithinReach: null, duplicateTargets: true, includesSelf: true })).warnings.includes("movementRangeUnknown"));
  assert.ok(stopTheFlow({ targetHp: 0, alreadyReceived: true, lifeSupport: 20 }).warnings.includes("repeatWhileDying"));
  assert.deepEqual(touchOfLifeAndDeath({ appliedViaOnTheScene: true, mode: "heal", lifeSupport: 10 }).effect, {
    condition: "unresolved", note: "tableAdjudicatesEndOrPause"
  });
  const tick = mobileHospitalTick({ alreadyHealed: true, recipientDistanceFeet: 31 });
  assert.equal(tick.eligible, false);
  assert.deepEqual(tick.warnings, ["alreadyHealedThisTurn", "recipientOutOfRange"]);
});

test("A4 all five established Medic branch plans dispatch through Triage quotes", async t => {
  setupFoundryGlobals();
  t.after(() => teardownFoundryGlobals());
  const actor = medic();
  const target = patient();
  const state = { undo: [] };

  const early = MEDIC_PLANS.onTheScene(medic(1), state, { targetUuids: [] });
  const scaled = MEDIC_PLANS.onTheScene(medic(7), state, { targetUuids: [] });
  assert.equal(early.rolls[0].formula, "1d6 + 3");
  assert.equal(scaled.rolls[0].formula, "2d6 + 3");

  assert.equal(MEDIC_PLANS.urgentCareCentre(actor, state, { rolledHealing: 24 }).warnings.length, 0);
  assert.ok(MEDIC_PLANS.mobileHospital(actor, state, {}).rolls[0].formula.includes("3d6"));
  assert.ok(MEDIC_PLANS.touchOfLifeAndDeath(actor, state, {}).warnings.some(w => w.id === "conditionDurationUnknown"));

  const use = await medicUses.command(actor, "stopTheFlow", { confirmed: true, targetUuid: target.uuid }, "triage-quote-cap");
  assert.equal(use.mettleGranted, 4);
  assert.equal(use.mettleAfter, 8);
  assert.equal(target.flags.ak5e.dying.mettle, 8);
  await medicUses.command(actor, "undoUse", { useId: "triage-quote-cap" });
  assert.equal(target.flags.ak5e.dying.mettle, 4);

  const other = medic(15, "physician");
  assert.ok(MEDIC_PLANS.mobileHospital(other, state, {}).warnings.some(w => w.id === "branch"));
});

test("A5 relay validation pins the actual capped Mettle grant, not an always-six forged write", () => {
  const receipt = { result: { mettleGranted: 4 } };
  const target = { uuid: "Actor.dying" };
  assert.equal(MEDIC_PLANS.stopTheFlow.validateTarget(null, receipt, { kind: "grantMettle", amount: 4 }, target), true);
  assert.equal(MEDIC_PLANS.stopTheFlow.validateTarget(null, receipt, { kind: "grantMettle", amount: 6 }, target), false);
  assert.equal(MEDIC_PLANS.stopTheFlow.validateTarget(null, receipt, { kind: "heal", amount: 4 }, target), false);
  assert.equal(MEDIC_PLANS.stopTheFlow.validateTarget(null, receipt, { kind: "grantMettle", amount: 4 }, null), false);
});
