/** Five adversarial boundary tests for Physician pure rules (Ch. 3 C3:4871-4902). */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  physicianEligibility,
  focusedTreatment,
  intravenousLine,
  intravenousLineBonus,
  hypocriticOath,
  hypocriticOathOutcome,
  inpatientCare,
  surgeonGeneral,
  availablePhysicianFeatures
} from "../scripts/physician-rules.mjs";

const frozen = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) frozen(value[key]);
    Object.freeze(value);
  }
  return value;
};

test("A1: branch, level and unknown data are warnings or precise malformed-input errors", () => {
  assert.deepEqual(physicianEligibility("intravenousLine", { medicLevel: 3, branch: "therapist" }), {
    id: "intravenousLine",
    requiredLevel: 4,
    eligible: false,
    warnings: ["wrongBranch", "levelTooLow"]
  });
  assert.equal(physicianEligibility("focusedTreatment", { medicLevel: 1 }).eligible, true);
  assert.throws(() => physicianEligibility("unknown", { medicLevel: 1 }), TypeError);
  assert.throws(() => physicianEligibility(null, { medicLevel: 1 }), TypeError);
  assert.throws(() => physicianEligibility("focusedTreatment", { medicLevel: 0 }), RangeError);
  assert.throws(() => physicianEligibility("focusedTreatment", { medicLevel: "4" }), TypeError);
  assert.throws(() => availablePhysicianFeatures(21), RangeError);
});

test("A2: single-target/roll boundaries never silently treat unknown as eligible", () => {
  assert.deepEqual(focusedTreatment({ proficiencyBonus: 5, targetCount: null }), {
    eligible: null,
    warnings: ["targetCountUnknown"],
    bonus: 0,
    cost: 0,
    formula: "0"
  });
  const declined = focusedTreatment({ proficiencyBonus: 5, useFeature: false, baseFormula: "3d8" });
  assert.equal(declined.eligible, true);
  assert.equal(declined.bonus, 0);
  assert.equal(declined.formula, "3d8");
  assert.equal(surgeonGeneral({ medicLevel: 15, restoredAmount: 10, targetCount: null }).eligible, null);
  assert.equal(surgeonGeneral({ medicLevel: 15, restoredAmount: 10, targetCount: 0 }).eligible, false);
  assert.throws(() => focusedTreatment({ proficiencyBonus: 1 }), RangeError);
  assert.throws(() => focusedTreatment({ proficiencyBonus: 4, targetCount: 1.5 }), RangeError);
  assert.throws(() => focusedTreatment({ proficiencyBonus: 4, isRoll: "yes" }), TypeError);
  assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: 10, source: "talent" }), RangeError);
});

test("A3: Life Support shortfalls and tuning limits quote all failures but never go negative", () => {
  const line = intravenousLine({ medicLevel: 4, lifeSupport: 0, targetDistanceFeet: 15.1,
    canSee: false, unwilling: true });
  assert.deepEqual(line.warnings, ["targetNotVisible", "targetOutOfRange", "lifeSupportShort"]);
  assert.equal(line.eligible, false);
  assert.equal(line.lifeSupportAfter, 0);
  assert.equal(line.shortfall, 10);
  assert.equal(line.save.onSuccess.formula, "2d8");
  assert.equal(intravenousLine({ medicLevel: 4, lifeSupport: 10, targetDistanceFeet: 15,
    canSee: true }).warnings.includes("targetOutOfRange"), false);
  assert.deepEqual(intravenousLineBonus({ medicLevel: 7, isTunedTarget: false,
    usedThisTurn: true }).warnings, ["notTunedTarget", "alreadyUsedThisTurn"]);
  assert.equal(intravenousLineBonus({ medicLevel: 7 }).formula, "2d6");
  assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: -1 }), RangeError);
  assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: 1.5 }), RangeError);
  assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: "10" }), TypeError);
  assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: 10, targetDistanceFeet: -1 }), RangeError);
});

test("A4: save outcomes and delayed healing use exact full/floor-half/max arithmetic", () => {
  for (const amount of [0, 1, 2, 15, 29, 30, 31]) {
    assert.equal(hypocriticOathOutcome({ rolledHealing: amount, saveSucceeded: true }).damage,
      Math.floor(amount / 2));
    assert.equal(hypocriticOathOutcome({ rolledHealing: amount, saveSucceeded: false }).damage, amount);
    assert.equal(inpatientCare({ medicLevel: 11, rolledHealing: amount,
      lifeSupport: 15 }).amount, Math.max(Math.floor(amount / 2), 15));
  }
  assert.equal(hypocriticOath({ medicLevel: 7, rolledHealing: 20, isRoll: false }).eligible, false);
  assert.deepEqual(inpatientCare({ medicLevel: 11, rolledHealing: 30, lifeSupport: 0,
    isRoll: false }).warnings, ["notRolled", "lifeSupportShort"]);
  assert.throws(() => hypocriticOath({ medicLevel: 7, rolledHealing: -1 }), RangeError);
  assert.throws(() => hypocriticOathOutcome({ rolledHealing: 1.5, saveSucceeded: true }), RangeError);
  assert.throws(() => hypocriticOathOutcome({ rolledHealing: 10, saveSucceeded: "yes" }), TypeError);
  assert.throws(() => inpatientCare({ medicLevel: 11, rolledHealing: 20, lifeSupport: 15,
    reactionAvailable: "yes" }), TypeError);
});

test("A5: pure quotes accept deep-frozen input, do not alias it, and contain no runtime I/O or dice execution", () => {
  const input = frozen({ medicLevel: 7, lifeSupport: 20, targetDistanceFeet: 15,
    canSee: true, unwilling: true });
  const first = intravenousLine(input);
  const snapshot = structuredClone(first);
  first.warnings.push("callerChange");
  first.save.onSuccess.formula = "999d8";
  assert.deepEqual(intravenousLine(input), snapshot);
  assert.equal(intravenousLineBonus(frozen({ medicLevel: 7 })).eligible, true);
  const healing = surgeonGeneral(frozen({ medicLevel: 15, restoredAmount: 9, source: "operatorSkill" }));
  assert.equal(healing.amount, 18);
  const source = readFileSync(new URL("../scripts/physician-rules.mjs", import.meta.url), "utf8");
  for (const pattern of [/\bgame\./, /\bui\./, /\bHooks\./, /\bfoundry\./,
    /\bMath\.random\b/, /\bnew\s+Roll\b/, /\bRoll\s*\(/, /\bglobalThis\b/]) {
    assert.equal(pattern.test(source), false, `forbidden runtime dependency ${pattern}`);
  }
});
