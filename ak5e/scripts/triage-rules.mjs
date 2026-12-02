/** Triage Medic quotes (AK5e v1.3.1 Ch. 3, Triage C3:5011-5046).
 * Pure and deterministic: no VTT state, I/O, document writes, randomness or dice evaluation.
 * Rules concerns and unresolved source readings are warning codes; malformed input throws.
 */

export const TRIAGE_FEATURES = Object.freeze({
  rapidResponse: 1,
  urgentCareCentre: 4,
  emergencyMedicine: 7,
  touchOfLifeAndDeath: 11,
  mobileHospital: 15
});

/** Frozen source numbers and owner-rolled formulas; these are descriptions, not dice rolls. */
export const TRIAGE_RULES = Object.freeze({
  onTheScene: Object.freeze({ lifeSupport: 10, reachFeet: 5, earlyFormula: "1d6", improvedFormula: "2d6", improvedAt: 7 }),
  urgentCareCentre: Object.freeze({ radiusFeet: 10 }),
  stopTheFlow: Object.freeze({ lifeSupport: 20, mettle: 6, mettleHardCap: 8 }),
  touchOfLifeAndDeath: Object.freeze({ lifeSupport: 10, conditionHours: 1 }),
  mobileHospital: Object.freeze({ uses: 1, radiusFeet: 30, durationMinutes: 1, formula: "3d6" })
});

export const URGENT_CARE_ROUNDING_READING = "urgentCareHalfRounding";
export const URGENT_CARE_ROUNDINGS = Object.freeze(["down", "up"]);

const MODES = Object.freeze(["heal", "harm"]);
const MIN_LEVEL = 1;
const MAX_LEVEL = 20;
const MAX_SAFE_AMOUNT = Number.MAX_SAFE_INTEGER;

function requireNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function requireAmount(value, name) {
  requireNumber(value, name);
  if (!Number.isInteger(value)) throw new RangeError(`${name} must be a whole number`);
  if (value < 0 || value > MAX_SAFE_AMOUNT) throw new RangeError(`${name} must be between 0 and ${MAX_SAFE_AMOUNT}`);
  return value;
}

function requireSignedInteger(value, name) {
  requireNumber(value, name);
  if (!Number.isInteger(value) || !Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe whole number`);
  return value;
}

function requireDistance(value, name) {
  if (value === null || value === undefined) return null;
  requireNumber(value, name);
  if (value < 0 || value > MAX_SAFE_AMOUNT) throw new RangeError(`${name} must be between 0 and ${MAX_SAFE_AMOUNT}`);
  return value;
}

function requireEnum(value, allowed, name) {
  if (!allowed.includes(value)) throw new RangeError(`${name} must be one of ${allowed.join(", ")}`);
  return value;
}

function requireMedicLevel(value) {
  requireAmount(value, "medicLevel");
  if (value < MIN_LEVEL || value > MAX_LEVEL) throw new RangeError("medicLevel must be between 1 and 20");
  return value;
}

function pushOnce(warnings, code) {
  if (!warnings.includes(code)) warnings.push(code);
}

function spendQuote(lifeSupport, cost, warnings) {
  const shortfall = Math.max(0, cost - lifeSupport);
  if (shortfall > 0) pushOnce(warnings, "lifeSupportShort");
  return { cost, shortfall, lifeSupportAfter: Math.max(0, lifeSupport - cost) };
}

function modifierFormula(dice, spellMod) {
  if (spellMod > 0) return `${dice} + ${spellMod}`;
  if (spellMod < 0) return `${dice} - ${Math.abs(spellMod)}`;
  return dice;
}

/**
 * On the Scene: Action, 10 LS, movement without Opportunity Attacks, up to PB other Creatures
 * moved within 5 feet of. The owner rolls the quoted Heal or Necrotic Harm formula later.
 * Movement eligibility is per target; this quote never assumes that the movement was legal.
 */
export function onTheScene({
  medicLevel,
  proficiencyBonus,
  targetCount,
  spellMod = 0,
  mode = "heal",
  lifeSupport,
  movementKnown = true,
  movedWithinReach = null,
  duplicateTargets = false,
  includesSelf = false
} = {}) {
  const level = requireMedicLevel(medicLevel);
  requireAmount(proficiencyBonus, "proficiencyBonus");
  if (proficiencyBonus < 2 || proficiencyBonus > 6) throw new RangeError("proficiencyBonus must be between 2 and 6");
  requireAmount(targetCount, "targetCount");
  requireSignedInteger(spellMod, "spellMod");
  requireEnum(mode, MODES, "mode");
  requireAmount(lifeSupport, "lifeSupport");
  if (movedWithinReach !== null && movedWithinReach !== undefined) requireDistance(movedWithinReach, "movedWithinReach");

  const warnings = [];
  if (targetCount > proficiencyBonus) pushOnce(warnings, "tooManyTargets");
  if (movementKnown !== true) pushOnce(warnings, "movementUnknown");
  if (movedWithinReach === null || movedWithinReach === undefined) pushOnce(warnings, "movementRangeUnknown");
  else if (movedWithinReach > TRIAGE_RULES.onTheScene.reachFeet) pushOnce(warnings, "notMovedWithinReach");
  if (duplicateTargets === true) pushOnce(warnings, "duplicateTargets");
  if (includesSelf === true) pushOnce(warnings, "targetMustBeOther");
  const spend = spendQuote(lifeSupport, TRIAGE_RULES.onTheScene.lifeSupport, warnings);
  const dice = level >= TRIAGE_RULES.onTheScene.improvedAt
    ? TRIAGE_RULES.onTheScene.improvedFormula
    : TRIAGE_RULES.onTheScene.earlyFormula;

  return {
    warnings,
    ...spend,
    amount: null,
    targetMax: proficiencyBonus,
    reachFeet: TRIAGE_RULES.onTheScene.reachFeet,
    action: "action",
    opportunityAttacksProvoked: false,
    mode,
    dieFormula: dice,
    formula: modifierFormula(dice, spellMod),
    damageType: mode === "harm" ? "necrotic" : null,
    attackType: mode === "harm" ? "msak" : null
  };
}

/**
 * Urgent Care Centre: an already-rolled levelled-Art self-heal washes over all other Creatures
 * within 10 feet. Ch.3 gives no rounding rule for an odd roll: amount stays unresolved unless the
 * caller supplies a per-use/GM rounding reading. No default rounding is silently invented.
 */
export function urgentCareCentre({
  rolledHealing,
  isLevelledArt,
  isSelfHeal,
  recipientDistanceFeet = null,
  rounding = null,
  isOtherCreature = true
} = {}) {
  const rolled = requireAmount(rolledHealing, "rolledHealing");
  const distance = requireDistance(recipientDistanceFeet, "recipientDistanceFeet");
  if (rounding !== null && rounding !== undefined) requireEnum(rounding, URGENT_CARE_ROUNDINGS, "rounding");

  const warnings = [];
  if (isLevelledArt !== true) pushOnce(warnings, "requiresLevelledArt");
  if (isSelfHeal !== true) pushOnce(warnings, "requiresSelfHeal");
  if (isOtherCreature !== true) pushOnce(warnings, "recipientMustBeOther");
  if (distance === null) pushOnce(warnings, "rangeUnknown");
  else if (distance > TRIAGE_RULES.urgentCareCentre.radiusFeet) pushOnce(warnings, "recipientOutOfRange");

  const eligible = isLevelledArt === true && isSelfHeal === true;
  const ambiguous = eligible && rolled % 2 !== 0;
  if (ambiguous && rounding === null) pushOnce(warnings, "roundingUnknown");
  if (eligible) pushOnce(warnings, "affectsHostiles");
  const amount = !eligible || (ambiguous && rounding === null)
    ? null
    : rounding === "up" ? Math.ceil(rolled / 2) : Math.floor(rolled / 2);

  return {
    warnings,
    amount,
    eligible,
    rolledHealing: rolled,
    radiusFeet: TRIAGE_RULES.urgentCareCentre.radiusFeet,
    rounding,
    roundingReading: ambiguous ? URGENT_CARE_ROUNDING_READING : null
  };
}

/** Stop the Flow: Action, touch, 20 LS, a Dying Creature gains 6 Mettle capped at 8. */
export function stopTheFlow({ targetHp, currentMettle = 0, alreadyReceived, lifeSupport, touchDistanceFeet = 0 } = {}) {
  requireSignedInteger(targetHp, "targetHp");
  requireAmount(currentMettle, "currentMettle");
  if (currentMettle > TRIAGE_RULES.stopTheFlow.mettleHardCap) {
    throw new RangeError(`currentMettle must not exceed ${TRIAGE_RULES.stopTheFlow.mettleHardCap}`);
  }
  requireAmount(lifeSupport, "lifeSupport");
  const distance = requireDistance(touchDistanceFeet, "touchDistanceFeet");

  const warnings = [];
  if (targetHp !== 0) pushOnce(warnings, "targetNotDying");
  if (alreadyReceived === true && targetHp === 0) pushOnce(warnings, "repeatWhileDying");
  if (distance === null) pushOnce(warnings, "touchRangeUnknown");
  else if (distance > 0) pushOnce(warnings, "outOfTouchRange");
  const spend = spendQuote(lifeSupport, TRIAGE_RULES.stopTheFlow.lifeSupport, warnings);
  const mettleAfter = Math.min(TRIAGE_RULES.stopTheFlow.mettleHardCap, currentMettle + TRIAGE_RULES.stopTheFlow.mettle);

  return {
    warnings,
    ...spend,
    amount: mettleAfter - currentMettle,
    action: "action",
    mettleBefore: currentMettle,
    mettleAfter,
    mettleGranted: mettleAfter - currentMettle,
    mettleHardCap: TRIAGE_RULES.stopTheFlow.mettleHardCap
  };
}

/** Touch of Life and Death: a 10 LS rider on an actual On the Scene Heal or Harm. */
export function touchOfLifeAndDeath({
  appliedViaOnTheScene,
  mode = "heal",
  conditionDurationHours = null,
  lifeSupport
} = {}) {
  requireEnum(mode, MODES, "mode");
  requireAmount(lifeSupport, "lifeSupport");
  let duration = null;
  if (conditionDurationHours !== null && conditionDurationHours !== undefined) {
    requireNumber(conditionDurationHours, "conditionDurationHours");
    if (conditionDurationHours < 0 || conditionDurationHours > MAX_SAFE_AMOUNT) {
      throw new RangeError("conditionDurationHours must be between 0 and Number.MAX_SAFE_INTEGER");
    }
    duration = conditionDurationHours;
  }

  const warnings = [];
  if (appliedViaOnTheScene !== true) pushOnce(warnings, "requiresOnTheScene");
  if (mode === "heal" && duration === null) pushOnce(warnings, "conditionDurationUnknown");
  if (mode === "heal" && duration !== null && duration === TRIAGE_RULES.touchOfLifeAndDeath.conditionHours) {
    pushOnce(warnings, "conditionBoundaryExactlyOneHour");
  }
  const spend = spendQuote(lifeSupport, TRIAGE_RULES.touchOfLifeAndDeath.lifeSupport, warnings);
  let effect;
  if (mode === "harm") effect = { condition: "poisoned", until: "beginningOfMedicsNextTurn" };
  else if (duration === null) effect = { condition: "unresolved", note: "tableAdjudicatesEndOrPause" };
  else if (duration <= TRIAGE_RULES.touchOfLifeAndDeath.conditionHours) effect = { condition: "ended" };
  else effect = { condition: "pausedForOneHour" };

  return { warnings, ...spend, amount: null, action: "none", mode, effect };
}

/** Mobile Hospital activation: Bonus Action, once per Long Rest, a moving 30-foot aura for 1 minute. */
export function mobileHospital({ usesRemaining, spellMod = 0 } = {}) {
  requireAmount(usesRemaining, "usesRemaining");
  requireSignedInteger(spellMod, "spellMod");
  const warnings = [];
  if (usesRemaining < TRIAGE_RULES.mobileHospital.uses) pushOnce(warnings, "noUses");
  return {
    warnings,
    amount: null,
    costUses: TRIAGE_RULES.mobileHospital.uses,
    usesAfter: Math.max(0, usesRemaining - TRIAGE_RULES.mobileHospital.uses),
    action: "bonus",
    dieFormula: TRIAGE_RULES.mobileHospital.formula,
    formula: modifierFormula(TRIAGE_RULES.mobileHospital.formula, spellMod),
    radiusFeet: TRIAGE_RULES.mobileHospital.radiusFeet,
    duration: "1 minute"
  };
}

/** Quote one aura entry trigger; `alreadyHealed` means already healed since the Medic's last turn start. */
export function mobileHospitalTick({
  alreadyHealed = false,
  recipientDistanceFeet = null,
  activationActive = true,
  enteredAura = true
} = {}) {
  const distance = requireDistance(recipientDistanceFeet, "recipientDistanceFeet");
  const warnings = [];
  if (alreadyHealed === true) pushOnce(warnings, "alreadyHealedThisTurn");
  if (distance === null) pushOnce(warnings, "rangeUnknown");
  else if (distance > TRIAGE_RULES.mobileHospital.radiusFeet) pushOnce(warnings, "recipientOutOfRange");
  if (activationActive !== true) pushOnce(warnings, "activationExpired");
  if (enteredAura !== true) pushOnce(warnings, "entryTriggerUnknown");
  return { warnings, amount: null, eligible: warnings.length === 0, radiusFeet: TRIAGE_RULES.mobileHospital.radiusFeet };
}
