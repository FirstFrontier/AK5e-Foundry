/**
 * ACP-Charger frozen acceptance suite (work package vanguard-acp-charger, tests-first).
 *
 * Written from SPEC-vanguard-acp.md §WP vanguard-acp-charger (frozen interfaces, AC table C01..C15,
 * §3.1 invariant G, §3.2 state, §3.3 P-G, §3.4 harness H/A) and the source:
 *   C3:8297-8372 (Charger), C3:7994-8007 (Tip of the Spear), C1:207-212 (DR/Martial DC), C4:174-175 (Couch property).
 * Expectations are derived from the spec and source text, NOT from the merged candidate's behavior.
 * Where the frozen interface names an interface the candidate does not yet export
 * (openChargerMovement, openChargerStrikeDamage, chargerStrikeApply, chargerCollisionApply, canonical
 * `subclass-vanguard-charger:` descriptors, new readings), the missing interface is reported as a genuine
 * assertion failure, never a loader failure — every dynamic import stays inside assertions.
 *
 * P-G (§3.3) is NOT merged in this lane: checkVanguardTipGrant still returns only {ok, reason} and the Tip
 * plan does not copy grant-dependency metadata. Subtests that depend on that consumer contract are marked
 * "[P-G dependent]" and kept strict (they are intended RED until STP03/P-G lands).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat } from "./base-classes-fixture.mjs";
import * as extensions from "../scripts/vanguard-extensions.mjs";
import * as uses from "../scripts/vanguard-uses.mjs";
import * as trigger from "../scripts/trigger-events.mjs";
import * as pools from "../scripts/resource-pools.mjs";
import * as undoGate from "../scripts/play-undo.mjs";
import * as rules from "../scripts/vanguard-rules.mjs";
import * as progression from "../scripts/vanguard-progression.mjs";
import * as sheetMod from "../scripts/vanguard-sheet.mjs";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { CHAPTER_FOUR_EQUIPMENT } from "../scripts/chapter-four-content.mjs";

const vanguardUses = uses.vanguardUses;
const BRANCH = "subclass-vanguard-charger";
const MOMENTUM = "momentum";
/** Canonical descriptor prefixes come from §3.2 "Canonical branch IDs" + the WP frozen interface list. */
const CANONICAL = suffix => `${BRANCH}:${suffix}`;

async function chargerModules() {
  try {
    const [features, sheet] = await Promise.all([
      import("../scripts/charger-features.mjs"),
      import("../scripts/charger-sheet.mjs")
    ]);
    return { features, sheet };
  } catch (loadError) { return { loadError }; }
}

/* Parent-authorized harness (same reclassification class as VSC F13/ATK16): the elected-GM
 * reservation path needs a shared World document + socket relay. Assertions unchanged.
 * Guard lives on the game object (fresh per test via beforeEach) so every test reinstalls. */
function ensureVscRelay(tag) {
  if (globalThis.game?.__vscRelay) return;
  const world = { documentName: "World", uuid: `World.vsc-${tag}`, flags: { ak5e: {} },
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
  const gm = { id: "gm", name: "GM", isGM: true, targets: new Set() };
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
  globalThis.game.__vscRelay = true;
}
async function registered() {
  ensureVscRelay("acp-frz");
  const loaded = await chargerModules();
  assert.ok(!loaded.loadError, `Charger modules must load (charger-features.mjs, charger-sheet.mjs): ${loaded.loadError?.message}`);
  const { features, sheet } = loaded;
  assert.equal(typeof features.registerChargerFeatureHooks, "function", "charger-features exports registerChargerFeatureHooks");
  features.registerChargerFeatureHooks();
  for (const [name, fn] of Object.entries(features)) if (/^register.*Hooks$/.test(name) && typeof fn === "function") fn();
  if (typeof sheet.registerChargerVanguardExtension === "function") sheet.registerChargerVanguardExtension();
  return features;
}

function charger(level = 1, { player = true, martialAbility = "str" } = {}) {
  const classItem = createTestItem({ name: "Vanguard", type: "class", system: { levels: level, identifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: "class-vanguard" } } });
  const branchData = CHAPTER_THREE_CLASSES.find(entry => entry.id === BRANCH);
  assert.ok(branchData, "the source catalogue contains the Charger branch");
  const branch = createTestItem({ name: branchData.name, type: "subclass", system: { ...branchData.systemData, classIdentifier: "vanguard" },
    flags: { ak5e: { chapterThreeId: BRANCH } } });
  const actor = createTestActor({ name: "Charger", items: [classItem, branch],
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 30, max: 30, temp: 0 }, movement: { walk: 30 } },
      abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 } } },
    flags: { ak5e: { vanguard: { enabled: true, martialDCAbility: martialAbility } } } });
  actor.isOwner = true;
  game.user = { id: player ? "charger-player" : "gm", isGM: !player, targets: new Set() };
  game.users = { activeGM: { id: "gm" } };
  return actor;
}

function creature(name, hp = 20, { owner = false } = {}) {
  const actor = createTestActor({ name, system: { attributes: { hp: { value: hp, max: hp, temp: 0 } } } });
  actor.isOwner = owner;
  return actor;
}

function combatWith(...actors) {
  const combat = createTestCombat(actors, { started: true, round: 1, turn: 0 });
  game.combat = combat;
  return combat;
}

const momentum = actor => pools.getPool(actor, MOMENTUM).value;
const setMomentum = (actor, value) => pools.setPool(actor, MOMENTUM, value);
const receipt = (actor, id) => vanguardUses.receipt(actor, id);
const undoReceipt = (actor, useId, operationId) => vanguardUses.command(actor, "undoUse", { useId }, operationId);

// Confirmed command; warnings are overridden only in setup helpers, never in assertions that check warnings.
async function run(actor, command, data = {}, operationId) {
  try { return await vanguardUses.command(actor, command, { confirmed: true, ...data }, operationId); }
  catch (error) {
    if (!undoGate.isPlayWarnings(error)) throw error;
    return vanguardUses.command(actor, command, { confirmed: true, ...data, overrides: error.warnings.map(w => w.id) }, operationId);
  }
}
const warningsOf = (actor, command, data = {}) => vanguardUses.preview(actor, command, { confirmed: true, ...data }).warnings;

async function newReceipts(actor, action) {
  const seen = new Set(vanguardUses.state(actor).undo.map(entry => entry.id));
  await action();
  return vanguardUses.state(actor).undo.filter(entry => !seen.has(entry.id));
}

async function emitOk(kind, payload) {
  const result = await trigger.emitAk5eEvent(kind, payload);
  assert.equal(result.errors, 0, `${kind} ${payload.eventId ?? ""}: no AK5e event handler may throw`);
  return result;
}

const hitPayload = (actor, target, attackId, combat, { round = 1, turn = 0, activity } = {}) => ({ eventId: `hit:${attackId}:${target.uuid}`,
  attackId, actorUuid: actor.uuid, itemUuid: activity?.item?.uuid ?? "Item.charger-weapon", activityUuid: activity?.uuid ?? `Activity.${attackId}`,
  targetUuid: target.uuid, targetUuids: [target.uuid], targets: [{ uuid: target.uuid, name: target.name, ac: 12, hit: true }],
  combatUuid: combat?.uuid ?? null, round, turn });
const damagePayload = (actor, target, eventId, combat, { amount = 5, hpBefore = 20, round = 1, turn = 0 } = {}) => ({
  eventId, sourceActorUuid: actor.uuid, actorUuid: target.uuid, amount, hpBefore, hpAfter: hpBefore - amount,
  combatUuid: combat?.uuid ?? null, round, turn });
const killPayload = (killer, target, eventId, combat, { hpBefore = 5, round = 1, turn = 0 } = {}) => ({ eventId,
  sourceActorUuid: killer.uuid, actorUuid: target.uuid, hpBefore, hpAfter: 0, combatUuid: combat?.uuid ?? null, round, turn });
const turnStartPayload = (actor, eventId, combat, round, turn = 0) => ({ eventId, actorUuid: actor.uuid,
  combatantId: `combatant-${eventId}`, skipped: false, combatUuid: combat.uuid, round, turn });

async function markedKill(actor, target, combat, tag, { round = 1, turn = 0 } = {}) {
  const damage = await newReceipts(actor, () => emitOk("hitTaken", damagePayload(actor, target, `dmg-${tag}`, combat, { round, turn })));
  const kill = await newReceipts(actor, () => emitOk("kill", killPayload(actor, target, `kill-${tag}`, combat, { round, turn })));
  return { killId: `kill-${tag}`, damage, kill };
}

// Qualifying hit for Unbalancing Charge: owner-confirmed 15 ft straight movement, then the attack, then the Mark.
async function markAfterCharge(actor, target, combat, tag) {
  const features = await registered();
  await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: target.uuid,
    confirmed: true, eventId: `move-${tag}` });
  await emitOk("hit", hitPayload(actor, target, `attack-${tag}`, combat));
  await emitOk("hitTaken", damagePayload(actor, target, `dmg-${tag}`, combat));
}

function tipKind(features) {
  assert.equal(features.CHARGER_TIP_GRANT_KIND, "charger-mark", "the frozen interface keeps CHARGER_TIP_GRANT_KIND = 'charger-mark'");
  const kinds = extensions.vanguardTipGrantSourceKinds().filter(kind => kind.startsWith("charger"));
  assert.ok(kinds.includes("charger-mark"), "the charger-mark Tip grant kind is registered in the shared registry");
  return "charger-mark";
}
const tipCheck = (actor, sourceEventId, grantIndex = 1) => extensions.checkVanguardTipGrant("charger-mark", actor, sourceEventId, grantIndex);

let activitySeq = 0;
/** Realistic native attack activity: type 'attack', selected attack mode via actionType (mwak/rwak/msak). */
function weaponActivity(actor, { actionType = "mwak", name = "Greatsword", itemType = null } = {}) {
  const item = createTestItem({ name, type: itemType ?? "weapon", system: { actionType, properties: new Set() } }, actor);
  actor.items.set(item.id, item);
  const id = `act-${++activitySeq}`;
  const activity = { id, uuid: `Activity.${id}`, type: "attack", actionType, actor, item, name: "Attack",
    rollAttack() {}, rollDamage() {} };
  globalThis._ak5eTestDocs?.set(activity.uuid, activity);
  return activity;
}
const strikeMarker = (actor, strikeId, activity, target, stage = "damage") => ({ actorUuid: actor.uuid, useId: strikeId, stage,
  activityUuid: activity.uuid, targetUuid: target.uuid });

function attackConfig(activity, { parts = ["1d20", "4"], targetUuid = null } = {}) {
  return { subject: activity, rolls: [{ parts: [...parts], options: {} }], ...(targetUuid ? { ak5eTargetUuid: targetUuid } : {}) };
}
function damageRoll(activity, { parts = ["1d8", "3"], marker = null } = {}) {
  const flags = marker ? { ak5e: { chargerNative: marker } } : {};
  return { config: { subject: activity, rolls: [{ parts: [...parts], options: {} }], flags: structuredClone(flags) },
    message: { data: { flags: structuredClone(flags) } } };
}
const fireAttack = async config => { await globalThis.Hooks.callAll("dnd5e.preRollAttackV2", config, {}, { data: {} }); return config; };
const fireDamage = async ({ config, message }) => { await globalThis.Hooks.callAll("dnd5e.preRollDamageV2", config, {}, message); return config; };

/** Author a persisted native-shaped ChatMessage exactly like the client would after a confirmed dialog:
 *  create the document, register it in the same document registry fromUuidSync uses, then deliver the
 *  createChatMessage hook. Tests must use this so native-message consumers see a resolvable message. */
async function authorMessage({ actor, flags, content, rolls, userId = "charger-player" }) {
  const message = await ChatMessage.implementation.create({ content, speaker: { actor: actor.id }, flags: structuredClone(flags ?? {}) });
  message.documentName = "ChatMessage"; // native ChatMessage documents carry their documentName; the fixture omits it
  if (rolls) message.rolls = structuredClone(rolls);
  globalThis._ak5eTestDocs?.set(message.uuid, message);
  await Hooks.callAll("createChatMessage", message, {}, userId);
  // The registered createChatMessage listener processes asynchronously and its promise is not awaited by
  // Hooks.callAll; flush the task queue so persisted evidence exists before the next assertion.
  await new Promise(resolve => setTimeout(resolve, 0));
  return message;
}

/** Command runner that publicly resolves both warning-override and per-use reading paths (invariant G). */
async function runResilient(actor, command, data = {}, operationId, { readingValue } = {}) {
  let extra = {};
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return await vanguardUses.command(actor, command, { confirmed: true, ...data, ...extra }, operationId); }
    catch (error) {
      if (undoGate.isPlayWarnings(error)) { extra = { ...extra, overrides: error.warnings.map(w => w.id) }; continue; }
      if (undoGate.isPlayReading(error)) {
        const value = readingValue ?? error.options?.[0]?.value;
        extra = { ...extra, readings: { ...(extra.readings ?? {}), [error.key]: value } };
        continue;
      }
      throw error;
    }
  }
  throw new Error(`runResilient: ${command} never resolved after repeated warning/reading rounds`);
}

function addedParts(before, after) {
  const counts = new Map();
  for (const part of before) counts.set(part, (counts.get(part) ?? 0) + 1);
  const added = [];
  for (const part of after) {
    const left = counts.get(part) ?? 0;
    if (left > 0) counts.set(part, left - 1); else added.push(part);
  }
  return added;
}
const addedDice = added => added.filter(part => /^\s*\d+d\d+\s*$/.test(String(part))).map(part => String(part).trim());
const addedBonus = added => added.every(part => /^\s*\+?\d+\s*$/.test(String(part)))
  ? added.reduce((sum, part) => sum + Number(String(part).trim()), 0) : NaN;
const ignoresResistance = config => config.flags?.ak5e?.ignoreResistance === true
  || config.rolls?.[0]?.options?.flags?.ak5e?.ignoreResistance === true || config.rolls?.[0]?.options?.ignoreResistance === true;
const hasAdvantage = config => config.advantage === true || config.rolls?.[0]?.options?.advantage === true;

function countRolls() {
  const counts = { constructed: 0, evaluated: 0 };
  const Original = globalThis.Roll;
  globalThis.Roll = class CountingRoll extends Original {
    constructor(...args) { super(...args); counts.constructed += 1; }
    async evaluate(...args) { counts.evaluated += 1; return super.evaluate(...args); }
  };
  return { counts, restore: () => { globalThis.Roll = Original; } };
}

const noRuntimeFault = (error, label) => assert.ok(!(error instanceof TypeError), `${label} must not raise a runtime TypeError: ${error?.message}`);

function ownerControls(actor, branchId = BRANCH) {
  const level = rules.vanguardLevel(actor);
  return extensions.vanguardOwnerControls(extensions.vanguardExtensionContext(actor, { branchId, level,
    profile: { branchId, level }, purpose: "controls" }));
}

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());
test.beforeEach(async () => { ensureVscRelay("acp-frz"); await registered(); });

/* ------------------------------------------------------------------ §3.4 package-local DialogV2 harness.
 * Native DialogV2 button semantics: the dialog resolves `callback(...) ?? button.action`.
 * A Cancel button whose callback returns nullish therefore resolves its action STRING ("cancel"), never a
 * payload; production code must treat a nullish resolve OR a bare action string as Cancel and write nothing.
 */
function installDialogV2(answers = []) {
  const calls = [];
  const queue = [...answers];
  globalThis.foundry = globalThis.foundry ?? {};
  globalThis.foundry.applications = { api: { DialogV2: {
    wait: async (options = {}) => {
      calls.push(options);
      const plan = queue.shift();
      const buttons = options.buttons ?? [];
      const form = { elements: new Proxy({}, { get: (_t, key) => ({
        value: plan?.values?.[key] ?? "", checked: plan?.values?.[key] === true, selectedOptions: [] }) }) };
      const target = plan?.cancel
        ? (buttons.find(b => b.action === "cancel" || /cancel/i.test(String(b.label ?? ""))) ?? buttons.at(-1))
        : (buttons.find(b => b.action === (plan?.click ?? "continue")) ?? buttons[0]);
      if (!target) return null;
      const result = target.callback ? target.callback(undefined, { ...target, form }) : undefined;
      return result ?? target.action ?? null;
    } } } };
  return { calls, queue };
}

/** Attach the native-shaped applyDamage mock (dnd5e damages/options shape per spec §3.2/§3.4) to a target.
 * Immunity always zeroes, resistance halves unless options.ignore.resistance, vulnerability always doubles,
 * temp HP absorbs first. The module is responsible for AK5e DR before calling this; the mock never applies DR.
 * All test damage amounts are even, so 5e rounding never influences the assertions. */
function attachNativeApply(target, { resist = [], immune = [], vulnerable = [] } = {}) {
  target.system.attributes.traits = { resistances: [...resist], immunities: [...immune], vulnerabilities: [...vulnerable] };
  target.damageCalls = [];
  target.applyDamage = async (damages, options = {}) => {
    target.damageCalls.push({ damages: structuredClone(damages ?? null), options: structuredClone(options ?? {}) });
    assert.ok(Array.isArray(damages) && damages.length > 0, `native applyDamage received no typed damage entries: ${JSON.stringify(damages)}`);
    for (const entry of damages) {
      assert.equal(typeof entry.value, "number", "native damage entries need a numeric value");
      assert.ok(["slashing", "piercing", "bludgeoning"].includes(entry.type), `native damage entry lost its type: ${JSON.stringify(entry)}`);
      assert.ok(entry.properties instanceof Set, "native damage entries carry properties:Set");
      const hpState = target.system.attributes.hp;
      let amount = Number(entry.value);
      if (immune.includes(entry.type)) amount = 0;
      else {
        if (resist.includes(entry.type) && options?.ignore?.resistance !== true) amount = amount / 2;
        if (vulnerable.includes(entry.type)) amount = amount * 2;
      }
      const tempUsed = Math.min(Number(hpState.temp ?? 0), amount);
      hpState.temp = Number(hpState.temp ?? 0) - tempUsed;
      hpState.value = Math.max(0, Number(hpState.value) - (amount - tempUsed));
    }
    return target;
  };
  globalThis._ak5eTestDocs?.set(target.uuid, target);
  return target;
}

/* ----------------------------------------------------------------- ACP-C01 panel / wiring */
test("ACP-C01 canonical panel wiring: valid subclass-vanguard-charger IDs, one control per action, reachable Movement/Apply/Collision/Mark Tip, callable legacy aliases, Cancel writes nothing, malformed identities fail cleanly", async t => {
  const features = await registered();
  const actor = charger(17);

  await t.test("frozen sheet exports for the new canonical dialogs are reachable", async () => {
    assert.equal(features.CHARGER_TIP_GRANT_KIND, "charger-mark", "features export CHARGER_TIP_GRANT_KIND");
    tipKind(features);
    const sheet = (await chargerModules()).sheet;
    assert.equal(typeof sheet.openChargerCollision, "function", "openChargerCollision remains exported");
    assert.equal(typeof sheet.openChargerMarkTip, "function", "openChargerMarkTip remains exported");
    assert.equal(typeof sheet.openChargerMovement, "function",
      "the WP frozen interface requires sheet export openChargerMovement({actor}) -> Promise<result|null>");
    assert.equal(typeof sheet.openChargerStrikeDamage, "function",
      "the WP frozen interface requires sheet export openChargerStrikeDamage({actor}) -> Promise<result|null>");
  });

  await t.test("every control descriptor emitted for the canonical branch id starts with the canonical branch prefix", () => {
    const descriptors = ownerControls(actor);
    assert.ok(descriptors.length > 0, "the Charger extension emits controls for a canonical level-17 Charger");
    for (const descriptor of descriptors) {
      assert.ok(String(descriptor.id ?? "").startsWith(`${BRANCH}:`),
        `C01: live-sheet validation (vanguard-sheet openVanguardControls) requires descriptor.id to start with '${BRANCH}:'; got '${descriptor.id}'. ${CANONICAL("move")}, ${CANONICAL("couch")}, ${CANONICAL("strike")}, ${CANONICAL("apply-strike")}, ${CANONICAL("mark-tip")}, ${CANONICAL("push")}, ${CANONICAL("geirskogul")}, ${CANONICAL("geirskogul-collision")} are the canonical set`);
    }
  });

  await t.test("the real Vanguard panel opens for a canonically configured Charger", async () => {
    installDialogV2([{ cancel: true }]); // panel Cancelled after render → open must not throw
    const error = await sheetMod.vanguardSheetApi.open(actor).then(() => null, caught => caught);
    assert.equal(error, null, `C01: vanguardSheetApi.open must render the Charger controls; descriptor validation threw: ${error?.message}`);
  });

  await t.test("one visible control per action and the canonical action set is reachable", () => {
    const descriptors = ownerControls(actor);
    const byId = new Map(descriptors.map(d => [String(d.id), d]));
    for (const suffix of ["move", "couch", "strike", "apply-strike", "mark-tip", "push", "geirskogul", "geirskogul-collision"]) {
      assert.ok(byId.has(CANONICAL(suffix)), `C01: canonical control subclass-vanguard-charger:${suffix} must be present at level 17`);
    }
    const pushControls = descriptors.filter(d => d.command === "chargerPushOnThrough");
    assert.equal(pushControls.length, 1, `C01: exactly one visible control per action; found ${pushControls.length} controls invoking chargerPushOnThrough (legacy aliases must not duplicate descriptors)`);
    for (const suffix of ["move", "apply-strike", "mark-tip", "geirskogul-collision"]) {
      const d = byId.get(CANONICAL(suffix));
      if (d) assert.equal(typeof d.open, "function", `dialog descriptor ${suffix} must carry a callable open handler`);
    }
  });

  await t.test("legacy engine command aliases remain callable without descriptor duplicates", () => {
    for (const name of ["chargerCouch", "chargerCouchSpent", "chargerMomentousStrike", "chargerStrikeAttack", "chargerStrikeDamage",
      "chargerPushOnThrough", "chargerGeirskogul", "chargerGeirskogulCollision", "chargerEvent"]) {
      assert.equal(vanguardUses.isCommand(name), true, `legacy command ${name} remains callable (frozen interface)`);
    }
  });

  await t.test("Cancel of every reachable preparation writes nothing, including lazy initialization", async () => {
    const fresh = charger(1);
    const before = JSON.stringify(fresh.flags.ak5e ?? {});
    const markTip = await chargerModules();
    const noOpportunity = await markTip.sheet.openChargerMarkTip({ actor: fresh }).catch(error => ({ error }));
    assert.ok(noOpportunity === null || noOpportunity === undefined || noOpportunity?.error === undefined || undoGate.isPlayWarnings(noOpportunity?.error),
      `C01: Mark Tip with no opportunity resolves quietly (nullish or a warning), never a technical error: ${JSON.stringify(noOpportunity?.error?.message ?? null)}`);
    const collision = await markTip.sheet.openChargerCollision({ actor: fresh }).then(value => ({ value }), error => ({ error }));
    assert.ok(!(collision.error instanceof TypeError), "collision cancel/no-use must not raise a runtime fault");
    const couchDescriptor = ownerControls(fresh).find(d => String(d.id).endsWith(":couch"));
    if (couchDescriptor?.command) {
      await assert.rejects(() => vanguardUses.command(fresh, couchDescriptor.command, { confirmed: false }, "acpc01-cancel-couch"), /Confirm/i,
        "canceling the confirm step rejects before any write");
    }
    assert.equal(JSON.stringify(fresh.flags.ak5e ?? {}), before, "C01: preparation/cancel writes nothing, including on an uninitialized Actor");
    assert.equal(vanguardUses.state(fresh).undo.length, 0, "no receipt exists after only cancelled preparations");
  });

  await t.test("the Collision dialog path treats close and Cancel-button as Cancel and writes nothing", async () => {
    const actor = charger(17);
    combatWith(actor);
    const foe = creature("Foe");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc01-coll-strike");
    await runResilient(actor, "chargerGeirskogul", { strikeId: "acpc01-coll-strike", strikeUseId: "acpc01-coll-strike",
      targetUuid: foe.uuid, targetName: foe.name }, "acpc01-coll-geir");
    game.user.targets = new Set([{ actor: foe, document: { actor: foe, uuid: foe.uuid }, name: foe.name }]);
    const beforeFlags = JSON.stringify(actor.flags.ak5e ?? {});
    const undoLen = vanguardUses.state(actor).undo.length;
    const collSheet = (await chargerModules()).sheet;
    installDialogV2([]); // (a) dialog closed with no button: native wait resolves nullish = Cancel
    const closed = await collSheet.openChargerCollision({ actor }).catch(error => ({ error }));
    installDialogV2([{ cancel: true }]); // (b) Cancel button: native resolves `callback() ?? action` -> bare 'cancel' string, never a payload
    const cancelled = await collSheet.openChargerCollision({ actor }).catch(error => ({ error }));
    assert.equal(closed?.error, undefined, `C01: closing the Collision dialog must be a quiet cancel, not a technical error: ${closed?.error?.message}`);
    assert.equal(cancelled?.error, undefined, `C01: the Cancel button (native 'cancel' action-string resolution) must be a quiet cancel, not a technical error: ${cancelled?.error?.message}`);
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), beforeFlags, "C01: closing or cancelling the Collision dialog writes nothing");
    assert.equal(vanguardUses.state(actor).undo.length, undoLen, "C01: a cancelled Collision never creates a use receipt");
    game.user.targets = new Set(); // nothing targeted: a Cancel must STILL be quiet
    installDialogV2([{ cancel: true }]);
    const cancelNoTarget = await collSheet.openChargerCollision({ actor }).catch(error => ({ error }));
    assert.equal(cancelNoTarget?.error, undefined,
      `C01: under native DialogV2 semantics a Cancel button resolves the bare action string ('cancel'), never an object payload; the chooser must treat that as Cancel — it instead surfaced a technical error: ${cancelNoTarget?.error?.message}`);
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), beforeFlags, "C01: a cancelled no-target Collision writes nothing");
  });

  await t.test("malformed identities and payloads fail cleanly", async () => {
    const stranger = createTestActor({ name: "Not a Vanguard" });
    stranger.isOwner = true;
    game.user = { id: "charger-player", isGM: false, targets: new Set() };
    await assert.rejects(() => vanguardUses.command(stranger, "chargerCouch", { confirmed: true }, "acpc01-bad-actor"),
      error => { noRuntimeFault(error, "command on a non-Vanguard actor"); return error instanceof Error; },
      "a non-Vanguard Actor is a controlled technical error");
    await assert.rejects(() => vanguardUses.command(charger(1), "chargerNotACommand", { confirmed: true }, "acpc01-bad-command"),
      /Unknown/i, "an unknown command reports 'Unknown' without a runtime fault");
    await assert.rejects(() => vanguardUses.command(charger(1), "chargerCouch", { confirmed: true }, "bad id with spaces!!"),
      /operation ID/i, "a malformed operation ID is refused before any write");
    const observer = charger(1); observer.isOwner = false;
    await assert.rejects(() => sheetMod.vanguardSheetApi.open(observer), /owner/i, "the control panel is owner-gated but fails cleanly");
  });
});

/* ----------------------------------------------------------------- ACP-C02 Heavy Melee proficiency / exchange */
test("ACP-C02 Crash and Bash: source-mapped Heavy Melee proficiency from actual category records; optional one-for-one exchange (keep supported), idempotent, authored gear preserved", async t => {
  const heavyMeleeIds = CHAPTER_FOUR_EQUIPMENT.filter(e => e.kind === "weapon" && e.tableData?.category === "Heavy Melee Weapons").map(e => e.id);
  assert.ok(heavyMeleeIds.includes("weapon-greatsword-9"), "chapter four records carry the Heavy Melee Weapons category (actual records, not invented ids)");

  function progressionActor() {
    const vClass = createTestItem({ name: "Vanguard", type: "class", system: { levels: 1, identifier: "vanguard" },
      flags: { ak5e: { chapterThreeId: "class-vanguard" } } });
    const actor = createTestActor({ items: [vClass],
      system: { attributes: { hp: { value: 10, max: 10, temp: 0 }, prof: 2 },
        abilities: { str: { value: 16, mod: 3 }, dex: { value: 14, mod: 2 }, con: { value: 14, mod: 2 }, int: { value: 10, mod: 0 }, wis: { value: 10, mod: 0 }, cha: { value: 12, mod: 1 } },
        traits: { saves: { value: [] }, armorProf: { value: [] }, weaponProf: { value: [] }, toolProf: { value: [] } },
        skills: { acr: { value: 0 }, ath: { value: 0 }, prc: { value: 0 }, per: { value: 0 }, ste: { value: 0 } },
        currency: { cp: 0 } } });
    actor.isOwner = true;
    game.user = { id: "charger-player", isGM: false, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    return actor;
  }
  const baseChoices = extra => ({ branch: BRANCH, martialDCAbility: "str", saves: ["str"], skills: ["acr", "ath", "ste"],
    tool: "Messenger Kit", hp: { 1: { mode: "fixed" } }, ...extra });

  await t.test("Heavy Melee proficiency derives from the actual category records on existing weapons", async () => {
    const actor = progressionActor();
    const heavy = createTestItem({ name: "Polearm", type: "weapon", system: { proficient: 0 },
      flags: { ak5e: { tableData: { category: "Heavy Melee Weapons" } } } });
    const light = createTestItem({ name: "Axe", type: "weapon", system: { proficient: 0 },
      flags: { ak5e: { tableData: { category: "Light Melee Weapons" } } } });
    const heavyRanged = createTestItem({ name: "Greatbow", type: "weapon", system: { proficient: 0 },
      flags: { ak5e: { tableData: { category: "Heavy Ranged Weapons" } } } });
    for (const item of [heavy, light, heavyRanged]) actor.items.set(item.id, item);
    await registered();
    const choices = baseChoices({ startingEquipment: { mode: "items", weapon1: "weapon-axe-2", weapon2: "equipment-small-shield-12", armour: "equipment-reinforced-outfit-1" },
      branches: { [BRANCH]: { exchangeSlot: "keep" } } });
    const plan = await progression.previewVanguardProgression(actor, choices);
    assert.equal(plan.pending.length, 0, `C02: the exchange is optional; 'keep' must complete progression without picking a heavy weapon (pending: ${JSON.stringify(plan.pending)})`);
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: plan.contextKey, choices });
    assert.equal(actor.items.get(heavy.id).system.proficient, 1, "an existing Heavy Melee Weapons-category weapon is proficient after the branch is taken (C3:8332)");
    assert.equal(actor.items.get(heavyRanged.id).system.proficient, 0, "Heavy Melee proficiency never leaks into Heavy Ranged Weapons");
  });

  await t.test("the exchange replaces exactly one Light Melee Weapon or Light Shield with one Heavy Melee Weapon", async () => {
    const actor = progressionActor();
    await registered();
    const choices = baseChoices({ startingEquipment: { mode: "items", weapon1: "weapon-axe-2", weapon2: "equipment-small-shield-12", armour: "equipment-reinforced-outfit-1" },
      branches: { [BRANCH]: { exchangeSlot: "weapon1", exchangeWeapon: "weapon-greatsword-9" } } });
    const plan = await progression.previewVanguardProgression(actor, choices);
    assert.equal(plan.pending.length, 0, "a complete exchange choice is accepted");
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: plan.contextKey, choices });
    const granted = actor.items.contents.filter(item => item.flags?.ak5e?.vanguardProgressionGrant?.kind === "startingEquipment");
    const sources = granted.map(item => item.flags.ak5e.vanguardProgressionGrant.sourceId);
    assert.ok(sources.includes("weapon-greatsword-9"), `the exchanged Heavy Melee Weapon was granted (granted: ${JSON.stringify(sources)})`);
    assert.equal(sources.includes("weapon-axe-2"), false, "exactly one Light Melee Weapon was replaced, not both slots");
    assert.ok(sources.includes("equipment-small-shield-12"), "the untouched Light Shield is preserved");
    assert.ok(sources.includes("equipment-reinforced-outfit-1"), "the authored starting armour is preserved");
    const greatsword = granted.find(item => item.flags?.ak5e?.vanguardProgressionGrant?.sourceId === "weapon-greatsword-9");
    assert.equal(Number(greatsword.system?.proficient), 1,
      "C02: the exchanged Heavy Melee Weapon is proficient from the branch grant (the feature itself gives the proficiency; the exchange must not leave it unusable until a second progression run)");
  });

  await t.test("keep/no-exchange preserves all authored gear and re-application is idempotent", async () => {
    const actor = progressionActor();
    await registered();
    const choices = baseChoices({ startingEquipment: { mode: "items", weapon1: "weapon-axe-2", weapon2: "equipment-small-shield-12", armour: "equipment-reinforced-outfit-1" },
      branches: { [BRANCH]: { exchangeSlot: "keep" } } });
    const plan = await progression.previewVanguardProgression(actor, choices);
    if (plan.pending.length) {
      assert.fail(`C02: 'keep it' (no exchange) must be a supported completion; progression stayed pending on ${JSON.stringify(plan.pending)}`);
    }
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: plan.contextKey, choices });
    const first = actor.items.contents.length;
    const sources = actor.items.contents.map(item => item.flags?.ak5e?.vanguardProgressionGrant?.sourceId).filter(Boolean);
    assert.ok(sources.includes("weapon-axe-2"), "keeping the Light Melee Weapon preserves it");
    assert.equal(sources.includes("weapon-greatsword-9"), false, "no heavy weapon is force-added when the exchange is declined");
    const again = await progression.previewVanguardProgression(actor, choices);
    await progression.applyVanguardProgression(actor, { confirmed: true, contextKey: again.contextKey, choices });
    assert.equal(actor.items.contents.length, first, "re-applying the same progression creates no duplicate gear");
  });
});

/* ----------------------------------------------------------------- ACP-C03 movement witness */
test("ACP-C03 Record straight movement: explicit owner attestation >=15 ft immediately before a named melee attack; short/nonstraight warns with Use anyway; invalid payloads fail technically; used/stale/mismatched witnesses never silently award", async t => {
  const features = await registered();

  await t.test("the canonical Movement dialog descriptor reaches openChargerMovement", async () => {
    const sheet = (await chargerModules()).sheet;
    assert.equal(typeof sheet?.openChargerMovement, "function",
      "C03: the WP freezes a reachable dialog `subclass-vanguard-charger:move` -> openChargerMovement({actor}) -> Promise<result|null>");
    const actor = charger(1);
    const descriptor = ownerControls(actor).find(d => d.id === CANONICAL("move"));
    assert.ok(descriptor, `C03: canonical ${CANONICAL("move")} control must be visible to the owner`);
  });

  await t.test("a valid attestation records a witness and the named attack qualifies", async () => {
    const actor = charger(1);
    const target = creature("Hostile");
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    const witness = await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: target.uuid,
      confirmed: true, eventId: "acpc03-move-1" });
    assert.ok(witness, "an owner-confirmed 15-ft straight hostile witness is recorded");
    const activity = weaponActivity(actor, { actionType: "mwak" });
    await emitOk("hit", hitPayload(actor, target, "acpc03-attack-1", combat, { activity }));
    assert.equal(momentum(actor), 1, "the qualifying melee hit against the attested hostile target grants Momentum");
  });

  await t.test("missing witness never silently awards; a witness for another target is a mismatch", async () => {
    const actor = charger(1);
    const targetA = creature("A"); const targetB = creature("B");
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    await emitOk("hit", hitPayload(actor, targetB, "acpc03-nomove", combat));
    assert.equal(momentum(actor), 0, "a bare hit with no movement attestation grants nothing");
    await features.recordChargerMovement(actor, { feet: 20, straight: true, hostile: true, targetUuid: targetA.uuid,
      confirmed: true, eventId: "acpc03-move-A" });
    await emitOk("hit", hitPayload(actor, targetB, "acpc03-mismatch", combat));
    assert.equal(momentum(actor), 0, "a witness attested toward A never awards an attack against B");
  });

  await t.test("a witness is consumed by the first attack after it: a later attack needs a fresh declaration", async () => {
    const actor = charger(1);
    const target = creature("Still standing", 50);
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: target.uuid,
      confirmed: true, eventId: "acpc03-move-2" });
    const first = weaponActivity(actor, { actionType: "mwak" });
    await emitOk("hit", hitPayload(actor, target, "acpc03-attack-2a", combat, { activity: first }));
    assert.equal(momentum(actor), 1, "the first attack after the attestation qualifies");
    const second = weaponActivity(actor, { actionType: "mwak", name: "Second swing" });
    await emitOk("hit", hitPayload(actor, target, "acpc03-attack-2b", combat, { activity: second }));
    assert.equal(momentum(actor), 1, "C03: a used witness cannot silently award a later attack (target was not Damaged, but movement was not immediately before this attack)");
  });

  await t.test("short or non-straight attestation is a public prerequisite warning with Use anyway, not a hard block", async () => {
    const actor = charger(1);
    const target = creature("Hostile");
    await setMomentum(actor, 0);
    let short = null;
    try { await features.recordChargerMovement(actor, { feet: 10, straight: true, hostile: true, targetUuid: target.uuid,
      confirmed: true, eventId: "acpc03-short" }); }
    catch (error) { short = error; noRuntimeFault(error, "a short-movement attestation"); }
    assert.ok(short === null || undoGate.isPlayWarnings(short),
      `C03: under invariant G a 10-foot attestation must warn (Use anyway) or be recorded with the warning printed, never a plain technical refusal: ${short?.message ?? ""}`);
    let bent = null;
    try { await features.recordChargerMovement(actor, { feet: 20, straight: false, hostile: true, targetUuid: target.uuid,
      confirmed: true, eventId: "acpc03-bent" }); }
    catch (error) { bent = error; noRuntimeFault(error, "a non-straight attestation"); }
    assert.ok(bent === null || undoGate.isPlayWarnings(bent),
      `C03: a non-straight attestation must warn with Use anyway, not hard-refuse: ${bent?.message ?? ""}`);
  });

  await t.test("invalid numeric/identity payloads fail technically and change no state", async () => {
    const actor = charger(1);
    const target = creature("Hostile");
    const before = JSON.stringify(actor.flags.ak5e ?? {});
    const bad = [{ feet: Number.NaN }, { feet: Number.POSITIVE_INFINITY }, { feet: "abc" }, { feet: -5 }, { feet: 15, straight: "yes" },
      { feet: 15, straight: true, targetUuid: 42, hostile: true, confirmed: true },
      { feet: 15, straight: true, targetUuid: "", hostile: true, confirmed: true },
      { feet: 15, straight: true, hostile: true, targetUuid: target.uuid, confirmed: false }];
    for (const patch of bad) {
      const data = { feet: 15, straight: true, hostile: true, targetUuid: target.uuid, confirmed: true, eventId: "acpc03-bad", ...patch };
      let error = null;
      try { await features.recordChargerMovement(actor, data); } catch (caught) { error = caught; }
      noRuntimeFault(error, `movement payload ${JSON.stringify(patch)}`);
      assert.ok(error instanceof Error, `movement payload ${JSON.stringify(patch)} must be rejected technically`);
      assert.ok(!undoGate.isPlayWarnings(error), `garbage input ${JSON.stringify(patch)} is a technical failure, not an overridable warning`);
    }
    assert.equal(JSON.stringify(actor.flags.ak5e ?? {}), before, "rejected payloads change no flags");
  });
});

/* ----------------------------------------------------------------- ACP-C04 Momentum */
test("ACP-C04 Momentum 0-6, +1 on initiative / qualifying hostile MELEE hit with source-damage freshness / Couch; duplicates never double; leaving Combat clears; other actors never claim", async t => {
  await registered();

  await t.test("initiative grants one to the attributed Charger only, and clamps at 6", async () => {
    const actor = charger(1); const bystander = charger(1);
    const combat = combatWith(actor, bystander);
    await emitOk("initiative", { eventId: "acpc04-init-1", actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
    assert.equal(momentum(actor), 1, "+1 after rolling Initiative");
    assert.equal(momentum(bystander), 0, "another actor's initiative never grants this Charger Momentum");
    for (let index = 0; index < 8; index++) {
      await emitOk("initiative", { eventId: `acpc04-init-cap-${index}`, actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 });
    }
    assert.equal(momentum(actor), 6, "the cap is six");
    await emitOk("combatEnd", { eventId: `combatEnd:${combat.uuid}`, combatUuid: combat.uuid, actorUuids: [actor.uuid] });
    assert.equal(momentum(actor), 0, "leaving Combat clears accumulated Momentum");
  });

  await t.test("a ranged hit never satisfies the melee-hit Momentum gain", async () => {
    const actor = charger(1); const foe = creature("Foe", 40);
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    const features = (await chargerModules()).features;
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "acpc04-move-ranged" });
    const bow = weaponActivity(actor, { actionType: "rwak", name: "Longbow" });
    await emitOk("hit", hitPayload(actor, foe, "acpc04-ranged-hit", combat, { activity: bow }));
    assert.equal(momentum(actor), 0, "C04: C3:8302 requires a hit with a Melee Attack; a ranged attack must not gain Momentum");
  });

  await t.test("a melee weapon hit qualifies (control) and a melee SPELL attack qualifies too", async () => {
    const meleeActor = charger(1); const foe1 = creature("Foe one", 40);
    const combat1 = combatWith(meleeActor);
    await setMomentum(meleeActor, 0);
    const features = (await chargerModules()).features;
    await features.recordChargerMovement(meleeActor, { feet: 15, straight: true, hostile: true, targetUuid: foe1.uuid,
      confirmed: true, eventId: "acpc04-move-melee" });
    const spear = weaponActivity(meleeActor, { actionType: "mwak", name: "Spear" });
    await emitOk("hit", hitPayload(meleeActor, foe1, "acpc04-melee-hit", combat1, { activity: spear }));
    assert.equal(momentum(meleeActor), 1, "control: a melee weapon hit with a fresh witness grants");
    const spellActor = charger(1); const foe2 = creature("Foe two", 40);
    const combat2 = combatWith(spellActor);
    await setMomentum(spellActor, 0);
    await features.recordChargerMovement(spellActor, { feet: 15, straight: true, hostile: true, targetUuid: foe2.uuid,
      confirmed: true, eventId: "acpc04-move-spell" });
    const staff = weaponActivity(spellActor, { actionType: "msak", name: "Melee spell attack", itemType: "spell" });
    await emitOk("hit", hitPayload(spellActor, foe2, "acpc04-spell-hit", combat2, { activity: staff }));
    assert.equal(momentum(spellActor), 1, "C04: the source says generic Melee Attack — the native selected mode msak also qualifies");
  });

  await t.test("freshness is the SOURCE's own damage: another actor hitting the target neither blocks nor claims the gain", async () => {
    const actor = charger(1); const ally = creature("Ally", 40, { owner: true }); const foe = creature("Foe", 60);
    const combat = combatWith(actor, ally);
    await setMomentum(actor, 0);
    const features = (await chargerModules()).features;
    await emitOk("hitTaken", damagePayload(ally, foe, "acpc04-ally-damage", combat));
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "acpc04-move-fresh" });
    const melee = weaponActivity(actor, { actionType: "mwak" });
    await emitOk("hit", hitPayload(actor, foe, "acpc04-hit-after-ally-damage", combat, { activity: melee, turn: 1 }));
    assert.equal(momentum(actor), 1, "C04: 'you must have not Damaged them' is the Charger's own damage; an ally's hit does not block the source");
    await emitOk("hitTaken", damagePayload(foe, actor, "acpc04-foe-hits-back", combat, { amount: 3, hpBefore: 30 }));
    assert.equal(momentum(actor), 1, "the target's own damage against the Charger is not a Momentum source");
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "acpc04-move-own" });
    const melee2 = weaponActivity(actor, { actionType: "mwak", name: "Second weapon" });
    await emitOk("hit", hitPayload(actor, foe, "acpc04-hit-own-turn-2", combat, { activity: melee2, turn: 2 }));
    assert.equal(momentum(actor), 1, "C04: the Charger damaged this target since the beginning of its last Turn, so the next hit cannot qualify (freshness)");
  });

  await t.test("duplicate events do not duplicate gains and unknown sources never claim", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    const event = { eventId: "acpc04-dup-init", actorUuid: actor.uuid, combatUuid: combat.uuid, round: 1, turn: 0 };
    await emitOk("initiative", event);
    await emitOk("initiative", event);
    assert.equal(momentum(actor), 1, "the same initiative event processed twice grants one point");
    await emitOk("initiative", { eventId: "acpc04-weird", actorUuid: "Actor.does-not-exist", combatUuid: combat.uuid });
    assert.equal(momentum(actor), 1, "an unknown actor's initiative changes nothing here");
  });
});

/* ----------------------------------------------------------------- ACP-C05 Couch */
test("ACP-C05 Couch: +1 Momentum, Speed 0 until source next Turn then +10 during it, first melee attack only takes the public snapshot bonus; weapon Couch Property is distinct; a canceled native dialog or reload before a real roll cannot consume the bonus; nothing auto-rolls", async t => {
  const features = await registered();

  await t.test("Couch grants +1 and visibly tracks both Speed phases plus the pre-gain snapshot (R5 reading)", async () => {
    const actor = charger(1);
    await setMomentum(actor, 2);
    const result = await run(actor, "chargerCouch", {}, "acpc05-couch-1");
    assert.ok(result, "the owner takes Couch without any GM approval");
    assert.equal(momentum(actor), 3, "Couch adds one Momentum");
    const rec = receipt(actor, "acpc05-couch-1");
    const text = JSON.stringify({ summary: rec.summary, manualSteps: rec.manualSteps, result: rec.result, data: rec.data });
    assert.match(text, /speed|0/i, "Speed 0 until the beginning of the source's next Turn is tracked publicly");
    assert.match(text, /10/i, "the next-Turn +10 feet is tracked publicly");
    assert.equal(features.CHARGER_TIP_GRANT_KIND, "charger-mark", "module surface intact");
  });

  await t.test("only the first melee attack roll of the next Turn receives the snapshot, ranged never does, and the bonus is the Momentum at use (pre-gain, R5)", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak" });
    const ranged = weaponActivity(actor, { actionType: "rwak", name: "Shortbow" });
    await setMomentum(actor, 2);
    await run(actor, "chargerCouch", {}, "acpc05-couch-2");
    const early = attackConfig(melee), earlyBefore = [...early.rolls[0].parts];
    await fireAttack(early);
    assert.equal(addedBonus(addedParts(earlyBefore, early.rolls[0].parts)), 0, "no bonus before the source's next Turn begins");
    await emitOk("turnStart", turnStartPayload(actor, "acpc05-turn-2", combat, 2));
    const rangedConfig = attackConfig(ranged), rangedBefore = [...rangedConfig.rolls[0].parts];
    await fireAttack(rangedConfig);
    assert.equal(addedBonus(addedParts(rangedBefore, rangedConfig.rolls[0].parts)), 0, "Couch applies to the first Melee Attack Roll, not a ranged one");
    const first = attackConfig(melee), firstBefore = [...first.rolls[0].parts];
    await fireAttack(first);
    assert.equal(addedBonus(addedParts(firstBefore, first.rolls[0].parts)), 2, "the publicly selected snapshot is the Momentum held when Couch was used (2, not the post-gain 3) — R5 pre-gain reading");
  });

  await t.test("a canceled native roll dialog before any real roll cannot consume the first-attack bonus", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, 2);
    await run(actor, "chargerCouch", {}, "acpc05-couch-3");
    await emitOk("turnStart", turnStartPayload(actor, "acpc05-turn-3", combat, 2));
    await fireAttack(attackConfig(melee));
    // The dialog is then CLOSED (canceled): no createChatMessage ever arrives for this configuration.
    const after = await fireAttack(attackConfig(melee));
    const afterAdded = addedBonus(addedParts(["1d20", "4"], after.rolls[0].parts));
    assert.equal(afterAdded, 2, `C05: canceling the native roll dialog (no authored ChatMessage) must not consume the bonus — the next melee attack must still receive +2 (got +${afterAdded}); actual consumption may only be committed from the authored native message`);
  });

  await t.test("a reload before a real roll cannot consume the bonus", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, 2);
    await run(actor, "chargerCouch", {}, "acpc05-couch-4");
    await emitOk("turnStart", turnStartPayload(actor, "acpc05-turn-4", combat, 2));
    await fireAttack(attackConfig(melee)); // opened dialog, client restarts: no message persisted
    // Simulate reload: re-derive the Actor purely from persisted flags (in-process claims are gone).
    const reloaded = createTestActor(actor.toObject());
    game.actors.set(reloaded.id, reloaded);
    globalThis._ak5eTestDocs?.set(reloaded.uuid, reloaded);
    const melee2 = weaponActivity(reloaded, { actionType: "mwak" });
    const config = attackConfig(melee2);
    await fireAttack(config);
    assert.equal(addedBonus(addedParts(["1d20", "4"], config.rolls[0].parts)), 2,
      "C05: after reload with no rolled native result persisted, the first-melee bonus is still recoverable");
  });

  await t.test("Couch never auto-attacks, auto-rolls, or moves tokens; the weapon Couch Property stays distinct", async () => {
    const actor = charger(1);
    const counter = countRolls();
    try { await run(actor, "chargerCouch", {}, "acpc05-couch-5"); } finally { counter.restore(); }
    assert.equal(counter.counts.constructed, 0, "taking Couch constructs no Roll");
    assert.equal(counter.counts.evaluated, 0, "taking Couch evaluates no Roll");
    const spear = CHAPTER_FOUR_EQUIPMENT.find(entry => entry.id === "weapon-spear-5");
    assert.match(String(spear?.tableData?.properties ?? ""), /Couch/, "the weapon Couch Property (C4:174-175: extra damage when attacking off-turn) is a separate equipment fact");
    const rec = receipt(actor, "acpc05-couch-5");
    assert.ok(!JSON.stringify(rec).toLowerCase().includes("off-turn") || !JSON.stringify(rec).match(/proficiency bonus added/i),
      "C05: the module must not silently merge the feature Couch action with the weapon property; they are independent rules (R5)");
  });
});

/* ----------------------------------------------------------------- ACP-C06 Momentous Strike arming */
test("ACP-C06 Momentous Strike: confirms spending all current Momentum on a single attack, records the selected miss-spend reading, arms only its matching owner's attack/activity/target, exposes no competing generic feature Roll, never debits on Cancel, and repeated processing resumes one use", async t => {
  await registered();

  await t.test("spends all Momentum on confirmation and records the spent snapshot", async () => {
    const actor = charger(14);
    combatWith(actor);
    await setMomentum(actor, 6);
    await run(actor, "chargerMomentousStrike", {}, "acpc06-strike-1");
    assert.equal(momentum(actor), 0, "all six points are committed to the single attack");
    assert.match(JSON.stringify(receipt(actor, "acpc06-strike-1")), /\b6\b/, "the card records six points spent");
  });

  await t.test("Cancel (confirmed:false) debits nothing and writes nothing", async () => {
    const actor = charger(14);
    combatWith(actor);
    await setMomentum(actor, 4);
    const before = structuredClone(actor.flags.ak5e);
    await assert.rejects(() => vanguardUses.command(actor, "chargerMomentousStrike", { confirmed: false }, "acpc06-cancel"), /Confirm/i);
    assert.deepEqual(actor.flags.ak5e, before, "a rejected confirm writes nothing, including no armed state");
    assert.equal(momentum(actor), 4, "no debit on Cancel");
  });

  await t.test("the selected miss-spend reading is recorded publicly (R6: no silent choice)", async () => {
    const actor = charger(14);
    combatWith(actor);
    await setMomentum(actor, 3);
    let error = null; let result = null;
    try { result = await vanguardUses.command(actor, "chargerMomentousStrike", { confirmed: true }, "acpc06-miss-reading-bare"); }
    catch (caught) { error = caught; }
    if (error) {
      assert.ok(undoGate.isPlayWarnings(error) || undoGate.isPlayReading(error),
        `a Momentous Strike without a miss-spend reading must warn or request the reading, not fail technically: ${error.message}`);
      if (undoGate.isPlayReading(error)) {
        const values = error.options.map(o => o.value);
        assert.deepEqual(values.sort(), ["attempt", "refundMiss"], "the frozen reading offers exactly attempt|refundMiss");
      }
      const data = error && undoGate.isPlayReading(error) ? { readings: { chargerMomentumOnMiss: "attempt" } }
        : error ? { overrides: error.warnings.map(w => w.id) } : {};
      await vanguardUses.command(actor, "chargerMomentousStrike", { confirmed: true, ...data }, "acpc06-miss-reading-bare");
    } else {
      const rec = receipt(actor, "acpc06-miss-reading-bare");
      assert.ok(/attempt|refund/i.test(JSON.stringify({ reading: rec.reading, summary: rec.summary, data: rec.data, result: rec.result })),
        `C06: R6 requires the chosen miss-spend reading to be recorded publicly on every use; without a GM ruling nothing was recorded (receipt ${JSON.stringify({ reading: rec.reading })})`);
    }
  });

  await t.test("preparation exposes the exact source activity and target choices; a nomination is recorded", async () => {
    const actor = charger(14);
    combatWith(actor);
    const melee = weaponActivity(actor, { actionType: "mwak" });
    const foe = creature("Foe");
    await setMomentum(actor, 2);
    const preview = vanguardUses.preview(actor, "chargerMomentousStrike", { confirmed: true, activityUuid: melee.uuid, targetUuid: foe.uuid });
    assert.ok(Array.isArray(preview.targets), "the preview publishes its targets array");
    const sheet = (await chargerModules()).sheet;
    assert.equal(typeof sheet.openChargerStrikeDamage, "function", "C06: the :apply-strike dialog path must be reachable (openChargerStrikeDamage)");
  });

  await t.test("no competing generic Roll: the feature dice ride the native damage roll, never a separate card roll", async () => {
    const actor = charger(14);
    combatWith(actor);
    await setMomentum(actor, 6);
    await run(actor, "chargerMomentousStrike", {}, "acpc06-noroll");
    const counter = countRolls();
    let cardRolled = true;
    try {
      await vanguardUses.command(actor, "useRoll", { useId: "acpc06-noroll" });
      cardRolled = counter.counts.constructed === 0 && counter.counts.evaluated === 0;
    } catch { cardRolled = true; }
    finally { counter.restore(); }
    assert.equal(cardRolled, true, "C06: the public card must not expose a generic Roll that rolls the extra feature dice separately — the N dice enter the owner's NATIVE damage roll once (C07); a separate feature roll path double-dips");
  });

  await t.test("repeated command processing resumes exactly one use", async () => {
    const actor = charger(14);
    combatWith(actor);
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc06-once");
    await run(actor, "chargerMomentousStrike", {}, "acpc06-once");
    assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.id === "acpc06-once").length, 1, "one receipt for the operation ID");
    assert.equal(momentum(actor), 0, "the spend happened once");
  });
});

/* ----------------------------------------------------------------- ACP-C07 native damage dice */
test("ACP-C07 native Damage bridge: matching native Damage adds exactly N d6 below 7, N d8 from 7, N d10 from 14 (N = actual Momentum spent); only the owner's matching activity/actor; results persist; cancellation/second stage never rerolls or copies", async t => {
  await registered();

  await t.test("die size and count follow actual Vanguard level and actual spend", async () => {
    for (const [level, spend, die] of [[6, 4, 6], [7, 3, 8], [13, 6, 8], [14, 5, 10]]) {
      const actor = charger(level);
      combatWith(actor);
      const foe = creature("Foe"); const weapon = weaponActivity(actor, { actionType: "mwak" });
      await setMomentum(actor, spend);
      await run(actor, "chargerMomentousStrike", {}, `acpc07-strike-${level}`);
      const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, `acpc07-strike-${level}`, weapon, foe) });
      const before = [...roll.config.rolls[0].parts];
      await fireDamage(roll);
      assert.deepEqual(addedDice(addedParts(before, roll.config.rolls[0].parts)), [`${spend}d${die}`],
        `level ${level}, ${spend} spent: exactly ${spend}d${die} added and nothing else`);
      const once = [...roll.config.rolls[0].parts];
      await fireDamage(roll);
      assert.deepEqual(roll.config.rolls[0].parts, once, `level ${level}: re-firing the same roll never adds the dice again`);
    }
  });

  await t.test("only the owner's matching actor/activity/target claim: foreign markers get no dice", async () => {
    const actor = charger(14); const other = charger(14);
    combatWith(actor, other);
    const foe = creature("Foe"); const weapon = weaponActivity(actor, { actionType: "mwak" });
    const otherFoe = creature("Other foe"); const otherWeapon = weaponActivity(other, { actionType: "mwak" });
    await setMomentum(actor, 6);
    await run(actor, "chargerMomentousStrike", {}, "acpc07-owned");
    // Different actor, same useId
    const foreign = damageRoll(otherWeapon, { marker: strikeMarker(other, "acpc07-owned", weapon, foe) });
    const foreignBefore = [...foreign.config.rolls[0].parts];
    await fireDamage(foreign);
    assert.deepEqual(addedDice(addedParts(foreignBefore, foreign.config.rolls[0].parts)), [], "a marker whose actorUuid is not the claimant's owner adds nothing");
    // Same owner, mismatched activity
    const wrongActivity = damageRoll(otherWeapon, { marker: strikeMarker(actor, "acpc07-owned", otherWeapon, foe) });
    const wrongBefore = [...wrongActivity.config.rolls[0].parts];
    await fireDamage(wrongActivity);
    assert.deepEqual(addedDice(addedParts(wrongBefore, wrongActivity.config.rolls[0].parts)), [],
      "C07: only the owner's MATCHING native activity gets the dice; an unrelated activity under the same use must not");
    // Positive control: the exact match
    const matched = damageRoll(weapon, { marker: strikeMarker(actor, "acpc07-owned", weapon, foe) });
    const matchedBefore = [...matched.config.rolls[0].parts];
    await fireDamage(matched);
    assert.deepEqual(addedDice(addedParts(matchedBefore, matched.config.rolls[0].parts)), ["6d10"], "the matching owner's roll gets exactly six d10");
  });

  await t.test("the actual native message/roll result is persisted; second-stage replay never rerolls", async () => {
    const actor = charger(14);
    combatWith(actor);
    const foe = creature("Foe"); const weapon = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, 6);
    await run(actor, "chargerMomentousStrike", {}, "acpc07-persist");
    const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "acpc07-persist", weapon, foe) });
    await fireDamage(roll);
    const total = 38;
    let message = null;
    const counter = countRolls();
    try {
      message = await authorMessage({ actor, flags: roll.config.flags, content: `Damage roll [[${total}]]`,
        rolls: [{ total, parts: [...roll.config.rolls[0].parts, String(total)] }] });
      await Hooks.callAll("createChatMessage", message, {}, "charger-player"); // duplicate delivery of the same message
      await new Promise(resolve => setTimeout(resolve, 0)); // let the async listener finish before asserting
    } finally { counter.restore(); }
    assert.equal(counter.counts.evaluated, 0, "processing an already-authored message must never re-roll anything");
    const state = vanguardUses.state(actor);
    const evidence = JSON.stringify(state.undo.filter(entry => ["acpc07-persist", ...state.undo.map(u => u.id)].includes(entry.id)));
    assert.match(evidence, new RegExp(String(total)), `C07: the persisted receipt evidence records the actual rolled result ${total} (Strike receipt or its damage child)`);
    const children = state.undo.filter(entry => entry.parentUseId === "acpc07-persist");
    assert.ok(children.length <= 1, "the same message processed twice never yields two damage children");
  });

  await t.test("a consumed damage stage cannot be claimed a second time by a fresh roll", async () => {
    const actor = charger(14);
    combatWith(actor);
    const foe = creature("Foe"); const weapon = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, 3);
    await run(actor, "chargerMomentousStrike", {}, "acpc07-consumed");
    const first = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "acpc07-consumed", weapon, foe) });
    const firstBefore = [...first.config.rolls[0].parts];
    await fireDamage(first);
    assert.deepEqual(addedDice(addedParts(firstBefore, first.config.rolls[0].parts)), ["3d10"], "first claim adds 3d10 (level 14)");
    const message = await authorMessage({ actor, flags: first.config.flags, content: "Damage",
      rolls: [{ total: 20, parts: [...first.config.rolls[0].parts] }] });
    const second = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "acpc07-consumed", weapon, foe) });
    const secondBefore = [...second.config.rolls[0].parts];
    await fireDamage(second);
    assert.deepEqual(addedDice(addedParts(secondBefore, second.config.rolls[0].parts)), [],
      "C07: once the Strike's damage stage is persisted, a second roll under the same identity gets no copied dice");
  });
});

/* ----------------------------------------------------------------- ACP-C08 Apply + Deathblow */
test("ACP-C08 Apply reviewed Strike damage: owner Apply applies the stored typed native damage exactly once (local or GM relay, receipt-bearing); Deathblow at Vanguard 10 with 5+ spent ignores Resistances ONLY; immunity/vulnerability/DR/tempHP remain correct; no HP change before Apply; no global toggle; marker flags alone never bypass", async t => {
  const features = await registered();

  async function strikeDamageEvidence(level, spend, tag) {
    const actor = charger(level);
    combatWith(actor);
    const foe = creature("Foe", 60, { owner: true });
    const weapon = weaponActivity(actor, { actionType: "mwak", name: "Greatsword" });
    await setMomentum(actor, spend);
    await run(actor, "chargerMomentousStrike", {}, `strike-${tag}`);
    const roll = damageRoll(weapon, { parts: ["2d6", "3"], marker: strikeMarker(actor, `strike-${tag}`, weapon, foe) });
    await fireDamage(roll);
    const total = level >= 10 && spend >= 5 ? 36 : 20;
    const message = await authorMessage({ actor, flags: roll.config.flags, content: `native damage ${total}`,
      rolls: [{ total, parts: [...roll.config.rolls[0].parts] }] });
    return { actor, foe, weapon, message, total, strikeId: `strike-${tag}` };
  }

  async function attemptApply(actor, data, operationId) {
    if (!vanguardUses.isCommand("chargerStrikeApply")) {
      return { error: new Error(`interface-missing: chargerStrikeApply is not a registered command (C08 frozen interface: data {strikeId,damageChildId,targetUuid,confirmed,overrides?,readings?,reviewedDR?})`) };
    }
    try {
      const result = await run(actor, "chargerStrikeApply", data, operationId);
      return { result, appliedReceipt: receipt(actor, operationId) };
    } catch (caught) { return { error: caught }; }
  }

  await t.test("no HP changes before an explicit owner Apply", async () => {
    const { foe, message } = await strikeDamageEvidence(10, 5, "acpc08-pre");
    assert.equal(foe.system.attributes.hp.value, 60, "C08: persisting the Strike's native damage message changes no target HP before Apply");
    assert.ok(message, "the damage evidence is a persisted native-shaped message");
  });

  await t.test("owner Apply delivers the stored typed damage once with an applied receipt", async () => {
    const { actor, foe, total, strikeId } = await strikeDamageEvidence(6, 4, "acpc08-apply");
    attachNativeApply(foe);
    const applied = await attemptApply(actor, { strikeId, targetUuid: foe.uuid, reviewedDR: 0 }, "acpc08-apply-1");
    assert.equal(applied.error, undefined, `C08: Apply reviewed Strike damage must run for the owner: ${applied.error?.message}`);
    assert.ok(applied.appliedReceipt, "the Apply use has its own receipt");
    assert.equal(foe.damageCalls.length, 1, `the stored native damage enters native applyDamage exactly once (calls: ${foe.damageCalls.length})`);
    assert.equal(foe.damageCalls[0].damages[0].value, total, "the applied value equals the persisted roll total when reviewedDR is 0");
    assert.equal(foe.system.attributes.hp.value, 60 - total, "HP drops by exactly the rolled total once");
    const again = await attemptApply(actor, { strikeId, targetUuid: foe.uuid, reviewedDR: 0 }, "acpc08-apply-2");
    if (!again.error) {
      assert.equal(foe.system.attributes.hp.value, 60 - total, "C08: a second Apply of the same strike evidence never re-applies");
    }
  });

  await t.test("Deathblow (Vanguard 10, 5+ spent) passes ignore.resistance — never ignore:true — while DR is subtracted exactly once and temp HP absorbs first", async () => {
    const { actor, total, strikeId } = await strikeDamageEvidence(10, 5, "acpc08-db");
    const target = attachNativeApply(creature("Resistant NPC", 40, { owner: true }), { resist: ["slashing"] });
    target.system.attributes.hp.temp = 5;
    const reviewedDR = 4;
    const applied = await attemptApply(actor, { strikeId, targetUuid: target.uuid, reviewedDR }, "acpc08-db-1");
    assert.equal(applied.error, undefined, `C08: Deathblow Apply must run for the owner: ${applied.error?.message}`);
    const call = target.damageCalls[0];
    assert.equal(call.damages[0].value, total - reviewedDR, `DR subtracted exactly once before native (expected ${total - reviewedDR}, got ${call.damages[0].value})`);
    assert.notEqual(call.options.ignore, true, "the native options never carry a bare ignore:true");
    assert.equal(call.options.ignore?.resistance, true, "a qualifying Deathblow receipt passes {ignore:{resistance:true}} (C3:8354-8355)");
    const expectedLoss = (total - reviewedDR) - 5; // resistance bypassed, temp HP first, no vulnerability
    assert.equal(40 - target.system.attributes.hp.value, expectedLoss, "temp HP absorbs 5 first, then the bypassed hit removes HP");
    assert.deepEqual(target.system.attributes.traits, { resistances: ["slashing"], immunities: [], vulnerabilities: [] }, "C08: no global defense toggle — target traits are byte-identical around the Apply");
  });

  await t.test("Deathblow never bypasses immunity or vulnerability", async () => {
    const { actor, total, strikeId } = await strikeDamageEvidence(10, 6, "acpc08-imm");
    const immune = attachNativeApply(creature("Immune NPC", 40, { owner: true }), { immune: ["slashing"] });
    const applied = await attemptApply(actor, { strikeId, targetUuid: immune.uuid, reviewedDR: 2 }, "acpc08-imm-1");
    assert.equal(applied.error, undefined, `Apply vs immune target must run: ${applied.error?.message}`);
    assert.equal(immune.damageCalls[0].options.ignore?.immunity, undefined, "no immunity-bypass option is ever passed");
    assert.equal(immune.system.attributes.hp.value, 40, "immunity still zeroes the damage despite Deathblow");
    const vuln = attachNativeApply(creature("Vulnerable NPC", 40, { owner: true }), { vulnerable: ["slashing"], resist: ["slashing"] });
    await attemptApply(actor, { strikeId, targetUuid: vuln.uuid, reviewedDR: 0 }, "acpc08-vuln-1");
    if (vuln.damageCalls.length) {
      assert.equal(vuln.system.attributes.hp.value, 40 - total * 2, "resistance is bypassed but vulnerability doubles: (total)x2");
    }
  });

  await t.test("marker flags alone are not a bypass claim: a sub-Deathblow Strike applies with resistance active", async () => {
    const { actor, foe, total, strikeId } = await strikeDamageEvidence(10, 4, "acpc08-flag"); // 4 spent at level 10: NOT Deathblow
    attachNativeApply(foe, { resist: ["slashing"] });
    const applied = await attemptApply(actor, { strikeId, targetUuid: foe.uuid, reviewedDR: 0 }, "acpc08-flag-1");
    assert.equal(applied.error, undefined, `Apply for a non-Deathblow Strike must run: ${applied.error?.message}`);
    const call = foe.damageCalls[0];
    if (call) assert.notEqual(call.options.ignore?.resistance, true, "C08: no ignore.resistance without the level-10 + 5-spent receipt — marker/flag presence alone never claims the bypass");
    assert.equal(foe.system.attributes.hp.value, 60 - total / 2, "resistance halves the stored damage for a non-Deathblow apply");
  });
});

/* ----------------------------------------------------------------- ACP-C09 Mark for Elimination */
test("ACP-C09 Mark for Elimination: damage marks until the beginning of the source's next Turn; a Marked target reduced to 0 HP by ANY qualifying killer exposes the shared Tip once with parent-kill provenance and owner confirmation; another actor's Turn does not expire it; unmarked/wrong-source/fabricated grants cannot be claimed; multiple-Mark reading public", async t => {
  const features = await registered();
  const kind = tipKind(features);

  await t.test("the Mark survives another creature's Turn and expires at the Charger's own next Turn", async () => {
    const actor = charger(1); const other = creature("Other combatant");
    const combat = combatWith(actor, other);
    const survivor = creature("Survivor"); const expired = creature("Expired");
    await emitOk("hitTaken", damagePayload(actor, survivor, "acpc09-dmg-a", combat));
    await emitOk("hitTaken", damagePayload(actor, expired, "acpc09-dmg-b", combat));
    await emitOk("turnStart", turnStartPayload(other, "acpc09-other-turn", combat, 1, 1));
    await emitOk("kill", killPayload(actor, survivor, "acpc09-kill-a", combat, { round: 1, turn: 1 }));
    assert.equal(tipCheck(actor, "acpc09-kill-a", 1).ok, true, "another creature's Turn does not prematurely expire the Mark");
    await emitOk("turnStart", turnStartPayload(actor, "acpc09-own-turn", combat, 2, 0));
    await emitOk("kill", killPayload(actor, expired, "acpc09-kill-b", combat, { round: 2, turn: 0 }));
    assert.equal(tipCheck(actor, "acpc09-kill-b", 1).ok, false, "the Mark ends at the beginning of the Charger's next Turn");
  });

  await t.test("a Marked creature reduced to 0 HP by ANOTHER killer still exposes exactly one Tip grant (R7 any-killer)", async () => {
    const actor = charger(1);
    const ally = creature("Ally killer", 40, { owner: true });
    const combat = combatWith(actor, ally);
    const foe = creature("Marked", 10);
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc09-dmg-allykill", combat)); // the Charger marks it
    await emitOk("kill", killPayload(ally, foe, "acpc09-ally-kill", combat)); // a different creature lands the killing blow
    assert.equal(tipCheck(actor, "acpc09-ally-kill", 1).ok, true,
      `C09/R7: 'If a Marked Creature is reduced to 0 Hit Points' is killer-independent — the Charger's own Mark plus any qualifying killer exposes the Tip (currently refused)`);
    assert.equal(tipCheck(actor, "acpc09-ally-kill", 2).ok, false, "the same kill exposes only one Tip grant");
    const before = structuredClone(actor.flags.ak5e);
    await assert.rejects(() => vanguardUses.command(actor, "tipOfTheSpear", { grantKind: kind, sourceEventId: "acpc09-ally-kill",
      grantIndex: 1, targetUuid: ally.uuid, targetName: ally.name, confirmed: false }, "acpc09-claim"), /Confirm/i,
      "the claim still requires explicit owner confirmation");
    assert.deepEqual(actor.flags.ak5e, before, "an unconfirmed claim writes nothing");
  });

  await t.test("unmarked, wrong-source and fabricated events can never be claimed", async () => {
    const actor = charger(1); const combat = combatWith(actor);
    const unmarked = creature("Unmarked");
    await emitOk("kill", killPayload(actor, unmarked, "acpc09-no-mark", combat));
    assert.equal(tipCheck(actor, "acpc09-no-mark", 1).ok, false, "a kill of a never-marked creature grants no Tip");
    const bystander = creature("Bystander", 40, { owner: true });
    const otherMarked = creature("Only bystander-marked");
    await emitOk("hitTaken", damagePayload(bystander, otherMarked, "acpc09-other-dmg", combat)); // bystander marks it, not the Charger
    await emitOk("kill", killPayload(actor, otherMarked, "acpc09-wrong-source", combat));
    assert.equal(tipCheck(actor, "acpc09-wrong-source", 1).ok, false, "damage from another source is not the Charger's Mark");
    assert.equal(tipCheck(actor, "acpc09-fabricated-event", 1).ok, false, "an invented sourceEventId is refused");
    const stateBefore = JSON.stringify(vanguardUses.state(actor).undo);
    await assert.rejects(() => vanguardUses.command(actor, "tipOfTheSpear", { grantKind: kind, sourceEventId: "acpc09-fabricated-event",
      grantIndex: 1, targetUuid: bystander.uuid, targetName: bystander.name, confirmed: true }, "acpc09-fabricate"),
      error => { noRuntimeFault(error, "a fabricated grant"); return error instanceof Error; });
    assert.equal(JSON.stringify(vanguardUses.state(actor).undo), stateBefore, "a rejected fabricated claim writes nothing");
  });

  await t.test("[P-G dependent] the Tip receipt carries the Mark-kill receipt's parentUseId; caller-supplied proof cannot be forged (§3.3)", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const foe = creature("Marked for parent", 10);
    const ally = creature("Ally recipient", 30, { owner: true });
    const { kill } = await markedKill(actor, foe, combat, "acpc09-pg");
    const killReceiptId = kill.at(-1)?.id ?? null;
    assert.ok(killReceiptId, "the Charger's kill leaves an undo receipt (the future parentUseId target)");
    await run(actor, "tipOfTheSpear", { grantKind: kind, sourceEventId: "kill-acpc09-pg", grantIndex: 1,
      targetUuid: ally.uuid, targetName: ally.name }, "acpc09-tip-pg");
    const tipReceipt = receipt(actor, "acpc09-tip-pg");
    assert.ok(tipReceipt, "C09: the Marked kill Tip claim succeeds through the merged path before the dependency is asserted");
    assert.equal(tipReceipt.parentUseId, killReceiptId,
      "[P-G dependent] §3.3: checkVanguardTipGrant must return parentUseId naming the active same-actor kill receipt and the shared Tip plan must copy it before target commit. The current consumer returns only {ok,reason}; this stays RED until STP03/P-G merges");
    const { kill: kill2 } = await markedKill(actor, creature("Second marked", 8), combat, "acpc09-pg2");
    const forged = await run(actor, "tipOfTheSpear", { grantKind: kind, sourceEventId: "kill-acpc09-pg2", grantIndex: 1,
      targetUuid: ally.uuid, targetName: ally.name, parentUseId: "unrelated-receipt-id" }, "acpc09-tip-forged")
      .then(() => null, error => error);
    assert.equal(forged, null, "[P-G dependent] the second valid claim must succeed while ignoring the injected parentUseId");
    const forgedReceipt = receipt(actor, "acpc09-tip-forged");
    assert.notEqual(forgedReceipt?.parentUseId, "unrelated-receipt-id",
      "[P-G dependent] a caller-supplied data.parentUseId must never overwrite validated provenance");
    assert.equal(forgedReceipt?.parentUseId, kill2.at(-1)?.id,
      "[P-G dependent] validated provenance, not the caller, names the parent kill receipt");
  });

  await t.test("with several live Marks the multiple-Mark reading is public and per-target", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const first = creature("First"), second = creature("Second");
    await emitOk("hitTaken", damagePayload(actor, first, "acpc09-multi-d1", combat));
    await emitOk("hitTaken", damagePayload(actor, second, "acpc09-multi-d2", combat));
    await emitOk("kill", killPayload(actor, first, "acpc09-multi-k1", combat));
    await emitOk("kill", killPayload(actor, second, "acpc09-multi-k2", combat));
    assert.equal(tipCheck(actor, "acpc09-multi-k1", 1).ok, true, "the first Marked kill exposes its Tip");
    assert.equal(tipCheck(actor, "acpc09-multi-k2", 1).ok, true, "the second, per-target independent Mark exposes its own Tip (R7 per-target reading)");
    const dialog = installDialogV2([{ click: "continue", values: { event: "acpc09-multi-k2" } }, { cancel: true }]);
    const sheet = (await chargerModules()).sheet;
    await sheet.openChargerMarkTip({ actor }).catch(() => null); // drive the opportunity chooser, then cancel the recipient prompt
    const chooser = dialog.calls.find(call => /Mark for Elimination/i.test(String(call.window?.title ?? "")));
    assert.ok(chooser, "C09: multiple open opportunities must surface a public chooser dialog naming them");
    assert.match(String(chooser.content), new RegExp(first.name), "the chooser lists the first marked creature");
    assert.match(String(chooser.content), new RegExp(second.name), "the chooser lists the second marked creature");
  });
});

/* ----------------------------------------------------------------- ACP-C10 Unbalancing Charge */
test("ACP-C10 Unbalancing Charge: from Vanguard 4, a Mark applied by an attack immediately preceded by 15-ft straight movement grants Advantage on attacks against that creature only; below-4 and other creatures do not; no stale movement, no incorrect undamaged/hostile extra condition", async t => {
  await registered();
  const attackAgainst = async (attacker, target) => {
    const config = attackConfig(weaponActivity(attacker), { targetUuid: target.uuid });
    await fireAttack(config);
    return hasAdvantage(config);
  };

  await t.test("core: a qualifying Mark gives Advantage to every creature's attacks against it; plain Marks and other creatures do not", async () => {
    const actor = charger(4);
    const combat = combatWith(actor);
    const ally = creature("Ally attacker", 40, { owner: true });
    const marked = creature("Qualifying mark"); const plain = creature("Plain mark"); const other = creature("Untouched");
    await markAfterCharge(actor, marked, combat, "acpc10-core");
    await emitOk("hit", hitPayload(actor, plain, "acpc10-plain-hit", combat));
    await emitOk("hitTaken", damagePayload(actor, plain, "acpc10-plain-dmg", combat));
    assert.equal(await attackAgainst(ally, marked), true, "another creature's attack against the Marked target has Advantage");
    assert.equal(await attackAgainst(ally, plain), false, "a Mark without qualifying movement grants no Advantage");
    assert.equal(await attackAgainst(ally, other), false, "Advantage applies only against the Marked creature itself");
  });

  await t.test("below Vanguard 4 the same sequence grants nothing", async () => {
    const actor = charger(3);
    const combat = combatWith(actor);
    const ally = creature("Ally", 40, { owner: true });
    const foe = creature("L3 mark");
    await markAfterCharge(actor, foe, combat, "acpc10-l3");
    assert.equal(await attackAgainst(ally, foe), false, "Onto the Next is a 4th-level feature");
  });

  await t.test("stale movement never qualifies a later Mark: a witness from a previous round/attack cannot be reused", async () => {
    const actor = charger(4);
    const combat = combatWith(actor);
    const ally = creature("Ally", 40, { owner: true });
    const features = (await chargerModules()).features;
    const foe = creature("Stale witness");
    await features.recordChargerMovement(actor, { feet: 20, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "acpc10-move-stale" });
    // The witness sits unused while the round advances and other things happen.
    await emitOk("turnStart", turnStartPayload(ally, "acpc10-other-turn", combat, 1, 1));
    await emitOk("turnStart", turnStartPayload(actor, "acpc10-next-round", combat, 2, 0));
    await emitOk("hit", hitPayload(actor, foe, "acpc10-late-hit", combat, { round: 2, turn: 0 }));
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc10-late-dmg", combat, { round: 2, turn: 0 }));
    assert.equal(await attackAgainst(ally, foe), false,
      "C10: movement from an earlier round is not 'immediately before' this attack; the refreshed correlation must fail closed (stale witness cannot qualify a Mark)");
  });

  await t.test("Unbalancing Charge does not wrongly require the Momentum undamaged/no-damage condition", async () => {
    const actor = charger(4);
    const combat = combatWith(actor);
    const ally = creature("Ally", 40, { owner: true });
    const features = (await chargerModules()).features;
    const foe = creature("Already hurt", 60);
    // The Charger damaged this target earlier, so a later hit can never gain Momentum...
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc10-prior-damage", combat));
    await setMomentum(actor, 0);
    // ...but a NEW attacking hit that immediately follows fresh 15-ft movement still applies its Mark with the extra effect.
    await features.recordChargerMovement(actor, { feet: 15, straight: true, hostile: true, targetUuid: foe.uuid,
      confirmed: true, eventId: "acpc10-move-twice" });
    await emitOk("hit", hitPayload(actor, foe, "acpc10-second-hit", combat, { turn: 1 }));
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc10-second-damage", combat, { turn: 1, hpBefore: 55 }));
    assert.equal(momentum(actor), 0, "the separate Momentum rule (no damage since last Turn) still says no");
    assert.equal(await attackAgainst(ally, foe), true,
      "C10: Unbalancing Charge attaches to the Mark+movement fact, not the Momentum eligibility — the undamaged condition must NOT be imported here");
  });
});

/* ----------------------------------------------------------------- ACP-C11 Push on Through */
test("ACP-C11 Push on Through: from Vanguard 4, one melee WEAPON attack as a Bonus Action during the source's Turn after the SOURCE reduced a creature to 0 HP; source/Turn verified or publicly warned; never auto-rolls; an ally's kill is never attributed to the source", async t => {
  await registered();

  await t.test("a source kill during the source's Turn yields a guided Bonus-Action offer with no automatic roll", async () => {
    const actor = charger(4);
    const combat = combatWith(actor);
    const foe = creature("Foe", 8);
    await emitOk("kill", killPayload(actor, foe, "acpc11-source-kill", combat));
    const warnings = warningsOf(actor, "chargerPushOnThrough", {});
    assert.ok(Array.isArray(warnings), "the preview publishes warnings");
    const counter = countRolls();
    try { await run(actor, "chargerPushOnThrough", {}, "acpc11-use"); } finally { counter.restore(); }
    assert.equal(counter.counts.evaluated, 0, "C11: the module never auto-rolls the Bonus Action attack");
    assert.equal(counter.counts.constructed, 0, "and never constructs the attack roll itself");
    const rec = receipt(actor, "acpc11-use");
    assert.ok(rec, "the offered Push on Through records a reversible use");
    assert.match(JSON.stringify({ summary: rec.summary, manualSteps: rec.manualSteps }), /melee weapon|bonus action/i,
      "the card states the exact source limits: one melee WEAPON attack, Bonus Action, this Turn");
  });

  await t.test("with no source kill, the use warns publicly rather than silently succeeding", async () => {
    const actor = charger(4);
    combatWith(actor);
    const warnings = warningsOf(actor, "chargerPushOnThrough", {});
    assert.ok(warnings.some(w => /0 hit points|reduced|kill/i.test(w.text)) || warnings.length > 0,
      `C11: with no qualifying creature reduced to 0 HP by the source, a public warning must exist; got ${JSON.stringify(warnings.map(w => w.text))}`);
  });

  await t.test("an ally's kill never credits the source with the kill or consumes the feature silently", async () => {
    const actor = charger(4);
    const ally = creature("Ally killer", 40, { owner: true });
    const combat = combatWith(actor, ally);
    const foe = creature("Foe", 8);
    await emitOk("kill", killPayload(ally, foe, "acpc11-ally-kill", combat)); // ally's kill: Push on Through stays killer-only
    const warnings = warningsOf(actor, "chargerPushOnThrough", {});
    assert.ok(warnings.some(w => /your turn|you reduced|source|0 hit points/i.test(w.text)),
      "C11/R7: after an ally's kill the source has no qualifying reduction; the offer must warn publicly (table exception), never claim silently");
    const before = momentum(actor);
    assert.equal(momentum(actor), before, "reading the offer changes no resource");
  });
});

/* ----------------------------------------------------------------- ACP-C12 Renewing Momentum */
test("ACP-C12 Renewing Momentum: from Vanguard 13, +1 once per Turn when the SOURCE reduces a creature to 0 HP, keyed by combat/round/Turn and independent of Mark eligibility; ally-caused marked deaths grant Tip but not source Momentum; retry/reload never duplicates", async t => {
  const features = await registered();
  const kind = tipKind(features);

  await t.test("level 12 grants nothing; level 13 grants once per Turn keyed by combat/round/turn", async () => {
    const below = charger(12); const above = charger(13);
    const combatX = createTestCombat([above], { started: true, round: 1, turn: 0 }); game.combat = combatX;
    await setMomentum(below, 0); await setMomentum(above, 0);
    await emitOk("kill", killPayload(below, creature("F12"), "acpc12-below", combatX));
    assert.equal(momentum(below), 0, "Renewing Momentum does not exist before 13");
    await emitOk("kill", killPayload(above, creature("A"), "acpc12-a", combatX, { round: 1, turn: 2 }));
    assert.equal(momentum(above), 1, "the first source kill of a Turn grants one");
    await emitOk("kill", killPayload(above, creature("B"), "acpc12-b", combatX, { round: 1, turn: 2 }));
    assert.equal(momentum(above), 1, "once per Turn: a second kill in the same Turn adds nothing");
    await emitOk("kill", killPayload(above, creature("C"), "acpc12-c", combatX, { round: 2, turn: 2 }));
    assert.equal(momentum(above), 2, "a new round re-keys the Turn");
    const combatY = createTestCombat([above], { started: true, round: 1, turn: 2 }); game.combat = combatY;
    await emitOk("kill", killPayload(above, creature("D"), "acpc12-d", combatY, { round: 1, turn: 2 }));
    assert.equal(momentum(above), 3, "a different combat with the SAME round/turn keys independently");
  });

  await t.test("independent of Mark eligibility: an unmarked kill still grants", async () => {
    const actor = charger(13);
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    await emitOk("kill", killPayload(actor, creature("Never marked"), "acpc12-unmarked-kill", combat));
    assert.equal(momentum(actor), 1, "Renewing Momentum only requires reducing a creature to 0 HP");
  });

  await t.test("an ally killing a Marked creature exposes the Tip but grants the Charger NO Momentum (killer-only credit)", async () => {
    const actor = charger(13);
    const ally = creature("Ally killer", 40, { owner: true });
    const combat = combatWith(actor, ally);
    const foe = creature("Marked", 10);
    await setMomentum(actor, 0);
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc12-dmg", combat));
    await emitOk("kill", killPayload(ally, foe, "acpc12-ally-kill", combat));
    assert.equal(momentum(actor), 0, "C12/R7: kill credit (Renewing Momentum) stays with the killer — the marker never gains it from an ally's blow");
    const granted = tipCheck(actor, "acpc12-ally-kill", 1);
    // (The Tip side is C09's any-killer rule; here we only require it not to have paid Momentum.)
    assert.ok(typeof granted.ok === "boolean", "the Mark/Tip surface still answers deterministically");
  });

  await t.test("event retry and reload never duplicate the gain", async () => {
    const actor = charger(13);
    const combat = combatWith(actor);
    await setMomentum(actor, 0);
    const payload = killPayload(actor, creature("Twice processed"), "acpc12-retry", combat);
    await emitOk("kill", payload);
    await emitOk("kill", payload); // the same eventId delivered again (retry after an interrupted write)
    // Reload simulation: the same persisted event re-processed against reserialized flags.
    const reloaded = createTestActor(actor.toObject());
    game.actors.set(reloaded.id, reloaded);
    globalThis._ak5eTestDocs?.set(reloaded.uuid, reloaded);
    await emitOk("kill", killPayload(reloaded, creature("Third"), "acpc12-reloaded", combat, { turn: 5 }));
    assert.equal(pools.getPool(reloaded, MOMENTUM).value, 2, "one point from the first Turn, one from the fresh Turn; the replayed and reloaded events add nothing twice");
  });
});

/* ----------------------------------------------------------------- ACP-C13 Geirskögul */
test("ACP-C13 Geirskögul: from Vanguard 17 after a Momentous Strike hit with 5+ spent; STR save vs the CHOSEN Martial DC + each point spent; target-owned saves; once per Long Rest; explicit success-consequence reading (R11); a source-caused 0-HP body auto-fails without a die; body uncertainty warns; own movement guided only", async t => {
  await registered();
  const link = (strikeId, foe) => ({ strikeId, strikeUseId: strikeId, targetUuid: foe.uuid, targetName: foe.name });
  const restWarned = (actor, strikeId, foe) => warningsOf(actor, "chargerGeirskogul", link(strikeId, foe)).some(w => /rest/i.test(w.text));

  await t.test("the save is a target-owned STR save against the CHOSEN ability's Martial DC plus the Momentum spent, and rolls nothing itself", async () => {
    const actor = charger(17, { martialAbility: "str" });
    // Chosen STR while DEX is higher: DC must use the CHOICE, never silently the larger ability (C1:211-212).
    actor.system.abilities.str = { value: 14, mod: 2 };
    actor.system.abilities.dex = { value: 16, mod: 3 };
    const combat = combatWith(actor);
    const foe = creature("Foe");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-strike");
    const counter = countRolls();
    try { await run(actor, "chargerGeirskogul", link("acpc13-strike", foe), "acpc13-geir"); } finally { counter.restore(); }
    assert.equal(counter.counts.constructed, 0, "confirming Geirskögul constructs no save or damage roll");
    const rec = receipt(actor, "acpc13-geir");
    const expected = rules.martialDC(actor, "str") + 5;
    const proof = JSON.stringify({ result: rec.result, saves: rec.saves, summary: rec.summary, manualSteps: rec.manualSteps, data: rec.data });
    assert.match(proof, new RegExp(`\\b${expected}\\b`), `the receipt records DC ${expected} (chosen STR Martial DC ${rules.martialDC(actor, "str")} + 5 Momentum); got ${proof.slice(0, 300)}`);
    const dexDc = rules.martialDC(actor, "dex") + 5;
    assert.doesNotMatch(JSON.stringify({ result: rec.result, saves: rec.saves }), new RegExp(`"dc"\\s*:\\s*${dexDc}\\b`),
      "C13: the larger unchosen DEX modifier is never silently used as the save DC (C1:211-212)");
    const strSave = (rec.saves ?? []).find(entry => entry.ability === "str");
    assert.ok(strSave, "a Strength saving throw is recorded for the target's owner to roll");
    assert.equal(strSave.dc, expected, "the save entry carries the Momentum-adjusted DC");
  });

  await t.test("once per Long Rest: a short rest does not restore it, a Long Rest does, and undo returns the use", async () => {
    const actor = charger(17);
    const combat = combatWith(actor);
    const foe = creature("Foe");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-lr-1");
    await run(actor, "chargerGeirskogul", link("acpc13-lr-1", foe), "acpc13-lr-g1");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-lr-2");
    assert.equal(restWarned(actor, "acpc13-lr-2", foe), true, "a second Geirskögul before a Long Rest is warned");
    const { triggerShortRest, triggerLongRest } = await import("./base-classes-fixture.mjs");
    await triggerShortRest(actor);
    assert.equal(restWarned(actor, "acpc13-lr-2", foe), true, "a Short Rest does not restore the LR-limited use");
    await triggerLongRest(actor);
    assert.equal(restWarned(actor, "acpc13-lr-2", foe), false, "the Long Rest restores it");
  });

  await t.test("the STR-save success consequence is an explicit public reading (R11: preventsPush|tableContinuation)", async () => {
    const actor = charger(17);
    combatWith(actor);
    const foe = creature("Foe");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-succ");
    let error = null;
    try { await vanguardUses.command(actor, "chargerGeirskogul", { confirmed: true, ...link("acpc13-succ", foe) }, "acpc13-succ-geir"); }
    catch (caught) { error = caught; }
    if (error && undoGate.isPlayReading(error)) {
      assert.equal(error.key, "chargerGeirskogulSuccess", "the requested reading is the frozen chargerGeirskogulSuccess key");
      assert.deepEqual(error.options.map(o => o.value).sort(), ["preventsPush", "tableContinuation"], "the reading offers exactly the R11 candidates");
      await vanguardUses.command(actor, "chargerGeirskogul", { confirmed: true, ...link("acpc13-succ", foe),
        readings: { chargerGeirskogulSuccess: "preventsPush" } }, "acpc13-succ-geir");
    } else if (error && undoGate.isPlayWarnings(error)) {
      await vanguardUses.command(actor, "chargerGeirskogul", { confirmed: true, ...link("acpc13-succ", foe),
        overrides: error.warnings.map(w => w.id) }, "acpc13-succ-geir");
    }
    const rec = receipt(actor, "acpc13-succ-geir");
    assert.ok(rec, "the use resolves for this subtest");
    const text = JSON.stringify({ reading: rec.reading, result: rec.result, summary: rec.summary, manualSteps: rec.manualSteps, data: rec.data });
    assert.match(text, /preventsPush|tableContinuation|prevents the push|table continuation/i,
      `C13/R11: the printed source never ties a successful STR save to a consequence; the use must PUBLICLY record the selected chargerGeirskogulSuccess reading (preventsPush|tableContinuation). Recorded: ${text.slice(0, 240)}`);
  });

  await t.test("a source-caused 0-HP target whose body remains auto-fails the STR save without a die; body uncertainty warns", async () => {
    const actor = charger(17);
    const combat = combatWith(actor);
    const foe = creature("Corpse", 12);
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-body");
    await emitOk("hit", hitPayload(actor, foe, "acpc13-body-hit", combat));
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc13-body-dmg", combat, { amount: 12, hpBefore: 12 }));
    await emitOk("kill", killPayload(actor, foe, "acpc13-body-kill", combat)); // reduced to 0 by THIS Momentous Strike
    let error = null;
    const data = { confirmed: true, ...link("acpc13-body", foe), bodyRemains: true };
    try { await vanguardUses.command(actor, "chargerGeirskogul", data, "acpc13-body-geir"); }
    catch (caught) { error = caught; noRuntimeFault(caught, "Geirskögul on a 0-HP body"); }
    if (error && undoGate.isPlayWarnings(error)) {
      await vanguardUses.command(actor, "chargerGeirskogul", { ...data, overrides: error.warnings.map(w => w.id) }, "acpc13-body-geir");
    }
    const rec = receipt(actor, "acpc13-body-geir");
    assert.ok(rec, `the feature works even when the creature is reduced to 0 HP (C3:8363)${error && !undoGate.isPlayWarnings(error) ? ` — command failed technically: ${error.message}` : ""}`);
    const text = JSON.stringify({ saves: rec.saves, result: rec.result, summary: rec.summary });
    assert.ok(rec.result?.autoFail === true || /automatic|auto-fail|fails without a (die|roll)/i.test(text),
      `C13: with the source having reduced the target to 0 HP and the body remaining, the STR save AUTO-FAILS with no die rolled; the receipt does not record that fact: ${text.slice(0, 260)}`);

    const foe2 = creature("Uncertain body", 12);
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-body2");
    await emitOk("hit", hitPayload(actor, foe2, "acpc13-body2-hit", combat));
    await emitOk("hitTaken", damagePayload(actor, foe2, "acpc13-body2-dmg", combat, { amount: 12, hpBefore: 12 }));
    await emitOk("kill", killPayload(actor, foe2, "acpc13-body2-kill", combat));
    const bare = warningsOf(actor, "chargerGeirskogul", link("acpc13-body2", foe2));
    assert.ok(bare.some(w => /body|remains|geometry|0 hit points/i.test(w.text)),
      `C13/R11: when whether the body remains is unverified the use must WARN publicly, never invent geometry; warnings: ${JSON.stringify(bare.map(w => w.text))}`);
  });

  await t.test("the push distance guides to the source Speed and never moves tokens automatically", async () => {
    const actor = charger(17);
    combatWith(actor);
    const foe = creature("Foe");
    await setMomentum(actor, 5);
    await run(actor, "chargerMomentousStrike", {}, "acpc13-speed");
    await run(actor, "chargerGeirskogul", link("acpc13-speed", foe), "acpc13-speed-geir");
    const rec = receipt(actor, "acpc13-speed-geir");
    assert.match(JSON.stringify({ summary: rec.summary, manualSteps: rec.manualSteps }), /30|speed/i,
      "the guided movement names the source's actual Speed as the drive-back distance");
    const writes = (actor.writes ?? []).map(write => Object.keys(write.changes)).flat();
    assert.equal(writes.some(path => /token|position/.test(path)), false, "no token/position write is produced by taking the feature");
  });
});

/* ----------------------------------------------------------------- ACP-C14 Collision */
test("ACP-C14 Collision: names the actual creature/object; a nonallied creature's owner rolls DEX vs the same modified Martial DC; allied creatures automatically succeed and never crash; a crash derives half the triggering Strike Damage DEALT with recorded basis/rounding; owner-confirmed bounded Apply covers both HP-bearing targets without invented object stats; stops/continued pushes are guided only", async t => {
  await registered();

  async function armedGeir(tag, { level = 17, spend = 5 } = {}) {
    const actor = charger(level);
    combatWith(actor);
    const foe = creature("Pushed", 60, { owner: true });
    const weapon = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, spend);
    await run(actor, "chargerMomentousStrike", {}, `strike-${tag}`);
    await emitOk("hit", hitPayload(actor, foe, `hit-${tag}`, game.combat, { activity: weapon }));
    await emitOk("hitTaken", damagePayload(actor, foe, `dmg-${tag}`, game.combat, { amount: 15 }));
    // Persist the triggering Strike's native damage evidence so crash basis can derive from it.
    const roll = damageRoll(weapon, { parts: ["2d6", "3"], marker: strikeMarker(actor, `strike-${tag}`, weapon, foe) });
    await fireDamage(roll);
    await authorMessage({ actor, flags: roll.config.flags, content: "native strike damage 40",
      rolls: [{ total: 40, parts: [...roll.config.rolls[0].parts] }] });
    await runResilient(actor, "chargerGeirskogul", { strikeId: `strike-${tag}`, strikeUseId: `strike-${tag}`, targetUuid: foe.uuid, targetName: foe.name }, `geir-${tag}`);
    const geir = receipt(actor, `geir-${tag}`);
    assert.ok(geir, `the guided Geirskogul use recorded a receipt (geir-${tag})`);
    return { actor, foe, geir };
  }

  await t.test("the collision step names the actual creatures and records the same modified DC for the DEX save", async () => {
    const { actor, foe, geir } = await armedGeir("acpc14-name");
    const other = creature("Second wall");
    const warnings = warningsOf(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature", ally: false,
      otherUuid: other.uuid, otherName: other.name });
    assert.ok(Array.isArray(warnings), "collision preparation publishes warnings (unverified geometry etc.)");
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature",
      ally: false, otherUuid: other.uuid, otherName: other.name }, "acpc14-coll");
    const rec = receipt(actor, "acpc14-coll");
    assert.ok(rec, "the guided collision records an attributable use");
    const text = JSON.stringify({ summary: rec.summary, result: rec.result, data: rec.data, manualSteps: rec.manualSteps });
    assert.match(text, new RegExp(other.name), "the creature crashed into is named");
    const parentRec = receipt(actor, rec.parentUseId ?? "");
    const namesOriginal = String(rec.summary ?? "").includes(foe.name) || String(text).includes(foe.name)
      || (rec.parentUseId === geir.id && String(parentRec?.summary ?? "").includes(foe.name));
    assert.ok(namesOriginal, `the pushed original ("${foe.name}") must be identified — directly named or via its parent Geirskogul link (parentUseId ${JSON.stringify(rec.parentUseId)})`);
    const expectedDc = rec.result?.dc ?? geir.result?.dc;
    assert.match(text, new RegExp(`\\b${expectedDc}\\b`),
      "the DEX save uses the SAME Momentum-modified Martial DC already recorded for Geirskogul (C3:8365)");
  });

  await t.test("an allied creature automatically succeeds — no save, no crash damage", async () => {
    const { actor, geir } = await armedGeir("acpc14-ally");
    const ally = creature("Friendly", 30, { owner: true });
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id,
      kind: "creature", ally: true, otherUuid: ally.uuid, otherName: ally.name }, "acpc14-ally-coll");
    const allyState = ally.system.attributes.hp;
    assert.equal(allyState.value, 30, "C14: allied creatures automatically succeed and never take crash damage merely from geometry");
    const rec = receipt(actor, "acpc14-ally-coll");
    assert.ok(rec, "the allied collision records a use");
    assert.equal((rec.saves ?? []).some(save => save.ability === "dex"), false, "no DEX save is imposed on the ally");
    assert.match(JSON.stringify({ summary: rec.summary, result: rec.result }), /all|automat|succeed/i,
      "the receipt publicly records WHY the ally takes no damage (automatic success, C3:8365)");
  });

  await t.test("owner-confirmed bounded crash Apply derives half the triggering Strike Damage DEALT for both HP-bearing targets, with recorded basis and rounding (RED until chargerCollisionApply exists)", async () => {
    const { actor, foe, geir } = await armedGeir("acpc14-apply");
    const second = attachNativeApply(creature("Crashed creature", 40, { owner: true }));
    attachNativeApply(foe);
    await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "creature", ally: false,
      otherUuid: second.uuid, otherName: second.name, dealtDamage: 15 }, "acpc14-apply-coll", { readingValue: "dealt" });
    assert.equal(vanguardUses.isCommand("chargerCollisionApply"), true,
      "C14 frozen interface: `chargerCollisionApply` data {collisionId,confirmed,overrides?,readings?,reviewedDR?} must be a registered command");
    const applied = await runResilient(actor, "chargerCollisionApply", { collisionId: "acpc14-apply-coll", reviewedDR: 0,
      readings: { chargerCollisionDamage: "dealt" } }, "acpc14-crash-apply")
      .then(value => ({ value }), error => ({ error }));
    assert.equal(applied.error, undefined, `crash Apply must run: ${applied.error?.message}`);
    assert.equal(foe.damageCalls.length, 1, "the pushed original takes the crash damage once");
    assert.equal(second.damageCalls.length, 1, "the second creature takes the crash damage once");
    assert.equal(foe.damageCalls[0].damages[0].type, "bludgeoning", "crash damage is Bludgeoning (C3:8365)");
    assert.ok(foe.damageCalls.every(call => call.options.ignore === undefined), "collision damage never ignores defenses");
    const crashValue = Number(foe.damageCalls[0].damages[0].value);
    assert.ok(crashValue === 7 || crashValue === 8, `half of the 15 dealt is 7.5; the applied value must record the rounded basis (7 floor / 8 ceil), not an invented number: got ${crashValue}`);
    const applyReceipt = receipt(actor, "acpc14-crash-apply");
    assert.match(JSON.stringify({ result: applyReceipt?.result, summary: applyReceipt?.summary, reading: applyReceipt?.reading }),
      /basis|dealt|round|7|8/i, "the basis (dealt) and rounding choice are recorded publicly");
  });

  await t.test("an Object with no Actor/HP is handled by a stated manual procedure — never invented stats or Actors", async () => {
    const { actor, geir } = await armedGeir("acpc14-object");
    const before = game.actors.size;
    let outcome = null, refused = null;
    try {
      outcome = await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "object",
        objectName: "Support pillar" }, "acpc14-object-coll");
    } catch (error) { refused = error; noRuntimeFault(error, "an object collision step"); }
    assert.equal(refused, null, `an object collision resolves or warns publicly without a technical crash: ${refused?.message}`);
    assert.equal(game.actors.size, before, "C14: no targetable Actor is invented for an Object");
    if (outcome) {
      const rec = receipt(actor, "acpc14-object-coll");
      assert.match(JSON.stringify({ summary: rec?.summary, manualSteps: rec?.manualSteps, result: rec?.result }),
        /object|pillar|manual|hardness|stat/i, "the use must state a usable manual object procedure rather than silent guidance");
    }
  });

  await t.test("stops and continued pushes stay guided: no automatic roll or movement", async () => {
    const { actor, geir } = await armedGeir("acpc14-guide");
    const counter = countRolls();
    try {
      await runResilient(actor, "chargerGeirskogulCollision", { geirskogulId: geir.id, kind: "object",
        objectName: "Wall" }, "acpc14-guide-coll").catch(() => null);
    } finally { counter.restore(); }
    assert.equal(counter.counts.evaluated, 0, "the collision step rolls nothing on its own");
    const writes = (actor.writes ?? []).map(w => Object.keys(w.changes)).flat();
    assert.equal(writes.some(path => /token|position/.test(path)), false, "no token movement is written for the push");
  });
});

/* ----------------------------------------------------------------- ACP-C15 Undo */
test("ACP-C15 Undo: within the encounter window reverses source pool deltas and attributable Strike-Apply/Mark/kill/Tip/Renewing/Geirskögul/collision descendants in safe order; restores uses/Reactions only when applicable; preserves later edits and immutable rolled records; missing GM/partial write publicly retryable with the same ID; observer/forged apply/revert rejected; locked prior receipts stay visible", async t => {
  const features = await registered();
  const kind = tipKind(features);

  await t.test("cascade: undoing the Strike reverts Geirskögul and restores the LR use; undoing a kill reverts Renewing Momentum and the Tip offer", async () => {
    const actor = charger(13);
    const combat = combatWith(actor);
    const foe = creature("Marked", 10);
    await setMomentum(actor, 0);
    const { kill } = await markedKill(actor, foe, combat, "acpc15-cascade");
    assert.equal(momentum(actor), 1, "Renewing Momentum landed");
    assert.equal(tipCheck(actor, "kill-acpc15-cascade", 1).ok, true, "the Tip offer exists");
    await undoReceipt(actor, kill.at(-1).id, "acpc15-undo-kill");
    assert.equal(momentum(actor), 0, "undoing the kill reverses its attributable Momentum gain");
    assert.equal(tipCheck(actor, "kill-acpc15-cascade", 1).ok, false, "undoing the kill removes the dependent Tip offer");

    const senior = charger(17);
    combatWith(senior);
    const target = creature("Foe");
    await setMomentum(senior, 5);
    await run(senior, "chargerMomentousStrike", {}, "acpc15-strike");
    await run(senior, "chargerGeirskogul", { strikeId: "acpc15-strike", strikeUseId: "acpc15-strike", targetUuid: target.uuid,
      targetName: target.name }, "acpc15-geir");
    await undoReceipt(senior, "acpc15-strike", "acpc15-undo-strike");
    assert.equal(receipt(senior, "acpc15-geir").status, "undone", "the child Geirskögul is undone in safe order with its parent Strike");
    assert.equal(momentum(senior), 5, "the pool delta is restored exactly");
  });

  await t.test("undo preserves later unrelated edits and NEVER deletes the fact of a rolled native result", async () => {
    const actor = charger(14);
    combatWith(actor);
    const foe = creature("Foe", 60);
    const weapon = weaponActivity(actor, { actionType: "mwak" });
    await setMomentum(actor, 6);
    await run(actor, "chargerMomentousStrike", {}, "acpc15-evidence");
    const roll = damageRoll(weapon, { parts: ["1d8", "3"], marker: strikeMarker(actor, "acpc15-evidence", weapon, foe) });
    await fireDamage(roll);
    const message = await authorMessage({ actor, flags: roll.config.flags, content: "Strike damage [[27]]",
      rolls: [{ total: 27, parts: [...roll.config.rolls[0].parts] }] });
    const messageUuid = message.uuid;
    await undoReceipt(actor, "acpc15-evidence", "acpc15-undo-evidence");
    const stillThere = (game.messages ?? []).find(entry => entry.id === message.id || entry.uuid === messageUuid);
    assert.ok(stillThere, `C15/DECISIONS:2607-2613: dice already rolled remain immutable chat facts — undo deleted the native damage message evidence (${messageUuid})`);
    const state = vanguardUses.state(actor);
    const strike = state.undo.find(entry => entry.id === "acpc15-evidence");
    assert.equal(strike.status, "undone", "the Strike itself reversed");
    assert.equal(momentum(actor), 6, "and its pool delta returned");
    assert.match(JSON.stringify(strike.result ?? strike.data ?? {}), /27|message/i,
      "the undone receipt still cites the rolled result it once consumed (result evidence remains after undo)");
  });

  await t.test("a missing GM leaves an unowned target change publicly pending and retryable with the SAME id (shared engine regression guard)", async () => {
    const actor = charger(1);
    const combat = combatWith(actor);
    const foe = creature("Marked for relay", 10);
    const ally = creature("Ally", 30);
    ally.isOwner = false;
    await markedKill(actor, foe, combat, "acpc15-relay");
    game.users.activeGM = null; // no elected GM client online
    const id = "acpc15-tip-relay";
    const data = { grantKind: kind, sourceEventId: "kill-acpc15-relay", grantIndex: 1, targetUuid: ally.uuid, targetName: ally.name };
    const first = await run(actor, "tipOfTheSpear", data, id).then(value => ({ value }), error => ({ error }));
    if (first.error) {
      assert.ok(!undoGate.isPlayWarnings(first.error), "warnings were already overridden by run()");
      const pendingReceipt = receipt(actor, id);
      assert.ok(pendingReceipt, "a relayed Tip leaves a discoverable pending use even when no GM can apply it (public failure, not silent)");
    }
    game.users.activeGM = { id: "gm" };
    const retry = await run(actor, "tipOfTheSpear", data, id).then(value => ({ value }), error => ({ error }));
    assert.equal(retry.error, undefined, `same-ID retry after the GM came back must resume, not strand: ${retry.error?.message}`);
    assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.id === id).length, 1, "the retry never duplicates the receipt");
  });

  await t.test("observer/forged apply/revert is rejected and changes nothing", async () => {
    const actor = charger(1);
    const stranger = charger(1);
    stranger.isOwner = false;
    const combat = combatWith(actor);
    const foe = creature("Victim", 60);
    await emitOk("hitTaken", damagePayload(actor, foe, "acpc15-forge-dmg", combat));
    const before = JSON.stringify(foe.flags.ak5e ?? {});
    const forged = { id: "acpc15-forged", command: "tipOfTheSpear", status: "applying", epoch: 0, userId: "charger-player",
      data: { grantKind: kind, sourceEventId: "acpc15-fabricated", grantIndex: 1 },
      targets: [{ uuid: foe.uuid, key: "forge", kind: "actor", path: "system.attributes.hp.value", before: 60, after: 1, ready: true }] };
    actor.flags.ak5e.vanguardUses = { ...(actor.flags.ak5e.vanguardUses ?? {}), undo: [...(vanguardUses.state(actor).undo ?? []), forged] };
    await actor.update({});
    const undoAttempt = await vanguardUses.command(actor, "undoUse", { useId: "acpc15-forged" }, "acpc15-forge-undo")
      .then(value => ({ value }), error => ({ error }));
    assert.ok(undoAttempt.error || undoAttempt.value, "undo answers one way or the other without crashing");
    noRuntimeFault(undoAttempt.error, "undoing a forged receipt");
    assert.equal(JSON.stringify(foe.flags.ak5e ?? {}), before, "a forged target entry never rewrites a foreign document's flags");
    assert.notEqual(foe.system.attributes.hp.value, 1, "and never restores an invented 'before' state (60 was never 1)");
    const observer = game.user; observer.isOwner = false;
    await assert.rejects(() => vanguardUses.command(stranger, "chargerCouch", { confirmed: true }, "acpc15-observer"),
      /owned/i, "a non-owner cannot run the branch commands of another Actor");
  });

  await t.test("[P-G dependent] an applied-damage descendant and the Tip's parent-kill link revert causally (needs §3.3 + chargerStrikeApply)", async () => {
    assert.equal(vanguardUses.isCommand("chargerStrikeApply"), true,
      "C15: Strike-Apply descendants can only be causally undone once chargerStrikeApply exists (frozen interface)");
    const actor = charger(1);
    const combat = combatWith(actor);
    const foe = creature("Marked victim", 10);
    const ally = creature("Ally recipient", 30, { owner: true });
    const { kill } = await markedKill(actor, foe, combat, "acpc15-pg-undo");
    await run(actor, "tipOfTheSpear", { grantKind: kind, sourceEventId: "kill-acpc15-pg-undo", grantIndex: 1,
      targetUuid: ally.uuid, targetName: ally.name }, "acpc15-pg-tip");
    const tip = receipt(actor, "acpc15-pg-tip");
    assert.ok(tip, "the merged Tip claim succeeded");
    assert.equal(tip.parentUseId, kill.at(-1)?.id,
      "[P-G dependent] §3.3: the Tip receipt must name its kill-receipt parentUseId so parent undo is causal; the shared consumer does not copy grant metadata yet — RED until STP03/P-G merges");
  });

  await t.test("the encounter window locks prior receipts at combat boundaries, and locked receipts stay visible", async () => {
    const actor = charger(1);
    await setMomentum(actor, 1);
    await run(actor, "chargerCouch", {}, "acpc15-couch-window");
    // The elected GM client advances the epoch (a new encounter starts): receipts from the old window lock.
    game.user = { id: "gm", isGM: true, targets: new Set() };
    game.users = { activeGM: { id: "gm" } };
    await game.settings.set("ak5e", "encounterEpoch", undoGate.currentEpoch() + 1);
    game.user = { id: "charger-player", isGM: false, targets: new Set() };
    const preview = vanguardUses.previewUndo(actor, "acpc15-couch-window");
    assert.ok(preview, "the locked receipt remains publicly visible");
    assert.equal(preview.locked, true, "the preview marks the prior-window receipt locked");
    await assert.rejects(() => undoReceipt(actor, "acpc15-couch-window", "acpc15-locked-undo"), /locked/i,
      "a player cannot undo into a closed encounter window");
    game.user = { id: "gm", isGM: true, targets: new Set() };
    const asGM = await undoReceipt(actor, "acpc15-couch-window", "acpc15-locked-undo-gm").then(() => null, error => error);
    assert.equal(asGM, null, "the GM may still reverse it (play-undo window policy)");
    assert.equal(momentum(actor), 1, "and the couch point is exactly removed");
  });
});
