// Five frozen source-quote contracts for Medic Triage (Ch.3 C3:5011-5046).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TRIAGE_FEATURES,
  TRIAGE_RULES,
  onTheScene,
  urgentCareCentre,
  stopTheFlow,
  touchOfLifeAndDeath,
  mobileHospital
} from "../scripts/triage-rules.mjs";

const scene = (overrides = {}) => ({
  medicLevel: 1, proficiencyBonus: 2, targetCount: 2, spellMod: 3,
  lifeSupport: 20, movedWithinReach: 5, ...overrides
});

test("F1 frozen feature levels and source numbers are immutable", () => {
  assert.deepEqual(TRIAGE_FEATURES, {
    rapidResponse: 1, urgentCareCentre: 4, emergencyMedicine: 7,
    touchOfLifeAndDeath: 11, mobileHospital: 15
  });
  for (const table of [TRIAGE_FEATURES, TRIAGE_RULES, ...Object.values(TRIAGE_RULES)]) {
    assert.equal(Object.isFrozen(table), true);
    assert.equal(Object.isExtensible(table), false);
  }
  assert.equal(TRIAGE_RULES.stopTheFlow.mettleHardCap, 8);
  assert.equal(TRIAGE_RULES.mobileHospital.formula, "3d6");
});

test("F2 On the Scene quotes costs, PB targets, 5-foot movement and owner-rolled scaling", () => {
  const early = onTheScene(scene());
  assert.equal(early.cost, 10);
  assert.equal(early.lifeSupportAfter, 10);
  assert.equal(early.formula, "1d6 + 3");
  assert.equal(early.amount, null);
  assert.equal(early.attackType, null);
  const harm = onTheScene(scene({ medicLevel: 7, proficiencyBonus: 3, targetCount: 3, mode: "harm", spellMod: -2 }));
  assert.equal(harm.formula, "2d6 - 2");
  assert.equal(harm.attackType, "msak");
  assert.equal(harm.damageType, "necrotic");
  assert.deepEqual(harm.warnings, []);
  assert.ok(onTheScene(scene({ targetCount: 3, lifeSupport: 4, movedWithinReach: 6 })).warnings.includes("tooManyTargets"));
  assert.ok(onTheScene(scene({ targetCount: 3, lifeSupport: 4, movedWithinReach: 6 })).warnings.includes("lifeSupportShort"));
});

test("F3 Urgent Care halves an owner-supplied roll and warns on unspecified odd rounding", () => {
  const even = urgentCareCentre({ rolledHealing: 24, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10 });
  assert.equal(even.amount, 12);
  assert.equal(even.eligible, true);
  const odd = urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10 });
  assert.equal(odd.amount, null);
  assert.ok(odd.warnings.includes("roundingUnknown"));
  assert.equal(urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10, rounding: "up" }).amount, 4);
  assert.equal(urgentCareCentre({ rolledHealing: 7, isLevelledArt: true, isSelfHeal: true, recipientDistanceFeet: 10, rounding: "down" }).amount, 3);
  assert.ok(even.warnings.includes("affectsHostiles"));
});

test("F4 Emergency Medicine and Touch of Life and Death quote exact effects and boundaries", () => {
  const mettle = stopTheFlow({ targetHp: 0, currentMettle: 4, alreadyReceived: false, lifeSupport: 20 });
  assert.equal(mettle.cost, 20);
  assert.equal(mettle.amount, 4);
  assert.equal(mettle.mettleAfter, 8);
  assert.deepEqual(mettle.warnings, []);
  assert.ok(stopTheFlow({ targetHp: 1, currentMettle: 0, lifeSupport: 20 }).warnings.includes("targetNotDying"));
  assert.equal(touchOfLifeAndDeath({ appliedViaOnTheScene: true, mode: "heal", conditionDurationHours: 1, lifeSupport: 10 }).effect.condition, "ended");
  assert.equal(touchOfLifeAndDeath({ appliedViaOnTheScene: true, mode: "heal", conditionDurationHours: 2, lifeSupport: 10 }).effect.condition, "pausedForOneHour");
  assert.deepEqual(touchOfLifeAndDeath({ appliedViaOnTheScene: true, mode: "harm", lifeSupport: 10 }).effect, {
    condition: "poisoned", until: "beginningOfMedicsNextTurn"
  });
  assert.ok(touchOfLifeAndDeath({ appliedViaOnTheScene: true, lifeSupport: 10 }).warnings.includes("conditionDurationUnknown"));
});

test("F5 Mobile Hospital quotes its bonus-action aura without rolling or hiding missing uses", () => {
  const active = mobileHospital({ usesRemaining: 1, spellMod: 3 });
  assert.equal(active.costUses, 1);
  assert.equal(active.usesAfter, 0);
  assert.equal(active.formula, "3d6 + 3");
  assert.equal(active.radiusFeet, 30);
  assert.equal(active.duration, "1 minute");
  assert.equal(active.amount, null);
  assert.deepEqual(active.warnings, []);
  assert.ok(mobileHospital({ usesRemaining: 0, spellMod: 3 }).warnings.includes("noUses"));

  const source = readFileSync(new URL("../scripts/triage-rules.mjs", import.meta.url), "utf8");
  assert.equal(/globalThis|\bgame\b|\bActor\b|\bRoll\b|Math\.random|\.update\s*\(|\bawait\b|\bimport\s/.test(source), false);
});
