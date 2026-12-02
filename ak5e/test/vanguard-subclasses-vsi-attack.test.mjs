/**
 * VSI attack tests — adversarial inputs against the recipient API, the spatial seam,
 * the Acumen projection and the B-315 round guard. Each rejection must leave no write.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, setPropertyByPath } from "./base-classes-fixture.mjs";
import { vanguardUses, registerVanguardSpatialKinds, previewVanguardSpatial, useVanguardSpatial, vanguardSpatialUses } from "../scripts/vanguard-uses.mjs";
import { registerVanguardRecipientActionKind, offerVanguardRecipientAction, respondVanguardRecipientAction, getVanguardRecipientActions } from "../scripts/vanguard-recipient-actions.mjs";
import { grantExtraReaction, getReactions, spendReaction } from "../scripts/trigger-events.mjs";
import { getDeployable } from "../scripts/deployable-tokens.mjs";
import { definePool, clearPoolRegistry } from "../scripts/resource-pools.mjs";
import { featureTrackers, setFeatureCounter } from "../scripts/feature-trackers.mjs";
import { vanguardPreRollDamage } from "../scripts/vanguard-resolution.mjs";

const PLAYER = { id: "player", name: "Player", isGM: false, targets: new Set() };
let world;
const setup = (options = {}) => { world = setupFoundryGlobals(options); return world; };
test.afterEach(() => teardownFoundryGlobals());

const vanguard = (name = "Vanguard") => createTestActor({ name, class: "vanguard", level: 5,
  flags: { ak5e: { vanguard: { enabled: true } } } });

const POLICY = {
  choices: [{ value: "accept", label: "Accept" }, { value: "decline", label: "Decline" }],
  derive(source, { receipt, kind }) {
    if (receipt?.command !== "clearTurnProtection") throw new Error("That use is not a tactic response.");
    return { action: { name: "tacticResponse", label: "Tactic response", reaction: true,
      tags: [`source:${source.uuid}`, `kind:${kind}`] } };
  },
  validateTarget() { return true; },
  validateRevert() { return true; },
};
const registerKinds = () => registerVanguardRecipientActionKind("tactic", POLICY);

async function offer(source, recipient, id = "use-1") {
  await vanguardUses.command(source, "clearTurnProtection", { confirmed: true }, id);
  return offerVanguardRecipientAction(source, { useId: id, key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" });
}

/* ------------------------------------------------------------- recipient attacks */

test("vsi-atk01-prototype-and-malformed-identifiers-are-rejected-before-a-write", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await vanguardUses.command(source, "clearTurnProtection", { confirmed: true }, "use-1");
  for (const key of ["__proto__", "constructor", "a__b", "with space"]) {
    await assert.rejects(() => offerVanguardRecipientAction(source, { useId: "use-1", key, recipientActorUuid: recipient.uuid, kind: "tactic" }), /Invalid key/);
  }
  for (const useId of ["", "has space", "x".repeat(61)]) {
    await assert.rejects(() => offerVanguardRecipientAction(source, { useId, key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" }), /useId|Invalid/);
  }
  await assert.rejects(() => offerVanguardRecipientAction(source, { useId: "use-1", key: "slot", recipientActorUuid: " ", kind: "tactic" }), /recipientActorUuid/);
  await assert.rejects(() => offerVanguardRecipientAction(source, { useId: "use-1", key: "slot", recipientActorUuid: source.uuid, kind: "tactic" }), /another Actor/);
  assert.equal(source.flags.ak5e.vanguardRecipients, undefined, "no partial invitation state was written");
});

test("vsi-atk02-a-forged-invitation-with-an-unknown-kind-cannot-be-answered", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  const invitations = source.flags.ak5e.vanguardRecipients.invitations;
  for (const invitation of Object.values(invitations)) invitation.kind = "ghost";
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "atk-2", confirmed: true }), /Unknown Vanguard recipient kind/);
  assert.equal(getReactions(recipient).spent, 0);
});

test("vsi-atk03-a-choice-outside-the-offer-is-rejected", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "explode", operationId: "atk-3", confirmed: true }), /offered recipient responses/);
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "", operationId: "atk-3", confirmed: true }), /choice/);
  assert.equal(getReactions(recipient).spent, 0);
});

test("vsi-atk04-a-stale-offer-whose-source-use-was-undone-cannot-be-answered", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  await vanguardUses.command(source, "undoUse", { useId: "use-1" }, "undo-1");
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "atk-4", confirmed: true }), /no longer active/);
  assert.equal(getReactions(recipient).spent, 0);
});

test("vsi-atk05-concurrent-same-operation-responses-charge-once", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  const reply = { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "atk-5", confirmed: true };
  const [first, second] = await Promise.all([
    respondVanguardRecipientAction(recipient, reply),
    respondVanguardRecipientAction(recipient, reply),
  ]);
  assert.equal(first.operationId, second.operationId);
  assert.equal(getReactions(recipient).spent, 1, "one charge despite two racing clients");
});

test("vsi-atk06-a-restricted-extra-for-another-source-is-never-spent", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  await grantExtraReaction(recipient, { id: "foreign", count: 1, restrictedTo: ["source:Actor.somebody-else"], atTurnStart: "expire" });
  const reply = await respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "atk-6", confirmed: true });
  assert.equal(reply.reaction.pool, "base");
  assert.equal(getReactions(recipient).extra.find(entry => entry.id === "foreign").spent, 0);
});

test("vsi-atk07-an-unwritable-source-receives-a-validated-relay-not-a-silent-miss", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await offer(source, recipient);
  source.update = async () => { throw new Error("no permission"); };
  const reply = await respondVanguardRecipientAction(recipient, { sourceActorUuid: source.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "atk-7", confirmed: true });
  assert.equal(reply.mirror, "relayed");
  const relayed = globalThis.game.messages.some(message => message.flags?.ak5e?.vanguardRecipientReplyRelay);
  assert.equal(relayed, true, "the recipient's client publishes a public relay for the source owner/GM");
});

test("vsi-atk08-an-unresolvable-source-actor-is-refused", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const recipient = createTestActor({ name: "Ally" });
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: "Actor.missing", useId: "u", key: "k", choice: "accept", operationId: "atk-8", confirmed: true }), /not available/);
  assert.equal(getReactions(recipient).spent, 0);
});

/* --------------------------------------------------------------- spatial attacks */

function sceneMock(id, actor) {
  const tokens = new Map(), templates = new Map();
  const scene = {
    id, uuid: `Scene.${id}`, documentName: "Scene", tokens, templates,
    grid: { size: 100, distance: 5, units: "ft" },
    async createEmbeddedDocuments(type, data) {
      return data.map((entry, index) => {
        const docId = entry._id ?? `created${index}`;
        const doc = { id: docId, uuid: `Scene.${id}.${type}.${docId}`, documentName: type,
          flags: structuredClone(entry.flags ?? {}), x: entry.x, y: entry.y, hidden: entry.hidden === true,
          width: 1, height: 1, actorId: entry.actorId ?? null,
          async update(changes) { Object.assign(this, changes); return this; } };
        (type === "Token" ? tokens : templates).set(doc.id, doc);
        return doc;
      });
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

test("vsi-atk09-spatial-identifiers-coordinates-and-modes-are-strictly-typed", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("atk-scene", actor);
  const base = { kind: "vanguardZone", key: "k", action: "place", sceneUuid: scene.uuid, anchorTokenUuid: bearer.uuid, point: { x: 100, y: 100 } };
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, kind: "vanguardFort" }), /registered Vanguard spatial kind/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, action: "explode" }), /spatial action/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, anchorMode: "fixed-only" }), /follow default/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, point: { x: "100", y: 0 } }), /finite number/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, point: { x: Infinity, y: 0 } }), /finite number/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, expectedRevision: "1" }), /expected revision/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, expectedRevision: -1 }), /expected revision/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, expectedRevision: 1.5 }), /expected revision/);
  await assert.rejects(() => previewVanguardSpatial(actor, { ...base, key: "__proto__" }), /stable spatial key/);
});

test("vsi-atk10-a-stale-spatial-revision-never-writes-a-second-record", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("atk-scene-2", actor);
  const options = { kind: "vanguardZone", key: "zone-a", action: "place", sceneUuid: scene.uuid,
    point: { x: 200, y: 200 }, anchorTokenUuid: bearer.uuid };
  await useVanguardSpatial(actor, options, "atk-place");
  await assert.rejects(() => useVanguardSpatial(actor, { ...options, expectedRevision: 0 }, "atk-place-2"), /Stale preview|Stale operation/);
  assert.equal(getDeployable(actor, "zone-a").revision, 1);
  assert.equal(vanguardSpatialUses(actor).length, 1, "the rejected attempt left no receipt");
});

test("vsi-atk11-replaying-the-same-operation-is-single-and-idempotent", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("atk-scene-3", actor);
  const options = { kind: "vanguardAura", key: "aura-r", action: "place", sceneUuid: scene.uuid,
    point: { x: 100, y: 100 }, anchorTokenUuid: bearer.uuid };
  const first = await useVanguardSpatial(actor, options, "atk-replay");
  const second = await useVanguardSpatial(actor, options, "atk-replay");
  assert.equal(first.commit.status, "applied");
  assert.equal(second.commit.status, "applied");
  assert.equal(getDeployable(actor, "aura-r").revision, 1);
  assert.equal(scene.tokens.size, 1, "no duplicate prop");
  assert.equal(vanguardSpatialUses(actor).length, 1);
});

test("vsi-atk12-caller-extras-never-reach-the-persisted-receipt", async () => {
  setup({ isGM: true });
  registerVanguardSpatialKinds();
  const actor = vanguard("Tactician");
  const { scene, bearer } = sceneMock("atk-scene-4", actor);
  const result = await useVanguardSpatial(actor, { kind: "vanguardAura", key: "aura-x", action: "place",
    sceneUuid: scene.uuid, point: { x: 100, y: 100 }, anchorTokenUuid: bearer.uuid, arbitrary: { hp: 0 }, overrides: [] }, "atk-extras");
  assert.deepEqual(Object.keys(result.receipt.data).sort(), ["deployable", "sourceRef"]);
  assert.equal(result.receipt.data.sourceRef.actorUuid, actor.uuid);
  assert.equal(Object.hasOwn(result.receipt.data.deployable, "arbitrary"), false);
});

/* ------------------------------------------------------------ Acumen and B-315 */

test("vsi-atk13-acumen-tracker-rejects-fractional-negative-and-oversized-values", async () => {
  setup({ isGM: true });
  clearPoolRegistry();
  definePool({ id: "acumen", label: "Acumen", max: 9, recovery: [{ on: "lr", amount: "full" }] });
  const pc = vanguard("Tactician");
  pc.items.set("tactician", createTestItem({ id: "tactician", type: "subclass", name: "Tactician" }, pc));
  const officer = createTestItem({ id: "officer", type: "background", name: "Military School Graduate",
    flags: { ak5e: { chapterTwoId: "background-military-school-graduate" } } }, pc);
  pc.items.set(officer.id, officer);
  pc.flags.ak5e.resourcePools = { acumen: { value: 5 } };
  assert.equal(featureTrackers(pc).length, 1);
  for (const value of [1.5, -1, 10]) {
    await assert.rejects(() => setFeatureCounter(pc, officer.id, "uses", value), /whole number/);
  }
  assert.equal(pc.flags.ak5e.resourcePools.acumen.value, 5, "rejected input changed nothing");
});

test("vsi-atk14-a-corrupt-canonical-pool-value-never-crashes-rendering", () => {
  setup({ isGM: true });
  clearPoolRegistry();
  definePool({ id: "acumen", label: "Acumen", max: 9 });
  const pc = vanguard("Tactician");
  pc.items.set("tactician", createTestItem({ id: "tactician", type: "subclass", name: "Tactician" }, pc));
  const officer = createTestItem({ id: "officer", type: "background", name: "Military School Graduate",
    flags: { ak5e: { chapterTwoId: "background-military-school-graduate" } } }, pc);
  pc.items.set(officer.id, officer);
  pc.flags.ak5e.resourcePools = { acumen: { value: "many" } };
  const trackers = featureTrackers(pc);
  assert.equal(trackers.length, 1);
  assert.ok(Number.isInteger(trackers[0].value) && trackers[0].value >= 0);
});

test("vsi-atk15-b315-non-integer-armed-rounds-stay-ineligible", () => {
  setup({ isGM: true });
  for (const armedRound of ["2", -1, 1.5, NaN, null]) {
    const actor = vanguard("Storm");
    actor.flags.ak5e = { vanguard: { enabled: true, approachingStormArmed: { bonus: 10, useId: `b-${String(armedRound)}`,
      combatId: null, round: armedRound, reading: "once", componentIndex: 0 } } };
    globalThis.game.combat = null;
    const roll = { parts: ["1d8"], options: {} };
    vanguardPreRollDamage({ subject: { actor }, rolls: [roll] }, {}, {});
    assert.deepEqual(roll.parts, ["1d8"], `armed round ${String(armedRound)} must not be coerced into eligibility`);
  }
});

test("vsi-atk16-round-zero-is-valid-and-a-matching-combat-still-applies", () => {
  setup({ isGM: true });
  const actor = vanguard("Storm");
  actor.flags.ak5e = { vanguard: { enabled: true, approachingStormArmed: { bonus: 10, useId: "b-zero",
    combatId: "Combat.zero", round: 0, reading: "once", componentIndex: 0 } } };
  globalThis.game.combat = { uuid: "Combat.zero", started: true, round: 0, turns: [] };
  const roll = { parts: ["1d8"], options: {} };
  vanguardPreRollDamage({ subject: { actor }, rolls: [roll] }, {}, {});
  assert.deepEqual(roll.parts, ["1d8", "10"]);
});

test("vsi-atk17-offer-does-not-roll-dice-or-post-a-card", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const source = vanguard(), recipient = createTestActor({ name: "Ally" });
  await vanguardUses.command(source, "clearTurnProtection", { confirmed: true }, "use-1");
  const messages = globalThis.game.messages.length;
  await offerVanguardRecipientAction(source, { useId: "use-1", key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" });
  assert.equal(globalThis.game.messages.length, messages, "an offer posts no recipient card and rolls nothing");
  assert.equal(getVanguardRecipientActions(recipient).length, 1);
});

/* ------------------------- cross-client same-invitation races ------------------------- */
// Client B works from snapshots taken before client A's response lands (stale pre-checks);
// fromUuidSync routes per phase (stale, like a lagging client) while fromUuid always resolves
// a fresh snapshot for the confirm re-read.
function xclientView(backend) {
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

function routeXclient({ sync = [], fresh = [] }) {
  const syncRoutes = new Map(sync.map(actor => [actor.uuid, actor]));
  const freshBackends = new Map(fresh.map(actor => [actor.uuid, actor]));
  globalThis.fromUuidSync = uuid => syncRoutes.get(uuid) ?? null;
  globalThis.fromUuid = async uuid => {
    const backend = freshBackends.get(uuid);
    return backend ? xclientView(backend) : null;
  };
}

// Busy-wait for the next millisecond so the two racing responses have a strict createdAt order.
function tick() {
  const mark = Date.now();
  while (Date.now() === mark) { /* one discrete clock step is enough for a strict order */ }
}

async function sameInvitationBackends() {
  const backendSource = vanguard("Source");
  const recipient = createTestActor({ name: "Ally" });
  await vanguardUses.command(backendSource, "clearTurnProtection", { confirmed: true }, "use-1");
  const invitation = await offerVanguardRecipientAction(backendSource, { useId: "use-1", key: "slot", recipientActorUuid: recipient.uuid, kind: "tactic" });
  return { backendSource, recipient, invitation };
}

test("vsi-atk18-concurrent-distinct-declines-converge-on-one-live-response", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, recipient, invitation } = await sameInvitationBackends();
  // Client B snapshots before the first response lands: its terminal and sibling checks pass stale.
  const srcB = xclientView(backendSource);
  const recipB = xclientView(recipient);
  routeXclient({ sync: [backendSource, recipient], fresh: [backendSource, recipient] });
  const first = await respondVanguardRecipientAction(recipient, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "decline", operationId: "resp-a", confirmed: true });
  assert.equal(first.status, "declined");
  tick();
  routeXclient({ sync: [srcB, recipB], fresh: [backendSource, recipient] });
  await assert.rejects(() => respondVanguardRecipientAction(recipB, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "decline", operationId: "resp-b", confirmed: true }), /already declined/);
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  const live = Object.values(stored.replies ?? {}).filter(entry => entry?.status === "responded" || entry?.status === "declined");
  assert.equal(live.length, 1, "exactly one live response owns the invitation");
  assert.equal(live[0].operationId, "resp-a", "the strictly earlier response wins");
  assert.equal(stored.status, "declined");
  assert.equal(recipient.flags.ak5e.vanguardRecipientReplies.replies["resp-b"].status, "undone", "the loser is recorded, never erased");
  assert.equal(getReactions(recipient).spent, 0, "declines never touch the Reaction budget");
});

test("vsi-atk19-a-late-accept-after-a-live-accept-spends-no-second-reaction", async () => {
  setup({ user: PLAYER });
  registerKinds();
  const { backendSource, recipient, invitation } = await sameInvitationBackends();
  // Client B's source snapshot predates the first response; its terminal check passes stale but
  // the recipient's live record still refuses the second distinct response before any spend.
  const srcB = xclientView(backendSource);
  routeXclient({ sync: [backendSource, recipient], fresh: [backendSource, recipient] });
  const first = await respondVanguardRecipientAction(recipient, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "resp-a", confirmed: true });
  assert.equal(first.status, "responded");
  tick();
  routeXclient({ sync: [srcB, recipient], fresh: [backendSource, recipient] });
  await assert.rejects(() => respondVanguardRecipientAction(recipient, { sourceActorUuid: backendSource.uuid, useId: "use-1", key: "slot", choice: "accept", operationId: "resp-b", confirmed: true }), /already has a response/);
  assert.equal(getReactions(recipient).spent, 1, "one charge for one invitation, never per attempt");
  const stored = backendSource.flags.ak5e.vanguardRecipients.invitations[invitation.id];
  assert.equal(stored.status, "responded");
  assert.equal(Object.keys(stored.replies ?? {}).length, 1, "the refused attempt wrote no mirror");
});
