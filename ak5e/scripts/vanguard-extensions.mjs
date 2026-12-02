/** Read-only extension points for Vanguard branches. Registration is idempotent. */
const extensions = new Map();
const deliveries = new Map();
const inFlight = new Map();
const freezeData = value => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeData(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
};

/** Construct the shared, plain-data view without cloning the Actor document. */
export function vanguardExtensionContext(actor, { branchId = null, level = 1, profile = {}, choices = {}, purpose, ...extra } = {}) {
  const merged = freezeData(structuredClone(choices ?? {}));
  const { classItem: _classItem, branchItem: _branchItem, ...plainProfile } = profile ?? {};
  const readOnlyExtra = Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, freezeData(structuredClone(value))]));
  return { actor, actorUuid: actor?.uuid, branchId, level, profile: freezeData(structuredClone(plainProfile)),
    choices: merged, branchChoices: merged.branches?.[branchId] ?? Object.freeze({}), purpose, ...readOnlyExtra };
}

export function registerVanguardExtension(branchId, hooks) {
  if (!extensions.has(branchId)) extensions.set(branchId, hooks);
}

export function vanguardProgressionContributions(context) {
  return [...extensions.values()].flatMap(hooks => {
    const contribution = hooks?.progressionContribution?.(context);
    return contribution == null ? [] : [contribution];
  });
}

export function vanguardOwnerControls(context) {
  return [...extensions.values()].flatMap(hooks => hooks?.ownerControls?.(context) ?? []);
}

export function vanguardSkillSlots(context) {
  return [...extensions.values()].flatMap(hooks => hooks?.skillSlots?.(context) ?? []);
}

/**
 * Extra individual attacks that registered extensions add to the base Attack Action (for example Skill Haste).
 * A branch supplies `attackActionBonus(context)` in its hooks; the sum of the finite, non-negative whole numbers
 * returned is added to the base count. No extension, a throwing extension or a malformed value contributes 0.
 * `context` takes the same fields as `vanguardExtensionContext` (branchId, level, profile, choices, ...).
 */
export function vanguardAttackActionBonus(actor, context = {}) {
  const shared = vanguardExtensionContext(actor, { purpose: "attackAction", ...context });
  let total = 0;
  for (const hooks of extensions.values()) {
    if (typeof hooks?.attackActionBonus !== "function") continue;
    try {
      const value = Number(hooks.attackActionBonus(shared));
      if (Number.isFinite(value) && value > 0) total += Math.floor(value);
    } catch (error) { console.error("AK5e | Vanguard attack action bonus", error); }
  }
  return total;
}

/* ------------------------------------------------------------ Tip of the Spear grant sources */
const tipGrantSources = new Map();
/**
 * Register a Tip of the Spear grant source: a branch Feature or Skill that lets its owner use Tip of the Spear
 * (for example Pioneer's threshold or Tactical Burst, Charger's Mark, Leading Lance, Devastating Blow).
 * `validator(actor, sourceEventId, grantIndex)` returns `true`, `false` or `{ ok, reason }`, synchronously. It states
 * whether that grant really exists and is still available; it never judges range or prerequisites (those only warn).
 * An accepting object result may additionally carry the enumerated capability fields `targetUuid`, `rangeMode`,
 * `repeatPolicy`, `parentUseId` and `operatorSources`; checkVanguardTipGrant validates and copies only those.
 * Registration is idempotent: the first validator registered for a kind stays in force.
 */
export function registerVanguardTipGrantSource(kind, validator) {
  if (typeof kind !== "string" || !kind.trim()) throw new Error("A Tip grant source needs a non-empty kind.");
  if (typeof validator !== "function") throw new Error("A Tip grant source needs a validator function.");
  if (!tipGrantSources.has(kind)) tipGrantSources.set(kind, validator);
  return tipGrantSources.get(kind) === validator;
}
export function getVanguardTipGrantSource(kind) {
  return typeof kind === "string" ? tipGrantSources.get(kind) ?? null : null;
}
export function vanguardTipGrantSourceKinds() {
  return [...tipGrantSources.keys()];
}
const TIP_PROTOTYPE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const TIP_RANGE_MODES = new Set(["base", "ignore"]);
const TIP_REPEAT_POLICIES = new Set(["normal", "lastStand"]);
const tipGrantReason = reason => ({ ok: false, reason });
const hasTipPrototypePath = (value, seen = new WeakSet()) => {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (TIP_PROTOTYPE_KEYS.has(key)) return true;
    if (hasTipPrototypePath(value[key], seen)) return true;
  }
  return false;
};
const tipOperatorLedger = actor => actor?.getFlag?.("ak5e", "operatorSkills") ?? actor?.flags?.ak5e?.operatorSkills ?? null;
/** Resolve an Actor synchronously (the checker must not await): the test/Foundry UUID registry first, then game.actors. */
function tipGrantActor(uuid) {
  try {
    const direct = globalThis.fromUuidSync?.(uuid);
    if (direct) return direct;
  } catch { /* a malformed UUID is simply unresolved */ }
  const id = uuid.split(".").at(-1);
  const actors = globalThis.game?.actors;
  return actors?.get?.(id) ?? actors?.contents?.find?.(entry => entry.uuid === uuid) ?? null;
}
function checkedTipGrantSources(value) {
  if (!Array.isArray(value)) return tipGrantReason("A Tip of the Spear grant's operatorSources must be an array of { actorUuid, activationId } entries.");
  const sources = [], seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return tipGrantReason("Each Tip of the Spear operator source must be an { actorUuid, activationId } object.");
    const actorUuid = entry.actorUuid, activationId = entry.activationId;
    if (typeof actorUuid !== "string" || !actorUuid || typeof activationId !== "string" || !activationId)
      return tipGrantReason("Each Tip of the Spear operator source needs a non-empty actor UUID and activation ID.");
    const sourceActor = tipGrantActor(actorUuid);
    if (!sourceActor) return tipGrantReason(`The Tip of the Spear operator source actor ${actorUuid} could not be found.`);
    const events = tipOperatorLedger(sourceActor)?.operatorEvents;
    const committed = Array.isArray(events) && events.some(event => event?.id === `${activationId}:activation`
      && event.activationId === activationId && event.kind === "activation" && event.committed === true);
    if (!committed) return tipGrantReason(`The Tip of the Spear operator source ${activationId} is not a committed Operator Skill activation for ${sourceActor.name ?? actorUuid}.`);
    const key = `${actorUuid}\u0000${activationId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ actorUuid, activationId });
  }
  return { ok: true, sources };
}
/**
 * Copy only the enumerated capability fields from an accepting validator result. Unknown fields are discarded; malformed
 * or unresolved values reject the claim. Dependency references are re-derived here, never trusted from the caller.
 */
function tipGrantFields(result, actor) {
  const checked = { ok: true }, has = key => Object.hasOwn(result, key);
  if (has("targetUuid") && result.targetUuid !== undefined) {
    if (typeof result.targetUuid !== "string" || !result.targetUuid)
      return tipGrantReason("A Tip of the Spear grant's targetUuid must be a non-empty string.");
    checked.targetUuid = result.targetUuid;
  }
  if (has("rangeMode") && result.rangeMode !== undefined) {
    if (!TIP_RANGE_MODES.has(result.rangeMode)) return tipGrantReason("A Tip of the Spear grant's rangeMode must be base or ignore.");
    checked.rangeMode = result.rangeMode;
  }
  if (has("repeatPolicy") && result.repeatPolicy !== undefined) {
    if (!TIP_REPEAT_POLICIES.has(result.repeatPolicy)) return tipGrantReason("A Tip of the Spear grant's repeatPolicy must be normal or lastStand.");
    checked.repeatPolicy = result.repeatPolicy;
  }
  if (has("parentUseId") && result.parentUseId !== undefined) {
    const parentUseId = result.parentUseId;
    if (typeof parentUseId !== "string" || !parentUseId.trim())
      return tipGrantReason("A Tip of the Spear grant's parentUseId must be a non-empty string.");
    const ledger = actor?.flags?.ak5e?.vanguardUses?.undo;
    const parent = Array.isArray(ledger) ? ledger.find(entry => entry?.id === parentUseId) : null;
    if (!parent || parent.status === "undone")
      return tipGrantReason(`The Tip of the Spear parent use ${parentUseId} is not an active same-actor receipt.`);
    checked.parentUseId = parentUseId;
  }
  if (has("operatorSources") && result.operatorSources !== undefined) {
    const sources = checkedTipGrantSources(result.operatorSources);
    if (!sources.ok) return sources;
    checked.operatorSources = sources.sources;
  }
  return checked;
}
/** Run a grant validator; returns `{ ok, reason }` or the enumerated validated capability fields. A missing kind, a
 * throw, a non-synchronous answer or a prototype-path key in the result is not ok. */
export function checkVanguardTipGrant(kind, actor, sourceEventId, grantIndex) {
  const validator = getVanguardTipGrantSource(kind);
  if (!validator) return { ok: false, reason: `Tip of the Spear grant source "${kind}" is not registered.` };
  let result;
  try { result = validator(actor, sourceEventId, grantIndex); }
  catch (error) { return { ok: false, reason: error?.message || "The Tip grant could not be validated." }; }
  if (result === true) return { ok: true };
  if (!result || typeof result !== "object" || typeof result.then === "function") {
    return tipGrantReason(`That ${kind} Tip of the Spear grant did not return a usable answer.`);
  }
  if (result.ok !== true) {
    const reason = typeof result.reason === "string" ? result.reason : "";
    return tipGrantReason(reason || `That ${kind} Tip of the Spear grant is not available.`);
  }
  try {
    if (hasTipPrototypePath(result))
      return tipGrantReason("The Tip of the Spear grant returned a prototype-path key; it cannot be trusted.");
    return tipGrantFields(result, actor);
  } catch {
    return tipGrantReason("The Tip of the Spear grant could not be validated safely.");
  }
}

export function notifyVanguardOperatorCommit(event) {
  // Preserve the notification identity while protecting its committed receipt.
  // Producers supply a snapshot rather than the live Actor's ledger object.
  freezeData(event.event);
  const jobs = [];
  for (const [branchId, hooks] of extensions) {
    if (!hooks?.onOperatorCommit) continue;
    const key = event?.actorUuid && event?.event?.id ? `${branchId}\0${event.actorUuid}\0${event.event.id}\0${event.state}` : null;
    if (key && deliveries.has(key)) continue;
    if (key && inFlight.has(key)) { jobs.push(inFlight.get(key)); continue; }
    let resolveJob;
    const job = new Promise(resolve => { resolveJob = resolve; });
    if (key) inFlight.set(key, job);
    jobs.push(job);
    const settle = (succeeded, error) => {
      if (!succeeded) console.error("AK5e | Vanguard extension notification", error);
      else if (key) deliveries.set(key, true);
      if (key) inFlight.delete(key);
      resolveJob();
    };
    try { Promise.resolve(hooks.onOperatorCommit(event)).then(() => settle(true), error => settle(false, error)); }
    catch (error) { settle(false, error); }
  }
  return Promise.all(jobs);
}
