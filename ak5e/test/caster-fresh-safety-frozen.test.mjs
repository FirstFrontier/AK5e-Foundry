/**
 * CS — FROZEN contract tests for the fresh Caster base safety rebuild.
 *
 * Drafted from PLAN.md R3-R4 / the CS package oracle, NOT from the candidate implementation:
 *   - admission-prefix validation slots 1..H from the acknowledged counter;
 *   - deterministic lowest-(seq, claimId) anchor;
 *   - sealed settlement with a terminal superseded record;
 *   - acknowledged writes (a write the document did not keep is not credited);
 *   - atomic-vs-partial materialisation through the write-ahead outbox;
 *   - idempotent heal;
 *   - explicit registration (importing wires nothing).
 *
 * Harness: repo node:test conventions, setupFoundryGlobals/createTestActor from
 * base-classes-fixture.mjs. Production deliberately has NO isGM/activeGM/game.users references.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setupFoundryGlobals, createTestActor, setPropertyByPath } from "./base-classes-fixture.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";
import * as S from "../scripts/caster-base-safety.mjs";
import { createCasterSafetyKernel, registerCasterSafety, SUPERSEDED } from "../scripts/caster-safety-kernel.mjs";

const P = "flags.ak5e.casterSafety";
const claimKey = id => opaqueKey(`claim:${id}`);
const st = actor => actor.flags.ak5e.casterSafety ?? {};
const types = file => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

function env({ userId = "owner", worldId = "w1", ack = true } = {}) {
  setupFoundryGlobals({ user: { id: userId, targets: new Set() } });
  game.world = { id: worldId };
  const actor = createTestActor({ id: "caster" });
  actor.writes.length = 0;
  game.actors.set(actor.uuid, actor);
  const base = actor.update.bind(actor);
  actor.update = async (changes, options) => {
    if (actor.crashWhen?.(changes)) { actor.crashWhen = null; throw new Error("injected crash"); }
    if (actor.rewriteWhen) changes = actor.rewriteWhen(changes) ?? changes;
    if (!ack) return false;
    return base(changes, options);
  };
  return { actor };
}

function wire(actors) {
  for (const actor of actors) {
    const base = actor.update.bind(actor);
    actor.update = async (changes, options) => {
      const result = await base(changes, options);
      for (const other of actors) if (other !== actor)
        for (const [path, value] of Object.entries(changes)) setPropertyByPath(other, path, value);
      return result;
    };
  }
}

const intent = (o = {}) => ({ id: "c1", command: "cast", eventId: "e1", level: 3, ...o });
const receipt = (o = {}) => ({ id: "r1", claimId: "c1", confirmed: true, requester: "owner", ...o });
const writesFor = (actor, from = 0) => actor.writes.slice(from).map(w => w.changes);
const alloc = (actor, scopeKey, id) => st(actor).scopes?.[scopeKey]?.allocations?.[claimKey(id)];

/* ============================ A. surface / registration ============================ */

test("CSF01 four public calls and four constants; kernel is explicit and inert on import", () => {
  assert.deepEqual(Object.keys(S).filter(k => typeof S[k] === "function").sort(),
    ["healCasterClaims", "publishCasterReceipt", "readCasterReceipts", "reserveCasterClaim"]);
  assert.deepEqual(Object.keys(S).filter(k => typeof S[k] !== "function").sort(),
    ["CASTER_SAFETY_FLAG", "PENDING_COORDINATION", "RESERVED", "SETTLED"]);
  const kernel = createCasterSafetyKernel({ flag: "casterSafety", label: "Caster" });
  const target = {};
  assert.deepEqual(registerCasterSafety({ kernel, target }), { registered: true, api: Object.freeze(target.casterSafety) });
  assert.equal(Object.isFrozen(target.casterSafety), true);
  assert.equal(registerCasterSafety({ kernel, target }).registered, false, "second registration is inert");
  assert.equal(typeof target.casterSafety.reserve, "function");
});

test("CSF02 neither production file references a GM-presence fence", () => {
  for (const file of ["../scripts/caster-base-safety.mjs", "../scripts/caster-safety-kernel.mjs"]) {
    const source = types(file);
    for (const forbidden of ["isGM", "activeGM", "game.users", "game.user.isGM"]) {
      assert.ok(!source.includes(forbidden), `${file} must not reference ${forbidden}`);
    }
  }
});

/* ============================ B. admission prefix ============================ */

test("CSF03 deterministic anchor and terminal superseded under a shared document", async () => {
  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: "w1" };
  const a = createTestActor({ id: "caster" }), b = createTestActor({ id: "caster" });
  for (const actor of [a, b]) {
    actor.writes.length = 0; game.actors.set(actor.uuid, actor);
    const base = actor.update.bind(actor);
    actor.update = async (changes, options) => {
      const result = await base(changes, options);
      for (const other of [a, b]) if (other !== actor)
        for (const [path, value] of Object.entries(changes)) setPropertyByPath(other, path, value);
      return result;
    };
  }
  const ra = await S.reserveCasterClaim(a, intent({ id: "A" }));
  const rb = await S.reserveCasterClaim(b, intent({ id: "B" }));
  assert.equal(ra.status, S.RESERVED);
  assert.equal(ra.anchor.seq, 1);
  assert.equal(rb.status, S.PENDING_COORDINATION);
  assert.equal(rb.terminal, SUPERSEDED, "the losing reservation is terminal superseded");
  assert.equal(rb.anchor, null);
  assert.deepEqual(rb.conflicts, ["A"]);
  assert.equal(st(b).seq, 2, "H is the acknowledged admission counter");
  assert.equal(alloc(b, ra.claim.scopeKey, "A").status, "reserved");
  assert.equal(alloc(b, ra.claim.scopeKey, "B").status, "superseded");
  assert.equal(st(b).terminals[claimKey("B")].supersededBy, "A");
});

test("CSF04 sealed settlement: the anchor settles once and the loser can never settle", async () => {
  const { actor } = env();
  const a = await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const b = await S.reserveCasterClaim(actor, intent({ id: "B" }));
  assert.equal(b.terminal, SUPERSEDED);
  const n = actor.writes.length;
  const refused = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(refused.status, S.PENDING_COORDINATION);
  assert.equal(refused.terminal, SUPERSEDED);
  assert.equal(refused.settled, false);
  assert.equal(refused.credit.share, 0);
  assert.equal(actor.writes.length, n, "a superseded claim writes nothing");
  assert.equal(actor.flags.ak5e.artsPoints, undefined, "no dependent effect");
  const pa = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(pa.credit.share, 1);
  assert.equal(pa.credit.credited, true);
  assert.equal(actor.flags.ak5e.artsPoints.value, 1);
  assert.equal(st(actor).claims[claimKey("A")].sealed, true);
  assert.deepEqual(st(actor).claims[claimKey("A")].sealedAnchor, a.anchor);
  assert.equal((await S.readCasterReceipts(actor)).length, 1, "one receipt, one roll");
});

test("CSF05 H2 failures: each pending, share 0, no write, no refund", async () => {
  const make = async () => {
    const { actor } = env();
    await S.reserveCasterClaim(actor, intent({ id: "A" }));
    actor.flags.ak5e.artsPoints = { value: 4 };
    return actor;
  };
  const cases = [
    ["missing issued slot", actor => {
      const scope = Object.keys(st(actor).scopes)[0];
      delete actor.flags.ak5e.casterSafety.scopes[scope].seqs["1"];
      delete actor.flags.ak5e.casterSafety.scopes[scope].allocations[claimKey("A")];
    }],
    ["duplicate sequence", actor => {
      const scope = Object.keys(st(actor).scopes)[0];
      actor.flags.ak5e.casterSafety.scopes.other = {
        allocations: { [claimKey("ghost")]: { claimId: "ghost", eventId: "e9", seq: 1, status: "cancelled" } },
        seqs: { 1: claimKey("ghost") } };
      actor.flags.ak5e.casterSafety.claims[claimKey("ghost")] = { id: "ghost", eventId: "e9", command: "cast", scopeKey: "other", seq: 1, status: "pending-coordination" };
    }],
    ["unindexed allocation", actor => {
      const scope = Object.keys(st(actor).scopes)[0];
      delete actor.flags.ak5e.casterSafety.scopes[scope].seqs["1"];
    }],
    ["unreadable evidence", actor => {
      delete actor.flags.ak5e.casterSafety.claims[claimKey("A")];
    }],
    ["other-scope open lower allocation", actor => {
      // A second live reservation at a lower issued slot, in another scope, never closed.
      actor.flags.ak5e.casterSafety.seq = 2;
      actor.flags.ak5e.casterSafety.claims[claimKey("X")] = { id: "X", eventId: "e2", command: "cast", scopeKey: "scopeX",
        seq: 1, status: "reserved", anchor: { seq: 1, eventId: "e2" }, targets: [] };
      actor.flags.ak5e.casterSafety.scopes.scopeX = {
        allocations: { [claimKey("X")]: { claimId: "X", eventId: "e2", seq: 1, status: "reserved" } }, seqs: { 1: claimKey("X") } };
      // Move A to slot 2 so the open slot 1 is strictly lower than A.
      const scope = Object.keys(st(actor).scopes)[0];
      delete actor.flags.ak5e.casterSafety.scopes[scope].seqs["1"];
      actor.flags.ak5e.casterSafety.scopes[scope].seqs["2"] = claimKey("A");
      actor.flags.ak5e.casterSafety.scopes[scope].allocations[claimKey("A")].seq = 2;
      actor.flags.ak5e.casterSafety.claims[claimKey("A")].seq = 2;
      actor.flags.ak5e.casterSafety.claims[claimKey("A")].anchor = { seq: 2, eventId: "e1" };
    }]
  ];
  for (const [name, corrupt] of cases) {
    const actor = await make();
    corrupt(actor);
    const n = actor.writes.length;
    const out = await S.publishCasterReceipt(actor, receipt({ claimId: "A" }), { "flags.ak5e.artsPoints.value": 1 });
    assert.equal(out.status, S.PENDING_COORDINATION, `${name}: pending`);
    assert.equal(out.credit.share, 0, `${name}: share 0`);
    assert.equal(out.settled, false, `${name}: not settled`);
    assert.equal(actor.writes.length, n, `${name}: no dependent write`);
    assert.equal(actor.flags.ak5e.artsPoints.value, 4, `${name}: AP unchanged, no refund`);
    assert.equal((await S.readCasterReceipts(actor)).length, 0, `${name}: no receipt`);
    const heal = await S.healCasterClaims(actor);
    if (name !== "other-scope open lower allocation") {
      assert.equal(heal.sealed, false, `${name}: heal reports the unverifiable prefix`);
      assert.equal(heal.failed, 1);
    }
    assert.equal(actor.flags.ak5e.artsPoints.value, 4, `${name}: heal spends nothing`);
  }
});

test("CSF06 a valid indexed terminal record in another scope closes the prefix", async () => {
  const { actor } = env();
  await S.reserveCasterClaim(actor, intent({ id: "A", eventId: "e1" }));
  const pa = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 3 });
  assert.equal(pa.credit.share, 1);
  const rb = await S.reserveCasterClaim(actor, intent({ id: "B", eventId: "e2" }));
  assert.equal(rb.status, S.RESERVED, "a terminal other-scope slot does not block a fresh scope");
  assert.equal(st(actor).seq, 2);
  const pb = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 0 });
  assert.equal(pb.status, S.SETTLED);
  assert.equal(pb.watermark, 2);
  assert.equal(pb.credit.share, 1);
});

/* ============================ C. acknowledged writes / atomicity ============================ */

test("CSF07 acknowledged writes: a planned write the document did not keep earns no share", async () => {
  const { actor } = env();
  await S.reserveCasterClaim(actor, intent());
  actor.rewriteWhen = changes => {
    const copy = { ...changes };
    for (const key of Object.keys(copy)) if (key.startsWith("flags.ak5e.artsPoints")) delete copy[key];
    return copy;
  };
  const out = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(out.status, "conflict");
  assert.equal(out.credit.share, 0);
  assert.equal(out.credit.credited, false);
  assert.equal(actor.flags.ak5e.artsPoints, undefined, "the dropped write was never materialised");
  const stored = (await S.readCasterReceipts(actor)).find(entry => entry.id === "r1");
  assert.equal(stored.status, "conflict");
  assert.equal(stored.credit.share, 0);
});

test("CSF08 atomic vs partial materialisation: crash leaves no partial effect; heal adopts once", async () => {
  const { actor } = env();
  await S.reserveCasterClaim(actor, intent());
  actor.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 }), /injected crash/);
  assert.equal(actor.flags.ak5e.artsPoints, undefined, "no partial first write");
  assert.equal(actor.flags.ak5e.caster, undefined, "no partial second write");
  assert.equal(Object.keys(st(actor).receiptsOut).length, 1, "exactly one write-ahead stub");
  assert.equal((st(actor).receipts ?? []).length, 0, "the merged receipt array is not partially written");
  const n = actor.writes.length;
  const heal = await S.healCasterClaims(actor);
  assert.ok(heal.claims.some(entry => entry.action === "adopted-outbox"));
  assert.equal(actor.flags.ak5e.artsPoints.value, 1);
  assert.equal(actor.flags.ak5e.caster.roll, 3);
  assert.equal(actor.writes.length, n + 1, "adoption applies the whole plan atomically in one update");
  const w = actor.writes.length;
  await S.healCasterClaims(actor);
  assert.equal(actor.writes.length, w, "heal is idempotent");
});

test("CSF09 partial materialisation is ambiguous, never blindly completed", async () => {
  const { actor } = env();
  await S.reserveCasterClaim(actor, intent());
  actor.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 }), /injected crash/);
  actor.flags.ak5e.artsPoints = { value: 1 };             // one path landed, the other did not
  const n = actor.writes.length;
  const heal = await S.healCasterClaims(actor);
  assert.ok(heal.claims.some(entry => entry.action === "ambiguous-outbox"));
  assert.equal(heal.claims.find(entry => entry.action === "ambiguous-outbox").status, S.PENDING_COORDINATION);
  assert.equal(actor.writes.length, n, "ambiguous heal writes nothing");
  assert.equal(actor.flags.ak5e.artsPoints.value, 1, "the partial value is preserved");
  assert.equal(actor.flags.ak5e.caster, undefined, "the missing write is not invented");
  assert.equal(st(actor).claims[claimKey("c1")].status, S.RESERVED);
});

/* ============================ D. idempotence / reconnect ============================ */

test("CSF10 identical retry resumes the same anchor and heal is idempotent after settlement", async () => {
  const { actor } = env();
  const a = await S.reserveCasterClaim(actor, intent({ targets: ["Token.t2", "Token.t1"] }));
  const n = actor.writes.length;
  const b = await S.reserveCasterClaim(actor, intent({ targets: ["Token.t2", "Token.t1"] }));
  assert.equal(b.resumed, true);
  assert.deepEqual(b.anchor, a.anchor);
  assert.equal(actor.writes.length, n, "resume writes nothing");
  const p = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(p.credit.share, 1);
  delete st(actor).card;
  const h1 = await S.healCasterClaims(actor);
  assert.equal(h1.repaired, 1);
  const w = actor.writes.length;
  const h2 = await S.healCasterClaims(actor);
  assert.equal(actor.writes.length, w, "second heal writes nothing");
  assert.deepEqual(h2.claims.filter(entry => entry.claimId).map(entry => [entry.claimId, entry.status, entry.action]),
    h1.claims.filter(entry => entry.claimId).map(entry => [entry.claimId, entry.status, entry.action]));
});

test("CSF11 deterministic tie-break: the lexicographically lower claim ID survives", async () => {
  const { actor } = env();
  const a = await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const b = await S.reserveCasterClaim(actor, intent({ id: "B" }));
  assert.ok(a.anchor, "A holds the anchor");
  assert.equal(b.terminal, SUPERSEDED);
  // A reconnect-shaped duplicate state (no scope index) still names one deterministic survivor.
  const converged = createTestActor({ id: "caster2" });
  converged.writes.length = 0;
  converged.flags.ak5e.casterSafety = {
    seq: 1,
    claims: {
      [claimKey("Z")]: { id: "Z", eventId: "e1", command: "cast", targets: [], seq: 1, anchor: { seq: 1, eventId: "e1" }, status: "reserved" },
      [claimKey("A")]: { id: "A", eventId: "e1", command: "cast", targets: [], seq: 1, anchor: { seq: 1, eventId: "e1" }, status: "reserved" }
    },
    receipts: [], receiptsOut: {}
  };
  const heal = await S.healCasterClaims(converged);
  const survivors = Object.values(st(converged).claims).filter(claim => claim.status === "reserved" && claim.anchor).map(claim => claim.id);
  assert.deepEqual(survivors, ["A"], "lowest claim ID wins the tie deterministically");
  assert.equal(heal.claims.find(entry => entry.claimId === "Z").terminal, SUPERSEDED);
  assert.equal(heal.claims.find(entry => entry.claimId === "Z").status, S.PENDING_COORDINATION);
});
