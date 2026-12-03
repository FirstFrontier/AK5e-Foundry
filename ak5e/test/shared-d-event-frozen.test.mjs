/**
 * D-EVENT — FROZEN contract tests for durable atomic event ownership.
 *
 * Drafted from SPEC-shared-d-event.md (E-AC1..E-AC11) before the candidate implementation.
 * The authority under test is the proven R1 primitive: a client-chosen embedded Item `_id`
 * created on the owned Actor with `keepId: true`. The harness models the shared server store
 * atomically (a second create of the same `_id` is refused) and independently rebuilds client
 * documents from that store. It is a functional model, not a live Foundry server; the live
 * two-client authority proof (L1) stays a separate evidence run.
 *
 * F1..F11 map one-to-one to E-AC1..E-AC11. Tests use public entry points only: the facade
 * (`caster-base-safety.mjs`) and the new kernel export `acquireCasterEvent`. A namespace
 * import keeps the file load-clean on the baseline, where the export is absent, so the red
 * result is the intended one.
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
const P = "flags.ak5e.casterSafety";
const claimKey = id => opaqueKey(`claim:${id}`);
const source = file => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

/* ---------------------------------------------------------------- harness */

function setup(worldId = "w1") {
  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: worldId };
}

function makeServer() {
  return new Map(); // actor.uuid -> Map(eventId -> plain document data)
}

function client(server, { id = "caster", crashAfterCreate = false, failCreate = false } = {}) {
  const actor = createTestActor({ id, owner: true });
  const store = server.get(actor.uuid) ?? new Map();
  server.set(actor.uuid, store);
  const local = new Map();
  let crash = crashAfterCreate;
  let fail = failCreate;

  const materialise = raw => ({
    _id: raw._id,
    id: raw._id,
    name: raw.name,
    type: raw.type,
    img: raw.img,
    flags: structuredClone(raw.flags ?? {}),
    system: structuredClone(raw.system ?? {}),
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
    const existing = local.get(docId);
    if (existing) return existing;
    const doc = materialise(raw);
    local.set(docId, doc);
    return doc;
  };

  actor.createEmbeddedDocuments = async (type, entries = [], options = {}) => {
    assert.equal(type, "Item");
    assert.equal(options.keepId, true, "ownership must keep the client-chosen id");
    assert.equal(fail, false, "the simulated authority is unavailable");
    const docs = [];
    for (const entry of entries) {
      if (store.has(entry._id)) throw new Error("A document with the same _id already exists.");
      const raw = structuredClone(entry);
      store.set(entry._id, raw);
      const doc = materialise(raw);
      local.set(entry._id, doc);
      docs.push(doc);
      actor.created.push(doc);
    }
    if (crash) {
      crash = false;
      throw new Error("lost acknowledgement after a durable create");
    }
    return docs;
  };

  const baseGet = actor.items.get.bind(actor.items);
  actor.items.get = docId => sync(docId) ?? baseGet(docId);
  actor.items.values = function* values() {
    const seen = new Set();
    for (const [docId, doc] of this) { seen.add(docId); yield doc; }
    for (const docId of store.keys()) if (!seen.has(docId)) yield sync(docId);
  };

  actor.server = store;
  actor.clientSetFail = value => { fail = value; };
  return actor;
}

const acquire = (actor, input) => {
  assert.equal(typeof K.acquireCasterEvent, "function",
    "RED (E-AC1): ak5e/scripts/caster-safety-kernel.mjs must export acquireCasterEvent");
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
const eventKeyOf = (worldId, eventId, command, actorUuid, targetIdentity = null) =>
  [worldId, eventId, command, JSON.stringify([actorUuid, targetIdentity])];
const eventDocId = key => opaqueKey(JSON.stringify(key));
const docsOf = actor => [...actor.server.values()].filter(raw => raw?.flags?.ak5e?.[EVENT_FLAG]);
const eventDoc = (actor, key) => actor.server.get(eventDocId(key)) ?? null;
const intent = (o = {}) => ({ id: "c1", command: "coreDamageCommit", eventId: "e1", level: 3, ...o });
const receipt = (o = {}) => ({ id: "r1", claimId: "c1", confirmed: true, requester: "owner", ...o });
const acquireInput = (o = {}) => ({
  claimId: "c1", command: "coreDamageCommit", eventId: "e1", targetIdentity: null,
  choiceBinding: binding(), ...o,
});

/* ============================ E-AC1 · E1 ============================ */

test("F1 owned only after a durable full-tuple record exists; no actor write before ownership", async () => {
  setup();
  const actor = client(makeServer());
  const input = acquireInput();
  const key = eventKeyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  const before = actor.writes.length;

  const result = await acquire(actor, input);

  assert.equal(result.status, "owned");
  assert.deepEqual(result.eventKey, key);
  assert.equal(result.ownerClaimId, "c1");
  assert.equal(result.phase, "acquired");
  assert.equal(result.reason, null);
  assert.equal(actor.writes.length, before, "ownership itself writes no Actor flag, resource or effect");
  const raw = eventDoc(actor, key);
  assert.ok(raw, "the embedded ownership document is durable");
  assert.equal(raw._id, eventDocId(key));
  assert.equal(raw._id.length, 16);
  const record = raw.flags.ak5e[EVENT_FLAG];
  assert.deepEqual(record.eventKey, key);
  assert.equal(record.worldId, "w1");
  assert.equal(record.eventId, "e1");
  assert.equal(record.command, "coreDamageCommit");
  assert.equal(record.targetKey, JSON.stringify([actor.uuid, null]));
  assert.equal(record.actorUuid, actor.uuid);
  assert.equal(record.targetIdentity, null);
  assert.equal(record.claimId, "c1");
  assert.equal(record.choiceBinding, input.choiceBinding);
  assert.equal(record.phase, "acquired");
  assert.equal(docsOf(actor).length, 1);
});

/* ============================ E-AC2 · E2/E3 ============================ */

test("F2 a settled event is never re-owned by a distinct claim and is never credited twice", async () => {
  setup();
  const actor = client(makeServer());
  const a = await acquire(actor, acquireInput({ claimId: "A" }));
  assert.equal(a.status, "owned");
  const reserved = await S.reserveCasterClaim(actor, intent({ id: "A" }));
  assert.equal(reserved.status, S.RESERVED);
  const settled = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 3 });
  assert.equal(settled.credit.share, 1);

  const b = await acquire(actor, acquireInput({ claimId: "B" }));
  assert.equal(b.status, "duplicate");
  assert.equal(b.ownerClaimId, "A");
  assert.equal(b.phase, "settled");

  const receipts = await S.readCasterReceipts(actor);
  assert.equal(receipts.length, 1, "one settlement remains");
  assert.equal(actor.flags.ak5e.artsPoints.value, 3, "no second credit");
  assert.equal(docsOf(actor).length, 1);
});

/* ============================ E-AC3 · E2 ============================ */

test("F3 independent clients at a barrier: at most one owned under either delivery order, loss and reconnect", async () => {
  setup();
  const server = makeServer();
  const one = client(server, { crashAfterCreate: true });
  const two = client(server, { id: "caster" });
  const [ra, rb] = await Promise.all([
    acquire(one, acquireInput({ claimId: "A" })),
    acquire(two, acquireInput({ claimId: "B" })),
  ]);
  const owned = [ra, rb].filter(result => result.status === "owned");
  assert.equal(owned.length, 1, "exactly one client owns the underlying event");
  const winner = owned[0].ownerClaimId;
  const loser = [ra, rb].find(result => result.status !== "owned");
  assert.equal(loser.status, "duplicate");
  assert.equal(loser.ownerClaimId, winner);

  // Inverted delivery: the other claim starts first, and the loser never reserves.
  const invertedServer = makeServer();
  const first = client(invertedServer);
  const second = client(invertedServer, { id: "caster" });
  const run = async (actor, claimId) => {
    const result = await acquire(actor, acquireInput({ claimId }));
    if (result.status === "owned") await S.reserveCasterClaim(actor, intent({ id: claimId }));
    return result;
  };
  const [rb2, ra2] = await Promise.all([run(second, "B"), run(first, "A")]);
  assert.equal([rb2, ra2].filter(result => result.status === "owned").length, 1);
  assert.equal([first, second].reduce((count, actor) => count + actor.writes.filter(write =>
    Object.keys(write.changes).some(path => path.includes(".claims."))).length, 0), 1,
  "only the owner reserved");

  // Reload / reconnect: a new client sees the durable owner and cannot take over.
  const reloaded = client(server);
  const replay = await acquire(reloaded, acquireInput({ claimId: "A" }));
  assert.equal(replay.status, winner === "A" ? "owned" : "duplicate");
  const challenger = await acquire(reloaded, acquireInput({ claimId: "Z" }));
  assert.equal(challenger.status, "duplicate");
  assert.equal(challenger.ownerClaimId, winner);
});

/* ============================ E-AC4 · E3 ============================ */

test("F4 exact replay resumes the owner; changed binding or changed key is a conflict before effects", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, acquireInput({ claimId: "A" }));
  await S.reserveCasterClaim(actor, intent({ id: "A" }));

  // same shared store, new process
  const fresh = client(new Map([[actor.uuid, actor.server]]));
  const exact = await acquire(fresh, acquireInput({ claimId: "A" }));
  assert.equal(exact.status, "owned");
  assert.equal(exact.ownerClaimId, "A");
  assert.equal(exact.phase, "reserved");

  const changedBinding = await acquire(fresh, acquireInput({ claimId: "A", choiceBinding: binding({ amount: 8 }) }));
  assert.equal(changedBinding.status, "conflict");
  assert.equal(docsOf(fresh).length, 1, "no second ownership document");

  const changedKey = await acquire(fresh, acquireInput({ claimId: "A", eventId: "e2" }));
  assert.equal(changedKey.status, "conflict", "the same claim cannot bind a second event");
  assert.equal(docsOf(fresh).length, 1);
});

/* ============================ E-AC5 · E3 ============================ */

test("F5 death after acquisition before reserve: the owner survives reload and B cannot take over", async () => {
  setup();
  const server = makeServer();
  const first = client(server);
  const owned = await acquire(first, acquireInput({ claimId: "A" }));
  assert.equal(owned.status, "owned");

  const reloaded = client(server);
  const resume = await acquire(reloaded, acquireInput({ claimId: "A" }));
  assert.equal(resume.status, "owned");
  assert.equal(resume.phase, "acquired");
  const challenger = await acquire(reloaded, acquireInput({ claimId: "B" }));
  assert.equal(challenger.status, "duplicate");
  const reserved = await S.reserveCasterClaim(reloaded, intent({ id: "A" }));
  assert.equal(reserved.status, S.RESERVED, "the durable binding lets the owner reserve after reload");
});

/* ============================ E-AC6 · E3 ============================ */

test("F6 an uncertain effect stays owned and blocks a new settlement until heal reconciles evidence", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, acquireInput({ claimId: "A" }));
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const key = eventKeyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  const doc = actor.items.get(eventDocId(key));
  await doc.update({ [`${EVENT_PATH}.phase`]: "effect-uncertain" });

  const pending = await acquire(actor, acquireInput({ claimId: "A" }));
  assert.equal(pending.status, "owned");
  assert.equal(pending.phase, "effect-uncertain");

  const blocked = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 2 });
  assert.equal(blocked.status, S.PENDING_COORDINATION, "an uncertain effect stays pending");
  assert.equal(blocked.settled, false);
  assert.equal(blocked.credit.share, 0, "no credit while the outcome is unknown");
  assert.equal((await S.readCasterReceipts(actor)).length, 0, "no receipt is written");
  assert.equal(actor.flags.ak5e.artsPoints?.value, undefined, "no new effect is written");

  const again = await acquire(actor, acquireInput({ claimId: "A" }));
  assert.equal(again.status, "owned");
  assert.equal(again.phase, "effect-uncertain", "ownership stays fixed until heal reconciles evidence");
});

/* ============================ E-AC7 · E3 ============================ */

test("F7 after undo the owner stays durable, B stays duplicate, and unrelated state is preserved", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, acquireInput({ claimId: "A" }));
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 1 });
  actor.flags.ak5e.note = "later edit";
  const key = eventKeyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  const doc = actor.items.get(eventDocId(key));
  await doc.update({ [`${EVENT_PATH}.phase`]: "undone" }); // Core U's undo evidence

  const reloaded = client(new Map([[actor.uuid, actor.server]]));
  reloaded.flags = structuredClone(actor.flags);
  reloaded.flags.ak5e.note = actor.flags.ak5e.note;
  const b = await acquire(reloaded, acquireInput({ claimId: "B" }));
  assert.equal(b.status, "duplicate");
  assert.equal(b.ownerClaimId, "A");
  const a = await acquire(reloaded, acquireInput({ claimId: "A" }));
  assert.equal(a.status, "owned");
  assert.equal(a.phase, "undone");

  const refused = await S.publishCasterReceipt(reloaded, receipt({ id: "rB", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 9 });
  assert.equal(refused.status, S.PENDING_COORDINATION);
  assert.equal(refused.credit.share, 0);
  assert.equal(reloaded.flags.ak5e.artsPoints.value, 1, "undo removal is not re-credited");
  assert.equal(reloaded.flags.ak5e.note, "later edit", "unrelated later changes survive");
});

/* ============================ E-AC8 · E4 ============================ */

test("F8 true events stay distinct across event, world, actor, command and explicit target", async () => {
  setup();
  const server = makeServer();
  const actor = client(server);
  const owned = [];
  owned.push(await acquire(actor, acquireInput({ claimId: "e1a", eventId: "e1" })));
  owned.push(await acquire(actor, acquireInput({ claimId: "e2a", eventId: "e2" })));
  game.world = { id: "w2" };
  owned.push(await acquire(actor, acquireInput({ claimId: "e1w2", eventId: "e1" })));
  game.world = { id: "w1" };
  owned.push(await acquire(actor, acquireInput({ claimId: "e1cmd", eventId: "e1", command: "coreOtherCommit" })));
  owned.push(await acquire(actor, acquireInput({ claimId: "e1t", eventId: "e1", targetIdentity: "Actor.target1" })));
  const other = client(server, { id: "caster-two" });
  owned.push(await acquire(other, acquireInput({ claimId: "e1b", eventId: "e1" })));
  assert.equal(owned.every(result => result.status === "owned"), true);
  const keys = owned.map(result => JSON.stringify(result.eventKey));
  assert.equal(new Set(keys).size, keys.length, "every distinct tuple has its own key");
  // A different claim for the same actor-wide event remains a duplicate, whatever its selection data.
  const dup = await acquire(actor, acquireInput({ claimId: "e1dup", eventId: "e1" }));
  assert.equal(dup.status, "duplicate");
  assert.equal(dup.ownerClaimId, "e1a");
});

/* ============================ E-AC9 · E1/E5 ============================ */

test("F9 rejects malformed identity and binding, conflicts on collision, and stays pending on unreadable authority", async () => {
  setup();
  const server = makeServer();
  const actor = client(server);

  const invalid = [
    [{ claimId: "" }, /claim id/i],
    [{ command: "" }, /command/i],
    [{ eventId: "" }, /event id/i],
    [{ targetIdentity: [] }, /target identity/i],
    [{ targetIdentity: "__proto__" }, /target identity/i],
    [{ targetIdentity: "has space" }, /target identity/i],
    [{ choiceBinding: "" }, /choice binding/i],
    [{ choiceBinding: "not json" }, /choice binding/i],
    [{ choiceBinding: '{"choice":"x","amount":7}' }, /canonical/i],
    [{ choiceBinding: '{"__proto__":1}' }, /unsafe key/i],
  ];
  for (const [patch, pattern] of invalid) {
    await assert.rejects(acquire(actor, acquireInput(patch)), pattern);
  }
  assert.equal(docsOf(actor).length, 0, "invalid input creates no ownership record");

  game.world = {};
  await assert.rejects(acquire(actor, acquireInput()), /world id/i);
  game.world = { id: "w1" };

  const packed = client(server);
  packed.pack = "ak5e.casters";
  await assert.rejects(acquire(packed, acquireInput()), /compendium/i);

  // Hash/index collision: the id is already held by a different tuple.
  const key = eventKeyOf("w1", "e1", "coreDamageCommit", actor.uuid, null);
  const id = eventDocId(key);
  actor.server.set(id, {
    _id: id, name: "collision", type: "loot",
    flags: { ak5e: { [EVENT_FLAG]: {
      version: 1, eventKey: ["w1", "e9", "coreDamageCommit", JSON.stringify([actor.uuid, null])],
      worldId: "w1", eventId: "e9", command: "coreDamageCommit",
      targetKey: JSON.stringify([actor.uuid, null]), actorUuid: actor.uuid,
      targetIdentity: null, claimId: "other", choiceBinding: binding(), phase: "acquired",
    } } },
    system: {},
  });
  const collision = await acquire(actor, acquireInput());
  assert.equal(collision.status, "conflict");
  assert.equal(collision.ownerClaimId, "other", "a collision is never aliased to the new tuple");

  // Corrupt existing evidence stays pending, never owned.
  const corruptKey = eventKeyOf("w1", "e2", "coreDamageCommit", actor.uuid, null);
  const corruptId = eventDocId(corruptKey);
  actor.server.set(corruptId, { _id: corruptId, flags: { ak5e: { [EVENT_FLAG]: { eventKey: "broken" } } } });
  const corrupt = await acquire(actor, acquireInput({ claimId: "c9", eventId: "e2" }));
  assert.equal(corrupt.status, S.PENDING_COORDINATION);

  // An unavailable authority returns pending, not owned.
  const unavailable = client(makeServer());
  unavailable.clientSetFail(true);
  const failure = await acquire(unavailable, acquireInput({ claimId: "c8" }));
  assert.equal(failure.status, S.PENDING_COORDINATION);
  assert.equal(failure.ownerClaimId, null);
});

/* ============================ E-AC10 · E5/E6 ============================ */

test("F10 legacy four-call facade is unchanged, needs no GM, and opts in only through the gate", async () => {
  setupFoundryGlobals({ user: { id: "player", isGM: false, targets: new Set() } });
  game.world = { id: "w1" };
  assert.deepEqual(Object.keys(S).filter(key => typeof S[key] === "function").sort(),
    ["healCasterClaims", "publishCasterReceipt", "readCasterReceipts", "reserveCasterClaim"]);
  assert.equal(game.user.isGM, false, "the gate is exercised without GM presence");

  const actor = client(makeServer());
  const legacy = await S.reserveCasterClaim(actor, intent({ id: "L" }));
  assert.equal(legacy.status, S.RESERVED, "an ungated legacy claim still reserves");
  const settled = await S.publishCasterReceipt(actor, receipt({ id: "rL", claimId: "L", requester: "player" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(settled.credit.share, 1);
  const replay = await S.publishCasterReceipt(actor, receipt({ id: "rL", claimId: "L", requester: "player" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(replay.replayed, true);
  const healed = await S.healCasterClaims(actor, { eventId: "e1" });
  assert.equal(healed.scanned, 1);

  const gated = await acquire(actor, acquireInput({ claimId: "G" }));
  assert.equal(gated.status, "owned", "an owned Actor works without an active GM");
  for (const file of ["../scripts/caster-safety-kernel.mjs"]) {
    const text = source(file);
    assert.ok(!/game\.user\.isGM|activeGM/.test(text), `${file} must not fence on GM presence`);
  }
});

/* ============================ E-AC11 · E3/E6 ============================ */

test("F11 publish and heal never credit a nonowner or reassign a settled owner; heal is idempotent", async () => {
  setup();
  const actor = client(makeServer());
  await acquire(actor, acquireInput({ claimId: "A" }));
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const settled = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(settled.credit.share, 1);

  // A fabricated second claim that claims the same underlying event cannot settle or gain credit.
  const state = actor.flags.ak5e.casterSafety;
  const scopeKey = Object.keys(state.scopes)[0];
  const bClaim = {
    id: "B", requester: "owner", actorUuid: actor.uuid, command: "coreDamageCommit", eventId: "e1",
    parentId: null, itemId: null, activityId: null, level: 3, targets: [], readings: {}, overrides: [],
    worldId: "w1", scopeKey, targetKey: "*", fingerprint: "different", status: "reserved", terminal: null,
    seq: 2, anchor: { seq: 2, eventId: "e1" }, receiptId: null, sealed: false, sealedAnchor: null,
    watermark: null, share: 0, credit: { credited: false, share: 0 }, conflicts: [], reason: null, revision: 1,
  };
  state.claims[claimKey("B")] = bClaim;
  const refused = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 4 });
  assert.equal(refused.status, S.PENDING_COORDINATION);
  assert.equal(refused.credit.share, 0);
  assert.equal(actor.flags.ak5e.artsPoints.value, 1, "no second credited settlement");

  await S.healCasterClaims(actor, { eventId: "e1" });
  const second = await S.healCasterClaims(actor, { eventId: "e1" });
  const third = await S.healCasterClaims(actor, { eventId: "e1" });
  assert.deepEqual(third.claims, second.claims, "repeated heal is idempotent once converged");
  const owners = docsOf(actor).map(raw => raw.flags.ak5e[EVENT_FLAG].claimId);
  assert.deepEqual(owners, ["A"], "the settled owner is never reassigned");
});
