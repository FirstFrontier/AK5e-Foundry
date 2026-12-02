/**
 * Tactician source rules — pure registries and calculations (C3:8650–8839).
 *
 * This module holds the canonical, validated output shapes the rest of the branch consumes:
 *  - TACTICIAN_TACTICS / TACTICIAN_STRATEGIES registries (read-only)
 *  - tacticianAcumenMax(actor)            → the single 2×PB (+3 Officer) maximum
 *  - tacticianPlanPreview(actor, data)    → { warnings, changes, plan } and no writes
 *  - tacticianMaximumDamage(terms, opts)  → §2.5 maximum-damage terms, typed, never a Roll
 *  - tacticianStrategyEffect(id, context) → the canonical effect/recipient descriptor
 *
 * Nothing here touches Foundry globals at import time, so the module is safe to import in a
 * pure node test.
 */

const TACTIC_CATALOGUE = [
  {
    id: "charge", name: "Charge", tier: "basic", cost: 3, minLevel: 1, reaction: true,
    action: "actionOrBonus", target: "point", allyRangeFeet: 10, countModel: "allies",
    movement: "speed", attack: "melee", oncePerTurn: true,
    summary: "Allies within 10 feet of a visible point may use one Reaction to move up to their Speed toward the nearest hostile and may make one melee weapon attack in reach; the single Reaction covers both.",
    source: "C3:8791–8792"
  },
  {
    id: "fallBack", name: "Fall Back", tier: "basic", cost: 1, minLevel: 1, reaction: true,
    action: "actionOrBonus", target: "ally", allyRangeFeet: null, countModel: "allies",
    movement: "twoTenFootMoves", attack: null, oncePerTurn: true,
    summary: "One ally may use a Reaction to move twice, 10 feet each, without provoking Opportunity Attacks, away from hostiles except when surrounded or when safety requires another direction.",
    source: "C3:8794–8795"
  },
  {
    id: "moveUp", name: "Move Up", tier: "basic", cost: 1, minLevel: 1, reaction: true,
    action: "actionOrBonus", target: "ally", allyRangeFeet: null, countModel: "allies",
    movement: "dash", attack: null, oncePerTurn: true,
    summary: "One ally may use a Reaction to take the Dash action; the owner performs the movement.",
    source: "C3:8797–8798"
  },
  {
    id: "pincerManoeuvre", name: "Pincer Manoeuvre", tier: "basic", cost: 2, minLevel: 1, reaction: true,
    action: "actionOrBonus", target: "ally", allyRangeFeet: null, countModel: "allies",
    movement: "speed", attack: "meleeAdvantage", oncePerTurn: true,
    summary: "An ally may use a Reaction to move up to their Speed toward the nearest hostile and make a melee weapon attack with advantage if another ally also reaches that hostile.",
    source: "C3:8800–8801"
  },
  {
    id: "switchRanks", name: "Switch Ranks", tier: "basic", cost: 2, minLevel: 1, reaction: false,
    action: "actionOrBonus", target: "ally", allyRangeFeet: 60, countModel: "modifier",
    movement: "swap", attack: null, oncePerTurn: true, linkedMoves: true,
    summary: "Up to your chosen INT or WIS modifier allies within 60 feet may swap places with a willing partner of positive Speed within 10 feet, provided both fit. No Opportunity Attacks; both movements are linked.",
    source: "C3:8805–8806"
  },
  {
    id: "toMySide", name: "To My Side", tier: "basic", cost: 2, minLevel: 1, reaction: true,
    action: "actionOrBonus", target: "ally", allyRangeFeet: 60, countModel: "modifier",
    movement: "speedEndsWithin15", attack: null, oncePerTurn: true,
    summary: "Up to your chosen INT or WIS modifier allies within 60 feet may use a Reaction to move up to their Speed, ending within 15 feet of you if able, or as near as possible.",
    source: "C3:8808–8809"
  },
  {
    id: "bringThemDown", name: "Bring Them Down", tier: "advanced", cost: 3, minLevel: 13, reaction: true,
    action: "actionOrBonus", target: "hostile", allyRangeFeet: 30, countModel: "modifier",
    movement: "speedToward", attack: null, oncePerTurn: true, save: { ability: "str", baseDC: 12, perAdditionalAlly: 3 },
    summary: "A visible hostile of Large size or smaller: up to your chosen INT or WIS modifier allies within 30 feet of it may use a Reaction to move up to their Speed toward it. If at least one is within 5 feet, the target makes a Strength save against DC 12 + 3 per additional ally within 5 feet; on a failure it is Prone and cannot stand until the end of its next turn.",
    source: "C3:8822–8830"
  },
  {
    id: "finishThem", name: "Finish Them", tier: "advanced", cost: 3, minLevel: 13, reaction: false,
    action: "actionOrBonus", target: "hostile", allyRangeFeet: 5, countModel: "single",
    movement: null, attack: "maximumDamage", oncePerTurn: true,
    summary: "An ally within 5 feet of a hostile that is Prone or has all Speeds of 0 may make a weapon attack, removing the specified ranged disadvantages. On a hit the attack deals maximum damage without rolling damage dice and ignores DR, using the final native damage terms including critical dice.",
    source: "C3:8832–8833"
  },
  {
    id: "focusFire", name: "Focus Fire", tier: "advanced", cost: 4, minLevel: 13, reaction: true,
    action: "actionOrBonus", target: "point", allyRangeFeet: 10, countModel: "allies",
    movement: null, attack: "rangedWeapon", oncePerTurn: true, settlement: "combined",
    summary: "Allies within 10 feet of a visible point or hostile may use a Reaction to make one ranged weapon attack. The owners roll; the results settle as ONE confirmed combined damage instance, never individual HP first.",
    source: "C3:8835–8836"
  },
  {
    id: "shieldWall", name: "Shield Wall", tier: "advanced", cost: 2, minLevel: 13, reaction: true,
    action: "actionOrBonus", target: "point", allyRangeFeet: 10, countModel: "allies",
    movement: null, attack: null, oncePerTurn: true, shieldWall: true,
    summary: "Allies with a Shield or the Defensive Fighting Style within 10 feet of a visible point may use a Reaction. OTHER creatures in the area gain AC +1 per contributor (+2 for a Heavy Shield) until the start of your next turn, and only while inside the area.",
    source: "C3:8838–8839"
  }
];

const STRATEGY_CATALOGUE = [
  {
    id: "chokePoint", name: "Choke Point", once: "lr",
    summary: "A hostile hit in the zone treats connected zones with the same Strategy as Difficult Terrain FOR THAT CREATURE until the start of its next turn — not for everyone.",
    effect: { type: "difficultTerrain", appliesTo: "creature", scope: "connectedSameStrategy", expiry: "targetTurnStart" },
    source: "C3:8726–8729"
  },
  {
    id: "elasticDefence", name: "Elastic Defence", once: "lr",
    summary: "An ally facing an area Dexterity save may use a Reaction to move up to half their Speed; if the movement leaves the affected area, the save automatically succeeds. The recipient chooses movement or save; nothing is rolled automatically.",
    effect: { type: "areaSaveEscape", appliesTo: "ally", choice: ["move", "save"], autoRoll: false },
    source: "C3:8730"
  },
  {
    id: "encirclement", name: "Encirclement", once: "lr",
    summary: "An allied attack against a hostile in the zone with two other allies reaching the target ignores DR (not Resistance); the benefit is attack-scoped.",
    effect: { type: "ignoreDR", appliesTo: "allyAttack", requires: { alliesReaching: 2 }, ignoresResistance: false, scope: "attack" },
    source: "C3:8731"
  },
  {
    id: "raid", name: "Raid", once: "lr",
    summary: "An ally who begins or enters the zone on their own turn gains Speed +10 feet through the end of their next turn; a melee hit against a target at most one size larger may knock it 10 feet with confirmed or relayed movement.",
    effect: { type: "speedBonus", amount: 10, duration: "throughEndOfNextTurn", knockback: { feet: 10, maxSizeDelta: 1, movement: "confirmed" } },
    source: "C3:8732"
  },
  {
    id: "rankFighting", name: "Rank Fighting", once: "lr",
    summary: "When a melee attack targets an ally, other allies may use an optional Reaction melee weapon attack if the attacker AND the attacked ally are within the responder's reach.",
    effect: { type: "reactionRetaliation", appliesTo: "otherAllies", requires: { attackerInReach: true, allyInReach: true }, optional: true },
    source: "C3:8733"
  },
  {
    id: "strengthInNumbers", name: "Strength in Numbers", once: "lr",
    summary: "A single-target Tactic gains one additional recipient. This does not blanket every Tactic.",
    effect: { type: "extraRecipient", appliesTo: "singleTargetTactic", amount: 1 },
    source: "C3:8734"
  },
  {
    id: "superiorFirepower", name: "Superior Firepower", once: "lr",
    summary: "An ally's ranged attack against a creature that has been attacked since the end of that ally's last turn has advantage; if it already had advantage, it adds +1d8 once per turn as an owner-clicked rider with persistent event proof.",
    effect: { type: "attackAdvantage", appliesTo: "allyRangedAttack", condition: "attackedSinceAllyLastTurnEnd", rider: { dice: "1d8", oncePerTurn: true, ownerClicked: true } },
    source: "C3:8735"
  }
];

const deepFreeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

export const TACTICIAN_TACTICS = deepFreeze(TACTIC_CATALOGUE.map(entry => ({ ...entry })));
export const TACTICIAN_STRATEGIES = deepFreeze(STRATEGY_CATALOGUE.map(entry => ({ ...entry })));
export const TACTICIAN_PLAN_SCOPES = Object.freeze(["creature", "location"]);
export const TACTICIAN_ACUMEN_POOL = "acumen";
export const TACTICIAN_OFFICER_BACKGROUND = "background-military-school-graduate";

const tacticIndex = new Map(TACTICIAN_TACTICS.map(entry => [entry.id, entry]));
const strategyIndex = new Map(TACTICIAN_STRATEGIES.map(entry => [entry.id, entry]));

export function tacticianTactic(id) {
  return typeof id === "string" && Object.hasOwn(Object.fromEntries([]), id) ? null : tacticIndex.get(id) ?? null;
}

export function tacticianStrategy(id) {
  return typeof id === "string" ? strategyIndex.get(id) ?? null : null;
}

/** The Officer background is a +3 bonus on the one Acumen maximum, never a second pool. */
export function tacticianOfficer(actor) {
  const items = Array.from(actor?.items?.values?.() ?? actor?.items ?? []);
  return items.some(item => item?.type === "background" && (
    item?.flags?.ak5e?.chapterThreeId === TACTICIAN_OFFICER_BACKGROUND
    || item?.flags?.ak5e?.rawSource?.id === TACTICIAN_OFFICER_BACKGROUND
    || /^Officer\b/i.test(String(item?.name ?? ""))
  ));
}

export function tacticianProficiencyBonus(actor) {
  const prof = Number(actor?.system?.attributes?.prof);
  if (Number.isFinite(prof) && prof > 0) return Math.floor(prof);
  const level = Number(actor?.system?.details?.level ?? actor?.system?.levels ?? 1);
  const safe = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 1;
  return 2 + Math.floor((safe - 1) / 4);
}

/** 2×PB, plus Officer's 3 — the single canonical Acumen maximum (C3:8691, C2:4678). */
export function tacticianAcumenMax(actor) {
  const base = 2 * tacticianProficiencyBonus(actor);
  return base + (tacticianOfficer(actor) ? 3 : 0);
}

/** A Plan capacity is the shared proficiency bonus. */
export function tacticianPlanCap(actor) {
  return tacticianProficiencyBonus(actor);
}

const plainObject = value => !!value && typeof value === "object" && !Array.isArray(value);
const cleanText = (value, max) => typeof value === "string" && value.trim() !== "" && value.trim().length <= max ? value.trim() : null;

/** The actor's canonical plan list, newest last. Reading never writes. */
export function tacticianPlans(actor) {
  const stored = actor?.flags?.ak5e?.vanguardUses?.data?.tactician?.plans;
  if (!Array.isArray(stored)) return [];
  return stored.filter(entry => plainObject(entry) && typeof entry.id === "string" && entry.id !== "").map(entry => ({
    id: entry.id, name: String(entry.name ?? ""), scope: entry.scope === "creature" ? "creature" : "location",
    subject: String(entry.subject ?? ""), details: Array.isArray(entry.details) ? [...entry.details] : [],
    familiarity: plainObject(entry.familiarity) ? { ...entry.familiarity } : { attested: false },
    createdAt: Number(entry.createdAt) || 0
  }));
}

/**
 * Pure Plan preview. Validates the payload and returns the canonical Plan plus the exact
 * changes an apply would make, or throws a technical error for malformed input. A full list
 * needs the owner's discard choice; that is a structural storage decision, not a gameplay
 * prerequisite, so it is refused instead of silently evicting a Plan.
 */
export function tacticianPlanPreview(actor, data) {
  if (!plainObject(data)) throw new Error("A Plan payload must be an object.");
  const name = cleanText(data.name, 80);
  if (!name) throw new Error("Give the Plan a name of 1–80 characters.");
  const scope = data.scope;
  if (!TACTICIAN_PLAN_SCOPES.includes(scope)) throw new Error("Choose whether the Plan concerns a creature or a location.");
  const subject = cleanText(data.subject, 200);
  if (!subject) throw new Error("Name the creature or location the Plan concerns.");
  const details = Array.isArray(data.details) ? data.details.map(entry => cleanText(entry, 200)) : [];
  if (details.some(entry => entry === null)) throw new Error("Each distinguishing feature must be 1–200 characters.");
  if (scope === "creature" && details.length < 2) throw new Error("A creature Plan needs two distinguishing features.");
  if (scope === "location" && details.length < 1) throw new Error("A location Plan needs its map or geography detail.");
  if (details.length > 4) throw new Error("Record at most four distinguishing details.");
  const familiarity = plainObject(data.familiarity) ? data.familiarity : { attested: data.familiarity === true };
  if (familiarity.attested !== true) throw new Error("Confirm your familiarity with the Plan's subject.");

  const plans = tacticianPlans(actor);
  const cap = tacticianPlanCap(actor);
  const warnings = [];
  const changes = [];
  let discard = null;
  if (plans.length >= cap) {
    const discardId = data.discardPlanId;
    if (typeof discardId !== "string" || discardId === "") throw new Error(`The Plan list is full (${cap}); choose the Plan to discard first.`);
    discard = plans.find(entry => entry.id === discardId) ?? null;
    if (!discard) throw new Error("The chosen Plan to discard is not in this character's Plan list.");
    changes.push({ type: "discardPlan", planId: discard.id, name: discard.name });
  }
  const plan = {
    name, scope, subject, details: [...details],
    familiarity: { attested: true, note: cleanText(familiarity.note, 200) ?? "" },
    createdAt: Number.isFinite(Number(data.createdAt)) ? Number(data.createdAt) : 0
  };
  changes.push({ type: "addPlan", plan });
  return { warnings, changes, plan, cap, remaining: Math.max(0, cap - plans.length + (discard ? 1 : 0) - 1) };
}

/**
 * §2.5 maximum damage. `terms` are the final native typed terms:
 *   { count, faces, type }  dice (count may already include native critical dice)
 *   { flat: n, type }       a flat modifier
 * Options: { critical:false, alreadyDoubled:false }. A native critical doubles eligible dice
 * once; a caller whose terms already carry native critical metadata passes alreadyDoubled:true.
 * Unsupported terms never produce a silent weapon-only number: supported is false and the
 * caller must offer a guided per-use maximum with the visible breakdown.
 */
export function tacticianMaximumDamage(terms, { critical = false, alreadyDoubled = false } = {}) {
  if (!Array.isArray(terms) || terms.length === 0) throw new Error("The attack has no damage terms to maximise.");
  const warnings = [];
  const parts = [];
  let supported = true;
  for (const term of terms) {
    if (!plainObject(term)) throw new Error("Each damage term must be an object.");
    const type = typeof term.type === "string" && term.type.length > 0 ? term.type : null;
    if (term.flat !== undefined) {
      const flat = Number(term.flat);
      if (!Number.isFinite(flat) || flat < 0 || !Number.isInteger(flat)) { supported = false; warnings.push({ id: "term", text: `The flat damage term ${String(term.flat)} is not a whole number of 0 or more.` }); continue; }
      parts.push({ type, dice: [], flat, max: flat });
      continue;
    }
    const count = Number(term.count), faces = Number(term.faces);
    if (!Number.isInteger(count) || count < 0 || !Number.isInteger(faces) || faces < 1 || faces > 1000) {
      supported = false;
      warnings.push({ id: "term", text: `The damage term ${String(term.count)}d${String(term.faces)} is not a supported linear NdS term.` });
      continue;
    }
    const doubled = critical && !alreadyDoubled;
    const effective = doubled ? count * 2 : count;
    parts.push({ type, dice: [{ count: effective, faces }], flat: null, max: effective * faces });
  }
  const typed = new Map();
  let total = 0;
  for (const part of parts) {
    total += part.max;
    const key = part.type ?? "untyped";
    typed.set(key, (typed.get(key) ?? 0) + part.max);
  }
  return {
    supported: supported && parts.length > 0, parts, total: supported && parts.length > 0 ? total : null,
    typedTotals: [...typed].map(([type, amount]) => ({ type, amount })),
    critical: critical === true, alreadyDoubled: alreadyDoubled === true,
    warnings
  };
}

/** Canonical Strategy effect descriptor consumed by the tactic/zone/recipient wiring. */
export function tacticianStrategyEffect(strategyId, context = {}) {
  const strategy = tacticianStrategy(strategyId);
  if (!strategy) throw new Error("Choose a registered Tactician Strategy.");
  if (!plainObject(context)) throw new Error("A Strategy effect context must be an object.");
  return {
    strategy: strategy.id, name: strategy.name, once: strategy.once, effect: { ...strategy.effect },
    zoneKey: typeof context.zoneKey === "string" ? context.zoneKey : null,
    zones: Array.isArray(context.zones) ? context.zones.filter(key => typeof key === "string") : [],
    inherited: context.inherited === true,
    source: strategy.source
  };
}
