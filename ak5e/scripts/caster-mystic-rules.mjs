/**
 * Mystic branch rule calculations (AK5e v1.3.1, Ch. 3 C3:683-711).
 *
 * Pure and deterministic: no Foundry globals, no imports, no hooks, no rolls,
 * no randomness, no I/O and no registration. Every export returns a fresh
 * plain object and never mutates its input.
 *
 * Units: `ap` is Arts Points (Caster AP), `charge` is Mystic Charge, and
 * `spent`/`gained` are whole units of the named resource. `requested` is the
 * caller's requested AP expenditure, not a debit: a shortfall clamps it to the
 * AP actually available (WORKFLOW §3.2 resource policy).
 *
 * Table-play policy (WORKFLOW §3.2): a well-formed value outside the printed
 * range (for example a ritual request above 3 AP) is source-warning data for
 * the caller, not a parse error. Malformed data (numeric strings, NaN,
 * fractions, inherited keys) is a technical error. Rounding is an explicit
 * caller choice (OR-2); this module supplies no default.
 */

/** Printed thresholds (C3:685,694,699,704,708-711) plus the Potent level. */
export const MYSTIC_RULES = Object.freeze({
  ritualApMax: 3,
  turboLevel: 10,
  feedbackLevel: 15,
  surgeLevel: 6,
  potentLevel: 3
});

const HIGHER_ART_LEVEL = 6;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A plain own-property record: no arrays, class instances, accessors, symbol
 * keys, forbidden prototype keys or unknown keys. Keeps prototype-borne
 * operation data from reaching arithmetic.
 */
function plainRecord(value, label, required, optional = []) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object.`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${label} must not carry symbol keys.`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`${label} must not carry the key ${key}.`);
    if (!allowed.has(key)) throw new TypeError(`${label} has an unknown key: ${key}.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${label}.${key} must be a data property.`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new TypeError(`${label} is missing ${key}.`);
  }
}

/** A finite safe nonnegative integer counter. Numeric strings are not numbers. */
function counter(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be a safe integer.`);
  if (value < 0) throw new RangeError(`${label} must not be negative.`);
  return value;
}

function boolean(value, label) {
  if (typeof value !== "boolean") throw new TypeError(`${label} must be a boolean.`);
  return value;
}

/**
 * Compatibility read of a stored legacy value. Absent storage is the printed
 * initial zero; any other value must already be a nonnegative safe integer.
 * Corrupt storage (string, NaN, fraction, negative) raises a visible technical
 * error instead of being silently converted into a spendable balance.
 */
function storedCharge(value) {
  if (value === null || value === undefined) return 0;
  return counter(value, "The stored Mystic Charge");
}

/** Maximum Mystic Charge: 2, and 3 from Turbocharger at 10th level (C3:687,704). */
export function mysticChargeMax(level) {
  return counter(level, "Caster level") >= MYSTIC_RULES.turboLevel ? 3 : 2;
}

/**
 * Read a stored Charge value clamped to the level's cap (C3:687,704). A read
 * never rewrites storage; a value above the cap reads as the cap, and a valid
 * value can never read below zero.
 */
export function readMysticCharge(value, level) {
  const max = mysticChargeMax(level);
  const stored = storedCharge(value);
  return { value: Math.min(max, stored), max };
}

/**
 * Ritual Charge gain from actual AP expenditure (C3:685: "expend up to 3 Arts
 * Points; you gain 1 Mystic Charge for each expended, up to your maximum").
 * `actualSpent` is the debit the caller can afford, `gained` stops at the cap,
 * and `shortfall` is the requested-but-unspent AP (WORKFLOW §3.2).
 */
export function mysticRitualDelta(input) {
  plainRecord(input, "Ritual input", ["ap", "charge", "max", "requested"]);
  const ap = counter(input.ap, "Ritual AP");
  const charge = counter(input.charge, "Mystic Charge");
  const max = counter(input.max, "Mystic Charge maximum");
  const requested = counter(input.requested, "Requested ritual AP");
  if (charge > max) throw new RangeError("Mystic Charge must not exceed its maximum.");

  const actualSpent = Math.min(ap, requested);
  const apAfter = ap - actualSpent;
  const chargeAfter = Math.min(max, charge + actualSpent);
  const gained = chargeAfter - charge;
  const shortfall = requested - actualSpent;
  return { apAfter, actualSpent, chargeAfter, gained, shortfall };
}

/**
 * Burst terms (C3:690): expend every Charge for one Action Cantrip, then cast
 * it again once per Charge expended. `total` counts the first cast, so N
 * Charges give N+1 casts and N repeats remain; zero Charges still cast the
 * Cantrip once. Cantrips cast this way cannot score a Critical Hit.
 */
export function mysticBurstTerms(input) {
  plainRecord(input, "Burst input", ["charge"]);
  const spent = counter(input.charge, "Mystic Charge");
  if (spent > Number.MAX_SAFE_INTEGER - 1) {
    throw new RangeError("Mystic Charge is too large to count its cantrip casts.");
  }
  return { spent, total: spent + 1, remaining: spent, noCritical: true };
}

/**
 * End-of-Turn gain (C3:683): 1 Charge if Arts Points were spent this Turn and
 * no Charge was expended this Turn. A skipped or non-ended Turn grants nothing;
 * the amount of AP spent never multiplies the gain.
 */
export function mysticTurnGain(input) {
  plainRecord(input, "Turn input", ["apSpent", "chargesSpent"], ["skipped"]);
  const apSpent = counter(input.apSpent, "Arts Points spent");
  const chargesSpent = counter(input.chargesSpent, "Mystic Charge spent");
  const skipped = Object.hasOwn(input, "skipped") ? boolean(input.skipped, "Turn skipped") : false;
  return apSpent > 0 && chargesSpent === 0 && !skipped ? 1 : 0;
}

/**
 * Feedback Loop (C3:708-711): a completed Art funded by actual Arts Points
 * grants 1 Charge, plus 1 more when the Art is 6th level or higher. Free or
 * incomplete casts grant nothing. The resource caller applies the cap; this
 * function never suppresses an otherwise valid trigger.
 */
export function mysticFeedbackGain(input) {
  plainRecord(input, "Feedback input", ["level", "artLevel", "actualSpent", "completed"]);
  const level = counter(input.level, "Caster level");
  const artLevel = counter(input.artLevel, "Art level");
  const actualSpent = counter(input.actualSpent, "Arts Points spent");
  const completed = boolean(input.completed, "Art completed");
  if (level < MYSTIC_RULES.feedbackLevel || !completed || actualSpent === 0) return 0;
  return artLevel >= HIGHER_ART_LEVEL ? 2 : 1;
}

/**
 * Power Surge (C3:699): +1 to Cantrip spell attack rolls and spell save DC per
 * Mystic Charge expended during the current Turn. Levelled Arts and casters
 * below 6th level gain nothing.
 */
export function mysticSurgeBonus(input) {
  plainRecord(input, "Surge input", ["level", "chargesSpent", "cantrip"]);
  const level = counter(input.level, "Caster level");
  const chargesSpent = counter(input.chargesSpent, "Mystic Charge spent");
  const cantrip = boolean(input.cantrip, "Cantrip");
  return level >= MYSTIC_RULES.surgeLevel && cantrip ? chargesSpent : 0;
}

/**
 * Potent Cantrip half damage (C3:694) with an explicit rounding reading
 * (OR-2): `down` floors and `up` ceils. There is no default and no damage
 * ceiling other than the safe-integer limit; no additional effects apply.
 */
export function mysticPotentTerms(input) {
  plainRecord(input, "Potent input", ["amount", "rounding"]);
  const amount = counter(input.amount, "Reviewed damage");
  if (input.rounding !== "down" && input.rounding !== "up") {
    throw new TypeError("Potent rounding must be 'down' or 'up'.");
  }
  const half = input.rounding === "down" ? Math.floor(amount / 2) : Math.ceil(amount / 2);
  return { half, noAdditionalEffects: true };
}
