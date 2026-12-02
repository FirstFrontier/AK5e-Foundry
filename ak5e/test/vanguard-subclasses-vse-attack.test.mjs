/**
 * VSE shared play safety: attack tests.
 *
 * Adversarial checks for the same registered entry points as the frozen pair: forged or
 * repeated operation identities, malformed costs, unlisted warning overrides, unauthorised
 * relay handling and double undo. Nothing here weakens a frozen expectation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createPlayUses, spendResource } from "../scripts/play-uses.mjs";
import { confirmPlayUse } from "../scripts/play-uses-sheet.mjs";
import { setReactionStore } from "../scripts/trigger-events.mjs";

const setPath = (object, path, value) => {
  const parts = path.split("."), last = parts.pop();
  let current = object;
  for (const part of parts) current = current[part] ??= {};
  if (last.startsWith("-=")) { delete current[last.slice(2)]; return; }
  current[last] = structuredClone(value);
};

function world({ user = { id: "owner", name: "Owner", isGM: false, isOwner: true }, gm = { id: "gm", name: "GM", isGM: true } } = {}) {
  const messages = [];
  const docs = new Map();
  const dialogs = [];
  globalThis.Hooks = { on() {}, off() {}, async callAll() {} };
  globalThis.game = { user, users: { activeGM: gm, get: id => [gm, user].find(entry => entry.id === id) ?? null }, combat: null, messages, settings: { register() {}, get: () => 0, async set() {} }, time: { worldTime: 0 } };
  globalThis.foundry = { utils: { randomID: () => `id${messages.length}` }, applications: { api: { DialogV2: { async wait(options) { dialogs.push(options); return null; } } } } };
  globalThis.ChatMessage = { implementation: {
    getSpeaker: ({ actor }) => ({ actor: actor.id }),
    async create(data) {
      const message = { id: `msg${messages.length + 1}`, uuid: `ChatMessage.msg${messages.length + 1}`, documentName: "ChatMessage",
        content: data.content ?? "", flags: structuredClone(data.flags ?? {}), author: { id: user.id }, rolls: data.rolls ?? [],
        getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
        async update(changes) { for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; } };
      messages.push(message);
      return message;
    }
  } };
  setReactionStore({ read: () => ({ max: 1, spent: 0, extra: [], triggers: {}, receipts: {} }), async write() {} });
  const track = actor => { docs.set(actor.uuid, actor); return actor; };
  globalThis.fromUuidSync = uuid => docs.get(uuid) ?? null;
  globalThis.fromUuid = async uuid => docs.get(uuid) ?? null;
  const engine = () => createPlayUses({ ns: "vseAttack", label: "VSE attack use", isMember: () => true });
  return { messages, dialogs, track, engine };
}

function actorOf(id, extra = {}) {
  return {
    id, uuid: `Actor.${id}`, name: id, documentName: "Actor", isOwner: true, pack: null,
    flags: { ak5e: {} }, items: [], effects: [],
    system: { attributes: { hp: { value: 20, max: 30, temp: 0 }, prof: 3 }, details: { level: 5 } },
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
    async update(changes) { for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; },
    ...extra
  };
}

test("attack: a finished operation ID is replayed only for the same choices", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  let applies = 0;
  uses.register({ plans: { choice() { return { title: "Choice", warnings: [], apply() { applies += 1; return {}; } }; } } });
  await uses.command(actor, "choice", { confirmed: true, pick: "a" }, "same-id");
  await uses.command(actor, "choice", { confirmed: true, pick: "a" }, "same-id");
  assert.equal(applies, 1, "the recorded use is not re-run");
  // A conflicting claim reusing a finished ID is rejected; it must use a new operation ID.
  await assert.rejects(uses.command(actor, "choice", { confirmed: true, pick: "b" }, "same-id"), /different choices/);
  assert.equal(uses.uses(actor).length, 1, "no second receipt was written");
  assert.equal(uses.receipt(actor, "same-id").data.pick, "a", "the recorded choices govern");
  // Cosmetic naming is not a choice (vanguard-pg PG06 replays a changed targetName).
  await uses.command(actor, "choice", { confirmed: true, pick: "a", targetName: "Different name" }, "same-id");
  assert.equal(uses.receipt(actor, "same-id").data.targetName, undefined, "a cosmetic retry does not rewrite the receipt");
});

test("attack: a pending operation ID resumes with its recorded choices despite an altered retry", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  uses.register({ plans: { recover() { return { title: "Recover", warnings: [], apply(_s, receipt) {
    receipt.targets = [];
    return { "flags.ak5e.branch.recover": true };
  } }; } } });
  const update = actor.update.bind(actor);
  let fault = true;
  actor.update = async changes => {
    if (fault && Object.hasOwn(changes, "flags.ak5e.branch.recover")) { fault = false; throw new Error("simulated fault"); }
    return update(changes);
  };
  await assert.rejects(uses.command(actor, "recover", { confirmed: true, pick: "a" }, "pend-1"), /Not applied yet/);
  assert.equal(uses.receipt(actor, "pend-1").status, "pending");
  // Recovery resumes the recorded use; the altered retry cannot re-point it (ATK10).
  await uses.command(actor, "recover", { confirmed: true, pick: "b" }, "pend-1");
  assert.equal(uses.receipt(actor, "pend-1").status, "complete");
  assert.equal(uses.receipt(actor, "pend-1").data.pick, "a");
  assert.equal(uses.uses(actor).length, 1);
});

test("attack: repeating the same operation ID with the same choices stays idempotent", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
  const uses = w.engine();
  let applies = 0;
  uses.register({ plans: { once() { return { title: "Once", warnings: [], apply(_s, receipt) {
    applies += 1;
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }];
    return { "flags.ak5e.resourcePools.charge.value": 2 };
  } }; } } });
  await uses.command(actor, "once", { confirmed: true, pick: "a" }, "same-data");
  await uses.command(actor, "once", { confirmed: true, pick: "a" }, "same-data");
  assert.equal(applies, 1);
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 2);
});

test("attack: malformed operation IDs are rejected before any write", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  uses.register({ plans: { idle() { return { title: "Idle", warnings: [], apply() { return {}; } }; } } });
  for (const id of ["", "has space", "x".repeat(61), "a/b", 42, null]) {
    await assert.rejects(uses.command(actor, "idle", { confirmed: true }, id), /stable operation ID/i);
  }
  assert.equal(w.messages.length, 0);
});

test("attack: unknown and prototype-named commands cannot be dispatched", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  for (const name of ["constructor", "toString", "__proto__", "missing"]) {
    await assert.rejects(uses.command(actor, name, { confirmed: true }, `cmd-${name}`), /Unknown VSE attack use command/);
  }
});

test("attack: a resource cost must be a whole number and never negative or fractional", async () => {
  for (const amount of [-1, 1.5, NaN, Infinity, "2"]) {
    assert.throws(() => spendResource({ flags: { ak5e: {} }, system: {} }, { resources: [] }, { path: "system.resources.test.value", amount, label: "Test" }), /whole number/);
  }
});

test("attack: an unlisted override cannot bypass an open warning", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  uses.register({ plans: { blocked() { return { title: "Blocked", warnings: [{ id: "turn", text: "Not your turn." }], apply() { return {}; } }; } } });
  await assert.rejects(uses.command(actor, "blocked", { confirmed: true, overrides: ["someOtherWarning"] }, "override-1"), /Use anyway/);
  assert.equal(uses.receipt(actor, "override-1"), null);
});

test("attack: cancelling the warnings dialog writes nothing", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  const uses = w.engine();
  uses.register({ plans: { warned() { return { title: "Warned", warnings: [{ id: "turn", text: "Not your turn." }], apply() { return {}; } }; } } });
  globalThis.foundry.applications.api.DialogV2.wait = async () => ({ readings: {} });
  const answers = [{ readings: {} }, false];
  globalThis.foundry.applications.api.DialogV2.wait = async () => answers.shift() ?? false;
  const result = await confirmPlayUse("Warned", extra => uses.command(actor, "warned", extra, "warn-cancel"), { preview: async () => ({ title: "Warned", costs: [], targets: [], warnings: [], readings: [] }) });
  assert.equal(result, null);
  assert.equal(uses.receipt(actor, "warn-cancel"), null);
  assert.deepEqual(actor.flags.ak5e.vseAttack, undefined);
});

test("attack: double undo never refunds a resource twice", async () => {
  const w = world();
  const actor = w.track(actorOf("vanguard"));
  actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
  const uses = w.engine();
  uses.register({ plans: { spend() { return { title: "Spend", warnings: [], apply(_s, receipt) {
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }];
    return { "flags.ak5e.resourcePools.charge.value": 2 };
  } }; } } });
  await uses.command(actor, "spend", { confirmed: true }, "spend-1");
  await uses.command(actor, "undoUse", { useId: "spend-1" }, "undo-1");
  await uses.command(actor, "undoUse", { useId: "spend-1" }, "undo-2");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 3);
});

test("attack: a non-GM client cannot handle a relay request", async () => {
  const w = world();
  const source = w.track(actorOf("vanguard"));
  const target = w.track(actorOf("ally", { isOwner: false }));
  const uses = w.engine();
  uses.register({ plans: { relay() { return { title: "Relay", warnings: [], apply(_s, receipt) {
    receipt.targets = [{ uuid: target.uuid, name: "Ally", kind: "heal", amount: 2, ready: true }];
    return {};
  } }; } } });
  const request = { id: "relay-msg", documentName: "ChatMessage", flags: { ak5e: { vseAttackRelayRequest: { actorUuid: source.uuid, id: "relay-1", command: "relay", data: { confirmation: true } } } }, author: { id: "owner" }, async update() {} };
  // game.user is the owner, not the elected GM: the kernel must ignore the request.
  await uses.handleRelay(request, {}, "owner");
  assert.equal(target.system.attributes.hp.value, 20);
  assert.equal(request.flags.ak5e.vseAttackRelayResponse, undefined);
});

function sealPlan(amount = 4) {
  const plan = function sealHeal(_actor, _state, data) {
    return { title: "Seal heal", warnings: [], apply(_state2, receipt) {
      receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "heal", amount, ready: true }];
      return {};
    } };
  };
  plan.validateTarget = (_source, _receipt, entry, target) => entry.kind === "heal" && entry.amount <= 5 && target.uuid === entry.uuid;
  plan.validateRevert = (_source, _receipt, entry, target) => entry.kind === "heal" && target.uuid === entry.uuid;
  return { sealHeal: plan };
}

test("attack: a relayed request cannot address a target key the recorded use does not hold", async () => {
  const w = world();
  const source = w.track(actorOf("vanguard"));
  const target = w.track(actorOf("ally", { isOwner: true }));
  target.system.attributes.hp.value = 10;
  const uses = w.engine();
  const plan = function keyedHeal(_actor, _state, data) {
    return { title: "Keyed heal", warnings: [], apply(_next, receipt) {
      receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "heal", key: "alpha", amount: 4, ready: true }];
      return {};
    } };
  };
  plan.validateTarget = (_source, _receipt, entry, t) => entry.kind === "heal" && t.uuid === entry.uuid;
  plan.validateRevert = plan.validateTarget;
  uses.register({ plans: { keyedHeal: plan } });
  await uses.command(source, "keyedHeal", { confirmed: true, targetUuid: target.uuid }, "key-guess-1");
  assert.equal(target.system.attributes.hp.value, 14);
  for (const request of [
    { useId: "key-guess-1", targetUuid: target.uuid, targetKey: "beta", confirmation: true },
    { useId: "key-guess-1", targetUuid: "Actor.other", confirmation: true }
  ]) {
    await assert.rejects(uses.relayedTargetChange(source, "revert", request, w.gm), /not part of the recorded use/);
  }
  assert.equal(target.system.attributes.hp.value, 14, "no unrecorded target key reversed anything");
});

test("attack: an edited recorded entry with a stale proof is refused on the relay path", async () => {
  const w = world();
  const source = w.track(actorOf("vanguard"));
  const target = w.track(actorOf("ally", { isOwner: false }));
  const decoy = w.track(actorOf("decoy", { isOwner: true }));
  target.system.attributes.hp.value = 10;
  decoy.system.attributes.hp.value = 10;
  const uses = w.engine();
  uses.register({ plans: sealPlan(4) });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null;
  await assert.rejects(uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "stale-proof-1"), /Not applied yet/);
  globalThis.game.users.activeGM = activeGM;
  // Re-point the pending entry at a decoy target without recomputing its operation-bound proof.
  // The plan validator accepts the decoy (it only checks uuid/kind), so the proof is the guard.
  const stored = source.flags.ak5e.vseAttack.undo.find(entry => entry.id === "stale-proof-1");
  stored.targets[0].uuid = decoy.uuid;
  await assert.rejects(
    uses.relayedTargetChange(source, "apply", { useId: "stale-proof-1", targetUuid: decoy.uuid, confirmation: true }, w.gm),
    /operation-bound proof/);
  assert.equal(target.system.attributes.hp.value, 10, "the original target was not written");
  assert.equal(decoy.system.attributes.hp.value, 10, "the substituted target was not written");
});
