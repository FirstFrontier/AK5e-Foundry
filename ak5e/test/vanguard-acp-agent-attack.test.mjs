/**
 * AK5e — ACP-Agent post-candidate ATTACK suite (work package `vanguard-acp-agent`).
 *
 * Written from `.codex-work/vanguard-acp/SPEC-vanguard-acp.md` WP vanguard-acp-agent
 * (AC table A01–A12, Frozen interfaces §146–154, §3.1 invariant G, §3.2 contracts,
 * §3.3 P-G, §3.4 harness H / attacks A) plus rulings R1/R9/R10/R14, and the source text
 * C3:8239–8292, C3:7994–8007, C4:560–576, C1:207–212. Expectations are derived from the
 * spec and the book, never from observed candidate behavior.
 *
 * Attack map (brief §4): initialization purity under concurrent calls, Shadowstrike grant
 * windows and validator strictness, next-melee classifier vs Case classifier, Case
 * apply/revert under forged snapshots and forged results, Smoke pending-placement vs
 * relay vs expiry, descendant undo ordering, ruling supersession, strict inputs.
 *
 * This file deliberately does not duplicate `vanguard-acp-agent-frozen.test.mjs` (64/64 at
 * submission): that suite proves the acceptance shape; this one attacks the seams.
 * Local helpers only; `base-classes-fixture.mjs` and production files are not edited.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as extensions from "../scripts/vanguard-extensions.mjs";
import * as uses from "../scripts/vanguard-uses.mjs";
import * as trigger from "../scripts/trigger-events.mjs";
import * as features from "../scripts/agent-features.mjs";
import * as sheet from "../scripts/agent-sheet.mjs";
import * as rules from "../scripts/vanguard-rules.mjs";
import { useGrantedTip } from "../scripts/vanguard-sheet.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem } from "./base-classes-fixture.mjs";

const vanguardUses = uses.vanguardUses;
const BRANCH = "subclass-vanguard-agent";
const flush = () => new Promise(resolve => setImmediate(resolve));

/* Parent-authorized harness (VSA): setupFoundryGlobals() builds a fresh `game` object
 * (and fresh fromUuid / users.activeGM) on every beforeEach, so any shared World document
 * + socket relay mock installed once at module load is wiped before the next test. Reinstall
 * it on every fresh game object. Guard lives on `game` so a fresh game always reinstalls.
 * Assertions are UNCHANGED — harness only. */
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
  const realFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async uuid => uuid === world.uuid ? world : realFromUuid(uuid);
  globalThis.game.__vsaRelay = true;
}

test.beforeEach(() => { setupFoundryGlobals(); ensureRelay("acp-atk"); });
test.afterEach(() => teardownFoundryGlobals());

/* ============================================================ local harness (spec §3.4 H) */

function agent(level = 1, { owner = true, extraItems = [], skills = { ste: { value: 1 }, sle: { value: 1 }, acr: { value: 0 } }, details = {} } = {}) {
  const klass = createTestItem({ name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: rules.VANGUARD_CLASS_ID } } });
  const branch = createTestItem({ name: "Agent", type: "subclass", system: { levels: 1, classIdentifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: BRANCH } } });
  return createTestActor({ name: "Agent", owner, items: [klass, branch, ...extraItems], system: {
    attributes: { prof: Math.floor((level - 1) / 4) + 2, movement: { walk: 30 }, hp: { value: 30, max: 30, temp: 0 } },
    skills, details: { level, ...details } }, flags: { ak5e: { vanguard: { enabled: true } } } });
}

function weapon(actor, name, { ranged = false, thrown = false } = {}) {
  const item = createTestItem({ name, type: "weapon", system: {
    actionType: ranged ? "rwak" : "mwak", type: { value: ranged ? "simpleR" : "simpleM" },
    properties: new Set(thrown ? ["thr"] : []), range: { value: ranged ? 20 : 5, long: ranged ? 60 : 5 } } }, actor);
  actor.items.set(item.id, item);
  return item;
}

function spellItem(actor, name, actionType = "msak") {
  const item = createTestItem({ name, type: "spell", system: { actionType,
    attack: { type: { value: actionType === "msak" ? "melee" : "ranged", classification: "spell" } } } }, actor);
  actor.items.set(item.id, item);
  return item;
}

/** Registered Agent (both registrants) plus the real owner-control surface. */
function registered(level) {
  ensureRelay("acp-atk");
  features.registerAgentFeatureHooks();
  sheet.registerAgentVanguardExtension();
  const actor = agent(level);
  const context = extensions.vanguardExtensionContext(actor, { branchId: BRANCH,
    level: rules.vanguardProfile(actor).level ?? level, purpose: "controls" });
  const controls = extensions.vanguardOwnerControls(context);
  const control = pattern => {
    const found = controls.find(entry => pattern.test(`${entry.label ?? ""} ${entry.hint ?? ""}`));
    assert.ok(found, `an Agent owner control matches ${pattern}`);
    return found;
  };
  return { actor, context, controls, control };
}

// Reads go through the frozen public view (`agentState` stays read-only/default-capable),
// because a first confirmed use legitimately persists only the leaves it changed.
const stateOf = actor => features.agentState(actor);
const playerUser = () => ({ id: "atk-player", name: "Player", isGM: false, targets: new Set() });

/**
 * Native-shaped attack/hit delivery, mirroring `handlePostRollAttack` (trigger-events:248-262):
 * `targets[]` snapshots carry Actor UUIDs (dnd5e `getTargetDescriptors`, dnd5e.mjs:639-650) and
 * one `hit` event per hit target with `eventId = hit:<attackId>:<targetUuid>`.
 */
async function emitAttack(actor, id, { item = null, activity = null, targetUuid, hit = true, targets = null, asUuid = null } = {}) {
  const snapshot = targets ?? [{ uuid: asUuid ?? targetUuid, name: "Target", ac: 10, hit }];
  const common = { attackId: id, actorUuid: actor.uuid, itemUuid: item?.uuid ?? null,
    activityUuid: activity?.uuid ?? null, targets: snapshot, targetUuids: snapshot.map(entry => entry.uuid),
    raw: { rolls: [], subject: activity ?? null, actor } };
  await trigger.emitAk5eEvent("attack", { ...common, eventId: `attack:${id}` });
  for (const entry of snapshot.filter(candidate => candidate.hit === true))
    await trigger.emitAk5eEvent("hit", { ...common, eventId: `hit:${id}:${entry.uuid}`, targetUuid: entry.uuid, ac: entry.ac });
}

function activityFor(item, id) {
  const actionType = item?.system?.actionType;
  const value = actionType === "rwak" ? "ranged" : "melee";
  return { uuid: `${item?.uuid ?? "Actor.unknown"}.Activity.${id}`, attack: { type: { value,
    classification: item?.type === "spell" ? "spell" : "weapon" } } };
}

const hitEmit = (actor, item, target, id, { hit = true } = {}) =>
  emitAttack(actor, id, { item, activity: activityFor(item, id), targetUuid: target.uuid, hit });

const shadowstrike = (actor, id) => vanguardUses.command(actor, "agentShadowstrike", { invisibleAtActionStart: true, confirmed: true }, id);

/** Second Strike needs a qualifying Thrown hit and then the next melee attack (C3:8263–8265). */
async function armSecondStrike(actor, target, id, { meleeItem } = {}) {
  const thrown = weapon(actor, `Thrown ${id}`, { ranged: true, thrown: true });
  const melee = meleeItem ?? weapon(actor, `Melee ${id}`);
  await hitEmit(actor, thrown, target, `${id}-thrown`);
  await hitEmit(actor, melee, target, `${id}-melee`);
  return { thrown, melee };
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

/* -------- Foundry-shaped Scene/Token stubs -------- */

function createTestScene(name = "Arena") {
  const id = globalThis.foundry.utils.randomID(8);
  const scene = { id, _id: id, uuid: `Scene.${id}`, documentName: "Scene", name, embedded: [], writes: [],
    flags: {}, ownership: { default: 3 }, isOwner: true, grid: { distance: 5, units: 5 }, active: true,
    async update(changes = {}) { this.writes.push(structuredClone(changes)); for (const [path, value] of Object.entries(changes)) globalThis.foundry.utils.setProperty(this, path, value); return this; },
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
    document: { _id: tokenId, hidden: false, flags: {}, parent: scene }, actor, x, y, name: actor.name, isVisible: true, scene,
    center: { x, y } };
  actor.getActiveTokens = () => [token];
  globalThis._ak5eTestDocs?.set(token.uuid, token);
  globalThis.canvas = { tokens: { placeables: [...(globalThis.canvas?.tokens?.placeables ?? []), token] } };
  return token;
}

const spheres = scene => scene.embedded.filter(doc => doc.flags?.ak5e?.agentSmokeArea);

/* ---- a target with realistic native applyDamage and Foundry's preUpdateActor firing ---- */

/**
 * Foundry fires `preUpdateActor` for every document update before the changes are applied;
 * the fixture does not, so `install` adds it. Without this shim the candidate's temporary-HP
 * revision tracking would be inert and any conflict result would be a harness artifact.
 */
function install(document) {
  const original = document.update.bind(document);
  document.updates = [];
  document.update = async (changes = {}, options = {}) => {
    globalThis.Hooks.call("preUpdateActor", document, changes);
    document.updates.push(structuredClone(changes));
    return original(changes, options);
  };
  return document;
}

function target5e(name, { hp, temp = 0, dr = [], di = [], dv = [], ak5eDR = null, owner = true } = {}) {
  const target = createTestActor({ name, owner, hp: { value: hp, max: hp, temp },
    system: { traits: { dr: { value: new Set(dr) }, di: { value: new Set(di) }, dv: { value: new Set(dv) } } } });
  target.statuses = new Set();
  if (ak5eDR) {
    const armor = createTestItem({ name: "DR Armor", type: "heavy", system: { equipped: true },
      flags: { ak5e: { tableData: { "damage reduction": ak5eDR } } } }, target);
    target.items.set(armor.id, armor);
    target.armor = armor;
  }
  target.applyDamage = async function applyDamage(entries, options = {}) {
    let total = 0;
    for (const entry of entries) {
      const traits = this.system.traits ?? {};
      const has = collection => Boolean(collection?.value?.has?.(entry.type) || collection?.value?.has?.("ALL"));
      if (has(traits.di)) continue;
      let value = entry.value;
      if (has(traits.dr) && options?.ignore?.resistance !== true) value = Math.floor(value / 2);
      if (has(traits.dv)) value *= 2;
      total += value;
    }
    const current = this.system.attributes.hp, temp0 = Number(current.temp) || 0;
    const absorbed = Math.min(temp0, total);
    const updates = { "system.attributes.hp.temp": temp0 - absorbed, "system.attributes.hp.value": Math.max(0, (Number(current.value) || 0) - (total - absorbed)) };
    globalThis.Hooks.call("dnd5e.preApplyDamage", this, total, updates, options);
    await this.update(updates);
    return this;
  };
  return install(target);
}

/* -------- minimal DialogV2 stub with native `callback() ?? action` semantics -------- */

function formFrom(html, values = {}) {
  const elements = {};
  const attr = (text, name) => { const match = new RegExp(`${name}="([^"]*)"`).exec(text); return match ? match[1] : undefined; };
  const has = (text, name) => new RegExp(`\\b${name}(?:="[^"]*")?\\b`).test(text);
  let match;
  const selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
  while ((match = selectRe.exec(html))) {
    const name = attr(match[1], "name");
    if (!name) continue;
    const first = /<option\b([^>]*)>/.exec(match[2]);
    elements[name] = { type: "select", name, value: first ? attr(first[1], "value") ?? "" : "", required: has(match[1], "required") };
  }
  const inputRe = /<input\b([^>]*)>/gi;
  while ((match = inputRe.exec(html))) {
    const name = attr(match[1], "name");
    if (!name) continue;
    const type = attr(match[1], "type") ?? "text";
    elements[name] = type === "checkbox"
      ? { type, name, checked: has(match[1], "checked"), value: "on", required: has(match[1], "required") }
      : { type, name, value: attr(match[1], "value") ?? "", required: has(match[1], "required") };
  }
  for (const [name, value] of Object.entries(values)) {
    const element = elements[name];
    if (!element) continue;
    if (typeof value === "boolean") element.checked = value;
    else element.value = String(value);
  }
  return { elements, reportValidity() {
    return Object.values(elements).every(element => !element.required || (element.type === "checkbox" ? element.checked === true : element.value !== ""));
  }, querySelectorAll: () => [] };
}

function mountDialogs(plan = []) {
  const calls = [];
  const take = title => {
    const entry = plan.find(candidate => !candidate.used && (!candidate.match || candidate.match.test(title)));
    if (entry) entry.used = true;
    return entry;
  };
  const resolve = async (options, kind) => {
    const title = options.window?.title ?? "";
    calls.push({ kind, title, content: options.content ?? "" });
    const entry = take(title);
    if (kind === "confirm") return entry?.answer ?? true;
    if (!entry) return null;
    if (entry.answer !== undefined) return entry.answer;
    if (kind === "prompt") {
      const form = formFrom(options.content ?? "", entry.values);
      const result = await options.ok?.callback?.({ preventDefault() {}, stopPropagation() {} }, { form, ...(options.ok ?? {}) });
      return result ?? null;
    }
    const buttons = options.buttons ?? [];
    const button = (entry.action && buttons.find(candidate => candidate.action === entry.action))
      ?? (entry.approve && buttons.find(candidate => candidate.action !== "cancel" && !/cancel/i.test(candidate.label ?? "") && candidate.callback))
      ?? null;
    if (!button) return null;
    const form = formFrom(options.content ?? "", entry.values);
    const result = await button.callback?.({ preventDefault() {}, stopPropagation() {} }, { ...button, form });
    return result ?? button.action; // native DialogV2: a nullish callback result resolves the truthy action string
  };
  globalThis.foundry.applications ??= {};
  globalThis.foundry.applications.api = { DialogV2: { calls,
    wait: options => resolve(options, "wait"), confirm: options => resolve(options, "confirm"), prompt: options => resolve(options, "prompt") } };
  return globalThis.foundry.applications.api.DialogV2;
}

/* -------- two-client elected-GM relay (harness H: owner/non-owner/elected GM) -------- */

function relayClients() {
  const gm = { id: "atk-gm", name: "GM", isGM: true, targets: new Set() };
  const player = playerUser();
  game.users = new Map([[gm.id, gm], [player.id, player]]);
  game.users.activeGM = gm;
  game.user = player;
  return { gm, player };
}

function relayDriver({ gm, player }) {
  const seen = new Set();
  return {
    async request() {
      for (let attempt = 0; attempt < 4000; attempt++) {
        const found = game.messages.find(message => Object.keys(message.flags?.ak5e ?? {}).some(key => /RelayRequest/.test(key)) && !seen.has(message));
        if (found) { seen.add(found); return found; }
        await flush();
      }
      assert.fail("the relayed target change produced no GM relay request");
    },
    async handle(request) {
      game.user = gm;
      try { await vanguardUses.handleRelay(request, {}, player.id); }
      finally { game.user = player; }
      globalThis.Hooks.call("updateChatMessage", request);
    }
  };
}

const rollUse = (actor, useId, total, operationId) => withRollTotal(total, () => vanguardUses.command(actor, "useRoll", { useId }, operationId));
const caseUse = async (actor, control, target, useId, extra = {}) => {
  await shadowstrike(actor, `${useId}-strike`);
  await vanguardUses.command(actor, control.command, { targetUuid: target.uuid, targetName: target.name,
    targetVisible: true, targetDistanceFeet: 10, confirmed: true, ...extra }, useId);
};

/* ================================================ 1. initialization purity and concurrency */

test("ATK-INIT a slower initializeAgent write cannot strand the first confirmed use", async () => {
  features.registerAgentFeatureHooks();
  sheet.registerAgentVanguardExtension();
  const actor = agent(5);
  game.user = playerUser();
  assert.equal(actor.flags.ak5e?.agent, undefined, "the fixture Agent starts uninitialized");
  // Realistic document latency: the initialization write is issued first but its round trip
  // completes after the confirmed use wrote its own leaves (Foundry awaits database/socket).
  const original = actor.update.bind(actor);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  actor.update = async (changes, options) => {
    if (Object.hasOwn(changes, "flags.ak5e.agent")) await gate;
    actor.update = original;
    return original(changes, options);
  };
  const initializing = features.initializeAgent(actor);
  await vanguardUses.command(actor, "agentFade", { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "atk-init-fade");
  release();
  await initializing;
  // Gather every consequence before asserting, so one red shows the whole divergence.
  const state = stateOf(actor);
  const receipt = vanguardUses.receipt(actor, "atk-init-fade");
  const effect = [...actor.effects.values()].filter(entry => entry.flags?.ak5e?.agentFadeUse === "atk-init-fade").length;
  assert.equal(receipt.status, "complete", "the confirmed Fade use is recorded complete");
  assert.equal(effect, 1, "the Fade use created its Invisible effect");
  assert.equal(state.fade.usesSpent, 1, `a concurrent initialization must not reset a confirmed use's spent count (receipt ${receipt.status} says the use was spent; flags say ${state.fade.usesSpent})`);
  assert.equal(state.fade.active, true, "the confirmed Fade's active Invisible state survives the interleaved initialization write");
});

test("ATK-INIT concurrent initializeAgent calls persist the initial state exactly once", async () => {
  const { actor } = registered(1);
  game.user = playerUser();
  const before = actor.writes.length;
  await Promise.all([features.initializeAgent(actor), features.initializeAgent(actor), features.initializeAgent(actor)]);
  assert.ok(actor.flags.ak5e.agent, "the Agent state exists after initialization");
  assert.equal(actor.writes.length - before, 1, "three concurrent initializations produce exactly one document write");
});

test("ATK-INIT uninitialized Actor: every new dialog refuses with a controlled error and writes nothing", async () => {
  const { controls } = registered(17);
  game.user = playerUser();
  mountDialogs([]);
  const actor = agent(17);
  assert.equal(actor.flags.ak5e?.agent, undefined, "the target Actor has no Agent feature state yet");
  const writes = actor.writes.length, messages = game.messages.length;
  const tip = controls.find(entry => /Shadowstrike: Tip of the Spear/i.test(entry.label ?? ""));
  assert.equal(tip?.kind, "dialog", "the grant list is a dialog descriptor, not a command");
  const grantError = await tip.open({ actor }).then(() => null, error => error);
  assert.ok(grantError instanceof Error && /no live shadowstrike/i.test(String(grantError.message)), `the grant list refuses on an uninitialized Actor: ${grantError?.message ?? "resolved"}`);
  const tipError = await sheet.openAgentShadowstrikeTip({ actor, sourceEventId: "hit:fabricated" }).then(() => null, error => error);
  assert.ok(tipError instanceof Error && /recorded shadowstrike/i.test(String(tipError.message)), `an unknown sourceEventId is a controlled rejection: ${tipError?.message ?? "resolved"}`);
  const rulingError = await sheet.openAgentLevelRuling({ actor }).then(() => null, error => error);
  assert.ok(rulingError instanceof Error && /gm/i.test(String(rulingError.message)), `a non-GM ruling request is refused: ${rulingError?.message ?? "resolved"}`);
  const placeError = await vanguardUses.command(actor, "agentSmokePlace", { confirmed: true }, "atk-init-place").then(() => null, error => error);
  assert.ok(placeError instanceof Error && /awaiting placement/i.test(String(placeError.message)), `Place Smoke without a pending use is refused: ${placeError?.message ?? "resolved"}`);
  assert.equal(vanguardUses.receipt(actor, "atk-init-place"), null, "the rejected command created no receipt");
  assert.equal(actor.flags.ak5e?.agent, undefined, "none of the refused paths lazily initialized the Actor");
  assert.equal(actor.writes.length, writes, "no refused dialog wrote anything to the Actor");
  assert.equal(game.messages.length, messages, "no refused dialog posted a use card");
});

test("ATK-INIT initializeAgent with a missing Actor gives a controlled technical error", async () => {
  features.registerAgentFeatureHooks();
  for (const missing of [null, undefined, {}, "Agent.nope"]) {
    const error = await Promise.resolve().then(() => features.initializeAgent(missing)).then(() => null, caught => caught);
    assert.ok(error, `a missing Actor must be refused (${JSON.stringify(missing)})`);
    assert.ok(!/cannot read properties|is not a function|of undefined|of null/i.test(String(error.message)),
      `A01 requires a controlled technical error for missing input, not a runtime fault: ${error.name}: ${error.message}`);
  }
});

/* ================================================ 2. Shadowstrike grant windows and validator */

test("ATK-GRANT the validator accepts only integer index 1 and refuses every variant without writing", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Grant target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-g-strike");
  await hitEmit(actor, thrown, target, "atk-g-hit");
  const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  assert.ok(grant?.eventId, "the qualifying hit persisted a grant record");
  const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
  for (const index of [0, -1, 1.5, "1", true, null, undefined, NaN, [1]]) {
    const answer = validator(actor, grant.eventId, index);
    assert.ok(answer !== true && answer?.ok !== true, `grant index ${String(JSON.stringify(index))} must not be claimable (claim key is (kind,eventId,1), C3:8249)`);
  }
  assert.equal(vanguardUses.uses(actor).filter(entry => entry.command === "tipOfTheSpear").length, 0, "rejected validator answers created no Tip receipt");
});

test("ATK-GRANT a duplicate delivery of the same hit event mints no second grant", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Replay target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-r-strike");
  await hitEmit(actor, thrown, target, "atk-r-hit");
  const first = Object.keys(stateOf(actor).shadowstrikeGrants ?? {}).length;
  await hitEmit(actor, thrown, target, "atk-r-hit"); // identical attackId/eventIds: a replayed native event
  await flush();
  assert.equal(Object.keys(stateOf(actor).shadowstrikeGrants ?? {}).length, first, "a replayed hit event is idempotent: one hit, one grant (C3:8249)");
  assert.equal(stateOf(actor).hits.find(hit => hit.uuid === target.uuid)?.count, 1, "the Case aggregate is not doubled by event replay");
});

test("ATK-GRANT a Turn-1 grant cannot be claimed in a later Turn even after Shadowstrike re-opens", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Window target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-w-strike-1");
  await hitEmit(actor, thrown, target, "atk-w-hit-1");
  const old = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  assert.ok(old?.eventId, "the first Turn's grant exists");
  await trigger.emitAk5eEvent("turnStart", { eventId: "atk-w-turn-2", actorUuid: target.uuid });
  assert.equal(Object.keys(stateOf(actor).shadowstrikeGrants ?? {}).length, 0, "the Agent's grants retire at the next Turn start (C3:8247: benefits end with the Turn)");
  await shadowstrike(actor, "atk-w-strike-2"); // re-entry in the new Turn
  const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
  const reuse = validator(actor, old.eventId, 1);
  assert.ok(reuse !== true && reuse?.ok !== true, `a stale sourceEventId cannot be re-claimed under a freshly opened window: ${JSON.stringify(reuse)}`);
});

test("ATK-GRANT an undone parent Shadowstrike use revokes its live grant record", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const ally = createTestActor({ name: "Ally" });
  const scene = createTestScene("Grant Arena");
  const token = attachToken(ally, scene);
  const hostile = createTestActor({ name: "Hostile" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-u-strike");
  await hitEmit(actor, thrown, hostile, "atk-u-hit");
  const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  await shadowstrike(actor, "atk-u-extra"); // a second live window keeps the window flags 'active'
  await vanguardUses.command(actor, "undoUse", { useId: "atk-u-strike", confirmed: true }, "atk-u-undo");
  const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
  const answer = validator(actor, grant.eventId, 1);
  assert.ok(answer !== true && answer?.ok !== true, "a grant whose Shadowstrike use was undone is no longer claimable (undo is causal)");
  mountDialogs([{ match: /Tip of the Spear/i, action: "claim", values: { target: token.actor.uuid } }]);
  const claim = await sheet.openAgentShadowstrikeTip({ actor, sourceEventId: grant.eventId }).then(value => ({ value }), error => ({ error }));
  assert.ok(claim.error, "the sheet grant dialog refuses the revoked hit instead of manufacturing a Tip");
  assert.equal(vanguardUses.uses(actor).filter(entry => entry.command === "tipOfTheSpear").length, 0, "no Tip receipt was written");
});

test("ATK-GRANT a ranged attack without the Thrown property earns a Tip grant but no Case hit", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Bow target" });
  const bow = weapon(actor, "Short Bow", { ranged: true });
  await shadowstrike(actor, "atk-b-strike");
  await hitEmit(actor, bow, target, "atk-b-hit");
  assert.equal(Object.keys(stateOf(actor).shadowstrikeGrants ?? {}).length, 1, "C3:8249 'When you hit with an Attack' — any hit in the window grants the Tip");
  assert.equal(stateOf(actor).hits.find(hit => hit.uuid === target.uuid), undefined, "C3:8272: a non-Thrown ranged hit is not a qualifying Case hit");
  const preview = vanguardUses.preview(actor, control(/Closing the Case/i).command, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10 });
  assert.ok(preview.warnings.some(warning => /no qualifying hit/i.test(warning.text)), "the Case warns that no qualifying hit exists instead of offering dice");
});

/* ================================================ 3. classifier seams */

test("ATK-CLASS a melee spell attack arms Second Strike and adds no Case hit (C3:8265 vs C3:8272)", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Spell target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  const shock = spellItem(actor, "Shocking Grasp");
  await hitEmit(actor, thrown, target, "atk-c-thrown");
  assert.equal(stateOf(actor).surgical.secondStrike.pendingTargetUuid, target.uuid, "the Thrown hit armed Second Strike");
  await hitEmit(actor, shock, target, "atk-c-spell");
  assert.equal(stateOf(actor).surgical.secondStrike.awaitingLevelChoice, true,
    "C3:8265 says 'your next Melee Attack' — a melee SPELL attack must arm the Agent Level damage (spec §150: the Case classifier is not the next-melee classifier)");
  assert.equal(stateOf(actor).hits.find(entry => entry.uuid === target.uuid)?.count, 1,
    "C3:8272: only the Thrown hit counts toward the Case aggregate, not the melee spell");
  const preview = vanguardUses.preview(actor, control(/Closing the Case/i).command, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10 });
  assert.doesNotMatch(String(preview.targets?.[0]?.damageFormula ?? ""), /2d8/, "the Case formula is not doubled by the melee spell hit");
});

test("ATK-CLASS an unarmed melee attack (no weapon or spell Item) arms Second Strike", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Unarmed target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, target, "atk-u-arm");
  assert.equal(stateOf(actor).surgical.secondStrike.pendingTargetUuid, target.uuid, "Second Strike is armed against the target");
  // dnd5e's unarmed Strike is a melee attack mode with no Item (dnd5e.mjs:28189: classification 'unarmed').
  await emitAttack(actor, "atk-u-unarmed", { targetUuid: target.uuid, hit: true,
    activity: { uuid: `Actor.${actor.id}.Activity.unarmed`, attack: { type: { value: "melee", classification: "unarmed" } } } });
  assert.equal(stateOf(actor).surgical.secondStrike.awaitingLevelChoice, true,
    "C3:8265 'next Melee Attack' includes an unarmed melee attack; the next-melee classifier must not require a weapon or spell Item");
});

test("ATK-CLASS a Token-UUID target reference never satisfies the Actor-UUID Case target", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = target5e("Token shaped", { hp: 30 });
  const scene = createTestScene("Token Arena");
  const token = attachToken(target, scene);
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  // A foreign/malformed adapter that reports Token UUIDs must not silently match the Actor.
  await emitAttack(actor, "atk-t-hit", { item: thrown, activity: activityFor(thrown, "atk-t-hit"), targetUuid: target.uuid, asUuid: token.uuid, hit: true });
  const preview = vanguardUses.preview(actor, control(/Closing the Case/i).command, { targetUuid: target.uuid, targetName: target.name,
    targetVisible: true, targetDistanceFeet: 10 });
  assert.ok(preview.warnings.some(warning => /no qualifying hit/i.test(warning.text)),
    "hits recorded under a Token UUID are not counted for the Actor UUID target: the Case must disclose zero qualifying hits, not derive damage");
  await caseUse(actor, control(/Closing the Case/i), target, "atk-t-case", { overrides: ["case-hits"] });
  const receipt = vanguardUses.receipt(actor, "atk-t-case");
  assert.equal(receipt.qualifyingHits, 0, "the persisted receipt derives 0 hits");
  assert.equal(receipt.formula, "0d8", "no dice are offered for a target with no qualifying Actor-UUID hit");
  await rollUse(actor, "atk-t-case", 0, "atk-t-roll");
  assert.equal(target.system.attributes.hp.value, 30, "a mismatched identity applies no damage");
});

test("ATK-CLASS miss then another target then the original target does not carry Second Strike", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const first = createTestActor({ name: "First" });
  const second = createTestActor({ name: "Second" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  const melee = weapon(actor, "Shortsword");
  await hitEmit(actor, thrown, first, "atk-m-1");
  await hitEmit(actor, thrown, second, "atk-m-2");
  assert.equal(stateOf(actor).surgical.secondStrike.pendingTargetUuid, first.uuid, "the first hit owns the pending slot");
  assert.deepEqual(stateOf(actor).surgical.secondStrike.queuedTargets, [second.uuid], "the second target is queued, not dropped");
  await emitAttack(actor, "atk-m-miss", { item: melee, activity: activityFor(melee, "atk-m-miss"), targetUuid: first.uuid, hit: false });
  assert.equal(stateOf(actor).surgical.secondStrike.pendingTargetUuid, second.uuid,
    "a miss against the pending target consumes it (C3:8265 next Melee Attack) and promotes the queued target");
  assert.notEqual(stateOf(actor).surgical.secondStrike.pendingTargetUuid, first.uuid, "the missed target is never re-armed");
  const refused = await vanguardUses.command(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: first.uuid, agentLevel: 4, confirmed: true }, "atk-m-first").then(() => null, error => error);
  assert.ok(refused, "Second Strike cannot be applied for the consumed target");
  assert.equal(vanguardUses.receipt(actor, "atk-m-first"), null, "the refused use wrote nothing");
});

/* ================================================ 4. Case validators, damage and relay */

test("ATK-CASE the apply validator re-derives the persisted dice result; a contradictory result is refused", async () => {
  const { actor, control } = registered(10);
  const clients = relayClients();
  const relay = relayDriver(clients);
  const target = createTestActor({ name: "Unowned NPC", owner: false, hp: { value: 60, max: 60, temp: 0 } });
  target.ownership = { default: 0, [clients.gm.id]: 3 };
  target.statuses = new Set();
  install(target);
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, target, "atk-x-hit");
  await caseUse(actor, control(/Closing the Case/i), target, "atk-x-case");
  const rolling = withRollTotal(4, () => vanguardUses.command(actor, "useRoll", { useId: "atk-x-case" }, "atk-x-roll"));
  const request = await relay.request();
  assert.equal(target.system.attributes.hp.value, 60, "the player client never writes the unowned target");
  // Tamper the in-flight receipt: the declared result now contradicts the dice record the owner
  // actually rolled (A09: validators rederive target/formula/result/defense snapshot).
  const state = structuredClone(vanguardUses.state(actor));
  const receipt = state.undo.find(entry => entry.id === "atk-x-case");
  assert.equal(receipt.serializedRoll?.total, 4, "the persisted dice record is the immutable fact of this use");
  receipt.roll = 200;
  receipt.targets[0].amount = 200;
  await actor.update({ "flags.ak5e.vanguardUses": state });
  await relay.handle(request);
  await rolling;
  const applied = Object.values(target.flags.ak5e?.vanguardUsesApplied ?? {}).find(entry => entry?.agentCaseDamage);
  assert.ok(applied, "the relayed application recorded its own before/after state on the target");
  assert.ok(target.system.attributes.hp.value >= 56,
    `the relayed application must use the persisted dice result (${applied.amount === 4 ? 4 : applied.amount}), not a tampered result field: dealt ${applied.before.value - applied.after.value} damage from a rolled ${receipt.serializedRoll?.total}, HP now ${target.system.attributes.hp.value}`);
  game.user = clients.gm;
});

test("ATK-CASE the apply validator re-derives the defense snapshot; a stripped snapshot cannot bypass DR", async () => {
  const { actor, control } = registered(10);
  const clients = relayClients();
  const relay = relayDriver(clients);
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  const forge = name => {
    const target = createTestActor({ name, owner: false, hp: { value: 30, max: 30, temp: 0 } });
    target.ownership = { default: 0, [clients.gm.id]: 3 };
    target.statuses = new Set();
    const armor = createTestItem({ name: "Plate", type: "heavy", system: { equipped: true },
      flags: { ak5e: { tableData: { "damage reduction": "5 (Piercing)" } } } }, target);
    target.items.set(armor.id, armor);
    return install(target);
  };
  // Positive control: an intact receipt honours DR once (C1:208).
  const intact = forge("Snapshot intact");
  await hitEmit(actor, thrown, intact, "atk-d-ok-hit");
  await caseUse(actor, control(/Closing the Case/i), intact, "atk-d-ok");
  let rolling = withRollTotal(10, () => vanguardUses.command(actor, "useRoll", { useId: "atk-d-ok" }, "atk-d-ok-roll"));
  let request = await relay.request();
  let state = structuredClone(vanguardUses.state(actor));
  assert.equal(state.undo.find(entry => entry.id === "atk-d-ok").defenseSnapshot?.reduction, 5, "a legitimate use persists the defense snapshot it will apply");
  await relay.handle(request);
  await rolling;
  assert.equal(intact.system.attributes.hp.value, 25, "positive control: 10 Piercing minus DR 5 applies exactly once");
  // Same flow, but the receipt's defense evidence is deleted and the reduction zeroed in flight.
  const evader = forge("Snapshot stripped");
  await hitEmit(actor, thrown, evader, "atk-d-evade-hit");
  await caseUse(actor, control(/Closing the Case/i), evader, "atk-d-evade");
  rolling = withRollTotal(10, () => vanguardUses.command(actor, "useRoll", { useId: "atk-d-evade" }, "atk-d-evade-roll"));
  request = await relay.request();
  state = structuredClone(vanguardUses.state(actor));
  const receipt = state.undo.find(entry => entry.id === "atk-d-evade");
  delete receipt.defenseSnapshot;
  receipt.targets[0].reduction = 0;
  await actor.update({ "flags.ak5e.vanguardUses": state });
  await relay.handle(request);
  await rolling;
  assert.ok(evader.system.attributes.hp.value >= 25,
    `deleting defenseSnapshot must not skip the snapshot re-derivation: the tampered reduction 0 bypassed DR 5 (A09 requires both validators to rederive the defense snapshot) — HP ${evader.system.attributes.hp.value}`);
  game.user = clients.gm;
});

test("ATK-CASE an equal-valued later temp-HP replacement is detected and the undo refuses without reconciliation", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = target5e("Replacement pool", { hp: 20, temp: 5 });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, target, "atk-p-hit");
  await caseUse(actor, control(/Closing the Case/i), target, "atk-p-case");
  await rollUse(actor, "atk-p-case", 8, "atk-p-roll");
  assert.equal(target.system.attributes.hp.temp, 0, "the Case consumed the 5-point pool");
  assert.equal(target.system.attributes.hp.value, 17, "3 HP of the 8 landed");
  await target.update({ "system.attributes.hp.temp": 5 }); // the table replaces the pool
  await target.update({ "system.attributes.hp.temp": 0 }); // and spends it again: numerically identical
  const preview = vanguardUses.previewUndo(actor, "atk-p-case");
  assert.match(preview.lines.join(" "), /temporary hp|reconcil|keep|review/i,
    "an A→B→A replacement must surface as a conflict, not as an exact inverse (§3.1: do not synthesize old temporary HP after a later replacement)");
  const refused = await vanguardUses.command(actor, "undoUse", { useId: "atk-p-case", confirmed: true }, "atk-p-undo").then(() => null, error => error);
  assert.ok(refused && /reconcil|choose|temporary hp|retry/i.test(String(refused.message)), `undo refuses without a reconciliation choice: ${refused?.message ?? "it restored anyway"}`);
  assert.equal(target.system.attributes.hp.temp, 0, "the refused undo synthesized no temporary HP");
  assert.equal(target.system.attributes.hp.value, 17, "the refused undo changed no HP");
  await vanguardUses.command(actor, "undoUse", { useId: "atk-p-case", confirmed: true, temporaryHpReconciliation: { [target.uuid]: { mode: "preserve" } } }, "atk-p-undo2");
  assert.equal(target.system.attributes.hp.value, 20, "the recorded HP loss is restored under the explicit preserve choice");
  assert.equal(target.system.attributes.hp.temp, 0, "the replacement pool is preserved rather than re-created");
});

test("ATK-CASE a defense change between the owner's roll and the application is disclosed, not silently repriced", async () => {
  const { actor, control } = registered(10);
  const clients = relayClients();
  const relay = relayDriver(clients);
  const target = createTestActor({ name: "Moving defense", owner: false, hp: { value: 40, max: 40, temp: 0 } });
  target.ownership = { default: 0, [clients.gm.id]: 3 };
  target.statuses = new Set();
  const armor = createTestItem({ name: "Plate", type: "heavy", system: { equipped: true },
    flags: { ak5e: { tableData: { "damage reduction": "8 (Piercing)" } } } }, target);
  target.items.set(armor.id, armor);
  install(target);
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, target, "atk-f-hit");
  await caseUse(actor, control(/Closing the Case/i), target, "atk-f-case");
  const rolling = withRollTotal(10, () => vanguardUses.command(actor, "useRoll", { useId: "atk-f-case" }, "atk-f-roll"));
  const request = await relay.request();
  // After the owner's confirmed roll and its persisted defense snapshot, the table applies Shred:
  // a signed DR adjustment of -8 on the target's live effects.
  const shred = createTestItem({ name: "Shred", type: "effect", flags: { ak5e: { drAdjustment: -8 } } }, target);
  target.effects.set(shred.id, shred);
  await relay.handle(request);
  await rolling;
  const receipt = vanguardUses.receipt(actor, "atk-f-case");
  const record = Object.values(target.flags.ak5e?.vanguardUsesApplied ?? {}).find(entry => entry?.agentCaseDamage);
  const snapshot = receipt.defenseSnapshot;
  const expected = 10 - snapshot.reduction;
  const applied = record.before.value - record.after.value;
  const disclosed = [...(receipt.manualSteps ?? []), ...(receipt.undoNotes ?? []), String(receipt.summary ?? "")].join(" ");
  assert.ok(applied === expected || /adjust|changed|re-deriv|no longer|corrod|live defense/i.test(disclosed),
    `damage silently repriced from the confirmed defense snapshot (DR ${snapshot.reduction} → ${expected} damage) to the live defense (${applied} applied) with no disclosure on the receipt (A09: validators rederive the defense snapshot)`);
  game.user = clients.gm;
});

test("ATK-CASE strict inputs: a non-finite distance neither warns nor blocks the 30-foot prerequisite", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Distance target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-dist-strike");
  await hitEmit(actor, thrown, target, "atk-dist-hit");
  const command = control(/Closing the Case/i).command;
  const silent = [];
  for (const distance of [NaN, "ten", {}, [], true]) {
    const preview = vanguardUses.preview(actor, command, { targetUuid: target.uuid, targetName: target.name, targetVisible: true, targetDistanceFeet: distance });
    if (!preview.warnings.some(warning => /range|30|distance/i.test(warning.text))) silent.push(`${JSON.stringify(distance) ?? String(distance)} (${typeof distance})`);
  }
  assert.deepEqual(silent, [],
    "a non-finite or non-numeric distance silently satisfied the 30-foot prerequisite: no warning and no technical rejection (C3:8270; §3.2 finite numbers/own properties; §3.1 warnings)");
  const confirmed = await vanguardUses.command(actor, command, { targetUuid: target.uuid, targetName: target.name,
    targetVisible: true, targetDistanceFeet: NaN, confirmed: true }, "atk-dist-case").then(() => "accepted", error => error?.name === "AK5eWarnings" ? "warned" : `rejected: ${error?.message}`);
  assert.notEqual(confirmed, "accepted", "the command path must not commit a Case whose range evidence is unusable");
  const unseen = vanguardUses.preview(actor, command, { targetUuid: target.uuid, targetVisible: "false", targetDistanceFeet: 5 });
  assert.ok(unseen.warnings.some(warning => /visible|sight/i.test(warning.text)), "a non-boolean visibility claim must warn, not be read as visible");
});

/* ================================================ 5. Smoke and Mirrors area lifecycle */

test("ATK-SMOKE a local undo re-derives the area entry's source identity before removing templates", async () => {
  const { actor, control } = registered(17);
  game.user = playerUser();
  const scene = createTestScene("Smoke Arena");
  attachToken(actor, scene);
  const smoke = control(/Smoke and Mirrors/i);
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-s-one");
  const victim = createTestActor({ name: "Smoke credit victim" });
  await trigger.emitAk5eEvent("kill", { eventId: "atk-s-kill", actorUuid: victim.uuid, sourceActorUuid: actor.uuid, hpBefore: 5, hpAfter: 0, raw: {} });
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-s-two");
  const tagged = () => spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId).sort();
  assert.deepEqual(tagged(), ["atk-s-one", "atk-s-two"], "two spheres exist, each tagged with its own use");
  // A receipt lives in an owner-writable flag: retarget use two's area entry onto use one's sphere.
  const state = structuredClone(vanguardUses.state(actor));
  state.undo.find(entry => entry.id === "atk-s-two").targets[0].sourceUseId = "atk-s-one";
  await actor.update({ "flags.ak5e.vanguardUses": state });
  const error = await vanguardUses.command(actor, "undoUse", { useId: "atk-s-two", confirmed: true }, "atk-s-undo").then(() => null, caught => caught);
  const after = tagged();
  assert.ok(!error || /refus|match|recorded|derive/i.test(String(error.message)),
    `a Smoke undo whose entry no longer derives from its own use must be refused outright (spec §154: all local Agent effect kinds enforce the same source-specific apply/revert identity checks): ${error?.message ?? "it ran"}`);
  assert.deepEqual(after, ["atk-s-one", "atk-s-two"],
    `the tampered undo of atk-s-two removed ${JSON.stringify(["atk-s-one","atk-s-two"].filter(id => !after.includes(id)))}: the local undo path enforces no source-specific identity check for agentSmokeArea, so one use's revert can delete another use's sphere`);
});

test("ATK-SMOKE both spheres created in one Turn expire at the beginning of the next Turn", async () => {
  const { actor, control } = registered(17);
  game.user = playerUser();
  const victim = createTestActor({ name: "Expiry victim" });
  const scene = createTestScene("Expiry Arena");
  attachToken(actor, scene);
  const smoke = control(/Smoke and Mirrors/i);
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-e-one");
  await trigger.emitAk5eEvent("kill", { eventId: "atk-e-kill", actorUuid: victim.uuid, sourceActorUuid: actor.uuid, hpBefore: 4, hpAfter: 0, raw: {} });
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-e-two");
  assert.deepEqual(spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId).sort(), ["atk-e-one", "atk-e-two"],
    "the fixture has two live spheres from this Turn (the second is a kill-exempt use, C3:8288)");
  await trigger.emitAk5eEvent("turnStart", { eventId: "atk-e-next", actorUuid: actor.uuid });
  const surviving = spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId);
  await trigger.emitAk5eEvent("turnStart", { eventId: "atk-e-next-2", actorUuid: actor.uuid, round: 2 });
  assert.deepEqual(spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId), surviving,
    "a later Turn boundary does not retire the orphaned sphere either");
  assert.deepEqual(surviving, [],
    `C3:8287 + R10: every sphere created this Turn expires at the beginning of the next Turn; only the newest tracked useId was removed, leaving ${JSON.stringify(surviving)} running permanently`);
  assert.equal(stateOf(actor).smoke.active, null, "the tracked area state cleared");
});

test("ATK-SMOKE an unwritable Scene with no GM awaits the relay and invents no sphere; same-ID retry places exactly one", async () => {
  const { actor, control } = registered(17);
  const player = playerUser();
  game.user = player;
  game.users.activeGM = null;
  const scene = createTestScene("Locked Arena");
  scene.isOwner = false;
  scene.ownership = { default: 2 };
  const token = attachToken(actor, scene);
  token.document.ownership = { default: 2 };
  const smoke = control(/Smoke and Mirrors/i);
  const error = await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-gm-one").then(() => null, caught => caught);
  assert.ok(error && /gm|retry/i.test(String(error.message)), `no GM means a visible, retryable failure, not a silent success: ${error?.message ?? "it claimed success"}`);
  assert.deepEqual(spheres(scene), [], "no magical Darkness was fabricated on a Scene this client cannot write");
  const receipt = vanguardUses.receipt(actor, "atk-gm-one");
  assert.equal(receipt?.status, "pending", "the confirmed use stays recorded and retryable (G: failure remains visible/retryable with a stable ID)");
  const gm = { id: "atk-gm2", name: "GM", isGM: true, targets: new Set() };
  game.users.set(gm.id, gm);
  game.users.activeGM = gm;
  scene.isOwner = true;
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-gm-one");
  assert.deepEqual(spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId), ["atk-gm-one"],
    "the same-ID retry places exactly one sphere for the one use (no duplicate area write)");
  assert.equal(stateOf(actor).smoke.usesSpent, 1, "the retry did not spend a second Short Rest use");
});

test("ATK-SMOKE a natively deleted sphere undoes cleanly and a placement child is idempotent", async () => {
  const { actor, control } = registered(17);
  game.user = playerUser();
  const scene = createTestScene("Place Arena");
  const smoke = control(/Smoke and Mirrors/i);
  // No source token yet: the use records an awaiting-placement area, not a fictitious location.
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-pend-one");
  const pending = vanguardUses.receipt(actor, "atk-pend-one");
  assert.equal(pending.targets[0].status, "awaitingPlacement", "the spec's pending-placement entry is recorded");
  assert.deepEqual(spheres(scene), [], "no sphere exists while placement is pending");
  attachToken(actor, scene);
  const place = control(/place sphere/i);
  await vanguardUses.command(actor, place.command, { useId: "atk-pend-one", confirmed: true }, "atk-place-a");
  await vanguardUses.command(actor, place.command, { useId: "atk-pend-one", confirmed: true }, "atk-place-b");
  assert.deepEqual(spheres(scene).map(doc => doc.flags.ak5e.agentSmokeArea.useId), ["atk-pend-one"],
    "confirming the placement child twice yields one sphere, not two (A: double clicks)");
  scene.embedded = []; // the table deletes the sphere natively
  const error = await vanguardUses.command(actor, "undoUse", { useId: "atk-pend-one", confirmed: true }, "atk-pend-undo").then(() => null, caught => caught);
  assert.equal(error, null, `undoing a use whose sphere was deleted natively is not an error: ${error?.message}`);
  assert.equal(vanguardUses.receipt(actor, "atk-pend-one").status, "undone", "the use and its placement children are undone");
  assert.equal(vanguardUses.receipt(actor, "atk-place-b").status, "undone", "the duplicate placement child was reversed as a descendant");
  assert.equal(stateOf(actor).smoke.usesSpent, 0, "the Short Rest use is returned");
});

/* ================================================ 6. ruling, strict input, reload, undo */

test("ATK-RULE a GM ruling recorded after the dialog opened supersedes the in-flight numeric choice", async () => {
  const { actor, control } = registered(5);
  const player = playerUser();
  const gm = { id: "atk-gm3", name: "GM", isGM: true, targets: new Set() };
  game.users.set(gm.id, gm);
  game.user = player;
  const target = createTestActor({ name: "Ruling target" });
  await armSecondStrike(actor, target, "atk-r-first");
  assert.equal(stateOf(actor).surgical.secondStrike.awaitingLevelChoice, true, "Second Strike armed by the next melee attack");
  await vanguardUses.command(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: 19, confirmed: true }, "atk-r-player");
  assert.match(String(vanguardUses.receipt(actor, "atk-r-player").reading), /19/, "without a ruling the valid numeric per-use review applies (R1 compatibility)");
  game.user = gm;
  await uses.recordVanguardRuling(actor, "agentLevel", "vanguard", "Table ruling: Agent Level is Vanguard level.");
  assert.equal(features.agentLevelRuling(actor), "vanguard", "the ruling is recorded through the existing ruling authority");
  game.user = player;
  await armSecondStrike(actor, target, "atk-r-second");
  await vanguardUses.command(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: 19, confirmed: true }, "atk-r-stale");
  const stale = vanguardUses.receipt(actor, "atk-r-stale");
  assert.equal(stale.readingSource, "ruling", "the card attributes the value to the GM ruling (A04)");
  assert.doesNotMatch(String(stale.reading), /19/, `the recorded ruling must supersede the stale submitted numeric (A04): ${stale.reading}`);
  assert.equal(stateOf(actor).surgical.secondStrike.lastApplied.agentLevelDamage, 5,
    `the applied Agent Level damage comes from the ruling ('vanguard' = Vanguard level 5), not the in-flight numeric 19: ${JSON.stringify(stateOf(actor).surgical.secondStrike.lastApplied)}`);
  const refused = await uses.recordVanguardRuling(actor, "agentLevel", "character", "Player insists this is the ruling.")
    .then(() => null, error => error);
  assert.ok(refused && /gm/i.test(String(refused.message)), `a player cannot record a ruling: ${refused?.message ?? "it persisted"}`);
  game.user = gm;
  const dialogs = mountDialogs([{ match: /Surgical Strike/i, action: "continue", values: { benefit: "secondStrike", targetUuid: target.uuid } }]);
  const prepared = await control(/Surgical Strike/i).prepare({ actor, targetUuid: target.uuid });
  assert.equal(prepared.agentLevel, undefined, "with a ruling recorded the dialog offers no player Agent Level input (A04)");
  assert.ok(dialogs.calls.some(call => /recorded GM ruling/.test(call.content)), "the dialog states the ruling is applied automatically");
  game.user = player;
});

test("ATK-RULE Second Strike rejects coercible non-numeric Agent Level values (§3.2 strict inputs)", async () => {
  const { actor } = registered(5);
  game.user = playerUser();
  const target = createTestActor({ name: "Strict target" });
  const forged = [["array", [7]], ["boolean", true], ["hex string", "0x10"], ["exponent string", "1e1"], ["padded string", " 7 "]];
  const accepted = [];
  for (const [label, value] of forged) {
    const receiptId = `atk-strict-${String(label).replace(/[^a-z0-9_-]/gi, "-")}`;
    await armSecondStrike(actor, target, receiptId);
    const outcome = await vanguardUses.command(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: value, confirmed: true }, receiptId)
      .then(result => ({ result }), error => ({ error }));
    if (!outcome.error) accepted.push(`${label} ${JSON.stringify(value)} → ${String(vanguardUses.receipt(actor, receiptId)?.reading)}`);
    else if (outcome.error?.name === "AK5eWarnings") accepted.push(`${label} ${JSON.stringify(value)} → only a warning (${outcome.error.message})`);
    else assert.equal(vanguardUses.receipt(actor, receiptId), null, `the rejected ${label} input still wrote a receipt`);
  }
  assert.deepEqual(accepted, [],
    `coercible non-numeric Agent Level inputs were taken as damage; §3.2 requires own-property whole numbers rejected before coercion: ${accepted.join("; ")}`);
});

test("ATK-RELOAD restored Agent state expires at the next Turn with no in-memory tracking", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Reload target" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-l-strike");
  await hitEmit(actor, thrown, target, "atk-l-hit");
  await hitEmit(actor, thrown, target, "atk-l-hit-2");
  assert.equal(stateOf(actor).hits.find(entry => entry.uuid === target.uuid)?.count, 2, "two Case hits are live");
  const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  // Reload: rebuild the document from the serialized flags only. No trackAgentActor call, so
  // only the durable registries can drive the Turn cleanup.
  const serialized = JSON.parse(JSON.stringify({ agent: actor.flags.ak5e.agent, vanguardUses: actor.flags.ak5e.vanguardUses }));
  const reloaded = agent(10);
  reloaded.flags.ak5e.agent = serialized.agent;
  reloaded.flags.ak5e.vanguardUses = serialized.vanguardUses;
  globalThis._ak5eTestDocs.set(reloaded.uuid, reloaded);
  game.actors.set(reloaded.id, reloaded);
  const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
  const before = validator(reloaded, grant.eventId, 1);
  assert.ok(before === true || before?.ok === true, "P-G §3.3: a grant that survives reload is still claimable inside its own Turn window");
  await trigger.emitAk5eEvent("turnStart", { eventId: "atk-l-next-turn", actorUuid: reloaded.uuid });
  const state = reloaded.flags.ak5e.agent;
  assert.deepEqual(state.hits, [], "Turn cleanup ran on the untracked, reloaded Actor (the Case must not carry hits into a new Turn)");
  assert.deepEqual(state.shadowstrikeGrants, {}, "the reloaded Actor's grants retired at the Turn boundary");
  assert.equal(state.shadowstrike, null, "the Shadowstrike window closed");
  const late = validator(reloaded, grant.eventId, 1);
  assert.ok(late !== true && late?.ok !== true, "the reloaded grant is no longer claimable in a later Turn");
  const preview = vanguardUses.preview(reloaded, control(/Closing the Case/i).command, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 5 });
  assert.ok(preview.warnings.some(warning => /no qualifying hit/i.test(warning.text)), "the Case warns about zero hits after the Turn boundary");
});

test("ATK-UNDO Shadowstrike undo retires only its own grants and reverses a live Tip child", async () => {
  const { actor } = registered(10);
  game.user = playerUser();
  const ally = createTestActor({ name: "Tip ally" });
  const scene = createTestScene("Tip Arena");
  const token = attachToken(ally, scene);
  const hostile = createTestActor({ name: "Tip victim" });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await shadowstrike(actor, "atk-tu-strike");
  await hitEmit(actor, thrown, hostile, "atk-tu-hit");
  const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  mountDialogs([{ match: /granted Tip/i, answer: true }, { match: /^Tip of the Spear$/, approve: true }, { match: /check before use/i, approve: true }]);
  const claimed = await useGrantedTip(actor, { uuid: token.actor.uuid, name: token.name }, "atk-tu-claim",
    { grantKind: features.AGENT_TIP_GRANT_KIND, sourceEventId: grant.eventId, grantIndex: 1 });
  assert.ok(claimed, `the owner-confirmed claim completed (${JSON.stringify(claimed)})`);
  const tip = vanguardUses.uses(actor).find(entry => entry.command === "tipOfTheSpear" && entry.status !== "undone");
  assert.ok(tip, "the claimed Tip use is listed in the actor's use history");
  assert.equal(vanguardUses.receipt(actor, tip.id).parentUseId, "atk-tu-strike", "P-G §3.3: the Tip receipt names its Shadowstrike parent");
  await shadowstrike(actor, "atk-tu-strike-2");
  await hitEmit(actor, thrown, hostile, "atk-tu-hit-2");
  await vanguardUses.command(actor, "undoUse", { useId: "atk-tu-strike", confirmed: true }, "atk-tu-undo");
  assert.equal(vanguardUses.receipt(actor, tip.id).status, "undone", "undoing the parent reverses its Tip descendant inside the window");
  const grants = Object.values(stateOf(actor).shadowstrikeGrants ?? {});
  assert.ok(grants.some(record => record.shadowstrikeUseId === "atk-tu-strike-2"), "grants earned by the later use are retained (spec §150: cleanup retires only that parent use's grants)");
  const again = await vanguardUses.command(actor, "undoUse", { useId: "atk-tu-strike", confirmed: true }, "atk-tu-undo-2");
  assert.equal(again.undone, "atk-tu-strike", "undo is idempotent for an already undone use");
});

test("ATK-UNDO a Case kill chain reverses its dependent Smoke and preserves later unrelated edits", async () => {
  const { actor, control } = registered(17);
  game.user = playerUser();
  const scene = createTestScene("Chain Arena");
  attachToken(actor, scene);
  const victim = target5e("Case victim", { hp: 6 });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, victim, "atk-c2-hit");
  await caseUse(actor, control(/Closing the Case/i), victim, "atk-c2-case");
  await rollUse(actor, "atk-c2-case", 9, "atk-c2-roll");
  assert.ok(victim.system.attributes.hp.value <= 0, "the Case reduced the creature to 0 Hit Points");
  assert.equal(stateOf(actor).smoke.freeKillUseAvailable, true, "the kill credit is live");
  const smoke = control(/Smoke and Mirrors/i);
  await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "atk-c2-smoke");
  assert.equal(stateOf(actor).smoke.freeKillUseAvailable, false, "the free use was consumed");
  await victim.update({ "system.attributes.hp.value": 12, "system.attributes.hp.temp": 4 });
  await actor.createEmbeddedDocuments("ActiveEffect", [{ name: "Later boon", flags: { unrelated: true } }]);
  const preview = vanguardUses.previewUndo(actor, "atk-c2-case");
  assert.match(preview.lines.join(" "), /revoke|exemption|smoke/i, "the preview discloses the kill-credit revocation and its dependent Smoke");
  await vanguardUses.command(actor, "undoUse", { useId: "atk-c2-case", confirmed: true }, "atk-c2-undo");
  assert.equal(vanguardUses.receipt(actor, "atk-c2-smoke").status, "undone", "the dependent free Smoke use reversed with its parent kill");
  assert.equal(stateOf(actor).smoke.freeKillUseAvailable, false, "the exemption withdrawn by the revocation is not re-granted");
  assert.deepEqual(spheres(scene), [], "the dependent sphere was removed by the parent undo");
  assert.equal(victim.system.attributes.hp.temp, 4, "a later unrelated temporary-HP write survives the chain undo");
  assert.equal(victim.system.attributes.hp.value, 12, "the later unrelated HP value is not treated as this use's before-state");
  assert.ok([...actor.effects.values()].some(entry => entry.name === "Later boon"), "unrelated later effects survive");
  assert.equal(Object.values(stateOf(actor).caseKillCredits ?? {})[0], "undone", "the kill ledger marks the credit undone instead of deleting the rolled fact");
});

test("ATK-SHEET Quicklaunch and Shadowstrike guidance never creates gear, dice or a resource", async () => {
  const { actor, control } = registered(1);
  game.user = playerUser();
  const strike = control(/Strike from the Shadows/i);
  const created = actor.created.length;
  const preview = vanguardUses.preview(actor, strike.command, { invisibleAtActionStart: false });
  assert.ok(preview.warnings.some(warning => /invisible/i.test(warning.text)), "the Invisible-at-start assertion is a confirmable warning, never a guess");
  await vanguardUses.command(actor, strike.command, { invisibleAtActionStart: false, confirmed: true, overrides: ["invisible"] }, "atk-q-strike");
  assert.equal(actor.created.length, created, "Quicklaunch draws no weapon Item (C3:8245 guidance; spec §4: no generated items)");
  assert.equal(game.messages.filter(message => /\b\d+d\d+\b/.test(String(message.content))).length, 0, "no die was rolled by the Shadowstrike use");
  const target = createTestActor({ name: "No-tip target" });
  const dagger = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, dagger, target, "atk-q-hit");
  const grant = Object.values(stateOf(actor).shadowstrikeGrants ?? {})[0];
  assert.ok(grant, "the hit is recorded even though the player asserted no Invisible snapshot");
  const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
  const answer = validator(actor, grant.eventId, 1);
  assert.ok(answer !== true && answer?.ok !== true, "a Shadowstrike use that did not confirm Invisible at Attack-Action start grants no Tip (C3:8247)");
  const guide = `${String(strike.hint ?? "")} ${String(vanguardUses.receipt(actor, "atk-q-strike").summary ?? "")}`.toLowerCase();
  assert.match(guide, /additional attack/, "the workflow visibly guides one additional Attack (C3:8248)");
  assert.match(guide, /quicklaunch|thrown/, "Quicklaunch guidance names drawing a different Thrown weapon (C3:8245)");
});

// parent-authorized fix-round addition (Locked-Roll): §3.1's encounter-window
// locking covers the whole use, including its Roll stage.
test("ATK-LOCK a locked Case refuses its Roll on the owner client and persists no result", async () => {
  const { actor, control } = registered(10);
  game.user = playerUser();
  const target = createTestActor({ name: "Locked target", hp: { value: 30, max: 30, temp: 0 } });
  const thrown = weapon(actor, "Dagger", { ranged: true, thrown: true });
  await hitEmit(actor, thrown, target, "atk-lock-hit");
  await caseUse(actor, control(/Closing the Case/i), target, "atk-lock-case");
  assert.equal(vanguardUses.receipt(actor, "atk-lock-case").status, "awaitingRoll", "the Case waits for its owner Roll");
  game.settings.set("ak5e", "encounterEpoch", 7);
  const refused = await rollUse(actor, "atk-lock-case", 7, "atk-lock-roll").then(() => null, error => error);
  assert.ok(refused && /lock|window/i.test(String(refused.message)), `a locked Case refuses useRoll: ${refused?.message ?? "it rolled"}`);
  const receipt = vanguardUses.receipt(actor, "atk-lock-case");
  assert.equal(receipt.status, "awaitingRoll", "the refused Roll changed no status");
  assert.equal(receipt.roll, undefined, "no die result was persisted for the locked use");
  assert.equal(target.system.attributes.hp.value, 30, "no damage was applied");
});
