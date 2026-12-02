/** Physician Medic rules (AK5e v1.3.1 Ch. 3, Physician C3:4871-4902).
 * Pure and deterministic: no VTT globals, no I/O, no randomness, no dice rolled.
 * Quotes are data and formula strings for an owner to resolve later. Failed
 * source prerequisites produce warnings; only malformed input throws.
 * Functions never mutate their arguments and return fresh containers.
 */

export const PHYSICIAN_FEATURES = Object.freeze({
  focusedTreatment: 1,
  intravenousLine: 4,
  hypocriticOath: 7,
  inpatientCare: 11,
  surgeonGeneral: 15
});

const FEATURE_ROWS = [
  { id: "focusedTreatment", name: "Focused Treatment", level: 1 },
  { id: "intravenousLine", name: "Intravenous Line", level: 4 },
  { id: "hypocriticOath", name: "Hypocritic Oath", level: 7 },
  { id: "inpatientCare", name: "Inpatient Care", level: 11 },
  { id: "surgeonGeneral", name: "Surgeon-General", level: 15 }
];

/** Feature catalogue in source order. */
export const PHYSICIAN_FEATURE_TABLE = Object.freeze(
  FEATURE_ROWS.map(entry => Object.freeze(entry))
);

const INTRAVENOUS_COST = 10;
const INPATIENT_COST = 15;
const INTRAVENOUS_RANGE_FEET = 15;
const HEALING_SOURCES = Object.freeze(["lifeSupport", "art", "operatorSkill"]);

function requireNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function requireAmount(value, name) {
  requireNumber(value, name);
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe whole number`);
  if (value < 0) throw new RangeError(`${name} must not be negative`);
  return value;
}

function requireMedicLevel(value) {
  requireAmount(value, "medicLevel");
  if (value < 1 || value > 20) throw new RangeError("medicLevel must be between 1 and 20");
  return value;
}

function requireProficiencyBonus(value) {
  requireAmount(value, "proficiencyBonus");
  if (value < 2 || value > 6) throw new RangeError("proficiencyBonus must be between 2 and 6");
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  return value;
}

function requireFormula(value, name) {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  if (!value.trim()) throw new RangeError(`${name} must not be empty`);
  return value;
}

function requireTargetCount(value) {
  if (value === null || value === undefined) return null;
  return requireAmount(value, "targetCount");
}

function requireDistance(value) {
  if (value === null || value === undefined) return null;
  requireNumber(value, "targetDistanceFeet");
  if (value < 0) throw new RangeError("targetDistanceFeet must not be negative");
  return value;
}

function pushOnce(warnings, code) {
  if (!warnings.includes(code)) warnings.push(code);
}

function featureRow(id) {
  return PHYSICIAN_FEATURE_TABLE.find(entry => entry.id === id) ?? null;
}

function requireFeature(id) {
  if (typeof id !== "string") throw new TypeError("feature id must be a string");
  const feature = featureRow(id);
  if (!feature) throw new TypeError(`Unknown Physician feature: ${id}`);
  return feature;
}

function checkLevel(warnings, medicLevel, requiredLevel) {
  const level = requireMedicLevel(medicLevel);
  if (level < requiredLevel) pushOnce(warnings, "levelTooLow");
  return level;
}

function poolQuote(warnings, lifeSupport, cost) {
  const pool = requireAmount(lifeSupport, "lifeSupport");
  const shortfall = Math.max(0, cost - pool);
  if (shortfall > 0) pushOnce(warnings, "lifeSupportShort");
  return { pool, shortfall, lifeSupportAfter: Math.max(0, pool - cost) };
}

/** Ids of Physician features printed at or below this Medic level. */
export function availablePhysicianFeatures(medicLevel) {
  const level = requireMedicLevel(medicLevel);
  return PHYSICIAN_FEATURE_TABLE.filter(entry => entry.level <= level).map(entry => entry.id);
}

/** Branch and level eligibility. Unmet table prerequisites warn rather than throw. */
export function physicianEligibility(id, { medicLevel, branch = "physician" } = {}) {
  const feature = requireFeature(id);
  const level = requireMedicLevel(medicLevel);
  if (typeof branch !== "string" || !branch) throw new TypeError("branch must be a non-empty string");
  const warnings = [];
  if (branch !== "physician") pushOnce(warnings, "wrongBranch");
  if (level < feature.level) pushOnce(warnings, "levelTooLow");
  return { id: feature.id, requiredLevel: feature.level, eligible: warnings.length === 0, warnings };
}

/** Focused Treatment (C3:4874-4875): optional PB on a rolled single-target result. */
export function focusedTreatment({
  proficiencyBonus,
  targetCount = 1,
  isRoll = true,
  baseFormula = "0",
  useFeature = true
} = {}) {
  const pb = requireProficiencyBonus(proficiencyBonus);
  requireBoolean(isRoll, "isRoll");
  requireBoolean(useFeature, "useFeature");
  const base = requireFormula(baseFormula, "baseFormula");
  const targets = requireTargetCount(targetCount);
  const warnings = [];
  let failed = false;
  let unknown = false;
  if (targets === null) { unknown = true; pushOnce(warnings, "targetCountUnknown"); }
  else if (targets !== 1) { failed = true; pushOnce(warnings, "notSingleTarget"); }
  if (!isRoll) { failed = true; pushOnce(warnings, "notRolled"); }
  const eligible = failed ? false : unknown ? null : true;
  const bonus = eligible === true && useFeature ? pb : 0;
  return {
    eligible,
    warnings,
    bonus,
    cost: 0,
    formula: bonus ? `${base} + ${bonus}` : base
  };
}

function intravenousDie(medicLevel) {
  return medicLevel >= PHYSICIAN_FEATURES.hypocriticOath ? "2d6" : "1d6";
}

function rangedTargetWarnings(warnings, distance, canSee) {
  if (!canSee) pushOnce(warnings, "targetNotVisible");
  if (distance === null) pushOnce(warnings, "targetRangeUnknown");
  else if (distance > INTRAVENOUS_RANGE_FEET) pushOnce(warnings, "targetOutOfRange");
}

/** Intravenous Line activation quote (C3:4877-4884); no save or die is rolled. */
export function intravenousLine({
  medicLevel,
  lifeSupport,
  targetDistanceFeet = null,
  canSee = false,
  unwilling = false
} = {}) {
  const warnings = [];
  const level = checkLevel(warnings, medicLevel, PHYSICIAN_FEATURES.intravenousLine);
  const distance = requireDistance(targetDistanceFeet);
  requireBoolean(canSee, "canSee");
  requireBoolean(unwilling, "unwilling");
  rangedTargetWarnings(warnings, distance, canSee);
  const pool = poolQuote(warnings, lifeSupport, INTRAVENOUS_COST);
  const formula = intravenousDie(level);
  return {
    eligible: warnings.length === 0,
    warnings,
    cost: INTRAVENOUS_COST,
    lifeSupportAfter: pool.lifeSupportAfter,
    shortfall: pool.shortfall,
    formula,
    rangeFeet: INTRAVENOUS_RANGE_FEET,
    durationSeconds: 600,
    endsOnReuse: true,
    save: {
      required: unwilling,
      ability: "con",
      dc: "medicSpellSaveDC",
      onFail: "tuned",
      onSuccess: { tuned: false, formula: "2d8", damageType: "necrotic" }
    },
    senses: { direction: true, belowHalfMaximumHp: true }
  };
}

/** Once-per-turn damage/healing rider while tuned to that Creature (C3:4882-4884). */
export function intravenousLineBonus({
  medicLevel,
  isTunedTarget = true,
  usedThisTurn = false
} = {}) {
  const warnings = [];
  const level = checkLevel(warnings, medicLevel, PHYSICIAN_FEATURES.intravenousLine);
  requireBoolean(isTunedTarget, "isTunedTarget");
  requireBoolean(usedThisTurn, "usedThisTurn");
  if (!isTunedTarget) pushOnce(warnings, "notTunedTarget");
  if (usedThisTurn) pushOnce(warnings, "alreadyUsedThisTurn");
  const formula = intravenousDie(level);
  return { eligible: warnings.length === 0, warnings, cost: 0, formula };
}

/** Eligibility and base formula for a Physician feature without spending resources. */
export function physicianQuote(id, context = {}) {
  const feature = requireFeature(id);
  switch (id) {
    case "focusedTreatment": {
      if (context.medicLevel !== undefined) requireMedicLevel(context.medicLevel);
      return focusedTreatment(context);
    }
    case "intravenousLine": {
      const warnings = [];
      const level = checkLevel(warnings, context.medicLevel, feature.level);
      const { targetDistanceFeet = null, canSee = false } = context;
      const distance = requireDistance(targetDistanceFeet);
      requireBoolean(canSee, "canSee");
      rangedTargetWarnings(warnings, distance, canSee);
      if (context.lifeSupport !== undefined) poolQuote(warnings, context.lifeSupport, INTRAVENOUS_COST);
      return { id, eligible: warnings.length === 0, warnings, cost: INTRAVENOUS_COST,
        formula: intravenousDie(level) };
    }
    case "hypocriticOath": {
      const warnings = [];
      checkLevel(warnings, context.medicLevel, feature.level);
      const { isRoll = true, formula: baseFormula = "healingRoll" } = context;
      requireBoolean(isRoll, "isRoll");
      if (!isRoll) pushOnce(warnings, "notRolled");
      const formula = requireFormula(baseFormula, "formula");
      return { id, eligible: warnings.length === 0, warnings, cost: 0, formula };
    }
    case "inpatientCare": {
      const warnings = [];
      checkLevel(warnings, context.medicLevel, feature.level);
      const { reactionAvailable = true, isRoll = true } = context;
      requireBoolean(reactionAvailable, "reactionAvailable");
      requireBoolean(isRoll, "isRoll");
      if (context.lifeSupport !== undefined) poolQuote(warnings, context.lifeSupport, INPATIENT_COST);
      if (!reactionAvailable) pushOnce(warnings, "noReaction");
      if (!isRoll) pushOnce(warnings, "notRolled");
      return { id, eligible: warnings.length === 0, warnings, cost: INPATIENT_COST,
        formula: "max(floor(recovered / 2), 15)" };
    }
    case "surgeonGeneral": {
      const warnings = [];
      checkLevel(warnings, context.medicLevel, feature.level);
      const { targetCount = 1, source = "lifeSupport", formula: baseFormula = "restoredAmount" } = context;
      const targets = requireTargetCount(targetCount);
      if (!HEALING_SOURCES.includes(source)) {
        throw new RangeError(`source must be one of ${HEALING_SOURCES.join(", ")}`);
      }
      const failed = warnings.length > 0 || (targets !== null && targets !== 1);
      if (targets === null) pushOnce(warnings, "targetCountUnknown");
      else if (targets !== 1) pushOnce(warnings, "notSingleTarget");
      const eligible = failed ? false : targets === null ? null : true;
      const formula = requireFormula(baseFormula, "formula");
      return { id, eligible, warnings, cost: 0, formula: `(${formula}) * 2` };
    }
    default:
      throw new TypeError(`Unknown Physician feature: ${String(id)}`);
  }
}

/** Hypocritic Oath quote (C3:4886-4892): Constitution save for Necrotic damage. */
export function hypocriticOath({ medicLevel, rolledHealing, isRoll = true } = {}) {
  const warnings = [];
  checkLevel(warnings, medicLevel, PHYSICIAN_FEATURES.hypocriticOath);
  const healing = requireAmount(rolledHealing, "rolledHealing");
  requireBoolean(isRoll, "isRoll");
  if (!isRoll) pushOnce(warnings, "notRolled");
  return {
    eligible: warnings.length === 0,
    warnings,
    cost: 0,
    formula: String(healing),
    save: { ability: "con", dc: "medicSpellSaveDC" },
    damageType: "necrotic",
    onFail: { damage: healing },
    onSuccess: { damage: Math.floor(healing / 2) },
    countsAsHealingForFeatureTriggers: true
  };
}

/** Resolve an already-confirmed Hypocritic Oath save; half damage rounds down. */
export function hypocriticOathOutcome({ rolledHealing, saveSucceeded } = {}) {
  const healing = requireAmount(rolledHealing, "rolledHealing");
  requireBoolean(saveSucceeded, "saveSucceeded");
  return {
    damage: saveSucceeded ? Math.floor(healing / 2) : healing,
    damageType: "necrotic",
    countsAsHealingForFeatureTriggers: true
  };
}

/** Inpatient Care / Healing Reverberations (C3:4893-4897). */
export function inpatientCare({
  medicLevel,
  rolledHealing,
  lifeSupport,
  reactionAvailable = true,
  isRoll = true
} = {}) {
  const warnings = [];
  checkLevel(warnings, medicLevel, PHYSICIAN_FEATURES.inpatientCare);
  const healing = requireAmount(rolledHealing, "rolledHealing");
  requireBoolean(reactionAvailable, "reactionAvailable");
  requireBoolean(isRoll, "isRoll");
  if (!reactionAvailable) pushOnce(warnings, "noReaction");
  if (!isRoll) pushOnce(warnings, "notRolled");
  const pool = poolQuote(warnings, lifeSupport, INPATIENT_COST);
  const amount = Math.max(Math.floor(healing / 2), 15);
  return {
    eligible: warnings.length === 0,
    warnings,
    cost: INPATIENT_COST,
    lifeSupportAfter: pool.lifeSupportAfter,
    shortfall: pool.shortfall,
    amount,
    formula: String(amount),
    amountFormula: "max(floor(recovered / 2), 15)",
    trigger: "beginningOfMedicsNextTurn"
  };
}

/** Surgeon-General (C3:4898-4902): double one Creature's healing from a listed source. */
export function surgeonGeneral({
  medicLevel,
  restoredAmount,
  targetCount = 1,
  source = "lifeSupport"
} = {}) {
  const warnings = [];
  checkLevel(warnings, medicLevel, PHYSICIAN_FEATURES.surgeonGeneral);
  const restored = requireAmount(restoredAmount, "restoredAmount");
  if (!Number.isSafeInteger(restored * 2)) {
    throw new RangeError("doubled restoredAmount must be a safe whole number");
  }
  const targets = requireTargetCount(targetCount);
  if (!HEALING_SOURCES.includes(source)) {
    throw new RangeError(`source must be one of ${HEALING_SOURCES.join(", ")}`);
  }
  let failed = warnings.length > 0;
  let unknown = false;
  if (targets === null) { unknown = true; pushOnce(warnings, "targetCountUnknown"); }
  else if (targets !== 1) { failed = true; pushOnce(warnings, "notSingleTarget"); }
  return {
    eligible: failed ? false : unknown ? null : true,
    warnings,
    cost: 0,
    multiplier: 2,
    amount: restored * 2,
    formula: `${restored} * 2`,
    source
  };
}
