/** Ten-vector adversarial attack pass for Physician pure rules (Ch. 3 C3:4871-4902).
 * Tests assert the guards the module claims: malformed input throws, unmet table
 * prerequisites warn (never throw), unknown data never becomes eligible, and
 * physicianQuote cannot green-light a use the concrete function would reject.
 * Expected status is noted per test; ADV-10 is the deliberately RED probe.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  PHYSICIAN_FEATURES,
  availablePhysicianFeatures,
  physicianEligibility,
  physicianQuote,
  focusedTreatment,
  intravenousLine,
  intravenousLineBonus,
  hypocriticOath,
  hypocriticOathOutcome,
  inpatientCare,
  surgeonGeneral
} from "../scripts/physician-rules.mjs";

const unique = values => [...new Set(values)];

// ADV-01 · expected GREEN
test("ADV-01 oversized, non-finite, unsafe and malformed amounts are rejected, not clamped", () => {
  const badAmounts = [Number.MAX_VALUE, Infinity, -Infinity, NaN, 2 ** 53, 1.5, -1, "10", null, undefined];
  for (const bad of badAmounts) {
    assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: bad }),
      `intravenousLine lifeSupport=${String(bad)} must throw`);
    assert.throws(() => inpatientCare({ medicLevel: 11, rolledHealing: bad, lifeSupport: 20 }),
      `inpatientCare rolledHealing=${String(bad)} must throw`);
    assert.throws(() => hypocriticOath({ medicLevel: 7, rolledHealing: bad }),
      `hypocriticOath rolledHealing=${String(bad)} must throw`);
    assert.throws(() => hypocriticOathOutcome({ rolledHealing: bad, saveSucceeded: true }),
      `hypocriticOathOutcome rolledHealing=${String(bad)} must throw`);
    assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: bad }),
      `surgeonGeneral restoredAmount=${String(bad)} must throw`);
  }
  // targetCount treats null/undefined as "unknown" by design; everything else is malformed.
  for (const bad of [Number.MAX_VALUE, Infinity, -Infinity, NaN, 2 ** 53, 1.5, -1, "10"]) {
    assert.throws(() => focusedTreatment({ proficiencyBonus: 4, targetCount: bad }),
      `focusedTreatment targetCount=${String(bad)} must throw`);
    assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: 10, targetCount: bad }),
      `surgeonGeneral targetCount=${String(bad)} must throw`);
  }

  // Doubling must not overflow the safe-integer range silently.
  assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: 2 ** 52 }), RangeError);
  const largestSafe = 2 ** 53 - 1;
  assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: largestSafe }), RangeError);
  const edge = surgeonGeneral({ medicLevel: 15, restoredAmount: 2 ** 52 - 1 });
  assert.equal(Number.isSafeInteger(edge.amount), true);
  assert.equal(edge.amount, (2 ** 52 - 1) * 2);
});

// ADV-02 · expected GREEN
test("ADV-02 explicit null booleans, formulas, sources and levels throw instead of defaulting", () => {
  const nullBooleans = [
    () => focusedTreatment({ proficiencyBonus: 4, isRoll: null }),
    () => focusedTreatment({ proficiencyBonus: 4, useFeature: null }),
    () => intravenousLine({ medicLevel: 4, lifeSupport: 10, canSee: null }),
    () => intravenousLine({ medicLevel: 4, lifeSupport: 10, unwilling: null }),
    () => intravenousLineBonus({ medicLevel: 4, isTunedTarget: null }),
    () => intravenousLineBonus({ medicLevel: 4, usedThisTurn: null }),
    () => inpatientCare({ medicLevel: 11, rolledHealing: 20, lifeSupport: 15, reactionAvailable: null }),
    () => inpatientCare({ medicLevel: 11, rolledHealing: 20, lifeSupport: 15, isRoll: null }),
    () => hypocriticOath({ medicLevel: 7, rolledHealing: 10, isRoll: null }),
    () => hypocriticOathOutcome({ rolledHealing: 10, saveSucceeded: null }),
    () => physicianQuote("hypocriticOath", { medicLevel: 7, isRoll: null }),
    () => physicianQuote("inpatientCare", { medicLevel: 11, reactionAvailable: null }),
    () => physicianQuote("intravenousLine", { medicLevel: 4, canSee: null })
  ];
  for (const fn of nullBooleans) assert.throws(fn, TypeError);

  assert.throws(() => focusedTreatment({ proficiencyBonus: 4, baseFormula: null }), TypeError);
  assert.throws(() => physicianQuote("hypocriticOath", { medicLevel: 7, formula: null }), TypeError);
  assert.throws(() => physicianQuote("surgeonGeneral", { medicLevel: 15, formula: null }), TypeError);
  assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: 10, source: null }), RangeError);
  assert.throws(() => physicianQuote("surgeonGeneral", { medicLevel: 15, source: null }), RangeError);
  assert.throws(() => physicianEligibility("focusedTreatment", { medicLevel: 1, branch: null }), TypeError);
  assert.throws(() => intravenousLine({ medicLevel: 4, lifeSupport: null }), TypeError);
  assert.throws(() => intravenousLine({ medicLevel: null, lifeSupport: 10 }), TypeError);
});

// ADV-03 · expected GREEN
test("ADV-03 unknown targets resolve to null eligibility, never true, and non-counts throw", () => {
  const focused = focusedTreatment({ proficiencyBonus: 4, targetCount: null });
  assert.equal(focused.eligible, null);
  assert.notEqual(focused.eligible, true);
  assert.equal(focused.bonus, 0);
  assert.deepEqual(focused.warnings, ["targetCountUnknown"]);

  const surgeon = surgeonGeneral({ medicLevel: 15, restoredAmount: 10, targetCount: null });
  assert.equal(surgeon.eligible, null);
  assert.notEqual(surgeon.eligible, true);
  assert.deepEqual(surgeon.warnings, ["targetCountUnknown"]);

  const quoted = physicianQuote("surgeonGeneral", { medicLevel: 15, targetCount: null });
  assert.equal(quoted.eligible, null);
  assert.notEqual(quoted.eligible, true);
  assert.deepEqual(quoted.warnings, ["targetCountUnknown"]);

  for (const bad of ["1", NaN, Infinity, 1.5, 2 ** 53]) {
    assert.throws(() => focusedTreatment({ proficiencyBonus: 4, targetCount: bad }));
    assert.throws(() => surgeonGeneral({ medicLevel: 15, restoredAmount: 10, targetCount: bad }));
  }
});

// ADV-04 · expected GREEN
test("ADV-04 every level failure stays visible as a warning and blocks eligibility", () => {
  const iv = intravenousLine({ medicLevel: 3, lifeSupport: 20, targetDistanceFeet: 15, canSee: true });
  assert.equal(iv.eligible, false);
  assert.ok(iv.warnings.includes("levelTooLow"));

  const bonus = intravenousLineBonus({ medicLevel: 3 });
  assert.equal(bonus.eligible, false);
  assert.ok(bonus.warnings.includes("levelTooLow"));

  const oath = hypocriticOath({ medicLevel: 6, rolledHealing: 10 });
  assert.equal(oath.eligible, false);
  assert.ok(oath.warnings.includes("levelTooLow"));

  const care = inpatientCare({ medicLevel: 10, rolledHealing: 20, lifeSupport: 20 });
  assert.equal(care.eligible, false);
  assert.ok(care.warnings.includes("levelTooLow"));

  const surgeon = surgeonGeneral({ medicLevel: 14, restoredAmount: 10 });
  assert.equal(surgeon.eligible, false);
  assert.deepEqual(surgeon.warnings, ["levelTooLow"]);

  assert.deepEqual(physicianEligibility("surgeonGeneral", { medicLevel: 14 }), {
    id: "surgeonGeneral",
    requiredLevel: 15,
    eligible: false,
    warnings: ["levelTooLow"]
  });
  assert.deepEqual(physicianQuote("surgeonGeneral", { medicLevel: 14, formula: "2d6" }).warnings,
    ["levelTooLow"]);
  assert.equal(physicianQuote("surgeonGeneral", { medicLevel: 14, formula: "2d6" }).eligible, false);
});

// ADV-05 · expected GREEN
test("ADV-05 Surgeon-General doubling wraps the whole expression, preserving precedence", () => {
  for (const formula of ["1d6 + 2d8", "2d6+3", "healingRoll", "10", "a - b"]) {
    const quote = physicianQuote("surgeonGeneral", { medicLevel: 15, formula });
    assert.equal(quote.formula, `(${formula}) * 2`);
  }
  assert.equal(physicianQuote("surgeonGeneral", { medicLevel: 15 }).formula, "(restoredAmount) * 2");

  // A numeric amount doubles exactly once, including odd values.
  for (const amount of [0, 1, 7, 18]) {
    const result = surgeonGeneral({ medicLevel: 15, restoredAmount: amount });
    assert.equal(result.multiplier, 2);
    assert.equal(result.amount, amount * 2);
    assert.equal(result.formula, `${amount} * 2`);
  }

  assert.throws(() => physicianQuote("surgeonGeneral", { medicLevel: 15, formula: "" }), RangeError);
  assert.throws(() => physicianQuote("surgeonGeneral", { medicLevel: 15, formula: "   " }), RangeError);
});

// ADV-06 · expected GREEN (direct APIs)
test("ADV-06 malformed Medic levels are rejected by the direct APIs", () => {
  const badLevels = [0, 21, -1, 1.5, "7", "", NaN, Infinity, -Infinity, null, undefined, 2 ** 53];
  for (const level of badLevels) {
    assert.throws(() => availablePhysicianFeatures(level), `availablePhysicianFeatures(${String(level)})`);
    assert.throws(() => physicianEligibility("focusedTreatment", { medicLevel: level }),
      `physicianEligibility medicLevel=${String(level)}`);
    assert.throws(() => intravenousLine({ medicLevel: level, lifeSupport: 20, targetDistanceFeet: 15,
      canSee: true }), `intravenousLine medicLevel=${String(level)}`);
    assert.throws(() => intravenousLineBonus({ medicLevel: level }),
      `intravenousLineBonus medicLevel=${String(level)}`);
    assert.throws(() => hypocriticOath({ medicLevel: level, rolledHealing: 10 }),
      `hypocriticOath medicLevel=${String(level)}`);
    assert.throws(() => inpatientCare({ medicLevel: level, rolledHealing: 10, lifeSupport: 20 }),
      `inpatientCare medicLevel=${String(level)}`);
    assert.throws(() => surgeonGeneral({ medicLevel: level, restoredAmount: 10 }),
      `surgeonGeneral medicLevel=${String(level)}`);
  }
});

// ADV-07 · expected GREEN
test("ADV-07 forged branches and forged feature ids cannot become eligible", () => {
  for (const branch of ["therapist", "ward", "triage", "witchcraft", "Physician", "physician ",
    " physician", "physician\u0000"]) {
    const result = physicianEligibility("focusedTreatment", { medicLevel: 1, branch });
    assert.equal(result.eligible, false, `forged branch ${JSON.stringify(branch)}`);
    assert.deepEqual(result.warnings, ["wrongBranch"]);
  }
  assert.equal(physicianEligibility("focusedTreatment", { medicLevel: 1 }).eligible, true);
  assert.throws(() => physicianEligibility("focusedTreatment", { medicLevel: 1, branch: "" }), TypeError);

  for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty", "", null, 5]) {
    assert.throws(() => physicianEligibility(id, { medicLevel: 1 }), TypeError,
      `forged feature id ${String(id)}`);
    assert.throws(() => physicianQuote(id, { medicLevel: 1 }), TypeError,
      `forged quote id ${String(id)}`);
  }
});

// ADV-08 · expected GREEN
test("ADV-08 repeated application is deterministic, dedupes warnings and never accrues state", () => {
  const input = Object.freeze({ medicLevel: 1, lifeSupport: 0, targetDistanceFeet: 99,
    canSee: false, unwilling: true });
  const first = intravenousLine(input);
  const second = intravenousLine(input);
  assert.deepEqual(second, first);
  assert.deepEqual(first.warnings, ["levelTooLow", "targetNotVisible", "targetOutOfRange",
    "lifeSupportShort"]);
  assert.equal(unique(first.warnings).length, first.warnings.length);
  assert.equal(first.endsOnReuse, true);
  assert.equal(first.durationSeconds, 600);
  assert.equal(Object.hasOwn(first, "concentration"), false);

  first.warnings.push("callerMutation");
  assert.deepEqual(intravenousLine(input), second);

  assert.deepEqual(intravenousLineBonus({ medicLevel: 7, isTunedTarget: false,
    usedThisTurn: true }).warnings, ["notTunedTarget", "alreadyUsedThisTurn"]);
  assert.equal(intravenousLineBonus({ medicLevel: 7, usedThisTurn: true }).eligible, false);
});

// ADV-09 · expected GREEN
test("ADV-09 unmet table prerequisites and resource shortfalls warn without throwing", () => {
  const iv = intravenousLine({ medicLevel: 3, lifeSupport: 0, targetDistanceFeet: 99,
    canSee: false, unwilling: true });
  assert.equal(iv.eligible, false);
  assert.deepEqual(iv.warnings, ["levelTooLow", "targetNotVisible", "targetOutOfRange",
    "lifeSupportShort"]);
  assert.equal(iv.lifeSupportAfter, 0);
  assert.equal(iv.shortfall, 10);
  assert.equal(iv.save.required, true);

  const care = inpatientCare({ medicLevel: 3, rolledHealing: 20, lifeSupport: 0,
    reactionAvailable: false, isRoll: false });
  assert.equal(care.eligible, false);
  assert.deepEqual(care.warnings, ["levelTooLow", "noReaction", "notRolled", "lifeSupportShort"]);
  assert.equal(care.amount, 15);
  assert.equal(care.lifeSupportAfter, 0);
  assert.equal(care.shortfall, 15);

  const oath = hypocriticOath({ medicLevel: 3, rolledHealing: 20, isRoll: false });
  assert.equal(oath.eligible, false);
  assert.deepEqual(oath.warnings, ["levelTooLow", "notRolled"]);

  const branch = physicianEligibility("surgeonGeneral", { medicLevel: 15, branch: "ward" });
  assert.equal(branch.eligible, false);
  assert.deepEqual(branch.warnings, ["wrongBranch"]);

  // No prerequisite above throws; only malformed input does.
  assert.equal(PHYSICIAN_FEATURES.surgeonGeneral, 15);
});

// ADV-10 · expected RED (three guard gaps in physicianQuote)
test("ADV-10 physicianQuote validates caller-supplied resource and level context", () => {
  const breaks = [];

  // A zero Life Support pool is a known shortfall: the concrete intravenousLine
  // rejects it with lifeSupportShort, so the quote must not report eligible=true.
  const ivQuote = physicianQuote("intravenousLine", { medicLevel: 4, lifeSupport: 0,
    targetDistanceFeet: 15, canSee: true });
  if (ivQuote.eligible === true) {
    breaks.push(`physicianQuote(intravenousLine, lifeSupport:0) => eligible:true, warnings:${JSON.stringify(ivQuote.warnings)} (direct intravenousLine => eligible:false, ["lifeSupportShort"])`);
  }

  const careQuote = physicianQuote("inpatientCare", { medicLevel: 11, lifeSupport: 0 });
  if (careQuote.eligible === true) {
    breaks.push(`physicianQuote(inpatientCare, lifeSupport:0) => eligible:true, warnings:${JSON.stringify(careQuote.warnings)} (direct inpatientCare => eligible:false, ["lifeSupportShort"])`);
  }

  // Malformed lifeSupport supplied to a quote is ignored rather than validated.
  for (const bad of ["10", -5, null, Infinity]) {
    try {
      const quote = physicianQuote("intravenousLine", { medicLevel: 4, lifeSupport: bad,
        targetDistanceFeet: 15, canSee: true });
      if (quote.eligible === true) {
        breaks.push(`physicianQuote(intravenousLine, lifeSupport:${String(bad)}) => eligible:true (expected throw or warning)`);
      }
    } catch {
      // A throw is acceptable validation.
    }
  }

  // The fake level 0 is silently ignored by the Focused Treatment quote although
  // every sibling quote branch and availablePhysicianFeatures rejects it.
  try {
    const quote = physicianQuote("focusedTreatment", { medicLevel: 0, proficiencyBonus: 2 });
    breaks.push(`physicianQuote(focusedTreatment, medicLevel:0) => ${JSON.stringify(quote)} (expected RangeError)`);
  } catch {
    // Correct.
  }

  assert.deepEqual(breaks, [], `physicianQuote guard gaps:\n${breaks.join("\n")}`);
});
