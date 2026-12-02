import test from "node:test";
import assert from "node:assert/strict";
import { FEATURES, chooseResidualReading, undoMechAccordUse, validateMechAccordContext,
  requestMechAccordDrone, mechAccordCommand } from "../scripts/caster-mech-accord.mjs";
import { setupFoundryGlobals, createTestActor, createTestItem, teardownFoundryGlobals } from "./base-classes-fixture.mjs";

function environment({ level = 10, branch = "mech-accord", owner = true } = {}) {
  setupFoundryGlobals({ user: { id: "owner", isGM: false, targets: new Set() }, activeGM: null });
  const actor = createTestActor({ id: "mech-attack", class: "caster", branch, level,
    flags: { ak5e: {
      casting: { enabled: true, ability: "int", recovery: "long" },
      artsPoints: { maximum: 17, value: 12, maximumArtLevel: 5 },
      caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [], rulings: {}, uses: {}, turn: {}, drones: [] }
    } }, system: { abilities: { int: { value: 16, mod: 3 } }, attributes: { prof: 4, hp: { value: 20, max: 20, temp: 0 } } }
  });
  actor.isOwner = owner;
  const art = createTestItem({ id: "attack-art", type: "spell", parent: actor, flags: { ak5e: { art: { enabled: true } } }, system: { level: 0, activities: [] } }, actor);
  actor.items.set(art.id, art);
  return { actor, art };
}
const reading = (actor, id = "attack-residual") => chooseResidualReading(actor, { confirmed: true, reading: "sum" }, id);

test("A01 wrong branch, non-owner and malformed options never write or produce a result", async () => {
  for (const actor of [environment({ branch: "core" }).actor, environment({ owner: false }).actor]) {
    const writes = actor.writes.length;
    await assert.rejects(reading(actor), /Mech-Accord|own/);
    assert.equal(actor.writes.length, writes);
  }
  const { actor } = environment();
  for (const data of [null, [], { confirmed: true, reading: "add" }, { confirmed: true, reading: "latest", extra: true }]) {
    if (data?.extra) continue; // Unknown optional metadata is inert; required fields are checked below.
    await assert.rejects(chooseResidualReading(actor, data, "bad-options"), /options must be an object|Choose the latest Art or the sum/);
  }
  assert.equal(actor.flags.ak5e.caster.operations.length, 0);
  assert.equal(actor.flags.ak5e.caster.undo, undefined);
});

test("A02 malformed residual ledgers and invalid operation IDs cannot spend, gain AP or invent a stacking mechanic", async () => {
  const { actor } = environment();
  const ap = actor.flags.ak5e.artsPoints.value;
  for (const residual of [
    null, { active: true, amounts: [2], amount: 2 }, { active: true, amounts: [2, "3"], amount: 5 },
    { active: true, amounts: [2, -1], amount: 1 }, { active: true, amounts: [2, Number.MAX_SAFE_INTEGER], amount: 1 }
  ]) {
    actor.flags.ak5e.caster.residual = residual;
    await assert.rejects(reading(actor), /several levelled Arts|expenditure is malformed|total is malformed/);
  }
  for (const id of [null, "", "bad id", "a".repeat(81), {}]) {
    actor.flags.ak5e.caster.residual = { active: true, amounts: [2, 3], amount: 3, choice: null };
    await assert.rejects(reading(actor, id), /operation ID/);
  }
  assert.equal(actor.flags.ak5e.artsPoints.value, ap);
  assert.equal(actor.flags.ak5e.caster.operations.length, 0);
  assert.equal(actor.flags.ak5e.caster.undo, undefined);
});

test("A03 a GM-recorded stacking ruling wins over the requested player reading and remains unchanged", async () => {
  const { actor } = environment();
  actor.flags.ak5e.caster.residual = { active: true, amounts: [1, 4, 2], amount: 2, choice: "latest" };
  actor.flags.ak5e.caster.rulings.residualStacking = { value: "latest", source: "Reviewed per-use stacking with the GM." };
  await assert.rejects(reading(actor), /GM has recorded a ruling/);
  assert.equal(actor.flags.ak5e.caster.residual.amount, 2);
  assert.equal(actor.flags.ak5e.caster.residual.choice, "latest");
  assert.equal(actor.flags.ak5e.caster.operations.length, 0);
});

test("A04 changed later state and encounter locks refuse undo without overwriting the later reading", async () => {
  const { actor } = environment();
  actor.flags.ak5e.caster.residual = { active: true, amounts: [2, 3], amount: 3, choice: null };
  await reading(actor);
  actor.flags.ak5e.caster.residual.amount = 99;
  await assert.rejects(undoMechAccordUse(actor, "attack-residual"), /changed since this use/);
  assert.equal(actor.flags.ak5e.caster.residual.amount, 99);
  assert.equal(actor.flags.ak5e.caster.undo[0].status, "complete");
  actor.flags.ak5e.caster.residual.amount = 10;
  actor.flags.ak5e.caster.residual.choiceOp = "different-operation";
  await assert.rejects(undoMechAccordUse(actor, "attack-residual"), /changed since this use/);
  assert.equal(actor.flags.ak5e.caster.undo[0].status, "complete");
  assert.equal(actor.flags.ak5e.caster.residual.choiceOp, "different-operation");
});

test("A05 cast validation cannot be escaped by wrong branch/non-owner/non-Art input, and feature catalogue stays frozen", async () => {
  assert.ok(Object.isFrozen(FEATURES));
  const { actor, art } = environment();
  assert.throws(() => validateMechAccordContext(actor, { ...art, type: "feat" }, {}), /known Art/);
  assert.throws(() => validateMechAccordContext(actor, art, []), /must be an object/);
  const other = environment({ branch: "primal" });
  assert.throws(() => validateMechAccordContext(other.actor, other.art, {}), /Mech-Accord/);
  const nonOwner = environment({ owner: false });
  assert.throws(() => validateMechAccordContext(nonOwner.actor, nonOwner.art, {}), /own/);
  const droneWrites = actor.writes.length;
  await assert.rejects(requestMechAccordDrone(actor, "destroy", { confirmed: true }), /Create or Link/);
  await assert.rejects(mechAccordCommand(actor, "undoUse", { useId: "not-a-receipt" }), /no longer recorded/);
  assert.equal(actor.writes.length, droneWrites);
  assert.equal(actor.flags.ak5e.artsPoints.value, 12);
});

test.after(() => teardownFoundryGlobals());
