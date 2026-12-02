/**
 * Adversarial (black-box) probes for the Mech-Accord Caster adapter.
 *
 * Expectations come from WORKFLOW.md §3.2 (confirm, warnings not blocks, exact undo inside the
 * encounter window, no auto-rolls, GM-only rulings) and the frozen suite's contract: Residual
 * Energy is a per-use reading over the *recorded* AP amounts, one replayable operation per ID,
 * and undo restores the exact before-state. Every probe drives the public entry points only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chooseResidualReading, undoMechAccordUse, validateMechAccordContext,
  requestMechAccordDrone, mechAccordCommand } from "../scripts/caster-mech-accord.mjs";
import { casterCommand } from "../scripts/caster-features.mjs";
import { setupFoundryGlobals, createTestActor, createTestItem, teardownFoundryGlobals } from "./base-classes-fixture.mjs";

function environment({ level = 10, branch = "mech-accord", owner = true, enabled = true } = {}) {
  setupFoundryGlobals({ user: { id: "owner", isGM: false, targets: new Set() }, activeGM: null });
  const actor = createTestActor({ id: `mech-adv-${Math.random().toString(36).slice(2, 9)}`, class: "caster", branch, level,
    flags: { ak5e: {
      casting: { enabled: true, ability: "int", recovery: "long" },
      artsPoints: { maximum: 17, value: 12, maximumArtLevel: 5 },
      caster: { version: 1, enabled, choices: {}, pools: [], operations: [], casts: [], spends: [], rulings: {}, uses: {}, turn: {}, drones: [] }
    } },
    system: { abilities: { int: { value: 16, mod: 3 } }, attributes: { prof: 4, hp: { value: 20, max: 20, temp: 0 } } }
  });
  actor.isOwner = owner;
  const art = createTestItem({ id: "adv-art", type: "spell", name: "Adversarial Art", parent: actor,
    flags: { ak5e: { art: { enabled: true } } }, system: { level: 0, activities: [] } }, actor);
  actor.items.set(art.id, art);
  return { actor, art };
}
const residual = (actor, amounts, amount, choice = null) => {
  actor.flags.ak5e.caster.residual = { active: true, turn: "Combat.adv:1:creator", amounts, amount, choice };
  return actor.flags.ak5e.caster.residual;
};
const state = actor => actor.flags.ak5e.caster;

test("A01 forged residual fields cannot inflate the applied amount, and undo restores the exact forged before-state", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 999, "latest"); // Top-level amount/choice disagree with the recorded amounts.
  const ap = actor.flags.ak5e.artsPoints.value;
  const result = await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-forged");
  assert.equal(result.amount, 5, "the sum is recomputed from the recorded amounts, never from the forged amount");
  assert.equal(state(actor).residual.amount, 5);
  assert.equal(state(actor).residual.choice, "sum");
  assert.equal(state(actor).residual.choiceOp, "adv-forged");
  assert.deepEqual(state(actor).residual.amounts, [2, 3]);
  assert.equal(actor.flags.ak5e.artsPoints.value, ap, "Residual Energy changes no AP and rolls no dice");
  await undoMechAccordUse(actor, "adv-forged");
  assert.equal(state(actor).residual.amount, 999, "undo restores the exact prior (even inconsistent) amount");
  assert.equal(state(actor).residual.choice, "latest");
  assert.equal(state(actor).residual.choiceOp, null);
  assert.deepEqual(state(actor).residual.amounts, [2, 3]);
});

test("A02 malformed reading values are rejected before any write", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 3);
  const writes = actor.writes.length;
  for (const reading of ["Sum", "sum ", "latest-ish", 5, true, null, {}, [], new String("sum"), "__proto__", "constructor"]) {
    await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading }, `adv-enum-${Array.isArray(reading) ? "arr" : typeof reading}-${Math.random().toString(36).slice(2, 7)}`),
      /Choose the latest Art or the sum/);
  }
  // Forged reading bookkeeping in the recorded ledger is malformed too, not silently accepted.
  for (const mutate of [
    next => { next.choice = "average"; },
    next => { next.choiceOp = {}; },
    next => { next.choiceOp = "bad op!"; }
  ]) {
    residual(actor, [2, 3], 3);
    mutate(state(actor).residual);
    await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "sum" }, `adv-ledger-${Math.random().toString(36).slice(2, 8)}`),
      /recorded Residual Energy reading is malformed/);
  }
  assert.equal(actor.writes.length, writes);
  assert.equal(state(actor).operations.length, 0);
  assert.equal(state(actor).undo, undefined);
});

test("A03 an operation ID cannot collide with, or overwrite, an existing receipt or another feature's operation", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 3);
  // A receipt already owns this ID (from any Caster feature).
  state(actor).undo = [{ id: "adv-taken", command: "juryRig", status: "complete" }];
  const takenWrites = actor.writes.length;
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-taken"),
    /operation ID belongs to an existing Caster use/);
  assert.equal(actor.writes.length, takenWrites);
  assert.equal(state(actor).operations.length, 0);
  assert.equal(state(actor).residual.amount, 3);
  // A durable operation recorded for a different feature.
  state(actor).operations = [{ id: "adv-other", command: "juryRig", intent: {}, status: "complete", result: {} }];
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-other"),
    /cannot be reused for a different feature/);
  assert.equal(actor.writes.length, takenWrites);
  assert.equal(state(actor).residual.amount, 3);
  // Same feature, same ID, changed choices: a retry that is not exact.
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-exact");
  const afterFirst = structuredClone(state(actor).residual);
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "latest" }, "adv-exact"),
    /Retry with the same operation ID and exact choices/);
  assert.deepEqual(state(actor).residual, afterFirst, "a rejected retry does not reapply or overwrite the reading");
  assert.equal(state(actor).operations.length, 2);
  // An operation ID whose operation record was lost but whose receipt remains is not silently re-created.
  state(actor).operations = state(actor).operations.filter(entry => entry.id !== "adv-exact");
  const beforeLost = actor.writes.length;
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-exact"),
    /operation ID belongs to an existing Caster use/);
  assert.equal(actor.writes.length, beforeLost);
  assert.deepEqual(state(actor).residual, afterFirst);
  // Another owned, configured Mech-Accord Caster cannot undo this actor's receipt by ID.
  const other = createTestActor({ id: "adv-other-caster", class: "caster", branch: "mech-accord", level: 10,
    flags: { ak5e: { casting: { enabled: true }, artsPoints: { maximum: 17, value: 12, maximumArtLevel: 5 },
      caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [], rulings: {}, uses: {}, turn: {}, drones: [] } } } });
  await assert.rejects(undoMechAccordUse(other, "adv-exact"), /no longer recorded here/);
  assert.deepEqual(state(actor).residual, afterFirst, "a foreign actor's undo attempt changes nothing");
});

test("A04 nested readings undo in order only; out-of-order undo is refused without touching the later reading", async () => {
  const { actor } = environment();
  residual(actor, [2, 3, 5], 5);
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-nested-sum");
  assert.equal(state(actor).residual.amount, 10);
  await chooseResidualReading(actor, { confirmed: true, reading: "latest" }, "adv-nested-latest");
  assert.equal(state(actor).residual.amount, 5);
  assert.equal(state(actor).residual.choice, "latest");
  assert.equal(state(actor).residual.choiceOp, "adv-nested-latest");
  // The first reading is no longer the current one: its undo must refuse, not rewind past the second.
  const before = structuredClone(state(actor).residual);
  await assert.rejects(undoMechAccordUse(actor, "adv-nested-sum"), /changed since this use/);
  assert.deepEqual(state(actor).residual, before);
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-nested-sum").status, "complete");
  // Undo the later use: the first reading's after-state is restored exactly.
  await undoMechAccordUse(actor, "adv-nested-latest");
  assert.equal(state(actor).residual.amount, 10);
  assert.equal(state(actor).residual.choice, "sum");
  assert.equal(state(actor).residual.choiceOp, "adv-nested-sum");
  // Now the earlier use can be undone back to the pre-use state.
  await undoMechAccordUse(actor, "adv-nested-sum");
  assert.equal(state(actor).residual.amount, 5);
  assert.equal(state(actor).residual.choice, null);
  assert.equal(state(actor).residual.choiceOp, null);
  assert.deepEqual(state(actor).residual.amounts, [2, 3, 5]);
});

test("A05 any later change to the reading blocks undo; restoring it exactly re-enables undo", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 3);
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-changed");
  const after = structuredClone(state(actor).residual);
  for (const mutate of [
    next => { next.amounts = [2, 3, 4]; },
    next => { next.amount = 99; },
    next => { next.choice = "latest"; },
    next => { next.choiceOp = "another-operation"; },
    next => { next.active = false; }
  ]) {
    actor.flags.ak5e.caster.residual = structuredClone(after);
    mutate(actor.flags.ak5e.caster.residual);
    const changed = structuredClone(actor.flags.ak5e.caster.residual);
    await assert.rejects(undoMechAccordUse(actor, "adv-changed"), /changed since this use/);
    assert.deepEqual(actor.flags.ak5e.caster.residual, changed, "the later reading is never overwritten by a refused undo");
    assert.equal(state(actor).undo.find(entry => entry.id === "adv-changed").status, "complete");
  }
  actor.flags.ak5e.caster.residual = structuredClone(after);
  await undoMechAccordUse(actor, "adv-changed");
  assert.equal(state(actor).residual.amount, 3);
  assert.equal(state(actor).residual.choice, null);
  assert.deepEqual(state(actor).residual.amounts, [2, 3]);
});

test("A06 only this Caster's own registered spell Art is accepted; foreign or forged Art documents are refused", async () => {
  const { actor, art } = environment();
  const positive = validateMechAccordContext(actor, art, {});
  assert.equal(typeof positive, "object", "positive control: the Caster's own Art validates");
  const foreignParent = createTestActor({ id: "adv-foreign-owner", class: "caster", branch: "mech-accord", level: 10 });
  const foreign = createTestItem({ id: "adv-art", type: "spell", parent: foreignParent,
    flags: { ak5e: { art: { enabled: true } } }, system: { level: 3, activities: [] } }, foreignParent);
  await assert.rejects(async () => validateMechAccordContext(actor, foreign, {}), /known Art owned by this Caster/);
  const forgedUuid = { ...art, uuid: "Actor.elsewhere.Item.adv-art", parent: { uuid: "Actor.elsewhere" } };
  await assert.rejects(async () => validateMechAccordContext(actor, forgedUuid, {}), /known Art owned by this Caster/);
  const missing = { ...art, id: "adv-not-in-items" };
  await assert.rejects(async () => validateMechAccordContext(actor, missing, {}), /known Art owned by this Caster/);
  await assert.rejects(async () => validateMechAccordContext(actor, null, {}), /known Art owned by this Caster/);
  await assert.rejects(async () => validateMechAccordContext(actor, art, []), /cast options must be an object/);
  assert.equal(actor.writes.length, 0, "validation is pure and writes nothing");
});

test("A07 disabled setup and an unowned Actor are refused by every entry point without writes", async () => {
  const disabled = environment({ enabled: false });
  const disabledWrites = disabled.actor.writes.length;
  residual(disabled.actor, [2, 3], 3);
  await assert.rejects(chooseResidualReading(disabled.actor, { confirmed: true, reading: "sum" }, "adv-disabled"),
    /Complete Caster setup/);
  await assert.rejects(async () => validateMechAccordContext(disabled.actor, disabled.art, {}), /Complete Caster setup/);
  await assert.rejects(requestMechAccordDrone(disabled.actor, "create", { confirmed: true, operationId: "adv-drone" }),
    /configured Mech-Accord Caster/);
  await assert.rejects(undoMechAccordUse(disabled.actor, "adv-disabled"), /Complete Caster setup/);
  assert.equal(disabled.actor.writes.length, disabledWrites);
  assert.equal(disabled.actor.flags.ak5e.artsPoints.value, 12);

  const unowned = environment({ owner: false });
  residual(unowned.actor, [2, 3], 3);
  const unownedWrites = unowned.actor.writes.length;
  await assert.rejects(chooseResidualReading(unowned.actor, { confirmed: true, reading: "sum" }, "adv-unowned"), /own/);
  await assert.rejects(async () => validateMechAccordContext(unowned.actor, unowned.art, {}), /own/);
  await assert.rejects(requestMechAccordDrone(unowned.actor, "create", { confirmed: true, operationId: "adv-drone-2" }),
    /Choose an owned/);
  await assert.rejects(undoMechAccordUse(unowned.actor, "adv-unowned"), /own/);
  assert.equal(unowned.actor.writes.length, unownedWrites);
  assert.equal(unowned.actor.flags.ak5e.caster.operations.length, 0);
  assert.equal(unowned.actor.flags.ak5e.caster.undo, undefined);

  // Ownership revoked after a real use: the existing receipt still cannot be undone by a non-owner.
  const revoked = environment();
  residual(revoked.actor, [2, 3], 3);
  await chooseResidualReading(revoked.actor, { confirmed: true, reading: "sum" }, "adv-revoked");
  revoked.actor.isOwner = false;
  const revokedWrites = revoked.actor.writes.length;
  await assert.rejects(undoMechAccordUse(revoked.actor, "adv-revoked"), /own/);
  assert.equal(revoked.actor.writes.length, revokedWrites);
  assert.equal(state(revoked.actor).undo.find(entry => entry.id === "adv-revoked").status, "complete");
  assert.equal(state(revoked.actor).residual.amount, 5);
});

test("A08 useRoll/debilitateRoll with a Residual Energy useId must not undo, complete or reapply it", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 3);
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-roll");
  const afterUse = structuredClone(state(actor).residual);
  const writes = actor.writes.length, messages = game.messages.length;
  for (const command of ["useRoll", "debilitateRoll"]) {
    await assert.rejects(casterCommand(actor, command, { useId: "adv-roll" }, `adv-${command}`),
      /waiting for its roll/);
  }
  assert.deepEqual(state(actor).residual, afterUse, "the reading is untouched by a roll request");
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-roll").status, "complete", "the use is not marked undone");
  assert.equal(state(actor).undo.filter(entry => entry.id === "adv-roll").length, 1);
  assert.equal(actor.writes.length, writes);
  assert.equal(game.messages.length, messages);
  // The genuine undo route still works afterwards, so the refused rolls corrupted nothing.
  const undone = await casterCommand(actor, "undoUse", { useId: "adv-roll" }, "adv-roll-undo");
  assert.equal(undone.undone, "adv-roll");
  assert.equal(state(actor).residual.amount, 3);
});

test("A09 residualReading routes to the adapter (not the generic engine) and replays without duplicate writes or cards", async () => {
  const { actor } = environment();
  // A string amount would pass the generic engine's arithmetic ("2" + "3") and corrupt the total;
  // the adapter must reject it as malformed, proving the command never reaches the generic plan.
  residual(actor, [2, "3"], 3);
  const badWrites = actor.writes.length;
  await assert.rejects(casterCommand(actor, "residualReading", { confirmed: true, reading: "sum" }, "adv-route-bad"),
    /expenditure is malformed/);
  assert.equal(actor.writes.length, badWrites);
  assert.equal(state(actor).undo, undefined, "no receipt for a refused reading");

  residual(actor, [2, 3], 3);
  const result = await casterCommand(actor, "residualReading", { confirmed: true, reading: "sum" }, "adv-route-ok");
  assert.equal(result.amount, 5);
  const operation = state(actor).operations.find(entry => entry.id === "adv-route-ok");
  assert.ok(operation, "the adapter records a replayable operation (the generic engine never writes operations)");
  assert.equal(operation.command, "residualReading");
  assert.deepEqual(operation.intent, { reading: "sum" });
  const receipt = state(actor).undo.find(entry => entry.id === "adv-route-ok");
  assert.equal(receipt.command, "residualReading");
  assert.equal(receipt.caster.residual.before.amount, 3, "the adapter owns the exact before-state");
  assert.equal(receipt.caster.residual.after.amount, 5);
  const writes = actor.writes.length, messages = game.messages.length;
  const replay = await mechAccordCommand(actor, "residualReading", { confirmed: true, reading: "sum" }, "adv-route-ok");
  assert.deepEqual(replay, result);
  assert.equal(actor.writes.length, writes, "an identical retry never applies a second use");
  assert.equal(game.messages.length, messages, "an identical retry never posts a second card");
  assert.equal(state(actor).operations.filter(entry => entry.id === "adv-route-ok").length, 1);
  assert.equal(state(actor).undo.filter(entry => entry.id === "adv-route-ok").length, 1);

  await mechAccordCommand(actor, "undoUse", { useId: "adv-route-ok" });
  assert.equal(state(actor).residual.amount, 3);
  const afterUndoWrites = actor.writes.length, afterUndoMessages = game.messages.length;
  // Observed (reported as a LOW observation, not asserted as a failure): the adapter returns its
  // stored result for the undone ID. It must not reapply, re-post or resurrect the reading.
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-route-ok");
  assert.equal(state(actor).residual.amount, 3, "a replay after undo does not resurrect the reading");
  assert.equal(state(actor).residual.choice, null);
  assert.equal(actor.writes.length, afterUndoWrites);
  assert.equal(game.messages.length, afterUndoMessages);
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-route-ok").status, "undone");
});

test("A10 encounter-window lock refuses a non-GM undo but still lets the GM undo and restore the prior state", async () => {
  const { actor } = environment();
  residual(actor, [2, 3], 3);
  await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-locked");
  assert.equal(state(actor).residual.amount, 5);
  game.settings.set("ak5e", "encounterEpoch", 1); // A combat started: every earlier receipt is locked.
  const lockedWrites = actor.writes.length;
  await assert.rejects(casterCommand(actor, "undoUse", { useId: "adv-locked" }, "adv-locked-player-undo"),
    /locked: its encounter window has ended/);
  assert.equal(state(actor).residual.amount, 5, "a refused locked undo changes nothing");
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-locked").status, "complete");
  assert.equal(actor.writes.length, lockedWrites);
  // The GM can still undo a locked receipt and restore the exact prior reading.
  game.user = game.users.get("gm");
  const undone = await casterCommand(actor, "undoUse", { useId: "adv-locked" }, "adv-locked-gm-undo");
  assert.equal(undone.undone, "adv-locked");
  assert.equal(state(actor).residual.amount, 3);
  assert.equal(state(actor).residual.choice, null);
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-locked").status, "undone");
  // A receipt with no recorded epoch is locked too: a missing window can never leave it undoable.
  game.user = game.users.get("player");
  await chooseResidualReading(actor, { confirmed: true, reading: "latest" }, "adv-noepoch");
  delete state(actor).undo.find(entry => entry.id === "adv-noepoch").epoch;
  const noEpochWrites = actor.writes.length;
  await assert.rejects(casterCommand(actor, "undoUse", { useId: "adv-noepoch" }, "adv-noepoch-undo"),
    /locked: its encounter window has ended/);
  assert.equal(actor.writes.length, noEpochWrites);
  assert.equal(state(actor).undo.find(entry => entry.id === "adv-noepoch").status, "complete");
});

test("A11 an operation ID already recorded by this Caster's cast or AP spend is not reused (shared use-ID space)", async () => {
  const { actor } = environment();
  // A level-10 cast leaves a cast record and an AP spend under the same receipt ID. Undoing that bare
  // spend is a supported command path (it restores the AP when no Residual receipt shares the ID).
  state(actor).casts = [{ id: "adv-cast", itemId: "adv-art", level: 3, activation: "action", completed: true, turn: "Combat.adv:1:creator" }];
  state(actor).spends = [{ id: "adv-cast", amount: 2, reason: "Art cast", turn: "Combat.adv:1:creator", before: 12, after: 10 }];
  actor.flags.ak5e.artsPoints.value = 10;
  residual(actor, [2, 3], 3);
  const writes = actor.writes.length;
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "adv-cast"),
    /operation ID belongs to an existing Caster use/,
    "a cast/AP-spend receipt ID must not be reused as a Residual Energy operation ID");
  assert.equal(actor.writes.length, writes);
  assert.equal(state(actor).residual.amount, 3);
  assert.equal(state(actor).operations.length, 0);
  assert.equal(state(actor).undo, undefined);
});

test.after(() => teardownFoundryGlobals());
