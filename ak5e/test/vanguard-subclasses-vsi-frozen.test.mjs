/**
 * VSI frozen acceptance tests — recipient API, deployable reuse, Acumen projection, B-315.
 *
 * Every expectation comes from SPEC §2.1–§2.5 and the VSI acceptance list. The tests drive
 * the exported command/API entry points (vanguardUses.command, useVanguardSpatial,
 * offer/respondVanguardRecipientAction), not private helpers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, setPropertyByPath } from "./base-classes-fixture.mjs";
import { vanguardUses, registerVanguardSpatialKinds, previewVanguardSpatial, useVanguardSpatial, undoVanguardSpatial, vanguardSpatialUses } from "../scripts/vanguard-uses.mjs";
import {
  registerVanguardRecipientActionKind, offerVanguardRecipientAction, respondVanguardRecipientAction,
  getVanguardRecipientActions, reconcileVanguardRecipientInvitation, undoVanguardRecipientAction,
  vanguardRecipientActionKinds,
} from "../scripts/vanguard-recipient-actions.mjs";
import { respondFromSheet, recipientActionRows } from "../scripts/vanguard-recipient-actions-sheet.mjs";
import { grantExtraReaction, getReactions, setReactionMax, spendReaction } from "../scripts/trigger-events.mjs";
import { getDeployable } from "../scripts/deployable-tokens.mjs";
import { definePool, clearPoolRegistry } from "../scripts/resource-pools.mjs";
import { featureTrackers, setFeatureCounter, recoverFeatureTrackers } from "../scripts/feature-trackers.mjs";
import { vanguardPreRollDamage } from "../scripts/vanguard-resolution.mjs";

const PLAYER = { id: "player", name: "Player", isGM: false, targets: new Set() };

let world;
function setup(options = {}) {
  world = setupFoundryGlobals(options);
  return world;
}
test.afterEach(() => teardownFoundryGlobals());

function vanguard(name = "Vanguard", opts = {}) {
  return createTestActor({ name, class: "vanguard", level: 5,
    flags: { ak5e: { vanguard: { enabled: true } } }, ...opts });
}

const TACTIC_POLICY = {
  choices: [{ value: "accept", label: "Take the Reaction" }, { value: "decline", label: "Decline" }],
  derive(source, { receipt, kind }) {
    if (receipt?.command !== "clearTurnProtection") throw new Error("That use is not a tactic response.");
    return { action: { name: "tacticResponse", label: "Tactic response", reaction: true,
      tags: [`source:${source.uuid}`, `kind:${kind}`] } };
  },
  validateTarget() { return true; },
  validateRevert() { return true; },
};

function registerKinds() {
  registerVanguardRecipientActionKind("tactic", TACTIC_POLICY);
}

async function offerUse(source, recipient, operationId = "use-1") {
  await vanguardUses.command(source, "clearTurnProtection", { confirmed: true }, operationId);
  return offerVanguardRecipientAction(source, { useId: operationId, key: "slot-1", recipientActorUuid: recipient.uuid, kind: "tactic" });
}

/* ------------------------------------------------------------- AC1/AC2 offer */

test("vsi-ac01-kind registration is idempotent and rejects a conflicting policy", () => {
  setup();
  registerKinds();
  registerVanguardRecipientActionKind("tactic", TACTIC_POLICY);
  assert.deepEqual(vanguardRecipientActionKinds(), ["tactic"]);
  assert.throws(() => registerVanguardRecipientActionKind("tactic", { ...TACTIC_POLICY }), /different policy/);
  assert.throws(() => registerVanguardRecipientActionKind("__proto__", TACTIC_POLICY), /Invalid kind/);
  assert.throws(() => registerVanguardRecipientActionKind("x", { derive() {}, validateTarget() {} }), /validateRevert/);
});

test("vsi-ac01-offer-requires-a-real-source-receipt-and-writes-no-recipient-state", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally", owner: false, ownership: { default: 0 } });
  await assert.rejects(() => offerVanguardRecipientAction(source, { useId: "missing", key: "k1", recipientActorUuid: recipient.uuid, kind: "tactic" }), /No recorded Vanguard use/);
  const invitation = await offerUse(source, recipient);
  assert.equal(invitation.status, "offered");
  assert.equal(invitation.action.reaction, true);
  assert.deepEqual(invitation.action.tags, [`source:${source.uuid}`, "kind:tactic"]);
  assert.equal(recipient.flags.ak5e.vanguardRecipientInbox, undefined, "the source client cannot write an unowned recipient's flags");
  assert.equal(getReactions(recipient).spent, 0, "offering spends no recipient Reaction");
  assert.equal(getReactions(recipient).extra.length, 0, "offering grants no fake extra Reaction");
});

test("vsi-ac01-offer-is-deterministic-and-rejects-a-changed-payload", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  const first = await offerUse(source, recipient);
  const second = await offerVanguardRecipientAction(source, { useId: "use-1", key: "slot-1", recipientActorUuid: recipient.uuid, kind: "tactic" });
  assert.equal(second.id, first.id);
  assert.equal(Object.keys(source.flags.ak5e.vanguardRecipients.invitations).length, 1, "no duplicate invitation");
});

test("vsi-ac01-offer-requires-source-ownership", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard("Owned"), recipient = createTestActor({ name: "Ally" });
  await vanguardUses.command(source, "clearTurnProtection", { confirmed: true }, "use-1");
  source.isOwner = false;
  source.testUserPermission = () => false;
  await assert.rejects(() => offerVanguardRecipientAction(source, { useId: "use-1", key: "k", recipientActorUuid: recipient.uuid, kind: "tactic" }), /owner or the GM/);
});

/* --------------------------------------------------- AC4/5/6 response protocol */

test("vsi-ac04-respond-requires-explicit-confirmation", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-1" }), /Confirm this recipient response/);
  assert.equal(getReactions(recipient).spent, 0);
});

test("vsi-ac04-decline-consumes-nothing-and-records-a-receipt", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  const reply = await respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "decline", operationId: "resp-decline", confirmed: true });
  assert.equal(reply.status, "declined");
  assert.equal(reply.reaction.required, false);
  assert.equal(reply.reaction.spent, false);
  assert.equal(getReactions(recipient).spent, 0);
  assert.equal(getVanguardRecipientActions(recipient).length, 0, "a declined offer leaves the inbox");
});

test("vsi-ac06-accept-spends-exactly-one-source-restricted-Reaction", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  await grantExtraReaction(recipient, { id: "tactic-extra", count: 1, restrictedTo: [`source:${source.uuid}`], atTurnStart: "expire", label: "Tactic response" });
  const reply = await respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-accept", confirmed: true });
  assert.equal(reply.status, "responded");
  assert.equal(reply.reaction.spent, true);
  assert.equal(reply.reaction.pool, "tactic-extra", "the restricted extra is spent before the base Reaction");
  const reactions = getReactions(recipient);
  assert.equal(reactions.spent, 0, "the base Reaction is untouched");
  assert.equal(reactions.extra.find(entry => entry.id === "tactic-extra").spent, 1);
});

test("vsi-ac06-one-charge-per-response-not-per-step; same id replays", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  const args = { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-1", confirmed: true };
  const first = await respondVanguardRecipientAction(recipient, args);
  const before = getReactions(recipient);
  const second = await respondVanguardRecipientAction(recipient, args);
  const after = getReactions(recipient);
  assert.equal(first.operationId, second.operationId);
  assert.deepEqual(after, before, "a replay never charges again");
  assert.equal(before.spent, 1);
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { ...args, choice: "decline" }), /already used with a different choice/);
});

test("vsi-ac06-exhaustion-warns-then-overrides-to-a-public-shortfall", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  await spendReaction(recipient, { triggerId: "already-used" });
  const args = { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-short", confirmed: true };
  const error = await respondVanguardRecipientAction(recipient, args).then(() => null, caught => caught);
  assert.equal(error?.name, "AK5eWarnings");
  assert.equal(getReactions(recipient).spent, 1, "no fake grant or spend before the override");
  const reply = await respondVanguardRecipientAction(recipient, { ...args, overrideWarnings: ["reaction"] });
  assert.equal(reply.reaction.shortfall, true);
  assert.equal(reply.reaction.spent, false);
  assert.ok(reply.warnings.length >= 1);
});

test("vsi-ac05-recipient-actions-are-reconstructable-and-owner-scoped", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" }), stranger = createTestActor({ name: "Stranger" });
  await offerUse(source, recipient);
  const rows = recipientActionRows(recipient);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, `${source.name}: Tactic response`);
  assert.equal(getVanguardRecipientActions(stranger).length, 0);
  // The offer survives without any in-memory cache: it is read back from the source record.
  const records = globalThis.game.actors.get(source.id).flags.ak5e.vanguardRecipients.invitations;
  assert.equal(Object.values(records)[0].status, "offered");
});

test("vsi-ac04-sheet-bridge-uses-the-same-receipt", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  const invitation = await offerUse(source, recipient);
  const reply = await respondFromSheet(recipient, invitation, { choice: "accept", operationId: "resp-sheet" });
  assert.equal(reply.operationId, "resp-sheet");
  assert.equal(vanguardRecipientActionKinds().includes("tactic"), true);
});

test("vsi-ac06-undo-refunds-once-and-is-idempotent", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offerUse(source, recipient);
  const reply = await respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-u", confirmed: true });
  assert.equal(reply.reaction.spent, true);
  assert.equal(getReactions(recipient).spent, 1);
  const undone = await undoVanguardRecipientAction(recipient, { operationId: "resp-u" });
  assert.equal(undone.status, "undone");
  assert.equal(getReactions(recipient).spent, 0, "the one Reaction is refunded");
  await undoVanguardRecipientAction(recipient, { operationId: "resp-u" });
  assert.equal(getReactions(recipient).spent, 0, "a repeat undo never doubles the refund");
});

test("vsi-ac05-a-third-party-cannot-answer-an-offer", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" }), other = createTestActor({ name: "Other" });
  await offerUse(source, recipient);
  await assert.rejects(() => respondVanguardRecipientAction(other, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1", choice: "accept", operationId: "resp-x", confirmed: true }), /No recipient offer matches/);
  assert.equal(getReactions(other).spent, 0, "a third party never spends anything");
});

/* --------------------------------------------------------------- AC7 spatial */

function sceneMock(id, actor) {
  const tokens = new Map(), templates = new Map();
  const scene = {
    id, uuid: `Scene.${id}`, documentName: "Scene", tokens, templates,
    grid: { size: 100, distance: 5, units: "ft" },
    async createEmbeddedDocuments(type, data) {
      const created = data.map((entry, index) => {
        const doc = { id: entry._id ?? `created${index}`, uuid: `Scene.${id}.${type}.${entry._id ?? `created${index}`}`,
          documentName: type, flags: structuredClone(entry.flags ?? {}), x: entry.x, y: entry.y, hidden: entry.hidden === true,
          width: 1, height: 1, actorId: entry.actorId ?? null,
          async update(changes) { Object.assign(this, changes); return this; } };
        (type === "Token" ? tokens : templates).set(doc.id, doc);
        return doc;
      });
      return created;
    },
    async deleteEmbeddedDocuments(type, ids) { for (const docId of ids) (type === "Token" ? tokens : templates).delete(docId); return []; },
  };
  const bearer = { id: actor.id, uuid: `Scene.${id}.Token.${actor.id}`, documentName: "Token", actorId: actor.id,
    x: 100, y: 100, width: 1, height: 1, flags: {}, parent: scene,
    async update(changes) { Object.assign(this, changes); return this; } };
  tokens.set(bearer.id, bearer);
  globalThis.game.scenes.set(id, scene);
  globalThis.game.canvas = { scene, tokens: { placeables: [{ actor, document: bearer }] } };
  return { scene, bearer };
}

test("vsi-ac07-preview-is-read-only-and-conflicts-do-not-write-a-receipt", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Pioneer");
  const { scene } = sceneMock("scene-1", actor);
  const preview = await previewVanguardSpatial(actor, { kind: "vanguardZone", key: "zone-1", action: "place",
    anchorMode: "follow", sceneUuid: scene.uuid, point: { x: 150, y: 150 }, anchorTokenUuid: `Scene.scene-1.Token.${actor.id}` });
  assert.equal(preview.preview.conflicts.length, 0);
  assert.deepEqual(preview.preview.documents, [], "a following zone is token-emanation: no prop document");
  assert.equal(actor.flags.ak5e.deployables, undefined);
  assert.equal(vanguardSpatialUses(actor).length, 0);
});

test("vsi-ac07-token-emanation-aura-creates-no-prop-and-follows-the-bearer", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Pioneer");
  const { scene, bearer } = sceneMock("scene-2", actor);
  const result = await useVanguardSpatial(actor, { kind: "vanguardAura", key: "aura-1", action: "place",
    sceneUuid: scene.uuid, point: { x: 150, y: 150 }, anchorTokenUuid: bearer.uuid }, "spatial-aura");
  assert.equal(result.commit.status, "applied");
  assert.equal(scene.tokens.size, 1, "only the bearer token exists; no prop");
  const record = getDeployable(actor, "aura-1");
  assert.equal(record.mode, "carried");
  assert.equal(record.tokenUuid, null);
  assert.equal(record.anchorTokenUuid, bearer.uuid);
  assert.equal(result.receipt.spatial.kind, "vanguardAura");
});

test("vsi-ac07-grounded-placement-is-explicit-and-creates-one-prop", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("scene-3", actor);
  const result = await useVanguardSpatial(actor, { kind: "vanguardZone", key: "zone-g", action: "place",
    anchorMode: "grounded", sceneUuid: scene.uuid, point: { x: 300, y: 300 }, anchorTokenUuid: bearer.uuid, overrides: ["grounded"] }, "spatial-grounded");
  assert.equal(result.commit.status, "applied");
  assert.equal(scene.tokens.size, 2, "the grounded reading creates one prop token");
  assert.equal(getDeployable(actor, "zone-g").mode, "planted");
});

// A direct call to the validator through the command payload proves the guard.
async function expectGroundedAuraRejected(actor, scene, bearer) {
  return useVanguardSpatial(actor, { kind: "vanguardAura", key: "aura-g", action: "place", anchorMode: "grounded",
    sceneUuid: scene.uuid, point: { x: 1, y: 1 }, anchorTokenUuid: bearer.uuid }, "spatial-bad");
}

test("vsi-ac07-grounded-aura-is-rejected-before-any-write", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Pioneer");
  const { scene, bearer } = sceneMock("scene-4", actor);
  await assert.rejects(() => expectGroundedAuraRejected(actor, scene, bearer), /only the follow reading/);
  assert.equal(actor.flags.ak5e.deployables, undefined);
  assert.equal(scene.tokens.size, 1);
});

test("vsi-ac07-spatial-undo-uses-the-same-command-and-republishes-the-receipt", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("scene-5", actor);
  const placed = await useVanguardSpatial(actor, { kind: "vanguardZone", key: "zone-u", action: "place",
    sceneUuid: scene.uuid, point: { x: 200, y: 200 }, anchorTokenUuid: bearer.uuid }, "spatial-place");
  assert.equal(getDeployable(actor, "zone-u").revision, 1);
  const undone = await undoVanguardSpatial(actor, { kind: "vanguardZone", key: "zone-u", sceneUuid: scene.uuid,
    targetUseId: "spatial-place", expectedRevision: 1 }, "spatial-undo");
  assert.equal(undone.commit.status, "undone");
  assert.equal(getDeployable(actor, "zone-u"), null);
  assert.equal(vanguardUses.isCommand("vanguardSpatial"), true);
  assert.equal(vanguardSpatialUses(actor).length, 2, "place and undo receipts share the one spatial command");
});

/* --------------------------------------------------------------- AC9 Acumen */

test("vsi-ac09-acumen-projects-the-canonical-pool-once-includes-officer", async () => {
  setup({ isGM: true });
  clearPoolRegistry();
  definePool({ id: "acumen", label: "Acumen", max: 9, recovery: [{ on: "lr", amount: "full" }] });
  const pc = vanguard("Tactician");
  pc.items.set("tactician", createTestItem({ id: "tactician", type: "subclass", name: "Tactician" }, pc));
  const officer = createTestItem({ id: "officer", type: "background", name: "Military School Graduate",
    flags: { ak5e: { chapterTwoId: "background-military-school-graduate" } } }, pc);
  pc.items.set(officer.id, officer);
  pc.flags.ak5e.resourcePools = { acumen: { value: 5 } };
  const trackers = featureTrackers(pc);
  assert.equal(trackers.length, 1, "Officer shows no second tracker; the subclass shows nothing extra");
  assert.equal(trackers[0].label, "Acumen");
  assert.equal(trackers[0].maximum, 9, "the canonical maximum already includes Officer +3");
  assert.equal(trackers[0].value, 5, "the spent balance is preserved");
  assert.equal(trackers[0].canonicalPool, "acumen");
});

test("vsi-ac09-acumen-writes-the-shared-pool-and-rest-writes-no-local-counter", async () => {
  setup({ isGM: true });
  clearPoolRegistry();
  definePool({ id: "acumen", label: "Acumen", max: 9, recovery: [{ on: "lr", amount: "full" }] });
  const pc = vanguard("Tactician");
  pc.items.set("tactician", createTestItem({ id: "tactician", type: "subclass", name: "Tactician" }, pc));
  const officer = createTestItem({ id: "officer", type: "background", name: "Military School Graduate",
    flags: { ak5e: { chapterTwoId: "background-military-school-graduate" } } }, pc);
  pc.items.set(officer.id, officer);
  const writes = [];
  const baseUpdate = officer.update.bind(officer);
  officer.update = async (changes, options) => { writes.push(changes); return baseUpdate(changes, options); };
  pc.flags.ak5e.resourcePools = { acumen: { value: 5 } };
  await setFeatureCounter(pc, officer.id, "uses", 7);
  assert.equal(pc.flags.ak5e.resourcePools.acumen.value, 7);
  assert.equal(writes.length, 0, "no parallel system.uses write");
  await recoverFeatureTrackers(pc, {}, { type: "long" });
  assert.equal(writes.length, 0, "rest recovery never writes a second local counter");
  assert.equal(pc.flags.ak5e.resourcePools.acumen.value, 7, "the shared pool owns its own recovery");
});

/* ---------------------------------------------------------------- AC10 B-315 */

function stormActor(armed) {
  const actor = vanguard("Storm");
  actor.flags.ak5e = { vanguard: { enabled: true, approachingStormArmed: armed } };
  return actor;
}

test("vsi-ac10-null-combat-round-never-injects-approaching-storm", () => {
  setup({ isGM: true });
  for (const round of [null, undefined, "3", NaN, 1.5]) {
    const actor = stormActor({ bonus: 10, useId: `s-${String(round)}`, combatId: "Combat.1", round: 1, reading: "once", componentIndex: 0 });
    globalThis.game.combat = { uuid: "Combat.1", started: true, round, turns: [] };
    const roll = { parts: ["1d8"], options: {} };
    vanguardPreRollDamage({ subject: { actor }, rolls: [roll] }, {}, {});
    assert.deepEqual(roll.parts, ["1d8"], `combat round ${String(round)} must leave the native roll unchanged`);
  }
});

test("vsi-ac10-missing-combat-may-use-a-valid-armed-round-and-matching-combat-still-applies", () => {
  setup({ isGM: true });
  const outside = stormActor({ bonus: 10, useId: "s-out", combatId: null, round: 2, reading: "once", componentIndex: 0 });
  globalThis.game.combat = null;
  const roll = { parts: ["1d8"], options: {} };
  vanguardPreRollDamage({ subject: { actor: outside }, rolls: [roll] }, {}, {});
  assert.deepEqual(roll.parts, ["1d8", "10"]);

  const inside = stormActor({ bonus: 10, useId: "s-in", combatId: "Combat.1", round: 2, reading: "once", componentIndex: 0 });
  globalThis.game.combat = { uuid: "Combat.1", started: true, round: 2, turns: [] };
  const matching = { parts: ["1d8"], options: {} };
  vanguardPreRollDamage({ subject: { actor: inside }, rolls: [matching] }, {}, {});
  assert.deepEqual(matching.parts, ["1d8", "10"]);
});

/* ------------------------- two-client cross-client races ------------------------- */
// Each client holds a stale snapshot of the shared persisted backend: reads see the snapshot,
// writes merge into the backend but never refresh a peer's snapshot. Under the old whole-map
// overwrite the slower client's write silently dropped the peer's entry; per-ID dotted keys
// merge instead. fromUuidSync routes per phase (stale, like a lagging client); fromUuid always
// resolves a fresh snapshot (like a re-read after a write).
function staleClientView(backend) {
  const view = { ...backend, flags: structuredClone(backend.flags),
    ownership: structuredClone(backend.ownership), writes: [] };
  view.update = async (changes = {}, options = {}) => {
    await backend.update(changes, options);
    for (const [path, value] of Object.entries(changes)) setPropertyByPath(view, path, structuredClone(value));
    view.writes.push({ changes: structuredClone(changes), options });
    return view;
  };
  return view;
}

function routeClients({ sync = [], fresh = [] }) {
  const syncRoutes = new Map(sync.map(actor => [actor.uuid, actor]));
  const freshBackends = new Map(fresh.map(actor => [actor.uuid, actor]));
  globalThis.fromUuidSync = uuid => syncRoutes.get(uuid) ?? null;
  globalThis.fromUuid = async uuid => {
    const backend = freshBackends.get(uuid);
    return backend ? staleClientView(backend) : null;
  };
}

async function twoOfferBackends() {
  const backendSource = vanguard("Source");
  const r1 = createTestActor({ name: "R1" });
  const r2 = createTestActor({ name: "R2" });
  await vanguardUses.command(backendSource, "clearTurnProtection", { confirmed: true }, "use-A");
  await vanguardUses.command(backendSource, "clearTurnProtection", { confirmed: true }, "use-B");
  return { backendSource, r1, r2 };
}

test("vsi-xclient-offer-order-a-then-b-keeps-both", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, r1, r2 } = await twoOfferBackends();
  // Both clients snapshot before either offer lands: each peer read is stale.
  const clientA = staleClientView(backendSource);
  const clientB = staleClientView(backendSource);
  routeClients({ sync: [clientA, r1, r2], fresh: [backendSource] });
  const invA = await offerVanguardRecipientAction(clientA, { useId: "use-A", key: "slot-a", recipientActorUuid: r1.uuid, kind: "tactic" });
  routeClients({ sync: [clientB, r1, r2], fresh: [backendSource] });
  const invB = await offerVanguardRecipientAction(clientB, { useId: "use-B", key: "slot-b", recipientActorUuid: r2.uuid, kind: "tactic" });
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations;
  assert.ok(stored[invA.id], "client A's offer survives client B's later whole-state write");
  assert.ok(stored[invB.id], "client B's offer is recorded");
  assert.equal(stored[invA.id].status, "offered");
  assert.equal(stored[invB.id].status, "offered");
});

test("vsi-xclient-offer-order-b-then-a-keeps-both", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, r1, r2 } = await twoOfferBackends();
  const clientA = staleClientView(backendSource);
  const clientB = staleClientView(backendSource);
  routeClients({ sync: [clientB, r1, r2], fresh: [backendSource] });
  const invB = await offerVanguardRecipientAction(clientB, { useId: "use-B", key: "slot-b", recipientActorUuid: r2.uuid, kind: "tactic" });
  routeClients({ sync: [clientA, r1, r2], fresh: [backendSource] });
  const invA = await offerVanguardRecipientAction(clientA, { useId: "use-A", key: "slot-a", recipientActorUuid: r1.uuid, kind: "tactic" });
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations;
  assert.ok(stored[invA.id], "client A's later offer merges instead of replacing");
  assert.ok(stored[invB.id], "client B's earlier offer survives");
  assert.equal(Object.keys(stored).length, 2);
});

async function twoResponseBackends() {
  const { backendSource, r1, r2 } = await twoOfferBackends();
  const invA = await offerVanguardRecipientAction(backendSource, { useId: "use-A", key: "slot-a", recipientActorUuid: r1.uuid, kind: "tactic" });
  const invB = await offerVanguardRecipientAction(backendSource, { useId: "use-B", key: "slot-b", recipientActorUuid: r2.uuid, kind: "tactic" });
  return { backendSource, r1, r2, invA, invB };
}

test("vsi-xclient-response-order-a-then-b-keeps-both-mirrors", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, r1, r2, invA, invB } = await twoResponseBackends();
  // Both clients snapshot the source before either response mirror lands.
  const srcA = staleClientView(backendSource);
  const srcB = staleClientView(backendSource);
  routeClients({ sync: [srcA, r1, r2], fresh: [backendSource, r1, r2] });
  const repA = await respondVanguardRecipientAction(r1, { sourceActorUuid: backendSource.uuid, useId: "use-A", key: "slot-a", choice: "accept", operationId: "resp-a", confirmed: true });
  assert.equal(repA.status, "responded");
  routeClients({ sync: [srcB, r1, r2], fresh: [backendSource, r1, r2] });
  const repB = await respondVanguardRecipientAction(r2, { sourceActorUuid: backendSource.uuid, useId: "use-B", key: "slot-b", choice: "accept", operationId: "resp-b", confirmed: true });
  assert.equal(repB.status, "responded");
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations;
  assert.equal(stored[invA.id].status, "responded", "client A's mirror survives client B's later write");
  assert.equal(stored[invB.id].status, "responded");
  assert.ok(stored[invA.id].replies["resp-a"], "client A's mirror entry is present");
  assert.ok(stored[invB.id].replies["resp-b"], "client B's mirror entry is present");
  assert.equal(getReactions(r1).spent, 1, "each recipient spent exactly one Reaction");
  assert.equal(getReactions(r2).spent, 1);
  assert.equal(r1.flags.ak5e.vanguardRecipientReplies.replies["resp-a"].status, "responded", "no reply record was lost");
  assert.equal(r2.flags.ak5e.vanguardRecipientReplies.replies["resp-b"].status, "responded");
});

test("vsi-xclient-response-order-b-then-a-keeps-both-mirrors", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, r1, r2, invA, invB } = await twoResponseBackends();
  const srcA = staleClientView(backendSource);
  const srcB = staleClientView(backendSource);
  routeClients({ sync: [srcB, r1, r2], fresh: [backendSource, r1, r2] });
  const repB = await respondVanguardRecipientAction(r2, { sourceActorUuid: backendSource.uuid, useId: "use-B", key: "slot-b", choice: "accept", operationId: "resp-b", confirmed: true });
  assert.equal(repB.status, "responded");
  routeClients({ sync: [srcA, r1, r2], fresh: [backendSource, r1, r2] });
  const repA = await respondVanguardRecipientAction(r1, { sourceActorUuid: backendSource.uuid, useId: "use-A", key: "slot-a", choice: "accept", operationId: "resp-a", confirmed: true });
  assert.equal(repA.status, "responded");
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations;
  assert.equal(stored[invA.id].status, "responded");
  assert.equal(stored[invB.id].status, "responded", "client B's earlier mirror survives");
  assert.ok(stored[invA.id].replies["resp-a"]);
  assert.ok(stored[invB.id].replies["resp-b"]);
  assert.equal(getReactions(r1).spent, 1);
  assert.equal(getReactions(r2).spent, 1);
});

test("vsi-xclient-undone-invitation-allows-a-fresh-response", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const backendSource = vanguard("Source");
  const recipient = createTestActor({ name: "Ally" });
  await vanguardUses.command(backendSource, "clearTurnProtection", { confirmed: true }, "use-1");
  const invitation = await offerVanguardRecipientAction(backendSource, { useId: "use-1", key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" });
  // Client B snapshots the offered invitation before client A answers.
  const srcB = staleClientView(backendSource);
  const recipB = staleClientView(recipient);
  routeClients({ sync: [backendSource, recipient], fresh: [backendSource, recipient] });
  await respondVanguardRecipientAction(recipient, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "resp-a", confirmed: true });
  assert.equal(getReactions(recipient).spent, 1);
  const undone = await undoVanguardRecipientAction(recipient, { operationId: "resp-a" });
  assert.equal(undone.status, "undone");
  assert.equal(getReactions(recipient).spent, 0, "the undo refunded the one Reaction");
  // Client B answers from its stale offered snapshot after the undo landed: allowed, one charge.
  routeClients({ sync: [srcB, recipB], fresh: [backendSource, recipient] });
  const fresh = await respondVanguardRecipientAction(recipB, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "resp-b", confirmed: true });
  assert.equal(fresh.status, "responded");
  assert.equal(getReactions(recipient).spent, 1, "the fresh response charges exactly once");
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  const live = Object.values(stored.replies ?? {}).filter(entry => entry?.status === "responded" || entry?.status === "declined");
  assert.equal(live.length, 1);
  assert.equal(live[0].operationId, "resp-b");
});

/* ------------------------- overlapping writes heal on the next read ------------------------- */
// The source mutex is per-client, so when two clients answer the same invitation from stale
// snapshots, BOTH pre-spend guards pass, both spend, both write and both confirm reads see only
// their own mirror: each concludes it won and neither refunds. The repair is eventual
// consistency: the next read by anyone re-derives the deterministic winner (earliest createdAt,
// tie on the smaller operation id) and retires every other live reply with a stable-receipt
// refund. This test builds that both-win state, then reconciles it through a third read.
test("vsi-xclient-overlapping-accepts-reconcile-via-third-read-with-one-refund", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const backendSource = vanguard("Source");
  const recipient = createTestActor({ name: "Ally" });
  const stranger = createTestActor({ name: "Stranger" });
  await setReactionMax(recipient, 2);
  await vanguardUses.command(backendSource, "clearTurnProtection", { confirmed: true }, "use-1");
  const invitation = await offerVanguardRecipientAction(backendSource, { useId: "use-1", key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" });
  // Client A answers first through the public API: spends, writes reply+mirror, wins for now.
  const first = await respondVanguardRecipientAction(recipient, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "resp-a", confirmed: true });
  assert.equal(first.status, "responded");
  assert.equal(getReactions(recipient).spent, 1);
  // Client B answers the same invitation from a stale snapshot taken before client A's mirror
  // landed, so its terminal and sibling guards pass too: it spends and writes its own reply and
  // mirror. Written directly (rather than through a stale full respond) so both stable receipts
  // survive: a stale budget spend would also clobber the receipt map, which is trigger-events
  // territory, not this work package.
  const tags = [`source:${backendSource.uuid}`, "kind:tactic"];
  const spentB = await spendReaction(recipient, { triggerId: "resp-b:response", tags, receipt: "vanguardRecipient_resp-b", perTrigger: true });
  assert.equal(spentB.ok, true);
  const replyB = { operationId: "resp-b", invitationId: invitation.id, kind: "tactic", key: "slot",
    useId: "use-1", sourceActorUuid: backendSource.uuid, recipientActorUuid: recipient.uuid,
    choice: "accept", status: "responded", confirmed: true,
    reaction: { required: true, spent: true, pool: "base", shortfall: false, receiptId: "vanguardRecipient_resp-b" },
    warnings: [], createdAt: Number(first.createdAt) + 1, epoch: 0, fingerprint: "overlap-b", revision: 1 };
  await recipient.update({ [`flags.ak5e.vanguardRecipientReplies.replies.resp-b`]: structuredClone(replyB) });
  await backendSource.update({ [`flags.ak5e.vanguardRecipients.invitations.${invitation.id}.replies.resp-b`]: structuredClone(replyB) });
  // Both-win precondition: two live mirrors, two charges, one terminal.
  const raced = backendSource.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  assert.equal(Object.values(raced.replies ?? {}).filter(entry => entry?.status === "responded").length, 2);
  assert.equal(getReactions(recipient).spent, 2);
  assert.equal(raced.status, "responded");
  // A third read by anyone (here a stranger with no stake in the invitation) fires the same
  // reconcile the response and mirror paths run: the strictly earlier reply wins, the loser is
  // retired and its Reaction is refunded exactly once through its stable receipt.
  getVanguardRecipientActions(stranger);
  await new Promise(resolve => setTimeout(resolve, 0));
  const healed = backendSource.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  const live = Object.values(healed.replies ?? {}).filter(entry => entry?.status === "responded" || entry?.status === "declined");
  assert.equal(live.length, 1, "exactly one live response owns the invitation after the third read");
  assert.equal(live[0].operationId, "resp-a", "the strictly earlier response wins");
  assert.equal(healed.replies["resp-b"].status, "undone", "the loser is retired, never erased");
  assert.equal(healed.replies["resp-b"].supersededBy, "resp-a");
  assert.equal(healed.status, "responded");
  assert.equal(healed.choice, "accept");
  assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["resp-b"].status, "undone");
  assert.equal(getReactions(recipient).spent, 1, "the loser's Reaction is refunded; the winner's charge stands");
  // Idempotent and same-ID safe: repeating the reconcile changes nothing and refunds nothing twice.
  const again = await reconcileVanguardRecipientInvitation(backendSource, invitation.id);
  assert.equal(again.status, "settled");
  assert.deepEqual(again.losers, []);
  assert.equal(getReactions(recipient).spent, 1);
});

test("vsi-refund-superseded-response-keeps-its-local-spend-on-failure", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard("Source");
  const recipient = createTestActor({ name: "Ally" });
  await setReactionMax(recipient, 2);
  const invitation = await offerUse(source, recipient);
  const staleSource = staleClientView(source);
  await respondVanguardRecipientAction(recipient, {
    sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1",
    choice: "accept", operationId: "retry-a", confirmed: true,
  });
  const staleRecipient = staleClientView(recipient);
  staleRecipient.flags.ak5e.vanguardRecipientReplies.replies = {};
  const update = staleRecipient.update.bind(staleRecipient);
  staleRecipient.update = async patch => {
    if (patch["flags.ak5e.reactionBudget"]?.["==receipts"]?.["vanguardRecipient_retry-b"]?.refunded) {
      throw new Error("Refund temporarily unavailable");
    }
    return update(patch);
  };
  routeClients({ sync: [staleSource, staleRecipient], fresh: [source, recipient] });
  await assert.rejects(() => respondVanguardRecipientAction(staleRecipient, {
    sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1",
    choice: "accept", operationId: "retry-b", confirmed: true,
  }), /already responded/);
  const stored = source.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  assert.equal(stored.replies["retry-b"].status, "responded");
  assert.equal(stored.replies["retry-b"].needsRefund, true);
  assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-b"].status, "responded");
  assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-b"].reaction.spent, true);
  assert.equal(getReactions(recipient).spent, 2);
  routeClients({ sync: [source, recipient], fresh: [source, recipient] });
  await reconcileVanguardRecipientInvitation(source, invitation.id);
  assert.equal(stored.replies["retry-b"].status, "undone");
  assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-b"].status, "undone");
  assert.equal(getReactions(recipient).spent, 1);
});

async function pendingRefundBackends() {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard("Source");
  const recipient = createTestActor({ name: "Ally" });
  await setReactionMax(recipient, 2);
  const invitation = await offerUse(source, recipient);
  const first = await respondVanguardRecipientAction(recipient, {
    sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1",
    choice: "accept", operationId: "retry-a", confirmed: true,
  });
  const receiptId = "vanguardRecipient_retry-b";
  assert.equal((await spendReaction(recipient, {
    triggerId: "retry-b:response", receipt: receiptId, perTrigger: true,
  })).ok, true);
  const loser = {
    ...structuredClone(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-a"]),
    operationId: "retry-b", createdAt: Number(first.createdAt) + 1,
    reaction: { ...first.reaction, spent: true, receiptId },
  };
  await recipient.update({ "flags.ak5e.vanguardRecipientReplies.replies.retry-b": structuredClone(loser) });
  await source.update({ [`flags.ak5e.vanguardRecipients.invitations.${invitation.id}.replies.retry-b`]: structuredClone(loser) });
  return { source, recipient, invitation, receiptId };
}

for (const retryVia of ["reconcile", "scan", "respond", "mirror", "scan-after-undo"]) {
  test(`vsi-refund-missing-recipient-stays-live-and-retries-via-${retryVia}`, async () => {
    const { source, recipient, invitation } = await pendingRefundBackends();
    routeClients({ sync: [source], fresh: [source] });
    const pending = await reconcileVanguardRecipientInvitation(source, invitation.id);
    const stored = source.flags.ak5e.vanguardRecipients.invitations[invitation.id];
    assert.equal(pending.status, "pendingRefund");
    assert.equal(stored.replies["retry-b"].status, "responded", "an unpaid refund is not retired");
    assert.equal(stored.replies["retry-b"].needsRefund, true);
    assert.equal(stored.replies["retry-b"].reaction.spent, true);
    assert.equal(stored.replies["retry-b"].supersededBy, undefined);
    assert.equal(getReactions(recipient).spent, 2);
    if (retryVia === "scan-after-undo") {
      await undoVanguardRecipientAction(recipient, { operationId: "retry-a" });
      assert.equal(stored.status, "undone");
      assert.equal(stored.replies["retry-b"].needsRefund, true);
      assert.equal(getReactions(recipient).spent, 1, "the pending loser cannot become the winner");
    }
    routeClients({ sync: [source, recipient], fresh: [source, recipient] });
    if (retryVia === "scan" || retryVia === "scan-after-undo") {
      getVanguardRecipientActions(recipient);
      await new Promise(resolve => setTimeout(resolve, 0));
    } else if (retryVia === "respond") {
      const replay = await respondVanguardRecipientAction(recipient, {
        sourceActorUuid: source.uuid, useId: "use-1", key: "slot-1",
        choice: "accept", operationId: "retry-b", confirmed: true,
      });
      assert.equal(replay.operationId, "retry-b", "the retry is also same-ID safe");
      assert.equal(replay.status, "undone", "a replay returns the reconciled loser without spending again");
    } else if (retryVia === "mirror") {
      await undoVanguardRecipientAction(recipient, { operationId: "retry-a" });
    } else {
      await reconcileVanguardRecipientInvitation(source, invitation.id);
    }
    assert.equal(stored.replies["retry-b"].status, "undone");
    assert.equal(stored.replies["retry-b"].needsRefund, false);
    assert.equal(stored.replies["retry-b"].supersededBy, "retry-a");
    assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-b"].status, "undone");
    const expectedSpent = retryVia === "mirror" || retryVia === "scan-after-undo" ? 0 : 1;
    assert.equal(getReactions(recipient).spent, expectedSpent);
    const again = await reconcileVanguardRecipientInvitation(source, invitation.id);
    assert.equal(again.status, "settled");
    assert.deepEqual(again.losers, []);
    assert.equal(getReactions(recipient).spent, expectedSpent, "a settled retry never refunds twice");
  });
}

for (const failure of ["rejected", "throws"]) {
  test(`vsi-refund-${failure}-stays-live-until-success`, async () => {
    const { source, recipient, invitation, receiptId } = await pendingRefundBackends();
    const receipt = structuredClone(recipient.flags.ak5e.reactionBudget.receipts[receiptId]);
    const update = recipient.update.bind(recipient);
    if (failure === "rejected") {
      delete recipient.flags.ak5e.reactionBudget.receipts[receiptId];
    } else {
      recipient.update = async patch => {
        if (Object.hasOwn(patch, "flags.ak5e.reactionBudget")) throw new Error("Refund temporarily unavailable");
        return update(patch);
      };
    }
    const pending = await reconcileVanguardRecipientInvitation(source, invitation.id);
    const stored = source.flags.ak5e.vanguardRecipients.invitations[invitation.id];
    assert.equal(pending.status, "pendingRefund");
    assert.equal(stored.replies["retry-b"].status, "responded");
    assert.equal(stored.replies["retry-b"].needsRefund, true);
    assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["retry-b"].status, "responded");
    assert.equal(getReactions(recipient).spent, 2);
    recipient.update = update;
    recipient.flags.ak5e.reactionBudget.receipts[receiptId] = receipt;
    await reconcileVanguardRecipientInvitation(source, invitation.id);
    assert.equal(stored.replies["retry-b"].status, "undone");
    assert.equal(getReactions(recipient).spent, 1);
    await reconcileVanguardRecipientInvitation(source, invitation.id);
    assert.equal(getReactions(recipient).spent, 1);
  });
}
