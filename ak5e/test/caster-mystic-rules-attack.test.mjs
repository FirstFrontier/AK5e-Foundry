// Adversarial attack suite for CM-R, the pure Mystic rule module (lane `caster-mystic-r`).
// Binding spec: .codex-work/caster-mystic/SPEC-caster-mystic.md (v3) WP CM-R, AC R1-R8.
// Source: AK5e_1.3.1_Foundry_Source/03_chapter_3_character_classes.txt C3:683-711.
// This file never edits production code; every test pins a spec/source boundary.
import test from "node:test";
import assert from "node:assert/strict";

// Dynamic import keeps an absent module a test failure, not a loader crash.
let rules = {};
let moduleError = null;
try {
  rules = await import("../scripts/caster-mystic-rules.mjs");
} catch (error) {
  moduleError = error;
}

const {
  MYSTIC_RULES,
  mysticChargeMax,
  readMysticCharge,
  mysticRitualDelta,
  mysticBurstTerms,
  mysticTurnGain,
  mysticFeedbackGain,
  mysticSurgeBonus,
  mysticPotentTerms
} = rules;

const clone = value => JSON.parse(JSON.stringify(value));
const nullRecord = patch => Object.assign(Object.create(null), patch);

test("ATTACK namespace contains only the nine frozen exports", () => {
  assert.equal(
    moduleError,
    null,
    `CM-R module failed to load: ${moduleError?.message ?? "unknown error"}`
  );
  assert.deepEqual(Object.keys(rules).sort(), [
    "MYSTIC_RULES",
    "mysticBurstTerms",
    "mysticChargeMax",
    "mysticFeedbackGain",
    "mysticPotentTerms",
    "mysticRitualDelta",
    "mysticSurgeBonus",
    "mysticTurnGain",
    "readMysticCharge"
  ]);
  assert.equal(Object.isFrozen(MYSTIC_RULES), true);
  assert.throws(() => { MYSTIC_RULES.turboLevel = 1; }, TypeError);
});

test("ATTACK level thresholds sit exactly at 9/10, 5/6 and 14/15", () => {
  assert.equal(mysticChargeMax(9), 2);
  assert.equal(mysticChargeMax(10), 3);
  assert.equal(mysticSurgeBonus({ level: 5, chargesSpent: 1, cantrip: true }), 0);
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: 1, cantrip: true }), 1);
  assert.equal(mysticFeedbackGain({ level: 14, artLevel: 9, actualSpent: 1, completed: true }), 0);
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 9, actualSpent: 1, completed: true }), 2);
});

test("ATTACK read clamps a giant stored value and rejects corrupt storage", () => {
  assert.deepEqual(readMysticCharge(Number.MAX_SAFE_INTEGER, 10), { value: 3, max: 3 });
  assert.deepEqual(readMysticCharge(2, 9), { value: 2, max: 2 });
  assert.throws(() => readMysticCharge(-1, 1), /must not be negative/);
  assert.throws(() => readMysticCharge("2", 1), /finite number/);
  assert.throws(() => readMysticCharge(0.5, 1), /safe integer/);
  assert.throws(() => readMysticCharge(NaN, 1), /finite number/);
  assert.throws(() => readMysticCharge(Infinity, 1), /finite number/);
  assert.throws(() => readMysticCharge(0, "10"), /Caster level/);
  assert.throws(() => readMysticCharge(0, 10.5), /Caster level/);
});

test("ATTACK ritual rejects charge above max instead of silently clamping a gain", () => {
  assert.throws(() => mysticRitualDelta({ ap: 3, charge: 3, max: 2, requested: 1 }), /exceed its maximum/);
  assert.throws(() => mysticRitualDelta({ ap: -1, charge: 0, max: 2, requested: 0 }), /Ritual AP/);
  assert.throws(() => mysticRitualDelta({ ap: 3, charge: -1, max: 2, requested: 0 }), /Mystic Charge/);
  assert.throws(() => mysticRitualDelta({ ap: 3, charge: 0, max: -1, requested: 0 }), /maximum/);
  assert.throws(() => mysticRitualDelta({ ap: 3, charge: 0, max: 2, requested: -1 }), /Requested ritual AP/);
});

test("ATTACK ritual safe-integer extremes do not overflow AP, Charge or shortfall", () => {
  assert.deepEqual(
    mysticRitualDelta({ ap: Number.MAX_SAFE_INTEGER, charge: 0, max: 3, requested: Number.MAX_SAFE_INTEGER }),
    { apAfter: 0, actualSpent: Number.MAX_SAFE_INTEGER, chargeAfter: 3, gained: 3, shortfall: 0 }
  );
  assert.deepEqual(
    mysticRitualDelta({ ap: Number.MAX_SAFE_INTEGER, charge: 0, max: 2, requested: Number.MAX_SAFE_INTEGER - 1 }),
    { apAfter: 1, actualSpent: Number.MAX_SAFE_INTEGER - 1, chargeAfter: 2, gained: 2, shortfall: 0 }
  );
});

test("ATTACK ritual override above the printed limit is math, not a thrown error", () => {
  assert.doesNotThrow(() => mysticRitualDelta({ ap: 100, charge: 0, max: 3, requested: 100 }));
  assert.deepEqual(
    mysticRitualDelta({ ap: 100, charge: 0, max: 3, requested: 100 }),
    { apAfter: 0, actualSpent: 100, chargeAfter: 3, gained: 3, shortfall: 0 }
  );
});

test("ATTACK burst refuses a count whose total casts would leave the safe integer range", () => {
  assert.throws(() => mysticBurstTerms({ charge: Number.MAX_SAFE_INTEGER }), /too large/);
  assert.deepEqual(mysticBurstTerms({ charge: Number.MAX_SAFE_INTEGER - 1 }), {
    spent: Number.MAX_SAFE_INTEGER - 1,
    total: Number.MAX_SAFE_INTEGER,
    remaining: Number.MAX_SAFE_INTEGER - 1,
    noCritical: true
  });
  assert.throws(() => mysticBurstTerms({ charge: -1 }), /Mystic Charge/);
  assert.throws(() => mysticBurstTerms({ charge: 1, noCritical: false }), /unknown key/);
});

test("ATTACK turn gain does not scale with AP and rejects a non-boolean skipped flag", () => {
  assert.equal(mysticTurnGain({ apSpent: Number.MAX_SAFE_INTEGER, chargesSpent: 0 }), 1);
  assert.equal(mysticTurnGain({ apSpent: 1, chargesSpent: Number.MAX_SAFE_INTEGER }), 0);
  assert.throws(() => mysticTurnGain({ apSpent: 1, chargesSpent: 0, skipped: "false" }), /Turn skipped/);
  assert.throws(() => mysticTurnGain({ apSpent: 1, chargesSpent: 0, skipped: 1 }), /Turn skipped/);
});

test("ATTACK feedback rejects non-boolean completion and non-numeric levels", () => {
  assert.throws(
    () => mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: 1, completed: "true" }),
    /Art completed/
  );
  assert.throws(
    () => mysticFeedbackGain({ level: "15", artLevel: 6, actualSpent: 1, completed: true }),
    /Caster level/
  );
  assert.throws(
    () => mysticFeedbackGain({ level: 15, artLevel: 6.5, actualSpent: 1, completed: true }),
    /Art level/
  );
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: Number.MAX_SAFE_INTEGER, completed: true }), 2);
});

test("ATTACK surge rejects a non-boolean cantrip flag and returns a nonnegative counter", () => {
  assert.throws(() => mysticSurgeBonus({ level: 6, chargesSpent: 1, cantrip: 1 }), /Cantrip/);
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: Number.MAX_SAFE_INTEGER, cantrip: true }), Number.MAX_SAFE_INTEGER);
  assert.equal(mysticSurgeBonus({ level: Number.MAX_SAFE_INTEGER, chargesSpent: 1, cantrip: true }), 1);
});

test("ATTACK potent rounds only on request and never caps large amounts", () => {
  assert.deepEqual(mysticPotentTerms({ amount: 1, rounding: "down" }), { half: 0, noAdditionalEffects: true });
  assert.deepEqual(mysticPotentTerms({ amount: 1, rounding: "up" }), { half: 1, noAdditionalEffects: true });
  assert.deepEqual(mysticPotentTerms({ amount: 0, rounding: "up" }), { half: 0, noAdditionalEffects: true });
  assert.deepEqual(
    mysticPotentTerms({ amount: Number.MAX_SAFE_INTEGER, rounding: "down" }),
    { half: Math.floor(Number.MAX_SAFE_INTEGER / 2), noAdditionalEffects: true }
  );
  assert.deepEqual(
    mysticPotentTerms({ amount: Number.MAX_SAFE_INTEGER, rounding: "up" }),
    { half: Math.ceil(Number.MAX_SAFE_INTEGER / 2), noAdditionalEffects: true }
  );
  for (const rounding of [undefined, null, "DOWN", "floor", 1, {}]) {
    assert.throws(() => mysticPotentTerms({ amount: 7, rounding }), /rounding/);
  }
  assert.throws(() => mysticPotentTerms({ amount: "7", rounding: "down" }), /Reviewed damage/);
  assert.throws(() => mysticPotentTerms({ amount: -7, rounding: "down" }), /Reviewed damage/);
});

test("ATTACK results are fresh objects, not shared singletons or input aliases", () => {
  const burst = mysticBurstTerms({ charge: 2 });
  burst.total = 99;
  assert.equal(mysticBurstTerms({ charge: 2 }).total, 3, "a caller cannot corrupt the next result");

  const ritualInput = { ap: 2, charge: 0, max: 2, requested: 2 };
  const before = clone(ritualInput);
  const ritual = mysticRitualDelta(ritualInput);
  assert.notEqual(ritual, ritualInput);
  assert.deepEqual(ritualInput, before);

  const potentInput = { amount: 7, rounding: "down" };
  const potent = mysticPotentTerms(potentInput);
  assert.notEqual(potent, potentInput);
  assert.deepEqual(potentInput, { amount: 7, rounding: "down" });
  assert.equal(Object.getPrototypeOf(potent), Object.prototype);
});

test("ATTACK null-prototype records are valid plain input", () => {
  assert.deepEqual(readMysticCharge(1, 3), { value: 1, max: 2 });
  assert.deepEqual(mysticBurstTerms(nullRecord({ charge: 1 })), {
    spent: 1, total: 2, remaining: 1, noCritical: true
  });
  assert.equal(mysticTurnGain(nullRecord({ apSpent: 1, chargesSpent: 0 })), 1);
});

test("ATTACK prototype pollution attempts are rejected without touching Object.prototype", () => {
  const polluted = JSON.parse('{"ap":1,"charge":0,"max":2,"requested":1,"__proto__":{"polluted":true}}');
  assert.throws(() => mysticRitualDelta(polluted), /__proto__/);
  assert.equal({}.polluted, undefined, "global Object.prototype stays clean");

  const inherited = Object.create({ charge: 1 });
  assert.throws(() => mysticBurstTerms(inherited), /plain object/);

  const constructorKey = JSON.parse('{"charge":1,"constructor":{"prototype":{"polluted":true}}}');
  assert.throws(() => mysticBurstTerms(constructorKey), /constructor/);

  const prototypeKey = JSON.parse('{"charge":1,"prototype":{}}');
  assert.throws(() => mysticBurstTerms(prototypeKey), /prototype/);
});

test("ATTACK accessors, arrays, primitives and missing required keys are rejected", () => {
  const accessor = { charge: 1 };
  Object.defineProperty(accessor, "spent", { get: () => 1, enumerable: true });
  assert.throws(() => mysticBurstTerms(accessor), /unknown key/);

  const getterOnly = {};
  Object.defineProperty(getterOnly, "amount", { get: () => 7, enumerable: true });
  Object.defineProperty(getterOnly, "rounding", { value: "down", enumerable: true });
  assert.throws(() => mysticPotentTerms(getterOnly), /data property/);

  for (const input of [null, undefined, 7, "charge", [], [1]]) {
    assert.throws(() => mysticBurstTerms(input), /plain object/);
  }
  assert.throws(() => mysticBurstTerms({}), /missing charge/);
  assert.throws(() => mysticTurnGain({ apSpent: 1 }), /missing chargesSpent/);
  assert.throws(() => mysticPotentTerms({ amount: 7 }), /missing rounding/);
});

test("ATTACK every function rejects numeric strings instead of coercing them", () => {
  assert.throws(() => mysticChargeMax("9"), /Caster level/);
  assert.throws(() => mysticRitualDelta({ ap: "1", charge: 0, max: 2, requested: 1 }), /Ritual AP/);
  assert.throws(() => mysticBurstTerms({ charge: "2" }), /Mystic Charge/);
  assert.throws(() => mysticTurnGain({ apSpent: "1", chargesSpent: 0 }), /Arts Points spent/);
  assert.throws(() => mysticFeedbackGain({ level: 15, artLevel: "6", actualSpent: 1, completed: true }), /Art level/);
  assert.throws(() => mysticSurgeBonus({ level: 6, chargesSpent: "1", cantrip: true }), /Mystic Charge spent/);
  assert.throws(() => mysticPotentTerms({ amount: "7", rounding: "down" }), /Reviewed damage/);
});
