/**
 * Regression suite for Hy4 friends-table defects in merged ak5e/scripts/charger-features.mjs.
 *
 * R1 — settleRenewTurn: a concurrent legal gain reaching the pool cap before the anchor writes
 *      must NOT yield a renewShare on this receipt. The old code credited share from
 *      `confirmed >= expected` even when its own pool write was skipped, so undo later stole
 *      another gain's Momentum.
 * R2 — healPendingRenewClaims: same phantom-share defect on the GM-reconnect heal path.
 * R3 — healPendingRenewClaims: the heal used to rewrite the entire flags.ak5e.vanguardUses.undo
 *      array from a stale state read, clobbering any concurrent receipt that landed between
 *      read and write. The fix routes the share update through the merge-safe per-receipt
 *      outbox (flags.ak5e.vanguardUsesOut.<id>) and undo unions the outbox share directly.
 *
 * Hy4's non-blocking observations intentionally left alone: couchReservation single-slot flag
 * (dead code — couchClaims owns protection); validateTarget copies omit value===appliedAmount
 * (covered by the proof seal).
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as charger from "../scripts/charger-features.mjs";
import * as chargerSheet from "../scripts/charger-sheet.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { getPool, setPool } from "../scripts/resource-pools.mjs";
import { isPlayWarnings } from "../scripts/play-undo.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import {
  setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem,
  createTestCombat, setPropertyByPath,
} from "./base-classes-fixture.mjs";

const BRANCH = "subclass-vanguard-charger";
const MOMENTUM = "momentum";
const classRecord = id => CHAPTER_THREE_CLASSES.find(e => e.systemData && e.id === id);

function chargerActor(level = 13, { gm = false } = {}) {
  const branch = classRecord(BRANCH);
  const actor = createTestActor({
    name: "Charger", level,
    system: {
      attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 } },
    },
    flags: { ak5e: { vanguard: { enabled: true, martialDCAbility: "str" } } },
  });
  actor.items.set("vanguard-class", createTestItem({
    id: "vanguard-class", name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: "class-vanguard" } },
  }, actor));
  actor.items.set("vanguard-branch", createTestItem({
    id: "vanguard-branch", name: branch.name, type: "subclass", system: branch.systemData,
    flags: { ak5e: { chapterThreeId: BRANCH } },
  }, actor));
  actor.isOwner = true;
  game.user = gm
    ? { id: "gm", name: "GM", isGM: true, targets: new Set() }
    : { id: `owner-${actor.id}`, name: "Owner", isGM: false, targets: new Set() };
  return actor;
}

function combatWith(...actors) {
  const c = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = c;
  return c;
}

const momentum = a => getPool(a, MOMENTUM).value;
const setMomentum = (a, v) => setPool(a, MOMENTUM, v);
const stored = (a, id) => vanguardUses.receipt(a, id);
const claimOf = (a, tk, id) => a.flags.ak5e?.charger?.renewClaims?.[opaqueKey(tk)]?.[opaqueKey(id)] ?? null;

async function run(a, cmd, data = {}, op) {
  try { return await vanguardUses.command(a, cmd, { confirmed: true, ...data }, op); }
  catch (e) {
    if (!isPlayWarnings(e)) throw e;
    return vanguardUses.command(a, cmd, { confirmed: true, ...data, overrides: e.warnings.map(w => w.id) }, op);
  }
}
const undo = (a, id) => vanguardUses.command(a, "undoUse", { useId: id }, `undo-${id}`);
const killData = (t, tk, id) => ({
  confirmed: true, kind: "kill", eventId: id, title: "0 HP", sourceKill: true,
  renewTurnKey: tk,
  set: { lastKill: { eventId: id, targetUuid: t.uuid, turnKey: tk } },
  summary: "killed",
});

function relay(tag) {
  const gm = { id: "gm", name: "GM", isGM: true, targets: new Set() };
  const world = {
    documentName: "World", uuid: `World.${tag}`, flags: { ak5e: {} },
    getFlag(s, k) { return foundry.utils.getProperty(this.flags?.[s], k); },
    async update(changes) {
      for (const [p, v] of Object.entries(changes)) setPropertyByPath(this, p, structuredClone(v));
      return this;
    },
  };
  const listeners = new Map();
  const oS = game.socket, oW = game.world, oF = globalThis.fromUuid, oG = game.users.activeGM;
  game.users.activeGM = gm;
  game.world = world;
  game.socket = {
    on(e, l) { listeners.set(e, l); },
    async emit(e, req, rep) {
      const u = game.user;
      game.user = gm;
      try { await listeners.get(e)?.(req, rep); } finally { game.user = u; }
    },
  };
  const base = oF;
  globalThis.fromUuid = async u => u === world.uuid ? world : base(u);
  charger.registerChargerFeatureHooks();
  chargerSheet.registerChargerVanguardExtension();
  return {
    world,
    restore() { game.socket = oS; game.world = oW; globalThis.fromUuid = oF; game.users.activeGM = oG; },
  };
}

test.beforeEach(() => {
  setupFoundryGlobals();
  charger.registerChargerFeatureHooks();
  chargerSheet.registerChargerVanguardExtension();
});
test.afterEach(() => teardownFoundryGlobals());

/* ---------------------------------------------------------------- R1 */
test("R1: settleRenewTurn does not credit a phantom share when a concurrent Couch gain reaches the cap", async () => {
  const actor = chargerActor(13);
  const target = createTestActor({ name: "kill" });
  const combat = combatWith(actor);
  const tk = `${combat.uuid}:1:0`;
  await setMomentum(actor, 5);
  const r = relay("r1");
  const base = actor.update.bind(actor);
  let injected = false;
  actor.update = async (changes, opts) => {
    const out = await base(changes, opts);
    // A second, independent, legal Couch confirmation reaches the cap right after the claim publishes.
    if (!injected && Object.keys(changes).some(p => p.includes("renewClaims"))) {
      injected = true;
      await setMomentum(actor, 6);
    }
    return out;
  };
  try {
    await run(actor, "chargerEvent", killData(target, tk, "r1-kill"), "r1-kill");
    // FIX: the receipt must NOT have earned a share — its own pool write was skipped.
    assert.equal(stored(actor, "r1-kill")?.renewShare ?? 0, 0,
      "R1: no share credited when this receipt wrote no Momentum");
    const beforeUndo = momentum(actor);
    assert.equal(beforeUndo, 6, "the concurrent Couch's +1 is still on the pool");
    await undo(actor, "r1-kill");
    assert.equal(momentum(actor), 6,
      "R1: undo must not subtract a Momentum this receipt never added");
  } finally { r.restore(); }
});

/* ---------------------------------------------------------------- R2 */
test("R2: healPendingRenewClaims does not credit a phantom share when the cap was reached while the GM was offline", async () => {
  const actor = chargerActor(13);
  const target = createTestActor({ name: "heal-kill" });
  const combat = combatWith(actor);
  const tk = `${combat.uuid}:1:0`;
  await setMomentum(actor, 5);
  delete game.socket;
  game.users.activeGM = null;
  await run(actor, "chargerEvent", killData(target, tk, "r2-pending"), "r2-pending");
  assert.equal(claimOf(actor, tk, "r2-pending")?.confirmSeq, -1, "pending -1 persisted");
  assert.equal(stored(actor, "r2-pending")?.renewShare, 0, "no share while offline");
  await setMomentum(actor, 6); // legal gain while the GM is offline
  const r = relay("r2");
  try {
    await run(actor, "chargerEvent", killData(target, tk, "r2-pending"), "r2-pending");
    // FIX: the heal's own pool write was skipped, so no share may be credited.
    assert.equal(stored(actor, "r2-pending")?.renewShare ?? 0, 0,
      "R2: heal must not credit a share for a write it skipped");
    await undo(actor, "r2-pending");
    assert.equal(momentum(actor), 6,
      "R2: undo must not subtract the other source's Momentum");
  } finally { r.restore(); }
});

/* ---------------------------------------------------------------- R3 */
test("R3: heal's whole-array rewrite cannot clobber a concurrent receipt published via the outbox", async () => {
  const actor = chargerActor(13);
  const target = createTestActor({ name: "p" });
  const combat = combatWith(actor);
  const tk = `${combat.uuid}:1:0`;
  await setMomentum(actor, 2);
  // Offline pending claim.
  delete game.socket;
  game.users.activeGM = null;
  await run(actor, "chargerEvent", killData(target, tk, "r3-pending"), "r3-pending");
  const r = relay("r3");
  try {
    // Interpose on actor.update: the moment the heal emits its whole-array undo write, a
    // concurrent realm commits its own receipt through the merge-safe outbox (the same pattern
    // play-uses.mjs save() uses) AND into the main undo array. The heal's stale whole-array
    // write then lands, replacing the main array. The outbox union in readState must recover
    // the concurrent receipt on the next read, and the heal's readback-merge loop must adopt
    // it into the rewrite.
    const base = actor.update.bind(actor);
    let injected = false;
    actor.update = async (changes, opts) => {
      if (!injected && Object.hasOwn(changes, "flags.ak5e.vanguardUses.undo")
          && Array.isArray(changes["flags.ak5e.vanguardUses.undo"])) {
        injected = true;
        const concurrent = {
          id: "r3-concurrent", command: "chargerEvent", status: "applied", renewShare: 0,
          result: { recorded: true }, createdAt: Date.now(), flagChanges: [], resources: [], targets: [],
        };
        // Another realm publishes via the merge-safe outbox first (a dotted per-receipt key).
        await base({ [`flags.ak5e.vanguardUsesOut.${opaqueKey("r3-concurrent")}`]:
          { receipt: concurrent, updates: {} } }, opts);
        // ...then writes its main-state array (its own prior entries + the concurrent receipt).
        const current = vanguardUses.state(actor);
        await base({ "flags.ak5e.vanguardUses.undo": [...current.undo, concurrent] }, opts);
      }
      return base(changes, opts);
    };
    await run(actor, "chargerEvent", killData(target, tk, "r3-pending"), "r3-pending");
    const ids = vanguardUses.state(actor).undo.map(e => e.id);
    assert.ok(injected, "the interceptor observed the heal's whole-array write");
    assert.ok(ids.includes("r3-concurrent"),
      "R3: the heal's stale whole-array write must not clobber the concurrent receipt");
    assert.equal(momentum(actor), 3, "the pending claim still heals once");
    // The heal credited its share via the outbox AND merged it into the main array.
    const outShare = actor.flags?.ak5e?.vanguardUsesOut?.[opaqueKey("r3-pending")]?.receipt?.renewShare ?? 0;
    assert.equal(outShare, 1, "the heal published its share through the merge-safe outbox");
    assert.equal(stored(actor, "r3-pending")?.renewShare, 1,
      "the main-array receipt reflects the healed share after the readback-merge");
    await undo(actor, "r3-pending");
    assert.equal(momentum(actor), 2,
      "undo removes the healed share exactly once (no double-remove via main+outbox)");
    const idsFinal = vanguardUses.state(actor).undo.map(e => e.id);
    assert.ok(idsFinal.includes("r3-concurrent"),
      "the concurrent receipt survives the heal and the undo");
  } finally { r.restore(); }
});

/* ---------------------------------------------------------------- positive controls */

test("CONTROL: no concurrent gain — settle grants a real +1 share and undo restores exactly", async () => {
  const actor = chargerActor(13);
  const target = createTestActor({ name: "ok-kill" });
  const combat = combatWith(actor);
  const tk = `${combat.uuid}:1:0`;
  await setMomentum(actor, 5);
  const r = relay("ctrl-settle");
  try {
    await run(actor, "chargerEvent", killData(target, tk, "ctrl-settle"), "ctrl-settle");
    assert.equal(momentum(actor), 6);
    assert.equal(stored(actor, "ctrl-settle")?.renewShare, 1);
    await undo(actor, "ctrl-settle");
    assert.equal(momentum(actor), 5, "exact undo restores the pre-gain value");
  } finally { r.restore(); }
});

test("CONTROL: pending heal with no concurrent gain — heal grants +1, undo restores exactly", async () => {
  const actor = chargerActor(13);
  const target = createTestActor({ name: "ok-heal" });
  const combat = combatWith(actor);
  const tk = `${combat.uuid}:1:0`;
  await setMomentum(actor, 2);
  delete game.socket;
  game.users.activeGM = null;
  await run(actor, "chargerEvent", killData(target, tk, "ctrl-heal"), "ctrl-heal");
  assert.equal(claimOf(actor, tk, "ctrl-heal")?.confirmSeq, -1, "pending persisted offline");
  assert.equal(momentum(actor), 2, "no grant while offline");
  const r = relay("ctrl-heal");
  try {
    await run(actor, "chargerEvent", killData(target, tk, "ctrl-heal"), "ctrl-heal");
    assert.equal(momentum(actor), 3, "heal grants the +1 once");
    const outShare = actor.flags?.ak5e?.vanguardUsesOut?.[opaqueKey("ctrl-heal")]?.receipt?.renewShare ?? 0;
    assert.equal(outShare, 1, "the heal publishes its share through the merge-safe outbox");
    await undo(actor, "ctrl-heal");
    assert.equal(momentum(actor), 2, "undo removes the healed share exactly once");
  } finally { r.restore(); }
});
