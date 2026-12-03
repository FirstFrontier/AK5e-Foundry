/**
 * D-EVENT — ATTACK tests for durable atomic event ownership.
 *
 * Adversarial coverage beyond F1..F11: collision/no-alias, mutated binding, lost and phantom
 * acknowledgements, crash after a possible effect, reordered concurrent creates, prototype
 * pollution, corrupt/legacy evidence, duplicate after undo, distinct-event isolation, double-click
 * concurrency, and the forbidden gate backends (ChatMessage / primary world documents).
 *
 * The shared store models the proven R1 server primitive (client-chosen `_id`, `keepId: true`,
 * duplicate create refused). It is a persisted functional model with independent client documents,
 * not a live Foundry server; F3/L1 carry the live-authority evidence requirement separately.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  setupFoundryGlobals, createTestActor, setPropertyByPath,
} from "./base-classes-fixture.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";
import * as S from "../scripts/caster-base-safety.mjs";
import * as K from "../scripts/caster-safety-kernel.mjs";

const EVENT_FLAG = "casterEvent";
const EVENT_PATH = `flags.ak5e.${EVENT_FLAG}`;
const claimKey = id => opaqueKey(`claim:${id}`);
const source = file => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

function setup(worldId = "w1") {
  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: worldId };
}

const makeServer = () => new Map();

function client(server, {
  id = "caster", crashAfterCreate = false, phantomAck = false, failCreate = false, beforeCreate = null,
} = {}) {
  const actor = createTestActor({ id, owner: true });
  const store = server.get(actor.uuid) ?? new Map();
  server.set(actor.uuid, store);
  const local = new Map();
  let crash = crashAfterCreate, phantom = phantomAck, fail = failCreate;

  const materialise = raw => ({
    _id: raw._id, id: raw._id, name: raw.name, type: raw.type, img: raw.img,
    flags: structuredClone(raw.flags ?? {}), system: structuredClone(raw.system ?? {}),
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) {
        setPropertyByPath(this, path, value);
        const stored = store.get(this.id);
        if (stored) setPropertyByPath(stored, path, value);
      }
      return this;
    },
  });
  const sync = docId => {
    const raw = store.get(docId);
    if (!raw) return undefined;
    if (local.has(docId)) return local.get(docId);
    const doc = materialise(raw);
    local.set(docId, doc);
    return doc;
  };

  actor.createEmbeddedDocuments = async (type, entries = [], options = {}) => {
    assert.equal(type, "Item");
    assert.equal(options.keepId, true);
    assert.equal(fail, false, "authority unavailable");
    if (beforeCreate) await beforeCreate();
    const docs = [];
    for (const entry of entries) {
      if (store.has(entry._id)) throw new Error("duplicate _id");
      const raw = structuredClone(entry);
      if (!phantom) {
        store.set(entry._id, raw);
        const doc = materialise(raw);
        local.set(entry._id, doc);
        docs.push(doc);
        actor.created.push(doc);
      } else {
        docs.push(materialise(raw)); // resolves, but the record never becomes durable
      }
    }
    if (crash) { crash = false; throw new Error("lost acknowledgement after insert"); }
    return docs;
  };

  const baseGet = actor.items.get.bind(actor.items);
  actor.items.get = docId => sync(docId) ?? baseGet(docId);
  actor.items.values = function* values() {
    const seen = new Set();
    for (const [docId, doc] of this) { seen.add(docId); yield doc; }
    for (const docId of store.keys()) if (!seen.has(docId)) yield sync(docId);
  };

  const baseUpdate = actor.update.bind(actor);
  actor.update = async (changes, options) => {
    const result = await baseUpdate(changes, options);
    if (actor.failAfterApply?.(changes)) { actor.failAfterApply = null; throw new Error("lost atomic acknowledgement"); }
    return result;
  };
  actor.failUpdateWhen = predicate => { actor.failAfterApply = predicate; };
  actor.server = store;
  actor.setPhantom = value => { phantom = value; };
  actor.setFail = value => { fail = value; };
  return actor;
}

const acquire = (actor, input) => {
  assert.equal(typeof K.acquireCasterEvent, "function", "RED: acquireCasterEvent is absent");
  return K.acquireCasterEvent(actor, input);
};
const canonicalJson = value => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};
const binding = (extra = {}) => canonicalJson({ amount: 7, choice: "coreDamageCommit", damageType: "fire", ...extra });
const keyOf = (worldId, eventId, command, actorUuid, targetIdentity = null) =>
  [worldId, eventId, command, JSON.stringify([actorUuid, targetIdentity])];
const docIdOf = key => opaqueKey(JSON.stringify(key));
const rawDocs = actor => [...actor.server.values()].filter(raw => raw?.flags?.ak5e?.[EVENT_FLAG]);
const input = (o = {}) => ({
  claimId: "A", command: "coreDamageCommit", eventId: "e1", targetIdentity: null,
  choiceBinding: binding(), ...o,
});
const intent = (o = {}) => ({ id: "A", command: "coreDamageCommit", eventId: "e1", level: 3, ...o });
const receipt = (o = {}) => ({ id: "rA", claimId: "A", confirmed: true, requester: "owner", ...o });

/* ---------------------------------------------------------------- A1 */

test("DA1 a digest collision is a conflict, never an alias, and rewrites nothing", async () => {
  setup();
  const actor = client(makeServer());
  const key = keyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  const id = docIdOf(key);
  const occupied = {
    _id: id, name: "occupied", type: "loot", system: {},
    flags: { ak5e: { [EVENT_FLAG]: {
      version: 1, eventKey: ["w1", "different", "coreDamageCommit", JSON.stringify([actor.uuid, null])],
      worldId: "w1", eventId: "different", command: "coreDamageCommit",
      targetKey: JSON.stringify([actor.uuid, null]), actorUuid: actor.uuid, targetIdentity: null,
      claimId: "OTHER", choiceBinding: binding(), phase: "acquired",
    } } },
  };
  actor.server.set(id, structuredClone(occupied));
  const result = await acquire(actor, input());
  assert.equal(result.status, "conflict");
  assert.equal(result.ownerClaimId, "OTHER");
  assert.deepEqual(actor.server.get(id), occupied, "the colliding record is untouched");
  assert.equal(rawDocs(actor).length, 1, "no second record is created");
});

/* ---------------------------------------------------------------- A2 */

test("DA2 the same claim with a mutated binding conflicts and leaves the stored binding intact", async () => {
  setup();
  const server = makeServer();
  const first = client(server);
  const owned = await acquire(first, input({ choiceBinding: binding({ amount: 3 }) }));
  assert.equal(owned.status, "owned");
  const key = keyOf("w1", "e1", "coreDamageCommit", first.uuid, null);
  const before = structuredClone(first.server.get(docIdOf(key)));
  const second = client(server);
  const changed = await acquire(second, input({ choiceBinding: binding({ amount: 4 }) }));
  assert.equal(changed.status, "conflict");
  assert.deepEqual(second.server.get(docIdOf(key)), before);
  const exact = await acquire(client(server), input({ choiceBinding: binding({ amount: 3 }) }));
  assert.equal(exact.status, "owned");
  assert.equal(rawDocs(first).length, 1);
});

/* ---------------------------------------------------------------- A3 */

test("DA3 a create that commits but loses its acknowledgement is recovered by readback", async () => {
  setup();
  const server = makeServer();
  const crashing = client(server, { crashAfterCreate: true });
  const result = await acquire(crashing, input());
  assert.equal(result.status, "owned", "the durable record proves the original owner");
  assert.equal(result.phase, "acquired");
  assert.equal(rawDocs(crashing).length, 1);
  const other = client(server);
  const challenger = await acquire(other, input({ claimId: "B" }));
  assert.equal(challenger.status, "duplicate");
  assert.equal(challenger.ownerClaimId, "A");
});

/* ---------------------------------------------------------------- A4 */

test("DA4 a resolved create with no durable record is pending, never owned", async () => {
  setup();
  const phantom = client(makeServer(), { phantomAck: true });
  const result = await acquire(phantom, input());
  assert.equal(result.status, S.PENDING_COORDINATION);
  assert.equal(result.ownerClaimId, null);
  assert.equal(rawDocs(phantom).length, 0);
});

/* ---------------------------------------------------------------- A5 */

test("DA5 crash after a possible credited effect keeps ownership and never double-credits", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, input());
  await S.reserveCasterClaim(actor, intent());
  actor.failUpdateWhen(changes => Object.hasOwn(changes, "flags.ak5e.casterSafety.receipts")
    && !Object.hasOwn(changes, "flags.ak5e.casterSafety.receiptsOut"));
  await assert.rejects(S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.artsPoints.value": 2 }), /lost atomic acknowledgement/);

  const receipts = await S.readCasterReceipts(actor);
  assert.equal(receipts.length, 1, "the applied settlement is evidence, not a retry target");
  assert.equal(actor.flags.ak5e.artsPoints.value, 2);
  const state = await acquire(actor, input());
  assert.equal(state.status, "owned");
  assert.equal(state.phase, "effect-uncertain", "uncertainty survives while the owner stays fixed");

  const replay = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 2 });
  assert.equal(replay.replayed, true);
  assert.equal((await S.readCasterReceipts(actor)).length, 1);
  assert.equal(actor.flags.ak5e.artsPoints.value, 2, "no reroll and no second credit");
  const settled = await acquire(actor, input());
  assert.equal(settled.phase, "settled");
});

/* ---------------------------------------------------------------- A6 */

test("DA6 reordered concurrent creates at a barrier still yield one owner and one durable tuple", async () => {
  setup();
  const server = makeServer();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reached;
  const arrived = new Promise(resolve => { reached = resolve; });
  const slow = client(server, { beforeCreate: async () => { reached(); await gate; } });
  const fast = client(server);
  const slowRun = acquire(slow, input({ claimId: "A" }));
  await arrived;
  const fastRun = acquire(fast, input({ claimId: "B" }));
  release();
  const [a, b] = await Promise.all([slowRun, fastRun]);
  const owned = [a, b].filter(result => result.status === "owned");
  assert.equal(owned.length, 1);
  assert.equal(rawDocs(slow).length, 1);
  const record = rawDocs(slow)[0].flags.ak5e[EVENT_FLAG];
  assert.equal(record.claimId, owned[0].ownerClaimId);
});

/* ---------------------------------------------------------------- A7 */

test("DA7 prototype-poisoned fields and bindings are rejected without pollution", async () => {
  setup();
  const actor = client(makeServer());
  const poisoned = Object.create(null);
  Object.assign(poisoned, input());
  Object.defineProperty(poisoned, "__proto__", { value: { polluted: true }, enumerable: true });
  await assert.rejects(acquire(actor, poisoned), /unknown event gate field|unsafe/i);
  await assert.rejects(acquire(actor, input({ claimId: "__proto__" })), /claim id/i);
  await assert.rejects(acquire(actor, input({ command: "constructor" })), /command/i);
  await assert.rejects(acquire(actor, input({ targetIdentity: "prototype" })), /target identity/i);
  await assert.rejects(acquire(actor, input({ choiceBinding: '{"constructor":1}' })), /unsafe key/i);
  assert.equal({}.polluted, undefined);
  assert.equal(rawDocs(actor).length, 0);
});

/* ---------------------------------------------------------------- A8 */

test("DA8 corrupt evidence stays pending and a legacy claim is never silently adopted", async () => {
  setup();
  const actor = client(makeServer());
  const corruptKey = keyOf("w1", "e9", "coreDamageCommit", actor.uuid, null);
  const corruptId = docIdOf(corruptKey);
  actor.server.set(corruptId, {
    _id: corruptId, name: "corrupt", type: "loot", system: {},
    flags: { ak5e: { [EVENT_FLAG]: {
      version: 1, eventKey: corruptKey, worldId: "w1", eventId: "e9", command: "coreDamageCommit",
      targetKey: JSON.stringify([actor.uuid, null]), actorUuid: actor.uuid, targetIdentity: null,
      claimId: "C", choiceBinding: binding(), phase: "made-up",
    } } },
  });
  const corrupt = await acquire(actor, input({ claimId: "C", eventId: "e9" }));
  assert.equal(corrupt.status, S.PENDING_COORDINATION);
  assert.equal(corrupt.ownerClaimId, null);

  // A legacy claim that predates the gate must not settle once another claim owns the event.
  const legacy = await S.reserveCasterClaim(actor, intent({ id: "L", eventId: "e2" }));
  assert.equal(legacy.status, S.RESERVED);
  await acquire(actor, input({ claimId: "A", eventId: "e2" }));
  const refused = await S.publishCasterReceipt(actor, receipt({ id: "rL", claimId: "L", eventId: "e2" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(refused.status, S.PENDING_COORDINATION);
  assert.equal(refused.credit.share, 0);
});

/* ---------------------------------------------------------------- A9 */

test("DA9 duplicate after undo cannot recreate the effect or move the owner", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, input());
  await S.reserveCasterClaim(actor, intent());
  await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1 });
  const key = keyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  await actor.items.get(docIdOf(key)).update({ [`${EVENT_PATH}.phase`]: "undone" });

  const b = await acquire(client(new Map([[actor.uuid, actor.server]])), input({ claimId: "B" }));
  assert.equal(b.status, "duplicate");
  assert.equal(b.ownerClaimId, "A");
  const claim = await S.reserveCasterClaim(actor, intent({ id: "B" }));
  assert.equal(claim.status, S.RESERVED, "a new claim may reserve but cannot own the event");
  const refused = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 5 });
  assert.equal(refused.credit.share, 0);
  assert.equal(actor.flags.ak5e.artsPoints.value, 1);
  assert.equal((await S.readCasterReceipts(actor)).length, 1);
});

/* ---------------------------------------------------------------- A10 */

test("DA10 distinct events settle independently; a second event is not a second owner", async () => {
  setup();
  const actor = client(makeServer());
  const a = await acquire(actor, input({ claimId: "A", eventId: "e1" }));
  const b = await acquire(actor, input({ claimId: "B", eventId: "e2" }));
  assert.equal(a.status, "owned");
  assert.equal(b.status, "owned");
  await S.reserveCasterClaim(actor, intent({ id: "A", eventId: "e1" }));
  await S.reserveCasterClaim(actor, intent({ id: "B", eventId: "e2" }));
  const ra = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A", eventId: "e1" }),
    { "flags.ak5e.artsPoints.value": 1 });
  const rb = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B", eventId: "e2" }),
    { "flags.ak5e.artsPoints.value": 2 });
  assert.equal(ra.credit.share, 1);
  assert.equal(rb.credit.share, 1);
  assert.equal((await S.readCasterReceipts(actor)).length, 2);
  assert.equal(rawDocs(actor).length, 2);
});

/* ---------------------------------------------------------------- A11 */

test("DA11 concurrent double-click on one claim produces one document and an exact owner replay", async () => {
  setup();
  const server = makeServer();
  const actor = client(server);
  const [first, second] = await Promise.all([acquire(actor, input()), acquire(actor, input())]);
  assert.equal(first.status, "owned");
  assert.equal(second.status, "owned");
  assert.equal(rawDocs(actor).length, 1, "only one ownership document exists");
});

/* ---------------------------------------------------------------- A12 */

test("DA12 the gate is not built on ChatMessage or primary world documents", () => {
  const text = source("../scripts/caster-safety-kernel.mjs");
  for (const forbidden of ["ChatMessage", "game.messages", "game.journal", "createDocuments"]) {
    assert.ok(!text.includes(forbidden), `the event gate must not use ${forbidden}`);
  }
  assert.match(text, /createEmbeddedDocuments\(EVENT_ITEM_TYPE/, "ownership uses an embedded Actor document");
  assert.match(text, /keepId: true/);
  assert.match(text, /EVENT_ITEM_TYPE = "Item"/);
});
