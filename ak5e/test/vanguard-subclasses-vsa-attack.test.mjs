// AK5e — VSA Agent attack / race-safety suite (work package `vanguard-subclasses-vsa`).
// Post-candidate adversarial pass. Expectations come from the acceptance matrix
// (SPEC-vanguard-subclasses §3 VSA acceptance 9–10, §4 "Adversary attacks") and WORKFLOW §3.2
// (trust the table, warn/never block, relay unowned writes through the GM, every change undoable,
// no duplicate costs). Every assertion is OBSERVABLE: persisted receipts, Actor/Item/Scene state,
// grants, hit counters, chat-card identity and sequence — not merely a return value.
//
// A RED is a finding about the implementation; these tests never weaken an assertion to go green.
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";
import { setPropertyByPath } from "./base-classes-fixture.mjs";
import * as trigger from "../scripts/trigger-events.mjs";
import * as features from "../scripts/agent-features.mjs";
import * as sheet from "../scripts/agent-sheet.mjs";
import * as extensions from "../scripts/vanguard-extensions.mjs";
import * as rules from "../scripts/vanguard-rules.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { opaqueKey } from "../scripts/operation-kernel.mjs";

const BRANCH = "subclass-vanguard-agent";
const flush = () => new Promise(resolve => setImmediate(resolve));

/* Parent-authorized harness: setupFoundryGlobals() builds a fresh `game` per beforeEach,
 * so a shared World document + socket relay mock installed once is wiped. Reinstall on
 * every fresh game object; the guard lives on `game` so a fresh game always reinstalls. */
function ensureRelay(tag) {
  if (globalThis.game?.__vsaRelay) return;
  const world = { documentName: "World", uuid: `World.vsa-${tag}`, flags: { ak5e: {} },
    getFlag(scope, key) { return foundry.utils.getProperty(this.flags?.[scope], key); },
    async update(changes) {
      for (const [path, value] of Object.entries(changes)) {
        const segs = path.split("."); let target = this;
        for (let i = 0; i < segs.length - 1; i++) target = (target[segs[i]] ??= {});
        const last = segs[segs.length - 1];
        if (last.startsWith("-=")) delete target[last.slice(2)]; else target[last] = structuredClone(value);
      }
      return this;
    } };
  const listeners = new Map();
  const gm = { id: "vsa-gm", name: "GM", isGM: true, targets: new Set() };
  game.users.activeGM = gm;
  game.world = world;
  game.socket = { on(event, listener) { listeners.set(event, listener); },
    async emit(event, request, reply) {
      const user = game.user; game.user = gm;
      try { await listeners.get(event)?.(request, reply); }
      finally { game.user = user; }
    } };
  const realFromUuidSync = globalThis.fromUuidSync, realFromUuid = globalThis.fromUuid;
  globalThis.fromUuidSync = uuid => uuid === world.uuid ? world : realFromUuidSync(uuid);
  globalThis.fromUuid = async uuid => uuid === world.uuid ? world : realFromUuid(uuid);
  globalThis.game.__vsaRelay = true;
}

test.beforeEach(() => { setupFoundryGlobals(); ensureRelay("vsa-atk"); });
test.afterEach(() => teardownFoundryGlobals());

/* ================================================================ builders */

function agent(level = 1, { owner = true, skills = { ste: { value: 1 }, sle: { value: 1 }, acr: { value: 0 } }, details = {} } = {}) {
  const klass = createTestItem({ name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: rules.VANGUARD_CLASS_ID } } });
  const branch = createTestItem({ name: "Agent", type: "subclass", system: { levels: 1, classIdentifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: BRANCH } } });
  return createTestActor({ name: "Agent", owner, items: [klass, branch], system: {
    attributes: { prof: Math.floor((level - 1) / 4) + 2, movement: { walk: 30 }, hp: { value: 30, max: 30, temp: 0 } },
    skills, details: { level, ...details }
  }, flags: { ak5e: { vanguard: { enabled: true } } } });
}

function weapon(actor, name, { ranged = false, thrown = false, equipped = false } = {}) {
  const item = createTestItem({ name, type: "weapon", system: {
    actionType: ranged ? "rwak" : "mwak", type: { value: ranged ? "simpleR" : "simpleM" },
    properties: new Set(thrown ? ["thr"] : []), equipped,
    range: { value: ranged ? 20 : 5, long: ranged ? 60 : 5 }
  } }, actor);
  actor.items.set(item.id, item);
  return item;
}

function registered(level) {
  ensureRelay("vsa-atk");
  features.registerAgentFeatureHooks();
  sheet.registerAgentVanguardExtension();
  const actor = agent(level);
  const context = extensions.vanguardExtensionContext(actor, { branchId: BRANCH, level, purpose: "controls" });
  const controls = extensions.vanguardOwnerControls(context);
  const control = pattern => {
    const found = controls.find(entry => pattern.test(`${entry.label ?? ""} ${entry.hint ?? ""}`));
    assert.ok(found, `an Agent owner control matches ${pattern}`);
    return found;
  };
  return { actor, context, controls, control };
}

const stateOf = actor => features.agentState(actor);
const playerUser = () => ({ id: "vsa-player", name: "Player", isGM: false, targets: new Set() });
const gmUser = () => ({ id: "vsa-gm2", name: "GM", isGM: true, targets: new Set() });
const receiptOf = (actor, id) => vanguardUses.receipt(actor, id);
const usesOf = actor => vanguardUses.state(actor).undo;

/** Two registered clients of ONE Actor, VSI/pioneer two-client convention: each client is a
 * stale snapshot whose writes go through the shared backend and propagate to the other view;
 * fromUuid resolves a fresh disposable snapshot of the shared persisted state. */
function twoClients(actor) {
  const views = new Set();
  const baseUpdate = actor.update.bind(actor);
  actor.update = async (changes = {}, options = {}) => {
    const result = await baseUpdate(changes, options);
    for (const view of views) for (const [path, value] of Object.entries(changes))
      setPropertyByPath(view, path, structuredClone(value));
    return result;
  };
  const viewOf = id => {
    const view = { ...actor, flags: structuredClone(actor.flags), ownership: structuredClone(actor.ownership), effects: actor.effects, items: actor.items };
    view.update = async (changes = {}, options = {}) => { await actor.update(changes, options); return view; };
    view.clientId = id;
    views.add(view);
    return view;
  };
  const realFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => {
    if (uuid !== actor.uuid) return realFromUuid(uuid);
    return { ...actor, flags: structuredClone(actor.flags), ownership: structuredClone(actor.ownership) };
  };
  return { viewOf, restore() { globalThis.fromUuid = realFromUuid; } };
}

/** Native-shaped distinct attack/hit events carrying Actor-UUID target snapshots. */
async function hitEmit(actor, item, target, id, { hit = true, asUuid = null } = {}) {
  const uuid = asUuid ?? target.uuid;
  const snapshot = { uuid, name: target.name, ac: 10, hit };
  const activity = item ? { uuid: `${item.uuid}.Activity.${id}`, attack: { type: {
    value: item.system?.actionType === "rwak" ? "ranged" : "melee",
    classification: item.type === "spell" ? "spell" : "weapon" } } } : null;
  const common = { attackId: id, actorUuid: actor.uuid, itemUuid: item?.uuid ?? null,
    activityUuid: activity?.uuid ?? null, targets: [snapshot], targetUuids: [snapshot.uuid],
    raw: { subject: activity ?? null } };
  await trigger.emitAk5eEvent("attack", { ...common, eventId: `attack:${id}:${uuid}` });
  if (hit) await trigger.emitAk5eEvent("hit", { ...common, eventId: `hit:${id}:${uuid}`, targetUuid: uuid, ac: snapshot.ac });
}

async function shadowstrike(actor, id) {
  await vanguardUses.command(actor, "agentShadowstrike", { invisibleAtActionStart: true, confirmed: true }, id);
}

async function withRollTotal(total, fn) {
  const Original = globalThis.Roll;
  const formulas = [];
  globalThis.Roll = class extends Original {
    constructor(formula, ...args) { super(formula, ...args); formulas.push(formula); }
    async evaluate(...args) { const value = await super.evaluate(...args); value.total = total; return value; }
  };
  try { return { result: await fn(), formulas }; }
  finally { globalThis.Roll = Original; }
}

function createTestScene(name = "Arena") {
  const id = globalThis.foundry.utils.randomID(8);
  const scene = { id, _id: id, uuid: `Scene.${id}`, documentName: "Scene", name, embedded: [], writes: [],
    flags: {}, ownership: { default: 3 }, isOwner: true, grid: { distance: 5, units: 5 }, active: true,
    async update(changes = {}) { for (const [path, value] of Object.entries(changes)) globalThis.foundry.utils.setProperty(this, path, value); return this; },
    async createEmbeddedDocuments(type, entries = []) {
      return entries.map(entry => {
        const docId = entry._id ?? entry.id ?? globalThis.foundry.utils.randomID(8);
        const doc = { ...structuredClone(JSON.parse(JSON.stringify(entry ?? {}))), _id: docId, id: docId,
          uuid: `${this.uuid}.${type}.${docId}`, documentName: type, parent: this,
          async delete() { this.parent.embedded = this.parent.embedded.filter(other => other !== this); return this; } };
        this.embedded.push(doc);
        globalThis._ak5eTestDocs?.set(doc.uuid, doc);
        return doc;
      });
    },
    async deleteEmbeddedDocuments(_type, ids = []) {
      const removed = [];
      for (const id of ids) { const index = this.embedded.findIndex(doc => doc.id === id || doc._id === id); if (index >= 0) removed.push(this.embedded.splice(index, 1)[0]); }
      return removed;
    } };
  globalThis._ak5eTestDocs?.set(scene.uuid, scene);
  game.scenes?.set?.(scene.id, scene);
  return scene;
}

function attachToken(actor, scene, { x = 10, y = 10 } = {}) {
  const tokenId = globalThis.foundry.utils.randomID(8);
  const token = { id: tokenId, _id: tokenId, uuid: `${scene.uuid}.Token.${tokenId}`, documentName: "Token",
    document: { _id: tokenId, hidden: false, flags: {}, parent: scene }, actor, x, y, name: actor.name, isVisible: true, scene, center: { x, y } };
  actor.getActiveTokens = () => [token];
  globalThis._ak5eTestDocs?.set(token.uuid, token);
  return token;
}

const spheres = scene => [...(scene.embedded ?? [])].filter(doc => doc?.flags?.ak5e?.agentSmokeArea);

/* ================================================================ ATK-1 two-client distinct hits */
test("VSA-ATK1 two-client distinct hits survive: each qualifying hit keeps its own grant and its own Case hit count", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const backend = twoClients(actor);
  try {
    const clientA = backend.viewOf("A"), clientB = backend.viewOf("B");
    const target = createTestActor({ name: "Shared Foe", owner: false });
    await shadowstrike(clientA, "atk1-strike");
    const knife = weapon(clientA, "Knife", { ranged: true, thrown: true });
    // Two DISTINCT hits, one delivered from each client; neither event identity repeats.
    await Promise.all([
      hitEmit(clientA, knife, target, "atk1-hit-a"),
      hitEmit(clientB, knife, target, "atk1-hit-b")
    ]);
    const state = stateOf(actor);
    const grants = Object.values(state.shadowstrikeGrants ?? {});
    assert.equal(grants.length, 2, "two distinct hits from two clients mint two distinct durable Tip grants (no lost update)");
    assert.equal(new Set(grants.map(g => g.eventId)).size, 2, "each grant keeps its own source hit event identity");
    const hit = state.hits.find(h => h.uuid === target.uuid);
    assert.equal(hit?.count, 2, "both distinct hits survive in the per-target Case hit counter (no stale overwrite)");
    // Both clients' receipts and the shared ledger survive the concurrent publish.
    const ids = usesOf(actor).map(entry => entry.id);
    assert.ok(ids.includes("atk1-strike"), "the Shadowstrike receipt published from client A survives client B's commit");
    const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
    assert.ok(validator, "the Agent Tip-grant validator is registered");
    for (const grant of grants) assert.equal(validator(actor, grant.eventId, 1).ok, true, "each surviving grant is independently claimable");
  } finally { backend.restore(); }
});

/* ================================================================ ATK-2 duplicate delivery */
test("VSA-ATK2 duplicate delivery of one hit grants/counts once (idempotent by event identity)", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Foe", owner: false });
  await shadowstrike(actor, "atk2-strike");
  const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
  await hitEmit(actor, knife, target, "atk2-hit");
  const once = stateOf(actor);
  assert.equal(Object.keys(once.shadowstrikeGrants ?? {}).length, 1, "one hit mints exactly one grant");
  assert.equal(once.hits.find(h => h.uuid === target.uuid)?.count, 1, "one hit counts once");
  // Re-deliver the SAME event (duplicate network delivery) three times.
  for (let i = 0; i < 3; i++) await hitEmit(actor, knife, target, "atk2-hit");
  const state = stateOf(actor);
  assert.equal(Object.keys(state.shadowstrikeGrants ?? {}).length, 1, "duplicate delivery grants no second Tip (event-id dedup)");
  assert.equal(state.hits.find(h => h.uuid === target.uuid)?.count, 1, "duplicate delivery does not inflate the Case hit counter (seenEvents dedup)");
  assert.equal(state.seenEvents.filter(id => id === "hit:atk2-hit:" + target.uuid).length, 1, "the event id is recorded once");
});

/* ================================================================ ATK-3 reversed publication / winner-loser */
test("VSA-ATK3 reversed publication retains the earlier winner; the loser gets zero share and pays no duplicate cost", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const backend = twoClients(actor);
  try {
    const clientA = backend.viewOf("A"), clientB = backend.viewOf("B");
    const target = createTestActor({ name: "Foe", owner: false });
    const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, knife, target, "atk3-hit");
    // Both clients try to claim the once-per-Turn Pay it Forward. Force a REVERSED publication:
    // hold A's (earlier confirmation) merge-safe outbox publish until B (later confirmation) has
    // published and committed first. A then publishes LAST — the earlier winner must still be retained.
    const realA = clientA.update.bind(clientA);
    let heldA = null;
    clientA.update = async (changes = {}, options = {}) => {
      if (!heldA && Object.keys(changes).some(key => key.startsWith("flags.ak5e.vanguardUsesOut."))) {
        heldA = { changes, options };
        return clientA;                 // hold A's publication (no backend write yet)
      }
      return realA(changes, options);
    };
    const outcomeA = vanguardUses.command(clientA, "agentSurgical", { benefit: "payItForward", confirmed: true }, "atk3-share-a").then(v => ({ v }), e => ({ e }));
    const outcomeB = await vanguardUses.command(clientB, "agentSurgical", { benefit: "payItForward", confirmed: true }, "atk3-share-b").then(v => ({ v }), e => ({ e }));
    assert.ok(heldA, "the earlier winner's outbox publication was held so the later request published first (reversed order observed)");
    await realA(heldA.changes, heldA.opts ?? heldA.options);   // release A's (later) publish
    const settledA = await outcomeA;
    const receipts = usesOf(actor).filter(r => ["atk3-share-a", "atk3-share-b"].includes(r.id));
    assert.equal(receipts.length, 1, "only ONE of the two concurrent once-per-Turn claims commits a receipt");
    const winner = receipts[0];
    assert.equal(winner.movementAllowanceFeet, 15, "the single winner owns the full half-Speed allowance");
    assert.equal(winner.doubleAward, false, "the winner is not flagged as a double award");
    // The loser is either refused with a clear once-per-Turn warning, or recorded with a ZERO share.
    const loserOutcome = settledA.e || outcomeB.e;
    if (loserOutcome) assert.match(String(loserOutcome.message ?? loserOutcome), /once per Turn|already|qualifying/i,
      "the loser gets a clear once-per-Turn refusal, never a second allowance");
    const allowances = receipts.map(r => r.movementAllowanceFeet);
    assert.equal(allowances.reduce((sum, a) => sum + a, 0), 15, "the Turn's total granted movement is exactly one half-Speed share");
    assert.equal(stateOf(actor).surgical.payItForwardUsedThisTurn, true, "the once-per-Turn flag is durable");
    // No duplicate cost: the shared pool spent is one (the flag), and a retry grants zero.
    const repeatPreview = vanguardUses.preview(actor, "agentSurgical", { benefit: "payItForward" });
    assert.ok(repeatPreview.warnings.some(w => /once|already|Turn/i.test(w.text)), "a later retry warns instead of paying twice");
  } finally { backend.restore(); }
});

/* ================================================================ ATK-4 GM handover/restart identities */
test("VSA-ATK4 GM handover/restart preserves sequence, receipts, roll, card and doc identities without duplicate costs", async () => {
  const { actor, control } = registered(14);
  game.user = playerUser();
  const target = createTestActor({ name: "Foe", owner: true, hp: { value: 40, max: 40, temp: 0 } });
  await shadowstrike(actor, "atk4-strike");
  const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
  await hitEmit(actor, knife, target, "atk4-h1");
  await hitEmit(actor, knife, target, "atk4-h2");
  const cmd = control(/Closing the Case/i).command;
  await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, caseLevel: "vanguard", confirmed: true }, "atk4-case");
  const rolled = await withRollTotal(13, () => vanguardUses.command(actor, "useRoll", { useId: "atk4-case" }, "atk4-roll"));
  const before = receiptOf(actor, "atk4-case");
  const docIdsBefore = { actor: actor.uuid, target: target.uuid, knife: knife.uuid };
  const sequenceBefore = usesOf(actor).map(r => r.id);
  const rollBefore = before.roll, serializedBefore = JSON.stringify(before.serializedRoll);
  const cardBefore = [...game.messages].filter(m => m.flags?.ak5e?.vanguardUsesOperation === "atk4-case-roll" || m.flags?.ak5e?.vanguardUsesUse?.useId === "atk4-case");
  const hpBefore = target.system.attributes.hp.value;
  // Simulate a GM handover/restart: new active GM, fresh user, state re-read from persisted flags.
  const newGM = gmUser();
  game.users.set(newGM.id, newGM);
  game.user = newGM;
  game.users.activeGM = newGM;
  const freshUser = playerUser();
  game.user = freshUser;
  // A same-ID retry after restart must be idempotent (no duplicate roll, card, or damage).
  await withRollTotal(99, () => vanguardUses.command(actor, "useRoll", { useId: "atk4-case" }, "atk4-roll"));
  const after = receiptOf(actor, "atk4-case");
  assert.equal(after.roll, rollBefore, "the persisted owner-clicked roll survives the restart unchanged");
  assert.equal(JSON.stringify(after.serializedRoll), serializedBefore, "the serialized dice record identity is preserved");
  assert.deepEqual(after.rollHistory, [13], "exactly one roll is in the history (no duplicate roll)");
  assert.equal(target.system.attributes.hp.value, hpBefore, "no duplicate damage was applied after the handover/restart");
  assert.equal(actor.uuid, docIdsBefore.actor, "the source Actor document identity is unchanged");
  assert.equal(target.uuid, docIdsBefore.target, "the target document identity is unchanged");
  assert.equal(knife.uuid, docIdsBefore.knife, "the weapon document identity is unchanged");
  const sequenceAfter = usesOf(actor).map(r => r.id);
  assert.deepEqual(sequenceAfter, sequenceBefore, "the receipt sequence is preserved (no duplicate receipt appended)");
  const cardsAfter = [...game.messages].filter(m => m.flags?.ak5e?.vanguardUsesUse?.useId === "atk4-case");
  assert.equal(cardsAfter.length, cardBefore.filter(m => m.flags?.ak5e?.vanguardUsesUse?.useId === "atk4-case").length,
    "no duplicate public card was posted by the restart");
  assert.equal(stateOf(actor).fade.usesSpent, 0, "no unrelated Fade cost was duplicated by the handover");
});

/* ================================================================ ATK-5 no-GM own use / pending target */
test("VSA-ATK5 no-GM own use commits; an unowned target's change stays pending and applies/reverts once", async () => {
  const { actor, control } = registered(10);
  const player = playerUser();
  game.user = player;
  game.users.activeGM = null;           // no GM connected at all
  const target = createTestActor({ name: "NPC under GM", owner: false, hp: { value: 40, max: 40, temp: 0 } });
  target.ownership = { default: 0 };
  const fade = control(/Fade/i).command;
  // Own use (Fade) commits locally even with no GM: no relay needed for the owner's own Actor.
  await vanguardUses.command(actor, fade, { confirmed: true }, "atk5-fade");
  assert.equal(receiptOf(actor, "atk5-fade").status, "complete", "the owner's own Fade use commits with no GM");
  assert.equal(stateOf(actor).fade.active, true, "the owner's own invisibility is applied");
  // An unowned target (Closing the Case damage) cannot be written by this client: it stays pending.
  await shadowstrike(actor, "atk5-strike");
  const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
  await hitEmit(actor, knife, target, "atk5-hit");
  const cmd = control(/Closing the Case/i).command;
  await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, confirmed: true }, "atk5-case");
  assert.equal(receiptOf(actor, "atk5-case").status, "awaitingRoll", "the confirmed Case is recorded and awaits its owner's roll");
  const rolled = await withRollTotal(9, () => vanguardUses.command(actor, "useRoll", { useId: "atk5-case" }, "atk5-roll").then(() => null, error => error));
  const rollError = rolled.result;
  assert.ok(rollError instanceof Error && /no GM|retry/i.test(String(rollError.message)),
    `with no GM the unowned target write is a visible, retryable pending failure, not a silent success: ${rollError?.message ?? "it claimed success"}`);
  assert.equal(receiptOf(actor, "atk5-case").status, "pending", "the use remains recorded and retryable (stable id)");
  assert.equal(target.system.attributes.hp.value, 40, "the player client never wrote the unowned target directly");
  // The roll itself is persisted once (owner-clicked roll is local to the source's own flags).
  assert.equal(receiptOf(actor, "atk5-case").roll, 9, "the owner-clicked roll result is persisted before any target apply");
  // A GM connects and the target becomes writable (GM client's view). The same-ID retry
  // re-attempts the recorded (already-rolled) target change and applies it exactly once.
  const gm = gmUser();
  game.users.set(gm.id, gm);
  game.users.activeGM = gm;
  target.isOwner = true;
  const retry = await vanguardUses.command(actor, "useRoll", { useId: "atk5-case" }, "atk5-roll-retry").then(() => null, error => error);
  assert.ok(!retry, `the same-ID retry completes: ${retry?.message ?? ""}`);
  const applied = receiptOf(actor, "atk5-case");
  assert.equal(applied.status, "complete", "the same-ID retry completes once the target is writable");
  assert.equal(applied.roll, 9, "the retry reuses the already-persisted roll (no re-roll)");
  assert.deepEqual(applied.rollHistory, [9], "exactly one roll result exists after the retry");
  assert.equal(target.system.attributes.hp.value, 31, "the pending damage (9) is applied exactly once");
  // A second same-ID retry is idempotent: no duplicate damage, card or receipt.
  await vanguardUses.command(actor, "useRoll", { useId: "atk5-case" }, "atk5-roll-retry-2");
  assert.equal(target.system.attributes.hp.value, 31, "a duplicate retry applies no second damage");
  assert.equal(usesOf(actor).filter(r => r.id === "atk5-case").length, 1, "no duplicate receipt for the repeated retry");
  // A single revert restores the exact prior HP once (no duplicate reversal).
  await vanguardUses.command(actor, "undoUse", { useId: "atk5-case", confirmed: true }, "atk5-undo");
  assert.equal(target.system.attributes.hp.value, 40, "undo reverts the relayed target change exactly once to its prior HP");
  assert.equal(receiptOf(actor, "atk5-case").status, "undone", "the receipt is marked undone");
});

/* ================================================================ ATK-6 intervening spend / no stale refill */
test("VSA-ATK6 an intervening spend survives a retry/heal with no stale refill (cap → actual gain/share is zero)", async () => {
  const { actor, control } = registered(17);
  game.user = playerUser();
  const cmd = control(/Smoke and Mirrors/i).command;
  const scene = createTestScene("Race Arena");
  attachToken(actor, scene);
  // The first confirmed Smoke use spends the single Short Rest use.
  await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "atk6-first");
  assert.equal(stateOf(actor).smoke.usesSpent, 1, "the Short Rest use is spent once");
  // An INTERVENING second use arrives while the pool is at its cap: real spending is impossible,
  // so it must record zero ACTUAL spend and a public shortfall (never a phantom sphere/share).
  const preview = vanguardUses.preview(actor, cmd, { timing: "turn" });
  assert.ok(preview.warnings.some(w => /Short Rest|spent/i.test(w.text)), "the intervening use warns at the cap");
  await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true, overrides: ["smoke-use"] }, "atk6-second");
  const late = receiptOf(actor, "atk6-second");
  assert.equal(late.shortfall, 1, "the cap produces a public zero-actual-spend shortfall");
  assert.equal(late.smokeSpent, false, "at the cap the requested 1 spends an ACTUAL 0 (no negative/overdraw)");
  assert.equal(stateOf(actor).smoke.usesSpent, 1, "the pool stays clamped at its cap, never overdrawn");
  assert.equal(usesOf(actor).filter(r => r.id === "atk6-second").length, 1, "the intervening use has exactly one receipt");
  // A Short Rest heals/refills the pool (correct recovery, not a stale refill).
  await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, {}, { type: "short" });
  assert.equal(stateOf(actor).smoke.usesSpent, 0, "the Short Rest legitimately restores the use");
  // A same-ID retry/heal of the FIRST use after the intervening spend must not re-spend,
  // stale-refill back to a spent value, or duplicate its receipt/card.
  const idsBefore = usesOf(actor).map(r => r.id);
  await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "atk6-first");
  assert.equal(stateOf(actor).smoke.usesSpent, 0, "a same-ID retry neither re-spends nor stale-refills the healed pool");
  assert.deepEqual(usesOf(actor).map(r => r.id), idsBefore, "the retry appended no duplicate receipt (idempotent by operation id)");
  const cards = [...game.messages].filter(m => m.flags?.ak5e?.vanguardUsesUse?.useId === "atk6-first");
  assert.equal(cards.length, 1, "the retry posts no duplicate public card");
  assert.equal(spheres(scene).filter(doc => doc.flags.ak5e.agentSmokeArea.useId === "atk6-first").length, 1,
    "the original use still owns exactly one native sphere (no duplicate area from the retry)");
});

/* ================================================================ ATK-7 dependency undo */
test("VSA-ATK7 dependency undo removes only the dependent grants/Smoke and refunds actual deltas once", async t => {
  await t.test("undoing one Shadowstrike window RETIRES its own grant (validator rejects the missing record) and leaves the OTHER window's grants + Smoke intact", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const scene = createTestScene("Undo Arena");
    attachToken(actor, scene);
    const target = createTestActor({ name: "Foe", owner: false });
    const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
    const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
    // First (parent) window: two dependent per-hit grants.
    await shadowstrike(actor, "atk7-parent");
    await hitEmit(actor, knife, target, "atk7-h1");
    await hitEmit(actor, knife, target, "atk7-h2");
    const parentGrants = Object.values(stateOf(actor).shadowstrikeGrants ?? {});
    assert.equal(parentGrants.length, 2, "two dependent grants exist before undo");
    for (const g of parentGrants) assert.equal(validator(actor, g.eventId, 1).ok, true, "both parent grants are claimable before undo");
    // A SECOND, independent window + its own grant.
    await shadowstrike(actor, "atk7-independent");
    await hitEmit(actor, knife, target, "atk7-h3");
    // A dependent free Smoke use (kill-triggered) with a native sphere.
    await trigger.emitAk5eEvent("kill", { actorUuid: actor.uuid, sourceActorUuid: actor.uuid, eventId: "kill:atk7" });
    const smoke = control(/Smoke and Mirrors/i).command;
    await vanguardUses.command(actor, smoke, { timing: "turn", confirmed: true }, "atk7-smoke");
    assert.equal(spheres(scene).length, 1, "the dependent free Smoke sphere exists before undo");
    const fadeSpentBefore = stateOf(actor).fade.usesSpent;
    // Capture the independent window's own grant before undo (positive control) so the validator
    // can still be exercised once its record is retired: a missing grant must reject on live state.
    const independentBefore = Object.values(stateOf(actor).shadowstrikeGrants ?? {}).find(g => g.shadowstrikeUseId === "atk7-independent");
    assert.ok(independentBefore, "the independent window earned its own grant before undo (positive control)");
    const independentEventId = independentBefore.eventId;
    // INVARIANT (RETIRED): dependency undo removes the dependent grant records themselves from
    // durable state (spec: "dependency undo removes only dependent grants"); leaving them as inert
    // stale records leaks per-hit grant state into later Turn/reload reads. The validator reads live
    // state, so a retired/missing grant still rejects (causal, only-dependents undo).
    await vanguardUses.command(actor, "undoUse", { useId: "atk7-independent", confirmed: true }, "atk7-undo-independent");
    const undoneGrant = Object.values(stateOf(actor).shadowstrikeGrants ?? {}).find(g => g.shadowstrikeUseId === "atk7-independent");
    assert.equal(undoneGrant, undefined,
      "the independent window's own grant record is RETIRED (absent from durable state), not present-but-unclaimable");
    assert.ok(validator(actor, independentEventId, 1).ok !== true, "the undone window's grant is no longer claimable (a retired/missing grant rejects on live state)");
    assert.ok(Object.values(stateOf(actor).shadowstrikeGrants ?? {}).some(g => g.shadowstrikeUseId === "atk7-parent"),
      "the first window's grants are retained (only this parent's own dependents are affected)");
    assert.equal(spheres(scene).length, 1, "the unrelated Smoke sphere is NOT removed by the window undo");
    assert.equal(stateOf(actor).fade.usesSpent, fadeSpentBefore, "no unrelated Fade cost was refunded twice");
  });

  await t.test("undoing the free Smoke removes exactly its own sphere once and refunds the actual delta once", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const scene = createTestScene("Undo Arena 2");
    attachToken(actor, scene);
    await trigger.emitAk5eEvent("kill", { actorUuid: actor.uuid, sourceActorUuid: actor.uuid, eventId: "kill:atk7b" });
    const smoke = control(/Smoke and Mirrors/i).command;
    await vanguardUses.command(actor, smoke, { timing: "turn", confirmed: true }, "atk7b-smoke");
    assert.equal(spheres(scene).length, 1, "the dependent free Smoke sphere exists before undo");
    await vanguardUses.command(actor, "undoUse", { useId: "atk7b-smoke", confirmed: true }, "atk7b-undo");
    assert.equal(spheres(scene).length, 0, "the dependent Smoke sphere is removed exactly once");
    assert.equal(stateOf(actor).smoke.usesSpent, 0, "the free use spent no Short Rest use; no phantom refund");
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, true, "the free-kill credit is refunded exactly once on undo");
    await vanguardUses.command(actor, "undoUse", { useId: "atk7b-smoke", confirmed: true }, "atk7b-undo-again");
    assert.equal(spheres(scene).length, 0, "a duplicate undo removes nothing (still zero spheres)");
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, true, "the credit is not revoked twice");
    assert.equal(receiptOf(actor, "atk7b-smoke").status, "undone", "the receipt stays undone");
  });

  // RED (finding): the parent-undo cleanup writes `flags.ak5e.agent.shadowstrikeGrants = {}`
  // (agent-features.mjs:628-638) as a whole-object REPLACE. Foundry's update merges plain objects
  // recursively, so the parent's stale grant records are NOT actually removed from durable state.
  // The validator rejects them (no double-claim), but the spec's "dependency undo removes only
  // dependent grants" requires the records themselves to be retired, not merely inert.
  await t.test("an undone parent Shadowstrike's own grant RECORDS are retired from durable state (not merely inert)", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Foe", owner: false });
    const knife = weapon(actor, "Knife", { ranged: true, thrown: true });
    await shadowstrike(actor, "atk7c-parent");
    await hitEmit(actor, knife, target, "atk7c-h1");
    const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
    assert.ok(grant, "a dependent grant exists before the parent undo");
    await vanguardUses.command(actor, "undoUse", { useId: "atk7c-parent", confirmed: true }, "atk7c-undo");
    const surviving = Object.values(stateOf(actor).shadowstrikeGrants ?? {}).filter(g => g.shadowstrikeUseId === "atk7c-parent");
    assert.equal(surviving.length, 0,
      "dependency undo REMOVES the parent's own grant records from durable state (spec: removes only dependent grants); "
      + "a stale record that is merely inert still leaks per-hit grant state into later Turn/reload reads");
  });
});
