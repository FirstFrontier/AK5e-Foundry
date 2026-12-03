/**
 * WP CCORE-R — adversarial suite for the pure Core rules library.
 * Written after the candidate existed; attacks malformed identity, prototype and numeric input
 * without claiming any gameplay refusal beyond SPEC-caster-core.md §3.1.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { standardPools } from "../scripts/caster-rules.mjs";
import {
  CORE_FEATURES,
  CORE_POOL_TYPES,
  coreDamageTypes,
  corePoolRequirement,
  coreRecovery,
  coreEmpoweredBonus,
  coreSignatureDiscount,
  coreWarnings,
  coreReadingOptions,
  resolveCoreReadings
} from "../scripts/caster-core-rules.mjs";

const flame = standardPools.find(pool => pool.id.startsWith("standard-art-pool-flame-arts-")).id;
const frost = standardPools.find(pool => pool.id.startsWith("standard-art-pool-frost-arts-")).id;

const rabbitContext = (patch = {}) => ({
  level: 1, hasFeature: true, item: { level: 1, inStandardPool: true },
  maximumArtLevel: 4, usedSinceLongRest: false, actionAvailable: true, ...patch
});
const diceContext = (patch = {}) => ({
  level: 15, hasFeature: true, signatureEligible: true,
  dice: [{ key: "r0:t0:d0", value: 2, alreadyRerolled: false }],
  signatureRerollOnce: true, ...patch
});

test("CCORE-R-AT1 prototype-poisoned objects and keys never become roles", () => {
  const poisoned = JSON.parse('{"level":1,"hasFeature":true,"__proto__":{"level":99},"item":{"level":1,"inStandardPool":true},"maximumArtLevel":4,"usedSinceLongRest":false,"actionAvailable":true}');
  assert.throws(() => coreWarnings("rabbit", poisoned), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ constructor: true })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ item: { level: 1, inStandardPool: true, prototype: true } })), TypeError);
  assert.equal({}.level, undefined, "prototype was not polluted");

  assert.equal(coreReadingOptions("__proto__"), null);
  assert.equal(coreReadingOptions("constructor"), null);
  assert.throws(() => resolveCoreReadings(["constructor"], { rulings: {}, choices: {} }), TypeError);
});

test("CCORE-R-AT2 catalogue identity is exact, unique and structurally plain", () => {
  assert.throws(() => coreDamageTypes([flame], null), TypeError);
  assert.throws(() => coreDamageTypes([flame], {}), TypeError);
  assert.throws(() => coreDamageTypes([flame], [{ id: flame }, { id: flame }]), TypeError);
  assert.throws(() => coreDamageTypes([flame], [{ id: "" }]), TypeError);
  assert.throws(() => coreDamageTypes([flame], [{ id: 7 }]), TypeError);
  assert.throws(() => coreDamageTypes([flame], [{ id: flame, extra: true }]), TypeError);
  assert.throws(() => coreDamageTypes([flame], [{ id: "standard-art-pool-flame-arts-x" }]), TypeError);

  const noun = `standard-art-pool-flame-arts-${1}`.replace("flame", "flam3");
  assert.throws(() => coreDamageTypes([noun]), TypeError);
  assert.throws(() => coreDamageTypes(["STANDARD-ART-POOL-FLAME-ARTS-3917"]), TypeError);
});

test("CCORE-R-AT2b catalogue members must be dense valid `{name,level,sourceId?}` records", () => {
  const catalogue = members => [{ id: flame, sourceId: flame, name: "Flame Arts", members }];
  assert.deepEqual(coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0 }])), ["fire"]);
  assert.deepEqual(coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0, sourceId: null }])), ["fire"]);
  assert.throws(() => coreDamageTypes([flame], catalogue([{}])), TypeError, "an empty member record is malformed");
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt" }])), TypeError, "level is required");
  assert.throws(() => coreDamageTypes([flame], catalogue([{ level: 0 }])), TypeError, "name is required");
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "", level: 0 }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 10 }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 1.5 }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0, sourceId: 7 }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0, sourceId: "" }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0, extra: true }])), TypeError);
  assert.throws(() => coreDamageTypes([flame], catalogue([{ name: "Fire Bolt", level: 0, constructor: true }])), TypeError);
});

test("CCORE-R-AT3 pool lists reject sparse, fractional and duplicate identities", () => {
  const sparse = [];
  sparse.length = 2;
  sparse[0] = flame;
  assert.throws(() => coreDamageTypes(sparse), TypeError);
  assert.throws(() => coreDamageTypes([flame, flame]), TypeError);
  assert.throws(() => coreDamageTypes([7]), TypeError);
  assert.throws(() => coreDamageTypes([" "]), TypeError);
  assert.throws(() => coreDamageTypes(flame), TypeError);
});

test("CCORE-R-AT4 numeric inputs reject non-finite, fractional, negative and numeric strings", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1, "1", null, undefined]) {
    assert.throws(() => corePoolRequirement(bad, 1), TypeError);
    assert.throws(() => corePoolRequirement(1, bad), TypeError);
  }
  assert.throws(() => corePoolRequirement(21, 0), TypeError);
  assert.throws(() => corePoolRequirement(1, Number.MAX_SAFE_INTEGER), TypeError);

  for (const bad of [Number.NaN, 1.5, -1, "1", null, undefined]) {
    assert.throws(() => coreRecovery(bad, { value: 0, max: 1 }), TypeError);
    assert.throws(() => coreRecovery(3, { value: bad, max: 1 }), TypeError);
    assert.throws(() => coreRecovery(3, { value: 1, max: bad }), TypeError);
  }
  assert.throws(() => coreRecovery(3, { value: 1, max: 6, extra: 1 }), TypeError);
  assert.throws(() => coreRecovery(3, { value: 1 }), TypeError);
  assert.deepEqual(coreRecovery(3, Object.freeze({ value: 5, max: 1 })), { requested: 2, recovered: 0, before: 5, after: 5 });

  for (const bad of [Number.NaN, 1.5, -1, "3", null, undefined]) {
    assert.throws(() => coreEmpoweredBonus({ proficiency: bad, abilityModifier: 0, castLevel: 0 }), TypeError);
    assert.throws(() => coreEmpoweredBonus({ proficiency: 3, abilityModifier: 0, castLevel: bad }), TypeError);
  }
  for (const bad of [Number.NaN, 1.5, "3", null, undefined]) {
    assert.throws(() => coreEmpoweredBonus({ proficiency: 3, abilityModifier: bad, castLevel: 3 }), TypeError);
  }
  assert.throws(() => coreEmpoweredBonus({ proficiency: 3, abilityModifier: 0, castLevel: 10 }), TypeError);
  assert.throws(() => coreEmpoweredBonus({ proficiency: 3, abilityModifier: 0, castLevel: 1, extra: true }), TypeError);

  for (const bad of ["true", 1, null, undefined, 0]) {
    assert.throws(() => coreSignatureDiscount({ isSignature: bad, damaging: false }), TypeError);
    assert.throws(() => coreSignatureDiscount({ isSignature: true, damaging: bad }), TypeError);
  }
  assert.throws(() => coreSignatureDiscount({ isSignature: true, damaging: false, extra: true }), TypeError);
});

test("CCORE-R-AT4b accessor properties are rejected before any field or member is read", () => {
  let reads = 0;

  const context = rabbitContext();
  Object.defineProperty(context, "level", {
    enumerable: true, configurable: true, get() { reads += 1; return 1; }
  });
  assert.throws(() => coreWarnings("rabbit", context), TypeError);
  assert.equal(reads, 0, "the context level getter must never execute");

  const item = { inStandardPool: true };
  Object.defineProperty(item, "level", {
    enumerable: true, configurable: true, get() { reads += 1; return 1; }
  });
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ item })), TypeError);
  assert.equal(reads, 0, "the item level getter must never execute");

  const pool = { max: 6 };
  Object.defineProperty(pool, "value", {
    enumerable: true, configurable: true, get() { reads += 1; return 1; }
  });
  assert.throws(() => coreRecovery(3, pool), TypeError);
  assert.equal(reads, 0, "the AP value getter must never execute");

  const catalogue = [{ id: flame, sourceId: flame, name: "Flame Arts", members: [] }];
  Object.defineProperty(catalogue[0].members, "0", {
    enumerable: true, configurable: true, get() { reads += 1; return { name: "Fire Bolt", level: 0 }; }
  });
  catalogue[0].members.length = 1;
  assert.throws(() => coreDamageTypes([flame], catalogue), TypeError);
  assert.equal(reads, 0, "a member getter must never execute");
});

test("CCORE-R-AT5 warning input rejects missing, defaulting or unknown fields", () => {
  assert.throws(() => coreWarnings("rabbit", { level: 1, item: { level: 1, inStandardPool: true }, maximumArtLevel: 1, usedSinceLongRest: false, actionAvailable: true }), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ hasFeature: "true" })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ item: { level: 10, inStandardPool: true } })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ maximumArtLevel: 10 })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ actionAvailable: "yes" })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ item: { level: 1 } })), TypeError);
  assert.throws(() => coreWarnings("rabbit", rabbitContext({ level: undefined })), TypeError);

  assert.throws(() => coreWarnings("powerWithin", {
    level: 3, hasFeature: true, restType: "short rest", restCompleted: true,
    restAction: "powerWithin", soleRestAction: true, usedSinceLongRest: false
  }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", {
    level: 3, hasFeature: true, restType: "short", restCompleted: true,
    restAction: "other", soleRestAction: "yes", usedSinceLongRest: false
  }), TypeError);

  assert.throws(() => coreWarnings("signature", {
    level: 15, hasFeature: true, item: { level: 1, known: true, activeRabbitGrant: false },
    coreRabbitSignatureKnown: "maybe", restType: "long", restCompleted: true, soleRestAction: true
  }), TypeError);
  assert.throws(() => coreWarnings("empower", {
    level: 6, hasFeature: true, turnKnown: true, castThisTurn: "yes", usedThisTurn: false
  }), TypeError);
  assert.throws(() => coreWarnings("maverick", {
    level: 10, hasFeature: true, castMode: "AP", apSpent: 1,
    replacementFromChosenPool: true, coreMaverickZeroAP: "paidMode"
  }), TypeError);
  assert.throws(() => coreWarnings("maverick", {
    level: 10, hasFeature: true, castMode: "ap", apSpent: -1,
    replacementFromChosenPool: true, coreMaverickZeroAP: "paidMode"
  }), TypeError);
  assert.throws(() => coreWarnings("signatureDice", diceContext({ dice: [{ key: "r-1:t0:d0", value: 1, alreadyRerolled: false }] })), TypeError);
  assert.throws(() => coreWarnings("signatureDice", diceContext({ dice: [{ key: "r00:t0:d0", value: 1, alreadyRerolled: false }] })), TypeError);
  assert.throws(() => coreWarnings("signatureDice", diceContext({ dice: [{ key: "r0:t0:d0", value: 1, alreadyRerolled: 0 }] })), TypeError);
  assert.throws(() => coreWarnings("signatureDice", diceContext({ signatureRerollOnce: "true" })), TypeError);
  assert.throws(() => coreWarnings("damage", null), TypeError);
});

test("CCORE-R-AT6 a player choice can never pose as a GM ruling", () => {
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: {}, choices: { signatureCantrips: { value: true, source: "gm" } }
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: {}, choices: { signatureCantrips: { value: true } }
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: {}, choices: { signatureCantrips: "true" }
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["coreMaverickScope"], {
    rulings: {}, choices: { coreMaverickScope: "all" }
  }), TypeError, "an unsupported enum value is technical");
  assert.throws(() => resolveCoreReadings(["signatureRerollOnce"], {
    rulings: {}, choices: { signatureRerollOnce: "true" }
  }), TypeError);
  const legitimate = resolveCoreReadings(["signatureCantrips"], {
    rulings: {}, choices: { signatureCantrips: true }
  });
  assert.equal(legitimate.values.signatureCantrips, true);
  assert.equal(legitimate.sources.signatureCantrips, "player");
});

test("CCORE-R-AT7 malformed or untrusted ruling records are technical errors", () => {
  const base = { rulings: {}, choices: { signatureCantrips: false } };
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: { signatureCantrips: { value: true } }, choices: {}
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: { signatureCantrips: { value: true, source: "" } }, choices: {}
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: { signatureCantrips: { value: "yes", source: "Table ruling" } }, choices: {}
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: { signatureCantrips: { value: true, source: "Table ruling", extra: 1 } }, choices: {}
  }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], {
    rulings: { signatureCantrips: { value: true, source: "Table ruling", constructor: 1 } }, choices: {}
  }), TypeError);

  const otherKey = resolveCoreReadings(["signatureCantrips"], {
    rulings: { residualStacking: { value: "sum", source: "Unrelated stored ruling" } },
    choices: base.choices
  });
  assert.deepEqual(otherKey.values, { signatureCantrips: false });
});

test("CCORE-R-AT8 reading key bundles reject duplicates, sparse arrays and unknown keys", () => {
  const sparse = [];
  sparse.length = 2;
  sparse[0] = "signatureCantrips";
  assert.throws(() => resolveCoreReadings(sparse, { rulings: {}, choices: {} }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips", "signatureCantrips"], { rulings: {}, choices: {} }), TypeError);
  assert.throws(() => resolveCoreReadings(["nope"], { rulings: {}, choices: {} }), TypeError);
  assert.throws(() => resolveCoreReadings("signatureCantrips", { rulings: {}, choices: {} }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], { rulings: {}, choices: { notAReading: true } }), TypeError);
  assert.throws(() => resolveCoreReadings(["signatureCantrips"], { rulings: {}, choices: JSON.parse('{"__proto__":true}') }), TypeError);
});

test("CCORE-R-AT9 returned values, warnings and descriptors are immutable clones", () => {
  const resolved = resolveCoreReadings(["signatureRerollOnce", "coreMaverickRiders"], {
    rulings: {},
    choices: { signatureRerollOnce: true, coreMaverickRiders: "artOnly" }
  });
  assert.ok(Object.isFrozen(resolved.values) && Object.isFrozen(resolved.sources) && Object.isFrozen(resolved.public));
  assert.throws(() => { resolved.public.push({}); }, TypeError);
  assert.throws(() => { resolved.values.signatureRerollOnce = false; }, TypeError);

  const warnings = coreWarnings("rabbit", rabbitContext({ usedSinceLongRest: true }));
  assert.deepEqual(warnings.map(warning => warning.id), ["core.rabbit.used"]);
  assert.throws(() => warnings.pop(), TypeError);
  assert.equal(coreWarnings("rabbit", rabbitContext({ usedSinceLongRest: true })).length, 1);

  const before = JSON.stringify(CORE_POOL_TYPES);
  assert.throws(() => { CORE_POOL_TYPES.corrosion = "fire"; }, TypeError);
  assert.equal(JSON.stringify(CORE_POOL_TYPES), before);

  const types = coreDamageTypes([flame, frost]);
  assert.deepEqual(types, ["fire", "cold"]);
  assert.throws(() => types.reverse(), TypeError);
  assert.deepEqual(coreDamageTypes([flame, frost]), ["fire", "cold"]);
});

test("CCORE-R-AT10 the printed type table has no duplicate or missing association", () => {
  assert.equal(Object.keys(CORE_POOL_TYPES).length, 11);
  assert.deepEqual(new Set(Object.values(CORE_POOL_TYPES)).size, 11);
  for (const slug of Object.keys(CORE_POOL_TYPES)) {
    const entry = standardPools.find(pool => pool.id.startsWith(`standard-art-pool-${slug}-arts-`));
    assert.ok(entry, `standard catalogue has ${slug}`);
    assert.deepEqual(coreDamageTypes([entry.id]), [CORE_POOL_TYPES[slug]]);
  }
  assert.ok(Object.isFrozen(CORE_FEATURES));
});
