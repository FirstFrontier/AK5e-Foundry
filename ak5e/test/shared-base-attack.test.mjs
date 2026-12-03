import test from "node:test";
import assert from "node:assert/strict";
import { casterCommand, registerCasterFeatureHooks } from "../scripts/caster-features.mjs";
import { casterStateSerial, isCasterUseCommand, primalSplashCommand, registerCasterUses } from "../scripts/caster-primal-splash.mjs";
import { onAk5eEvent } from "../scripts/trigger-events.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";

// Adversarial, registration-only coverage for D-BASE R1. Unique names keep module-level
// registrations isolated between cases; no lifecycle, damage, condition, expiry or undo path is exercised.

const setPath = (object, path, value) => {
  const parts = path.split("."), last = parts.pop();
  let target = object;
  for (const part of parts) target = target[part] ??= {};
  target[last] = structuredClone(value);
};

function actorDoc(uuid = "Actor.attack") {
  const getFlag = function(scope, key) { return this.flags?.[scope]?.[key]; };
  const actor = {
    id: uuid.split(".").at(-1), uuid, documentName: "Actor", type: "character", name: "Attack Probe", isOwner: true, pack: null,
    flags: { ak5e: { caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [],
      rulings: {}, uses: {}, turn: {}, drones: [], undo: [] } } },
    items: new Map(), writes: [], getFlag,
    async update(changes) { this.writes.push(structuredClone(changes)); for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; }
  };
  const item = (id, type, chapterThreeId, system = {}) => ({ id, type, name: id, system, flags: { ak5e: { chapterThreeId } }, getFlag });
  actor.items.set("class", item("class", "class", "class-caster", { levels: 6 }));
  actor.items.set("branch", item("branch", "subclass", "subclass-caster-primal"));
  return actor;
}

function installWorld() {
  const messages = [];
  globalThis.game = {
    user: { id: "user", isGM: false, targets: new Set() }, combat: null,
    settings: { get: () => 0, set: async () => {} }, users: new Map([["gm", { id: "gm", isGM: true }]]),
    messages, actors: new Map(), scenes: new Map(), i18n: { localize: key => key }
  };
  globalThis.ChatMessage = { implementation: { getSpeaker: () => ({}), async create(data) { messages.push(data); return data; } } };
  globalThis.foundry = { utils: { randomID: () => Math.random().toString(36).slice(2, 10) } };
  globalThis.ui = { notifications: { warn() {}, error() {}, info() {} } };
  globalThis.CONFIG = { statusEffects: [] };
  return messages;
}

const ownKey = (key, value) => {
  const object = {};
  Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
  return object;
};
const planFor = (calls, tag) => (_actor, _state, _data) => ({ title: `Attack ${tag}`, warnings: [],
  apply(_next, receipt) { calls.push(tag); return {}; } });
const dispatch = (actor, command, data, operationId) => primalSplashCommand(actor, command, data, operationId, casterStateSerial);
// A6 exercises the public facade, so the branch registry installed by caster-features (not a direct engine call) must route each use.
const facadeDispatch = (actor, command, data, operationId) => casterCommand(actor, command, data, operationId);

// Minimal target Actor for target-change paths; branch fixtures are built per test.
function targetDoc(uuid, name = "Target") {
  return { uuid, documentName: "Actor", type: "npc", name, isOwner: true, pack: null,
    system: { attributes: { hp: { value: 10, max: 10 } } }, flags: { ak5e: {} },
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; }, async update() { return this; } };
}
function installDocuments(...docs) {
  const map = new Map(docs.map(doc => [doc.uuid, doc]));
  globalThis.fromUuidSync = uuid => map.get(uuid) ?? null;
  globalThis.fromUuid = async uuid => map.get(uuid) ?? null;
  return map;
}
function casterActor({ branch = "primal", level = 5, items = [], state = {}, flags = {} } = {}) {
  const uuid = `Actor.${branch.replace(/[^a-z]/gi, "")}Probe`;
  const getFlag = function(scope, key) { return this.flags?.[scope]?.[key]; };
  const actor = {
    id: uuid.split(".").at(-1), uuid, documentName: "Actor", type: "character", name: `${branch} Probe`, isOwner: true, pack: null,
    system: { attributes: { prof: 3, spell: { dc: 15 }, spellcasting: "int" }, abilities: { int: { mod: 4 } } },
    flags: { ak5e: { caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [],
      rulings: {}, uses: {}, turn: {}, drones: [], undo: [], ...structuredClone(state) }, ...structuredClone(flags) } },
    items: new Map(), writes: [], getFlag, getActiveTokens: () => [],
    async update(changes) { this.writes.push(structuredClone(changes)); for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; }
  };
  const add = (id, type, chapterThreeId, system = {}) => actor.items.set(id, { id, type, name: id, system, flags: { ak5e: { chapterThreeId } }, getFlag });
  add("class", "class", "class-caster", { levels: level });
  add("branch", "subclass", `subclass-caster-${branch}`);
  for (const [id, type, chapterThreeId, system] of items) add(id, type, chapterThreeId, system);
  return actor;
}

test("a mixed-order batch validates every later member and installs nothing, and a retry installs it", () => {
  const first = "attackMixedFirst", second = "attackMixedSecond", bad = "attackMixedBad";
  assert.throws(() => registerCasterUses({ plans: { [first]: planFor([], "first"), [second]: planFor([], "second"), [bad]: 17 },
    readings: { attackMixedReading: { label: "Mixed", options: [{ value: "a", label: "A" }] } },
    legacyCommands: ["attackMixedLegacy"], cleanup: () => {} }), TypeError);
  assert.equal(isCasterUseCommand(first), false);
  assert.equal(isCasterUseCommand(second), false);
  assert.equal(registerCasterUses({ plans: { [first]: planFor([], "first"), [second]: planFor([], "second") } }), undefined);
  assert.equal(isCasterUseCommand(first), true);
  assert.equal(isCasterUseCommand(second), true);
});

test("forged own __proto__, constructor and prototype keys in any map reject without polluting prototypes", () => {
  for (const field of ["plans", "readings", "targetKinds", "undoHandlers"]) {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const good = `attackForged_${field}_${Math.random().toString(36).slice(2, 8)}`;
      const forged = ownKey(key, field === "plans" ? planFor([], "forged") : { polluted: true });
      const batch = { plans: { [good]: planFor([], "good") } };
      if (field === "plans") { batch.plans = forged; batch.plans[good] = planFor([], "good"); }
      else batch[field] = forged;
      assert.throws(() => registerCasterUses(batch), Error, `${field} ${key}`);
      assert.equal(isCasterUseCommand(good), false, `${field} ${key} installed its batch`);
      assert.equal(Object.prototype.polluted, undefined, `${field} ${key} polluted Object.prototype`);
    }
  }
  const inherited = Object.create({ attackInherited: planFor([], "inherited") });
  inherited.attackOwn = planFor([], "own");
  assert.equal(registerCasterUses({ plans: inherited }), undefined);
  assert.equal(isCasterUseCommand("attackInherited"), false);
  assert.equal(isCasterUseCommand("attackOwn"), true);
});

test("the same plan reference is a no-op, while a different function throws before other new commands install", async () => {
  installWorld();
  const existing = "attackCollisionExisting", fresh = "attackCollisionFresh", calls = [];
  const original = planFor(calls, "original");
  registerCasterUses({ plans: { [existing]: original } });
  assert.throws(() => registerCasterUses({ plans: { [fresh]: planFor([], "fresh"), [existing]: planFor([], "different") } }), Error);
  assert.equal(isCasterUseCommand(fresh), false);
  assert.equal(registerCasterUses({ plans: { [existing]: original } }), undefined);
  const actor = actorDoc();
  await dispatch(actor, existing, { confirmed: true }, "attack-collision-dispatch");
  assert.deepEqual(calls, ["original"]);
});

test("fresh reading, target-kind and undo descriptors replace by key; an invalid member prevents every replacement", async () => {
  installWorld();
  const command = "attackReadingReplace", key = "attackReadingKey";
  const plan = () => ({ title: "Attack reading", warnings: [], reading: key, apply() { return {}; } });
  registerCasterUses({ plans: { [command]: plan }, readings: { [key]: { label: "Old", options: [{ value: "a", label: "A" }] } },
    targetKinds: { attackKind: { apply() {}, revert() {}, preview() {} } }, undoHandlers: { attackUndo: { preview() {}, undo() {} } } });
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "attack-reading-old"),
    error => error.name === "AK5eReading" && error.label === "Old");
  assert.throws(() => registerCasterUses({ plans: { attackReadingBad: "not a function" },
    readings: { [key]: { label: "New", options: [{ value: "a", label: "A" }] } },
    targetKinds: { attackKind: { apply() {}, revert() {}, preview() {} } },
    undoHandlers: { attackUndo: { preview() {}, undo() {} } } }), TypeError);
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "attack-reading-still-old"),
    error => error.name === "AK5eReading" && error.label === "Old");
  assert.equal(registerCasterUses({ readings: { [key]: { label: "New", options: [{ value: "a", label: "A" }] } },
    targetKinds: { attackKind: { apply() {}, revert() {}, preview() {} } },
    undoHandlers: { attackUndo: { preview() {}, undo() {} } } }), undefined);
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "attack-reading-new"),
    error => error.name === "AK5eReading" && error.label === "New");
});

test("cleanup identity and duplicate legacy names are inert, and an invalid cleanup rejects the batch", () => {
  const cleanup = () => {}, distinct = () => {};
  assert.equal(registerCasterUses({ plans: { attackCleanupOne: planFor([], "one") }, cleanup,
    legacyCommands: ["attackLegacy", "attackLegacy"] }), undefined);
  assert.equal(registerCasterUses({ plans: { attackCleanupTwo: planFor([], "two") }, cleanup }), undefined);
  assert.equal(registerCasterUses({ plans: { attackCleanupThree: planFor([], "three") }, cleanup: distinct }), undefined);
  assert.throws(() => registerCasterUses({ plans: { attackCleanupBad: planFor([], "bad") }, cleanup: 42 }), TypeError);
  assert.equal(isCasterUseCommand("attackCleanupBad"), false);
});

test("repeated startup keeps every real facade route and adds no hook on the second call", () => {
  installWorld();
  const hooks = { count: 0, on() { this.count += 1; }, once() { this.count += 1; } };
  globalThis.Hooks = hooks;
  const routes = ["residual", "spark", "juryRig", "potent"];
  registerCasterFeatureHooks();
  for (const command of routes) assert.equal(isCasterUseCommand(command), true, command);
  const afterFirst = hooks.count;
  assert.ok(afterFirst > 0);
  registerCasterFeatureHooks();
  assert.equal(hooks.count, afterFirst);
  for (const command of routes) assert.equal(isCasterUseCommand(command), true, command);
});

test("duplicate cleanup registration runs once per undo, and a distinct cleanup is kept separately", async () => {
  installWorld();
  const calls = [];
  const cleanupA = (_state, id) => { if (String(id).startsWith("attackCleanup")) calls.push(`A:${id}`); };
  const cleanupB = (_state, id) => { if (String(id).startsWith("attackCleanup")) calls.push(`B:${id}`); };
  const plan = () => ({ title: "Cleanup probe", warnings: [], apply() { return {}; } });
  assert.equal(registerCasterUses({ plans: { attackCleanupUse: plan }, cleanup: cleanupA }), undefined);
  assert.equal(registerCasterUses({ plans: { attackCleanupUse: plan }, cleanup: cleanupA }), undefined);
  const actor = actorDoc();
  await dispatch(actor, "attackCleanupUse", { confirmed: true }, "attackCleanup-1");
  await dispatch(actor, "undoUse", { useId: "attackCleanup-1" }, "attackCleanup-undo-1");
  assert.deepEqual(calls, ["A:attackCleanup-1"], "a repeated registration must not duplicate the cleanup");

  assert.equal(registerCasterUses({ plans: { attackCleanupUse2: plan }, cleanup: cleanupB }), undefined);
  await dispatch(actor, "attackCleanupUse2", { confirmed: true }, "attackCleanup-2");
  await dispatch(actor, "undoUse", { useId: "attackCleanup-2" }, "attackCleanup-undo-2");
  assert.deepEqual(calls, ["A:attackCleanup-1", "A:attackCleanup-2", "B:attackCleanup-2"]);
});

test("legacyCommands must be iterable; a Set iterable registers the compat path and recovers a prepared operation", async () => {
  installWorld();
  const badPlan = () => ({ title: "Bad legacy", warnings: [], apply() { return {}; } });
  assert.throws(() => registerCasterUses({ plans: { attackLegacyBad: badPlan }, legacyCommands: 42 }), TypeError);
  assert.equal(isCasterUseCommand("attackLegacyBad"), false);

  const actor = actorDoc();
  actor.flags.ak5e.caster.operations = [{ id: "attack-legacy-old", command: "attackLegacyUse", status: "prepared" }];
  actor.flags.ak5e.caster.undo = [{ id: "attack-legacy-old", command: "attackLegacyUse", status: "complete", epoch: 0, createdAt: Date.now(), targets: [] }];
  const plan = () => ({ title: "Legacy probe", warnings: [], apply(_next, receipt) { receipt.summary = "legacy"; return {}; } });
  assert.equal(registerCasterUses({ plans: { attackLegacyUse: plan }, legacyCommands: new Set(["attackLegacyUse"]) }), undefined);
  await dispatch(actor, "attackLegacyUse", { confirmed: true }, "attack-legacy-new");

  const state = actor.flags.ak5e.caster;
  const recovered = state.operations.find(entry => entry.id === "attack-legacy-old");
  assert.equal(recovered.status, "recovered");
  assert.equal(recovered.recoveredBy, "attack-legacy-new");
  assert.ok(state.undo.some(entry => entry.id === "attack-legacy-new" && entry.status === "complete"));
});

test("A6: one representative use dispatches for each registered Chain, Mystic, Mech and Primal branch", async () => {
  installWorld();
  globalThis.game.time = { worldTime: 1000 };
  for (const command of ["debilitate", "spark", "beginRitual", "juryRig"]) assert.equal(isCasterUseCommand(command), true, `${command} is in the real registry`);
  onAk5eEvent("apSpent", () => {}); // local no-op so the Mech AP spend has a handler regardless of test order
  const primalTarget = targetDoc("Actor.a6PrimalTarget", "Primal Target");
  const chainTarget = targetDoc("Actor.a6ChainTarget", "Chain Target");
  const primal = casterActor({ branch: "primal", level: 5 });
  const chain = casterActor({ branch: "chain", level: 5,
    items: [["a6Spark", "feat", "subclass-feature-caster-chain-3rd-level-subtle-spark-1138"]],
    state: { casts: [{ id: "a6-cast", completed: true, targets: [], context: {} }] },
    flags: { resourcePools: { chainArt: { value: 3 }, subtleSparks: { value: 6 } } } });
  const mystic = casterActor({ branch: "mystic", level: 5 });
  const mech = casterActor({ branch: "mech-accord", level: 5, state: { drones: ["Actor.a6Drone"] },
    flags: { artsPoints: { value: 5, maximum: 5 }, casting: { enabled: true } } });
  const drone = targetDoc("Actor.a6Drone", "Arts Master");
  drone.system = { attributes: { hp: { value: 10, max: 40 } } };
  drone.flags.ak5e.artsMaster = { creatorUuid: mech.uuid };
  installDocuments(primalTarget, chainTarget, drone);

  const primalResult = await facadeDispatch(primal, "debilitate", { confirmed: true, targetUuid: primalTarget.uuid,
    damageDealt: true, negativeConfirmed: true, readings: { debilitateLoss: "bypassDRResist" } }, "a6-primal-debilitate");
  assert.equal(primalResult.awaitingRoll, true);
  assert.equal(primalResult.formula, "1d8");

  const chainResult = await facadeDispatch(chain, "spark", { confirmed: true, castId: "a6-cast", effect: "decelerate",
    targetUuids: [chainTarget.uuid], singleTarget: true }, "a6-chain-spark");
  assert.equal(chainResult.effect, "Decelerate");
  assert.equal(chainResult.remaining, 5);

  const mysticResult = await facadeDispatch(mystic, "beginRitual", { confirmed: true }, "a6-mystic-ritual");
  assert.equal(mysticResult.started, true);

  const mechResult = await facadeDispatch(mech, "juryRig", { confirmed: true, droneUuid: "Actor.a6Drone", ap: 1, visible: true,
    overrides: [`range_${opaqueKey("Actor.a6Drone")}`] }, "a6-mech-juryrig");
  assert.equal(mechResult.awaitingRoll, true);
  assert.equal(mechResult.formula, "1d8");
});
