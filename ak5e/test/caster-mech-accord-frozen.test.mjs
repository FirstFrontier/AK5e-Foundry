import test from "node:test";
import assert from "node:assert/strict";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { FEATURES, registerMechAccord, validateMechAccordContext, requestMechAccordDrone,
  chooseResidualReading, undoMechAccordUse, mechAccordCommand } from "../scripts/caster-mech-accord.mjs";
import { casterCommand, getCasterView } from "../scripts/caster-features.mjs";
import { setupFoundryGlobals, createTestActor, createTestItem, teardownFoundryGlobals } from "./base-classes-fixture.mjs";

const ORIGINAL_SOURCE = "When you cast an Art of 3rd Level or less as an Action, you can immediately use your Bonus Action to cast that Art again as if you were in the space of one of your Arts Master Drones.";
function environment({ level = 15 } = {}) {
  setupFoundryGlobals({ user: { id: "owner", isGM: false, targets: new Set() }, activeGM: null });
  const actor = createTestActor({ id: "mech", class: "caster", branch: "mech-accord", level,
    flags: { ak5e: {
      casting: { enabled: true, ability: "int", recovery: "long" },
      artsPoints: { maximum: 26, value: 20, maximumArtLevel: 8 },
      caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [], rulings: {}, uses: {}, turn: {}, drones: [] }
    } },
    system: { abilities: { int: { value: 18, mod: 4 } }, attributes: { prof: 5, hp: { value: 20, max: 20, temp: 0 } } }
  });
  const art = createTestItem({ id: "art", type: "spell", name: "Reviewed Art", parent: actor,
    flags: { ak5e: { art: { enabled: true } } }, system: { level: 3, activities: [] } }, actor);
  actor.items.set(art.id, art);
  return { actor, art };
}

test("F01 FEATURES comes only from the six printed Mech-Accord feature records and keeps exact ids and levels", () => {
  const expected = CHAPTER_THREE_CLASSES.filter(entry => entry.kind === "subclass-feature" && entry.parentBranch === "Mech-Accord");
  assert.equal(expected.length, 6);
  assert.equal(Object.keys(FEATURES).length, 6);
  for (const entry of expected) {
    assert.equal(FEATURES[entry.id].id, entry.id);
    assert.equal(FEATURES[entry.id].level, entry.level);
    assert.equal(FEATURES[entry.id].sourceHeading, entry.sourceHeading);
  }
  assert.equal(FEATURES["subclass-feature-caster-mech-accord-15th-level-death-from-above-4973"].level, 15);
  assert.ok(CHAPTER_THREE_CLASSES.find(entry => entry.id === "subclass-feature-caster-mech-accord-15th-level-death-from-above-4973").rawSource.includes(ORIGINAL_SOURCE));
  assert.equal(FEATURES["subclass-feature-caster-mech-accord-equipment-and-proficiency-exchange-269"].level, null);
  assert.equal(Object.values(FEATURES).some(entry => entry.name.includes("Core:") || entry.name.includes("Mystic:")), false);
});

test("F02 registerMechAccord is an idempotent, side-effect-free branch seam and the facade exposes its manual disclosures", () => {
  const { actor } = environment();
  const writes = actor.writes.length;
  const first = registerMechAccord(), second = registerMechAccord();
  assert.equal(first.registered, true);
  assert.equal(second.featureCount, 6);
  assert.equal(actor.writes.length, writes, "registration does not mutate a World document");
  const view = getCasterView(actor);
  assert.ok(view.manual.some(line => /Arts Translocation, Cantrip Duplication and Death from Above are cast options/.test(line)));
  assert.ok(view.manual.some(line => /Jury Rigging, drone commands/.test(line)));
});

test("F03 validateMechAccordContext returns the shared Death from Above reading, zero-cost context and public overrides", () => {
  const { actor, art } = environment();
  game.combat = { started: true, uuid: "Combat.mech", id: "mech", round: 1, turn: 0, combatant: { id: "creator", actor: { uuid: actor.uuid } } };
  const droneToken = { documentName: "Token", uuid: "Scene.s.Token.drone", parent: { id: "s" }, actor: {
    documentName: "Actor", uuid: "Actor.drone", name: "Arts Master", system: { attributes: { hp: { value: 20 } } },
    flags: { ak5e: { artsMaster: { creatorUuid: actor.uuid, destroyed: false } } },
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; }
  } };
  actor.getActiveTokens = () => [{ documentName: "Token", uuid: "Scene.s.Token.caster", parent: { id: "s" } }];
  actor.flags.ak5e.caster.drones = ["Actor.drone"];
  actor.flags.ak5e.caster.casts = [{ id: "original", itemId: "art", level: 3, activation: "action", completed: true, turn: "Combat.mech:1:creator", targets: [] }];
  globalThis._ak5eTestDocs.set(droneToken.uuid, droneToken);
  const input = { mode: "ap", level: 3, repeat: "deathAbove", previousCastId: "original", droneTokenUuid: droneToken.uuid, reading: "free" };
  const context = validateMechAccordContext(actor, art, input);
  assert.equal(context.overrideCost, 0);
  assert.equal(context.repeat, "deathAbove");
  assert.equal(context.originalLevel, 3);
  assert.match(context.readingNote, /costs no AP/);
  assert.equal(validateMechAccordContext(actor, art, { ...input, level: 4 }).originalLevel, 3,
    "the source eligibility reads the original recorded cast level, not the selected repeat level");
  assert.throws(() => validateMechAccordContext(actor, art, { ...input, reading: undefined }),
    error => error.name === "AK5eReading" && error.key === "deathAboveCost");
  assert.throws(() => validateMechAccordContext(actor, art, { ...input, previousCastId: "missing" }), /Choose a recorded Art cast/);
  actor.flags.ak5e.caster.casts[0].level = 4;
  assert.throws(() => validateMechAccordContext(actor, art, input),
    error => error.name === "AK5eWarnings" && error.warnings.some(warning => warning.id === "deathAboveLevelCast"));
});

test("F04 Residual Energy captures exact before-state, replays one intent and undoes only its own reading through the public command route", async () => {
  const { actor } = environment();
  actor.flags.ak5e.caster.residual = { active: true, turn: "Combat.mech:1:creator", amounts: [2, 3, 5], amount: 5, choice: null };
  const writes = actor.writes.length;
  await assert.rejects(chooseResidualReading(actor, { confirmed: false, reading: "sum" }, "residual-cancel"), /Confirm/);
  assert.equal(actor.writes.length, writes, "Cancel performs no write");
  const first = await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "residual-sum");
  const writesAfterFirst = actor.writes.length;
  assert.equal(first.amount, 10);
  assert.equal(actor.flags.ak5e.caster.residual.amount, 10);
  const replay = await chooseResidualReading(actor, { confirmed: true, reading: "sum" }, "residual-sum");
  assert.deepEqual(replay, first);
  assert.equal(actor.writes.length, writesAfterFirst, "replay never applies the use a second time");
  assert.equal(actor.flags.ak5e.caster.operations.filter(entry => entry.id === "residual-sum").length, 1);
  await assert.rejects(chooseResidualReading(actor, { confirmed: true, reading: "latest" }, "residual-sum"), /same operation ID and exact choices/);
  const undone = await casterCommand(actor, "undoUse", { useId: "residual-sum" }, "residual-undo");
  assert.equal(undone.undone, "residual-sum");
  assert.equal(actor.flags.ak5e.caster.residual.amount, 5);
  assert.equal(actor.flags.ak5e.caster.residual.choice, null);
  assert.equal(actor.flags.ak5e.caster.residual.choiceOp, null);
  assert.equal(actor.flags.ak5e.caster.undo.find(entry => entry.id === "residual-sum").status, "undone");
  await assert.rejects(casterCommand(actor, "undoUse", { useId: "residual-sum" }, "residual-undo-again"), /already undone/);
  const engine = actor.flags.ak5e.caster.undo[0];
  delete engine.caster.residual;
  actor.flags.ak5e.caster.undo[0].status = "pending";
  const engineUndo = await casterCommand(actor, "undoUse", { useId: "residual-sum" }, "engine-undo");
  assert.equal(engineUndo.undone, "residual-sum", "legacy engine residual receipts retain their original undo route");
  assert.equal(actor.flags.ak5e.caster.undo[0].status, "undone");
});

test("F05 the drone entry point delegates exactly once to the real Mech engine request and rejects malformed requests pre-flight", async () => {
  const { actor } = environment({ level: 1 });
  actor.flags.ak5e.caster.rulings.technologyModifier = { value: "intMod", source: "Reviewed Technology Modifier mapping for the printed drone." };
  const writes = actor.writes.length;
  await assert.rejects(requestMechAccordDrone(actor, "create", { confirmed: false, operationId: "drone-cancel" }), /Confirm/);
  await assert.rejects(mechAccordCommand(actor, "invalid", {}, "bad-command"), /shared drone\/use engine/);
  assert.equal(actor.writes.length, writes, "invalid and cancelled requests have no side effects");
  await assert.rejects(requestMechAccordDrone(actor, "create", { confirmed: true, operationId: "drone-request", sceneId: "scene", x: 0, y: 0 }),
    /Not applied yet: no GM is connected/);
  assert.equal(game.messages.length, 0, "no GM is available, so no request card is sent");
  assert.equal(actor.flags.ak5e.caster.undo, undefined, "the engine refuses before creating a receipt");
  assert.equal(actor.flags.ak5e.caster.drones.length, 0, "no direct World Actor or drone link was created");
  game.users.activeGM = game.users.get("gm");
  // An elected GM exercises the same real request function without an unanswered player relay.
  // Its Actor creation is stubbed at Foundry's native boundary, never replaced by the adapter.
  game.user = game.users.get("gm");
  game.users.activeGM = game.user;
  let created = 0;
  const previousActor = globalThis.Actor;
  try {
    globalThis.Actor = { implementation: { async create(data) {
      created += 1;
      const drone = createTestActor({ id: `drone-${created}`, ...structuredClone(data) });
      _ak5eTestDocs.set(drone.uuid, drone);
      return drone;
    } } };
    const drone = await requestMechAccordDrone(actor, "create", { confirmed: true, operationId: "drone-direct" });
    assert.equal(drone.documentName, "Actor");
    assert.equal(created, 1);
    assert.ok(actor.flags.ak5e.caster.drones.includes(drone.uuid));
    const receipt = actor.flags.ak5e.caster.undo.at(-1);
    assert.equal(receipt.id, "drone-direct");
    assert.equal(receipt.command, "droneRequest", "the existing engine owns the request receipt");
    const replay = await requestMechAccordDrone(actor, "create", { confirmed: true, operationId: "drone-direct" });
    assert.equal(replay.uuid, drone.uuid);
    assert.equal(created, 1, "a completed request replays without creating a second World Actor");
    assert.equal(actor.flags.ak5e.caster.undo.filter(entry => entry.id === "drone-direct").length, 1);
  } finally { globalThis.Actor = previousActor; }
});

// This harness saves/restores the Foundry globals; test modules themselves use fresh Actor ids.
test.after(() => teardownFoundryGlobals());
