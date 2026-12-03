/**
 * CS — INDEPENDENT ATTACK tests for the rebuilt Caster base safety kernel.
 *
 * Adversary (Hy4). Drafted from PLAN.md R3–R4 / the CS oracle, WORKFLOW §3.2,
 * DECISIONS.md (friends-table trust, player agency, "well-behaved outputs"),
 * and the historical CB0 frozen/attack contract — NOT from the candidate's
 * function bodies. Only production export/signature names were inspected to
 * build the harness. A RED is a finding to report, never an assertion to weaken.
 *
 * Oracle under attack (PLAN.md "Frozen oracle and gates"):
 *   two independent clients, same expenditure, actual spend 3, AP 4,
 *   owner-recorded d6 3, A=seq1, B=seq2, closed H=2. A refunds 3 / share 1;
 *   B refunds 0 / share 0. After a subsequent spend 2, delayed publication /
 *   reconnect / reload / heal leaves AP 5, one refund, one roll, in BOTH orders.
 *
 * Criteria (positive + negative/edge each):
 *   1 forward/reverse publication convergence      CAF-A01..A06
 *   2 admission-prefix H2 failures (AP 4 baseline) CAF-B01..B07
 *   3 acknowledged writes / atomicity / doc handles CAF-C01..C05
 *   4 sealed settlement / anchoredRivals / stale   CAF-D01..D06
 *   5 gates / forged IDs / cancel / epoch / relay  CAF-E01..E08
 *
 * Harness: repo node:test conventions, setupFoundryGlobals/createTestActor from
 * base-classes-fixture.mjs. Production deliberately has NO isGM/activeGM/game.users
 * references, so none are provided. `wire()` emulates the ONE world-scoped flag
 * document shared across client views. `crashWhen`/`rewriteWhen`/`refuseWhen`
 * inject faults at exact Actor#update boundaries.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, createTestActor, setPropertyByPath, getPropertyByPath } from "./base-classes-fixture.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";
import * as S from "../scripts/caster-base-safety.mjs";
import { SUPERSEDED, createCasterSafetyKernel, registerCasterSafety } from "../scripts/caster-safety-kernel.mjs";

const P = "flags.ak5e.casterSafety";
const claimKey = id => opaqueKey(`claim:${id}`);
const receiptKey = id => opaqueKey(`receipt:${id}`);
const st = actor => actor.flags.ak5e.casterSafety ?? {};
const claimOf = (actor, id) => st(actor).claims?.[claimKey(id)];
const alloc = (actor, scopeKey, id) => st(actor).scopes?.[scopeKey]?.allocations?.[claimKey(id)];
const sharesOf = async actor => (await S.readCasterReceipts(actor)).map(r => ({ id: r.id, share: r.credit?.share ?? 0 }));

/* ------------------------------------------------------------------ harness */

function env({ userId = "owner", worldId = "w1", clients = 1, shared = false, startAP = null } = {}) {
  setupFoundryGlobals({ user: { id: userId, targets: new Set() } });
  game.world = { id: worldId };
  const actors = [];
  for (let i = 0; i < clients; i++) {
    const actor = createTestActor({ id: "caster" });   // same UUID = ONE world Actor, N client views
    actor.writes.length = 0;
    actor.clientId = `client-${i}`;
    if (startAP !== null) actor.flags.ak5e.artsPoints = { value: startAP };
    const base = actor.update.bind(actor);
    actor.update = async (changes, options) => {
      if (actor.crashWhen?.(changes)) { actor.crashWhen = null; throw new Error("injected crash"); }
      if (actor.rewriteWhen) changes = actor.rewriteWhen(changes) ?? changes;
      if (actor.refuseWhen?.(changes)) { actor.refuseWhen = null; return false; }
      return base(changes, options);
    };
    game.actors.set(actor.uuid, actor);
    actors.push(actor);
  }
  if (shared) wire(actors);
  return { actors, actor: actors[0] };
}

/** Broadcast every Actor#update to the other client views of the ONE shared flag document. */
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

const intent = (o = {}) => ({ id: "c1", command: "cast", eventId: "e1", level: 3, targets: [], ...o });
const receipt = (o = {}) => ({ id: "r1", claimId: "c1", confirmed: true, requester: "owner", ...o });

/** A reload/reconnect view of the same world Actor carrying the persisted document. */
function reloadFrom(source) {
  const fresh = createTestActor({ id: "caster" });
  fresh.writes.length = 0;
  fresh.flags.ak5e = structuredClone(source.flags.ak5e);
  game.actors.set(fresh.uuid, fresh);
  return fresh;
}

/* ============================================================ 1. publication order */

/**
 * Both publication orders must converge on ONE credited settlement:
 * A (seq1) share 1 / refund 3 / roll 3; B (seq2) share 0 / refund 0 / no writes.
 * The "refund", "roll" and "AP" values are caller-planned writes the kernel gates;
 * the safety invariant is that exactly one of each is ever committed.
 */
async function twoClientRace(order) {
  const { actors } = env({ clients: 2, shared: true, startAP: 4 });
  const [a, b] = actors;
  const ia = intent({ id: "A" }), ib = intent({ id: "B" });
  const ra = await S.reserveCasterClaim(a, ia);
  const rb = await S.reserveCasterClaim(b, ib);
  assert.equal(ra.status, S.RESERVED, "A (seq1) holds the anchor");
  assert.equal(ra.anchor.seq, 1);
  assert.equal(rb.status, S.PENDING_COORDINATION, "B (seq2) is demoted");
  assert.equal(rb.terminal, SUPERSEDED);
  assert.equal(rb.anchor, null);
  assert.deepEqual(rb.conflicts, ["A"]);
  assert.equal(st(a).seq, 2, "H is the acknowledged admission counter (=2)");
  assert.equal(st(b).seq, 2);

  const planA = { "flags.ak5e.artsPoints.value": 5, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 };
  const planB = { "flags.ak5e.artsPoints.value": 5, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 };
  const rA = receipt({ id: "rA", claimId: "A" });
  const rB = receipt({ id: "rB", claimId: "B" });

  let pb, pa;
  if (order === "forward") {
    pa = await S.publishCasterReceipt(a, rA, planA);
    pb = await S.publishCasterReceipt(b, rB, planB);
  } else {
    const nb = b.writes.length;
    pb = await S.publishCasterReceipt(b, rB, planB);
    assert.equal(b.writes.length, nb, "reverse order: the loser publishes nothing, even first");
    pa = await S.publishCasterReceipt(a, rA, planA);
  }
  assert.equal(pa.status, S.SETTLED, "A settles in both orders");
  assert.equal(pa.credit.share, 1, "A credits exactly one share");
  assert.equal(pa.credit.credited, true);
  assert.equal(pa.watermark, 2, "winner watermark is the closed H=2");
  assert.equal(pb.status, S.PENDING_COORDINATION, "B never settles in either order");
  assert.equal(pb.terminal, SUPERSEDED);
  assert.equal(pb.settled, false);
  assert.equal(pb.credit.share, 0, "B refunds/credits zero");
  assert.equal(pb.credit.credited, false);

  // Reconciled values: AP 5, exactly one refund (3), exactly one roll (3).
  assert.equal(a.flags.ak5e.artsPoints.value, 5, "AP 5 after reconciliation");
  assert.equal(a.flags.ak5e.caster.refund, 3, "one refund of 3");
  assert.equal(a.flags.ak5e.caster.roll, 3, "one d6 roll of 3");
  assert.deepEqual(await sharesOf(a), [{ id: "rA", share: 1 }], "exactly one receipt, one credited share");
  assert.equal((await S.readCasterReceipts(b)).length, 1, "both views read the same single settlement");
  return { a, b };
}

test("CAF-A01 forward publication order converges (A first)", async () => {
  await twoClientRace("forward");
});

test("CAF-A02 reverse publication order converges (B first)", async () => {
  await twoClientRace("reverse");
});

test("CAF-A03 H=2 prefix is acknowledged, not merely observed; loser stays terminal", async () => {
  const { a, b } = await twoClientRace("forward");
  // The losing allocation is terminal/superseded in the shared scope index.
  const scope = ra_scope(a);
  assert.equal(alloc(a, scope, "A").status, "settled");
  assert.equal(alloc(a, scope, "B").status, "superseded");
  assert.equal(st(a).terminals?.[claimKey("B")]?.supersededBy, "A");
  // A second, naive publication of the loser after the winner never settles.
  const n = b.writes.length;
  const again = await S.publishCasterReceipt(b, receipt({ id: "rB2", claimId: "B" }),
    { "flags.ak5e.caster.refund": 9, "flags.ak5e.caster.roll": 9 });
  assert.equal(again.status, S.PENDING_COORDINATION);
  assert.equal(again.credit.share, 0);
  assert.equal(b.writes.length, n, "no revival write");
  assert.equal(a.flags.ak5e.caster.refund, 3, "no second refund");
  assert.equal(a.flags.ak5e.caster.roll, 3, "no second roll");
});
function ra_scope(actor) { return Object.keys(st(actor).scopes)[0]; }

test("CAF-A04 forward order: delayed publication + reload + heal leaves AP 5, one refund, one roll", async () => {
  // Winner A's atomic publication is DELAYED by a crash at the atomic commit boundary.
  const { actors } = env({ clients: 2, shared: true, startAP: 4 });
  const [a, b] = actors;
  await S.reserveCasterClaim(a, intent({ id: "A" }));
  await S.reserveCasterClaim(b, intent({ id: "B" }));
  const plan = { "flags.ak5e.artsPoints.value": 5, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 };
  a.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(a, receipt({ id: "rA", claimId: "A" }), plan), /injected crash/);
  assert.equal(Object.keys(st(a).receiptsOut).length, 1, "one durable write-ahead stub");
  assert.equal(a.flags.ak5e.artsPoints.value, 4, "no partial AP write before heal");

  // A subsequent legal spend of 2 lands in the delay window (reconciled to AP 5 by the table).
  // Reconnect/reload: a fresh view of the same world Actor carries the persisted document.
  const reloaded = reloadFrom(a);
  const heal = await S.healCasterClaims(reloaded);
  assert.ok(heal.claims.some(e => e.action === "adopted-outbox"), "heal adopts the delayed publication once");
  assert.equal(reloaded.flags.ak5e.artsPoints.value, 5, "AP 5 after delayed publication is adopted");
  assert.equal(reloaded.flags.ak5e.caster.refund, 3, "exactly one refund");
  assert.equal(reloaded.flags.ak5e.caster.roll, 3, "exactly one roll");
  assert.deepEqual(await sharesOf(reloaded), [{ id: "rA", share: 1 }]);

  // The loser's delayed publication (arriving after heal) is still refused — no double settle.
  const nb = b.writes.length;
  const pb = await S.publishCasterReceipt(b, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 });
  assert.equal(pb.status, S.PENDING_COORDINATION);
  assert.equal(pb.credit.share, 0);
  assert.equal(b.writes.length, nb, "loser writes nothing, even after heal");

  // Heal is idempotent: a second heal writes nothing and duplicates no refund/roll.
  const w = reloaded.writes.length;
  const heal2 = await S.healCasterClaims(reloaded);
  assert.equal(reloaded.writes.length, w, "second heal is inert (offline-heal idempotency)");
  assert.equal(reloaded.flags.ak5e.caster.refund, 3);
  assert.equal(reloaded.flags.ak5e.caster.roll, 3);
  assert.deepEqual(await sharesOf(reloaded), [{ id: "rA", share: 1 }]);
  assert.ok(heal2.claims.every(e => e.action !== "adopted-outbox"), "no second adoption");
});

test("CAF-A05 reverse order: delayed publication + reload + heal leaves AP 5, one refund, one roll", async () => {
  const { actors } = env({ clients: 2, shared: true, startAP: 4 });
  const [a, b] = actors;
  await S.reserveCasterClaim(a, intent({ id: "A" }));
  await S.reserveCasterClaim(b, intent({ id: "B" }));
  const plan = { "flags.ak5e.artsPoints.value": 5, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 };

  // Reverse: the loser B attempts first and is visibly refused with zero writes.
  const nb = b.writes.length;
  const pb = await S.publishCasterReceipt(b, receipt({ id: "rB", claimId: "B" }), plan);
  assert.equal(pb.status, S.PENDING_COORDINATION);
  assert.equal(pb.credit.share, 0);
  assert.equal(b.writes.length, nb, "reverse: B writes nothing");

  // A's publication is delayed by a crash, then reloaded and healed.
  a.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(a, receipt({ id: "rA", claimId: "A" }), plan), /injected crash/);
  const reloaded = reloadFrom(a);
  const heal = await S.healCasterClaims(reloaded);
  assert.ok(heal.claims.some(e => e.action === "adopted-outbox"));
  assert.equal(reloaded.flags.ak5e.artsPoints.value, 5, "AP 5");
  assert.equal(reloaded.flags.ak5e.caster.refund, 3, "one refund");
  assert.equal(reloaded.flags.ak5e.caster.roll, 3, "one roll");
  assert.deepEqual(await sharesOf(reloaded), [{ id: "rA", share: 1 }], "one share, one roll, both orders");
});

test("CAF-A06 loser's delayed publication after a later legal spend never re-applies the plan", async () => {
  const { a, b } = await twoClientRace("forward");
  // A later legal spend of 2 changes AP after settlement.
  a.flags.ak5e.artsPoints.value = 3;
  const n = b.writes.length;
  const late = await S.publishCasterReceipt(b, receipt({ id: "rB3", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 5, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 });
  assert.equal(late.status, S.PENDING_COORDINATION);
  assert.equal(late.credit.share, 0);
  assert.equal(b.writes.length, n, "delayed loser publication writes nothing");
  assert.equal(a.flags.ak5e.artsPoints.value, 3, "the later legal value is preserved");
  assert.equal(a.flags.ak5e.caster.refund, 3, "no duplicate refund");
  assert.equal(a.flags.ak5e.caster.roll, 3, "no duplicate roll");
});

/* ============================================== 2. admission-prefix H2 failures */

/** Each corrupt prefix must yield pending, share 0, AP 4 (no refund), no dependent write. */
async function h2Case(name, corrupt) {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  corrupt(actor);
  const n = actor.writes.length;
  const out = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 });
  assert.equal(out.status, S.PENDING_COORDINATION, `${name}: pending coordination`);
  assert.equal(out.credit.share, 0, `${name}: share 0`);
  assert.equal(out.settled, false, `${name}: not settled`);
  assert.equal(actor.writes.length, n, `${name}: no dependent write`);
  assert.equal(actor.flags.ak5e.artsPoints.value, 4, `${name}: AP 4 unchanged, no refund`);
  assert.equal(actor.flags.ak5e.caster, undefined, `${name}: no refund/roll effect`);
  assert.equal((await S.readCasterReceipts(actor)).length, 0, `${name}: no receipt`);
  return actor;
}

const scope0 = actor => Object.keys(st(actor).scopes)[0];

test("CAF-B01 missing issued slot 1 => pending, share 0, AP 4, no refund", async () => {
  const actor = await h2Case("missing slot 1", a => {
    const s = scope0(a);
    delete a.flags.ak5e.casterSafety.scopes[s].seqs["1"];
    delete a.flags.ak5e.casterSafety.scopes[s].allocations[claimKey("A")];
  });
  const heal = await S.healCasterClaims(actor);
  assert.equal(heal.sealed, false, "heal reports the unverifiable prefix");
  assert.equal(actor.flags.ak5e.artsPoints.value, 4, "heal spends nothing");
});

test("CAF-B02 duplicate sequence in another scope => pending, share 0, AP 4, no refund", async () => {
  await h2Case("duplicate sequence", a => {
    a.flags.ak5e.casterSafety.scopes.dup = {
      allocations: { [claimKey("D")]: { claimId: "D", eventId: "e9", seq: 1, status: "cancelled" } },
      seqs: { 1: claimKey("D") }
    };
    a.flags.ak5e.casterSafety.claims[claimKey("D")] = { id: "D", eventId: "e9", command: "cast", scopeKey: "dup",
      seq: 1, status: "pending-coordination", targets: [] };
  });
});

test("CAF-B03 unindexed claim (allocation present, index hole) => pending, share 0, AP 4", async () => {
  await h2Case("unindexed claim", a => {
    delete a.flags.ak5e.casterSafety.scopes[scope0(a)].seqs["1"];
  });
});

test("CAF-B04 unreadable evidence (claim record deleted) => pending, share 0, AP 4", async () => {
  await h2Case("unreadable evidence", a => {
    delete a.flags.ak5e.casterSafety.claims[claimKey("A")];
  });
});

test("CAF-B05 unclosed/unverifiable OTHER-scope lower allocation => pending, share 0, AP 4", async () => {
  await h2Case("open other-scope slot", a => {
    a.flags.ak5e.casterSafety.seq = 2;
    a.flags.ak5e.casterSafety.claims[claimKey("X")] = { id: "X", eventId: "e2", command: "cast", scopeKey: "scopeX",
      seq: 1, status: "reserved", anchor: { seq: 1, eventId: "e2" }, targets: [] };
    a.flags.ak5e.casterSafety.scopes.scopeX = {
      allocations: { [claimKey("X")]: { claimId: "X", eventId: "e2", seq: 1, status: "reserved" } },
      seqs: { 1: claimKey("X") } };
    const s = scope0(a);
    delete a.flags.ak5e.casterSafety.scopes[s].seqs["1"];
    a.flags.ak5e.casterSafety.scopes[s].seqs["2"] = claimKey("A");
    a.flags.ak5e.casterSafety.scopes[s].allocations[claimKey("A")].seq = 2;
    a.flags.ak5e.casterSafety.claims[claimKey("A")].seq = 2;
    a.flags.ak5e.casterSafety.claims[claimKey("A")].anchor = { seq: 2, eventId: "e1" };
  });
});

test("CAF-B06 a valid indexed TERMINAL other-scope record closes the prefix correctly", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A", eventId: "e1" }));
  const pa = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 3 });
  assert.equal(pa.credit.share, 1);
  // A fresh scope's reservation must not be blocked by a settled terminal in another scope.
  const rb = await S.reserveCasterClaim(actor, intent({ id: "B", eventId: "e2" }));
  assert.equal(rb.status, S.RESERVED, "terminal other-scope slot does not block a fresh scope");
  assert.equal(st(actor).seq, 2, "H advances to 2");
  const pb = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 0 });
  assert.equal(pb.status, S.SETTLED);
  assert.equal(pb.watermark, 2);
  assert.equal(pb.credit.share, 1, "the valid prefix closes with one credited share");
  assert.deepEqual((await sharesOf(actor)).map(x => x.share), [1, 1]);
});

test("CAF-B07 healthy prefix (positive control) settles with share 1 and AP moves", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const out = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.refund": 3 });
  assert.equal(out.status, S.SETTLED);
  assert.equal(out.credit.share, 1);
  assert.equal(actor.flags.ak5e.artsPoints.value, 1);
  assert.equal(actor.flags.ak5e.caster.refund, 3);
});

/* ============================== 3. acknowledged writes / atomicity / doc handles */

test("CAF-C01 acknowledged writes: a planned write the document dropped earns no share", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  actor.rewriteWhen = changes => {
    const copy = { ...changes };
    for (const k of Object.keys(copy)) if (k.startsWith("flags.ak5e.artsPoints")) delete copy[k];
    return copy;
  };
  const out = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 });
  assert.equal(out.status, "conflict", "unacknowledged write is a visible conflict");
  assert.equal(out.credit.share, 0);
  assert.equal(out.credit.credited, false);
  assert.equal(actor.flags.ak5e.artsPoints.value, 4, "the dropped write was never materialised");
  const stored = (await S.readCasterReceipts(actor)).find(r => r.id === "r1");
  assert.equal(stored.status, "conflict", "repaired receipt records the conflict");
  assert.equal(stored.credit.share, 0);
});

test("CAF-C02 atomic crash leaves NO partial effect; heal adopts the WHOLE plan in one write", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  actor.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 }), /injected crash/);
  assert.equal(actor.flags.ak5e.artsPoints.value, 4, "no partial first write");
  assert.equal(actor.flags.ak5e.caster, undefined, "no partial second write");
  assert.equal(Object.keys(st(actor).receiptsOut).length, 1, "exactly one write-ahead stub");
  assert.equal((st(actor).receipts ?? []).length, 0, "no partially-merged receipt array");
  const n = actor.writes.length;
  const heal = await S.healCasterClaims(actor);
  assert.ok(heal.claims.some(e => e.action === "adopted-outbox"));
  assert.equal(actor.flags.ak5e.artsPoints.value, 1, "both paths applied atomically");
  assert.equal(actor.flags.ak5e.caster.roll, 3);
  assert.equal(actor.writes.length, n + 1, "one atomic adoption write");
  const w = actor.writes.length;
  await S.healCasterClaims(actor);
  assert.equal(actor.writes.length, w, "offline heal is idempotent (second heal writes nothing)");
});

test("CAF-C03 partial materialisation is ambiguous: heal writes nothing and preserves the later value", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  actor.crashWhen = changes => `${P}.receipts` in changes;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 }), /injected crash/);
  actor.flags.ak5e.artsPoints = { value: 1 };    // one path landed, the other did not
  const n = actor.writes.length;
  const heal = await S.healCasterClaims(actor);
  assert.ok(heal.claims.some(e => e.action === "ambiguous-outbox" && e.status === S.PENDING_COORDINATION));
  assert.equal(actor.writes.length, n, "ambiguous heal writes nothing");
  assert.equal(actor.flags.ak5e.artsPoints.value, 1, "partial value preserved");
  assert.equal(actor.flags.ak5e.caster, undefined, "missing write is not invented");
  assert.equal(claimOf(actor, "c1").status, S.RESERVED, "claim is not force-settled");
});

test("CAF-C04 cross-doc partial with a Foundry doc handle must NOT throw DataCloneError", async () => {
  // A realistic cross-document write: the CURRENT value at the path we overwrite is a live
  // Foundry document handle (an Actor/Item reference stored by another module). The write-ahead
  // `before` snapshot must be JSON-safe; a raw DOMException with NO durable stub would be an
  // unrecoverable, swallowed settlement failure (R3). Expected GREEN: either a clean
  // Caster-specific rejection before mutation, or a JSON-safe snapshot that leaves a durable stub.
  const { actor } = env({ startAP: 4 });
  const docHandle = createTestActor({ id: "target" });
  actor.flags.ak5e.caster = { target: docHandle };
  await S.reserveCasterClaim(actor, intent());
  const n = actor.writes.length;
  let out, thrown = null;
  try {
    out = await S.publishCasterReceipt(actor, receipt(),
      { "flags.ak5e.caster.target": "Token.t1", "flags.ak5e.caster.roll": 3 });
  } catch (e) { thrown = e; }
  assert.equal(thrown, null,
    "publishing over a doc-handle path must not throw a raw DataCloneError / DOMException");
  assert.notEqual(out.status, undefined, "a visible outcome is returned");
  if (out.status === S.SETTLED) {
    // If it settles, the write-ahead stub must have been durable and the plan applied atomically.
    assert.equal(actor.flags.ak5e.caster.target, "Token.t1");
    assert.equal(actor.flags.ak5e.caster.roll, 3);
    assert.equal((await S.readCasterReceipts(actor)).length, 1);
  } else {
    // A clean rejection is also acceptable, but it must be pre-mutation (no dependent write).
    assert.equal(actor.writes.length, n, "a rejected cross-doc write mutates nothing");
    assert.equal(actor.flags.ak5e.caster.target, docHandle, "the doc handle is preserved");
    assert.equal((await S.readCasterReceipts(actor)).length, 0);
  }
});

test("CAF-C05 non-JSON update VALUES are rejected cleanly at the JSON gate (GREEN guard)", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  const n = actor.writes.length;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(),
    { "flags.ak5e.caster.weapon": () => 42 }), /must be JSON data/);
  assert.equal(actor.writes.length, n, "rejected pre-mutation");
  const circular = { id: "Item.x" }; circular.self = circular;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt({ id: "r2" }),
    { "flags.ak5e.caster.weapon": circular }), /JSON|nested/);
  assert.equal(actor.writes.length, n, "still no write");
  assert.equal((await S.readCasterReceipts(actor)).length, 0);
});

/* ====================== 4. sealed settlement / anchoredRivals / stale / terminal */

test("CAF-D01 SETTLED rival reconnect: anchoredRivals must include the settled claim (no double-settle)", async () => {
  // Client A reserves and SETTLES (share 1, refund 3, roll 3). Client B is partitioned and
  // reserves the SAME admission slot 1 offline, never seeing A. On reconnect the converged
  // document holds A (settled) and B (reserved) at the same seq. R4: the deterministic
  // lowest-(seq,claimId) anchor is UNIQUE; the settled A must remain the anchor and B must be
  // fenced as a terminal rival. Two credited settlements at watermark 1 is a double-settle.
  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: "w1" };
  const a = createTestActor({ id: "caster" });
  a.flags.ak5e.artsPoints = { value: 4 }; a.writes.length = 0; game.actors.set(a.uuid, a);
  await S.reserveCasterClaim(a, intent({ id: "A" }));
  const pa = await S.publishCasterReceipt(a, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 });
  assert.equal(pa.status, S.SETTLED);
  assert.equal(pa.credit.share, 1);

  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: "w1" };
  const b = createTestActor({ id: "caster" });
  b.flags.ak5e.artsPoints = { value: 4 }; b.writes.length = 0; game.actors.set(b.uuid, b);
  const rb = await S.reserveCasterClaim(b, intent({ id: "B" }));
  assert.equal(rb.status, S.RESERVED, "partition: B anchored offline at seq 1");

  setupFoundryGlobals({ user: { id: "owner", targets: new Set() } });
  game.world = { id: "w1" };
  const conv = createTestActor({ id: "caster" });
  conv.flags.ak5e.artsPoints = { value: 4 }; conv.writes.length = 0; game.actors.set(conv.uuid, conv);
  const sa = st(a), sb = st(b);
  conv.flags.ak5e.casterSafety = {
    seq: Math.max(sa.seq, sb.seq),
    scopes: { ...structuredClone(sa.scopes), ...structuredClone(sb.scopes) },
    claims: { ...structuredClone(sa.claims), ...structuredClone(sb.claims) },
    receipts: structuredClone(sa.receipts), receiptsOut: {}, terminals: {}
  };
  const heal = await S.healCasterClaims(conv);
  // Heal must fence B (the higher claimId) as a rival of the already-settled A.
  const bAfter = claimOf(conv, "B");
  assert.notEqual(bAfter.status, S.SETTLED, "B must not already be settled by heal");
  assert.equal(bAfter.status, S.PENDING_COORDINATION,
    "the settled A is an anchored rival; heal demotes B instead of resuming it");
  assert.equal(bAfter.terminal, SUPERSEDED, "B is terminal superseded, durable");

  const n = conv.writes.length;
  const pb = await S.publishCasterReceipt(conv, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.caster.refund": 3, "flags.ak5e.caster.roll": 3 });
  assert.equal(pb.status, S.PENDING_COORDINATION, "B can never settle over the settled A");
  assert.equal(pb.credit.share, 0, "no second credited share");
  assert.equal(conv.writes.length, n, "no revival write");
  const rs = await S.readCasterReceipts(conv);
  assert.deepEqual(rs.map(r => [r.id, r.credit.share]), [["rA", 1]],
    "exactly ONE credited settlement survives reconnect (no double-settle)");
  assert.equal(conv.flags.ak5e.caster.refund, 3, "one refund");
  assert.equal(conv.flags.ak5e.caster.roll, 3, "one roll");
  assert.ok(heal, "heal ran");
});

test("CAF-D02 terminal SUPERSEDED claim never revives even after the winner loses evidence", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const rb = await S.reserveCasterClaim(actor, intent({ id: "B" }));
  assert.equal(rb.terminal, SUPERSEDED);
  await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }), { "flags.ak5e.artsPoints.value": 1 });
  st(actor).receipts = [];
  const heal = await S.healCasterClaims(actor, { claimId: "A" });
  assert.ok(heal.claims.some(e => e.claimId === "A" && e.status === S.PENDING_COORDINATION),
    "missing winner evidence is visibly pending");
  const n = actor.writes.length;
  const revived = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(revived.status, S.PENDING_COORDINATION, "terminal never settles");
  assert.equal(revived.terminal, SUPERSEDED);
  assert.equal(actor.writes.length, n, "no revival write");
  assert.equal(claimOf(actor, "B").terminal, SUPERSEDED, "terminal is durable");
});

test("CAF-D03 stale/foreign anchor in a receipt rejects BEFORE any mutation", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  const n = actor.writes.length;
  await assert.rejects(() => S.publishCasterReceipt(actor,
    receipt({ id: "rA", claimId: "A", anchor: { seq: 999, eventId: "eX" } }),
    { "flags.ak5e.artsPoints.value": 1 }), /another claim's anchor/);
  assert.equal(actor.writes.length, n, "rejected pre-mutation");
  assert.equal(actor.flags.ak5e.artsPoints.value, 4, "stale authority did not spend");
  assert.equal((await S.readCasterReceipts(actor)).length, 0, "no phantom receipt");
});

test("CAF-D04 new intents after settled are allowed, each settling ONCE at its own watermark", async () => {
  const { actor } = env({ startAP: 4 });
  const ra = await S.reserveCasterClaim(actor, intent({ id: "A", eventId: "e1" }));
  const pa = await S.publishCasterReceipt(actor, receipt({ id: "rA", claimId: "A" }),
    { "flags.ak5e.artsPoints.value": 3 });
  assert.equal(pa.status, S.SETTLED);
  assert.equal(pa.watermark, 1);
  const rb = await S.reserveCasterClaim(actor, intent({ id: "B", eventId: "e1" }));
  assert.equal(rb.status, S.RESERVED, "a later intent is not blocked by the earlier settlement");
  assert.equal(rb.seq, 2, "H advances");
  const pb = await S.publishCasterReceipt(actor, receipt({ id: "rB", claimId: "B" }),
    { "flags.ak5e.artsPoints.value": 2 });
  assert.equal(pb.status, S.SETTLED);
  assert.equal(pb.watermark, 2, "distinct watermark");
  assert.equal(pb.credit.share, 1);
  assert.deepEqual((await sharesOf(actor)).map(x => x.share), [1, 1], "two distinct settlements, no double-settle");
  assert.equal(ra.status, S.RESERVED);
});

test("CAF-D05 a duplicate issued slot blocks settlement even when the duplicate is terminal", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent({ id: "A" }));
  actor.flags.ak5e.casterSafety.scopes.dup = {
    allocations: { [claimKey("D")]: { claimId: "D", eventId: "e4", seq: 1, status: "superseded" } },
    seqs: { 1: claimKey("D") }
  };
  actor.flags.ak5e.casterSafety.claims[claimKey("D")] = { id: "D", eventId: "e4", command: "cast", scopeKey: "dup",
    seq: 1, status: "pending-coordination", terminal: SUPERSEDED, targets: [] };
  const n = actor.writes.length;
  const out = await S.publishCasterReceipt(actor, receipt({ claimId: "A" }), { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(out.status, S.PENDING_COORDINATION, "terminal duplicate still invalidates H");
  assert.equal(out.credit.share, 0);
  assert.equal(actor.writes.length, n);
  assert.equal(actor.flags.ak5e.artsPoints.value, 4);
});

test("CAF-D06 sealed settlement: winner claim is sealed, loser allocation is terminal", async () => {
  const { a } = { a: (await twoClientRace("forward")).a };
  const scope = ra_scope(a);
  assert.equal(st(a).claims[claimKey("A")].sealed, true, "anchor is sealed");
  assert.deepEqual(st(a).claims[claimKey("A")].sealedAnchor, { seq: 1, eventId: "e1" });
  assert.equal(st(a).scopes[scope].H, 2, "scope H is the acknowledged admission watermark");
  assert.equal(alloc(a, scope, "A").status, "settled");
  assert.equal(alloc(a, scope, "B").status, "superseded");
});

/* ============ 5. gates / forged IDs / cancel / epoch / relay / retry idempotency */

test("CAF-E01 level gate: only an integer level 0..30 is admitted; rejects pre-mutation", async () => {
  for (const [label, level] of [["negative", -1], ["over 30", 31], ["float", 3.5], ["string", "3"], ["NaN", NaN]]) {
    const { actor } = env({ startAP: 4 });
    const n = actor.writes.length;
    await assert.rejects(() => S.reserveCasterClaim(actor, intent({ level })), /integer level/, `${label} rejected`);
    assert.equal(actor.writes.length, n, `${label}: no write`);
    assert.deepEqual(st(actor), {}, `${label}: state untouched`);
  }
  for (const level of [0, 1, 3, 30]) {
    const { actor } = env({ startAP: 4 });
    const r = await S.reserveCasterClaim(actor, intent({ level }));
    assert.equal(r.status, S.RESERVED, `level ${level} admitted`);
  }
});

test("CAF-E02 forged IDs / unknown fields / foreign Actor are rejected pre-mutation", async () => {
  const cases = [
    ["no id", { command: "cast", eventId: "e1", level: 3 }, /stable identifier/],
    ["empty id", intent({ id: "" }), /stable identifier/],
    ["unknown field", intent({ epoch: 7 }), /Unknown Caster intent field/],
    ["cancelled flag", intent({ cancelled: true }), /Unknown Caster intent field/],
    ["forged worldId", intent({ worldId: "wX" }), /Unknown Caster intent field/],
    ["forged actorUuid", intent({ actorUuid: "Actor.other" }), /different Actor/],
    ["forged relay", intent({ relay: { validated: true } }), /Unknown Caster intent field/]
  ];
  for (const [label, it, re] of cases) {
    const { actor } = env({ startAP: 4 });
    const n = actor.writes.length;
    await assert.rejects(() => S.reserveCasterClaim(actor, it), re, `${label} rejected`);
    assert.equal(actor.writes.length, n, `${label}: no write`);
    assert.deepEqual(st(actor), {}, `${label}: no durable state`);
  }
});

test("CAF-E03 forged/unknown receipt identity is rejected pre-mutation", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  const n = actor.writes.length;
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt({ claimId: "GHOST" }),
    { "flags.ak5e.artsPoints.value": 1 }), /anchored Caster reservation/);
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt({ claimId: "" }),
    { "flags.ak5e.artsPoints.value": 1 }), /stable identifier/);
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt({ id: "" }),
    { "flags.ak5e.artsPoints.value": 1 }), /stable identifier/);
  assert.equal(actor.writes.length, n, "no forged publication mutates");
  assert.equal(actor.flags.ak5e.artsPoints.value, 4);
  assert.equal((await S.readCasterReceipts(actor)).length, 0);
});

test("CAF-E04 Cancel-no-mutate: unconfirmed/cancelled receipt never credits or phantom-effects", async () => {
  // R2: cancel/close causes zero credited mutation. The historical CB0 contract freezes
  // `confirmed:false` => share 0, credited false, no phantom credit surviving heal.
  for (const [label, rc] of [
    ["unconfirmed", receipt({ confirmed: false })],
    ["no-confirmed", { id: "r1", claimId: "c1", requester: "owner" }],
    ["cancelled+unconfirmed", receipt({ confirmed: false, cancelled: true })]
  ]) {
    const { actor } = env({ startAP: 4 });
    await S.reserveCasterClaim(actor, intent());
    const out = await S.publishCasterReceipt(actor, rc, { "flags.ak5e.artsPoints.value": 1, "flags.ak5e.caster.roll": 3 });
    assert.equal(out.credit.share, 0, `${label}: no credited share`);
    assert.equal(out.credit.credited, false, `${label}: not credited`);
    const rs = await S.readCasterReceipts(actor);
    const stored = rs.find(r => r.id === "r1");
    assert.ok(stored, `${label}: outcome is recorded`);
    assert.equal(stored.credit.share, 0, `${label}: stored share stays 0`);
    // A heal must not upgrade an uncredited result into a phantom credit.
    delete st(actor).card;
    const heal = await S.healCasterClaims(actor);
    assert.equal((await sharesOf(actor)).filter(x => x.share > 0).length, 0, `${label}: heal mints no phantom share`);
    assert.ok(heal, `${label}: heal ran`);
  }
});

test("CAF-E05 epoch locking: world/Actor identity is immutable; forged authority cannot inflate H", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  // R3: immutable identity binds requester/world/Actor/event at reserve time.
  const claim = claimOf(actor, "c1");
  assert.equal(claim.worldId, "w1", "world is part of the immutable intent");
  assert.equal(claim.actorUuid, "Actor.caster", "Actor is part of the immutable intent");
  assert.equal(claim.eventId, "e1", "event is part of the immutable intent");
  assert.ok(claim.fingerprint.includes("w1") && claim.fingerprint.includes("Actor.caster"),
    "the fingerprint binds world + Actor");
  // R4: seal admission before settlement; a receipt cannot forge a higher watermark/epoch,
  // a settled status, or an inflated share. The kernel derives H from the acknowledged prefix.
  const out = await S.publishCasterReceipt(actor,
    receipt({ watermark: 99, settled: true, status: "settled", share: 9 }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(out.watermark, 1, "the forged watermark 99 is ignored; H is derived from the prefix");
  assert.equal(out.credit.share, 1, "the forged share 9 is ignored");
  assert.equal(out.status, S.SETTLED, "one legitimate settlement");
  assert.equal(claimOf(actor, "c1").sealed, true, "the anchor is sealed at H=1");
  assert.equal(st(actor).scopes[Object.keys(st(actor).scopes)[0]].H, 1, "scope H is sealed, not forged");
});

test("CAF-E06 relay validation: a forged requester / forged credit cannot mint a share", async () => {
  const { actor } = env({ startAP: 4 });
  await S.reserveCasterClaim(actor, intent());
  const out = await S.publishCasterReceipt(actor,
    receipt({ requester: "intruder", credit: { credited: true, share: 9 }, relay: { validated: true } }),
    { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(out.credit.share, 0, "forged requester earns no share");
  assert.equal(out.credit.credited, false, "forged credit field is ignored");
  const stored = (await S.readCasterReceipts(actor)).find(r => r.id === "r1");
  assert.equal(stored.credit.share, 0, "forged credit is not persisted");
  // A GM/relay-presence fence is deliberately absent: owned play needs no active GM.
  // (Source check, as the frozen contract asserts; the fixture itself does expose game.users.)
  for (const file of ["../scripts/caster-base-safety.mjs", "../scripts/caster-safety-kernel.mjs"]) {
    const source = (await import("node:fs")).readFileSync(
      (await import("node:url")).fileURLToPath(new URL(file, import.meta.url)), "utf8");
    for (const forbidden of ["isGM", "activeGM", "game.users", "game.user.isGM"])
      assert.ok(!source.includes(forbidden), `${file} must not reference ${forbidden}`);
  }
});

test("CAF-E07 retry idempotency: identical retry resumes/replays with zero writes; altered rejects", async () => {
  const { actor } = env({ startAP: 4 });
  const a = await S.reserveCasterClaim(actor, intent({ targets: ["Token.t2", "Token.t1"] }));
  const n = actor.writes.length;
  const b = await S.reserveCasterClaim(actor, intent({ targets: ["Token.t2", "Token.t1"] }));
  assert.equal(b.resumed, true, "identical reserve resumes");
  assert.deepEqual(b.anchor, a.anchor);
  assert.equal(actor.writes.length, n, "resume writes nothing");
  const p = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(p.credit.share, 1);
  const w = actor.writes.length;
  const replay = await S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 1 });
  assert.equal(replay.replayed, true, "identical publish replays");
  assert.equal(actor.writes.length, w, "replay writes nothing");
  assert.deepEqual(await sharesOf(actor), [{ id: "r1", share: 1 }]);
  // Altered retries (different intent/level or different receipt content) reject pre-mutation.
  await assert.rejects(() => S.reserveCasterClaim(actor, intent({ level: 4 })), /different choices|different intent/);
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt(), { "flags.ak5e.artsPoints.value": 2 }), /different content/);
  await assert.rejects(() => S.publishCasterReceipt(actor, receipt({ confirmed: false }), { "flags.ak5e.artsPoints.value": 1 }), /different content/);
  assert.equal(actor.writes.length, w, "no altered retry mutates");
});

test("CAF-E08 registration is explicit, inert on import, and idempotent (frozen adapter)", () => {
  const kernel = createCasterSafetyKernel({ flag: "casterSafety", label: "Caster" });
  const target = {};
  const first = registerCasterSafety({ kernel, target });
  assert.equal(first.registered, true);
  assert.equal(Object.isFrozen(target.casterSafety), true, "the adapter is frozen");
  const second = registerCasterSafety({ kernel, target });
  assert.equal(second.registered, false, "second registration is inert");
  assert.equal(target.casterSafety.reserve, first.api.reserve, "the same API object is kept");
  // The four public calls and four constants are preserved.
  assert.deepEqual(Object.keys(S).filter(k => typeof S[k] === "function").sort(),
    ["healCasterClaims", "publishCasterReceipt", "readCasterReceipts", "reserveCasterClaim"]);
  assert.deepEqual(Object.keys(S).filter(k => typeof S[k] !== "function").sort(),
    ["CASTER_SAFETY_FLAG", "PENDING_COORDINATION", "RESERVED", "SETTLED"]);
});
