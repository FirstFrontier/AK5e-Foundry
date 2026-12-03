import test from "node:test";
import assert from "node:assert/strict";
import { casterStateSerial, isCasterUseCommand, primalSplashCommand, registerCasterUses } from "../scripts/caster-primal-splash.mjs";

// Registration-only coverage for the D-BASE R1 contract. Each test uses unique command and
// descriptor names so the module-level registry never leaks a collision into another case.

const setPath = (object, path, value) => {
  const parts = path.split("."), last = parts.pop();
  let target = object;
  for (const part of parts) target = target[part] ??= {};
  target[last] = structuredClone(value);
};

function actorDoc(uuid = "Actor.probe") {
  const getFlag = function(scope, key) { return this.flags?.[scope]?.[key]; };
  const actor = {
    id: uuid.split(".").at(-1), uuid, documentName: "Actor", type: "character", name: "Probe", isOwner: true, pack: null,
    flags: { ak5e: { caster: { version: 1, enabled: true, choices: {}, pools: [], operations: [], casts: [], spends: [],
      rulings: {}, uses: {}, turn: {}, drones: [], undo: [] } } },
    items: new Map(), writes: [], getFlag,
    async update(changes) { this.writes.push(structuredClone(changes)); for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; }
  };
  const item = (id, type, chapterThreeId, system = {}) => ({ id, type, name: id, system, flags: { ak5e: { chapterThreeId } }, getFlag });
  actor.items.set("class", item("class", "class", "class-caster", { levels: 5 }));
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
  globalThis.Hooks = { on() {}, once() {} };
  globalThis.CONFIG = { statusEffects: [] };
  return messages;
}

function planFor(calls, tag) {
  return (_actor, _state, _data) => ({ title: `Probe ${tag}`, warnings: [], apply(_next, receipt) { calls.push(receipt.command); return {}; } });
}

function ownKey(key, value) {
  const object = {};
  Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
  return object;
}

const dispatch = (actor, command, data, operationId) => primalSplashCommand(actor, command, data, operationId, casterStateSerial);

// A minimal Actor target for the target-change path. Custom target kinds do not read HP or effects.
function targetDoc(uuid, name = "Target") {
  return { uuid, documentName: "Actor", type: "npc", name, isOwner: true, pack: null, flags: { ak5e: {} },
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; }, async update() { return this; } };
}
function installDocuments(...docs) {
  const map = new Map(docs.map(doc => [doc.uuid, doc]));
  globalThis.fromUuidSync = uuid => map.get(uuid) ?? null;
  globalThis.fromUuid = async uuid => map.get(uuid) ?? null;
  return map;
}

test("a valid plan registers synchronously, and the same function reference is an inert no-op", () => {
  const command = "probeFrozenSame";
  const plan = planFor([], "same");
  assert.equal(registerCasterUses({ plans: { [command]: plan } }), undefined);
  assert.equal(isCasterUseCommand(command), true);
  assert.equal(registerCasterUses({ plans: { [command]: plan } }), undefined);
  assert.equal(isCasterUseCommand(command), true);
});

test("a non-function plan rejects the batch and the earlier valid plan is not installed", () => {
  const good = "probeFrozenNonCallableGood", bad = "probeFrozenNonCallableBad";
  assert.throws(() => registerCasterUses({ plans: { [good]: planFor([], "good"), [bad]: "not a function" } }), TypeError);
  assert.equal(isCasterUseCommand(good), false);
  assert.equal(isCasterUseCommand(bad), false);
});

test("unsafe own keys in every map reject the batch before any plan is installed", () => {
  for (const field of ["plans", "readings", "targetKinds", "undoHandlers"]) {
    for (const key of ["", "__proto__", "constructor", "prototype"]) {
      const good = `probeUnsafe_${field}_${Math.random().toString(36).slice(2, 8)}`;
      const batch = { plans: { [good]: planFor([], "good") } };
      if (field === "plans") { batch.plans = ownKey(key, planFor([], "unsafe")); batch.plans[good] = planFor([], "good"); }
      else batch[field] = ownKey(key, { label: "x", options: [] });
      assert.throws(() => registerCasterUses(batch), Error, `${field} ${key}`);
      assert.equal(isCasterUseCommand(good), false, `${field} ${JSON.stringify(key)} installed its batch`);
    }
  }
});

test("inherited map entries are ignored and do not block an own registration", () => {
  const inherited = "probeInherited";
  const plans = Object.create({ [inherited]: planFor([], "inherited") });
  plans.probeOwn = planFor([], "own");
  assert.equal(registerCasterUses({ plans }), undefined);
  assert.equal(isCasterUseCommand(inherited), false);
  assert.equal(isCasterUseCommand("probeOwn"), true);
});

test("a different function under an existing plan command throws and installs nothing", () => {
  const existing = "probeCollisionExisting", fresh = "probeCollisionFresh";
  const original = planFor([], "original");
  registerCasterUses({ plans: { [existing]: original } });
  assert.throws(() => registerCasterUses({ plans: { [fresh]: planFor([], "fresh"), [existing]: planFor([], "replacement") } }), Error);
  assert.equal(isCasterUseCommand(fresh), false);
  assert.equal(isCasterUseCommand(existing), true);
});

test("fresh reading descriptors replace by key, while a later invalid plan prevents every replacement", async () => {
  installWorld();
  const command = "probeReadingReplace", key = "probeReadingKey";
  const calls = [];
  const plan = () => ({ title: "Reading probe", warnings: [], reading: key, apply() { calls.push("apply"); return {}; } });
  registerCasterUses({ plans: { [command]: plan }, readings: { [key]: { label: "Old", options: [{ value: "a", label: "A" }] } } });
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "probe-reading-old"),
    error => error.name === "AK5eReading" && error.label === "Old");

  assert.throws(() => registerCasterUses({ plans: { probeReadingInvalid: "not a function" },
    readings: { [key]: { label: "New", options: [{ value: "a", label: "A" }] } },
    targetKinds: { probeKind: { apply() {}, revert() {}, preview() {} } },
    undoHandlers: { probeUndo: { preview() {}, undo() {} } } }), TypeError);
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "probe-reading-still-old"),
    error => error.name === "AK5eReading" && error.label === "Old");

  assert.equal(registerCasterUses({ readings: { [key]: { label: "New", options: [{ value: "a", label: "A" }] } },
    targetKinds: { probeKindFresh: { apply() {}, revert() {}, preview() {} } },
    undoHandlers: { probeUndoFresh: { preview() {}, undo() {} } } }), undefined);
  await assert.rejects(dispatch(actorDoc(), command, { confirmed: true }, "probe-reading-new"),
    error => error.name === "AK5eReading" && error.label === "New");
});

test("cleanup dedupes by identity, distinct cleanup is accepted, and a non-function cleanup rejects atomically", () => {
  const cleanup = () => {};
  const distinct = () => {};
  assert.equal(registerCasterUses({ plans: { probeCleanupA: planFor([], "a") }, cleanup, legacyCommands: ["probeLegacy", "probeLegacy"] }), undefined);
  assert.equal(registerCasterUses({ plans: { probeCleanupB: planFor([], "b") }, cleanup }), undefined);
  assert.equal(registerCasterUses({ plans: { probeCleanupC: planFor([], "c") }, cleanup: distinct }), undefined);
  assert.throws(() => registerCasterUses({ plans: { probeCleanupBad: planFor([], "bad") }, cleanup: "not a function" }), TypeError);
  assert.equal(isCasterUseCommand("probeCleanupBad"), false);
});

test("registration never touches an Actor, a ChatMessage, a document or a hook", () => {
  const saved = { game: globalThis.game, ChatMessage: globalThis.ChatMessage, Hooks: globalThis.Hooks, fromUuid: globalThis.fromUuid, fromUuidSync: globalThis.fromUuidSync };
  const trap = () => { throw new Error("registration attempted an external write"); };
  globalThis.game = new Proxy({}, { get: trap });
  globalThis.ChatMessage = new Proxy({}, { get: trap });
  globalThis.Hooks = new Proxy({}, { get: trap });
  globalThis.fromUuid = trap;
  globalThis.fromUuidSync = trap;
  try {
    assert.equal(registerCasterUses({ plans: { probeFrozenNoWrites: planFor([], "no writes") }, cleanup: () => {} }), undefined);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test("fresh target-kind descriptors replace by key and apply through an existing and a newly registered plan", async () => {
  installWorld();
  const target = targetDoc("Actor.probeKindTarget");
  installDocuments(target);
  const calls = [];
  const commandA = "probeKindCommandA", commandB = "probeKindCommandB", kind = "probeKindKey";
  const planForKind = tag => () => ({ title: `Kind ${tag}`, warnings: [], apply(_next, receipt) {
    receipt.targets = [{ uuid: target.uuid, name: target.name, kind, ready: true }]; return {};
  } });
  assert.equal(registerCasterUses({ plans: { [commandA]: planForKind("a") }, targetKinds: { [kind]: {
    apply() { calls.push("old"); return {}; }, revert() {}, preview() {} } } }), undefined);
  await dispatch(actorDoc(), commandA, { confirmed: true }, "probe-kind-old");
  assert.deepEqual(calls, ["old"]);

  // A fresh descriptor under the same key replaces the old one; a newly registered plan may reuse it.
  assert.equal(registerCasterUses({ plans: { [commandB]: planForKind("b") }, targetKinds: { [kind]: {
    apply() { calls.push("new"); return {}; }, revert() {}, preview() {} } } }), undefined);
  await dispatch(actorDoc(), commandA, { confirmed: true }, "probe-kind-existing-plan-new-descriptor");
  await dispatch(actorDoc(), commandB, { confirmed: true }, "probe-kind-new-plan");
  assert.deepEqual(calls, ["old", "new", "new"]);
});

test("a fresh undo-handler descriptor replaces by key on the revert path", async () => {
  installWorld();
  const calls = [];
  const command = "probeUndoCommand", kind = "probeUndoKind";
  const plan = () => ({ title: "Undo probe", warnings: [], apply(_next, receipt) {
    receipt.undoKind = kind; receipt.targets = []; return {};
  } });
  const handler = tag => ({ preview() { return [tag]; }, async undo() { calls.push(tag); return { notes: [tag] }; } });
  assert.equal(registerCasterUses({ plans: { [command]: plan }, undoHandlers: { [kind]: handler("old") } }), undefined);
  const actor = actorDoc();
  await dispatch(actor, command, { confirmed: true }, "probe-undo-use");

  assert.equal(registerCasterUses({ undoHandlers: { [kind]: handler("new") } }), undefined);
  const undone = await dispatch(actor, "undoUse", { useId: "probe-undo-use" }, "probe-undo-op");
  assert.deepEqual(calls, ["new"]);
  assert.equal(undone.undone, "probe-undo-use");
  assert.equal(actor.flags.ak5e.caster.undo.find(entry => entry.id === "probe-undo-use").status, "undone");
});
