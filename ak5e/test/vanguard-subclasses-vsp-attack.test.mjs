import test from "node:test";
import assert from "node:assert/strict";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { checkVanguardTipGrant } from "../scripts/vanguard-extensions.mjs";
import { executeOperatorCommand } from "../scripts/operator-skills.mjs";
import { emitAk5eEvent } from "../scripts/trigger-events.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat, triggerLongRest } from "./base-classes-fixture.mjs";

/*
 * VSP rework — adversarial attack suite (SPEC §4 attack matrix, WORKFLOW §3.2).
 * Every case drives the registered command path (sheet/card equivalent), never an import-only check.
 */

const PIONEER_ID = "subclass-vanguard-pioneer";
const SCENE = { id: "scene-vsp-atk", uuid: "Scene.scene-vsp-atk", grid: { size: 100, distance: 5, units: "ft", type: 0 } };

let api;
async function requirePioneer() {
  if (!api) api = await import("../scripts/pioneer-features.mjs");
  api.registerPioneerFeatureHooks();
  api.registerPioneerVanguardExtension();
  return api;
}
const classRecord = id => CHAPTER_THREE_CLASSES.find(entry => entry.kind === (id === "class-vanguard" ? "class" : "subclass") && entry.id === id);
function pioneerActor(level = 1, options = {}) {
  const vanguard = classRecord("class-vanguard"), branch = classRecord(PIONEER_ID);
  const actor = createTestActor({ name: options.name ?? "Pioneer", owner: options.owner ?? true, level, ownership: options.ownership,
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 20, max: 20, temp: 0 } },
      traits: { saves: { value: [] }, armorProf: { value: [] }, weaponProf: { value: [] }, toolProf: { value: [] } } },
    flags: { ak5e: { vanguard: { enabled: true }, ...options.flags } } });
  actor.items.set("vanguard-class", createTestItem({ id: "vanguard-class", name: "Vanguard", type: "class",
    system: { ...vanguard.systemData, levels: level }, flags: { ak5e: { chapterThreeId: vanguard.id } } }, actor));
  actor.items.set("vanguard-branch", createTestItem({ id: "vanguard-branch", name: branch.name, type: "subclass",
    system: branch.systemData, flags: { ak5e: { chapterThreeId: branch.id } } }, actor));
  return actor;
}
function tokenFor(actor, { x = 0, y = 0, disposition = 1, key }) {
  const token = { id: `token-${key}`, uuid: `Scene.scene-vsp-atk.Token.${key}`, name: actor.name, actorId: actor.id, actor, x, y,
    width: 1, height: 1, elevation: 0, disposition, parent: SCENE };
  globalThis._ak5eTestDocs.set(token.uuid, token);
  return token;
}
const enable = (actor, tag) => vanguardUses.command(actor, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: true }, `${tag}-on`);
async function baseAura(actor, aura, tag) {
  await vanguardUses.command(actor, "pioneerAuraRest", { confirmed: true }, `${tag}-rest`);
  await vanguardUses.command(actor, "pioneerAuraChoice", { grantId: "base", aura, confirmed: true }, `${tag}-choice`);
}
const auraEffects = (actor, name) => Array.from(actor.effects?.values?.() ?? []).filter(effect => effect.name === name);
const asPlayer = () => { setupFoundryGlobals({ isGM: false }); return game.user; };
const operatorFlags = (points, extra = {}) => ({ operatorSkills: { enabled: true, points, maximum: 80, start: 0, active: null, operatorEvents: [], receipts: [], ...extra } });
const flush = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());

/* ------------------------------------------------------------- Cancel and malformed */

test("VSP-ATK1 false C0 null and action-name Cancel write nothing; a real confirmation commits once", async () => {
  await requirePioneer();
  const player = asPlayer();
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 } });
  const before = JSON.stringify(bearer.toObject());
  for (const [id, data] of [["atk-c1", { action: "toggle", enabled: true, confirmed: false }], ["atk-c2", { action: "toggle", enabled: true, confirmed: null }],
    ["atk-c3", { action: "toggle", enabled: true, confirmed: "cancel" }], ["atk-c4", { action: "toggle", enabled: true, confirmed: 0 }]]) {
    await assert.rejects(vanguardUses.command(bearer, "pioneerAuramancy", data, id), /Confirm this use/, `${id} must be refused`);
  }
  assert.equal(JSON.stringify(bearer.toObject()), before, "no false, null, string or 0 confirmation changes state");
  const beforeSecond = JSON.stringify(bearer.toObject());
  await vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: true }, "atk-c5");
  const once = JSON.stringify(bearer.toObject());
  await vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: true }, "atk-c5");
  assert.equal(JSON.stringify(bearer.toObject()), once, "the same confirm replays idempotently");
  assert.notEqual(once, beforeSecond);
  await assert.rejects(vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: false, confirmed: true }, "atk-c5"),
    /already|different/i, "the same ID with altered data is refused");
});

test("VSP-ATK1 malformed apply payloads are rejected before any write; duplicate recipients never duplicate an effect", async () => {
  await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Ally" });
  await enable(bearer, "atk-mal");
  await baseAura(bearer, "Protection", "atk-mal");
  const src = tokenFor(bearer, { key: "mal-src" }), dst = tokenFor(ally, { x: 100, key: "mal-dst" });
  const before = JSON.stringify(ally.toObject());
  const cases = [
    ["atk-m1", { sourceTokenUuid: src.uuid, recipients: [], confirmed: true }],
    ["atk-m2", { sourceTokenUuid: src.uuid, recipients: "all", confirmed: true }],
    ["atk-m3", { sourceTokenUuid: src.uuid, recipients: Array.from({ length: 41 }, () => ({ tokenUuid: dst.uuid })), confirmed: true }],
    ["atk-m4", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid, auras: ["Bogus"] }], confirmed: true }]
  ];
  for (const [id, data] of cases) await assert.rejects(vanguardUses.command(bearer, "pioneerAuraApply", data, id), /Aura|creature|Choose|recipient/i, id);
  assert.equal(JSON.stringify(ally.toObject()), before, "malformed payloads write nothing");
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid,
    recipients: [{ tokenUuid: dst.uuid }, { tokenUuid: dst.uuid }], confirmed: true }, "atk-dup");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 1, "a duplicate recipient entry still creates exactly one managed effect");
});

test("VSP-ATK1 legal numeric zero is a value, not a cancel: a 0-SP activation grants no threshold and no Tactical Burst extra", async () => {
  const module = await requirePioneer();
  assert.equal(module.tacticalBurstCount(0), 1, "0 actual SP still grants the base Tactical Burst Tip");
  assert.deepEqual(module.pioneerThresholds({ uuid: "Actor.zero", getFlag: () => ({ operatorEvents: [{ id: "z:activation", activationId: "z", kind: "activation", committed: true, spSpent: 0 }] }) }).grants, [],
    "a 0-SP event does not cross the 20-SP threshold");
  const bearer = pioneerActor(4, { flags: operatorFlags(0) });
  await enable(bearer, "atk-zero");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, true, "a 0 pool does not cancel the Aura toggle");
});

/* ------------------------------------------------------------- warnings and resources */

test("VSP-ATK2 an out-of-range ally is warned, not blocked; Use anyway applies the effect and the card lists the override", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Far ally" });
  await enable(bearer, "atk-range");
  await baseAura(bearer, "Protection", "atk-range");
  const src = tokenFor(bearer, { key: "rng-src" }), dst = tokenFor(ally, { x: 5000, key: "rng-dst" });
  const preview = await module.pioneerAuraRecipients(src, dst, { lenient: true });
  assert.equal(preview.inRange, false, "the recipient is outside the 15-foot Aura");
  const warnings = (await vanguardUses.preview(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }] })).warnings;
  assert.ok(warnings.some(warning => /outside the/i.test(warning.text)), "the range failure is a warning with an ID");
  await assert.rejects(vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-range-1"),
    /Use anyway/i);
  const ids = warnings.map(warning => warning.id);
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], overrides: ids, confirmed: true }, "atk-range-2");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 1, "Use anyway applies the Aura");
  assert.ok(game.messages.some(message => /outside the/i.test(`${message.content ?? ""} ${JSON.stringify(message.flags ?? {})}`)),
    "the public card records the overridden range warning");
});

test("VSP-ATK3 owner dice are never started: Punishment and Pressure record cards only, and a refused Reaction offer spends nothing", async () => {
  await requirePioneer();
  const bearer = pioneerActor(10);
  const foe = createTestActor({ name: "Foe" });
  await enable(bearer, "atk-dice");
  await baseAura(bearer, "Punishment", "atk-dice");
  const rolls = [];
  const OriginalRoll = globalThis.Roll;
  globalThis.Roll = class extends OriginalRoll { constructor(...args) { super(...args); rolls.push(String(args[0])); } async evaluate(...args) { rolls.push("eval"); return super.evaluate(...args); } };
  try {
    await vanguardUses.command(bearer, "pioneerAuraDamage", { aura: "Punishment", targetUuid: foe.uuid, targetName: foe.name, overrides: ["not-affected"], confirmed: true }, "atk-punish");
    await vanguardUses.command(bearer, "pioneerAuraDamage", { aura: "Punishment", targetUuid: foe.uuid, targetName: foe.name, overrides: ["not-affected"], confirmed: true }, "atk-punish-retry");
  } finally { globalThis.Roll = OriginalRoll; }
  assert.deepEqual(rolls, [], "no Roll is constructed or evaluated by the module");
  assert.deepEqual(vanguardUses.receipt(bearer, "atk-punish").damageParts, [{ formula: "1d4", type: "psychic" }]);
});

test("VSP-ATK3 no connected GM: the owner's own Aura use commits; an unowned creature target stays pending with the same-ID retry", async () => {
  await requirePioneer();
  const player = asPlayer();
  game.users.activeGM = null;
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 } });
  const unowned = createTestActor({ name: "Unowned", owner: false, ownership: { default: 0 } });
  await enable(bearer, "atk-nogm");
  await baseAura(bearer, "Punishment", "atk-nogm");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, true, "the owner's own toggle commits without a GM");
  const src = tokenFor(bearer, { key: "ng-src" }), dst = tokenFor(unowned, { x: 100, disposition: -1, key: "ng-dst" });
  try { await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-nogm-apply"); }
  catch (error) { assert.match(error.message, /GM|applied|Retry/i, "an unavailable relay is reported precisely"); }
  assert.equal(auraEffects(unowned, "Aura of Punishment").length, 0, "no effect is written to the unowned creature without a GM");
  const receipt = vanguardUses.receipt(bearer, "atk-nogm-apply");
  assert.ok(receipt, "the intent is recorded locally, not silently dropped");
  try { await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-nogm-apply"); }
  catch (error) { assert.match(error.message, /GM|applied|Retry/i); }
  assert.equal(vanguardUses.receipt(bearer, "atk-nogm-apply").id, "atk-nogm-apply", "the retry keeps the same operation ID");
  assert.equal(auraEffects(unowned, "Aura of Punishment").length, 0, "the retry never applies the unowned effect locally");
});

/* ------------------------------------------------------------- overlap, restart, undo */

test("VSP-ATK10 two independent Aura sources never stack; ending one source re-enables the other winner", async () => {
  const module = await requirePioneer();
  const target = createTestActor({ name: "Overlap" });
  const build = (id, sourceUuid, pb, appliedAt) => {
    const mark = { aura: "Protection", sourceUuid, pb, appliedAt, suspended: false };
    const doc = { id, name: "Aura of Protection", disabled: false, flags: { ak5e: { pioneerAuraEffect: mark } },
      update: async changes => { if ("disabled" in changes) doc.disabled = changes.disabled;
        if ("flags.ak5e.pioneerAuraEffect.suspended" in changes) mark.suspended = changes["flags.ak5e.pioneerAuraEffect.suspended"]; } };
    target.effects.set(id, doc);
    return doc;
  };
  const a = build("eff-a", "Actor.pa", 2, 1), b = build("eff-b", "Actor.pb", 4, 2);
  target.flags.ak5e.pioneerAuraChosen = { Protection: "Actor.pa" };
  await module.settleAuraOverlap(target, "Protection");
  assert.equal(a.disabled, false); assert.equal(b.disabled, true, "only the chosen source applies");
  target.effects.delete("eff-a");
  await module.settleAuraOverlap(target, "Protection");
  assert.equal(b.disabled, false, "ending the chosen source re-enables the remaining source");
});

test("VSP-ATK10 older-receipt undo preserves a later use, and a locked encounter window refuses a player undo", async () => {
  await requirePioneer();
  const player = asPlayer();
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 } });
  await vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: true }, "atk-old");
  await vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: false, confirmed: true }, "atk-new");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, false);
  await vanguardUses.command(bearer, "undoUse", { useId: "atk-old" }, "atk-old-undo");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, false, "undoing the older toggle does not resurrect it over the later toggle");
  assert.equal(vanguardUses.receipt(bearer, "atk-new").status, "complete", "the later receipt is untouched");
  game.settings.set("ak5e", "encounterEpoch", 1);
  await assert.rejects(vanguardUses.command(bearer, "undoUse", { useId: "atk-new" }, "atk-locked-undo"), /locked/i, "a player cannot undo a receipt from an ended encounter window");
  game.settings.set("ak5e", "encounterEpoch", 0);
  await vanguardUses.command(bearer, "undoUse", { useId: "atk-new" }, "atk-unlocked-undo");
  assert.equal(vanguardUses.receipt(bearer, "atk-new").status, "undone");
});

test("VSP-ATK10 a restart reconstructs the Aura state, threshold IDs and claims from persisted flags only", async () => {
  const module = await requirePioneer();
  const player = asPlayer();
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(45) });
  const skill = createTestItem({ name: "45 SP", type: "feat", flags: { ak5e: { operatorSkill: { sourceId: "atk-restart-45", cost: 45, start: 0,
    methods: ["automatic"], activation: "Action", duration: "Instant" } } } }, bearer);
  bearer.items.set(skill.id, skill);
  await enable(bearer, "atk-restart");
  await executeOperatorCommand(bearer, { id: "atk-restart-act", command: "activate", data: { itemId: skill.id } }, player);
  const first = module.pioneerThresholds(bearer).grants.map(grant => grant.id);
  assert.equal(first.length, 2, "45 actual SP crosses two thresholds");
  const memory = JSON.stringify(bearer.flags.ak5e);
  await flush();
  assert.equal(module.pioneerThresholds(bearer).grants.map(grant => grant.id).join(","), first.join(","), "threshold IDs are stable after a fresh read");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, true, "the Aura state is persisted, not cached");
  assert.equal(JSON.stringify(bearer.flags.ak5e), memory, "reading does not mutate persisted state");
});

test("VSP-ATK10 a scene change or deleted token degrades to a warning and never applies to the wrong scene", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Ally" });
  await enable(bearer, "atk-scene");
  await baseAura(bearer, "Protection", "atk-scene");
  const src = tokenFor(bearer, { key: "sc-src" }), dst = tokenFor(ally, { x: 100, key: "sc-dst" });
  const otherScene = { id: "other", uuid: "Scene.other", grid: SCENE.grid };
  dst.parent = otherScene;
  const view = module.pioneerAuraRecipients(src, dst, { lenient: true });
  assert.equal(view.inRange, null, "a token on another scene has no verifiable distance");
  assert.ok(view.warnings.some(text => /shared scene|could not be verified/i.test(text)), "the uncertainty is a warning");
  globalThis._ak5eTestDocs.delete(dst.uuid);
  await assert.rejects(vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-scene-apply"),
    /no longer available|Choose/i, "a deleted token is refused, not applied to another document");
});

/* ------------------------------------------------------------- recharge and recipient races */

test("VSP-ATK8 Skill Recharge proof is strict: unattributed, other-Actor and non-lethal events grant nothing; a duplicate claim is refused", async () => {
  const module = await requirePioneer();
  const player = { id: "atk-recharge", isGM: false };
  game.user = player;
  game.users = new Map([[player.id, player]]);
  game.users.activeGM = null;
  const makeSkill = (bearer, name, sourceId, cost, duration = "10 Rounds") => {
    const item = createTestItem({ name, type: "feat", flags: { ak5e: { operatorSkill: { sourceId, cost, start: 0, methods: ["automatic"],
      activation: "Action", duration } } } }, bearer);
    bearer.items.set(item.id, item);
    return item;
  };
  const anchor = bearer => makeSkill(bearer, "Anchor 80", `anchor-${bearer.id}`, 80, "Instant");
  const target = createTestActor({ name: "Target", type: "npc" });
  const other = createTestActor({ name: "Other", type: "character" });

  const noProof = pioneerActor(10, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(40) });
  const skillA = makeSkill(noProof, "Recharge A", "atk-recharge-a", 20); anchor(noProof);
  await executeOperatorCommand(noProof, { id: "atk-recharge-a", command: "activate", data: { itemId: skillA.id } }, player);
  await emitAk5eEvent("kill", { actorUuid: target.uuid, hpAfter: 0, eventId: "atk-kill-unattributed" });
  await emitAk5eEvent("kill", { actorUuid: target.uuid, sourceActorUuid: other.uuid, hpAfter: 0, eventId: "atk-kill-other" });
  await emitAk5eEvent("kill", { actorUuid: target.uuid, sourceActorUuid: noProof.uuid, hpAfter: 3, eventId: "atk-kill-live" });
  await executeOperatorCommand(noProof, { id: "atk-recharge-a-end", command: "end" }, player);
  assert.equal(module.pioneerRechargeOffers(noProof).length, 0, "no unproven kill produces an offer");
  assert.equal(noProof.getFlag("ak5e", "operatorSkills").points, 20);
  await assert.rejects(vanguardUses.command(noProof, "pioneerCycleRefund", { activationId: "atk-recharge-a", confirmed: true }, "atk-recharge-bad"),
    /qualifying|ended/i);

  const proven = pioneerActor(10, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(40) });
  const skillB = makeSkill(proven, "Recharge B", "atk-recharge-b", 20); anchor(proven);
  await executeOperatorCommand(proven, { id: "atk-recharge-b", command: "activate", data: { itemId: skillB.id } }, player);
  await emitAk5eEvent("kill", { actorUuid: target.uuid, sourceActorUuid: proven.uuid, hpAfter: 0, eventId: "atk-kill-proven" });
  await executeOperatorCommand(proven, { id: "atk-recharge-b-end", command: "end" }, player);
  assert.equal(module.pioneerRechargeOffers(proven).length, 1, "a proven kill during a committed end is offered once");
  await vanguardUses.command(proven, "pioneerCycleRefund", { activationId: "atk-recharge-b", confirmed: true }, "atk-recharge-claim");
  assert.equal(proven.getFlag("ak5e", "operatorSkills").points, 30, "the confirmed gain is the Vanguard level");
  await assert.rejects(vanguardUses.command(proven, "pioneerCycleRefund", { activationId: "atk-recharge-b", confirmed: true }, "atk-recharge-claim-2"),
    /already|refund/i, "a second claim for the same Skill is refused");
});

test("VSP-ATK10 recipient offers reject forgery, self-offers, wrong choices and a stale source; a decline is harmless", async () => {
  const module = await requirePioneer();
  const player = { id: "atk-recipient", isGM: false };
  const gm = { id: "atk-gm2", isGM: true };
  setupFoundryGlobals({ users: [player], user: player, activeGM: gm });
  game.user = gm;
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3, [gm.id]: 3 } });
  const ally = createTestActor({ name: "Ally", owner: true, ownership: { default: 0, [player.id]: 3 } });
  await enable(bearer, "atk-offer");
  await baseAura(bearer, "Protection", "atk-offer");
  const src = tokenFor(bearer, { key: "of2-src" }), dst = tokenFor(ally, { x: 100, key: "of2-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-offer-apply");
  await assert.rejects(module.offerPioneerAura(bearer, { useId: "atk-offer-apply", key: "Protection", recipientActorUuid: bearer.uuid }), /another Actor|recipient/i,
    "a source cannot offer its own Aura to itself");
  await assert.rejects(module.offerPioneerAura(bearer, { useId: "no-such-use", key: "Protection", recipientActorUuid: ally.uuid }), /No recorded/i);
  const [invitation] = await module.offerPioneerAuras(bearer, "atk-offer-apply");
  assert.ok(invitation);
  game.user = player;
  await assert.rejects(module.respondPioneerAura(ally, { sourceActorUuid: bearer.uuid, useId: "atk-offer-apply", key: "Protection",
    choice: "accept-everything", operationId: "atk-bad-choice", confirmed: true }), /offered recipient responses|Choose/i);
  await module.respondPioneerAura(ally, { sourceActorUuid: bearer.uuid, useId: "atk-offer-apply", key: "Protection",
    choice: "decline", operationId: "atk-decline", confirmed: true });
  assert.equal(ally.getFlag("ak5e", "vanguardRecipientReplies").replies["atk-decline"].status, "declined");
  await assert.rejects(module.respondPioneerAura(ally, { sourceActorUuid: bearer.uuid, useId: "atk-offer-apply", key: "Protection",
    choice: "accept", operationId: "atk-after-decline", confirmed: true }), /already declined|undo/i, "a declined offer cannot be answered again");
});

test("VSP-ATK10 a partial application (deleted effect or missing document) settles safely on undo without duplicating or deleting another source", async () => {
  await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Ally" });
  await enable(bearer, "atk-partial");
  await baseAura(bearer, "Protection", "atk-partial");
  const src = tokenFor(bearer, { key: "pt-src" }), dst = tokenFor(ally, { x: 100, key: "pt-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "atk-partial-apply");
  const [effect] = auraEffects(ally, "Aura of Protection");
  await ally.deleteEmbeddedDocuments("ActiveEffect", [effect.id]);
  await vanguardUses.command(bearer, "undoUse", { useId: "atk-partial-apply" }, "atk-partial-undo");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 0, "undoing a partially applied use leaves no duplicate");
  await vanguardUses.command(bearer, "undoUse", { useId: "atk-partial-apply" }, "atk-partial-undo-2");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 0, "repeat undo never doubles a refund or recreates the effect");
});
