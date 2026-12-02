/**
 * Mech-Accord Caster branch adapter (Ch.3 L554–668).
 *
 * `FEATURES` is derived only from this branch's printed chapter-three records. The durable drone/use
 * mechanics stay in caster-mech.mjs; this module owns the branch's public feature, drone-request and
 * cast-context entry points without duplicating that engine. Drone requests serialize once through the
 * engine's own `requestCasterDrone` queue. Other mutable uses follow the Core adapter's receipt model:
 * the shared per-Actor queue, a replayable intent and result, exact before-state and encounter-window
 * undo. Confirm before a use; never roll an attack, save, healing or feature die here.
 */
import { CHAPTER_THREE_CLASSES } from "./chapter-three-content.mjs";
import { casterBranch, casterLevel, casterState } from "./caster-rules.mjs";
import { casterEnabled, validateCasterContext } from "./caster-casting.mjs";
import { requestCasterDrone } from "./caster-mech.mjs";
import { need } from "./operation-kernel.mjs";
import { casterStateSerial, postCasterUseCard } from "./caster-primal-splash.mjs";
import { currentEpoch, isLocked } from "./play-undo.mjs";

/** Printed Mech-Accord feature ids, including the unlevelled equipment/proficiency exchange. */
export const FEATURES = Object.freeze(Object.fromEntries(CHAPTER_THREE_CLASSES
  .filter(entry => entry.kind === "subclass-feature" && entry.parentClass === "Caster" && entry.parentBranch === "Mech-Accord")
  .map(entry => [entry.id, Object.freeze({ id: entry.id, name: entry.name, level: entry.level, sourceHeading: entry.sourceHeading })])));
export const MECH_ACCORD_FEATURES = FEATURES;
export const MECH_ACCORD_MANUAL = Object.freeze([
  "Jury Rigging, drone commands, Wolfpack Doctrine and rebuilding follow WORKFLOW.md §3.2: warnings with Use anyway, Roll buttons, and undo from their cards. Drone Actors are created or linked by the GM's client on request.",
  "Arts Translocation, Cantrip Duplication and Death from Above are cast options: choose a linked, placed Arts Master and confirm any source warnings before the cast. Its attacks and dice are started only by the player.",
  "Residual Energy Recyclers uses the actual Arts Points expended on a levelled Art this Turn. If several such Arts need a stacking interpretation and no GM ruling exists, the latest applies until the player chooses a per-use reading."
]);

const plainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const stableId = (value, label) => {
  need(typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value), `${label} must be a stable non-empty ID.`);
  return value;
};
const sameIntent = (left, right) => {
  try { return JSON.stringify(left ?? null) === JSON.stringify(right ?? null); } catch { return false; }
};
const undoBase = (id, command, title) => ({ id, command, title, epoch: currentEpoch(), createdAt: Date.now(), status: "complete", targets: [] });
function addUndo(state, entry) {
  // Keep every receipt in the current encounter window, as the shared use engine does.
  const receipts = [...(state.undo ?? []).filter(existing => existing.id !== entry.id), entry];
  state.undo = [...receipts.filter(isLocked).slice(-60), ...receipts.filter(receipt => !isLocked(receipt))];
  return entry;
}
function mechActor(actor) {
  need(actor?.documentName === "Actor" && actor.isOwner, "Choose a Caster character you own.");
  need(casterBranch(actor) === "mech-accord", "This feature belongs to a Mech-Accord Caster.");
  need(casterEnabled(actor), "Complete Caster setup before using a Mech-Accord feature.");
  const level = casterLevel(actor);
  need(Number.isInteger(level) && level >= 1, "Complete Caster setup before using a Mech-Accord feature.");
  return { state: casterState(actor), level };
}

/** One receipt-backed branch-local mutation. An identical retry returns the stored result, not a second use. */
async function mechAccordOperation(actor, operation, command, intent, run) {
  return casterStateSerial(actor, async () => {
    const { state, level } = mechActor(actor);
    const previous = (state.operations ?? []).find(entry => entry.id === operation);
    if (previous) {
      need(previous.command === command, "A Mech-Accord operation ID cannot be reused for a different feature.");
      need(sameIntent(previous.intent, intent), "Retry with the same operation ID and exact choices.");
      if (previous.status === "complete" && previous.result !== undefined) return structuredClone(previous.result);
      need(false, "This Mech-Accord operation was recorded but never completed; review it with the GM.");
    }
    // The use-ID space is shared with cast and AP-spend receipts: a residual receipt must never shadow
    // a spend's undo path. Reject the ID before any state change so a collision writes nothing.
    const idTaken = list => Array.isArray(list) && list.some(entry => entry?.id === operation);
    need(!idTaken(state.undo) && !idTaken(state.casts) && !idTaken(state.spends),
      "That operation ID belongs to an existing Caster use; choose a new ID.");
    const result = await run(state, level);
    need(result !== undefined, "The Mech-Accord use produced no result.");
    state.operations = [...(state.operations ?? []).filter(entry => entry.id !== operation),
      { id: operation, command, intent: structuredClone(intent), status: "complete", epoch: currentEpoch(), createdAt: Date.now(), result: structuredClone(result) }];
    await actor.update({ "flags.ak5e.caster": state });
    return result;
  });
}

/** Create or link an Arts Master only through the existing Mech engine and its validated GM request path. */
export async function requestMechAccordDrone(actor, command, data = {}) {
  need(plainObject(data), "The Arts Master request options must be an object.");
  need(["create", "link"].includes(command), "Choose Create or Link.");
  // `requestCasterDrone` already acquires the shared queue exactly once; nesting here would wait on ourselves.
  return requestCasterDrone(actor, command, data);
}
export { requestMechAccordDrone as requestDrone };

/** Record a per-Turn Residual Energy reading without duplicating AP or re-rolling any Art. */
export async function chooseResidualReading(actor, data = {}, id = undefined) {
  const operation = id === undefined ? globalThis.foundry?.utils?.randomID?.() : stableId(id, "The operation ID");
  need(typeof operation === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(operation), "A stable operation ID is required.");
  need(plainObject(data), "The Residual Energy options must be an object.");
  need(data.confirmed === true, "Confirm this feature's source requirements before applying it.");
  need(["latest", "sum"].includes(data.reading), "Choose the latest Art or the sum.");
  const result = await mechAccordOperation(actor, operation, "residualReading", { reading: data.reading }, async state => {
    need(state.rulings?.residualStacking?.value === undefined, "The GM has recorded a ruling for Residual Energy Recyclers; it applies.");
    const residual = state.residual;
    need(residual?.active && residual.amounts?.length > 1, "There are not several levelled Arts this Turn to combine.");
    need(Array.isArray(residual.amounts) && residual.amounts.every(amount => Number.isSafeInteger(amount) && amount >= 0), "The recorded Arts Point expenditure is malformed.");
    need(Number.isSafeInteger(residual.amount) && residual.amount >= 0 &&
      [undefined, null, "latest", "sum"].includes(residual.choice) &&
      (residual.choiceOp == null || typeof residual.choiceOp === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(residual.choiceOp)),
      "The recorded Residual Energy reading is malformed.");
    const before = structuredClone({ ...residual, choiceOp: residual.choiceOp ?? null });
    const after = data.reading === "sum" ? residual.amounts.reduce((total, amount) => total + amount, 0) : residual.amounts.at(-1);
    need(Number.isSafeInteger(after) && after >= 0, "The Residual Energy total is malformed.");
    state.residual = { ...residual, amount: after, choice: data.reading, choiceOp: operation };
    const result = { amount: after, reading: data.reading, operationId: operation };
    addUndo(state, { ...undoBase(operation, "residualReading", "Residual Energy Recyclers"),
      reading: data.reading === "sum" ? "The AP of all those Arts added together" : "The latest Art’s AP only",
      summary: `Arts Master Originium Spark deals ${after} additional Force Damage until the end of this Turn.`, result,
      caster: { residual: { before, after: structuredClone(state.residual) } } });
    return result;
  });
  // Reuse the shared public card and its idempotent retry path, after the durable state write.
  const receipt = casterState(actor).undo?.find(entry => entry.id === operation);
  if (receipt?.status !== "undone") await postCasterUseCard(actor, operation);
  return result;
}

/** Undo only this adapter's Residual Energy receipt; engine receipts remain routed to their own handler. */
export async function undoMechAccordUse(actor, id) {
  const useId = stableId(id, "The use ID");
  return casterStateSerial(actor, async () => {
    const { state } = mechActor(actor);
    const receipt = (state.undo ?? []).find(entry => entry.id === useId);
    need(receipt?.command === "residualReading" && receipt.caster?.residual, "That Mech-Accord use is no longer recorded here.");
    need(receipt.status !== "undone", "That Mech-Accord use was already undone.");
    need(!isLocked(receipt) || globalThis.game?.user?.isGM === true, "This use is locked: its encounter window has ended.");
    const expected = receipt.caster.residual.after;
    need(state.residual?.choiceOp === useId && sameIntent(state.residual, expected),
      "The Residual Energy reading changed since this use; reconcile it instead of undoing it.");
    state.residual = structuredClone(receipt.caster.residual.before);
    receipt.status = "undone";
    await actor.update({ "flags.ak5e.caster": state });
    return { undone: useId };
  });
}

/** Validate the complete shared cast context, including Mech origins, costs, warnings and named readings. */
export function validateMechAccordContext(actor, item, input = {}) {
  mechActor(actor);
  need(plainObject(input), "The Mech-Accord cast options must be an object.");
  const owned = typeof item?.id === "string" ? actor.items?.get?.(item.id) : null;
  need(item?.type === "spell" && owned?.type === "spell" && item.parent?.uuid === actor.uuid &&
    typeof item.uuid === "string" && item.uuid === owned.uuid, "Choose a known Art owned by this Caster.");
  return validateCasterContext(actor, item, input);
}
export { validateMechAccordContext as validateMechContext };

/** Compatibility facade for the shared branch-command route. */
export async function mechAccordCommand(actor, command, data = {}, operationId = undefined) {
  if (command === "residualReading") return chooseResidualReading(actor, data, operationId);
  if (command === "undoUse") return undoMechAccordUse(actor, data?.useId);
  if (["create", "link"].includes(command)) return requestMechAccordDrone(actor, command, data);
  need(false, "That Mech-Accord command belongs to the shared drone/use engine.");
}

let registered = false;
/** Pure, idempotent registration seam; no World writes or lifecycle imports occur here. */
export function registerMechAccord() {
  registered = true;
  return Object.freeze({ registered, featureCount: Object.keys(FEATURES).length,
    features: Object.values(FEATURES).map(entry => entry.id), manual: [...MECH_ACCORD_MANUAL] });
}
export const mechAccordRegistered = () => registered;
