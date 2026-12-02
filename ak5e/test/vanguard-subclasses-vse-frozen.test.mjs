/**
 * VSE shared play safety: frozen acceptance tests.
 *
 * These drive the registered play-use command/card/relay entry points (createPlayUses,
 * confirmPlayUse, openPlayUndo, registerPlayUndo, relayedTargetChange), not bare imports.
 * Every expectation comes from SPEC vanguard-subclasses §2.1-§2.4 and the VSE acceptance list.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createPlayUses } from "../scripts/play-uses.mjs";
import { confirmPlayUse } from "../scripts/play-uses-sheet.mjs";
import { registerPlayUndo } from "../scripts/play-undo.mjs";
import { setReactionStore } from "../scripts/trigger-events.mjs";

const setPath = (object, path, value) => {
  const parts = path.split("."), last = parts.pop();
  let current = object;
  for (const part of parts) current = current[part] ??= {};
  if (last.startsWith("-=")) { delete current[last.slice(2)]; return; }
  current[last] = structuredClone(value);
};

function makeActor({ id, uuid = `Actor.${id}`, name = id, isOwner = true, hp = 20, temp = 0, flags = { ak5e: {} } } = {}) {
  const actor = {
    id, uuid, name, documentName: "Actor", isOwner, pack: null,
    flags, items: [], effects: [],
    system: { attributes: { hp: { value: hp, max: hp + 10, temp } }, details: { level: 5 }, attributesProf: 3 },
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
    async update(changes) { for (const [path, value] of Object.entries(changes)) setPath(this, path, value); return this; }
  };
  actor.system.attributes.prof = 3;
  return actor;
}

function world({ user = { id: "owner", name: "Owner", isGM: false, isOwner: true }, gm = { id: "gm", name: "GM", isGM: true } } = {}) {
  const messages = [];
  const hooks = new Map();
  const settings = new Map();
  const docs = new Map();
  const reaction = new Map();
  const dialogs = [];
  const rollLog = [];

  globalThis.Hooks = {
    on(event, fn) { const list = hooks.get(event) ?? []; list.push(fn); hooks.set(event, list); return fn; },
    off(event, fn) { const list = hooks.get(event) ?? []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); return at >= 0; },
    async callAll(event, ...args) { const list = [...(hooks.get(event) ?? [])]; for (const fn of list) await fn(...args); }
  };
  const settingsStore = {
    register() {},
    get(_module, key) { return settings.get(key) ?? 0; },
    async set(_module, key, value) { settings.set(key, value); return value; }
  };
  globalThis.game = {
    user, users: { activeGM: gm, get: id => [gm, user].find(entry => entry.id === id) ?? null },
    combat: null, messages, settings: settingsStore, time: { worldTime: 0 }
  };
  globalThis.foundry = {
    utils: { randomID: () => `generated${rollLog.length}` },
    applications: { api: { DialogV2: { async wait(options) { dialogs.push(options); return dialogs.shiftAnswer ?? null; } } } }
  };
  globalThis.ChatMessage = { implementation: {
    getSpeaker: ({ actor }) => ({ actor: actor.id }),
    async create(data) {
      const message = {
        id: `msg${messages.length + 1}`, documentName: "ChatMessage", uuid: `ChatMessage.msg${messages.length + 1}`,
        content: data.content ?? "", flavor: data.flavor, rolls: data.rolls ?? [], speaker: data.speaker,
        flags: structuredClone(data.flags ?? {}), author: { id: user.id },
        getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
        async update(changes) {
          for (const [path, value] of Object.entries(changes)) setPath(this, path, value);
          await globalThis.Hooks.callAll("updateChatMessage", this, changes, user.id);
          return this;
        }
      };
      messages.push(message);
      return message;
    }
  } };
  setReactionStore({
    read: actor => reaction.get(actor.uuid) ?? { max: 1, spent: 0, extra: [], triggers: {}, receipts: {} },
    async write(actor, state) { reaction.set(actor.uuid, structuredClone(state)); }
  });
  class TestRoll {
    constructor(formula, data) { this.formula = formula; this.total = 7; this.options = {}; this._data = data; rollLog.push(this); }
    async evaluate() { this._evaluated = true; return this; }
    async toMessage(data = {}) { messages.push({ id: `roll${rollLog.length}`, content: "", flavor: data.flavor, rolls: [this], flags: structuredClone(data.flags ?? {}) }); return this; }
    toJSON() { return { formula: this.formula, total: this.total }; }
  }
  globalThis.Roll = TestRoll;
  const byUuid = uuid => docs.get(uuid) ?? null;
  docs.set(user.uuid ?? "User.owner", user);
  globalThis.fromUuidSync = byUuid;
  globalThis.fromUuid = async uuid => byUuid(uuid);
  const track = actor => { docs.set(actor.uuid, actor); return actor; };
  const engine = (extra = {}) => createPlayUses({ ns: "vseTest", label: "VSE test use", isMember: () => true, ...extra });
  return { messages, docs, dialogs, rollLog, reaction, track, engine, user, gm, hooks, settings };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/* ------------------------------------------------------------------ AC 1: local own-use */

test("AC1: an own-use commits locally with a receipt while a GM is online, without waiting for the GM", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  uses.register({ plans: { localFlash() { return { title: "Local flash", warnings: [], apply() {
    return { "flags.ak5e.branch.flash": true };
  } }; } } });
  // GM is online but never answers anything; the own-use must not create a relay request.
  const started = Date.now();
  await uses.command(actor, "localFlash", { confirmed: true }, "local-1");
  assert.ok(Date.now() - started < 1000);
  assert.equal(w.messages.length, 1, "only the public card was posted");
  assert.equal(w.messages[0].flags.ak5e.vseTestRelayRequest, undefined, "no GM relay request for an own-use");
  const receipt = uses.receipt(actor, "local-1");
  assert.equal(receipt.status, "complete");
  assert.equal(receipt.epoch, 0);
  assert.equal(actor.flags.ak5e.branch.flash, true);
});

/* ------------------------------------------------------------- AC 2: Cancel / confirm once */

test("AC2: Cancel at the up-front confirm returns null, runs nothing and writes nothing", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  let attempts = 0;
  uses.register({ plans: { cancelMe() { return { title: "Cancel me", warnings: [], apply() { return {}; } }; } } });
  globalThis.foundry.applications.api.DialogV2.wait = async () => false; // DialogV2 Cancel resolves false
  const result = await confirmPlayUse("Cancel me", extra => { attempts += 1; return uses.command(actor, "cancelMe", extra, "cancel-1"); }, { preview: async () => ({ title: "Cancel me", costs: [], targets: [], warnings: [], readings: [] }) });
  assert.equal(result, null);
  assert.equal(attempts, 0);
  assert.equal(w.messages.length, 0);
  assert.deepEqual(actor.flags.ak5e.vseTest, undefined);
});

test("AC2: a complete form confirms exactly once, and the engine still refuses an unconfirmed command", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  let applies = 0;
  uses.register({ plans: { onceOnly() { return { title: "Once", warnings: [], apply() { applies += 1; return {}; } }; } } });
  globalThis.foundry.applications.api.DialogV2.wait = async () => ({ readings: {} });
  const result = await confirmPlayUse("Once", extra => uses.command(actor, "onceOnly", extra, "once-1"), { preview: async () => ({ title: "Once", costs: [], targets: [], warnings: [], readings: [] }) });
  assert.notEqual(result, null);
  assert.equal(applies, 1);
  assert.equal(uses.receipt(actor, "once-1").status, "complete");
  await assert.rejects(uses.command(actor, "onceOnly", {}, "unconfirmed-1"), /Confirm this use/);
  assert.equal(uses.receipt(actor, "unconfirmed-1"), null);
});

test("AC2: a truthy action-name string can never become a confirmed result", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  uses.register({ plans: { actionName() { return { title: "Action name", warnings: [], apply() { return {}; } }; } } });
  globalThis.foundry.applications.api.DialogV2.wait = async () => "cancel"; // a string is not a form answer
  const result = await confirmPlayUse("Action name", extra => uses.command(actor, "actionName", extra, "action-1"), { preview: async () => ({ title: "Action name", costs: [], targets: [], warnings: [], readings: [] }) });
  assert.equal(result, null);
  assert.equal(uses.receipt(actor, "action-1"), null);
});

/* ---------------------------------------------------- AC 3: warnings, Use anyway, public card */

test("AC3: every warning offers Use anyway and the overridden warnings are public on the card", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  uses.register({ plans: { warned() { return { title: "Warned", warnings: [{ id: "outOfTurn", text: "It is not your turn." }], apply() {
    return { "flags.ak5e.branch.warned": true };
  } }; } } });
  const answers = [{ readings: {} }, true];
  globalThis.foundry.applications.api.DialogV2.wait = async () => answers.shift() ?? false;
  const result = await confirmPlayUse("Warned", extra => uses.command(actor, "warned", extra, "warned-1"), { preview: async () => ({ title: "Warned", costs: [], targets: [], warnings: [{ id: "outOfTurn", text: "It is not your turn." }], readings: [] }) });
  assert.notEqual(result, null);
  const receipt = uses.receipt(actor, "warned-1");
  assert.deepEqual(receipt.overridden, ["It is not your turn."]);
  const card = w.messages.find(message => message.flags.ak5e.vseTestUse?.useId === "warned-1");
  assert.ok(card, "the public use card exists");
  assert.match(card.content, /Used anyway/);
  assert.match(card.content, /It is not your turn\./);
});

/* --------------------------------------------------------- AC 4: clamp at 0 and shortfall */

test("AC4: an overspend clamps the pool at 0, shows the shortfall and undo restores the prior value", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  actor.flags.ak5e.resourcePools = { charge: { value: 1, max: 3 } };
  const uses = w.engine();
  uses.register({ plans: { costly() { return { title: "Costly", warnings: [], apply(state, receipt) {
    const updates = { "flags.ak5e.resourcePools.charge.value": Math.max(0, 1 - 3) };
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 1, after: 0, max: 3, label: "Charge" }];
    receipt.shortfalls = ["Charge short by 2"];
    return updates;
  } }; } } });
  await uses.command(actor, "costly", { confirmed: true, overrides: [] }, "cost-1");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 0);
  const card = w.messages.find(message => message.flags.ak5e.vseTestUse?.useId === "cost-1");
  assert.match(card.content, /Charge short by 2/);
  await uses.command(actor, "undoUse", { useId: "cost-1" }, "undo-cost-1");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 1, "the exact prior value is restored");
});

/* --------------------------------------------- AC 5: unowned relay and revert validation */

function relayablePlan(uses, { validateApply = () => true, validateRevert = () => true } = {}) {
  const plan = function relayHeal(_actor, _state, data) {
    return { title: "Relay heal", warnings: [], apply(_state2, receipt) {
      receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "heal", amount: 4, ready: true }];
      return {};
    } };
  };
  plan.validateTarget = (source, receipt, entry, target) => entry.kind === "heal" && entry.amount <= 5 && target.uuid === entry.uuid && validateApply(source, receipt, entry, target);
  plan.validateRevert = (source, receipt, entry, target) => entry.kind === "heal" && target.uuid === entry.uuid && validateRevert(source, receipt, entry, target);
  return { relayHeal: plan };
}

test("AC5: an unowned target goes through the elected-GM relay automatically, with no prompt, and applies once", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: relayablePlan(uses) });
  const started = uses.command(source, "relayHeal", { confirmed: true, targetUuid: target.uuid }, "relay-1");
  await tick();
  const request = w.messages.find(message => message.flags.ak5e.vseTestRelayRequest);
  assert.ok(request, "a relay request was posted automatically");
  assert.equal(w.dialogs.length, 0, "no approval prompt was shown");
  // The elected GM client applies the recorded change and acknowledges it.
  await uses.relayedTargetChange(source, "apply", { useId: "relay-1", targetUuid: target.uuid, confirmation: true }, w.gm);
  await request.update({ "flags.ak5e.vseTestRelayResponse": { ok: true, result: { ok: true } } });
  await started;
  assert.equal(target.system.attributes.hp.value, 14, "the heal applied through the GM relay");
  assert.equal(uses.receipt(source, "relay-1").targets[0].relayed, true);
});

test("AC5: a forged or unauthorised relayed change is refused on the GM side and writes nothing", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: true, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: relayablePlan(uses) });
  await uses.command(source, "relayHeal", { confirmed: true, targetUuid: target.uuid }, "relay-forged");
  assert.equal(target.system.attributes.hp.value, 14);
  // Tampered receipt claims a much larger heal than the plan can ever make.
  source.flags.ak5e.vseTest.undo.find(entry => entry.id === "relay-forged").targets[0].amount = 999;
  await assert.rejects(uses.relayedTargetChange(source, "apply", { useId: "relay-forged", targetUuid: target.uuid, confirmation: true }, w.gm), /not one this use can make/);
  assert.equal(target.system.attributes.hp.value, 14);
  // A receipt that records no such target cannot be used to set arbitrary HP either.
  await assert.rejects(uses.relayedTargetChange(source, "apply", { useId: "relay-forged", targetUuid: "Actor.other", confirmation: true }, w.gm), /not part of the recorded use/);
});

test("AC5: a proof-less relayed target is refused even when the plan's validator would accept it", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: relayablePlan(uses) });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null;   // no GM: the use stays pending and writable only by its owner
  await assert.rejects(uses.command(source, "relayHeal", { confirmed: true, targetUuid: target.uuid }, "relay-noproof"), /Not applied yet/);
  globalThis.game.users.activeGM = activeGM;
  const stored = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "relay-noproof").targets[0];
  delete stored.proof;                      // forged proof-less entry for the HP target
  await assert.rejects(uses.relayedTargetChange(source, "apply", { useId: "relay-noproof", targetUuid: target.uuid, confirmation: true }, w.gm), /proof-less/);
  assert.equal(target.system.attributes.hp.value, 10, "a proof-less relayed target writes no HP");
});

test("AC5: revert validation is enforced on the local path and a failing revert changes nothing", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: true, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: relayablePlan(uses, { validateRevert: () => false }) });
  await uses.command(source, "relayHeal", { confirmed: true, targetUuid: target.uuid }, "local-heal");
  assert.equal(target.system.attributes.hp.value, 14, "the locally owned target changed");
  await assert.rejects(uses.command(source, "undoUse", { useId: "local-heal" }, "undo-local-heal"), /not one this use can reverse/);
  assert.equal(target.system.attributes.hp.value, 14, "a refused revert leaves the target untouched");
});

test("AC5: a plan's revert validator is enforced on the relay path when it supplies one", async () => {
  // §2.2 clarification: kind-level exact-operation proof (a bound path/record verified by the kind)
  // satisfies the revert-proof requirement; a universal permissive fallback would not, and is absent.
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: true, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: relayablePlan(uses, { validateRevert: () => false }) });
  await uses.command(source, "relayHeal", { confirmed: true, targetUuid: target.uuid }, "norev-1");
  assert.equal(target.system.attributes.hp.value, 14);
  await assert.rejects(uses.relayedTargetChange(source, "revert", { useId: "norev-1", targetUuid: target.uuid, confirmation: true }, w.gm), /not one this use can reverse/);
  assert.equal(target.system.attributes.hp.value, 14, "a refused relayed revert changes nothing");
});

/* ------------------------------------------------------------- AC 6: owner-clicked dice */

test("AC6: no feature, attack, save, healing or damage die is rolled before the owner clicks Roll", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  const uses = w.engine();
  uses.register({ plans: { shot() { return { title: "Shot", warnings: [], formula: "2d6", apply(_s, receipt) { receipt.formula = "2d6"; return {}; } }; } } });
  await uses.command(actor, "shot", { confirmed: true }, "shot-1");
  assert.equal(w.rollLog.length, 0, "the command rolled nothing");
  assert.equal(uses.receipt(actor, "shot-1").status, "awaitingRoll");
  await uses.command(actor, "useRoll", { useId: "shot-1" }, "shot-roll");
  assert.equal(w.rollLog.length, 1, "the owner's Roll button evaluated the die once");
  assert.equal(uses.receipt(actor, "shot-1").roll, 7);
});

/* ------------------------------------------------------ AC 7: encounter locks */

test("AC7: combat start locks pre-combat receipts and combat end locks combat receipts", async () => {
  const w = world({ user: { id: "gm", name: "GM", isGM: true, isOwner: true } });
  const actor = w.track(makeActor({ id: "vanguard" }));
  registerPlayUndo();
  let round = 0;
  const combatFlags = {};
  const combat = { round: 0, started: true, getFlag: (_m, key) => combatFlags[key], setFlag: async (_m, key, value) => { combatFlags[key] = value; return combat; } };
  Object.defineProperty(combat, "round", { get: () => round, set: value => { round = value; } });
  const uses = w.engine();
  uses.register({ plans: { step() { return { title: "Step", warnings: [], apply() { return {}; } }; } } });
  await uses.command(actor, "step", { confirmed: true }, "before-combat");
  assert.equal(uses.uses(actor).find(use => use.id === "before-combat").locked, false);
  round = 1;
  await globalThis.Hooks.callAll("combatStart", combat);
  assert.equal(uses.uses(actor).find(use => use.id === "before-combat").locked, true, "a pre-combat receipt is locked");
  assert.equal(uses.previewUndo(actor, "before-combat").blocked, false, "the GM may still undo a locked receipt");
  await uses.command(actor, "step", { confirmed: true }, "in-combat");
  assert.equal(uses.uses(actor).find(use => use.id === "in-combat").locked, false);
  await globalThis.Hooks.callAll("deleteCombat", combat);
  assert.equal(uses.uses(actor).find(use => use.id === "in-combat").locked, true, "a combat receipt is locked when combat ends");
  // B-030/037: a null or zero round must never leave receipts unlocked; deleteCombat advances
  // even when the start could not mark the combat, and a repeated delete never advances twice.
  await uses.command(actor, "step", { confirmed: true }, "before-null");
  const nullFlags = {};
  const nullCombat = { started: true, round: null, getFlag: (_m, key) => nullFlags[key],
    async setFlag(_m, key, value) { nullFlags[key] = value; } };
  await globalThis.Hooks.callAll("combatStart", nullCombat);
  assert.equal(uses.uses(actor).find(use => use.id === "before-null").locked, true, "a null-round combat start still locks pre-combat receipts");
  await uses.command(actor, "step", { confirmed: true }, "in-null");
  assert.equal(uses.uses(actor).find(use => use.id === "in-null").locked, false);
  const unmarked = { started: true, round: null, getFlag: () => undefined, setFlag: async () => {} };
  await globalThis.Hooks.callAll("deleteCombat", unmarked);
  assert.equal(uses.uses(actor).find(use => use.id === "in-null").locked, true, "combat end locks its receipts even without a start marker");
  await globalThis.Hooks.callAll("deleteCombat", unmarked);
  await uses.command(actor, "step", { confirmed: true }, "after-repeat");
  assert.equal(uses.uses(actor).find(use => use.id === "after-repeat").locked, false, "a repeated delete does not advance the window again");
});

/* --------------------------------------------- AC 5b: proof is mandatory and bound to the record */

test("AC5: an altered pending target entry is refused by its operation-bound proof", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: true, hp: 10 }));
  const other = w.track(makeActor({ id: "other", isOwner: true, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: { unproven(_actor, _state, data) {
    return { title: "Unproven", warnings: [], apply(_s, receipt) { receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "heal", amount: 2, ready: true }]; return {}; } };
  } } });
  const update = target.update.bind(target);
  let fault = true;
  target.update = async changes => {
    if (fault && Object.hasOwn(changes, "system.attributes.hp.value")) { fault = false; throw new Error("simulated target fault"); }
    return update(changes);
  };
  await assert.rejects(uses.command(source, "unproven", { confirmed: true, targetUuid: target.uuid }, "unproven-1"), /Not applied yet/);
  assert.equal(uses.receipt(source, "unproven-1").status, "pending");
  const stored = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "unproven-1");
  assert.equal(typeof stored.targets[0].proof, "string", "the plan's own target entry is sealed to this operation");
  stored.targets[0].uuid = other.uuid; // re-point a pending entry at another document
  await assert.rejects(uses.command(source, "unproven", { confirmed: true, targetUuid: target.uuid }, "unproven-1"), /altered after this use was recorded/);
  assert.equal(target.system.attributes.hp.value, 10, "a tampered pending receipt writes nothing to the original target");
  assert.equal(other.system.attributes.hp.value, 10, "and nothing to the substituted target");
});

test("AC5: a flag-kind revert is bound to the recorded path, so a tampered path restores nothing", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: true }));
  target.flags.ak5e.alpha = 1;
  target.flags.ak5e.beta = 5;
  const uses = w.engine();
  const plan = function flagRelay(_actor, _state, data) {
    return { title: "Flag", warnings: [], apply(_s, receipt) {
      receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "flag", path: "flags.ak5e.alpha", value: 5, ready: true }];
      return {};
    } };
  };
  plan.validateTarget = (s, r, entry, t) => entry.kind === "flag" && t.uuid === entry.uuid;
  uses.register({ plans: { flagRelay: plan } });
  await uses.command(source, "flagRelay", { confirmed: true, targetUuid: target.uuid }, "flag-bind-1");
  assert.equal(target.flags.ak5e.alpha, 5);
  const stored = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "flag-bind-1").targets[0];
  delete stored.proof;                 // a legacy receipt without the operation-bound proof
  stored.path = "flags.ak5e.beta";     // tampered to a different AK5e flag holding the same value
  await uses.command(source, "undoUse", { useId: "flag-bind-1" }, "undo-flag-bind-1");
  assert.equal(target.flags.ak5e.alpha, 5, "the recorded path is left untouched by a tampered revert");
  assert.equal(target.flags.ak5e.beta, 5, "the tampered path is never restored");
});

/* --------------------------------------------- AC 8: version-receipt conflict reconciliation */

test("AC8: a concurrent own-use from a second client keeps both receipts and applies both actual deltas", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
  const uses = w.engine();
  uses.register({ plans: { spendOne() { return { title: "Spend one", warnings: [], apply(next, receipt) {
    const updates = { "flags.ak5e.resourcePools.charge.value": 2 };
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }];
    // Simulate the other owner client committing its own use between our read and our write.
    const stored = { revision: 1, undo: [], data: {} };
    stored.undo.push({ id: "other-client", command: "spendOne", status: "complete", epoch: 0, data: { confirmed: true },
      resources: [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }] });
    stored.data = stored.data ?? {};
    actor.flags.ak5e.vseTest = stored;
    actor.flags.ak5e.resourcePools.charge.value = 2;
    return updates;
  } }; } } });
  await uses.command(actor, "spendOne", { confirmed: true }, "mine");
  const state = actor.flags.ak5e.vseTest;
  const ids = state.undo.map(entry => entry.id).sort();
  assert.deepEqual(ids, ["mine", "other-client"], "neither receipt was lost");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 1, "both one-point spends applied to the latest value");
  assert.equal(state.undo.find(entry => entry.id === "mine").resources[0].after, 1);
  assert.ok(state.revision >= 2);
});

test("AC8: a detected conflicting resource write never goes negative and is disclosed publicly", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
  const uses = w.engine();
  uses.register({ plans: { spendTwo() { return { title: "Spend two", warnings: [], apply(next, receipt) {
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 1, max: 5, label: "Charge" }];
    // The other owner client commits a full drain between our read and our write.
    const stored = { revision: 1, undo: [], data: {} };
    stored.undo.push({ id: "other-drain", command: "spendTwo", status: "complete", epoch: 0, data: { confirmed: true },
      resources: [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 0, max: 5, label: "Charge" }] });
    stored.data = stored.data ?? {};
    actor.flags.ak5e.vseTest = stored;
    actor.flags.ak5e.resourcePools.charge.value = 0;
    return { "flags.ak5e.resourcePools.charge.value": 1 };
  } }; } } });
  await uses.command(actor, "spendTwo", { confirmed: true }, "mine-two");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 0, "the pool never goes below zero");
  const receipt = uses.receipt(actor, "mine-two");
  assert.equal(receipt.resources[0].after, 0);
  assert.ok((receipt.conflicts ?? []).length >= 1, "the conflict is recorded on the receipt");
  const card = w.messages.find(message => message.flags.ak5e.vseTestUse?.useId === "mine-two");
  assert.match(card.content, /Concurrent change/);
});

test("AC8: two clients that both read the same revision keep both receipts and both spends", async () => {
  const w = world();
  const actor = w.track(makeActor({ id: "vanguard" }));
  actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
  const uses = w.engine();
  uses.register({ plans: { spendOnce() { return { title: "Spend", warnings: [], apply(_s, receipt) {
    receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }];
    return { "flags.ak5e.resourcePools.charge.value": 2 };
  } }; } } });
  const update = actor.update.bind(actor);
  let raced = false;
  actor.update = async changes => {
    const result = await update(changes);
    const written = changes["flags.ak5e.vseTest"];
    if (!raced && written?.undo?.some(entry => entry.id === "sim-a") && !written.undo.some(entry => entry.id === "sim-b")) {
      raced = true;
      // The second client wrote its own whole-state n+1 from the same base: our receipt is gone.
      actor.flags.ak5e.vseTest = { revision: written.revision, data: {}, conflicts: [],
        undo: [{ id: "sim-b", command: "spendOnce", status: "complete", epoch: 0, baseRevision: 0, data: { confirmed: true },
          resources: [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }] }] };
      actor.flags.ak5e.resourcePools.charge.value = 2;
    }
    return result;
  };
  await uses.command(actor, "spendOnce", { confirmed: true }, "sim-a");
  const state = actor.flags.ak5e.vseTest;
  assert.deepEqual(state.undo.map(entry => entry.id).sort(), ["sim-a", "sim-b"], "both simultaneous receipts survive");
  assert.equal(actor.flags.ak5e.resourcePools.charge.value, 1, "both simultaneous spends apply to the latest value");
  const receipt = uses.receipt(actor, "sim-a");
  assert.ok((receipt.conflicts ?? []).some(conflict => /replaced this use/.test(conflict.text)), "the replaced write is recorded on the receipt");
  const card = w.messages.find(message => message.flags.ak5e.vseTestUse?.useId === "sim-a");
  assert.match(card.content, /Concurrent change/);
});

test("AC8: simultaneous saves in both write orders keep both receipts and both spends", async () => {
  for (const order of ["a-first", "b-first"]) {
    const w = world();
    const actor = w.track(makeActor({ id: "vanguard" }));
    actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
    const one = w.engine(), two = w.engine();
    const gates = new Map();
    const plan = function race() { return { title: "Race", warnings: [], apply(_s, receipt) {
      return (async () => {
        await new Promise(resolve => gates.set(receipt.id, resolve));
        receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before: 3, after: 2, max: 5, label: "Charge" }];
        return { "flags.ak5e.resourcePools.charge.value": 2 };
      })();
    } }; };
    one.register({ plans: { race: plan } }); two.register({ plans: { race: plan } });
    // Both commands read revision 0 before either writes: the classic lost-update interleaving.
    const pendingA = one.command(actor, "race", { confirmed: true }, "race-a");
    const pendingB = two.command(actor, "race", { confirmed: true }, "race-b");
    await tick();
    const waitFor = async id => { for (let i = 0; i < 100; i += 1) { if (actor.flags.ak5e.vseTest?.undo?.some(entry => entry.id === id)) return; await tick(); } };
    if (order === "a-first") { gates.get("race-a")(); await waitFor("race-a"); gates.get("race-b")(); }
    else { gates.get("race-b")(); await waitFor("race-b"); gates.get("race-a")(); }
    await Promise.all([pendingA, pendingB]);
    const state = actor.flags.ak5e.vseTest;
    assert.deepEqual(state.undo.map(entry => entry.id).sort(), ["race-a", "race-b"], `${order}: both receipts survive`);
    assert.equal(actor.flags.ak5e.resourcePools.charge.value, 1, `${order}: both one-point spends applied`);
  }
});

/* --------------------------------------------------- AC 9: no dialog truthiness in owned files */

test("AC9: no owned file resolves a dialog by its action-name string", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["play-uses.mjs", "play-uses-sheet.mjs", "play-undo.mjs", "operation-kernel.mjs", "trigger-events.mjs", "resource-pools.mjs"]) {
    const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), "utf8");
    for (const line of source.split("\n")) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      assert.doesNotMatch(line, /\?\?\s*action\b/, `${file} must not resolve a Cancel to the action string`);
    }
  }
});

/* ------------------------------- AC5c: operation-bound proof and relay validation */

function sealRelayPlan(amount = 4) {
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

test("AC5: a validator-passing owner edit is applied; no forgery reconstruction gates the relay", async () => {
  const { opaqueKey } = await import("../scripts/operation-kernel.mjs");
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: sealRelayPlan(4) });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null;   // the unowned target waits for a GM
  await assert.rejects(uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "owner-edit-1"), /Not applied yet/);
  globalThis.game.users.activeGM = activeGM;
  // The owner edits their own recorded receipt to a value the plan validator still accepts and
  // recomputes the operation-bound proof. Friends-table trust: the GM relay applies it; there is
  // no secret seal or independent reconstruction to defeat.
  const stored = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "owner-edit-1");
  stored.targets[0].amount = 5;
  const FIELDS = ["uuid", "kind", "key", "path", "value", "featureId", "saveId"];
  stored.targets[0].proof = opaqueKey(`sealHeal:owner-edit-1:${JSON.stringify(FIELDS.map(field => [field, stored.targets[0][field] ?? null]))}`);
  await uses.relayedTargetChange(source, "apply", { useId: "owner-edit-1", targetUuid: target.uuid, confirmation: true }, w.gm);
  assert.equal(target.system.attributes.hp.value, 15, "the validator-checked owner edit applies through the relay");
});

/* --------------------------------- AC8b: cross-realm outbox */

function liveSpendPlan() {
  return { liveSpend(actor) {
    return { title: "Live spend", warnings: [], apply(_s, receipt) {
      const before = Number(actor.flags?.ak5e?.resourcePools?.charge?.value) || 0;
      const after = Math.max(0, before - 1);
      receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before, after, requested: 1, actual: Math.min(before, 1), shortfall: 1 - Math.min(before, 1), max: 5, label: "Charge" }];
      return { "flags.ak5e.resourcePools.charge.value": after };
    } };
  } };
}

const remoteOutboxReceipt = (id, before, after) => ({ receipt: { id, command: "liveSpend", status: "complete", epoch: 0, baseRevision: 0,
  choices: `remote-${id}`, data: { confirmed: true }, targets: [],
  resources: [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before, after, requested: 1, actual: 1, shortfall: 0, max: 5, label: "Charge" }],
  preparedUpdates: { "flags.ak5e.resourcePools.charge.value": after } },
  updates: { "flags.ak5e.resourcePools.charge.value": after } });

test("AC8: cross-realm gated interleave in both orders keeps every receipt and every spend", async () => {
  for (const order of ["before", "during"]) {
    const w = world();
    const actor = w.track(makeActor({ id: "vanguard" }));
    actor.flags.ak5e.resourcePools = { charge: { value: 3, max: 5 } };
    const uses = w.engine();
    const gates = new Map();
    const gated = function gatedSpend(actor) {
      return { title: "Live spend", warnings: [], apply(_s, receipt) {
        return (async () => {
          await new Promise(resolve => gates.set(`${order}-${receipt.id}`, resolve));
          const before = Number(actor.flags?.ak5e?.resourcePools?.charge?.value) || 0;
          const after = Math.max(0, before - 1);
          receipt.resources = [{ pool: "charge", path: "flags.ak5e.resourcePools.charge.value", before, after, requested: 1, actual: Math.min(before, 1), shortfall: 1 - Math.min(before, 1), max: 5, label: "Charge" }];
          return { "flags.ak5e.resourcePools.charge.value": after };
        })();
      } };
    };
    uses.register({ plans: { ...liveSpendPlan(), gatedSpend: gated } });
    await uses.command(actor, "liveSpend", { confirmed: true }, `${order}-a`);
    assert.equal(actor.flags.ak5e.resourcePools.charge.value, 2);
    // Another realm publishes its receipt through the merge-safe outbox.
    const publishRemote = () => actor.update({ "flags.ak5e.vseTestOut.remote-b": remoteOutboxReceipt("remote-b", 2, 1) });
    const pending = order === "before"
      ? (await publishRemote(), uses.command(actor, "gatedSpend", { confirmed: true }, `${order}-c`))
      : uses.command(actor, "gatedSpend", { confirmed: true }, `${order}-c`);
    await tick();
    if (order === "during") await publishRemote(); // the remote realm publishes while the local use is in flight
    for (const resolve of gates.values()) resolve();
    await pending;
    const state = actor.flags.ak5e.vseTest;
    assert.deepEqual(state.undo.map(entry => entry.id).sort(), [`${order}-a`, `${order}-c`, "remote-b"], `${order}: every realm's receipt survives`);
    assert.equal(actor.flags.ak5e.resourcePools.charge.value, 0, `${order}: all three one-point spends applied`);
    assert.deepEqual(actor.flags.ak5e.vseTestOut ?? {}, {}, `${order}: the outbox is cleaned on merge-rewrite`);
    const card = w.messages.find(message => message.flags.ak5e.vseTestUse?.useId === `${order}-c`);
    assert.match(card.content, /Concurrent change/, `${order}: the adopted race is public on the card`);
  }
});

/* --------------------------------- AC1b: GM-offline ownership */

test("AC1: GM-offline owner commits locally, an unowned target stays pending, and retry completes", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: { ...sealRelayPlan(4),
    localFlash() { return { title: "Local flash", warnings: [], apply() { return { "flags.ak5e.branch.flash": true }; } }; } } });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null; // no GM connected
  try {
    await assert.rejects(uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "offline-1"), /Not applied yet/);
    assert.equal(uses.receipt(source, "offline-1").status, "pending");
    assert.equal(target.system.attributes.hp.value, 10, "nothing reached the unowned target while no GM is connected");
    await uses.command(source, "localFlash", { confirmed: true }, "offline-local");
    assert.equal(uses.receipt(source, "offline-local").status, "complete", "owner own-use commits locally with no GM");
  } finally {
    globalThis.game.users.activeGM = activeGM;
  }
  // The GM returns: retrying the same operation ID resumes the recorded receipt and completes it.
  const pending = uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "offline-1");
  await tick();
  const request = w.messages.find(message => message.flags.ak5e.vseTestRelayRequest);
  assert.ok(request, "the retry posts a relay request automatically");
  await uses.relayedTargetChange(source, "apply", { useId: "offline-1", targetUuid: target.uuid, confirmation: true }, w.gm);
  await request.update({ "flags.ak5e.vseTestRelayResponse": { ok: true, result: { ok: true } } });
  await pending;
  assert.equal(target.system.attributes.hp.value, 14);
  assert.equal(uses.receipt(source, "offline-1").status, "complete");
});

test("AC5: the operation-bound proof is scoped to its command and use ID", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  uses.register({ plans: sealRelayPlan(4) });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null;
  await assert.rejects(uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "scope-a"), /Not applied yet/);
  await assert.rejects(uses.command(source, "sealHeal", { confirmed: true, targetUuid: target.uuid }, "scope-b"), /Not applied yet/);
  globalThis.game.users.activeGM = activeGM;
  const storedA = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "scope-a");
  const storedB = source.flags.ak5e.vseTest.undo.find(entry => entry.id === "scope-b");
  // B borrows A's recorded target entry (including A's valid proof). The plan validator accepts the
  // same uuid/kind/amount, so only the operation-bound proof can refuse the cross-operation replay.
  storedB.targets[0] = structuredClone(storedA.targets[0]);
  await assert.rejects(
    uses.relayedTargetChange(source, "apply", { useId: "scope-b", targetUuid: target.uuid, confirmation: true }, w.gm),
    /operation-bound proof/);
  assert.equal(target.system.attributes.hp.value, 10, "the borrowed entry writes nothing");
  await uses.relayedTargetChange(source, "apply", { useId: "scope-a", targetUuid: target.uuid, confirmation: true }, w.gm);
  assert.equal(target.system.attributes.hp.value, 14, "A's own entry still applies");
});

test("AC5: a relayed change without a plan validator still applies its kind effect exactly once", async () => {
  const w = world();
  const source = w.track(makeActor({ id: "vanguard" }));
  const target = w.track(makeActor({ id: "ally", isOwner: false, hp: 10 }));
  const uses = w.engine();
  const plan = function plainHeal(_actor, _state, data) {
    return { title: "Plain heal", warnings: [], apply(_next, receipt) {
      receipt.targets = [{ uuid: data.targetUuid, name: "Target", kind: "heal", amount: 4, ready: true }];
      return {};
    } };
  };
  uses.register({ plans: { plainHeal: plan } });
  const activeGM = globalThis.game.users.activeGM;
  globalThis.game.users.activeGM = null;
  await assert.rejects(uses.command(source, "plainHeal", { confirmed: true, targetUuid: target.uuid }, "plain-relay-1"), /Not applied yet/);
  globalThis.game.users.activeGM = activeGM;
  await assert.rejects(
    uses.relayedTargetChange(source, "apply", { useId: "plain-relay-1", targetUuid: "Actor.other", confirmation: true }, w.gm),
    /not part of the recorded use/);
  await uses.relayedTargetChange(source, "apply", { useId: "plain-relay-1", targetUuid: target.uuid, confirmation: true }, w.gm);
  assert.equal(target.system.attributes.hp.value, 14, "the recorded heal applies without a plan validator");
  await uses.relayedTargetChange(source, "apply", { useId: "plain-relay-1", targetUuid: target.uuid, confirmation: true }, w.gm);
  assert.equal(target.system.attributes.hp.value, 14, "the kind applied-record check prevents a second heal");
});
