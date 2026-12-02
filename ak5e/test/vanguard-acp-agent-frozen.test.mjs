// AK5e — ACP-Agent frozen acceptance suite (work package `vanguard-acp-agent`).
// Written from `.codex-work/vanguard-acp/SPEC-vanguard-acp.md` WP vanguard-acp-agent
// (AC table A01–A12, §3.1 invariant G, §3.2 contracts, §3.3 P-G, §3.4 harness H) and the
// source chapters C3:8239–8292, C3:7994–8007, C4:560–576, C1:207–212.
// Post-candidate/spec-revision suite: the merged Agent implementation is the candidate;
// expectations come from the spec and source text, never from current behavior.
//
// P-G (§3.3) status at drafting: the shared consumer `checkVanguardTipGrant` still returns
// only { ok, reason } (vanguard-extensions.mjs:82–92) and Tip creation does not copy
// parentUseId — the additive STP03 extension is NOT merged. Dependent cases (marked
// "P-G dependent") are written against the §3.3 contract shape and stay strict; the
// dependency is reported instead of weakening them.
import test from "node:test";
import assert from "node:assert/strict";
import * as extensions from "../scripts/vanguard-extensions.mjs";
import * as uses from "../scripts/vanguard-uses.mjs";
import * as trigger from "../scripts/trigger-events.mjs";
import * as features from "../scripts/agent-features.mjs";
import * as sheet from "../scripts/agent-sheet.mjs";
import * as progression from "../scripts/vanguard-progression.mjs";
import * as rules from "../scripts/vanguard-rules.mjs";
import { vanguardSheetApi, useGrantedTip } from "../scripts/vanguard-sheet.mjs";
import { confirmPlayUse } from "../scripts/play-uses-sheet.mjs";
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

/* ================================================================ shared builders */

function agent(level = 1, { owner = true, extraItems = [], skills = { ste: { value: 1 }, sle: { value: 1 }, acr: { value: 0 } }, details = {} } = {}) {
  const klass = createTestItem({ name: "Vanguard", type: "class", system: { levels: level },
    flags: { ak5e: { chapterThreeId: rules.VANGUARD_CLASS_ID } } });
  const branch = createTestItem({ name: "Agent", type: "subclass", system: { levels: 1, classIdentifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: BRANCH } } });
  return createTestActor({ name: "Agent", owner, items: [klass, branch, ...extraItems], system: {
    attributes: { prof: Math.floor((level - 1) / 4) + 2, movement: { walk: 30 }, hp: { value: 30, max: 30, temp: 0 } },
    skills, details: { level, ...details }
  }, flags: { ak5e: { vanguard: { enabled: true } } } });
}

function weapon(actor, name, { ranged = false, thrown = false } = {}) {
  const item = createTestItem({ name, type: "weapon", system: {
    actionType: ranged ? "rwak" : "mwak", type: { value: ranged ? "simpleR" : "simpleM" },
    properties: new Set(thrown ? ["thr"] : []), range: { value: ranged ? 20 : 5, long: ranged ? 60 : 5 }
  } }, actor);
  actor.items.set(item.id, item);
  return item;
}

function spellMelee(actor, name) {
  const item = createTestItem({ name, type: "spell", system: { actionType: "msak" } }, actor);
  actor.items.set(item.id, item);
  return item;
}

function registered(level) {
  ensureRelay("acp-frz");
  assert.equal(typeof features.registerAgentFeatureHooks, "function", "Agent rules-hook registrant exists");
  assert.equal(typeof sheet.registerAgentVanguardExtension, "function", "Agent sheet registrant exists");
  features.registerAgentFeatureHooks();
  sheet.registerAgentVanguardExtension();
  const actor = agent(level);
  const context = extensions.vanguardExtensionContext(actor, { branchId: BRANCH, level, purpose: "controls" });
  const controls = extensions.vanguardOwnerControls(context);
  const control = pattern => {
    const found = controls.find(entry => pattern.test(`${entry.label ?? ""} ${entry.hint ?? ""}`));
    assert.ok(found, `Agent owner control exists for ${pattern}`);
    assert.equal(typeof found.command, "string", "control routes through the shared use engine");
    return found;
  };
  return { actor, context, controls, control };
}

function agentStateOf(actor) {
  assert.ok(actor.flags.ak5e.agent, "Agent feature state is persisted on the Actor");
  return actor.flags.ak5e.agent;
}

async function hitEmit(actor, item, target, id, { hit = true } = {}) {
  const snapshot = { uuid: target.uuid, name: target.name, ac: 10, hit };
  const common = { attackId: id, actorUuid: actor.uuid, itemUuid: item.uuid, targets: [snapshot], targetUuids: [target.uuid] };
  await trigger.emitAk5eEvent("attack", { ...common, eventId: `attack:${id}` });
  if (hit) await trigger.emitAk5eEvent("hit", { ...common, eventId: `hit:${id}`, targetUuid: target.uuid });
}

async function shadowstrike(actor, id) {
  await vanguardUses.command(actor, "agentShadowstrike", { invisibleAtActionStart: true, confirmed: true }, id);
}

// Roll probe: counts constructions/evaluates so "never auto-roll" clauses are observable.
function installRollProbe() {
  const Original = globalThis.Roll;
  const calls = [];
  globalThis.Roll = class extends Original {
    constructor(formula, ...args) { calls.push({ formula, phase: "construct" }); super(formula, ...args); }
    async evaluate(...args) { calls.push({ formula: this.formula, phase: "evaluate" }); return super.evaluate(...args); }
  };
  return { calls, restore: () => { globalThis.Roll = Original; } };
}

// Force a deterministic roll total while recording every constructed formula (harness H).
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

const playerUser = () => ({ id: "acp-player", name: "Player", isGM: false, targets: new Set() });
const gmUser = () => ({ id: "acp-gm", name: "GM", isGM: true, targets: new Set() });

function persistedRulingCount(actor) { return Object.keys(rules.vanguardState(actor).rulings ?? {}).length; }

function findCard(useId) {
  return [...game.messages].find(message => message.flags?.ak5e?.vanguardUsesUse?.useId === useId);
}

/* ---------------- realistic DialogV2 harness (spec §3.4 H) ----------------
 * wait(): renders `render` hooks through a minimal element stub, parses content forms,
 * presses a scripted button and resolves `callback() ?? action` exactly like DialogV2 —
 * a nullish callback result resolves to the truthy action string, which consumers must
 * treat as Cancel (never as an object payload). */

function parseForm(html) {
  const elements = {};
  const attr = (text, name) => { const m = new RegExp(`${name}="([^"]*)"`).exec(text); return m ? m[1] : undefined; };
  const hasAttr = (text, name) => new RegExp(`\\b${name}(?:="[^"]*")?\\b`).test(text);
  const selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
  let match;
  const consumed = [];
  while ((match = selectRe.exec(html))) {
    consumed.push([match.index, match.index + match[0].length]);
    const name = attr(match[1], "name");
    if (!name) continue;
    const options = [];
    const optionRe = /<option\b([^>]*)>([^<]*)/gi;
    let optionMatch;
    while ((optionMatch = optionRe.exec(match[2]))) {
      const value = attr(optionMatch[1], "value") ?? optionMatch[2];
      options.push({ value, label: optionMatch[2], selected: hasAttr(optionMatch[1], "selected") });
    }
    elements[name] = { type: "select", name, options, value: (options.find(option => option.selected) ?? options[0])?.value ?? "", required: hasAttr(match[1], "required") };
  }
  const inputRe = /<input\b([^>]*)>/gi;
  while ((match = inputRe.exec(html))) {
    if (consumed.some(([start, end]) => match.index > start && match.index < end)) continue;
    const name = attr(match[1], "name");
    if (!name) continue;
    const type = attr(match[1], "type") ?? "text";
    const existing = elements[name];
    if (type === "checkbox") elements[name] = { type, name, checked: hasAttr(match[1], "checked"), value: attr(match[1], "value") ?? "on", required: hasAttr(match[1], "required") };
    else if (type === "radio") {
      const checked = hasAttr(match[1], "checked");
      if (!existing || existing.type !== "radio") elements[name] = { type: "radio", name, value: checked ? attr(match[1], "value") ?? "" : "", required: false };
      else if (checked) elements[name].value = attr(match[1], "value") ?? "";
    } else {
      elements[name] = { type, name, value: attr(match[1], "value") ?? "", required: hasAttr(match[1], "required"),
        min: attr(match[1], "min"), max: attr(match[1], "max"), step: attr(match[1], "step") };
    }
  }
  return {
    elements,
    reportValidity() {
      return Object.values(elements).every(el => {
        if (!el.required) return true;
        if (el.type === "checkbox") return el.checked === true;
        return el.value !== "" && el.value !== undefined && el.value !== null;
      });
    },
    querySelectorAll: () => []
  };
}

function makeElement(content) {
  const buttons = [];
  const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = buttonRe.exec(content))) {
    const attrs = match[1];
    const attr = name => { const m = new RegExp(`${name}="([^"]*)"`).exec(attrs); return m ? m[1] : undefined; };
    const dataset = {};
    if (attr("data-extension-index") !== undefined) dataset.extensionIndex = attr("data-extension-index");
    if (attr("data-action") !== undefined) dataset.action = attr("data-action");
    buttons.push({ label: match[2].replace(/<[^>]*>/g, ""), dataset, disabled: false, listeners: {},
      addEventListener(name, fn) { (this.listeners[name] ??= []).push(fn); },
      async click() { for (const fn of this.listeners.click ?? []) return await fn({ preventDefault() {}, stopPropagation() {} }, { currentTarget: this }); return null; } });
  }
  return {
    buttons,
    querySelectorAll(selector) {
      if (selector === "[data-extension-index]") return buttons.filter(button => button.dataset.extensionIndex !== undefined);
      if (selector === "[data-action]") return buttons.filter(button => button.dataset.action !== undefined);
      return [];
    }
  };
}

function dialogHarness() {
  const harness = {
    calls: [], queue: [], panelElement: null,
    play(entry) { harness.queue.push(entry); return harness; },
    byTitle(titleOrRegex) { return harness.calls.filter(call => titleOrRegex instanceof RegExp ? titleOrRegex.test(call.title) : String(call.title).includes(titleOrRegex)); },
    clickControl(labelOrRegex) {
      const button = (harness.panelElement?.buttons ?? []).find(entry => labelOrRegex instanceof RegExp ? labelOrRegex.test(entry.label) : entry.label.includes(labelOrRegex));
      assert.ok(button, `the Vanguard panel renders a control matching ${labelOrRegex}`);
      return button.click();
    }
  };
  const take = options => {
    const title = options.window?.title ?? "";
    const index = harness.queue.findIndex(entry => !entry.match || entry.match.test(title));
    return index >= 0 ? harness.queue.splice(index, 1)[0] : null;
  };
  const applyValues = (form, values) => {
    for (const [name, value] of Object.entries(values ?? {})) {
      const el = form.elements[name];
      if (!el) continue;
      if (typeof value === "boolean") el.checked = value;
      else el.value = String(value);
    }
  };
  const resolve = async (options, kind) => {
    const title = options.window?.title ?? "";
    const record = { kind, title, options, content: options.content ?? "" };
    harness.calls.push(record);
    const entry = take(options);
    if (kind === "confirm") return entry?.answer ?? true;
    if (kind === "prompt") {
      const form = parseForm(options.content ?? "");
      applyValues(form, entry?.values);
      const result = await options.ok?.callback?.({ preventDefault() {}, stopPropagation() {} }, { form, ...(options.ok ?? {}) });
      return result ?? null;
    }
    if (typeof options.render === "function") {
      const element = makeElement(options.content ?? "");
      harness.panelElement = element;
      record.element = element;
      options.render(null, { element });
    }
    const candidates = options.buttons ?? [];
    let button = null;
    if (entry?.action) button = candidates.find(candidate => candidate.action === entry.action) ?? null;
    if (!button && entry?.press) button = candidates.find(candidate => entry.press instanceof RegExp ? entry.press.test(candidate.label ?? "") : (candidate.label ?? "") === entry.press) ?? null;
    if (!button && entry?.approve) button = candidates.find(candidate => candidate.action !== "cancel" && !/cancel|close|no\b/i.test(candidate.label ?? "") && candidate.callback) ?? null;
    if (!button && entry?.default) button = candidates.find(candidate => candidate.default) ?? candidates[candidates.length - 1] ?? null;
    if (!button) return null;
    const form = parseForm(options.content ?? "");
    applyValues(form, entry?.values);
    const result = await button.callback?.({ preventDefault() {}, stopPropagation() {} }, { ...button, form });
    return result ?? button.action;
  };
  harness.stub = {
    wait: options => resolve(options, "wait"),
    confirm: options => resolve(options, "confirm"),
    prompt: options => resolve(options, "prompt")
  };
  return harness;
}

function mountDialogs(harness) {
  foundry.applications ??= {};
  foundry.applications.api ??= {};
  foundry.applications.api.DialogV2 = harness.stub;
}

/* ---------------- Foundry-shaped Scene/Token stubs (harness H) ---------------- */

function createTestScene(name = "Arena") {
  const id = globalThis.foundry.utils.randomID(8);
  const scene = {
    id, _id: id, uuid: `Scene.${id}`, documentName: "Scene", name, embedded: [], writes: [],
    flags: {}, ownership: { default: 3 }, isOwner: true, grid: { distance: 5, units: 5 }, active: true,
    async update(changes = {}) { this.writes.push(structuredClone(changes)); for (const [path, value] of Object.entries(changes)) globalThis.foundry.utils.setProperty(this, path, value); return this; },
    async createEmbeddedDocuments(type, entries = []) {
      return entries.map(entry => {
        const docId = entry._id ?? entry.id ?? globalThis.foundry.utils.randomID(8);
        const doc = { ...structuredClone(toPlain(entry)), _id: docId, id: docId, uuid: `${this.uuid}.${type}.${docId}`, documentName: type, parent: this,
          async update(changes = {}) { for (const [path, value] of Object.entries(changes)) globalThis.foundry.utils.setProperty(this, path, value); return this; },
          async delete() { this.parent.embedded = this.parent.embedded.filter(other => other !== this); return this; } };
        this.embedded.push(doc);
        globalThis._ak5eTestDocs?.set(doc.uuid, doc);
        return doc;
      });
    },
    async updateEmbeddedDocuments(type, updates = []) { return updates.map(update => this.embedded.find(doc => doc.id === (update._id ?? update.id)) ?? null).filter(Boolean); },
    async deleteEmbeddedDocuments(_type, ids = []) {
      const removed = [];
      for (const id of ids) { const index = this.embedded.findIndex(doc => doc.id === id || doc._id === id); if (index >= 0) removed.push(this.embedded.splice(index, 1)[0]); }
      return removed;
    }
  };
  globalThis._ak5eTestDocs?.set(scene.uuid, scene);
  game.scenes?.set?.(scene.id, scene);
  return scene;
}

const toPlain = value => JSON.parse(JSON.stringify(value ?? null));

function attachToken(actor, scene, { x = 10, y = 10 } = {}) {
  const tokenId = globalThis.foundry.utils.randomID(8);
  const token = {
    id: tokenId, _id: tokenId, uuid: `${scene.uuid}.Token.${tokenId}`, documentName: "Token", document: { _id: tokenId, hidden: false, flags: {} },
    actor, x, y, name: actor.name, isVisible: true, scene, writes: [], center: { x, y },
    async update(changes = {}) { this.writes.push(changes); for (const [path, value] of Object.entries(changes)) globalThis.foundry.utils.setProperty(this, path, value); return this; }
  };
  actor.getActiveTokens = () => [token];
  globalThis._ak5eTestDocs?.set(token.uuid, token);
  globalThis.canvas = { tokens: { placeables: [...(globalThis.canvas?.tokens?.placeables ?? []), token] } };
  return token;
}

function armSecondStrike(actor, target, id) {
  const thrown = weapon(actor, `Thrown ${id}`, { ranged: true, thrown: true });
  const melee = weapon(actor, `Melee ${id}`);
  return (async () => { await hitEmit(actor, thrown, target, `${id}-ranged`); await hitEmit(actor, melee, target, `${id}-melee`); })();
}

test.beforeEach(() => { setupFoundryGlobals(); ensureRelay("acp-frz"); });
test.afterEach(() => teardownFoundryGlobals());

/* ================================================================ A01 */

test("ACP-A01 panel, permissions and initialization purity", async t => {
  await t.test("the real Vanguard panel opens for an Agent and every descriptor uses a canonical ID", async () => {
    const { actor, controls } = registered(17);
    game.user = playerUser();
    for (const descriptor of controls) {
      assert.ok(String(descriptor.id ?? "").startsWith(`${BRANCH}:`), `descriptor ${descriptor.id} carries the canonical branch prefix (vanguard-sheet:220)`);
      assert.ok(["use", "dialog"].includes(descriptor.kind), `descriptor ${descriptor.id} is a named use or dialog control`);
    }
    const harness = dialogHarness();
    mountDialogs(harness);
    harness.play({ action: "close" });
    await vanguardSheetApi.open(actor);
    assert.ok(harness.byTitle(/Vanguard —/).length, "vanguardSheetApi.open renders the owner panel");
    const labels = harness.panelElement.buttons.map(button => button.label).join(" ");
    for (const feature of ["Strike from the Shadows", "Secret Agent: Expertise", "Secret Agent: Fade", "Surgical Strike", "Closing the Case", "Consummate Professional", "Smoke and Mirrors"]) {
      assert.ok(labels.toLowerCase().includes(feature.toLowerCase()), `${feature} is an actionable control in the real panel at level 17`);
    }
  });

  await t.test("Observer/non-owner clients get no owner controls and nothing is written", async () => {
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    const harness = dialogHarness();
    mountDialogs(harness);
    game.user = { id: "acp-observer", isGM: false, targets: new Set() };
    const observed = agent(17, { owner: false });
    await assert.rejects(() => vanguardSheetApi.open(observed), /owner/i);
    await flush();
    assert.deepEqual(observed.writes, [], "the observer panel attempt writes nothing");
    assert.equal(harness.calls.length, 0, "no owner panel is rendered for an observer");
  });

  await t.test("missing, unknown and prototype-path command inputs give controlled technical errors, not runtime faults", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const missing = await (async () => vanguardUses.command(undefined, "agentFade", { confirmed: true }, "acp-a01-missing"))().then(() => null, error => error);
    assert.ok(missing, "a command without an Actor refuses");
    assert.ok(!(missing instanceof TypeError) && !(missing instanceof ReferenceError),
      `missing Actor must fail as a controlled technical error, got ${missing?.name}: ${missing?.message}`);
    const civilian = createTestActor({ name: "Civilian" });
    const foreign = await vanguardUses.command(civilian, "agentFade", { confirmed: true }, "acp-a01-foreign").then(() => null, error => error);
    assert.ok(foreign && !(foreign instanceof TypeError), "a non-Vanguard Actor is a controlled refusal");
    for (const name of ["agentNoSuchCommand", "__proto__", "constructor"]) {
      const unknown = await vanguardUses.command(actor, name, { confirmed: true }, `acp-a01-${name.replace(/\W/g, "x")}`).then(() => null, error => error);
      assert.ok(unknown, `command "${name}" is refused`);
      assert.match(String(unknown.message), /unknown|command/i, `command "${name}" gives a controlled unknown-command error`);
      assert.equal(vanguardUses.receipt(actor, `acp-a01-${name.replace(/\W/g, "x")}`), null, `no receipt for command "${name}"`);
    }
    const badId = await vanguardUses.command(actor, "agentProfessional", { confirmed: true }, "bad id with spaces").then(() => null, error => error);
    assert.ok(badId && /operation id/i.test(String(badId.message)), "malformed operation IDs are a technical rejection");
  });

  await t.test("constructing descriptors and previewing write nothing, including on an uninitialized Actor", async () => {
    sheet.registerAgentVanguardExtension();
    const actor = agent(10);
    assert.equal(actor.flags.ak5e.agent, undefined, "precondition: this Agent has no persisted feature state yet");
    const context = extensions.vanguardExtensionContext(actor, { branchId: BRANCH, level: 10, purpose: "controls" });
    const controls = extensions.vanguardOwnerControls(context);
    assert.ok(controls.some(entry => /Fade/i.test(entry.label)), "Fade descriptor is enumerated");
    await flush();
    assert.deepEqual(actor.writes, [], "enumerating Agent descriptors performs no write — initialization is an explicit confirmed commit, never a render effect (spec 'Frozen interfaces and state')");
    const fade = controls.find(entry => /Fade/i.test(entry.label));
    vanguardUses.preview(actor, fade.command, { inDarkness: false });
    await flush();
    assert.deepEqual(actor.writes, [], "previewing a use on an uninitialized Actor writes nothing");
  });

  await t.test("Cancel/close of a panel control dialog writes nothing, including no lazy initialization", async () => {
    sheet.registerAgentVanguardExtension();
    const actor = agent(17);
    game.user = playerUser();
    const harness = dialogHarness();
    mountDialogs(harness);
    const before = structuredClone(actor.toObject());
    harness.play({ action: "close" });
    await vanguardSheetApi.open(actor);
    harness.play({ press: /cancel/i });
    const clicked = await harness.clickControl(/^Secret Agent: Fade$/);
    await flush();
    assert.equal(clicked ?? null, null, "the cancelled control resolves without a result");
    assert.deepEqual(structuredClone(actor.toObject()), before, "open + Cancel changed nothing on the Actor: no initialization, no state, no receipts");
    assert.equal(vanguardUses.uses(actor).length, 0, "Cancel creates no use receipt");
  });

  await t.test("rejected warnings and confirmed:false write nothing on an uninitialized Actor", async () => {
    sheet.registerAgentVanguardExtension();
    const actor = agent(1);
    game.user = playerUser();
    const before = structuredClone(actor.toObject());
    await assert.rejects(() => vanguardUses.command(actor, "agentExpertise", { skillId: "acr", confirmed: true }, "acp-a01-warned"), /proficient|warning|use anyway/i);
    await assert.rejects(() => vanguardUses.command(actor, "agentFade", { inDarkness: false, confirmed: false }, "acp-a01-unconfirmed"), /confirm|cancel/i);
    await flush();
    assert.equal(vanguardUses.receipt(actor, "acp-a01-warned"), null, "the rejected warning use records nothing");
    assert.equal(vanguardUses.receipt(actor, "acp-a01-unconfirmed"), null, "the unconfirmed command records nothing");
    assert.deepEqual(structuredClone(actor.toObject()), before, "a rejection before confirmation writes nothing at all — the command path must not initialize the Actor before rejecting (§3.1 G: Cancel/rejection writes nothing, including lazy initialization)");
  });
});

/* ================================================================ A02 */

test("ACP-A02 B-309 Consummate Professional Mechanism Kit", async t => {
  const kitChoices = level => ({ branch: BRANCH, martialDCAbility: "dex", saves: ["str"], skills: ["acr", "ath", "ste"],
    tool: "Messenger Kit", startingEquipment: { mode: "existing" },
    talents: {
      basic: "class-option-vanguard-talent-basic-alacrity",
      basicModule: "class-option-vanguard-talent-basic-alert",
      advanced: "class-option-vanguard-talent-advanced-alpha-strike",
      advancedModule: "class-option-vanguard-talent-advanced-ambush"
    },
    hp: Object.fromEntries(Array.from({ length: level }, (_, index) => [index + 1, { mode: "fixed" }])) });

  await t.test("grants system.tools.ak5emechanismkit from Vanguard level 13 and never the unregistered mechanism key", async () => {
    sheet.registerAgentVanguardExtension();
    const actor = agent(13);
    const plan = await progression.previewVanguardProgression(actor, kitChoices(13));
    const granted = plan.writes["system.tools.ak5emechanismkit"];
    assert.ok(granted && Number(granted.value) >= 1, "the registered ak5emechanismkit proficiency is granted at Vanguard 13 (C3:8281)");
    assert.equal(plan.writes["system.tools.mechanism"], undefined, "B-309: no system.tools.mechanism write");
    const stray = Object.keys(plan.writes).filter(key => /^system\.tools\.mechanism/.test(key) && key !== "system.tools.mechanism.ak5emechanismkit");
    assert.deepEqual(stray.filter(key => key === "system.tools.mechanism"), [], "no bare 'mechanism' tool key of any kind");
  });

  await t.test("Vanguard level 12 does not grant it", async () => {
    sheet.registerAgentVanguardExtension();
    const actor = agent(12);
    const plan = await progression.previewVanguardProgression(actor, kitChoices(12));
    const granted = plan.writes["system.tools.ak5emechanismkit"];
    assert.ok(!granted || Number(granted.value) < 1, "Consummate Professional is a Vanguard-13 benefit; level 12 grants nothing (C3:8278)");
    assert.equal(plan.writes["system.tools.mechanism"], undefined, "no unregistered key at level 12 either");
  });

  await t.test("apply and replay preserve the authored physical kit (identity, charges) and unrelated data", async () => {
    sheet.registerAgentVanguardExtension();
    const authoredKit = createTestItem({ name: "Mechanism Kit", type: "tool", system: { uses: { value: 3, max: 3 } },
      flags: { ak5e: { authoredByTable: true } } });
    const actor = agent(13, { extraItems: [authoredKit] });
    actor.system.skills.sle = { value: 1, ability: "dex", bonus: 5, custom: "authored-sleight" }; // not a nominated progression Skill
    const plan = await progression.previewVanguardProgression(actor, kitChoices(13));
    assert.equal(plan.pending.length, 0, "all required choices are supplied for the apply path");
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: plan.contextKey, choices: kitChoices(13) });
    const second = await progression.previewVanguardProgression(actor, kitChoices(13));
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: second.contextKey, choices: kitChoices(13) });
    const kits = [...actor.items.values()].filter(item => item.name === "Mechanism Kit");
    assert.equal(kits.length, 1, "replay never duplicates the authored kit or replaces it with a generated Item (spec §4: virtual access is a descriptor, not an Item)");
    assert.deepEqual(kits[0].system.uses, { value: 3, max: 3 }, "authored physical-kit charges are preserved (C4:564)");
    assert.equal(kits[0].flags.ak5e.authoredByTable, true, "authored identity flag survives progression");
    assert.deepEqual(actor.system.skills.sle, { value: 1, ability: "dex", bonus: 5, custom: "authored-sleight" }, "unrelated authored Skill fields are untouched by kit progression");
  });

  await t.test("the professional use adds no automatic crafting/use mechanics and spends nothing", async () => {
    const { actor, control } = registered(13);
    game.user = playerUser();
    const professional = control(/Consummate Professional/i);
    await vanguardUses.command(actor, professional.command, { confirmed: true }, "acp-a02-pro");
    const receipt = vanguardUses.receipt(actor, "acp-a02-pro");
    assert.ok(receipt, "the guidance use is receipted");
    assert.equal(receipt.status, "complete");
    assert.deepEqual(receipt.resources ?? [], [], "the use spends no charges or pool");
    assert.equal(actor.created.length, 0, "the use creates no kit Item or crafting document (no automatic kit-use/crafting mechanics, C3:8283 + spec Out list)");
    const text = `${String(receipt.summary ?? "")} ${(receipt.manualSteps ?? []).join(" ")}`.toLowerCase();
    assert.match(text, /mechanism kit/, "the use card states the Mechanism Kit proficiency/virtual access");
    assert.doesNotMatch(text, /automatically (crafted|made|used)/, "no automatic crafting/use mechanics are attached");
  });
});

/* ================================================================ A03 */

test("ACP-A03 B-309 Expertise override path", async t => {
  await t.test("Expertise in a proficient Skill applies normally with no warning", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const expertise = control(/Expertise/i);
    const preview = vanguardUses.preview(actor, expertise.command, { skillId: "ste" });
    assert.deepEqual(preview.warnings, [], "a proficient Skill raises no warning (C3:8254)");
    await vanguardUses.command(actor, expertise.command, { skillId: "ste", confirmed: true }, "acp-a03-ste");
    assert.equal(actor.system.skills.ste.value, 2, "Expertise applies to the proficient Skill");
  });

  await t.test("an unproficient Skill warns, applies only through Use anyway, prints the override and undoes with unrelated Skills intact", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    actor.system.skills.sle = { value: 1, ability: "dex", bonus: 5, custom: "authored-sleight" };
    actor.system.skills.acr = { value: 0, ability: "dex", bonus: 0, custom: "authored-acrobatics" };
    const expertise = control(/Expertise/i);
    const preview = vanguardUses.preview(actor, expertise.command, { skillId: "acr" });
    assert.ok(preview.warnings.some(warning => warning.id === "skill"), "the unproficient choice warns before confirmation (C3:8254; WORKFLOW §3.2 warn, never block)");
    const refusal = await vanguardUses.command(actor, expertise.command, { skillId: "acr", confirmed: true }, "acp-a03-plain").then(() => null, error => error);
    assert.ok(refusal, "without the override nothing is applied");
    assert.equal(refusal.name, "AK5eWarnings", "the refusal is the shared warning gate, not a hard block");
    assert.equal(actor.system.skills.acr.value, 0, "the un-overridden warning leaves the Skill unchanged");
    const harness = dialogHarness();
    mountDialogs(harness);
    harness.play({ approve: true });  // upfront confirm
    harness.play({ approve: true });  // "Use anyway" on the warning loop
    await confirmPlayUse("Secret Agent: Expertise", extra => vanguardUses.command(actor, expertise.command, { skillId: "acr", ...extra, confirmed: true }, "acp-a03-anyway"));
    assert.ok(vanguardUses.receipt(actor, "acp-a03-anyway"), "Use anyway applies the Expertise through the public dialog loop");
    assert.equal(actor.system.skills.acr.value, 2, "trust the table: the overridden warning applies");
    const receipt = vanguardUses.receipt(actor, "acp-a03-anyway");
    assert.ok(receipt.overridden?.length, "the receipt records the override");
    const card = findCard("acp-a03-anyway");
    assert.ok(card && /used anyway/i.test(String(card.content)), "the public card prints the override (§3.1: every override is printed on the public card)");
    await vanguardUses.command(actor, "undoUse", { useId: "acp-a03-anyway", confirmed: true }, "acp-a03-undo");
    assert.equal(actor.system.skills.acr.value, 0, "undo restores the overridden Skill exactly");
    assert.deepEqual(actor.system.skills.sle, { value: 1, ability: "dex", bonus: 5, custom: "authored-sleight" }, "unrelated Skill fields survive the undo");
  });

  await t.test("unknown, empty and inherited Skill IDs are technical errors, not interpolated update paths", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const expertise = control(/Expertise/i);
    for (const skillId of ["nonexistentSkill", "", "123"]) {
      const opId = `acp-a03-bad-${skillId || "empty"}`;
      const attempt = await vanguardUses.command(actor, expertise.command, { skillId, confirmed: true, overrides: ["skill"] }, opId).then(() => null, error => error);
      assert.ok(attempt, `Skill id "${skillId}" is refused as a technical error`);
      assert.ok(!(attempt instanceof TypeError) && !(attempt instanceof ReferenceError), `"${skillId}" fails in a controlled way, got ${attempt?.name}`);
      assert.equal(vanguardUses.receipt(actor, opId), null, `no receipt for invalid Skill id "${skillId}"`);
      assert.equal(actor.flags.ak5e.agent?.expertiseSkill, undefined, `no expertise choice is persisted for "${skillId}"`);
    }
    for (const skillId of ["constructor", "__proto__", "toString"]) {
      const opId = `acp-a03-proto-${skillId.replace(/\W/g, "x")}`;
      const error = await vanguardUses.command(actor, expertise.command, { skillId, confirmed: true, overrides: ["skill"] }, opId).then(() => null, caught => caught);
      assert.ok(error, `inherited key "${skillId}" must be a technical error, not an interpolated update path`);
      assert.ok(!(error instanceof TypeError) && !(error instanceof ReferenceError), `"${skillId}" fails with a controlled error, got ${error?.name}: ${error?.message}`);
      assert.equal(vanguardUses.receipt(actor, opId), null, `no receipt for prototype key "${skillId}"`);
      assert.equal(actor.flags.ak5e.agent?.expertiseSkill, undefined, `"${skillId}" never becomes the stored Expertise choice`);
      assert.equal(Object.hasOwn(actor.system.skills, "constructor"), false, "no inherited-key path was written into skills");
    }
  });
});

/* ================================================================ A04 */

test("ACP-A04 B-309 Agent Level ruling", async t => {
  const levelReading = () => {
    const entry = Object.entries(vanguardUses.readings()).find(([, reading]) => /agent level/i.test(String(reading?.label ?? "")));
    return entry ? { key: entry[0], reading: entry[1] } : null;
  };

  await t.test("without a GM ruling the Agent Level stays a public per-use reading", async () => {
    const { actor } = registered(14);
    game.user = playerUser();
    const found = levelReading();
    assert.ok(found, "an Agent Level reading is registered in the shared reading engine (C3:8265 leaves it undefined)");
    assert.ok(found.reading.options.length >= 2, "the undefined Agent Level offers public readings");
    assert.deepEqual(found.reading.options.map(option => option.value).sort(), ["character", "vanguard"], "the registered agentLevel values are exactly vanguard|character (spec Frozen interfaces)");
    const target = createTestActor({ name: "Ruling target" });
    await armSecondStrike(actor, target, "a04-read");
    const preview = vanguardUses.preview(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid });
    const shown = preview.readings.find(entry => entry.key === found.key);
    assert.equal(shown?.value, undefined, "no ruling value shows when none is recorded");
    assert.notEqual(shown?.source, "ruling", "no ruling source without a recorded ruling");
  });

  await t.test("only the GM can record the ruling; the registered ruling supersedes a conflicting submitted numeric value", async () => {
    const { actor } = registered(14);
    const found = levelReading();
    const value = found.reading.options[0].value;
    game.user = playerUser();
    await assert.rejects(() => uses.recordVanguardRuling(actor, found.key, value, "Table ruling: first reading applies."), /gm|game master/i);
    assert.equal(persistedRulingCount(actor), 0, "a player cannot persist a ruling");
    game.user = gmUser();
    await uses.recordVanguardRuling(actor, found.key, value, "Table ruling: first reading applies.");
    game.user = playerUser();
    const target = createTestActor({ name: "Superseded target" });
    await armSecondStrike(actor, target, "a04-rule");
    await vanguardUses.command(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid, confirmed: true, agentLevel: 20 }, "a04-ss-ruled");
    const receipt = vanguardUses.receipt(actor, "a04-ss-ruled");
    assert.equal(receipt.readingSource, "ruling", "the recorded GM ruling wins over the submitted numeric reading (DECISIONS:2385–2388)");
    const applied = agentStateOf(actor).surgical.secondStrike.lastApplied;
    assert.equal(applied.agentLevelDamage, 14, "the ruling (Vanguard level) applies; the conflicting submitted 20 is superseded");
    const preview = vanguardUses.preview(actor, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid });
    const shown = preview.readings.find(entry => entry.key === found.key);
    assert.equal(shown?.value, value, "the preview shows the recorded ruling as the reading in force");
    assert.equal(shown?.source, "ruling", "the preview marks the reading as a GM ruling");
  });

  await t.test("the panel suppresses the player-choice field once a ruling is recorded", async () => {
    const { actor, controls } = registered(14);
    const harness = dialogHarness();
    mountDialogs(harness);
    game.user = playerUser();
    const panelTarget = createTestActor({ name: "Panel target" });
    game.user.targets = new Set([{ actor: panelTarget, uuid: panelTarget.uuid, name: panelTarget.name, document: { hidden: false }, isVisible: true }]);
    const surgical = controls.find(entry => /Surgical Strike/i.test(entry.label));
    assert.ok(surgical, "the Surgical Strike control exists");
    await uses.recordVanguardRuling(actor, "agentLevel", "vanguard", "Table ruling: Vanguard class level.").then(() => null, () => null); // player must fail
    assert.equal(persistedRulingCount(actor), 0, "a player's attempt recorded nothing");
    game.user.isGM = true;
    await uses.recordVanguardRuling(actor, "agentLevel", "vanguard", "Table ruling: Vanguard class level.");
    game.user.isGM = false;
    harness.play({ press: /review use|use/i, values: { benefit: "secondStrike", targetUuid: panelTarget.uuid } });
    const prepared = await surgical.prepare({ actor, actorUuid: actor.uuid, operationId: "a04-sup" });
    const dialog = harness.byTitle(/Surgical Strike/).at(-1);
    assert.ok(dialog, "the Surgical Strike dialog renders through the sheet choice");
    assert.doesNotMatch(dialog.content, /name="agentLevel"/, "with a recorded ruling the numeric player-choice input is suppressed (spec: the registered GM ruling supersedes and suppresses player choice)");
    assert.match(dialog.content, /recorded gm ruling/i, "the dialog states that the recorded ruling applies automatically");
    assert.equal(prepared?.agentLevel, undefined, "the prepared data collects no player Agent Level while the ruling governs");
  });

  await t.test("openAgentLevelRuling exists as a GM-only sheet dialog descriptor recording via recordVanguardRuling", async () => {
    // Spec Frozen interfaces: `openAgentLevelRuling({actor})->Promise<record|null>` as a GM-only
    // dialog descriptor calling existing recordVanguardRuling(actor,'agentLevel',value,source).
    assert.equal(typeof sheet.openAgentLevelRuling, "function", "agent-sheet exports the GM-only openAgentLevelRuling dialog descriptor");
    const { actor } = registered(14);
    const harness = dialogHarness();
    mountDialogs(harness);
    game.user = playerUser();
    harness.play({ answer: true });
    harness.play({ approve: true, values: {} });
    const asPlayer = await sheet.openAgentLevelRuling({ actor }).then(value => value, error => error);
    assert.ok(asPlayer === null || asPlayer === undefined || asPlayer instanceof Error, "a player opening it records nothing / is refused");
    assert.equal(persistedRulingCount(actor), 0, "the player invocation persisted no ruling");
    game.user = gmUser();
    harness.play({ answer: true });
    harness.play({ approve: true, values: {} });
    const record = await sheet.openAgentLevelRuling({ actor });
    assert.ok(record, "the GM dialog records a ruling");
    assert.ok(rules.vanguardState(actor).rulings?.agentLevel, "the ruling is stored under the existing vanguard.rulings namespace (no new setting/authority)");
    game.user = playerUser();
  });

  await t.test("Closing the Case is unaffected by the Agent Level ruling and submitted numbers", async () => {
    const { actor, control } = registered(14);
    game.user = playerUser();
    const target = createTestActor({ name: "Case unaffected" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a04-case");
    await shadowstrike(actor, "a04-case-strike");
    await uses.recordVanguardRuling(actor, "agentLevel", "character", "GM ruling: total character level.").then(() => null, () => null); // player user → refused
    await vanguardUses.command(actor, "agentCase", { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, confirmed: true, agentLevel: 99 }, "a04-case-plain");
    assert.equal(vanguardUses.receipt(actor, "a04-case-plain").formula, "2d8", "one hit at Vanguard 14 is 2d8 regardless of submitted Agent Level or the ruling (C3:8275; R1)");
  });
});

/* ================================================================ A05 */

test("ACP-A05 Closing the Case qualification and scaling", async t => {
  async function caseRun(level, { hits = [], extraClass = false, detailsLevel, submitted } = {}) {
    const actor = agent(level, { details: detailsLevel ? { level: detailsLevel } : {} });
    if (extraClass) {
      const rogue = createTestItem({ name: "Rogue", type: "class", system: { levels: 7 }, flags: { ak5e: { chapterThreeId: "class-rogue" } } });
      actor.items.set(rogue.id, rogue);
    }
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    game.user = playerUser();
    const target = createTestActor({ name: "Case target" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    const bow = weapon(actor, "Longbow", { ranged: true });
    const melee = weapon(actor, "Shortsword");
    for (const [index, kind] of hits.entries()) {
      const item = kind === "thrown" ? thrown : kind === "melee" ? melee : bow;
      await hitEmit(actor, item, target, `a05-${kind}-${index}`);
    }
    await shadowstrike(actor, "a05-strike");
    const probe = installRollProbe();
    try {
      const data = { targetUuid: target.uuid, targetName: target.name, targetVisible: true, targetDistanceFeet: 25, ...(submitted ?? {}) };
      const unconfirmed = await vanguardUses.command(actor, "agentCase", { ...data, confirmed: false }, "a05-cancel").then(() => null, error => error);
      assert.ok(unconfirmed, "an unconfirmed Case command refuses");
      assert.equal(probe.calls.length, 0, "preview and cancel never roll (no auto dice, §3.1)");
      await vanguardUses.command(actor, "agentCase", { ...data, confirmed: true }, "a05-use");
      assert.equal(probe.calls.length, 0, "confirmation alone never rolls the dice");
      const receipt = vanguardUses.receipt(actor, "a05-use");
      assert.equal(receipt.status, "awaitingRoll", "the use waits for the owner's explicit Roll click");
      return { actor, target, thrown, melee, bow, receipt };
    } finally { probe.restore(); }
  }

  await t.test("1d8 per qualifying hit before Vanguard 14 — thrown hits and melee-weapon hits count, non-Thrown ranged does not", async () => {
    const { receipt } = await caseRun(13, { hits: ["thrown", "melee", "bow"] });
    assert.equal(receipt.formula, "2d8", "thrown + melee-weapon hits give 1d8 each at Vanguard 13; the non-Thrown ranged hit contributes nothing (C3:8270–8272)");
  });

  await t.test("2d8 per qualifying hit from actual Vanguard level 14, unaffected by submitted levels or context", async () => {
    const { receipt } = await caseRun(14, { hits: ["thrown", "melee"], submitted: { agentLevel: 20, vanguardLevel: 4, totalLevel: 1 } });
    assert.equal(receipt.formula, "4d8", "2 hits × 2d8 at Vanguard 14 (C3:8275)");
    const { receipt: multiclassed } = await caseRun(13, { hits: ["thrown", "thrown"], extraClass: true, detailsLevel: 20 });
    assert.equal(multiclassed.formula, "2d8", "other class levels and the submitted context never change Case scaling; only the actual Vanguard class level does (spec §3.2)");
  });

  await t.test("prerequisites are warnings, not blocks: missing Shadowstrike, unseen and beyond 30 feet warn; exactly 30 feet does not", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const attack = control(/Closing the Case/i);
    const target = createTestActor({ name: "Boundary target" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a05-bounds-hit");
    const setup = { targetUuid: target.uuid, targetName: target.name };
    const atBoundary = vanguardUses.preview(actor, attack.command, { ...setup, targetVisible: true, targetDistanceFeet: 30, shadowstrikeUsed: true });
    assert.deepEqual(atBoundary.warnings, [], "exactly 30 feet, visible, Shadowstrike used this Turn is not warned (C3:8270)");
    const beyond = vanguardUses.preview(actor, attack.command, { ...setup, targetVisible: false, targetDistanceFeet: 31, shadowstrikeUsed: true });
    assert.ok(beyond.warnings.some(warning => /range|30/i.test(warning.text)), "beyond 30 feet warns with Use anyway (§3.1/WORKFLOW §3.2)");
    assert.ok(beyond.warnings.some(warning => /visible|sight/i.test(warning.text)), "an unseen target warns, not blocks");
    const noStrike = vanguardUses.preview(actor, attack.command, { ...setup, targetVisible: true, targetDistanceFeet: 10 });
    assert.ok(noStrike.warnings.some(warning => /shadowstrike/i.test(warning.text)), "a Turn without Shadowstrike is warned (C3:8270)");
  });

  await t.test("hit derivation is per this Agent, this Turn, this target and ignores other Agents", async () => {
    const { actor, target, thrown } = await caseRun(10, { hits: ["thrown"] });
    assert.equal(vanguardUses.receipt(actor, "a05-use").formula, "1d8", "one qualifying hit is 1d8 at Vanguard 10");
    const other = createTestActor({ name: "Other target" });
    await hitEmit(actor, thrown, other, "a05-other-target");
    const otherAgent = agent(10);
    const foreignWeapon = weapon(otherAgent, "Their Knife", { ranged: true, thrown: true });
    await hitEmit(otherAgent, foreignWeapon, target, "a05-foreign-agent");
    const ownHits = structuredClone(agentStateOf(actor).hits);
    assert.deepEqual(ownHits.find(entry => entry.uuid === target.uuid), { uuid: target.uuid, count: 1 },
      "a foreign Agent's hit against the same target never adds to this Agent's qualifying count (events are attributed by actorUuid)");
    assert.equal(agentStateOf(otherAgent).hits.find(entry => entry.uuid === target.uuid)?.count, 1, "the foreign Agent tracks its own hit separately");
  });
});

/* ================================================================ A06 */

test("ACP-A06 Fade lifecycle", async t => {
  await t.test("PB uses per Long Rest; Darkness costs no use; overspend warns and clamps at zero", async () => {
    const { actor, control } = registered(5);
    actor.system.attributes.prof = 3;
    game.user = playerUser();
    game.combat = null; // own-action agency: no GM or combat-presence gate (WORKFLOW §3.2)
    const fade = control(/Secret Agent: Fade/i);
    for (let index = 1; index <= 3; index++) {
      await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, `a06-pb-${index}`);
    }
    assert.equal(agentStateOf(actor).fade.usesSpent, 3, "Fade offers exactly Proficiency Bonus uses (C3:8258)");
    const exhausted = vanguardUses.preview(actor, fade.command, { inDarkness: false });
    assert.ok(exhausted.warnings.length, "attempting beyond PB warns before confirmation");
    const overrides = exhausted.warnings.map(warning => warning.id).filter(Boolean);
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", overrides, confirmed: true }, "a06-over");
    assert.equal(agentStateOf(actor).fade.usesSpent, 3, "an overdraw attempt clamps; it cannot spend below zero or beyond PB");
    assert.equal(vanguardUses.receipt(actor, "a06-over").resources?.[0]?.after, 0, "the receipt records the resource clamped at zero with the exact previous balance (§3.1 shortfall rule)");
    await vanguardUses.command(actor, fade.command, { inDarkness: true, confirmed: true }, "a06-dark");
    assert.equal(agentStateOf(actor).fade.usesSpent, 3, "Fade in Darkness costs no use (C3:8258)");
    assert.equal(agentStateOf(actor).fade.active, true, "the Darkness use still grants Invisible");
    const costs = vanguardUses.preview(actor, fade.command, { inDarkness: true }).costs;
    assert.deepEqual(costs, [], "the Darkness preview shows a zero cost before confirmation");
  });

  await t.test("Fade grants Invisible until the end of the next Turn and unrelated turns do not end it", async () => {
    const { actor, control } = registered(5);
    game.user = playerUser();
    const other = createTestActor({ name: "Other turn" });
    game.combat = { started: true, round: 2, turn: 0, combatant: { actor: other } };
    const fade = control(/Secret Agent: Fade/i);
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-life");
    assert.equal(agentStateOf(actor).fade.active, true, "a confirmed Bonus-Action use grants Invisible (C3:8256)");
    const effect = [...actor.effects.values()].find(entry => entry.flags?.ak5e?.agentFadeUse === "a06-life");
    assert.ok(effect, "the grant is a source-attributed Active Effect carrying the Invisible condition");
    // (The base fixture's ActiveEffect factory does not carry `statuses`; the visible
    // Invisible condition is verified at the rendered checkpoint — recorded as a node gap.)
    assert.match(String(effect.name), /invisible/i, "the applied effect names the Invisible condition");
    await trigger.emitAk5eEvent("turnStart", { eventId: "a06-other-start", actorUuid: other.uuid });
    await trigger.emitAk5eEvent("turnEnd", { eventId: "a06-other-end", actorUuid: other.uuid });
    assert.equal(agentStateOf(actor).fade.active, true, "another Creature's turn does not end Fade");
    await trigger.emitAk5eEvent("turnStart", { eventId: "a06-next-start", actorUuid: actor.uuid });
    await trigger.emitAk5eEvent("turnEnd", { eventId: "a06-next-end", actorUuid: actor.uuid });
    assert.equal(agentStateOf(actor).fade.active, false, "Fade ends at the end of the Agent's next Turn (C3:8256)");
  });

  await t.test("an Attack Roll ends Fade early; a source-unattributed save event does not silently end it; End Fade is explicit, confirmed, idempotent and receipt-attributed", async () => {
    const { actor, control } = registered(5);
    game.user = playerUser();
    const fade = control(/Secret Agent: Fade/i);
    const endFade = control(/End Fade/i);
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-attack-end");
    await trigger.emitAk5eEvent("attack", { eventId: "a06-own-attack", attackId: "a06-own-attack", actorUuid: actor.uuid, targets: [], targetUuids: [] });
    assert.equal(agentStateOf(actor).fade.active, false, "Fade ends early when this Agent makes an Attack Roll (C3:8256)");
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-save-end");
    const saveTarget = createTestActor({ name: "Forced save" });
    await trigger.emitAk5eEvent("save", { eventId: "a06-save", actorUuid: saveTarget.uuid, ability: "dex" });
    assert.equal(agentStateOf(actor).fade.active, true, "the save adapter has no source attribution, so a save event alone must not silently end this Agent's Fade");
    await assert.rejects(() => vanguardUses.command(actor, endFade.command, { confirmed: false }, "a06-endfade-unconfirmed"), /confirm|cancel/i, "End Fade requires explicit confirmation like every first write (§3.1)");
    assert.equal(agentStateOf(actor).fade.active, true, "the unconfirmed End Fade changed nothing");
    await vanguardUses.command(actor, endFade.command, { confirmed: true }, "a06-endfade");
    assert.equal(agentStateOf(actor).fade.active, false, "the explicit confirmed End Fade ends Fade after a forced save");
    await vanguardUses.command(actor, endFade.command, { confirmed: true }, "a06-endfade-again");
    assert.ok(vanguardUses.receipt(actor, "a06-endfade-again"), "a repeated End Fade is idempotent and receipt-attributed rather than an error");
    assert.equal(agentStateOf(actor).fade.active, false, "the second End Fade leaves the state unchanged");
  });

  await t.test("only source-created Invisible effects end or restore; unrelated invisibility and later rest edits survive undo", async () => {
    const { actor, control } = registered(5);
    actor.system.attributes.prof = 3;
    game.user = playerUser();
    const fade = control(/Secret Agent: Fade/i);
    await actor.createEmbeddedDocuments("ActiveEffect", [{ name: "Natural Invisibility", statuses: ["invisible"], flags: {} }]);
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-undo");
    await trigger.emitAk5eEvent("attack", { eventId: "a06-undo-attack", attackId: "a06-undo-attack", actorUuid: actor.uuid, targets: [], targetUuids: [] });
    assert.ok([...actor.effects.values()].some(entry => entry.name === "Natural Invisibility"),
      "the auto-end path ends only the source-created Invisible (C3:8256 'ends early' is about Fade's own grant)");
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-undo2");
    const unrelated = await actor.createEmbeddedDocuments("ActiveEffect", [{ name: "Cloak of Shadows", statuses: ["invisible"], flags: { otherSource: true } }]);
    await vanguardUses.command(actor, "undoUse", { useId: "a06-undo2", confirmed: true }, "a06-undo2-undo");
    assert.ok([...actor.effects.values()].some(entry => entry.id === unrelated[0].id), "undo reverses only this Fade use's writes; later unrelated effects survive");
    const before = agentStateOf(actor).fade.usesSpent;
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-lr");
    assert.equal(agentStateOf(actor).fade.usesSpent, before + 1, "one more use consumed since rest");
    await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, { dh: 0, hp: 0 }, { type: "short" });
    assert.equal(agentStateOf(actor).fade.usesSpent, before + 1, "a Short Rest does not recover Fade uses (C3:8258: Long Rest only)");
    await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, { dh: 0, hp: 0 }, { type: "long" });
    assert.equal(agentStateOf(actor).fade.usesSpent, 0, "a Long Rest recovers all Fade uses");
    await vanguardUses.command(actor, "undoUse", { useId: "a06-lr", confirmed: true }, "a06-lr-undo");
    assert.equal(agentStateOf(actor).fade.usesSpent, 0, "undoing the pre-rest use does not manufacture a spent use after the later rest edit (unrelated later edits survive undo)");
  });

  await t.test("Fade never rolls a die automatically", async () => {
    const probe = installRollProbe();
    try {
      const { actor, control } = registered(5);
      game.user = playerUser();
      const fade = control(/Secret Agent: Fade/i);
      await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a06-nodie");
      await trigger.emitAk5eEvent("attack", { eventId: "a06-nodie-attack", attackId: "a06-nodie-attack", actorUuid: actor.uuid, targets: [], targetUuids: [] });
      assert.equal(probe.calls.length, 0, "no attack, damage, save or feature die is initiated by Fade (§3.1)");
    } finally { probe.restore(); }
  });
});

/* ================================================================ A07 */

test("ACP-A07 Shadowstrike + per-hit Tip of the Spear grants", async t => {
  // P-G dependent clauses are written against the §3.3 contract: the producer validator returns
  // `true | {ok, reason?, parentUseId?, ...}`, only whitelisted fields are copied by the shared
  // consumer, and the claim receipt must carry parentUseId naming the live Shadowstrike use.
  await t.test("Agent exports the frozen grant kind, sheet API and registers the validator (spec Frozen interfaces)", async () => {
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    assert.equal(features.AGENT_TIP_GRANT_KIND, "agent-shadowstrike", "agent-features exports AGENT_TIP_GRANT_KIND = 'agent-shadowstrike'");
    assert.equal(typeof sheet.openAgentShadowstrikeTip, "function", "agent-sheet exports openAgentShadowstrikeTip({actor, sourceEventId}) -> Promise<result|null>");
    assert.ok(extensions.vanguardTipGrantSourceKinds().includes("agent-shadowstrike"), "the Shadowstrike Tip grant source is registered with the shared claim-once registry");
    assert.equal(typeof extensions.getVanguardTipGrantSource("agent-shadowstrike"), "function", "a validator is registered for the kind");
  });

  await t.test("each qualifying hit during the Shadowstrike window persists a durable grant; hits before activation do not", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Grant target" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a07-pre-activation-hit");
    assert.equal(Object.keys(actor.flags.ak5e.agent?.shadowstrikeGrants ?? {}).length, 0, "a hit before any Shadowstrike use grants nothing (C3:8247: only while Invisible at Attack-Action start)");
    await shadowstrike(actor, "a07-strike");
    await hitEmit(actor, thrown, target, "a07-hit-one");
    await hitEmit(actor, thrown, target, "a07-hit-two");
    const grants = Object.values(actor.flags.ak5e.agent?.shadowstrikeGrants ?? {});
    assert.equal(grants.length, 2, "every qualifying hit creates its own durable grant record (spec: flags.ak5e.agent.shadowstrikeGrants.<opaque eventId>)");
    for (const [index, record] of grants.entries()) {
      for (const field of ["eventId", "attackId", "targetUuid", "shadowstrikeUseId", "turnKey", "status"]) {
        assert.ok(typeof record[field] === "string" && record[field].length > 0, `grant record ${index} persists a non-empty ${field}`);
      }
      assert.equal(record.shadowstrikeUseId, "a07-strike", "the grant names its Shadowstrike parent use for undo/descendant linking");
      assert.equal(record.targetUuid, target.uuid, "the grant records the hit target");
    }
    const strikeReceipt = vanguardUses.receipt(actor, "a07-strike");
    assert.equal(strikeReceipt.data.invisibleAtActionStart, true, "Shadowstrike persists the confirmed Invisible-at-Attack-Action-start snapshot with its use ID");
    const guidance = `${control(/Strike from the Shadows/i).hint ?? ""} ${String(strikeReceipt.summary ?? "")}`;
    assert.match(guidance, /additional attack/i, "the workflow visibly guides one additional Attack (C3:8248)");
    assert.match(guidance.toLowerCase(), /quicklaunch|thrown/, "Quicklaunch guidance names drawing a different Thrown weapon (C3:8245)");
    assert.equal(actor.created.length, 0, "Quicklaunch draws no gear and mints no resource — guidance only");
  });

  await t.test("the validator accepts only a live matching source hit and index 1, and emits the §3.3 parentUseId (P-G dependent)", async () => {
    assert.equal(typeof features.AGENT_TIP_GRANT_KIND, "string", "P-G dependent §3.3: producer emits the frozen kind before consumers freeze");
    const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
    assert.equal(typeof validator, "function", "P-G dependent: validator registered");
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Validator target" });
    const thrown = weapon(actor, "Thrown Knife A07V", { ranged: true, thrown: true });
    await shadowstrike(actor, "a07v-strike");
    await hitEmit(actor, thrown, target, "a07v-hit");
    const grant = Object.values(actor.flags.ak5e.agent.shadowstrikeGrants ?? {}).find(record => record.attackId === "a07v-hit");
    assert.ok(grant, "the hit's grant record exists to validate");
    const check = validator(actor, grant.eventId, 1);
    assert.notEqual(typeof check?.then, "function", "the validator answers synchronously (§3.3)");
    assert.equal(check === true ? true : check?.ok, true, "the live matching grant validates");
    assert.equal(check?.parentUseId, "a07v-strike", "P-G §3.3: the producer emits parentUseId naming the active same-actor Shadowstrike receipt");
    const wrongIndex = validator(actor, grant.eventId, 2);
    assert.ok(wrongIndex === true ? false : wrongIndex?.ok !== true, "only claim key (kind, eventId, index 1) exists — one Tip per hit (C3:8249)");
    const foreignEvent = validator(actor, "hit:not-this-agent", 1);
    assert.ok(foreignEvent === true ? false : foreignEvent?.ok !== true, "a fabricated sourceEventId cannot manufacture proof (§3.3: no caller-supplied data manufactures proof)");
    await trigger.emitAk5eEvent("turnStart", { eventId: "a07v-next-turn", actorUuid: actor.uuid });
    const afterWindow = validator(actor, grant.eventId, 1);
    assert.ok(afterWindow === true ? false : afterWindow?.ok !== true, "the grant expires outside its Attack-Action Turn (timing boundary)");
  });

  await t.test("owner-confirmed claims through the shared Tip path: one per hit, no second claim, Cancel writes nothing, no auto die", async () => {
    const kind = features.AGENT_TIP_GRANT_KIND;
    assert.equal(typeof kind, "string", "P-G dependent: the claim path needs the frozen grant kind");
    const { actor } = registered(10);
    game.user = playerUser();
    const ally = createTestActor({ name: "Allied rogue" });
    const scene = createTestScene("A07 Arena");
    const token = attachToken(ally, scene);
    const hostile = createTestActor({ name: "Grant victim" });
    const thrown = weapon(actor, "Thrown Knife A07C", { ranged: true, thrown: true });
    await shadowstrike(actor, "a07c-strike");
    await hitEmit(actor, thrown, hostile, "a07c-hit-a");
    await hitEmit(actor, thrown, hostile, "a07c-hit-b");
    const grants = Object.values(actor.flags.ak5e.agent.shadowstrikeGrants ?? {});
    assert.equal(grants.length, 2, "two hit grants are available to claim separately");
    const probe = installRollProbe();
    const harness = dialogHarness();
    mountDialogs(harness);
    const liveTips = () => vanguardUses.uses(actor).filter(entry => entry.command === "tipOfTheSpear" && entry.status !== "undone");
    try {
      harness.play({ match: /granted Tip/i, answer: true });
      harness.play({ match: /check before use|anyway/i, approve: true });
      const first = await useGrantedTip(actor, { uuid: token.actor.uuid, name: token.name }, "a07c-claim-1", { grantKind: kind, sourceEventId: grants[0].eventId, grantIndex: 1 });
      assert.ok(first, "the first hit's Tip claim completes with explicit owner confirmation (C3:8249 + C3:8007: no automatic use)");
      assert.equal(liveTips().length, 1, "exactly one live Tip after the first claim");
      harness.play({ match: /granted Tip/i, answer: true });
      harness.play({ match: /check before use|anyway/i, approve: true });
      await useGrantedTip(actor, { uuid: token.actor.uuid, name: token.name }, "a07c-claim-1-dup", { grantKind: kind, sourceEventId: grants[0].eventId, grantIndex: 1 });
      assert.equal(liveTips().length, 1, "claim-once: a duplicate claim of the same (kind, eventId, index) produces no second Tip (shared claim key)");
      harness.play({ match: /granted Tip/i, answer: false }); // explicit Cancel
      const cancelled = await useGrantedTip(actor, { uuid: token.actor.uuid, name: token.name }, "a07c-claim-2", { grantKind: kind, sourceEventId: grants[1].eventId, grantIndex: 1 });
      assert.equal(cancelled, null, "Cancel resolves null without a use (§3.1: Cancel writes nothing)");
      assert.equal(liveTips().length, 1, "Cancel wrote no Tip receipt; the second hit's grant remains claimable");
      assert.equal(probe.calls.length, 0, "no die rolls happen automatically during grant creation, claim or cancel — the Tip die stays an owner-clicked stage");
    } finally { probe.restore(); }
  });
});

/* ================================================================ A08 */

test("ACP-A08 Pay it Forward / Second Strike", async t => {
  await t.test("Pay it Forward is offered after a qualifying ranged-Thrown hit, once per Turn, half Speed, and never moves the token", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const scene = createTestScene("A08 Arena");
    const token = attachToken(actor, scene);
    const target = createTestActor({ name: "Pay target" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    const surgical = control(/Surgical Strike/i);
    const before = vanguardUses.preview(actor, surgical.command, { benefit: "payItForward", targetUuid: target.uuid });
    assert.ok(before.warnings.some(warning => /pay|qualifying|once/i.test(warning.text)), "without a qualifying hit Pay it Forward is warned, not hidden (§3.1)");
    await hitEmit(actor, thrown, target, "a08-pay-hit");
    await vanguardUses.command(actor, surgical.command, { benefit: "payItForward", targetUuid: target.uuid, confirmed: true }, "a08-pay-1");
    const state = agentStateOf(actor).surgical;
    assert.equal(state.payItForwardUsedThisTurn, true, "Pay it Forward is recorded once this Turn (C3:8263)");
    assert.equal(state.payItForward.movementAllowanceFeet, 15, "the guidance is up to half of this 30-foot Agent's Speed");
    assert.deepEqual(token.writes, [], "no module write moved the token — voluntary movement stays guided (spec §1 Out: auto-moving voluntary movement)");
    const repeat = vanguardUses.preview(actor, surgical.command, { benefit: "payItForward", targetUuid: target.uuid });
    assert.ok(repeat.warnings.some(warning => /once|already|turn/i.test(warning.text)), "a second use the same Turn is warned");
    const refused = await vanguardUses.command(actor, surgical.command, { benefit: "payItForward", targetUuid: target.uuid, confirmed: true }, "a08-pay-2").then(() => null, error => error);
    assert.ok(refused, "the second use requires its own explicit override");
  });

  await t.test("Second Strike arms only for the next Melee Attack this Turn against the same creature — including a melee spell attack (C3:8265)", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Second Strike target" });
    const other = createTestActor({ name: "Decoy" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a08-ss-throw");
    assert.equal(agentStateOf(actor).surgical.secondStrike.pendingTargetUuid, target.uuid, "the thrown hit arms the same-creature follow-up");
    const meleeDecoy = weapon(actor, "Sword at Decoy");
    await hitEmit(actor, meleeDecoy, other, "a08-ss-decoy");
    assert.equal(agentStateOf(actor).surgical.secondStrike.pendingTargetUuid, target.uuid, "a melee attack against another creature does not consume it (C3:8265: against that Creature)");
    // C3:8265 says "your next Melee Attack", deliberately not "Melee Weapon Attack" as C3:8272 does.
    const bolt = spellMelee(actor, "Fire Bolt");
    await hitEmit(actor, bolt, target, "a08-ss-spell");
    assert.equal(agentStateOf(actor).surgical.secondStrike.awaitingLevelChoice, true,
      "a melee spell attack against the armed creature must arm the damage stage too (generic Melee Attack per C3:8265 + spec inventory Second Strike row)");
  });

  await t.test("a miss of the next melee attack does not carry Second Strike indefinitely", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Miss target" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    const sword = weapon(actor, "Shortsword");
    await hitEmit(actor, thrown, target, "a08-miss-throw");
    await hitEmit(actor, sword, target, "a08-miss-swing", { hit: false });
    assert.notEqual(agentStateOf(actor).surgical.secondStrike.pendingTargetUuid, target.uuid,
      "a missed follow-up must not stay armed forever (C3:8265: the NEXT melee attack)")
    ;
  });

  await t.test("target/Turn evidence survives reload; the applied use keeps explicit manual instructions with no automatic damage", async () => {
    const probe = installRollProbe();
    try {
      const { actor } = registered(10);
      game.user = playerUser();
      const target = createTestActor({ name: "Reload target" });
      const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
      const sword = weapon(actor, "Shortsword");
      await hitEmit(actor, thrown, target, "a08-reload-throw");
      await hitEmit(actor, sword, target, "a08-reload-melee");
      const serialized = structuredClone(actor.toObject());
      const reloaded = createTestActor(serialized);
      features.registerAgentFeatureHooks();
      sheet.registerAgentVanguardExtension();
      features.trackAgentActor(reloaded);
      const state = agentStateOf(reloaded).surgical.secondStrike;
      assert.equal(state.pendingTargetUuid, target.uuid, "the armed target survives reload");
      assert.ok(state.awaitingLevelChoice || state.attackEventId, "the melee-attack evidence survives reload");
      await vanguardUses.command(reloaded, "agentSurgical", { benefit: "secondStrike", targetUuid: target.uuid, confirmed: true, agentLevel: 7 }, "a08-reload-apply");
      const receipt = vanguardUses.receipt(reloaded, "a08-reload-apply");
      assert.ok(receipt, "the reloaded Actor can complete the armed use from persisted evidence");
      assert.match(String(receipt.summary), /manual/i, "Second Strike damage is stated as an explicit manual instruction (spec Out: no automatic damage for Second Strike)");
      assert.equal(agentStateOf(reloaded).surgical.secondStrike.lastApplied.agentLevelDamage, 7, "the per-use numeric reading applies across reload");
      assert.equal(probe.calls.length, 0, "no automatic damage die is rolled");
    } finally { probe.restore(); }
  });
});

/* ================================================================ A09 */

// Foundry-shaped native damage target: typed entries, temp-HP-first, native di/dr/dv, and the
// dnd5e.preApplyDamage hook with the SAME options object the module passed — native bridge
// fixtures must assert actual damage options/HP, not merely custom flags (§3.4 A).
function nativeTarget(name, { hp, temp = 0, dr = [], di = [], dv = [], ak5eDR } = {}) {
  const target = createTestActor({ name, hp: { value: hp, max: hp, temp },
    system: { traits: { dr: { value: new Set(dr) }, di: { value: new Set(di) }, dv: { value: new Set(dv) } } } });
  target.statuses = new Set();
  if (ak5eDR) {
    const armor = createTestItem({ name: "DR Armor", type: "heavy", system: { equipped: true },
      flags: { ak5e: { tableData: { "damage reduction": ak5eDR } } } }, target);
    target.items.set(armor.id, armor);
  }
  target.applyDamage = async function applyDamage(entries, options = {}) {
    const traits = this.system.traits ?? {};
    const has = (collection, key) => Boolean(collection?.value?.has?.(key) || collection?.value?.includes?.(key));
    let total = 0;
    const appliedParts = [];
    for (const entry of entries) {
      assert.ok(entry && typeof entry.value === "number" && typeof entry.type === "string", "the module supplies typed {value,type} damage entries");
      assert.ok(options?.ignore !== true, "the module never sends ignore:true (spec §3.2; C3:8355 is Deathblow-only and not this feature)");
      let value = entry.value;
      if (has(traits.di, entry.type) || has(traits.di, "ALL")) { appliedParts.push({ type: entry.type, value: 0, immune: true }); continue; }
      if (has(traits.dr, entry.type) && options?.ignore?.resistance !== true) value = Math.floor(value / 2);
      if (has(traits.dv, entry.type)) value *= 2;
      total += value;
      appliedParts.push({ type: entry.type, value });
    }
    const current = this.system.attributes.hp;
    const temp0 = Number(current.temp) || 0;
    const absorbed = Math.min(temp0, total);
    const updates = { "system.attributes.hp.temp": temp0 - absorbed, "system.attributes.hp.value": Math.max(0, (Number(current.value) || 0) - (total - absorbed)) };
    globalThis.Hooks.call("dnd5e.preApplyDamage", this, total, updates, options);
    await this.update(updates);
    return { total, appliedParts };
  };
  return target;
}

async function caseAgainst(actor, control, target, useId, { distance = 10, visible = true, overrides = [] } = {}) {
  await shadowstrike(actor, `${useId}-strike`);
  await vanguardUses.command(actor, control.command, { targetUuid: target.uuid, targetName: target.name,
    targetVisible: visible, targetDistanceFeet: distance, confirmed: true, overrides }, useId);
}

test("ACP-A09 Case damage roll, defense pipeline and apply", async t => {
  await t.test("the roll waits for the owner, persists its result before target apply, and applies once", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const target = nativeTarget("Rolled target", { hp: 40 });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a09-hit");
    await caseAgainst(actor, control(/Closing the Case/i), target, "a09-case");
    assert.equal(target.system.attributes.hp.value, 40, "confirmation alone applies no damage");
    const { formulas } = await withRollTotal(9, () => vanguardUses.command(actor, "useRoll", { useId: "a09-case" }, "a09-roll"));
    assert.ok(formulas.includes("1d8"), `the owner-clicked roll uses the derived formula (constructed: ${JSON.stringify(formulas)})`);
    const receipt = vanguardUses.receipt(actor, "a09-case");
    assert.equal(receipt.roll, 9, "the result is persisted on the receipt before the target change is described");
    assert.ok(receipt.serializedRoll, "the roll remains reconstructable from the persisted record");
    assert.equal(target.system.attributes.hp.value, 31, "one Piercing application of the persisted result");
    const replay = await vanguardUses.command(actor, "useRoll", { useId: "a09-case" }, "a09-roll-again").then(() => "ok", error => error);
    void replay;
    assert.equal(target.system.attributes.hp.value, 31, "replaying the roll command cannot damage twice");
  });

  await t.test("AK5e DR applies before native resistance/vulnerability/immunity and DR never reduces below 1 (C1:207–209)", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const attack = control(/Closing the Case/i);
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    const resistant = nativeTarget("Resistant", { hp: 40, temp: 2, dr: ["piercing"], ak5eDR: "3 (Piercing)" });
    await hitEmit(actor, thrown, resistant, "a09-dr-hit");
    await caseAgainst(actor, attack, resistant, "a09-dr");
    await withRollTotal(10, () => vanguardUses.command(actor, "useRoll", { useId: "a09-dr" }, "a09-dr-roll"));
    // 10 − DR 3 = 7 → resistance floor(7/2) = 3 → temp 2 absorbed → 1 HP.
    assert.equal(resistant.system.attributes.hp.temp, 0, "temporary HP absorbs first");
    assert.equal(resistant.system.attributes.hp.value, 39, "DR before resistance, subtracted exactly once (C1:208)");
    const immune = nativeTarget("Immune", { hp: 40, di: ["piercing"], ak5eDR: "3 (Piercing)" });
    await hitEmit(actor, thrown, immune, "a09-di-hit");
    await caseAgainst(actor, attack, immune, "a09-di");
    await withRollTotal(10, () => vanguardUses.command(actor, "useRoll", { useId: "a09-di" }, "a09-di-roll"));
    assert.equal(immune.system.attributes.hp.value, 40, "immunity fully prevents the damage; DR does not override immunity");
    const heavyDR = nativeTarget("Wall", { hp: 40, ak5eDR: "25 (Piercing)" });
    await hitEmit(actor, thrown, heavyDR, "a09-min-hit");
    await caseAgainst(actor, attack, heavyDR, "a09-min");
    await withRollTotal(8, () => vanguardUses.command(actor, "useRoll", { useId: "a09-min" }, "a09-min-roll"));
    assert.equal(heavyDR.system.attributes.hp.value, 39, "DR cannot reduce damage taken below 1 (C1:209)");
    const vulnerable = nativeTarget("Vulnerable", { hp: 40, dv: ["piercing"] });
    await hitEmit(actor, thrown, vulnerable, "a09-dv-hit");
    await caseAgainst(actor, attack, vulnerable, "a09-dv");
    await withRollTotal(8, () => vanguardUses.command(actor, "useRoll", { useId: "a09-dv" }, "a09-dv-roll"));
    assert.equal(vulnerable.system.attributes.hp.value, 24, "vulnerability doubles after DR (8 → 16)");
  });

  await t.test("an unowned target applies once through the elected-GM relay", async () => {
    const { actor, control } = registered(10);
    const gm = game.users.activeGM;
    const player = playerUser();
    game.users = new Map([[gm.id, gm], [player.id, player]]);
    game.users.activeGM = gm;
    game.user = player;
    const target = createTestActor({ name: "NPC under GM", owner: false, hp: { value: 20, max: 20, temp: 3 } });
    target.ownership = { default: 0, [gm.id]: 3 };
    globalThis.fromUuidSync = uuid => (uuid === actor.uuid ? actor : uuid === target.uuid ? target : globalThis._ak5eTestDocs?.get(uuid) ?? null);
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a09-relay-hit");
    await caseAgainst(actor, control(/Closing the Case/i), target, "a09-relay");
    const requests = new Set();
    const nextRequest = async () => {
      for (let attempt = 0; attempt < 2000; attempt++) {
        const found = game.messages.find(message => Object.keys(message.flags?.ak5e ?? {}).some(key => /RelayRequest/.test(key)) && !requests.has(message));
        if (found) { requests.add(found); return found; }
        await flush();
      }
      assert.fail("the validated target change produced no GM relay request");
    };
    const gmHandle = async request => {
      game.user = gm; target.isOwner = true;
      try { await vanguardUses.handleRelay(request, {}, player.id); }
      finally { target.isOwner = false; game.user = player; }
      globalThis.Hooks.call("updateChatMessage", request);
    };
    const Original = globalThis.Roll;
    globalThis.Roll = class extends Original { async evaluate(...args) { const value = await super.evaluate(...args); value.total = 7; return value; } };
    try {
      const rolling = vanguardUses.command(actor, "useRoll", { useId: "a09-relay" }, "a09-relay-roll").then(value => ({ value }), error => ({ error }));
      const request = await nextRequest();
      assert.equal(target.system.attributes.hp.value, 20, "the player client never writes the unowned target directly");
      await gmHandle(request);
      const outcome = await rolling;
      assert.ok(outcome.value, `the relayed roll completes: ${outcome.error?.message ?? ""}`);
      assert.equal(target.system.attributes.hp.temp, 0, "the relayed application consumes temp HP first");
      assert.equal(target.system.attributes.hp.value, 16, "the relay applied the rolled damage exactly once");
    } finally { globalThis.Roll = Original; game.user = gm; }
  });

  await t.test("revert validators rederive the recorded change — a tampered receipt cannot change another document", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const target = nativeTarget("Real target", { hp: 30 });
    const victim = agent(10); // unrelated Agent-owned document to be forged as the revert target
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a09-forge-hit");
    const realUse = "a09-forge-real";
    await caseAgainst(actor, control(/Closing the Case/i), target, realUse);
    await withRollTotal(6, () => vanguardUses.command(actor, "useRoll", { useId: realUse }, "a09-forge-roll"));
    assert.equal(target.system.attributes.hp.value, 24, "the real damage applied once (6 Piercing)");
    await victim.createEmbeddedDocuments("ActiveEffect", [{ name: "Fade: Invisible", statuses: ["invisible"], flags: { ak5e: { agentFadeUse: "victim-own-fade" } } }]);
    // The receipt lives in an owner-writable flag: forge its applied target entry to a different
    // document and kind (§3.2: a revert must rederive target/formula/result/provenance, not trust it).
    const state = structuredClone(vanguardUses.state(actor));
    const receipt = state.undo.find(entry => entry.id === realUse);
    receipt.targetUuid = victim.uuid;
    receipt.targets = [{ uuid: victim.uuid, name: victim.name, kind: "agentEndFadeEffect", ready: true, applied: true, attempted: true }];
    await actor.update({ "flags.ak5e.vanguardUses": state });
    const effectsBefore = [...victim.effects.values()].map(entry => entry.id);
    const flagsBefore = structuredClone(victim.flags.ak5e?.agentEndedFade ?? {});
    const error = await vanguardUses.command(actor, "undoUse", { useId: realUse, confirmed: true }, "a09-forge-undo").then(() => null, caught => caught);
    await flush();
    assert.ok(error, "a revert whose target/kind/provenance does not rederive from the recorded use must be refused, not executed (validateRevert, spec §3.2)");
    assert.deepEqual([...victim.effects.values()].map(entry => entry.id), effectsBefore, "the tampered revert removed no effects from another document");
    assert.deepEqual(structuredClone(victim.flags.ak5e?.agentEndedFade ?? {}), flagsBefore, "no flag of the unrelated Actor was written by the tampered revert");
  });
});

/* ================================================================ A10 */

test("ACP-A10 Smoke and Mirrors", async t => {
  await t.test("the control offers during-own-Turn (no action) versus Reaction with public kill/timing/centering readings and spends one use per Short Rest", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const smoke = control(/Smoke and Mirrors/i);
    const setup = await smoke.prepare({ actor, purpose: "controls", operationId: "a10-snapshot" });
    const text = JSON.stringify(setup).toLowerCase();
    assert.match(text, /during your turn|no action/, "the no-action during-Turn option is public (C3:8288)");
    assert.match(text, /reaction/, "the Reaction option is public");
    assert.match(text, /10/, "the 10-foot radius is stated");
    assert.match(text, /short rest/, "once per Short Rest is stated");
    assert.match(text, /0 hp|0 hit points|reduce/, "the kill exemption reading is public (unresolved timings stay public per §3.1)");
    assert.match(text, /cent(er|re)d|self/, "the centering on self is stated");
    await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "a10-first");
    assert.equal(agentStateOf(actor).smoke.usesSpent, 1, "an ordinary use spends the Short Rest use");
    await assert.rejects(() => vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "a10-second"), /rest|use|spent|warning/i, "a second ordinary use before Short Rest is refused");
  });

  await t.test("confirmation precedes every write: an unconfirmed command spends no use, takes no Reaction and changes no area", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const scene = createTestScene("A10 Arena");
    attachToken(actor, scene);
    const smoke = control(/Smoke and Mirrors/i);
    const before = structuredClone(actor.toObject());
    await assert.rejects(() => vanguardUses.command(actor, smoke.command, { timing: "reaction", confirmed: false }, "a10-unconfirmed"), /confirm|cancel/i);
    await flush();
    assert.deepEqual(structuredClone(actor.toObject()), before, "the unconfirmed Smoke command wrote nothing");
    assert.equal(scene.embedded.length, 0, "no area/template exists before confirmation");
  });

  await t.test("a confirmed use creates the native 10-foot Darkness sphere from the control (or an explicit pending-placement child), not chat text alone", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const scene = createTestScene("A10 Native Arena");
    const token = attachToken(actor, scene);
    const smoke = control(/Smoke and Mirrors/i);
    await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "a10-sphere");
    const receipt = vanguardUses.receipt(actor, "a10-sphere");
    const areaEntry = (receipt.targets ?? []).find(entry => entry.kind === "agentSmokeArea");
    const template = scene.embedded.find(doc => String(doc.flags?.ak5e?.agentSmokeArea?.useId ?? doc.flags?.ak5e?.agentSmokeArea ?? "").includes("a10-sphere"));
    assert.ok(areaEntry || template,
      "a confirmed Smoke use either creates the native scene-area document through the bounded agentSmokeArea target kind (documentName 'Scene', spec Frozen interfaces) or records an explicit awaiting-placement child — 'place manually' chat guidance alone is stale under A10 (see DECISIONS:2633–2636 AoE indicator precedent)");
    if (template) {
      assert.equal(Number(template.radius ?? template.system?.radius), 10, "the native sphere has the source radius of 10 feet (C3:8288)");
      assert.equal(template.t, "r", "Foundry's native circle template is used");
      assert.equal(template.flags?.ak5e?.agentSmokeArea?.sourceActorUuid, actor.uuid, "the template is tagged with its source Actor for attribution-safe undo");
      assert.equal(template.flags?.ak5e?.agentSmokeArea?.sourceTokenUuid, token.uuid, "the template names the source token");
    } else {
      assert.match(JSON.stringify(areaEntry).toLowerCase(), /await|placement|pending/, "the deferred branch records awaiting-placement instead of inventing a location (spec: missing token/scene warns and records awaiting-placement)");
    }
    const state = agentStateOf(actor).smoke.active;
    assert.equal(state.radiusFeet, 10, "the tracked state agrees with the sphere radius");
    assert.equal(state.selfCanSee, true, "the Agent can see through their own Darkness (C3:8288 own-vision guidance)");
    assert.equal(state.expiry, "startOfNextTurn", "the sphere lasts until the beginning of the Agent's next Turn (C3:8288)");
    await trigger.emitAk5eEvent("turnStart", { eventId: "a10-next-turn", actorUuid: actor.uuid });
    assert.equal(agentStateOf(actor).smoke.active, null, "the sphere expires at the beginning of the Agent's next Turn");
  });

  await t.test("the zero-HP exemption is source-attributed; no die, attack or save starts automatically", async () => {
    const probe = installRollProbe();
    try {
      const { actor, control } = registered(17);
      game.user = playerUser();
      const smoke = control(/Smoke and Mirrors/i);
      await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "a10-kill-spent");
      assert.equal(agentStateOf(actor).smoke.usesSpent, 1, "the ordinary use spent the SR use");
      const unrelatedVictim = createTestActor({ name: "Killed by someone else" });
      const other = createTestActor({ name: "Other killer" });
      await trigger.emitAk5eEvent("kill", { eventId: "a10-foreign-kill", actorUuid: unrelatedVictim.uuid, sourceActorUuid: other.uuid });
      assert.equal(agentStateOf(actor).smoke.freeKillUseAvailable, false, "another Actor's kill grants nothing to this Agent (C3:8288: you reduce)");
      const victim = createTestActor({ name: "Agent victim" });
      await trigger.emitAk5eEvent("kill", { eventId: "a10-own-kill", actorUuid: victim.uuid, sourceActorUuid: actor.uuid });
      assert.equal(agentStateOf(actor).smoke.freeKillUseAvailable, true, "only a kill attributed to this Agent exempts the use");
      await vanguardUses.command(actor, smoke.command, { timing: "turn", confirmed: true }, "a10-free");
      assert.equal(agentStateOf(actor).smoke.usesSpent, 1, "the exempted use spends no Short Rest use");
      assert.equal(probe.calls.length, 0, "Smoke never starts a die, attack or save (§3.1)");
    } finally { probe.restore(); }
  });
});

/* ================================================================ A11 */

test("ACP-A11 encounter-window undo, descendants and locking", async t => {
  await t.test("Case kill revocation reverses the dependent free Smoke use (and its area descendant) and withdraws the exemption", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const scene = createTestScene("A11 Arena");
    attachToken(actor, scene);
    const victim = nativeTarget("Case victim", { hp: 3 });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, victim, "a11-kill-hit");
    await caseAgainst(actor, control(/Closing the Case/i), victim, "a11-kill-case");
    await withRollTotal(9, () => vanguardUses.command(actor, "useRoll", { useId: "a11-kill-case" }, "a11-kill-roll"));
    assert.ok(victim.system.attributes.hp.value <= 0, "the Case reduced the creature to 0 HP");
    assert.equal(agentStateOf(actor).smoke.freeKillUseAvailable, true, "the source-attributed kill offers the exemption");
    await vanguardUses.command(actor, control(/Smoke and Mirrors/i).command, { timing: "turn", confirmed: true }, "a11-free-smoke");
    const smokeReceipt = vanguardUses.receipt(actor, "a11-free-smoke");
    assert.equal(agentStateOf(actor).smoke.usesSpent, 0, "the kill-exempt Smoke spent no use");
    assert.equal(smokeReceipt.parentUseId, "a11-kill-case", "the free Smoke use links its parent Case kill receipt (receipt child links: parentUseId)");
    const areaArtifact = smokeReceipt.targets?.find(entry => entry.kind === "agentSmokeArea") ?? scene.embedded.find(doc => String(doc.flags?.ak5e?.agentSmokeArea?.useId ?? "").includes("a11-free-smoke"));
    assert.ok(areaArtifact, "spec Frozen interfaces: the free Smoke use owns a recoverable area descendant (agentSmokeArea entry or tagged template) that the parent undo reverses — no area coverage exists yet");
    await vanguardUses.command(actor, "undoUse", { useId: "a11-kill-case", confirmed: true }, "a11-kill-undo");
    assert.equal(vanguardUses.receipt(actor, "a11-free-smoke").status, "undone", "revoking the Case kill also reverses the dependent free Smoke use (G: descendant undo in the encounter window)");
    assert.equal(agentStateOf(actor).smoke.active, null, "the revoked Smoke cleared its tracked sphere");
    assert.equal(agentStateOf(actor).smoke.freeKillUseAvailable, false, "the kill exemption is withdrawn with its credit");
    assert.ok(victim.system.attributes.hp.value > 0, "the target's HP is restored by the revocation");
  });

  await t.test("Shadowstrike undo reverses its claimed Tip child through the P-G link (P-G dependent)", async () => {
    // Written against the §3.3 contract: the shared consumer copies the producer's parentUseId into
    // the Tip receipt before target commit, so undoing the Shadowstrike use must undo the Tip child.
    // Until STP03/P-G lands this cannot pass — kept strict per the brief (report, never weaken).
    const kind = features.AGENT_TIP_GRANT_KIND;
    assert.equal(typeof kind, "string", "P-G dependent: requires the frozen Agent grant kind and the merged STP03 consumer (§3.3)");
    const { actor } = registered(10);
    game.user = playerUser();
    const ally = createTestActor({ name: "Tip recipient" });
    const scene = createTestScene("A11 Tip Arena");
    const token = attachToken(ally, scene);
    const hostile = createTestActor({ name: "Shadowstrike victim" });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await shadowstrike(actor, "a11-strike");
    await hitEmit(actor, thrown, hostile, "a11-tip-hit");
    const grant = Object.values(actor.flags.ak5e.agent.shadowstrikeGrants ?? {})[0];
    assert.ok(grant, "P-G dependent: the per-hit grant exists");
    const harness = dialogHarness();
    mountDialogs(harness);
    harness.play({ match: /granted Tip/i, answer: true });
    harness.play({ match: /check before use|anyway/i, approve: true });
    await useGrantedTip(actor, { uuid: token.actor.uuid, name: token.name }, "a11-tip-claim", { grantKind: kind, sourceEventId: grant.eventId, grantIndex: 1 });
    const tip = vanguardUses.uses(actor).find(entry => entry.command === "tipOfTheSpear" && entry.status !== "undone");
    assert.ok(tip, "the Tip claim is recorded");
    assert.equal(vanguardUses.receipt(actor, tip.id).parentUseId, "a11-strike", "P-G §3.3: the consumer copied the producer's parentUseId into the Tip receipt before target commit");
    await vanguardUses.command(actor, "undoUse", { useId: "a11-strike", confirmed: true }, "a11-strike-undo");
    assert.equal(vanguardUses.receipt(actor, tip.id).status, "undone", "undoing Shadowstrike reverses its Tip descendant inside the encounter window");
  });

  await t.test("undo previews exact/conflicting state and preserves later unrelated HP, tempHP and effect edits", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Undo reconciliation", hp: { value: 20, max: 20, temp: 3 } });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a11-recon-hit");
    await caseAgainst(actor, control(/Closing the Case/i), target, "a11-recon");
    await withRollTotal(8, () => vanguardUses.command(actor, "useRoll", { useId: "a11-recon" }, "a11-recon-roll"));
    assert.equal(target.system.attributes.hp.temp, 0, "the Case consumed the temp pool");
    assert.equal(target.system.attributes.hp.value, 15, "8 damage: 3 temp then 5 HP");
    await target.update({ "system.attributes.hp.temp": 6 }); // later unrelated replacement pool
    await actor.createEmbeddedDocuments("ActiveEffect", [{ name: "Later boon", flags: { unrelated: true } }]);
    const preview = vanguardUses.previewUndo(actor, "a11-recon");
    assert.match(preview.lines.join(" "), /temporary hp|reconcil|keep|restore/i, "the undo preview discloses the tempHP conflict and its choices (G: conflict preview)");
    await assert.rejects(() => vanguardUses.command(actor, "undoUse", { useId: "a11-recon", confirmed: true }, "a11-recon-undo"), /reconcil|choose|retry|temporary hp/i,
      "undo refuses while the pool was replaced later, without a reconciliation choice — it never synthesizes old temporary HP silently");
    assert.equal(target.system.attributes.hp.temp, 6, "the refused undo left the replacement pool exactly intact");
    await vanguardUses.command(actor, "undoUse", { useId: "a11-recon", confirmed: true, temporaryHpReconciliation: { [target.uuid]: { mode: "preserve" } } }, "a11-recon-undo2");
    assert.equal(target.system.attributes.hp.value, 20, "the recorded HP loss is restored with the explicit preserve reading");
    assert.equal(target.system.attributes.hp.temp, 6, "the later replacement pool survives the undo untouched");
    assert.ok([...actor.effects.values()].some(entry => entry.name === "Later boon"), "unrelated later effects survive");
  });

  await t.test("rolled dice remain immutable records after undo; locked old receipts stay visible at the encounter boundary", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const target = nativeTarget("Immutable roll", { hp: 40 });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a11-imm-hit");
    await caseAgainst(actor, control(/Closing the Case/i), target, "a11-imm");
    await withRollTotal(7, () => vanguardUses.command(actor, "useRoll", { useId: "a11-imm" }, "a11-imm-roll"));
    await vanguardUses.command(actor, "undoUse", { useId: "a11-imm", confirmed: true }, "a11-imm-undo");
    assert.equal(target.system.attributes.hp.value, 40, "the undo reversed the HP change");
    assert.ok([...game.messages].some(message => /1d8/.test(String(message.content))), "the rolled 1d8 chat fact remains after undo (DECISIONS:2607–2613: dice already rolled stay immutable records)");
    // A fresh unresolved use crosses the encounter boundary: locked, refused by the owner, still visible.
    await vanguardUses.command(actor, "agentCase", { targetUuid: target.uuid, targetName: target.name, targetVisible: true, targetDistanceFeet: 10, confirmed: true }, "a11-lock");
    game.settings.set("ak5e", "encounterEpoch", 7);
    const previewUndo = vanguardUses.previewUndo(actor, "a11-lock");
    assert.equal(previewUndo.locked, true, "the old receipt reports its encounter window as locked");
    assert.equal(previewUndo.blocked, true, "a non-GM owner cannot undo across the boundary");
    const refused = await vanguardUses.command(actor, "undoUse", { useId: "a11-lock", confirmed: true }, "a11-lock-undo").then(() => null, error => error);
    assert.ok(refused && /lock|window/i.test(String(refused.message)), "the locked undo refuses with a public reason");
    assert.ok(vanguardUses.receipt(actor, "a11-lock"), "locked receipts remain visible (undo history is not deleted at boundaries)");
    assert.equal(vanguardUses.receipt(actor, "a11-lock").status, "awaitingRoll", "the refusal changed nothing");
  });

  await t.test("Expertise and Fade undoes preview exact inverses inside the window", async () => {
    const { actor, control } = registered(5);
    game.user = playerUser();
    const expertise = control(/Expertise/i);
    await vanguardUses.command(actor, expertise.command, { skillId: "ste", confirmed: true }, "a11-exp");
    const preview = vanguardUses.previewUndo(actor, "a11-exp");
    assert.ok(preview && Array.isArray(preview.lines) && !preview.blocked, "the Expertise undo offers a preview in the window");
    await vanguardUses.command(actor, "undoUse", { useId: "a11-exp", confirmed: true }, "a11-exp-undo");
    assert.equal(actor.system.skills.ste.value, 1, "Expertise undo restores the exact before-state");
    const fade = control(/Secret Agent: Fade/i);
    await vanguardUses.command(actor, fade.command, { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a11-fade");
    await vanguardUses.command(actor, "undoUse", { useId: "a11-fade", confirmed: true }, "a11-fade-undo");
    assert.equal(agentStateOf(actor).fade.usesSpent, 0, "the Fade use and its spent resources are exactly reversed");
    assert.equal([...actor.effects.values()].filter(entry => entry.flags?.ak5e?.agentFadeUse === "a11-fade").length, 0, "only the source effect was removed");
  });
});

/* ================================================================ A12 */

test("ACP-A12 reload, restart, permissions and card text", async t => {
  await t.test("after a reload the named controls reappear with canonical IDs and a pending Case completes through same-ID Retry", async () => {
    const { actor, control } = registered(10);
    const gm = game.users.activeGM;
    const player = playerUser();
    game.users = new Map([[player.id, player]]); // deliberately no elected GM yet
    game.user = player;
    const target = createTestActor({ name: "Reload relay target", owner: false, hp: { value: 30, max: 30 } });
    const thrown = weapon(actor, "Thrown Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "a12-hit");
    await caseAgainst(actor, control(/Closing the Case/i), target, "a12-case");
    await withRollTotal(8, () => vanguardUses.command(actor, "useRoll", { useId: "a12-case" }, "a12-roll").then(() => null, error => error));
    assert.equal(vanguardUses.receipt(actor, "a12-case").status, "pending", "the unowned apply becomes a public pending state, not a silent queue (§3.1: no GM ⇒ public pending + same-ID retry)");
    const card = findCard("a12-case");
    assert.match(String(card?.content), /not applied yet|retry/i, "the public card discloses the pending change and its Retry path");
    const serialized = structuredClone(actor.toObject());
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    const reloaded = createTestActor(serialized); // same stored data, restarted client
    const context = extensions.vanguardExtensionContext(reloaded, { branchId: BRANCH, level: rules.vanguardLevel(reloaded), purpose: "controls" });
    const controls = extensions.vanguardOwnerControls(context);
    for (const suffix of ["shadowstrike", "expertise", "fade", "endfade", "surgical", "case"]) {
      assert.ok(controls.some(descriptor => descriptor.id === `${BRANCH}:${suffix}`), `the named control ${suffix} reappears after reload with its canonical ID`);
    }
    assert.ok(vanguardUses.receipt(reloaded, "a12-case"), "the pending receipt survives reload with the same ID");
    game.users = new Map([[gm.id, gm]]);
    game.users.activeGM = gm;
    game.user = gm;
    target.ownership = { default: 3 };
    target.isOwner = true;
    globalThis.fromUuidSync = uuid => uuid === target.uuid ? target : globalThis._ak5eTestDocs?.get(uuid) ?? null;
    await vanguardUses.command(reloaded, "agentCase", { targetUuid: target.uuid, targetName: target.name, targetVisible: true, targetDistanceFeet: 10, confirmed: true }, "a12-case");
    assert.notEqual(vanguardUses.receipt(reloaded, "a12-case").status, "pending", "the same-ID Retry after reconnect completes the pending use rather than duplicating it");
    assert.equal(target.system.attributes.hp.value, 22, "the pending damage applied exactly once on retry");
  });

  await t.test("the GM-only ruling control and observer immutability recover after restart", async () => {
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    game.user = playerUser();
    // Spec A12: named controls — including the GM ruling — recover after reload/restart and stay GM-only.
    assert.equal(typeof sheet.openAgentLevelRuling, "function", "the GM-only Agent Level ruling control exists after re-registration (new interface)");
    const stranger = agent(14, { owner: false });
    const harness = dialogHarness();
    mountDialogs(harness);
    harness.play({ answer: true });
    const opened = await sheet.openAgentLevelRuling({ actor: stranger }).then(value => value ?? null, error => error);
    assert.ok(opened === null || opened instanceof Error, "a non-owner cannot open a ruling dialog for an Actor they do not own");
    const observer = agent(14, { owner: false });
    const beforeSystem = structuredClone(observer.system);
    const error = await (async () => vanguardUses.command(observer, "agentFade", { inDarkness: false, confirmed: true }, "a12-observer"))().then(() => null, caught => caught);
    assert.ok(error, "observer/non-owner commands are refused (command auth is enforced regardless of UI)");
    assert.deepEqual(structuredClone(observer.system), beforeSystem, "an observer mutation attempt changed no system data");
    assert.equal((observer.flags.ak5e?.agent?.fade?.active ?? false), false, "no Fade became active");
  });

  await t.test("self-use without any GM works locally", async () => {
    setupFoundryGlobals({ activeGM: null });
    game.user = playerUser();
    const actor = agent(5);
    features.registerAgentFeatureHooks();
    sheet.registerAgentVanguardExtension();
    await vanguardUses.command(actor, "agentFade", { inDarkness: false, expiry: "endOfNextTurn", confirmed: true }, "a12-nogm");
    assert.equal(agentStateOf(actor).fade.active, true, "no-GM self use applies locally without approval gating (WORKFLOW §3.2: trust the table, no GM approval on own actions)");
    assert.equal(vanguardUses.receipt(actor, "a12-nogm").status, "complete", "the local use completes rather than queueing silently");
  });

  await t.test("the real panel's named control drives a use end to end with cost, scaling and override text and no console exceptions", async () => {
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => { errors.push(args.map(String).join(" ")); };
    try {
      features.registerAgentFeatureHooks();
      sheet.registerAgentVanguardExtension();
      const panelActor = agent(14);
      game.user = playerUser();
      const harness = dialogHarness();
      mountDialogs(harness);
      harness.play({ action: "close" });
      await vanguardSheetApi.open(panelActor);
      harness.play({ press: /review use/i, values: { darkness: false, expiry: "endOfNextTurn" } });
      harness.play({ approve: true });
      const clicked = harness.clickControl(/^Secret Agent: Fade$/);
      await clicked;
      await flush();
      const receipt = vanguardUses.uses(panelActor).find(entry => entry.command === "agentFade" && entry.status !== "undone");
      assert.ok(receipt, "the panel Fade control produced exactly one use");
      const card = findCard(receipt.id);
      assert.ok(card, "the use produced a public chat card");
      assert.match(String(card.content), /invisible until/i, "the card states the effect and its timing boundary");
      const fadePreview = vanguardUses.preview(panelActor, "agentFade", { inDarkness: false });
      assert.ok(fadePreview.costs.some(cost => Number(cost.amount) === 1), "the stated cost (one PB use) is exposed for the confirmation loop (§3.1 preview summarizes source cost)");
      const target = createTestActor({ name: "Card target" });
      const thrown = weapon(panelActor, "Thrown Knife", { ranged: true, thrown: true });
      await hitEmit(panelActor, thrown, target, "a12-card-hit");
      await shadowstrike(panelActor, "a12-card-strike");
      await vanguardUses.command(panelActor, "agentCase", { targetUuid: target.uuid, targetName: target.name, targetVisible: true, targetDistanceFeet: 10, confirmed: true }, "a12-card-case");
      const caseCard = findCard("a12-card-case");
      assert.match(String(caseCard?.content), /2d8 per qualifying hit/i, "the card shows the actual Vanguard-level scaling (C3:8275)");
      assert.match(String(caseCard?.content), /roll/i, "the card exposes the owner Roll stage (no automatic dice)");
      assert.doesNotMatch(errors.join(" "), /AK5e \| Vanguard extension control|AK5e \| Play use/, `the panel flow logged no console exceptions: ${errors.join(" ")}`);
    } finally {
      console.error = originalError;
    }
  });
});
