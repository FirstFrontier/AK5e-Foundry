/**
 * WP CCORE-R — Core pure rules, canonical pools and reading descriptors.
 * Acceptance suite for SPEC-caster-core.md §3.1 and §5 (R-AC1..R-AC7).
 *
 * Authority: C3:133–140,146–155,175,188–189,396–443; C1:188,198; C5:59–318.
 * Pure arithmetic only: no Foundry globals, no documents, no writes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { standardPools } from "../scripts/caster-rules.mjs";

// Loaded dynamically so an absent or broken module is reported by the explicit
// R0 acceptance assertion, never as an ESM loader crash (same posture as the
// Mystic rules frozen suite).
const MODULE_SPECIFIER = "../scripts/caster-core-rules.mjs";
let rules = {};
let moduleError = null;
try {
  rules = await import(MODULE_SPECIFIER);
} catch (error) {
  moduleError = error;
}

const {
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
} = rules;

const EXPORTS = [
  "coreDamageTypes", "corePoolRequirement", "coreRecovery", "coreEmpoweredBonus",
  "coreSignatureDiscount", "coreWarnings", "coreReadingOptions", "resolveCoreReadings"
];

test("CCORE-R-R0 caster-core-rules.mjs exists and exposes the frozen pure interface", () => {
  assert.equal(moduleError, null,
    `ak5e/scripts/caster-core-rules.mjs must exist and load (${moduleError?.message ?? "no error"})`);
  for (const name of EXPORTS)
    assert.equal(typeof rules[name], "function", `caster-core-rules.mjs must export ${name}()`);
  assert.ok(CORE_FEATURES && Object.isFrozen(CORE_FEATURES), "CORE_FEATURES must be a frozen table");
  assert.ok(CORE_POOL_TYPES && Object.isFrozen(CORE_POOL_TYPES), "CORE_POOL_TYPES must be a frozen table");
});

const POOL_TYPES = {
  corrosion: "acid",
  crude: "force",
  earth: "piercing",
  electric: "lightning",
  flame: "fire",
  fluid: "bludgeoning",
  frost: "cold",
  light: "radiant",
  psychic: "psychic",
  spatial: "thunder",
  wind: "slashing"
};

function poolId(slug) {
  const entry = standardPools.find(candidate => candidate.id.startsWith(`standard-art-pool-${slug}-arts-`));
  assert.ok(entry, `canonical ${slug} pool exists`);
  return entry.id;
}

const warningIds = warnings => warnings.map(warning => warning.id);

test("CCORE-R-AC1 stable Core feature ids and the printed pool/type table are frozen", () => {
  assert.deepEqual(CORE_FEATURES, {
    versatileCaster: "subclass-feature-caster-core-1st-level-versatile-caster-355",
    powerFromWithin: "subclass-feature-caster-core-3rd-level-power-from-within-949",
    empoweredArts: "subclass-feature-caster-core-6th-level-empowered-arts-1268",
    masterOfTheElements: "subclass-feature-caster-core-10th-level-master-of-the-elements-1572",
    savant: "subclass-feature-caster-core-15th-level-savant-2289"
  });
  assert.deepEqual(CORE_POOL_TYPES, POOL_TYPES);
  assert.ok(Object.isFrozen(CORE_FEATURES));
  assert.ok(Object.isFrozen(CORE_POOL_TYPES));

  const before = JSON.parse(JSON.stringify({ CORE_FEATURES, CORE_POOL_TYPES }));
  assert.throws(() => { CORE_FEATURES.savant = "changed"; }, TypeError);
  assert.throws(() => { CORE_POOL_TYPES.flame = "cold"; }, TypeError);
  assert.deepEqual(JSON.parse(JSON.stringify({ CORE_FEATURES, CORE_POOL_TYPES })), before);
  assert.equal(CORE_POOL_TYPES.flame, "fire");
});

test("CCORE-R-AC2 only exact canonical pool ids map to types, duplicates and spoofs are rejected", () => {
  assert.deepEqual(coreDamageTypes([poolId("flame"), poolId("crude")]), ["fire", "force"]);
  assert.deepEqual(coreDamageTypes([poolId("psychic")]), ["psychic"]);
  assert.deepEqual(coreDamageTypes([]), []);

  const spoof = `prefix-${poolId("flame")}`;
  assert.throws(() => coreDamageTypes([spoof]), TypeError);
  assert.throws(() => coreDamageTypes([`${poolId("flame")}-suffix`]), TypeError);
  assert.throws(() => coreDamageTypes([poolId("flame"), poolId("flame")]), TypeError);
  assert.throws(() => coreDamageTypes(["flame-arts"]), TypeError);

  const returning = coreDamageTypes([poolId("frost")]);
  assert.ok(Object.isFrozen(returning));
  assert.throws(() => returning.push("fire"), TypeError);

  const catalogue = [
    { id: "standard-art-pool-flame-arts-1", sourceId: "standard-art-pool-flame-arts-1", name: "Flame Arts", members: [] },
    { id: "standard-art-pool-flame-arts-2", sourceId: "standard-art-pool-flame-arts-2", name: "Flame Arts Copy", members: [] }
  ];
  assert.deepEqual(coreDamageTypes(["standard-art-pool-flame-arts-1", "standard-art-pool-flame-arts-2"], catalogue), ["fire"]);
});

test("CCORE-R-AC3 Core adds exactly one distinct pool to a supplied base requirement", () => {
  assert.deepEqual(corePoolRequirement(1, 1), { additional: 1, total: 2 });
  assert.deepEqual(corePoolRequirement(16, 2), { additional: 1, total: 3 });
  assert.deepEqual(corePoolRequirement(20, 0), { additional: 1, total: 1 });
  assert.ok(Object.isFrozen(corePoolRequirement(1, 1)));
});

test("CCORE-R-AC3b basePoolCount is capped at the catalogue's distinct-pool count minus one", () => {
  const distinct = new Set(standardPools.map(entry => entry.id)).size;
  assert.equal(distinct, 11, "the Standard catalogue has 11 distinct pools");
  assert.deepEqual(corePoolRequirement(1, 10), { additional: 1, total: 11 });
  assert.throws(() => corePoolRequirement(1, 11), TypeError, "11 base pools would total 12");
  assert.throws(() => corePoolRequirement(1, 12), TypeError);
});

test("CCORE-R-AC4 recovery uses ceil(level / 2) against missing AP and never lowers over-max AP", () => {
  assert.deepEqual(coreRecovery(3, { value: 1, max: 6 }), { requested: 2, recovered: 2, before: 1, after: 3 });
  assert.deepEqual(coreRecovery(5, { value: 9, max: 10 }), { requested: 3, recovered: 1, before: 9, after: 10 });
  assert.deepEqual(coreRecovery(20, { value: 12, max: 10 }), { requested: 10, recovered: 0, before: 12, after: 12 });
  assert.deepEqual(coreRecovery(0, { value: 0, max: 0 }), { requested: 0, recovered: 0, before: 0, after: 0 });
  assert.deepEqual(coreRecovery(4, { value: 10, max: 10 }), { requested: 2, recovered: 0, before: 10, after: 10 });
});

test("CCORE-R-AC5 Empowered bonus is PB for a cantrip, PB plus ability modifier for a levelled Art", () => {
  assert.equal(coreEmpoweredBonus({ proficiency: 3, abilityModifier: 4, castLevel: 0 }), 3);
  assert.equal(coreEmpoweredBonus({ proficiency: 3, abilityModifier: 4, castLevel: 3 }), 7);
  assert.equal(coreEmpoweredBonus({ proficiency: 4, abilityModifier: -1, castLevel: 2 }), 3);
  assert.equal(coreEmpoweredBonus({ proficiency: 4, abilityModifier: -6, castLevel: 1 }), -2);
  assert.equal(coreEmpoweredBonus({ proficiency: 0, abilityModifier: 2, castLevel: 0 }), 0);
});

test("CCORE-R-AC6 a non-damaging Signature yields the 2/minimum-0 descriptor and nothing else", () => {
  assert.deepEqual(coreSignatureDiscount({ isSignature: true, damaging: false }), { amount: 2, minimum: 0 });
  assert.deepEqual(coreSignatureDiscount({ isSignature: true, damaging: true }), { amount: 0, minimum: 0 });
  assert.deepEqual(coreSignatureDiscount({ isSignature: false, damaging: false }), { amount: 0, minimum: 0 });
  assert.ok(Object.isFrozen(coreSignatureDiscount({ isSignature: true, damaging: false })));
});

test("CCORE-R-AC7 source-ineligible context yields every applicable stable warning id in table order", () => {
  const rabbit = coreWarnings("rabbit", {
    level: 0, hasFeature: false, item: { level: 5, inStandardPool: false },
    maximumArtLevel: 2, usedSinceLongRest: true, actionAvailable: false
  });
  assert.deepEqual(warningIds(rabbit), [
    "core.rabbit.level", "core.rabbit.feature", "core.rabbit.artLevel",
    "core.rabbit.pool", "core.rabbit.used", "core.rabbit.action"
  ]);
  assert.ok(Object.isFrozen(rabbit));
  assert.ok(rabbit.every(warning => Object.isFrozen(warning) && warning.text.length > 0));

  const power = coreWarnings("powerWithin", {
    level: 3, hasFeature: true, restType: "long", restCompleted: true,
    restAction: "powerWithin", soleRestAction: true, usedSinceLongRest: false
  });
  assert.deepEqual(power, []);
  assert.deepEqual(warningIds(coreWarnings("powerWithin", {
    level: 2, hasFeature: true, restType: null, restCompleted: false,
    restAction: null, soleRestAction: false, usedSinceLongRest: true
  })), ["core.powerWithin.level", "core.powerWithin.restIncomplete", "core.powerWithin.action", "core.powerWithin.used"]);

  const signatureItem = { level: 6, known: false, activeRabbitGrant: false };
  assert.deepEqual(warningIds(coreWarnings("signature", {
    level: 14, hasFeature: false, item: signatureItem, coreRabbitSignatureKnown: "permanentOnly",
    restType: "short", restCompleted: false, soleRestAction: false
  })), ["core.signature.level", "core.signature.feature", "core.signature.known", "core.signature.artLevel", "core.signature.restIncomplete", "core.signature.action"]);
  assert.deepEqual(warningIds(coreWarnings("signature", {
    level: 15, hasFeature: true, item: { level: 1, known: false, activeRabbitGrant: true },
    coreRabbitSignatureKnown: "activeGrantKnown", restType: "long", restCompleted: true, soleRestAction: true
  })), []);

  assert.deepEqual(warningIds(coreWarnings("empower", {
    level: 5, hasFeature: false, turnKnown: false, castThisTurn: null, usedThisTurn: true
  })), ["core.empower.level", "core.empower.feature", "core.empower.turnUnknown", "core.empower.castTurn", "core.empower.usedTurn"]);

  assert.deepEqual(warningIds(coreWarnings("maverick", {
    level: 10, hasFeature: true, castMode: "free", apSpent: 0,
    replacementFromChosenPool: false, coreMaverickZeroAP: "paidMode"
  })), ["core.maverick.apMode", "core.maverick.pool"]);
  assert.deepEqual(warningIds(coreWarnings("maverick", {
    level: 10, hasFeature: true, castMode: "ap", apSpent: 0,
    replacementFromChosenPool: true, coreMaverickZeroAP: "positiveSpend"
  })), ["core.maverick.apMode"]);

  const dice = coreWarnings("signatureDice", {
    level: 15, hasFeature: true, signatureEligible: false,
    dice: [
      { key: "r0:t0:d0", value: 5, alreadyRerolled: true },
      { key: "r0:t0:d1", value: 2, alreadyRerolled: false }
    ],
    signatureRerollOnce: true
  });
  assert.deepEqual(warningIds(dice), ["core.signatureDice.known", "core.signatureDice.dieAboveThreshold", "core.signatureDice.dieAlreadyRerolled"]);
  assert.match(dice[1].text, /r0:t0:d0/);
  assert.match(dice[2].text, /r0:t0:d0/);
});

test("CCORE-R-AC7 reading descriptors distinguish every per-use choice and unresolved picks raise PlayReading", () => {
  for (const key of ["signatureCantrips", "signatureRerollOnce", "costOrder", "coreMaverickZeroAP",
    "coreMaverickScope", "coreMaverickRiders", "coreRabbitSignatureKnown", "coreEmpoweredAllocation"]) {
    const descriptor = coreReadingOptions(key);
    assert.ok(descriptor, `${key} has a descriptor`);
    assert.equal(descriptor.key, key);
    assert.ok(descriptor.label.length > 0);
    assert.ok(descriptor.options.length >= 2);
    assert.ok(Object.isFrozen(descriptor) && Object.isFrozen(descriptor.options));
    assert.throws(() => descriptor.options.push({ value: "x", label: "x" }), TypeError);
  }
  assert.equal(coreReadingOptions("unknownReading"), null);

  const resolved = resolveCoreReadings(["coreMaverickZeroAP", "costOrder"], {
    rulings: { costOrder: { value: "surchargeThenDiscounts", source: "Table ruling", approvedBy: "gm" } },
    choices: { coreMaverickZeroAP: "positiveSpend" }
  });
  assert.deepEqual(resolved.values, { coreMaverickZeroAP: "positiveSpend", costOrder: "surchargeThenDiscounts" });
  assert.deepEqual(resolved.sources, { coreMaverickZeroAP: "player", costOrder: "ruling" });
  assert.deepEqual(resolved.public, [
    { key: "coreMaverickZeroAP", label: coreReadingOptions("coreMaverickZeroAP").label, value: "positiveSpend", source: "player" },
    { key: "costOrder", label: coreReadingOptions("costOrder").label, value: "surchargeThenDiscounts", source: "ruling" }
  ]);

  assert.throws(
    () => resolveCoreReadings(["signatureCantrips"], { rulings: {}, choices: {} }),
    error => error?.name === "AK5eReading" && error.key === "signatureCantrips" && Array.isArray(error.options)
  );
});

test("CCORE-R-AC7 malformed technical context is rejected without writes", () => {
  const context = Object.freeze({
    level: 15, hasFeature: true, restType: "long", restCompleted: true,
    restAction: "powerWithin", soleRestAction: true, usedSinceLongRest: false
  });
  assert.deepEqual(coreWarnings("powerWithin", context), []);
  assert.deepEqual(context, {
    level: 15, hasFeature: true, restType: "long", restCompleted: true,
    restAction: "powerWithin", soleRestAction: true, usedSinceLongRest: false
  });

  assert.throws(() => coreWarnings("powerWithin", { ...context, level: Number.NaN }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", { ...context, level: "15" }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", { ...context, level: 2.5 }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", { ...context, hasFeature: 1 }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", { ...context, restType: "rest" }), TypeError);
  assert.throws(() => coreWarnings("powerWithin", { ...context, extra: true }), TypeError);
  assert.throws(() => coreWarnings("notACommand", context), TypeError);
  assert.throws(() => coreWarnings("rabbit", { ...context, item: { level: 1, inStandardPool: true } }), TypeError);

  const sparse = [];
  sparse.length = 2;
  sparse[0] = { key: "r0:t0:d0", value: 1, alreadyRerolled: false };
  assert.throws(() => coreWarnings("signatureDice", {
    level: 15, hasFeature: true, signatureEligible: true, dice: sparse, signatureRerollOnce: true
  }), TypeError);
  assert.throws(() => coreWarnings("signatureDice", {
    level: 15, hasFeature: true, signatureEligible: true,
    dice: [
      { key: "r0:t0:d0", value: 1, alreadyRerolled: false },
      { key: "r0:t0:d0", value: 2, alreadyRerolled: false }
    ], signatureRerollOnce: true
  }), TypeError);
  assert.throws(() => coreWarnings("signatureDice", {
    level: 15, hasFeature: true, signatureEligible: true,
    dice: [{ key: "0:0:0", value: 1, alreadyRerolled: false }], signatureRerollOnce: true
  }), TypeError);
  assert.throws(() => coreWarnings("signatureDice", {
    level: 15, hasFeature: true, signatureEligible: true,
    dice: [{ key: "r0:t0:d0", value: -1, alreadyRerolled: false }], signatureRerollOnce: true
  }), TypeError);
});

test("CCORE-R-AC7 warnings never fabricate source prerequisites for silent commands", () => {
  for (const command of ["coreDamageCommit", "damage", "useRoll", "undoUse"]) {
    assert.deepEqual(coreWarnings(command, { level: 1, hasFeature: false }), []);
  }
});
