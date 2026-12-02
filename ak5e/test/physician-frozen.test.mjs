/** Five frozen acceptance tests for Physician pure rules (Ch. 3 C3:4871-4902). */
import test from "node:test";
import assert from "node:assert/strict";
import {
  PHYSICIAN_FEATURES,
  availablePhysicianFeatures,
  physicianQuote,
  focusedTreatment,
  intravenousLine,
  hypocriticOath,
  inpatientCare,
  surgeonGeneral
} from "../scripts/physician-rules.mjs";
import { physician, therapist, ward } from "../scripts/medic-branch-index.mjs";

test("F1: Physician has exactly the printed 1/4/7/11/15 feature progression", () => {
  assert.deepEqual(PHYSICIAN_FEATURES, {
    focusedTreatment: 1,
    intravenousLine: 4,
    hypocriticOath: 7,
    inpatientCare: 11,
    surgeonGeneral: 15
  });
  assert.equal(Object.isFrozen(PHYSICIAN_FEATURES), true);
  assert.deepEqual(availablePhysicianFeatures(4), ["focusedTreatment", "intravenousLine"]);
  assert.deepEqual(availablePhysicianFeatures(15), [
    "focusedTreatment", "intravenousLine", "hypocriticOath", "inpatientCare", "surgeonGeneral"
  ]);
  assert.equal(physician.PHYSICIAN_FEATURES, PHYSICIAN_FEATURES);
  assert.equal(therapist.THERAPIST_FEATURES.doctorIsIn, 4);
  assert.equal(ward.WARD_FEATURES.statusResistance, 4);
  for (const [id, level] of Object.entries(PHYSICIAN_FEATURES)) {
    const quote = physicianQuote(id, { medicLevel: level, proficiencyBonus: 2,
      targetCount: 1, targetDistanceFeet: 15, canSee: true });
    assert.equal(quote.eligible, true);
    assert.deepEqual(quote.warnings, []);
    assert.equal(typeof quote.cost, "number");
    assert.equal(typeof quote.formula, "string");
  }
});

test("F2: Focused Treatment adds PB only to a rolled result for one Creature", () => {
  assert.deepEqual(focusedTreatment({ proficiencyBonus: 4, baseFormula: "2d6" }), {
    eligible: true,
    warnings: [],
    bonus: 4,
    cost: 0,
    formula: "2d6 + 4"
  });
  assert.equal(focusedTreatment({ proficiencyBonus: 4, targetCount: 2, baseFormula: "2d6" }).bonus, 0);
  assert.deepEqual(focusedTreatment({ proficiencyBonus: 4, targetCount: 2, baseFormula: "2d6" }).warnings,
    ["notSingleTarget"]);
  assert.deepEqual(focusedTreatment({ proficiencyBonus: 4, isRoll: false, baseFormula: "6" }).warnings,
    ["notRolled"]);
});

test("F3: Intravenous Line quotes 10 LS, 15 feet, 10 minutes, CON outcomes and the level-scaled rider", () => {
  const quote = intravenousLine({ medicLevel: 7, lifeSupport: 10, targetDistanceFeet: 15,
    canSee: true, unwilling: true });
  assert.equal(quote.cost, 10);
  assert.equal(quote.lifeSupportAfter, 0);
  assert.equal(quote.shortfall, 0);
  assert.equal(quote.formula, "2d6");
  assert.equal(quote.durationSeconds, 600);
  assert.equal(quote.endsOnReuse, true);
  assert.deepEqual(quote.save, {
    required: true,
    ability: "con",
    dc: "medicSpellSaveDC",
    onFail: "tuned",
    onSuccess: { tuned: false, formula: "2d8", damageType: "necrotic" }
  });
  assert.deepEqual(quote.senses, { direction: true, belowHalfMaximumHp: true });
  assert.equal(intravenousLine({ medicLevel: 4, lifeSupport: 20, canSee: true }).formula, "1d6");
});

test("F4: Hypocritic Oath and Inpatient Care preserve the printed save and delayed-heal arithmetic", () => {
  const oath = hypocriticOath({ medicLevel: 7, rolledHealing: 21 });
  assert.deepEqual(oath.onFail, { damage: 21 });
  assert.deepEqual(oath.onSuccess, { damage: 10 });
  assert.deepEqual(oath.save, { ability: "con", dc: "medicSpellSaveDC" });
  assert.equal(oath.damageType, "necrotic");
  assert.equal(oath.countsAsHealingForFeatureTriggers, true);

  const care = inpatientCare({ medicLevel: 11, rolledHealing: 21, lifeSupport: 20, reactionAvailable: true });
  assert.equal(care.amount, 15);
  assert.equal(inpatientCare({ medicLevel: 11, rolledHealing: 40, lifeSupport: 20 }).amount, 20);
  assert.equal(care.cost, 15);
  assert.equal(care.lifeSupportAfter, 5);
  assert.equal(care.trigger, "beginningOfMedicsNextTurn");
});

test("F5: Surgeon-General doubles single-target healing and rule failures remain warnings", () => {
  assert.deepEqual(surgeonGeneral({ medicLevel: 15, restoredAmount: 18, source: "art" }), {
    eligible: true,
    warnings: [],
    cost: 0,
    multiplier: 2,
    amount: 36,
    formula: "18 * 2",
    source: "art"
  });
  assert.equal(surgeonGeneral({ medicLevel: 15, restoredAmount: 18, targetCount: 2 }).eligible, false);
  assert.deepEqual(inpatientCare({ medicLevel: 11, rolledHealing: 30, lifeSupport: 4,
    reactionAvailable: false }).warnings, ["noReaction", "lifeSupportShort"]);
  assert.equal(intravenousLine({ medicLevel: 4, lifeSupport: 4 }).lifeSupportAfter, 0);
  assert.equal(intravenousLine({ medicLevel: 4, lifeSupport: 4 }).shortfall, 6);
});
