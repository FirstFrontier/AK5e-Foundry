/**
 * Core Caster pure rules (SPEC-caster-core.md §3.1, WP CCORE-R).
 *
 * Canonical feature identities, the printed Standard-pool → Damage Type associations, Core source
 * arithmetic and the per-use reading/warning descriptors. This module is a library: it has no Foundry
 * Hooks, reads no documents and writes nothing. Callers inject a canonical pool catalogue; the default is
 * the generated `standardPools` catalogue from `caster-rules.mjs`.
 *
 * Sources: C3:133–140,146–155,175,188–189,396–443; C1:188,198; C5:59–318.
 */
import { standardPools } from "./caster-rules.mjs";
import { PlayReading } from "./play-undo.mjs";

/** Printed Core feature ids (Ch.3 L393–443). Values are stable content identities, never level rules. */
export const CORE_FEATURES = Object.freeze({
  versatileCaster: "subclass-feature-caster-core-1st-level-versatile-caster-355",
  powerFromWithin: "subclass-feature-caster-core-3rd-level-power-from-within-949",
  empoweredArts: "subclass-feature-caster-core-6th-level-empowered-arts-1268",
  masterOfTheElements: "subclass-feature-caster-core-10th-level-master-of-the-elements-1572",
  savant: "subclass-feature-caster-core-15th-level-savant-2289"
});

/** The printed pool → Damage Type table (C3:419–430). Keys are canonical pool slugs, not display labels. */
export const CORE_POOL_TYPES = Object.freeze({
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
});

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DISTINCT_POOL_COUNT = new Set(standardPools.map(entry => entry.id)).size;
const MEMBER_KEYS = ["name", "level", "sourceId"];
const POOL_ID = /^standard-art-pool-(corrosion|crude|earth|electric|flame|fluid|frost|light|psychic|spatial|wind)-arts-(?:0|[1-9][0-9]*)$/;
const DIE_KEY = /^r(?:0|[1-9][0-9]*):t(?:0|[1-9][0-9]*):d(?:0|[1-9][0-9]*)$/;

const reject = (label, message) => { throw new TypeError(`${label} ${message}`); };

function plainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    reject(label, "must be a plain object.");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) reject(label, "must be a plain object.");
  if (Object.getOwnPropertySymbols(value).length) reject(label, "must not contain symbol keys.");
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value"))
      reject(label, `must not use an accessor property for "${key}".`);
  }
  if (Object.keys(value).some(key => UNSAFE_KEYS.has(key))) reject(label, "contains an unsafe key.");
  return value;
}

function objectWith(value, label, allowed) {
  plainObject(value, label);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) reject(label, `contains unknown key "${key}".`);
  return value;
}

function denseArray(value, label) {
  if (!Array.isArray(value)) reject(label, "must be an array.");
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) reject(label, "must be a dense array.");
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value"))
      reject(label, "must not use accessor properties.");
  }
  if (Object.keys(value).length !== value.length) reject(label, "must not carry extra keys.");
  return value;
}

function whole(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    reject(label, "must be a nonnegative safe integer.");
  return value;
}

function signed(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    reject(label, "must be a safe integer.");
  return value;
}

function integerIn(value, label, minimum, maximum) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum)
    reject(label, `must be an integer from ${minimum} to ${maximum}.`);
  return value;
}

function strictBoolean(value, label) {
  if (typeof value !== "boolean") reject(label, "must be a boolean.");
  return value;
}

function nonemptyString(value, label, maximum = 200) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum)
    reject(label, `must be a non-empty string of at most ${maximum} characters.`);
  return value;
}

function oneOf(value, label, allowed) {
  if (!allowed.includes(value)) reject(label, `must be one of ${allowed.map(item => JSON.stringify(item)).join(", ")}.`);
  return value;
}

function safeSum(values, label) {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total)) reject(label, "must stay within safe integer range.");
  return total;
}

/**
 * Canonical Standard-pool ids → their printed native Damage Types (C3:415–431).
 * Identity is the exact catalogue id/source id; a longer string that merely contains a pool suffix never
 * matches. Duplicate selections are malformed; different pools sharing a type yield one entry.
 */
export function coreDamageTypes(poolIds, catalogue = standardPools) {
  denseArray(poolIds, "poolIds");
  const seen = new Set();
  for (const id of poolIds) {
    nonemptyString(id, "pool id", 120);
    if (seen.has(id)) reject("poolIds", `must not repeat "${id}".`);
    seen.add(id);
  }
  denseArray(catalogue, "catalogue");
  const types = new Map();
  const catalogueIds = new Set();
  for (let index = 0; index < catalogue.length; index += 1) {
    const label = `catalogue[${index}]`;
    const entry = objectWith(catalogue[index], label, ["id", "sourceId", "name", "sourceHeading", "members"]);
    nonemptyString(entry.id, `${label}.id`, 120);
    if (catalogueIds.has(entry.id)) reject("catalogue", `must not repeat id "${entry.id}".`);
    catalogueIds.add(entry.id);
    if (!Object.hasOwn(entry, "sourceId")) reject(label, "must include sourceId.");
    if (entry.sourceId !== null && typeof entry.sourceId !== "string")
      reject(`${label}.sourceId`, "must be a string or null.");
    if (typeof entry.sourceId === "string" && entry.sourceId.length === 0)
      reject(`${label}.sourceId`, "must be a non-empty string or null.");
    nonemptyString(entry.name, `${label}.name`, 200);
    if (entry.sourceHeading !== undefined && typeof entry.sourceHeading !== "string")
      reject(`${label}.sourceHeading`, "must be a string when present.");
    denseArray(entry.members, `${label}.members`);
    for (let memberIndex = 0; memberIndex < entry.members.length; memberIndex += 1)
      validateMember(entry.members[memberIndex], `${label}.members[${memberIndex}]`);
    const match = POOL_ID.exec(entry.id);
    const type = match ? CORE_POOL_TYPES[match[1]] : null;
    if (!type) continue;
    types.set(entry.id, type);
    if (typeof entry.sourceId === "string" && entry.sourceId !== entry.id && !types.has(entry.sourceId))
      types.set(entry.sourceId, type);
  }
  const output = [];
  for (const id of poolIds) {
    if (!types.has(id)) reject("poolIds", `contains an unknown canonical Standard pool id "${id}".`);
    const type = types.get(id);
    if (!output.includes(type)) output.push(type);
  }
  return Object.freeze(output);
}

/** Catalogue member record: `{name, level, sourceId?}` per the frozen PoolCatalogue contract (§3.1). */
function validateMember(member, label) {
  objectWith(member, label, MEMBER_KEYS);
  nonemptyString(member.name, `${label}.name`, 200);
  integerIn(member.level, `${label}.level`, 0, 9);
  if (Object.hasOwn(member, "sourceId")) {
    if (member.sourceId !== null && typeof member.sourceId !== "string")
      reject(`${label}.sourceId`, "must be a string or null.");
    if (typeof member.sourceId === "string" && member.sourceId.length === 0)
      reject(`${label}.sourceId`, "must be a non-empty string or null.");
  }
  return member;
}

/**
 * Versatile Caster adds exactly one distinct pool to the base progression requirement (C3:146,188–189,396).
 * `basePoolCount` is bounded by the catalogue's distinct-pool count minus one (§3.1).
 */
export function corePoolRequirement(level, basePoolCount) {
  integerIn(level, "level", 0, 20);
  whole(basePoolCount, "basePoolCount");
  if (basePoolCount > DISTINCT_POOL_COUNT - 1)
    reject("basePoolCount", `must be at most ${DISTINCT_POOL_COUNT - 1} (distinct Standard pools minus one).`);
  return Object.freeze({ additional: 1, total: basePoolCount + 1 });
}

/** Power from Within recovery: ceil(Caster level / 2) capped by missing AP, never lowering over-max AP (C3:404). */
export function coreRecovery(level, pool) {
  integerIn(level, "level", 0, 20);
  objectWith(pool, "AP pool", ["value", "max"]);
  const value = whole(pool.value, "AP value");
  const max = whole(pool.max, "AP maximum");
  const requested = Math.ceil(level / 2);
  const missing = max - value;
  const recovered = missing > 0 ? Math.min(requested, missing) : 0;
  const after = safeSum([value, recovered], "AP after recovery");
  return Object.freeze({ requested, recovered, before: value, after });
}

/** Empowered Arts: PB always, plus the ability modifier for a levelled Art; the base cantrip bonus is not added here (C3:410; C1:198). */
export function coreEmpoweredBonus(input) {
  objectWith(input, "Empowered input", ["proficiency", "abilityModifier", "castLevel"]);
  const proficiency = whole(input.proficiency, "proficiency");
  const abilityModifier = signed(input.abilityModifier, "ability modifier");
  const castLevel = integerIn(input.castLevel, "cast level", 0, 9);
  const bonus = castLevel === 0 ? proficiency : safeSum([proficiency, abilityModifier], "Empowered bonus");
  return bonus;
}

/** Savant quote descriptor only: 2 fewer AP with a minimum of 0 for a non-damaging Signature (C3:439–440). */
export function coreSignatureDiscount(input) {
  objectWith(input, "Signature input", ["isSignature", "damaging"]);
  const isSignature = strictBoolean(input.isSignature, "isSignature");
  const damaging = strictBoolean(input.damaging, "damaging");
  return Object.freeze({ amount: isSignature && !damaging ? 2 : 0, minimum: 0 });
}

const READING_DESCRIPTORS = Object.freeze({
  signatureCantrips: Object.freeze({
    label: "Cantrip eligibility for the Signature Art",
    options: Object.freeze([
      Object.freeze({ value: true, label: "Cantrips are eligible as a Signature Art" }),
      Object.freeze({ value: false, label: "Only levelled Arts are eligible" })
    ])
  }),
  signatureRerollOnce: Object.freeze({
    label: "Savant reroll limit per physical die",
    options: Object.freeze([
      Object.freeze({ value: true, label: "Each eligible die may be rerolled once" }),
      Object.freeze({ value: false, label: "A still-low replacement may be rerolled again with a new explicit click" })
    ])
  }),
  costOrder: Object.freeze({
    label: "AP cost order for combined modifiers",
    options: Object.freeze([
      Object.freeze({ value: "discountsThenSurcharge", label: "Apply discounts before the surcharge" }),
      Object.freeze({ value: "surchargeThenDiscounts", label: "Apply the surcharge before discounts" })
    ])
  }),
  coreMaverickZeroAP: Object.freeze({
    label: "Maverick after an AP cast whose final cost is zero",
    options: Object.freeze([
      Object.freeze({ value: "paidMode", label: "An AP-funded cast counts even if discounts reduce the final cost to 0" }),
      Object.freeze({ value: "positiveSpend", label: "Maverick requires a positive Arts Point amount actually spent" })
    ])
  }),
  coreMaverickScope: Object.freeze({
    label: "Maverick damage components to replace",
    options: Object.freeze([
      Object.freeze({ value: "allArtParts", label: "Replace every Art damage component" }),
      Object.freeze({ value: "selectedArtParts", label: "Replace only the explicitly selected Art damage components" })
    ])
  }),
  coreMaverickRiders: Object.freeze({
    label: "Maverick treatment of attached rider damage",
    options: Object.freeze([
      Object.freeze({ value: "artOnly", label: "Leave rider damage types unchanged" }),
      Object.freeze({ value: "includeSelectedRiders", label: "Also replace the explicitly selected rider damage components" })
    ])
  }),
  coreRabbitSignatureKnown: Object.freeze({
    label: "Known-Art status of a temporary Rabbit grant for Signature",
    options: Object.freeze([
      Object.freeze({ value: "activeGrantKnown", label: "An active temporary Rabbit Art counts as known" }),
      Object.freeze({ value: "permanentOnly", label: "Only permanently known Arts count" })
    ])
  }),
  coreEmpoweredAllocation: Object.freeze({
    label: "Empowered Arts bonus allocation",
    options: Object.freeze([
      Object.freeze({ value: "selectedRoll", label: "Add the bonus once to the selected damage roll" }),
      Object.freeze({ value: "selectedComponent", label: "Add the bonus once to the selected damage component" })
    ])
  })
});

/** Per-use reading descriptor, or null for an unknown key. Returned descriptor and options are frozen. */
export function coreReadingOptions(key) {
  if (typeof key !== "string" || !Object.hasOwn(READING_DESCRIPTORS, key)) return null;
  const descriptor = READING_DESCRIPTORS[key];
  return Object.freeze({ key, label: descriptor.label, options: descriptor.options });
}

function rulingValue(record, key, descriptor) {
  const label = `ruling ${key}`;
  objectWith(record, label, ["value", "source", "approvedBy"]);
  nonemptyString(record.source, `${label}.source`, 500);
  if (record.approvedBy !== undefined) nonemptyString(record.approvedBy, `${label}.approvedBy`, 200);
  if (!descriptor.options.some(option => option.value === record.value))
    reject(`${label}.value`, "is not a supported reading value.");
  return record.value;
}

/**
 * Resolve a bundle of per-use readings. A stored GM ruling wins; otherwise the caller's explicit per-use
 * choice applies. Nothing is written and a choice object can never impersonate a ruling. Missing choices
 * raise the existing PlayReading error with the offered options.
 */
export function resolveCoreReadings(keys, bundle = {}) {
  denseArray(keys, "keys");
  plainObject(bundle, "readings bundle");
  const rulings = bundle.rulings === undefined ? {} : plainObject(bundle.rulings, "rulings");
  const choices = bundle.choices === undefined ? {} : plainObject(bundle.choices, "choices");
  for (const key of Object.keys(choices)) {
    if (coreReadingOptions(key) === null) reject("choices", `contains unknown reading key "${key}".`);
  }
  const unique = new Set();
  const descriptors = new Map();
  for (const key of keys) {
    const descriptor = coreReadingOptions(key);
    if (descriptor === null) reject("keys", `contains unknown reading key "${String(key)}".`);
    if (unique.has(key)) reject("keys", `must not repeat "${key}".`);
    unique.add(key);
    descriptors.set(key, descriptor);
  }
  const values = {};
  const sources = {};
  const publicEntries = [];
  for (const key of keys) {
    const descriptor = descriptors.get(key);
    let value, source;
    if (Object.hasOwn(rulings, key)) {
      value = rulingValue(rulings[key], key, descriptor);
      source = "ruling";
    } else if (Object.hasOwn(choices, key)) {
      const choice = choices[key];
      if (!descriptor.options.some(option => option.value === choice))
        reject(`choices.${key}`, "is not a supported reading value.");
      value = choice;
      source = "player";
    } else {
      throw new PlayReading(key, descriptor.label, descriptor.options);
    }
    values[key] = value;
    sources[key] = source;
    publicEntries.push(Object.freeze({ key, label: descriptor.label, value, source }));
  }
  return Object.freeze({
    values: Object.freeze(values),
    sources: Object.freeze(sources),
    public: Object.freeze(publicEntries)
  });
}

const SILENT_WARNING_COMMANDS = new Set(["coreDamageCommit", "damage", "useRoll", "undoUse"]);
const WARNING_COMMANDS = new Set(["rabbit", "powerWithin", "signature", "empower", "maverick", "signatureDice"]);
const REST_TYPES = Object.freeze(["short", "long", null]);

function warningFields(command, context, specific) {
  const label = `${command} context`;
  objectWith(context, label, ["level", "hasFeature", ...specific]);
  return {
    level: integerIn(context.level, `${command}.level`, 0, 20),
    hasFeature: strictBoolean(context.hasFeature, `${command}.hasFeature`)
  };
}

/**
 * Source-prerequisite warnings as `{id,text}` descriptors (C3:398–443). Warnings are offered, never a
 * mutation gate; malformed input is a technical error. Commands that add no source warnings return an
 * empty frozen list.
 */
export function coreWarnings(command, context) {
  nonemptyString(command, "command", 40);
  if (SILENT_WARNING_COMMANDS.has(command)) {
    plainObject(context, `${command} context`);
    return Object.freeze([]);
  }
  if (!WARNING_COMMANDS.has(command)) reject("command", `is not a Core warning command: "${command}".`);
  const warnings = [];
  const add = (suffix, text) => warnings.push(Object.freeze({ id: `core.${command}.${suffix}`, text }));

  if (command === "rabbit") {
    const { level, hasFeature } = warningFields(command, context,
      ["item", "maximumArtLevel", "usedSinceLongRest", "actionAvailable"]);
    objectWith(context.item, "rabbit item", ["level", "inStandardPool"]);
    const itemLevel = integerIn(context.item.level, "rabbit item level", 0, 9);
    const inStandardPool = strictBoolean(context.item.inStandardPool, "rabbit item inStandardPool");
    const maximumArtLevel = integerIn(context.maximumArtLevel, "maximumArtLevel", 0, 9);
    const usedSinceLongRest = strictBoolean(context.usedSinceLongRest, "usedSinceLongRest");
    const actionAvailable = strictBoolean(context.actionAvailable, "actionAvailable");
    if (level < 1) add("level", `Rabbit from the Hat is a Versatile Caster level 1 feature; this Caster is level ${level}.`);
    if (!hasFeature) add("feature", "This Caster does not have the Versatile Caster feature.");
    if (itemLevel > maximumArtLevel)
      add("artLevel", `The chosen Art is level ${itemLevel}; the Maximum Art Level is ${maximumArtLevel}.`);
    if (!inStandardPool) add("pool", "The chosen Art is not from one of the Caster's Standard Arts Pools.");
    if (usedSinceLongRest) add("used", "Rabbit from the Hat has already been used since the last Long Rest.");
    if (!actionAvailable) add("action", "No Action is available for Rabbit from the Hat this Turn.");
    return Object.freeze(warnings);
  }

  if (command === "powerWithin") {
    const { level, hasFeature } = warningFields(command, context,
      ["restType", "restCompleted", "restAction", "soleRestAction", "usedSinceLongRest"]);
    const restType = oneOf(context.restType, "restType", REST_TYPES);
    const restCompleted = strictBoolean(context.restCompleted, "restCompleted");
    const restAction = oneOf(context.restAction, "restAction", ["powerWithin", null]);
    const soleRestAction = strictBoolean(context.soleRestAction, "soleRestAction");
    const usedSinceLongRest = strictBoolean(context.usedSinceLongRest, "usedSinceLongRest");
    if (level < 3) add("level", `Power from Within is a level 3 feature; this Caster is level ${level}.`);
    if (!hasFeature) add("feature", "This Caster does not have the Power from Within feature.");
    if (!restCompleted || restType === null)
      add("restIncomplete", "Power from Within requires a completed Short or Long Rest activity.");
    if (restAction !== "powerWithin" || !soleRestAction)
      add("action", "Power from Within must be the sole completed Rest Action.");
    if (usedSinceLongRest) add("used", "Power from Within has already been used since the last Long Rest.");
    return Object.freeze(warnings);
  }

  if (command === "signature") {
    const { level, hasFeature } = warningFields(command, context,
      ["item", "coreRabbitSignatureKnown", "restType", "restCompleted", "soleRestAction"]);
    objectWith(context.item, "signature item", ["level", "known", "activeRabbitGrant"]);
    const itemLevel = integerIn(context.item.level, "signature item level", 0, 9);
    const known = strictBoolean(context.item.known, "signature item known");
    const activeRabbitGrant = strictBoolean(context.item.activeRabbitGrant, "signature item activeRabbitGrant");
    const rabbitReading = oneOf(context.coreRabbitSignatureKnown, "coreRabbitSignatureKnown", ["activeGrantKnown", "permanentOnly"]);
    const restType = oneOf(context.restType, "restType", REST_TYPES);
    const restCompleted = strictBoolean(context.restCompleted, "restCompleted");
    const soleRestAction = strictBoolean(context.soleRestAction, "soleRestAction");
    if (level < 15) add("level", `Savant is a level 15 feature; this Caster is level ${level}.`);
    if (!hasFeature) add("feature", "This Caster does not have the Savant feature.");
    const rabbitCounts = activeRabbitGrant && rabbitReading === "activeGrantKnown";
    if (!known && !rabbitCounts)
      add("known", "Choose an Art the Caster knows; a temporary Rabbit grant counts only under the active-grant reading.");
    if (itemLevel > 5) add("artLevel", `A Signature Art must be level 5 or lower; the chosen Art is level ${itemLevel}.`);
    if (!restCompleted || restType !== "long")
      add("restIncomplete", "Selecting a Signature requires a completed Long Rest activity.");
    if (!soleRestAction) add("action", "Selecting a Signature must be the sole Long Rest Activity.");
    return Object.freeze(warnings);
  }

  if (command === "empower") {
    const { level, hasFeature } = warningFields(command, context,
      ["turnKnown", "castThisTurn", "usedThisTurn"]);
    const turnKnown = strictBoolean(context.turnKnown, "turnKnown");
    const castThisTurn = oneOf(context.castThisTurn, "castThisTurn", [true, false, null]);
    const usedThisTurn = strictBoolean(context.usedThisTurn, "usedThisTurn");
    if (level < 6) add("level", `Empowered Arts is a level 6 feature; this Caster is level ${level}.`);
    if (!hasFeature) add("feature", "This Caster does not have the Empowered Arts feature.");
    if (!turnKnown) add("turnUnknown", "The current Turn cannot be identified, so the once-per-Turn use cannot be checked.");
    if (castThisTurn !== true) add("castTurn", "Empowered Arts applies only to an Art cast this Turn.");
    if (usedThisTurn) add("usedTurn", "Empowered Arts has already been used this Turn.");
    return Object.freeze(warnings);
  }

  if (command === "maverick") {
    const { level, hasFeature } = warningFields(command, context,
      ["castMode", "apSpent", "replacementFromChosenPool", "coreMaverickZeroAP"]);
    const castMode = oneOf(context.castMode, "castMode", ["ap", "free"]);
    const apSpent = whole(context.apSpent, "apSpent");
    const replacementFromChosenPool = strictBoolean(context.replacementFromChosenPool, "replacementFromChosenPool");
    const zeroApReading = oneOf(context.coreMaverickZeroAP, "coreMaverickZeroAP", ["paidMode", "positiveSpend"]);
    if (level < 10) add("level", `Master of the Elements is a level 10 feature; this Caster is level ${level}.`);
    if (!hasFeature) add("feature", "This Caster does not have the Master of the Elements feature.");
    if (castMode !== "ap") add("apMode", `Maverick requires an Art cast with Arts Points; this cast was ${castMode}.`);
    else if (zeroApReading === "positiveSpend" && apSpent === 0)
      add("apMode", "Maverick requires a positive Arts Point amount actually spent under the current reading.");
    if (!replacementFromChosenPool)
      add("pool", "Choose a replacement Damage Type associated with one of the Caster's Standard Arts Pools.");
    return Object.freeze(warnings);
  }

  const { level, hasFeature } = warningFields(command, context,
    ["signatureEligible", "dice", "signatureRerollOnce"]);
  const signatureEligible = strictBoolean(context.signatureEligible, "signatureEligible");
  const rerollOnce = strictBoolean(context.signatureRerollOnce, "signatureRerollOnce");
  denseArray(context.dice, "dice");
  const keys = new Set();
  const dice = context.dice.map((die, index) => {
    const label = `dice[${index}]`;
    objectWith(die, label, ["key", "value", "alreadyRerolled"]);
    const key = nonemptyString(die.key, `${label}.key`, 80);
    if (!DIE_KEY.test(key)) reject(`${label}.key`, "must be a physical die key such as r0:t0:d0.");
    if (keys.has(key)) reject("dice", `must not repeat key "${key}".`);
    keys.add(key);
    return {
      key,
      value: whole(die.value, `${label}.value`),
      alreadyRerolled: strictBoolean(die.alreadyRerolled, `${label}.alreadyRerolled`)
    };
  });
  if (level < 15) add("level", `Savant is a level 15 feature; this Caster is level ${level}.`);
  if (!hasFeature) add("feature", "This Caster does not have the Savant feature.");
  if (!signatureEligible) add("known", "The chosen damage roll does not belong to the current Signature Art.");
  const above = dice.filter(die => die.value > 3).map(die => die.key);
  if (above.length) add("dieAboveThreshold", `Savant rerolls apply only to results of 3 or lower; selected keys above 3: ${above.join(", ")}.`);
  const rerolled = dice.filter(die => die.alreadyRerolled).map(die => die.key);
  if (rerollOnce && rerolled.length)
    add("dieAlreadyRerolled", `Each die may be rerolled only once under the current reading; already rerolled keys: ${rerolled.join(", ")}.`);
  return Object.freeze(warnings);
}
