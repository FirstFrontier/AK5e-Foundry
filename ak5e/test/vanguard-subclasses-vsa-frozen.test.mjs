// AK5e — VSA Agent frozen behavior contract (work package `vanguard-subclasses-vsa`).
// Expectations come from the source chapter C3:8239–8288 (Quicklaunch, Shadowstrike,
// Secret Agent, Surgical Strike, Closing the Case, Consummate Professional, Smoke and
// Mirrors) and the approved acceptance matrix in SPEC-vanguard-subclasses §1.6 / §3
// "VSA — Agent rework" (acceptance 1–10), plus WORKFLOW §3.2 (warn, never block;
// confirm before use; no automatic dice; undoable within the encounter window).
// These tests are written from the contract, NOT from the candidate implementation.
// A RED is a finding about the implementation, never a reason to weaken an assertion.
//
// One top-level test per acceptance-matrix row; subtests cover each clause. Every
// state assertion is OBSERVABLE (Actor flags, Item state, receipts, cards, effects,
// templates, grants), not just a return value.
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";
import * as trigger from "../scripts/trigger-events.mjs";
import * as features from "../scripts/agent-features.mjs";
import * as sheet from "../scripts/agent-sheet.mjs";
import * as extensions from "../scripts/vanguard-extensions.mjs";
import * as rules from "../scripts/vanguard-rules.mjs";
import { vanguardUses, recordVanguardRuling } from "../scripts/vanguard-uses.mjs";
import { vanguardSheetApi } from "../scripts/vanguard-sheet.mjs";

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

test.beforeEach(() => { setupFoundryGlobals(); ensureRelay("vsa-frz"); });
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

function spellMelee(actor, name) {
  const item = createTestItem({ name, type: "spell", system: { actionType: "msak",
    attack: { type: { value: "melee", classification: "spell" } } } }, actor);
  actor.items.set(item.id, item);
  return item;
}

function registered(level, actorOptions = {}) {
  ensureRelay("vsa-frz");
  assert.equal(typeof features.registerAgentFeatureHooks, "function", "Agent rules-hook registrant exists");
  assert.equal(typeof sheet.registerAgentVanguardExtension, "function", "Agent sheet registrant exists");
  features.registerAgentFeatureHooks();
  sheet.registerAgentVanguardExtension();
  const actor = agent(level, actorOptions);
  const context = extensions.vanguardExtensionContext(actor, { branchId: BRANCH, level, purpose: "controls" });
  const controls = extensions.vanguardOwnerControls(context);
  const control = pattern => {
    const found = controls.find(entry => pattern.test(`${entry.label ?? ""} ${entry.hint ?? ""}`));
    assert.ok(found, `an Agent owner control exists for ${pattern}`);
    assert.equal(typeof found.command, "string", "the control routes through the shared use engine");
    return found;
  };
  return { actor, context, controls, control };
}

const stateOf = actor => features.agentState(actor);
const playerUser = () => ({ id: "vsa-player", name: "Player", isGM: false, targets: new Set() });
const receiptOf = (actor, id) => vanguardUses.receipt(actor, id);
const findCard = id => [...game.messages].find(message => message.flags?.ak5e?.vanguardUsesUse?.useId === id);

/** Native-shaped attack/hit delivery with distinct eventIds and Actor-UUID target snapshots. */
async function hitEmit(actor, item, target, id, { hit = true, unarmed = false } = {}) {
  const snapshot = { uuid: target.uuid, name: target.name, ac: 10, hit };
  const activity = item ? { uuid: `${item.uuid}.Activity.${id}`, attack: { type: {
    value: item.system?.actionType === "rwak" ? "ranged" : "melee",
    classification: item.type === "spell" ? "spell" : "weapon" } } } : null;
  const raw = unarmed ? { subject: { attack: { type: { value: "melee", classification: "unarmed" } } } }
    : { subject: activity ?? null };
  const common = { attackId: id, actorUuid: actor.uuid, itemUuid: item?.uuid ?? null,
    activityUuid: activity?.uuid ?? null, targets: [snapshot], targetUuids: [target.uuid], raw };
  await trigger.emitAk5eEvent("attack", { ...common, eventId: `attack:${id}:${target.uuid}` });
  if (hit) await trigger.emitAk5eEvent("hit", { ...common, eventId: `hit:${id}:${target.uuid}`, targetUuid: target.uuid });
}

async function shadowstrike(actor, id) {
  await vanguardUses.command(actor, "agentShadowstrike", { invisibleAtActionStart: true, confirmed: true }, id);
}

/** Deterministic owner-clicked roll while recording every constructed formula. */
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
    document: { _id: tokenId, hidden: false, flags: {}, parent: scene }, actor, x, y, name: actor.name, isVisible: true, scene,
    center: { x, y } };
  actor.getActiveTokens = () => [token];
  globalThis._ak5eTestDocs?.set(token.uuid, token);
  return token;
}

const spheres = scene => [...(scene.embedded ?? [])].filter(doc => doc?.flags?.ak5e?.agentSmokeArea);

/* ================================================================ F01 Quicklaunch */
test("VSA-F01 Quicklaunch draws a different existing Thrown weapon, creates no Item, makes no auto-attack, exact inventory delta", async t => {
  await t.test("a confirmed draw equips exactly the chosen different Thrown weapon; no Item created and no attack/die rolled", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const used = weapon(actor, "Knife A", { ranged: true, thrown: true });
    const draw = weapon(actor, "Knife B", { ranged: true, thrown: true });
    const unused = weapon(actor, "Knife C", { ranged: true, thrown: true });
    const itemCountBefore = actor.items.size, createdBefore = actor.created.length;
    const cmd = control(/Quicklaunch/i).command;
    const preview = vanguardUses.preview(actor, cmd, { weaponUuid: draw.uuid, attackItemUuid: used.uuid });
    assert.deepEqual(preview.warnings, [], "a different existing Thrown weapon draws with no warning (C3:8245)");
    const Original = globalThis.Roll;
    let rollCalls = 0;
    globalThis.Roll = class extends Original { constructor(...args) { rollCalls++; super(...args); } };
    try {
      await vanguardUses.command(actor, cmd, { weaponUuid: draw.uuid, attackItemUuid: used.uuid, confirmed: true }, "vsa-f01-draw");
    } finally { globalThis.Roll = Original; }
    const rec = receiptOf(actor, "vsa-f01-draw");
    assert.ok(rec, "the Quicklaunch use is recorded");
    assert.equal(rec.weaponUuid, draw.uuid, "the receipt names the drawn existing weapon");
    assert.equal(rec.attackItemUuid, used.uuid, "the receipt names the different weapon used for the Attack Roll");
    assert.equal(rollCalls, 0, "Quicklaunch never constructs/rolls an attack or damage die (WORKFLOW §3.2)");
    assert.equal(game.messages.filter(m => /\b\d+d\d+\b/.test(String(m.content))).length, 0, "no die appears in chat");
    assert.equal(actor.items.size, itemCountBefore, "Quicklaunch creates no new embedded Item (C3:8245: draw, not create)");
    assert.equal(actor.created.length, createdBefore, "no Item document was created on the Actor");
    // Exact inventory delta: only the chosen weapon's equipped bit changed.
    assert.equal(draw.system.equipped, true, "the chosen Thrown weapon is now drawn/equipped");
    assert.equal(used.system.equipped, false, "the weapon used for the attack is untouched");
    assert.equal(unused.system.equipped, false, "every other weapon is untouched");
    assert.deepEqual(rec.inventory, { path: "system.equipped", before: false, after: true }, "the receipt records the exact one-field inventory delta");
    assert.equal(rec.targets[0].kind, "agentQuicklaunchDraw", "the target kind is the Quicklaunch draw, not a damage or attack change");
    // The public card never claims an attack was made.
    const card = findCard("vsa-f01-draw");
    assert.ok(card, "a public card documents the draw");
    assert.ok(/No Item is created|no attack is made|Draw the existing/i.test(String(rec.summary)), "the receipt summary disclaims Item creation and auto-attack");
  });

  await t.test("same weapon, non-Thrown item, unowned Item and no-weapon inputs warn or refuse without creating anything", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Quicklaunch/i).command;
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    const dagger = weapon(actor, "Non-thrown Dagger", { ranged: true, thrown: false });
    const itemsBefore = actor.items.size, createdBefore = actor.created.length;
    // Drawing the very weapon used for the roll warns (must be different).
    const same = vanguardUses.preview(actor, cmd, { weaponUuid: thrown.uuid, attackItemUuid: thrown.uuid });
    assert.ok(same.warnings.some(w => /different/i.test(w.text)), "Quicklaunch warns when the drawn weapon is the one used for the Attack Roll (C3:8245: different)");
    // Drawing a non-Thrown weapon warns.
    const nonThrown = vanguardUses.preview(actor, cmd, { weaponUuid: dagger.uuid, attackItemUuid: thrown.uuid });
    assert.ok(nonThrown.warnings.some(w => /Thrown property/i.test(w.text)), "Quicklaunch warns for a weapon lacking the Thrown property");
    // A fabricated/unowned UUID never creates an Item; it is a controlled technical error.
    const bogus = await vanguardUses.command(actor, cmd, { weaponUuid: "Item.fabricated-uuid", attackItemUuid: thrown.uuid, confirmed: true }, "vsa-f01-bogus").then(() => null, error => error);
    assert.ok(bogus instanceof Error, "an unowned Item reference is refused, not silently created");
    assert.equal(receiptOf(actor, "vsa-f01-bogus"), null, "no receipt for a non-existent Item");
    assert.equal(actor.items.size, itemsBefore, "no Item was created for a bogus reference");
    assert.equal(actor.created.length, createdBefore, "no embedded Item document was created");
    assert.equal(thrown.system.equipped, false, "refused inputs leave the inventory unchanged");
  });
});

/* ================================================================ F02 Shadowstrike */
test("VSA-F02 Shadowstrike: one extra attack within the Attack Action, per-hit Tip grants persist after invisibility breaks", async t => {
  await t.test("an Invisible-start Attack Action exposes exactly one additional attack and each hit mints one durable grant", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Foe", owner: false });
    await shadowstrike(actor, "vsa-f02-strike");
    const window = features.agentShadowstrikeWindow(actor);
    assert.ok(window && window.active === true, "a live Shadowstrike window is open for this Turn");
    assert.equal(window.invisibleAtStart, true, "the window records it started with the Invisible condition");
    assert.equal(features.agentAttackActionBonus(actor), 1, "C3:8248: exactly one additional attack in that Attack Action");
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "f02-h1");
    await hitEmit(actor, thrown, target, "f02-h2");
    const grants = Object.values(stateOf(actor).shadowstrikeGrants ?? {});
    assert.equal(grants.length, 2, "each qualifying hit mints its own Tip of the Spear grant (C3:8249)");
    assert.ok(grants.every(g => g.shadowstrikeUseId === "vsa-f02-strike" && g.status === "active"), "both grants are bound to the Shadowstrike use");
    const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
    assert.ok(validator, "the Agent registers its frozen Tip-grant validator");
    for (const g of grants) assert.equal(validator(actor, g.eventId, 1).ok, true, "each grant is individually claimable at index 1");
    assert.equal(validator(actor, grants[0].eventId, 2).ok, false, "no hit grants a second Tip of the Spear");
  });

  await t.test("per-hit Tip grants persist for the rest of the Turn even after Invisibility breaks on an Attack Roll", async () => {
    const { actor } = registered(10);
    game.user = playerUser();
    const target = createTestActor({ name: "Foe2", owner: false });
    await vanguardUses.command(actor, "agentFade", { confirmed: true }, "vsa-f02-fade");
    assert.equal(stateOf(actor).fade.active, true, "Fade grants the Invisible condition");
    await shadowstrike(actor, "vsa-f02-strike2");
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "f02-b1");
    // An Attack Roll ends Fade's invisibility early (C3:8257). Emit a distinct attack event.
    await trigger.emitAk5eEvent("attack", { actorUuid: actor.uuid, eventId: "attack:f02-break", attackId: "f02-break",
      itemUuid: thrown.uuid, targets: [], targetUuids: [] });
    assert.equal(stateOf(actor).fade.active, false, "the Invisible condition ended early on an Attack Roll");
    // The Shadowstrike window nevertheless remains open until end of Turn.
    assert.ok(features.agentShadowstrikeWindow(actor)?.active === true, "Shadowstrike benefits last until the end of the Turn (C3:8247)");
    await hitEmit(actor, thrown, target, "f02-b2");
    const grants = Object.values(stateOf(actor).shadowstrikeGrants ?? {});
    assert.equal(grants.length, 2, "the earlier hit's grant survives and the post-break hit earns its own grant (C3:8249: benefits until end of Turn)");
    const validator = extensions.getVanguardTipGrantSource(features.AGENT_TIP_GRANT_KIND);
    for (const g of grants) assert.equal(validator(actor, g.eventId, 1).ok, true, "every grant remains claimable after invisibility broke");
  });
});

/* ================================================================ F03 Expertise */
test("VSA-F03 Expertise: native value 2, warnings, no multiplication, prior choice recorded", async t => {
  await t.test("a proficient Skill becomes native Expertise value 2, never 3 or a doubled bonus; the prior choice is recorded", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Expertise/i).command;
    const preview = vanguardUses.preview(actor, cmd, { skillId: "ste" });
    assert.deepEqual(preview.warnings, [], "a proficient, not-yet-chosen Skill raises no warning (C3:8254)");
    await vanguardUses.command(actor, cmd, { skillId: "ste", confirmed: true }, "vsa-f03-ste");
    assert.equal(actor.system.skills.ste.value, 2, "Expertise sets the native Skill value to 2 (C3:8254)");
    assert.notEqual(actor.system.skills.ste.value, 3, "Expertise is not multiplied into 3");
    assert.equal(actor.system.skills.ste.bonus, undefined, "no separate doubled bonus field is invented");
    const rec = receiptOf(actor, "vsa-f03-ste");
    assert.equal(rec.skillId, "ste", "the receipt names the chosen Skill");
    assert.equal(rec.skillBefore, 1, "the receipt records the pre-Expertise native value");
    assert.equal(stateOf(actor).expertiseSkill, "ste", "the prior choice is persisted on the Actor for the table");
  });

  await t.test("an already-Expertise Skill warns and stays 2, an unproficient Skill warns, and a second choice records its prior", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Expertise/i).command;
    actor.system.skills.sle = { value: 2, ability: "dex", bonus: 7, custom: "authored" };
    // Native value 2 (already Expertise) must not be multiplied: warn and stay 2.
    const already = vanguardUses.preview(actor, cmd, { skillId: "sle" });
    assert.ok(already.warnings.some(w => /already has Expertise|stays 2|never multiplied/i.test(w.text)),
      "choosing a Skill already at Expertise warns (C3:8254: no repeated multiplier)");
    await vanguardUses.command(actor, cmd, { skillId: "sle", confirmed: true, overrides: ["already-expertise"] }, "vsa-f03-sle");
    assert.equal(actor.system.skills.sle.value, 2, "an already-Expertise Skill stays at value 2, never 3 or a doubled value");
    assert.equal(actor.system.skills.sle.custom, "authored", "unrelated authored Skill fields survive");
    // Unproficient Skill: warning, not a hard block (WORKFLOW §3.2).
    const unproficient = vanguardUses.preview(actor, cmd, { skillId: "acr" });
    assert.ok(unproficient.warnings.some(w => w.id === "skill" || /proficient/i.test(w.text)), "an unproficient Skill warns before confirmation");
    // A second, different choice warns about the one-choice grant and records the prior choice.
    const second = vanguardUses.preview(actor, cmd, { skillId: "ste" });
    assert.ok(second.warnings.some(w => /one Expertise choice/i.test(w.text)), "a second choice warns that Secret Agent grants one Expertise choice (C3:8254)");
    await vanguardUses.command(actor, cmd, { skillId: "ste", confirmed: true, overrides: ["expertise-used"] }, "vsa-f03-ste2");
    assert.equal(receiptOf(actor, "vsa-f03-ste2").priorExpertise, "sle", "the receipt preserves the previously recorded choice");
    assert.equal(actor.system.skills.ste.value, 2, "the new choice applies native Expertise value 2");
  });
});

/* ================================================================ F04 Fade */
test("VSA-F04 Fade: Bonus Action own-Turn warning, ends on Attack Roll / save-forcing, PB/LR uses, Darkness zero spend, exhausted override zero actual + public shortfall", async t => {
  await t.test("Fade is a Bonus Action during your own Turn: a wrong-turn use warns; own-turn does not; invisibility ends early on an Attack Roll and on End Fade after a forced save", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Fade/i).command;
    const other = createTestActor({ name: "Ally", owner: false });
    const combat = createTestCombat([other, actor], { started: true, round: 1, turn: 0 });
    game.combat = combat;
    const wrong = vanguardUses.preview(actor, cmd, {});
    assert.ok(wrong.warnings.some(w => /Bonus Action|own Turn/i.test(w.text)), "using Fade outside your own Turn warns (C3:8257: Bonus Action during your Turn)");
    combat.turn = 1;
    const own = vanguardUses.preview(actor, cmd, {});
    assert.deepEqual(own.warnings, [], "using Fade on your own Turn raises no turn warning");
    const probeCalls = [];
    const Original = globalThis.Roll;
    globalThis.Roll = class extends Original { constructor(...args) { probeCalls.push(args[0]); super(...args); } };
    try {
      await vanguardUses.command(actor, cmd, { confirmed: true }, "vsa-f04-fade");
    } finally { globalThis.Roll = Original; }
    assert.equal(probeCalls.length, 0, "Fade never rolls a die automatically (WORKFLOW §3.2)");
    const st = stateOf(actor);
    assert.equal(st.fade.active, true, "Fade grants the Invisible condition");
    assert.equal(st.fade.expiry, "endOfNextTurn", "invisibility lasts until the end of your next Turn (C3:8257)");
    assert.equal(receiptOf(actor, "vsa-f04-fade").fadeUseId, "vsa-f04-fade", "the receipt is attributed to its Fade use");
    // Attack Roll ends Fade early (C3:8257).
    await trigger.emitAk5eEvent("attack", { actorUuid: actor.uuid, eventId: "attack:f04-end", attackId: "f04-end", itemUuid: null, targets: [], targetUuids: [] });
    assert.equal(stateOf(actor).fade.active, false, "an Attack Roll ends the Invisible condition early (C3:8257)");
    // Re-activate, then force a save: the explicit End Fade control ends it (C3:8257).
    await vanguardUses.command(actor, cmd, { confirmed: true }, "vsa-f04-fade2");
    assert.equal(stateOf(actor).fade.active, true, "Fade is active again");
    const end = control(/End Fade/i);
    await vanguardUses.command(actor, end.command, { confirmed: true }, "vsa-f04-endfade");
    assert.equal(stateOf(actor).fade.active, false, "the owner-confirmed End Fade (after forcing a save) ends the condition");
    assert.equal(receiptOf(actor, "vsa-f04-endfade").endsFadeUseId, "vsa-f04-fade2", "the End Fade receipt attributes the exact Fade use it ends");
  });

  await t.test("Proficiency Bonus uses per Long Rest and a Long Rest restores them; a Short Rest does not", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Fade/i).command;
    const pb = actor.system.attributes.prof;
    assert.equal(pb, 2, "a level-1 Agent has Proficiency Bonus 2");
    await vanguardUses.command(actor, cmd, { confirmed: true }, "f04-u1");
    await vanguardUses.command(actor, cmd, { confirmed: true }, "f04-u2");
    assert.equal(stateOf(actor).fade.usesSpent, pb, "exactly PB uses are spent");
    assert.equal(stateOf(actor).fade.remaining, 0, "no Fade uses remain before a Long Rest");
    await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, {}, { type: "short" });
    assert.equal(stateOf(actor).fade.usesSpent, pb, "a Short Rest does not restore Fade (C3:8258: Long Rest)");
    await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, {}, { type: "long" });
    assert.equal(stateOf(actor).fade.usesSpent, 0, "a Long Rest restores all expended Fade uses (C3:8258)");
    assert.equal(stateOf(actor).fade.remaining, pb, "the remaining count is restored to PB");
  });

  await t.test("Darkness costs zero uses (attested); an exhausted override records zero actual spend and a public shortfall", async () => {
    const { actor, control } = registered(1);
    game.user = playerUser();
    const cmd = control(/Fade/i).command;
    // Darkness: no use expended (C3:8258), attested on the receipt.
    const darkPreview = vanguardUses.preview(actor, cmd, { inDarkness: true });
    assert.deepEqual(darkPreview.costs, [], "in Darkness the use advertises no cost (C3:8258)");
    await vanguardUses.command(actor, cmd, { inDarkness: true, confirmed: true }, "f04-dark");
    const darkRec = receiptOf(actor, "f04-dark");
    assert.equal(darkRec.attestation, "darkness", "the receipt attests Darkness");
    assert.equal(darkRec.resource.actual, 0, "Darkness expends zero uses");
    assert.equal(darkRec.resource.requested, 0, "Darkness requests zero uses");
    assert.equal(darkRec.resource.shortfall, 0, "Darkness has no shortfall");
    assert.equal(stateOf(actor).fade.usesSpent, 0, "the PB/LR pool is unchanged by a Darkness use");
    // Exhaust the pool with two ordinary uses.
    await vanguardUses.command(actor, cmd, { confirmed: true }, "f04-u1");
    await vanguardUses.command(actor, cmd, { confirmed: true }, "f04-u2");
    assert.equal(stateOf(actor).fade.remaining, 0, "the pool is exhausted");
    const exhausted = vanguardUses.preview(actor, cmd, {});
    assert.ok(exhausted.warnings.some(w => /exhaust/i.test(w.text)), "an exhausted Fade use warns (C3:8258)");
    // Trust the table: "Use anyway" override still commits, but with zero ACTUAL spend and a public shortfall.
    const overridden = await vanguardUses.command(actor, cmd, { confirmed: true, overrides: ["fade-uses"] }, "f04-exhausted").then(() => null, error => error);
    assert.ok(!overridden, "the warning is overridable (warn, never block; WORKFLOW §3.2)");
    const rec = receiptOf(actor, "f04-exhausted");
    assert.ok(rec, "the exhausted use is recorded as a receipt");
    assert.equal(rec.resource.actual, 0, "an exhausted override spends ZERO actual uses (no negative/overdrawn pool)");
    assert.equal(rec.resource.shortfall, 1, "the receipt records the public shortfall of the requested use");
    assert.ok(Array.isArray(rec.shortfalls) && rec.shortfalls.length, "a public shortfall list is present on the receipt");
    assert.equal(stateOf(actor).fade.remaining, 0, "the remaining pool stays clamped at zero, never negative");
    const card = findCard("f04-exhausted");
    assert.ok(card, "the public card is still posted for the overridden use");
    assert.ok(rec.shortfalls.some(text => /short/i.test(text)), "the shortfall text is public, not silent");
  });
});

/* ================================================================ F05 Pay it Forward */
test("VSA-F05 Pay it Forward: half-Speed movement once per Turn, no double award", async t => {
  await t.test("a qualifying ranged-Thrown hit grants half Speed once; a second use the same Turn grants no additional movement", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const cmd = control(/Surgical Strike/i).command;
    const target = createTestActor({ name: "Foe", owner: false });
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    // Without a qualifying hit the benefit warns, not hidden (WORKFLOW §3.2).
    const before = vanguardUses.preview(actor, cmd, { benefit: "payItForward" });
    assert.ok(before.warnings.some(w => w.id === "pay" || /qualifying|once per Turn/i.test(w.text)),
      "Pay it Forward warns before a qualifying hit (C3:8263)");
    await hitEmit(actor, thrown, target, "f05-hit");
    const ready = vanguardUses.preview(actor, cmd, { benefit: "payItForward" });
    assert.deepEqual(ready.warnings, [], "after a qualifying hit the benefit is offered without warning");
    await vanguardUses.command(actor, cmd, { benefit: "payItForward", confirmed: true }, "f05-move");
    const first = receiptOf(actor, "f05-move");
    assert.equal(first.movementAllowanceFeet, actor.system.attributes.movement.walk / 2, "movement is half the walking Speed (C3:8263)");
    assert.equal(first.doubleAward, false, "the first award is not a double award");
    assert.equal(first.claim.live, true, "the first claim is live");
    assert.equal(actor.getActiveTokens().length, 0, "the allowance is manual: the token is never moved automatically");
    // A later hit this Turn must not re-arm or double-award.
    await hitEmit(actor, thrown, target, "f05-hit2");
    const repeat = vanguardUses.preview(actor, cmd, { benefit: "payItForward" });
    assert.ok(repeat.warnings.some(w => /once|already|Turn/i.test(w.text)), "a second use the same Turn warns (C3:8263: once per Turn)");
    await vanguardUses.command(actor, cmd, { benefit: "payItForward", confirmed: true, overrides: ["pay"] }, "f05-move2");
    const second = receiptOf(actor, "f05-move2");
    assert.equal(second.movementAllowanceFeet, 0, "the second use grants zero additional movement");
    assert.equal(second.doubleAward, true, "the repeat is explicitly flagged as a double-award refusal");
    assert.equal(second.claim.live, false, "the second claim is not live");
    // A new Turn re-arms the once-per-Turn benefit.
    await trigger.emitAk5eEvent("turnStart", { actorUuid: actor.uuid, eventId: "turn:f05-2" });
    await hitEmit(actor, thrown, target, "f05-hit3");
    const fresh = vanguardUses.preview(actor, cmd, { benefit: "payItForward" });
    assert.deepEqual(fresh.warnings, [], "a new Turn re-arms Pay it Forward after a fresh qualifying hit");
  });
});

/* ================================================================ F06 Second Strike */
test("VSA-F06 Second Strike: next melee vs that creature incl spell/unarmed, miss consumes, other target does not, Agent-Level reading preserved", async t => {
  await t.test("a melee spell attack and an unarmed melee attack both satisfy 'next Melee Attack' against the same creature (no weapon-only limit)", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const cmd = control(/Surgical Strike/i).command;
    const target = createTestActor({ name: "Foe", owner: false });
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "f06-r1");
    const spell = spellMelee(actor, "Shocking Grasp");
    await hitEmit(actor, spell, target, "f06-spell");
    const st = stateOf(actor).surgical.secondStrike;
    assert.equal(st.pendingTargetUuid, target.uuid, "the Thrown hit arms the next melee attack against that creature (C3:8265)");
    assert.equal(st.awaitingLevelChoice, true, "a melee SPELL attack satisfies 'your next Melee Attack' (no melee-WEAPON restriction)");
    const preview = vanguardUses.preview(actor, cmd, { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: 10 });
    assert.deepEqual(preview.warnings, [], "claiming against the same target with a valid Agent Level does not warn");
    await vanguardUses.command(actor, cmd, { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: 10, confirmed: true }, "f06-claim-spell");
    const rec = receiptOf(actor, "f06-claim-spell");
    assert.equal(rec.claim.live, true, "the spell melee claim is live");
    assert.match(String(rec.reading), /Agent Level/i, "the receipt preserves the per-use Agent-Level reading (C3:8265 undefined)");
    assert.match(String(rec.summary), /10 damage/, "the additional damage equals the chosen Agent Level (manual, no die)");
    assert.equal(stateOf(actor).surgical.secondStrike.lastApplied.agentLevelDamage, 10, "the applied damage is recorded as the Agent Level");
    // Unarmed melee (no Item) also counts.
    await hitEmit(actor, thrown, target, "f06-r2");
    await hitEmit(actor, null, target, "f06-unarmed", { unarmed: true });
    assert.equal(stateOf(actor).surgical.secondStrike.awaitingLevelChoice, true, "a native unarmed melee Strike also satisfies 'next Melee Attack'");
  });

  await t.test("a miss of the next melee attack consumes the claim; a hit on a different creature does not consume it; Agent-Level reading is preserved", async () => {
    const { actor, control } = registered(10);
    game.user = playerUser();
    const cmd = control(/Surgical Strike/i).command;
    const target = createTestActor({ name: "Foe", owner: false });
    const other = createTestActor({ name: "Other", owner: false });
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    // Miss of the next melee consumes the claim (C3:8265: next attack, hit or miss).
    await hitEmit(actor, thrown, target, "f06-m-r");
    await hitEmit(actor, spellMelee(actor, "SG"), target, "f06-m-miss", { hit: false });
    assert.equal(stateOf(actor).surgical.secondStrike.pendingTargetUuid, null, "a miss of the next melee attack consumes the claim");
    // Fresh arm: a melee attack against a DIFFERENT creature must not consume the claim for the original.
    await trigger.emitAk5eEvent("turnStart", { actorUuid: actor.uuid, eventId: "turn:f06-2" });
    await hitEmit(actor, thrown, target, "f06-o-r");
    await hitEmit(actor, spellMelee(actor, "SG2"), other, "f06-o-other");
    const st = stateOf(actor).surgical.secondStrike;
    assert.equal(st.pendingTargetUuid, target.uuid, "the claim is still armed for the original creature");
    assert.equal(st.awaitingLevelChoice, false, "an attack on a different creature does not consume the original claim");
    // A later melee hit vs the original target still claims with preserved Agent-Level reading.
    await hitEmit(actor, spellMelee(actor, "SG3"), target, "f06-o-yes");
    const claim = await vanguardUses.command(actor, cmd, { benefit: "secondStrike", targetUuid: target.uuid, agentLevel: 7, confirmed: true }, "f06-claim2");
    const rec = receiptOf(actor, "f06-claim2");
    assert.equal(rec.claim.live, true, "the eventual melee hit vs the original creature is live");
    assert.match(String(rec.reading), /Agent Level chosen for this use: 7/, "the per-use Agent-Level reading is preserved in the receipt (not a standing preference)");
    assert.equal(stateOf(actor).surgical.secondStrike.lastApplied.agentLevelDamage, 7, "the additional damage equals the chosen Agent Level 7");
    const preview = vanguardUses.preview(actor, cmd, { benefit: "secondStrike", targetUuid: other.uuid, agentLevel: 7 });
    assert.ok(preview.warnings.some(w => /next melee|same creature|no live/i.test(w.text)), "claiming against a different creature warns it is not the next melee attack");
  });
});

/* ================================================================ F07 Closing the Case */
test("VSA-F07 Closing the Case: per-use Vanguard-vs-total choice unless GM-ruled, receipt preserves choice/level/hits/formula (2d8-below-14 else 4d8), owner-clicked roll reused", async t => {
  await t.test("without a GM ruling the player's per-use Vanguard or total-character Level reading is offered; the receipt preserves choice, level, hit count and the 1d8/2d8 formula", async () => {
    // Vanguard class level 10, total character level 16: the two readings disagree at the 14 threshold.
    const { actor, control } = registered(10, { details: { level: 16 } });
    game.user = playerUser();
    const cmd = control(/Closing the Case/i).command;
    const target = createTestActor({ name: "Foe", owner: false });
    await shadowstrike(actor, "f07-strike");
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "f07-h1");
    await hitEmit(actor, thrown, target, "f07-h2");
    const hits = stateOf(actor).hits.find(h => h.uuid === target.uuid);
    assert.equal(hits.count, 2, "two qualifying ranged-Thrown hits are recorded against this target this Turn");
    assert.equal(features.agentCaseLevelRuling(actor), undefined, "no GM ruling is recorded, so the per-use reading is offered");
    assert.ok(Array.isArray(features.agentCaseLevelOptions) && features.agentCaseLevelOptions.length === 2,
      "both supported readings (Vanguard class level / total character level) are public");
    // Vanguard reading: level 10 < 14 => 1d8/hit => 2d8 for two hits.
    await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, caseLevel: "vanguard", confirmed: true }, "f07-vanguard");
    const rv = receiptOf(actor, "f07-vanguard");
    assert.equal(rv.levelBasis, "vanguard", "the receipt preserves the chosen Vanguard-class-level basis");
    assert.equal(rv.levelReadingSource, "player", "the choice is public and per-use, not a standing ruling");
    assert.equal(rv.level, 10, "the receipt records the Vanguard class level used");
    assert.equal(rv.qualifyingHits, 2, "the receipt records the qualifying hit count");
    assert.equal(rv.dicePerHit, 1, "before Level 14 each hit is 1d8 (C3:8275)");
    assert.equal(rv.formula, "2d8", "two qualifying hits below the Level-14 threshold give 2d8 total");
    assert.equal(rv.rollLabel, "Piercing damage", "the damage is Piercing (C3:8270)");
    // Total-character reading: level 16 >= 14 => 2d8/hit => 4d8 for two hits.
    await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, caseLevel: "character", confirmed: true }, "f07-character");
    const rc = receiptOf(actor, "f07-character");
    assert.equal(rc.levelBasis, "character", "the receipt preserves the chosen total-character-level basis");
    assert.equal(rc.level, 16, "the receipt records the total character level used");
    assert.equal(rc.dicePerHit, 2, "at Level 14+ each hit is 2d8 (C3:8275)");
    assert.equal(rc.formula, "4d8", "two qualifying hits at Level 14+ give 4d8 total");
    assert.equal(rc.qualifyingHits, 2, "the qualifying hit count is preserved");
    // An unsupported basis is a controlled technical error, not a silent default.
    const bad = await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, caseLevel: "nonsense", confirmed: true }, "f07-bad").then(() => null, error => error);
    assert.ok(bad instanceof Error, "an unsupported level reading is refused");
    assert.equal(receiptOf(actor, "f07-bad"), null, "no receipt for an unsupported reading");
  });

  await t.test("a recorded GM ruling supersedes the per-use reading and applies to every use; owner-clicked roll is reused (one persisted roll, one apply)", async () => {
    const { actor, control } = registered(14);
    game.user = playerUser();
    const cmd = control(/Closing the Case/i).command;
    // Owner-writable target: this subtest verifies roll reuse and GM-ruling supersession,
    // not the GM relay (that is the attack suite's job). A writable target applies locally.
    const target = createTestActor({ name: "Foe2", owner: true, hp: { value: 40, max: 40, temp: 0 } });
    await shadowstrike(actor, "f07-strike2");
    const thrown = weapon(actor, "Knife", { ranged: true, thrown: true });
    await hitEmit(actor, thrown, target, "f07-r1");
    await hitEmit(actor, thrown, target, "f07-r2");
    // GM records a ruling for the Closing the Case level basis (separate from Agent Level).
    const gm = { id: "vsa-ruling-gm", name: "GM", isGM: true, targets: new Set() };
    const savedUser = game.user;
    game.user = gm;
    try { await recordVanguardRuling(actor, "agentCaseLevel", "vanguard", "Table ruling: Case Level is Vanguard class level."); }
    finally { game.user = savedUser; }
    assert.equal(features.agentCaseLevelRuling(actor), "vanguard", "the GM ruling is recorded");
    // A conflicting player reading is ignored in favour of the ruling.
    await vanguardUses.command(actor, cmd, { targetUuid: target.uuid, targetVisible: true, targetDistanceFeet: 10, caseLevel: "character", confirmed: true }, "f07-ruled");
    const rec = receiptOf(actor, "f07-ruled");
    assert.equal(rec.levelBasis, "vanguard", "the GM ruling wins over the conflicting per-use reading");
    assert.equal(rec.levelReadingSource, "ruling", "the receipt records the ruling as the source");
    assert.equal(rec.formula, "4d8", "at Vanguard level 14 with two hits the formula is 4d8 (2d8 per hit)");
    // Owner-clicked roll: one persisted roll result, reused on a duplicate click; target HP changes once.
    const rolled = await withRollTotal(17, () => vanguardUses.command(actor, "useRoll", { useId: "f07-ruled" }, "f07-roll"));
    assert.deepEqual(rolled.formulas, ["4d8"], "the owner's Roll button constructs the recorded formula exactly once");
    const firstRoll = receiptOf(actor, "f07-ruled").roll;
    assert.equal(firstRoll, 17, "the rolled result is persisted on the receipt");
    assert.equal(receiptOf(actor, "f07-ruled").serializedRoll.total, 17, "the serialized dice record is stored before application");
    const hpAfterFirst = target.system.attributes.hp.value;
    await withRollTotal(99, () => vanguardUses.command(actor, "useRoll", { useId: "f07-ruled" }, "f07-roll-again"));
    const after = receiptOf(actor, "f07-ruled");
    assert.equal(after.roll, firstRoll, "a duplicate owner-clicked roll reuses the persisted result, never re-rolls");
    assert.deepEqual(after.rollHistory, [17], "the roll history holds exactly one result");
    assert.equal(target.system.attributes.hp.value, hpAfterFirst, "the target's HP is applied exactly once (no duplicate damage)");
    assert.equal(after.status, "complete", "the use is complete");
  });
});

/* ================================================================ F08 Professional */
test("VSA-F08 Consummate Professional: Mechanism Kit only, undo restores exactly", async t => {
  await t.test("proficiency and unlimited virtual access are Mechanism Kit ONLY; no Item, no Infinity, no other tool entitlement", async () => {
    const { actor, control } = registered(13);
    game.user = playerUser();
    const cmd = control(/Professional/i).command;
    const createdBefore = actor.created.length, itemsBefore = actor.items.size;
    await vanguardUses.command(actor, cmd, { confirmed: true }, "f08-prof");
    const rec = receiptOf(actor, "f08-prof");
    assert.equal(actor.system.tools?.ak5emechanismkit?.value, 1, "the Mechanism Kit proficiency becomes native value 1 (C3:8280)");
    assert.deepEqual(rec.virtualKit, { tool: "ak5emechanismkit", unlimitedCharges: true, createdItem: false },
      "the receipt grants a VIRTUAL unlimited Mechanism Kit, creating no Item (C3:8282)");
    assert.equal(actor.items.size, itemsBefore, "no physical kit Item was added to the inventory");
    assert.equal(actor.created.length, createdBefore, "no embedded Item document was created");
    assert.ok(!Object.values(rec.virtualKit).some(value => value === Infinity || value === -Infinity || value === "Infinity"),
      "no numeric Infinity value is written (C3:8282 unlimited is virtual, not a number)");
    assert.equal(actor.system.tools?.ak5emechanismkit?.charges?.value, undefined,
      "no physical kit charge value is written to Infinity");
    assert.equal(actor.system.tools?.ak5emessengerkit, undefined, "no Messenger Kit entitlement is invented (C4:560–582)");
    assert.equal(actor.system.tools?.mechanism, undefined, "the unregistered 'mechanism' tool key is never written");
    // Undo restores the exact prior tool value and clears the professional flag.
    await vanguardUses.command(actor, "undoUse", { useId: "f08-prof", confirmed: true }, "f08-undo");
    assert.equal(actor.system.tools?.ak5emechanismkit?.value ?? 0, 0, "undo restores the pre-use (unproficient) Mechanism Kit value exactly");
    assert.equal(stateOf(actor).professional ?? null, null, "undo clears the professional flag");
    assert.equal(receiptOf(actor, "f08-prof").status, "undone", "the receipt is marked undone");
  });
});

/* ================================================================ F09 Smoke */
test("VSA-F09 Smoke and Mirrors: 10-ft Darkness on source, source sees through, once/SR or kill-trigger free use, expires next own turn, no bank, placement resumes without respend", async t => {
  await t.test("a confirmed use records a 10-foot magical Darkness sphere centered on the source that the source can see through, spending the once-per-Short-Rest use", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const cmd = control(/Smoke and Mirrors/i).command;
    const scene = createTestScene("Smoke Arena");
    attachToken(actor, scene);
    const preview = vanguardUses.preview(actor, cmd, { timing: "turn" });
    assert.deepEqual(preview.warnings, [], "a level-17 on-own-Turn use raises no warning (C3:8288: no Action required)");
    assert.deepEqual(preview.costs, [{ label: "Short Rest use", amount: 1 }], "one Short Rest use is spent (C3:8288)");
    await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "f09-smoke");
    const rec = receiptOf(actor, "f09-smoke");
    assert.equal(rec.radiusFeet, 10, "the sphere has a 10-foot radius (C3:8288)");
    assert.equal(rec.selfCanSee, true, "the source can see through this Darkness (C3:8288)");
    assert.equal(rec.centre, "self", "the sphere is centered on the source (C3:8288)");
    assert.equal(rec.smokeSpent, true, "the Short Rest use is spent");
    assert.equal(stateOf(actor).smoke.usesSpent, 1, "the once-per-Short-Rest pool is spent");
    assert.equal(stateOf(actor).smoke.active.expiry, "startOfNextTurn", "the sphere lasts until the start of your next Turn (C3:8288)");
    const made = spheres(scene);
    assert.equal(made.length, 1, "exactly one native magical Darkness sphere is placed on the source's Scene");
    assert.equal(made[0].flags.ak5e.agentSmokeArea.sourceActorUuid, actor.uuid, "the sphere is attributed to the source (Darkness on source)");
    assert.equal(Number(made[0].radius ?? made[0].distance), 10, "the native template is 10 feet");
  });

  await t.test("once per Short Rest with visible shortfall, Short Rest restores, kill grants a free use (no bank), expiry next own turn, placement resumes without respend", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const cmd = control(/Smoke and Mirrors/i).command;
    const scene = createTestScene("Smoke Arena 2");
    attachToken(actor, scene);
    await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "f09-s1");
    // A second use the same Short Rest window is warned (shortfall, use anyway), never a second silent spend.
    const secondPreview = vanguardUses.preview(actor, cmd, { timing: "turn" });
    assert.ok(secondPreview.warnings.some(w => /Short Rest|spent/i.test(w.text)), "a second use before a Short Rest warns (C3:8288: once per Short Rest)");
    await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true, overrides: ["smoke-use"] }, "f09-s2");
    const rec2 = receiptOf(actor, "f09-s2");
    assert.equal(rec2.shortfall, 1, "the repeated use records a public zero-spend shortfall");
    assert.equal(stateOf(actor).smoke.usesSpent, 1, "the pool is never overdrawn beyond one");
    // Expiry at the start of the source's next Turn: both sphere areas are cleared.
    await trigger.emitAk5eEvent("turnStart", { actorUuid: actor.uuid, eventId: "turn:f09-next" });
    assert.equal(stateOf(actor).smoke.active, null, "the active sphere expires at the start of the next own Turn (C3:8288)");
    assert.equal(stateOf(actor).smoke.areas.length, 0, "expired sphere areas are removed");
    // A Short Rest restores the use.
    await globalThis.Hooks.callAll("dnd5e.restCompleted", actor, {}, { type: "short" });
    assert.equal(stateOf(actor).smoke.usesSpent, 0, "a Short Rest restores the Smoke use (C3:8288)");
    // A kill grants a free, event-bound use that is NOT a bank: it expires next Turn.
    await trigger.emitAk5eEvent("kill", { actorUuid: actor.uuid, sourceActorUuid: actor.uuid, eventId: "kill:f09-k1" });
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, true, "reducing a creature to 0 HP grants a free use (C3:8288)");
    const freePreview = vanguardUses.preview(actor, cmd, { timing: "turn" });
    assert.deepEqual(freePreview.costs, [{ label: "Short Rest use", amount: 0 }], "the free use advertises zero spend");
    await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "f09-free");
    const free = receiptOf(actor, "f09-free");
    assert.equal(free.smokeFree, true, "the receipt records the kill-triggered free use");
    assert.equal(free.smokeSpent, false, "the free use does not spend the Short Rest use");
    assert.equal(stateOf(actor).smoke.usesSpent, 0, "the Short Rest pool is untouched by the free use");
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, false, "the free use is consumed, not banked indefinitely");
    // The kill credit is event-bound: a new Turn start clears any unclaimed credit (no perpetual bank).
    await trigger.emitAk5eEvent("kill", { actorUuid: actor.uuid, sourceActorUuid: actor.uuid, eventId: "kill:f09-k2" });
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, true, "a fresh kill re-arms a free use");
    await trigger.emitAk5eEvent("turnStart", { actorUuid: actor.uuid, eventId: "turn:f09-next2" });
    assert.equal(stateOf(actor).smoke.freeKillUseAvailable, false, "an unspent free-kill credit expires at the next Turn start (no bank)");
  });

  await t.test("a use recorded without a source token stays pending; placement resumes from the token without respending", async () => {
    const { actor, control } = registered(17);
    game.user = playerUser();
    const cmd = control(/Smoke and Mirrors/i).command;
    // No token/Scene: the confirmed use records an awaiting-placement sphere, no fictitious location.
    await vanguardUses.command(actor, cmd, { timing: "turn", confirmed: true }, "f09-pending");
    const pending = receiptOf(actor, "f09-pending");
    assert.equal(pending.targets[0].status, "awaitingPlacement", "the use is recorded as awaiting placement (no fabricated sphere)");
    assert.equal(stateOf(actor).smoke.usesSpent, 1, "the one use is spent once, up front");
    const scene = createTestScene("Placement Arena");
    attachToken(actor, scene);
    const place = control(/place sphere/i);
    await vanguardUses.command(actor, place.command, { useId: "f09-pending", confirmed: true }, "f09-place");
    assert.equal(spheres(scene).filter(doc => doc.flags.ak5e.agentSmokeArea.useId === "f09-pending").length, 1,
      "placement creates exactly one sphere for the one recorded use");
    assert.equal(stateOf(actor).smoke.usesSpent, 1, "placement does NOT respend the Short Rest use");
    assert.equal(receiptOf(actor, "f09-place").parentUseId, "f09-pending", "the placement child is attributed to the source use");
  });
});
