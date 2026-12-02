// Frozen acceptance tests for CM-R, the pure Mystic rule module (lane `caster-mystic-r`).
// Spec: .codex-work/caster-mystic/SPEC-caster-mystic.md (v3) WP CM-R, AC R1-R8.
// Source: AK5e_1.3.1_Foundry_Source/03_chapter_3_character_classes.txt C3:683-711.
// The module is unreferenced pure rules (ui:no); these tests pin formulas, not UI.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Loaded dynamically so an absent or broken module is reported by the R0
// acceptance assertion, never as an ESM loader crash (spec: missing-module
// detection is an assertion, not a loader failure).
const MODULE_SPECIFIER = "../scripts/caster-mystic-rules.mjs";
let rules = {};
let moduleError = null;
try {
  rules = await import(MODULE_SPECIFIER);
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

const SRC_URL = new URL("../scripts/caster-mystic-rules.mjs", import.meta.url);
const EXPORTS = [
  ["MYSTIC_RULES", MYSTIC_RULES],
  ["mysticChargeMax", mysticChargeMax],
  ["readMysticCharge", readMysticCharge],
  ["mysticRitualDelta", mysticRitualDelta],
  ["mysticBurstTerms", mysticBurstTerms],
  ["mysticTurnGain", mysticTurnGain],
  ["mysticFeedbackGain", mysticFeedbackGain],
  ["mysticSurgeBonus", mysticSurgeBonus],
  ["mysticPotentTerms", mysticPotentTerms]
];

const deepFreeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};
const clone = value => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------
// Frozen surface
// ---------------------------------------------------------------------------

test("R0 module exposes exactly the frozen CM-R interface", () => {
  assert.equal(
    moduleError,
    null,
    `CM-R module failed to load: ${moduleError?.message ?? "unknown error"}`
  );
  assert.equal(typeof MYSTIC_RULES, "object", "CM-R module must export MYSTIC_RULES");
  assert.deepEqual(Object.keys(MYSTIC_RULES).sort(), [
    "feedbackLevel", "potentLevel", "ritualApMax", "surgeLevel", "turboLevel"
  ]);
  assert.equal(Object.isFrozen(MYSTIC_RULES), true);
  assert.deepEqual(MYSTIC_RULES, {
    ritualApMax: 3, turboLevel: 10, feedbackLevel: 15, surgeLevel: 6, potentLevel: 3
  });
  for (const [name, value] of EXPORTS) {
    if (name === "MYSTIC_RULES") continue;
    assert.equal(typeof value, "function", `${name} is exported as a function`);
  }
});

// ---------------------------------------------------------------------------
// R1 charge caps and clamped read
// ---------------------------------------------------------------------------

test("R1 Mystic Charge max is 2, and 3 from Caster level 10 (C3:687,704)", () => {
  assert.equal(mysticChargeMax(0), 2);
  assert.equal(mysticChargeMax(9), 2);
  assert.equal(mysticChargeMax(10), 3);
  assert.equal(mysticChargeMax(20), 3);
});

test("R1 a stored value above the cap reads at the cap and never below zero", () => {
  assert.deepEqual(readMysticCharge(2, 9), { value: 2, max: 2 });
  assert.deepEqual(readMysticCharge(7, 1), { value: 2, max: 2 });
  assert.deepEqual(readMysticCharge(7, 10), { value: 3, max: 3 });
  assert.deepEqual(readMysticCharge(1, 10), { value: 1, max: 3 });
  assert.deepEqual(readMysticCharge(0, 10), { value: 0, max: 3 });
});

test("R1 an absent stored value is the printed initial zero", () => {
  assert.deepEqual(readMysticCharge(undefined, 1), { value: 0, max: 2 });
  assert.deepEqual(readMysticCharge(null, 10), { value: 0, max: 3 });
});

test("R1 a read never mutates the stored value", () => {
  const storage = { value: 7 };
  const before = clone(storage);
  readMysticCharge(storage.value, 10);
  assert.deepEqual(storage, before);
});

// ---------------------------------------------------------------------------
// R2 actual ritual debit and cap
// ---------------------------------------------------------------------------

test("R2 ritual spends only affordable AP and gains Charge for actual spend (C3:685)", () => {
  assert.deepEqual(
    mysticRitualDelta({ ap: 1, charge: 0, max: 2, requested: 3 }),
    { apAfter: 0, actualSpent: 1, chargeAfter: 1, gained: 1, shortfall: 2 }
  );
});

test("R2 a full AP debit that reaches the Charge cap gains nothing", () => {
  assert.deepEqual(
    mysticRitualDelta({ ap: 3, charge: 2, max: 2, requested: 3 }),
    { apAfter: 0, actualSpent: 3, chargeAfter: 2, gained: 0, shortfall: 0 }
  );
});

test("R2 a partial debit below the cap gains exactly the actual spend", () => {
  assert.deepEqual(
    mysticRitualDelta({ ap: 5, charge: 1, max: 3, requested: 2 }),
    { apAfter: 3, actualSpent: 2, chargeAfter: 3, gained: 2, shortfall: 0 }
  );
});

test("R2 requesting zero changes nothing", () => {
  assert.deepEqual(
    mysticRitualDelta({ ap: 3, charge: 1, max: 2, requested: 0 }),
    { apAfter: 3, actualSpent: 0, chargeAfter: 1, gained: 0, shortfall: 0 }
  );
});

// ---------------------------------------------------------------------------
// R3 source limit versus malformed request
// ---------------------------------------------------------------------------

test("R3 the printed ritual limit is three AP and is caller-facing warning data", () => {
  assert.equal(MYSTIC_RULES.ritualApMax, 3);
  // A well-formed override is evaluated mathematically; the caller lists the
  // printed-limit deviation (WORKFLOW §3.2), not the numeric parser.
  assert.deepEqual(
    mysticRitualDelta({ ap: 10, charge: 0, max: 3, requested: 4 }),
    { apAfter: 6, actualSpent: 4, chargeAfter: 3, gained: 3, shortfall: 0 }
  );
});

test("R3 malformed ritual requests are technical errors, not source warnings", () => {
  const base = { ap: 5, charge: 0, max: 2 };
  for (const requested of ["2", 1.5, NaN, Infinity, -1]) {
    assert.throws(() => mysticRitualDelta({ ...base, requested }), /Requested ritual AP/);
  }
});

// ---------------------------------------------------------------------------
// R4 burst terms
// ---------------------------------------------------------------------------

test("R4 two Charges spend for three cantrip casts in total (C3:690)", () => {
  assert.deepEqual(mysticBurstTerms({ charge: 2 }), {
    spent: 2, total: 3, remaining: 2, noCritical: true
  });
});

test("R4 three Charges spend for four cantrip casts in total", () => {
  assert.deepEqual(mysticBurstTerms({ charge: 3 }), {
    spent: 3, total: 4, remaining: 3, noCritical: true
  });
});

test("R4 zero Charges still grants the one Action cantrip, never a negative repeat", () => {
  assert.deepEqual(mysticBurstTerms({ charge: 0 }), {
    spent: 0, total: 1, remaining: 0, noCritical: true
  });
});

// ---------------------------------------------------------------------------
// R5 end-of-Turn predicate
// ---------------------------------------------------------------------------

test("R5 positive AP spend with no Charge spend grants one Charge (C3:683)", () => {
  assert.equal(mysticTurnGain({ apSpent: 1, chargesSpent: 0, skipped: false }), 1);
  assert.equal(mysticTurnGain({ apSpent: 7, chargesSpent: 0 }), 1, "no AP-to-Charge multiplier");
});

test("R5 zero AP, a Charge spend or a skipped Turn grants zero", () => {
  assert.equal(mysticTurnGain({ apSpent: 0, chargesSpent: 0, skipped: false }), 0);
  assert.equal(mysticTurnGain({ apSpent: 5, chargesSpent: 1, skipped: false }), 0);
  assert.equal(mysticTurnGain({ apSpent: 5, chargesSpent: 0, skipped: true }), 0);
});

// ---------------------------------------------------------------------------
// R6 Feedback Loop
// ---------------------------------------------------------------------------

test("R6 a completed AP-funded Art at Caster 15 grants one Charge (C3:708-711)", () => {
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 1, actualSpent: 1, completed: true }), 1);
  assert.equal(mysticFeedbackGain({ level: 20, artLevel: 5, actualSpent: 3, completed: true }), 1);
});

test("R6 an Art of 6th level or higher grants the additional Charge", () => {
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: 1, completed: true }), 2);
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 9, actualSpent: 2, completed: true }), 2);
});

test("R6 below Caster 15, a free Art or an incomplete Art grants zero", () => {
  assert.equal(mysticFeedbackGain({ level: 14, artLevel: 6, actualSpent: 2, completed: true }), 0);
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: 0, completed: true }), 0);
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: 2, completed: false }), 0);
});

test("R6 the caller caps resources; a valid trigger is not suppressed here", () => {
  assert.equal(mysticFeedbackGain({ level: 15, artLevel: 6, actualSpent: 1, completed: true }), 2);
});

// ---------------------------------------------------------------------------
// R7 Power Surge and Potent half damage with explicit rounding
// ---------------------------------------------------------------------------

test("R7 Power Surge is +1 per Charge spent for cantrips at Caster 6 (C3:699)", () => {
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: 2, cantrip: true }), 2);
  assert.equal(mysticSurgeBonus({ level: 20, chargesSpent: 3, cantrip: true }), 3);
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: 2, cantrip: true }), 2);
});

test("R7 no Power Surge below Caster 6 or on a levelled Art", () => {
  assert.equal(mysticSurgeBonus({ level: 5, chargesSpent: 2, cantrip: true }), 0);
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: 2, cantrip: false }), 0);
  assert.equal(mysticSurgeBonus({ level: 6, chargesSpent: 0, cantrip: true }), 0);
});

test("R7 Potent half of 7 is 3 rounded down, 4 rounded up (C3:694; OR-2)", () => {
  assert.deepEqual(mysticPotentTerms({ amount: 7, rounding: "down" }), { half: 3, noAdditionalEffects: true });
  assert.deepEqual(mysticPotentTerms({ amount: 7, rounding: "up" }), { half: 4, noAdditionalEffects: true });
});

test("R7 Potent rounding is mandatory and has no undocumented default", () => {
  assert.throws(() => mysticPotentTerms({ amount: 7 }), /rounding/);
  assert.throws(() => mysticPotentTerms({ amount: 7, rounding: "nearest" }), /rounding/);
});

// ---------------------------------------------------------------------------
// R8 purity and hostile input
// ---------------------------------------------------------------------------

test("R8 the module is pure: no imports, Foundry access, IO, dice or registration", () => {
  const source = readFileSync(SRC_URL, "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m, "no imports");
  assert.doesNotMatch(source, /\brequire\s*\(/, "no CommonJS loads");
  assert.doesNotMatch(source, /\bglobalThis\b|\bgame\.|\bfoundry\b/, "no Foundry globals");
  assert.doesNotMatch(source, /\bnew\s+Roll\b|\.evaluate\s*\(|\bMath\.random\b/, "no dice or randomness");
  assert.doesNotMatch(source, /\b(fetch|readFile|writeFile|setTimeout)\b|fromUuid|Hooks\./, "no IO, hooks or timers");
});

test("R8 frozen inputs are accepted and remain byte-identical", () => {
  const ritual = deepFreeze({ ap: 2, charge: 1, max: 3, requested: 2 });
  const burst = deepFreeze({ charge: 2 });
  const turn = deepFreeze({ apSpent: 2, chargesSpent: 0, skipped: false });
  const feedback = deepFreeze({ level: 15, artLevel: 6, actualSpent: 2, completed: true });
  const surge = deepFreeze({ level: 6, chargesSpent: 2, cantrip: true });
  const potent = deepFreeze({ amount: 9, rounding: "down" });
  const snapshots = [ritual, burst, turn, feedback, surge, potent].map(clone);

  mysticRitualDelta(ritual);
  mysticBurstTerms(burst);
  mysticTurnGain(turn);
  mysticFeedbackGain(feedback);
  mysticSurgeBonus(surge);
  mysticPotentTerms(potent);

  assert.deepEqual([ritual, burst, turn, feedback, surge, potent], snapshots);
});

test("R8 NaN, Infinity, fractions, strings and booleans are rejected before arithmetic", () => {
  for (const bad of [NaN, Infinity, -Infinity, 1.5, "2", true]) {
    assert.throws(() => mysticChargeMax(bad), /Caster level/);
    assert.throws(() => readMysticCharge(bad, 10), /stored Mystic Charge/);
    assert.throws(() => mysticBurstTerms({ charge: bad }), /Mystic Charge/);
  }
  assert.throws(() => readMysticCharge(-1, 10), /must not be negative/);
  assert.throws(() => readMysticCharge(1.5, 10), /safe integer/);
  for (const bad of ["2", 1.5, NaN, Infinity]) {
    assert.throws(() => mysticSurgeBonus({ level: 6, chargesSpent: bad, cantrip: true }), /Mystic Charge spent/);
    assert.throws(() => mysticFeedbackGain({ level: 15, artLevel: 1, actualSpent: bad, completed: true }), /Arts Points spent/);
    assert.throws(() => mysticPotentTerms({ amount: bad, rounding: "down" }), /Reviewed damage/);
  }
});

test("R8 unsafe integers are rejected, not silently rounded", () => {
  assert.throws(() => mysticChargeMax(Number.MAX_SAFE_INTEGER + 1), /safe integer/);
  assert.throws(() => mysticPotentTerms({ amount: Number.MAX_SAFE_INTEGER + 1, rounding: "down" }), /safe integer/);
});

test("R8 no arbitrary damage ceiling: large reviewed amounts are evaluated", () => {
  assert.deepEqual(mysticPotentTerms({ amount: 100001, rounding: "down" }), { half: 50000, noAdditionalEffects: true });
  assert.deepEqual(mysticPotentTerms({ amount: 1000000, rounding: "up" }), { half: 500000, noAdditionalEffects: true });
});

test("R8 inherited, prototype-bearing, accessor and unknown keys are rejected", () => {
  const inherited = Object.create({ ap: 1, charge: 0, max: 2, requested: 1 });
  assert.throws(() => mysticRitualDelta(inherited), /plain object/);

  const polluted = JSON.parse('{"ap":1,"charge":0,"max":2,"requested":1,"__proto__":{"polluted":true}}');
  assert.throws(() => mysticRitualDelta(polluted), /__proto__/);

  const constructorKey = JSON.parse('{"ap":1,"charge":0,"max":2,"requested":1,"constructor":{}}');
  assert.throws(() => mysticRitualDelta(constructorKey), /constructor/);

  const accessor = { ap: 1, charge: 0, max: 2 };
  Object.defineProperty(accessor, "requested", { get: () => 1, enumerable: true });
  assert.throws(() => mysticRitualDelta(accessor), /data property/);

  assert.throws(() => mysticTurnGain({ apSpent: 1, chargesSpent: 0, extra: true }), /unknown key/);
  assert.throws(() => mysticBurstTerms({ charge: 1, [Symbol("x")]: 1 }), /symbol/);
  assert.throws(() => mysticBurstTerms([1]), /plain object/);
});
