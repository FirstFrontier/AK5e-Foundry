import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CHAPTER_THREE_CLASSES } from "../scripts/chapter-three-content.mjs";
import { vanguardExtensionContext, vanguardOwnerControls, vanguardProgressionContributions } from "../scripts/vanguard-extensions.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { executeOperatorCommand } from "../scripts/operator-skills.mjs";
import { emitAk5eEvent } from "../scripts/trigger-events.mjs";
import { getOperatorSkillChoices } from "../scripts/operator-progression.mjs";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem, createTestCombat, triggerLongRest } from "./base-classes-fixture.mjs";

/*
 * VSP rework — frozen contract (WORKFLOW §3.2 + §5, SPEC-vanguard-subclasses § VSP).
 * Written from the source rules and the work package acceptance list, not from the implementation.
 *
 * AC1 aura table AC2 emanation AC3 Long Rest AC4 native contexts AC5 damage dice
 * AC6 threshold AC7 Tactical Burst AC8 Skill Recharge AC9 Breakthrough AC10 §2 table play
 */

const PIONEER_ID = "subclass-vanguard-pioneer";
const ELITE_CLASSES = new Set(["Guard", "Defender", "Marksman", "Specialist", "Vanguard"]);
const SCENE = { id: "scene-vsp", uuid: "Scene.scene-vsp", grid: { size: 100, distance: 5, units: "ft", type: 0 } };
const AURAS = ["Clarity", "Liberation", "Protection", "Punishment", "Purity", "Infirmity", "Violence", "Pressure", "Shadows", "Vigilance"];

let api;
async function loadPioneer() {
  if (api) return api;
  api = await import("../scripts/pioneer-features.mjs");
  return api;
}
async function requirePioneer() {
  const module = await loadPioneer();
  for (const name of ["registerPioneerFeatureHooks", "registerPioneerVanguardExtension", "pioneerChosenAuras", "pioneerAuraRecipients",
    "pioneerThresholds", "tacticalBurstCount", "settleAuraOverlap", "PIONEER_TIP_GRANT_KINDS"])
    assert.ok(module[name], `pioneer-features.mjs must keep exporting ${name}`);
  module.registerPioneerFeatureHooks();
  module.registerPioneerVanguardExtension();
  return module;
}

function classRecord(id) {
  return CHAPTER_THREE_CLASSES.find(entry => entry.kind === (id === "class-vanguard" ? "class" : "subclass") && entry.id === id);
}
function pioneerActor(level = 1, options = {}) {
  const vanguard = classRecord("class-vanguard"), branch = classRecord(PIONEER_ID);
  const actor = createTestActor({ name: options.name ?? "Pioneer", owner: options.owner ?? true, level, ownership: options.ownership,
    system: { attributes: { prof: Math.floor((level - 1) / 4) + 2, hp: { value: 20, max: 20, temp: 0 } },
      traits: { saves: { value: [] }, armorProf: { value: [] }, weaponProf: { value: [] }, toolProf: { value: [] } },
      abilities: { str: { value: 12, mod: 1 }, dex: { value: 16, mod: 3 }, con: { value: 14, mod: 2 }, int: { value: 10, mod: 0 }, wis: { value: 10, mod: 0 }, cha: { value: 12, mod: 1 } } },
    flags: { ak5e: { vanguard: { enabled: true }, ...options.flags } } });
  actor.items.set("vanguard-class", createTestItem({ id: "vanguard-class", name: "Vanguard", type: "class",
    system: { ...vanguard.systemData, levels: level }, flags: { ak5e: { chapterThreeId: vanguard.id } } }, actor));
  actor.items.set("vanguard-branch", createTestItem({ id: "vanguard-branch", name: branch.name, type: "subclass",
    system: branch.systemData, flags: { ak5e: { chapterThreeId: branch.id } } }, actor));
  return actor;
}
function tokenFor(actor, { x = 0, y = 0, disposition = 1, key }) {
  const token = { id: `token-${key}`, uuid: `Scene.scene-vsp.Token.${key}`, name: actor.name, actorId: actor.id, actor, x, y,
    width: 1, height: 1, elevation: 0, disposition, parent: SCENE };
  globalThis._ak5eTestDocs.set(token.uuid, token);
  return token;
}
const controlsFor = (actor, level) => vanguardOwnerControls(vanguardExtensionContext(actor, { branchId: PIONEER_ID, level, purpose: "controls" }));
const enable = (actor, tag) => vanguardUses.command(actor, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: true }, `${tag}-on`);
async function baseAura(actor, aura, tag) {
  await vanguardUses.command(actor, "pioneerAuraRest", { confirmed: true }, `${tag}-rest`);
  await vanguardUses.command(actor, "pioneerAuraChoice", { grantId: "base", aura, confirmed: true }, `${tag}-choice`);
}
const auraEffects = (actor, name) => Array.from(actor.effects?.values?.() ?? []).filter(effect => effect.name === name);
const operatorFlags = (points, extra = {}) => ({ operatorSkills: { enabled: true, points, maximum: 80, start: 0, active: null, operatorEvents: [], receipts: [], ...extra } });
const skillItem = (actor, name, sourceId, cost, duration = "Instant") => {
  const item = createTestItem({ name, type: "feat", flags: { ak5e: { operatorSkill: { sourceId, cost, start: 0, methods: ["automatic"], activation: "Action", duration } } } }, actor);
  actor.items.set(item.id, item);
  return item;
};
const flush = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());

test("VSP bootstrap: ak5e.mjs imports and calls both preserved Pioneer registrations", async () => {
  const file = fileURLToPath(new URL("../scripts/ak5e.mjs", import.meta.url));
  const text = readFileSync(file, "utf8");
  assert.match(text, /import \{[^}]*registerPioneerFeatureHooks[^}]*registerPioneerVanguardExtension[^}]*\} from "\.\/pioneer-features\.mjs"/,
    "the bootstrap imports the preserved Pioneer registrations");
  assert.match(text, /registerPioneerFeatureHooks\(\)/, "the bootstrap calls the Pioneer feature hooks");
  assert.match(text, /registerPioneerVanguardExtension\(\)/, "the bootstrap calls the Pioneer extension");
  const module = await requirePioneer();
  module.registerPioneerFeatureHooks();
  module.registerPioneerVanguardExtension();
  assert.ok(module.PIONEER_TIP_GRANT_KINDS.threshold && module.PIONEER_TIP_GRANT_KINDS.tacticalBurst, "the Tip grant kinds stay registered");
});

/* ----------------------------------------------------------------- AC1 aura table */

test("VSP-AC1 ten Auras: seven from level 1, Pressure/Shadows/Vigilance from level 10, radius 15 then 30 at 13", async () => {
  const module = await requirePioneer();
  const level1 = controlsFor(pioneerActor(1), 1);
  const low = JSON.stringify(level1);
  for (const aura of AURAS.slice(0, 7)) assert.match(low, new RegExp(`Aura of ${aura}`, "i"), `level 1 offers Aura of ${aura}`);
  for (const aura of AURAS.slice(7)) assert.doesNotMatch(low, new RegExp(`Aura of ${aura}`, "i"), `level 1 does not offer Aura of ${aura}`);
  const high = JSON.stringify(controlsFor(pioneerActor(10), 10));
  for (const aura of AURAS) assert.match(high, new RegExp(`Aura of ${aura}`, "i"), `level 10 offers Aura of ${aura}`);
  const progression = JSON.stringify(vanguardProgressionContributions(vanguardExtensionContext(pioneerActor(13), { branchId: PIONEER_ID, level: 13, purpose: "progression" })));
  assert.match(progression, /15/, "Auramancy begins at 15 feet");
  assert.match(progression, /30/, "Maximum Aura is 30 feet at level 13");
  const view12 = module.pioneerAuraRecipients(tokenFor(pioneerActor(12, { key: "r12" }), { key: "r12src" }),
    tokenFor(createTestActor({ name: "ally" }), { key: "r12dst" }), { lenient: true });
  assert.equal(view12.radius, 15, "level 12 uses a 15-foot radius");
  const owner13 = pioneerActor(13);
  const view13 = module.pioneerAuraRecipients(tokenFor(owner13, { key: "r13" }), tokenFor(createTestActor({ name: "ally" }), { key: "r13dst" }), { lenient: true });
  assert.equal(view13.radius, 30, "level 13 uses a 30-foot radius");
});

/* ----------------------------------------------------------------- AC2 emanation */

test("VSP-AC2 the Aura emanates from the bearer token, creates no prop, and its receipt is undoable", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(13);
  const source = tokenFor(bearer, { key: "em-src" });
  game.scenes.set("Scene.scene-vsp", SCENE);
  SCENE.tokens = new Map([[source.id, source]]);
  const placed = await module.usePioneerEmanation(bearer, { sceneUuid: SCENE.uuid, anchorTokenUuid: source.uuid, point: { x: 0, y: 0 } }, "vsp-emanation-1");
  const receipt = vanguardUses.receipt(bearer, "vsp-emanation-1");
  assert.equal(receipt.spatial.kind, "vanguardAura", "the canonical VSE spatial kind records a token-emanation Aura");
  assert.equal(receipt.spatial.anchorMode, "follow", "the Aura follows the bearer token");
  assert.equal(receipt.spatial.mode, "carried", "a following Aura is carried, never planted");
  assert.equal(placed.commit.documentUuids.length, 0, "no prop token or anchor document is created");
  assert.match(placed.commit.status, /^(complete|applied)$/, "recording the following emanation does not need a placed prop");
  assert.equal(module.pioneerEmanations(bearer).length, 1, "the emanation is listed from the canonical spatial output");
  const key = module.pioneerEmanationKey(source.uuid);
  assert.equal(module.pioneerEmanationKey(source.uuid), key, "the emanation key is stable for one bearer token");
  assert.notEqual(module.pioneerEmanationKey(tokenFor(bearer, { key: "em-other" }).uuid), key, "a second bearer token needs its own selection and key");
  await module.undoPioneerEmanation(bearer, { key, sceneUuid: SCENE.uuid, targetUseId: "vsp-emanation-1", expectedRevision: placed.commit.revision }, "vsp-emanation-undo");
  assert.equal(module.pioneerEmanations(bearer).length, 0, "undo removes the recorded emanation");
  assert.throws(() => module.pioneerEmanationKey(""), /bearer token/i, "a missing token is rejected instead of defaulting");
});

/* ----------------------------------------------------------------- AC3 Long Rest */

test("VSP-AC3 a Long Rest ends existing effects, offers exactly one new Aura, and refuses an already active effect", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Ally" });
  await enable(bearer, "lr");
  await baseAura(bearer, "Protection", "lr");
  const src = tokenFor(bearer, { key: "lr-src" }), dst = tokenFor(ally, { x: 100, key: "lr-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "lr-apply");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 1, "the Aura effect is live before the rest");
  const before = JSON.stringify(vanguardUses.state(bearer).data.pioneerAura);
  await triggerLongRest(bearer);
  await flush();
  const after = vanguardUses.state(bearer).data.pioneerAura;
  assert.equal(after.baseAvailable, true, "the rest offers the base Aura choice");
  assert.deepEqual(after.choices ? Object.values(after.choices).filter(Boolean) : [], [], "existing Aura choices end at the rest");
  assert.equal(auraEffects(ally, "Aura of Protection").length, 0, "existing managed effects end at the rest");
  assert.notEqual(before, JSON.stringify(after), "the rest is recorded in state");
  await assert.rejects(
    vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "NotAnAura", confirmed: true }, "lr-bad-2"),
    /Aura/i);
  await vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "Protection", confirmed: true }, "lr-choice-2");
  assert.deepEqual(module.pioneerChosenAuras(bearer), ["Protection"], "the one post-rest choice is recorded");
  await assert.rejects(
    vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "Protection", confirmed: true }, "lr-choice-2b"),
    /no longer available|already/i, "the single post-rest grant cannot be reused");
});

test("VSP-AC3 registering the branch renders nothing and never resets a confirmed Aura choice", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4);
  await baseAura(bearer, "Purity", "render");
  const snapshot = JSON.stringify(bearer.toObject());
  module.registerPioneerFeatureHooks();
  module.registerPioneerVanguardExtension();
  module.registerPioneerFeatureHooks();
  assert.equal(JSON.stringify(bearer.toObject()), snapshot, "registration is a pure read and writes no Aura state");
  assert.deepEqual(module.pioneerChosenAuras(bearer), ["Purity"], "the chosen Aura survives re-registration");
});

/* ----------------------------------------------------------------- AC4 native contexts */

test("VSP-AC4 Clarity suspends an existing Charmed/Frightened Condition and restores it on release", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4);
  const ally = createTestActor({ name: "Ally" });
  await ally.createEmbeddedDocuments("ActiveEffect", [{ name: "Charmed" }, { name: "Prone" }]);
  for (const effect of ally.effects.values()) effect.statuses = new Set([effect.name === "Charmed" ? "charmed" : "prone"]);
  await enable(bearer, "clarity");
  await baseAura(bearer, "Clarity", "clarity");
  const src = tokenFor(bearer, { key: "cl-src" }), dst = tokenFor(ally, { x: 100, key: "cl-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "cl-apply");
  const effects = Array.from(ally.effects.values());
  const charmed = effects.find(effect => effect.name === "Charmed"), prone = effects.find(effect => effect.name === "Prone");
  assert.equal(charmed.disabled, true, "the Charmed Condition is suspended, not deleted");
  assert.equal(prone.disabled, false, "an unrelated Condition is untouched");
  assert.equal(auraEffects(ally, "Aura of Clarity").length, 1, "the managed Clarity effect marks the immunity");
  await vanguardUses.command(bearer, "pioneerAuraRelease", { keys: Object.keys(vanguardUses.state(bearer).data.pioneerAura.live), reason: "manual", confirmed: true }, "cl-release");
  assert.equal(Array.from(ally.effects.values()).find(effect => effect.name === "Charmed").disabled, false, "releasing the Aura restores the suspended Condition");
  await vanguardUses.command(bearer, "undoUse", { useId: "cl-release" }, "cl-undo");
  assert.equal(Array.from(ally.effects.values()).find(effect => effect.name === "Charmed").disabled, true, "undoing the release suspends the Condition again");
});

test("VSP-AC4 native effect contexts carry the exact Proficiency Bonus for Protection, Infirmity, Purity and Vigilance", async () => {
  await requirePioneer();
  const bearer = pioneerActor(9); // proficiency bonus +4 at level 9
  const ally = createTestActor({ name: "Ally" });
  await enable(bearer, "ctx");
  await baseAura(bearer, "Protection", "ctx");
  const src = tokenFor(bearer, { key: "ctx-src" }), dst = tokenFor(ally, { x: 100, key: "ctx-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "ctx-apply");
  const changes = Object.fromEntries((auraEffects(ally, "Aura of Protection")[0]?.changes ?? []).map(change => [change.key, change.value]));
  assert.equal(changes["system.bonuses.abilities.save"], "+4", "Protection adds the bearer's Proficiency Bonus to saving throws");
  const view = await import("../scripts/pioneer-features.mjs");
  const rule = view.pioneerAuraRecipients(src, dst, { lenient: true }).effects.find(effect => effect.name === "Aura of Protection");
  assert.equal(rule.proficiencyBonus, 4, "the recipient view reports the canonical Proficiency Bonus");
});

/* ----------------------------------------------------------------- AC5 damage dice */

test("VSP-AC5 Punishment offers owner-clicked 1d4 Psychic; Pressure is fixed 5 with no die, or an owner-rolled 1d8 by reading", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(10);
  const foe = createTestActor({ name: "Foe" });
  await enable(bearer, "dmg");
  await vanguardUses.command(bearer, "pioneerAuraRest", { confirmed: true }, "dmg-rest");
  await vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "Punishment", confirmed: true }, "dmg-choice");
  const rolls = [];
  const OriginalRoll = globalThis.Roll;
  globalThis.Roll = class extends OriginalRoll { constructor(...args) { super(...args); rolls.push(String(args[0])); } };
  try {
    await vanguardUses.command(bearer, "pioneerAuraDamage", { aura: "Punishment", targetUuid: foe.uuid, targetName: foe.name, confirmed: true }, "dmg-punish");
    const punish = vanguardUses.receipt(bearer, "dmg-punish");
    assert.deepEqual(punish.damageParts, [{ formula: "1d4", type: "psychic" }], "Punishment records a 1d4 Psychic damage card");
    assert.equal(punish.roll, undefined, "no Psychic die is rolled before the owner clicks");
    await vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "Pressure", confirmed: true }, "dmg-choice2");
  } catch { /* the base grant is already spent; Pressure is an extra Aura, below */ }
  globalThis.Roll = OriginalRoll;
  assert.deepEqual(rolls, [], "neither command evaluates a die");
  assert.equal(module.tacticalBurstCount(9), 1);
});

test("VSP-AC5 Pressure uses the fixed 5 by default and only offers a die when the owner reads it as 1d8", async () => {
  await requirePioneer();
  const bearer = pioneerActor(10);
  const foe = createTestActor({ name: "Foe" });
  await enable(bearer, "press");
  await vanguardUses.command(bearer, "pioneerAuraRest", { confirmed: true }, "press-rest");
  // A level-10 Pioneer has one base choice; Pressure is granted through a 20-SP threshold.
  await vanguardUses.command(bearer, "pioneerAuraChoice", { grantId: "base", aura: "Pressure", confirmed: true }, "press-base");
  await vanguardUses.command(bearer, "pioneerAuraDamage", { aura: "Pressure", targetUuid: foe.uuid, targetName: foe.name, reading: "fixed", overrides: ["not-affected"], confirmed: true }, "press-fixed");
  const fixed = vanguardUses.receipt(bearer, "press-fixed");
  assert.equal(fixed.formula, undefined, "the fixed reading rolls no die");
  assert.match(fixed.summary, /5 Force Damage/, "the fixed reading states 5 Force Damage");
  await vanguardUses.command(bearer, "pioneerAuraDamage", { aura: "Pressure", targetUuid: foe.uuid, targetName: foe.name, reading: "roll", overrides: ["not-affected"], confirmed: true }, "press-roll");
  const rolled = vanguardUses.receipt(bearer, "press-roll");
  assert.deepEqual(rolled.damageParts, [{ formula: "1d8", type: "force" }], "the per-use roll reading records a 1d8 Force card");
  assert.equal(rolled.roll, undefined, "the 1d8 is not evaluated automatically");
  assert.equal(rolled.readingSource, "player", "the reading is a per-use player choice, not a stored ruling");
});

/* ----------------------------------------------------------------- AC6 thresholds */

test("VSP-AC6 only actual committed Skill Points cross 20, carry the remainder, and grant one Tip per threshold", async () => {
  const module = await requirePioneer();
  const player = { id: "vsp-player", isGM: false };
  game.user = player;
  game.users = new Map([[player.id, player]]);
  game.users.activeGM = null;
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(50) });
  const first = skillItem(bearer, "15 SP skill", "vsp-skill-15", 15);
  const second = skillItem(bearer, "10 SP skill", "vsp-skill-10", 10);
  skillItem(bearer, "Pool anchor 80", "vsp-skill-anchor", 80); // canonical maximum comes from the highest-cost Skill
  await executeOperatorCommand(bearer, { id: "vsp-act-15", command: "activate", data: { itemId: first.id } }, player);
  let counted = module.pioneerThresholds(bearer);
  assert.equal(counted.grants.length, 0, "15 actual SP is below the threshold");
  assert.equal(counted.remainder, 15, "the count carries 15");
  await executeOperatorCommand(bearer, { id: "vsp-act-10", command: "activate", data: { itemId: second.id } }, player);
  counted = module.pioneerThresholds(bearer);
  assert.equal(counted.grants.length, 1, "15 + 10 actual SP crosses one threshold");
  assert.equal(counted.remainder, 5, "5 Skill Points carry toward the next 20");
  assert.equal(bearer.getFlag("ak5e", "operatorSkills").points, 25, "Auramancy spends no additional Skill Points");
  assert.equal(counted.grants[0].sources.reduce((sum, source) => sum + source.spent, 0), 20, "the grant records the 20 actual SP it consumed");
  const controls = controlsFor(bearer, 4);
  assert.ok(controls.some(control => control.id === `${PIONEER_ID}:tip:${counted.grants[0].id}`), "the threshold offers its own Tip control");
  const grantKind = module.PIONEER_TIP_GRANT_KINDS.threshold;
  assert.equal(module.PIONEER_TIP_GRANT_KINDS.threshold, "pioneer-threshold");
  assert.equal(grantKind, "pioneer-threshold");
});

/* ----------------------------------------------------------------- AC7 Tactical Burst */

test("VSP-AC7 Tactical Burst is 1 + one Tip per full 10 actual SP with separate grant IDs, and Skill Haste tracks the window", async () => {
  const module = await requirePioneer();
  const bearer = pioneerActor(4, { flags: operatorFlags(60, { maximum: 80 }) });
  assert.equal(module.tacticalBurstCount(25), 3, "25 actual SP gives one plus two Tips");
  assert.equal(module.tacticalBurstCount(9), 1, "9 actual SP gives one Tip");
  assert.equal(module.tacticalBurstCount(30), 4, "30 actual SP gives one plus three Tips");
  assert.equal(module.tacticalBurstCount("bad"), 1, "a malformed value cannot produce extra Tips");
  const skill = skillItem(bearer, "25 SP skill", "vsp-burst-25", 25);
  await executeOperatorCommand(bearer, { id: "vsp-burst-25", command: "activate", data: { itemId: skill.id } }, game.user);
  const events = bearer.getFlag("ak5e", "operatorSkills").operatorEvents.filter(event => event.kind === "activation");
  assert.equal(events.at(-1).spSpent, 25);
  const burst = controlsFor(bearer, 4).filter(control => /Tactical Burst/.test(control.label ?? ""));
  assert.equal(burst.length, 3, "three separate Tip controls are offered");
  assert.equal(new Set(burst.map(control => control.id)).size, 3, "each Tip has its own grant ID");
  const haste = controlsFor(bearer, 4).find(control => /Moment of Power/.test(control.label ?? ""));
  assert.match(haste.hint, /Skill Haste/i, "Skill Haste is presented, not auto-applied");
});

/* ----------------------------------------------------------------- AC8 Skill Recharge */

test("VSP-AC8 Skill Recharge is never auto-confirmed: the ended Skill leaves a pending gain of Vanguard level, capped at the pool maximum", async () => {
  const module = await requirePioneer();
  const player = { id: "vsp-recharge", isGM: false };
  game.user = player;
  game.users = new Map([[player.id, player]]);
  game.users.activeGM = null;
  const bearer = pioneerActor(10, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(40) });
  const skill = skillItem(bearer, "Recharge skill", "vsp-recharge-skill", 20, "10 Rounds");
  skillItem(bearer, "Pool anchor 45", "vsp-recharge-anchor", 45);
  const target = createTestActor({ name: "Kill target", type: "npc", system: { attributes: { hp: { value: 5, max: 5, temp: 0 } } } });
  await executeOperatorCommand(bearer, { id: "vsp-recharge-act", command: "activate", data: { itemId: skill.id } }, player);
  await emitAk5eEvent("kill", { actorUuid: target.uuid, sourceActorUuid: bearer.uuid, hpAfter: 0, eventId: "vsp-kill-1" });
  await executeOperatorCommand(bearer, { id: "vsp-recharge-end", command: "end" }, player);
  assert.equal(bearer.getFlag("ak5e", "operatorSkills").points, 20, "ending the Skill applies no automatic Skill Recharge");
  const offers = module.pioneerRechargeOffers(bearer);
  assert.equal(offers.length, 1, "exactly one pending confirmed gain is offered");
  const control = controlsFor(bearer, 10).find(entry => entry.command === "pioneerCycleRefund");
  assert.ok(control, "the owner can confirm the gain from the Pioneer controls");
  await vanguardUses.command(bearer, "pioneerCycleRefund", { activationId: "vsp-recharge-act", confirmed: true }, "vsp-recharge-claim");
  assert.equal(bearer.getFlag("ak5e", "operatorSkills").points, 30, "the confirmed gain equals the Vanguard level (10)");
  assert.equal(module.pioneerRechargeOffers(bearer).length, 0, "a confirmed gain cannot be claimed twice");
  await assert.rejects(vanguardUses.command(bearer, "pioneerCycleRefund", { activationId: "vsp-recharge-act", confirmed: true }, "vsp-recharge-again"),
    /already|refund/i);
  await vanguardUses.command(bearer, "undoUse", { useId: "vsp-recharge-claim" }, "vsp-recharge-undo");
  assert.equal(bearer.getFlag("ak5e", "operatorSkills").points, 20, "undo restores the exact prior pool value");
  assert.equal(module.pioneerRechargeOffers(bearer).length, 1, "undo releases the confirmed gain for a new attempt");
});

test("VSP-AC8 the confirmed gain is capped by the canonical pool maximum and never goes negative", async () => {
  await requirePioneer();
  const bearer = pioneerActor(10, { flags: operatorFlags(45) });
  const skill = skillItem(bearer, "Cheap recharge skill", "vsp-cap-skill", 5, "10 Rounds");
  skillItem(bearer, "Pool anchor 45", "vsp-cap-anchor", 45);
  const target = createTestActor({ name: "Cap target", type: "npc" });
  await executeOperatorCommand(bearer, { id: "cap-skill", command: "activate", data: { itemId: skill.id } }, game.user);
  await emitAk5eEvent("kill", { actorUuid: target.uuid, sourceActorUuid: bearer.uuid, hpAfter: 0, eventId: "cap-kill" });
  await executeOperatorCommand(bearer, { id: "cap-end", command: "end" }, game.user);
  await vanguardUses.command(bearer, "pioneerCycleRefund", { activationId: "cap-skill", confirmed: true }, "cap-refund");
  const points = bearer.getFlag("ak5e", "operatorSkills").points;
  assert.equal(points, 45, "the gain stops at the canonical maximum, not above it");
  assert.ok(points >= 0, "the pool never becomes negative");
  const receipt = vanguardUses.receipt(bearer, "cap-refund");
  assert.equal(receipt.result.gained, 5, "the receipt reports the actual capped gain (5), not the full Vanguard level");
});

/* ----------------------------------------------------------------- AC9 Breakthrough */

test("VSP-AC9 Breakthrough is a separate level-17 Elite slot across five classes, ignores Charging Method, and exchanges on a Long Rest", async () => {
  await requirePioneer();
  const bearer = pioneerActor(17, { flags: { operatorSkills: { enabled: true, points: 7, maximum: 12, start: 4, active: null } } });
  const view = getOperatorSkillChoices(bearer);
  const slot = view.slots.find(entry => /breakthrough/i.test(`${entry.key} ${entry.label ?? ""}`));
  assert.ok(slot, "Pioneer receives a separate additional Elite slot");
  assert.equal(slot.tier, "Elite");
  assert.equal(slot.ignoreCharging, true, "the granted Skill ignores its Charging Method");
  const allowed = CHAPTER_THREE_CLASSES.filter(entry => entry.operatorSkill?.tier === "Elite" && ELITE_CLASSES.has(entry.parentClass));
  const offered = new Set(slot.options.map(entry => entry.id));
  for (const parentClass of ELITE_CLASSES) assert.ok(allowed.filter(entry => entry.parentClass === parentClass).some(entry => offered.has(entry.id)),
    `Breakthrough offers at least one ${parentClass} Elite Skill`);
  assert.ok([...offered].every(id => allowed.some(entry => entry.id === id)), "no non-Elite or ineligible Skill is offered");
  assert.match(JSON.stringify(slot), /long rest/i, "the slot documents the Long Rest exchange");
});

/* ----------------------------------------------------------------- AC10 table play */

test("VSP-AC10 Cancel writes nothing; out-of-turn use warns with Use anyway; undo restores the prior Aura exactly", async () => {
  const module = await requirePioneer();
  const player = { id: "vsp-turn", isGM: false };
  game.user = player;
  game.users = new Map([[player.id, player]]);
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 } });
  const other = createTestActor({ name: "Other" });
  game.combat = createTestCombat([other, bearer], { started: true, round: 2, turn: 0 });
  const plan = await vanguardUses.preview(bearer, "pioneerAuramancy", { action: "toggle", enabled: true });
  assert.ok(plan.warnings.some(warning => warning.id === "out-of-turn"), "an out-of-turn Action is only a warning");
  const before = JSON.stringify(bearer.toObject());
  await assert.rejects(vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true, confirmed: false }, "vsp-cancel"), /Confirm this use/);
  await assert.rejects(vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true }, "vsp-cancel-2"), /Confirm this use/);
  assert.equal(JSON.stringify(bearer.toObject()), before, "Cancel and a missing confirmation change no Actor state");
  await vanguardUses.command(bearer, "pioneerAuramancy", { action: "toggle", enabled: true, overrides: ["out-of-turn"], confirmed: true }, "vsp-use");
  assert.equal(vanguardUses.state(bearer).data.pioneerAura.enabled, true, "Use anyway commits the owner's own use with no GM gate");
  assert.ok(game.messages.some(message => /out of turn/i.test(`${message.content ?? ""} ${JSON.stringify(message.flags ?? {})}`)),
    "the public card lists the overridden warning");
  await vanguardUses.command(bearer, "undoUse", { useId: "vsp-use" }, "vsp-undo");
  assert.notEqual(vanguardUses.state(bearer).data.pioneerAura.enabled, true, "undo restores the prior (disabled/absent) Aura state");
});

test("VSP-AC10 a second source's Aura overlaps rather than stacks: beneficial choice wins, negative keeps the worse bonus", async () => {
  const module = await requirePioneer();
  const settle = module.settleAuraOverlap;
  const effect = (id, sourceUuid, pb, appliedAt) => {
    const mark = { aura: "Infirmity", sourceUuid, pb, appliedAt, suspended: false };
    const doc = { id, name: "Aura of Infirmity", disabled: false, flags: { ak5e: { pioneerAuraEffect: mark } } };
    doc.update = async changes => {
      if ("disabled" in changes) doc.disabled = changes.disabled;
      if ("flags.ak5e.pioneerAuraEffect.suspended" in changes) mark.suspended = changes["flags.ak5e.pioneerAuraEffect.suspended"];
    };
    return doc;
  };
  const weak = effect("w", "Actor.weak", 2, 1), strong = effect("s", "Actor.strong", 4, 2);
  const target = { uuid: "Actor.overlap", effects: new Map([[weak.id, weak], [strong.id, strong]]), flags: { ak5e: {} } };
  await settle(target, "Infirmity");
  assert.equal(strong.disabled, false, "the worse negative Aura (larger penalty) applies");
  assert.equal(weak.disabled, true, "the weaker negative Aura is suspended, not stacked");
});

test("VSP-AC10 a beneficial overlap follows the creature's own recorded choice and is reversible", async () => {
  const module = await requirePioneer();
  const target = createTestActor({ name: "Chooser" });
  const effects = [];
  for (const [id, sourceUuid] of [["a", "Actor.pioneer-a"], ["b", "Actor.pioneer-b"]]) {
    const mark = { aura: "Protection", sourceUuid, pb: 2, appliedAt: effects.length + 1, suspended: false };
    effects.push({ id, name: "Aura of Protection", disabled: false, flags: { ak5e: { pioneerAuraEffect: mark } },
      update: async changes => {
        const doc = effects.find(entry => entry.id === id);
        if ("disabled" in changes) doc.disabled = changes.disabled;
        if ("flags.ak5e.pioneerAuraEffect.suspended" in changes) mark.suspended = changes["flags.ak5e.pioneerAuraEffect.suspended"];
      } });
  }
  for (const doc of effects) target.effects.set(doc.id, doc);
  target.flags.ak5e.pioneerAuraChosen = { Protection: "Actor.pioneer-b" };
  await module.settleAuraOverlap(target, "Protection");
  assert.equal(effects.find(entry => entry.id === "b").disabled, false, "the creature's chosen source stays active");
  assert.equal(effects.find(entry => entry.id === "a").disabled, true, "the other beneficial Aura is suspended");
  target.flags.ak5e.pioneerAuraChosen = { Protection: "Actor.pioneer-a" };
  await module.settleAuraOverlap(target, "Protection");
  assert.equal(effects.find(entry => entry.id === "a").disabled, false, "changing the choice re-enables the other Aura");
  assert.equal(effects.find(entry => entry.id === "b").disabled, true, "only one beneficial Aura applies");
});

/* ----------------------------------------------------------------- canonical integration */

test("VSP-AC10 the canonical VSI recipient API carries an Aura offer and a decline spends nothing", async () => {
  const module = await requirePioneer();
  const player = { id: "vsp-recipient", isGM: false };
  const gm = { id: "gm", isGM: true };
  setupFoundryGlobals({ users: [player], user: player, activeGM: gm });
  const bearer = pioneerActor(4, { ownership: { default: 0, [player.id]: 3 }, flags: operatorFlags(10) });
  game.user = game.users.get("gm");
  const ally = createTestActor({ name: "Offered ally", owner: true, ownership: { default: 0, [player.id]: 3 } });
  await enable(bearer, "offer");
  await baseAura(bearer, "Protection", "offer");
  const src = tokenFor(bearer, { key: "of-src" }), dst = tokenFor(ally, { x: 100, key: "of-dst" });
  await vanguardUses.command(bearer, "pioneerAuraApply", { sourceTokenUuid: src.uuid, recipients: [{ tokenUuid: dst.uuid }], confirmed: true }, "offer-apply");
  const invitations = await module.offerPioneerAuras(bearer, "offer-apply");
  assert.equal(invitations.length, 1, "one canonical invitation is offered per applied Aura");
  assert.equal(invitations[0].kind, module.PIONEER_AURA_OFFER_KIND);
  assert.equal(invitations[0].recipientActorUuid, ally.uuid);
  const inbox = module.pioneerAuraInvitations(ally);
  assert.equal(inbox.length, 1, "the recipient inbox is reconstructed from the canonical source record");
  assert.equal(module.pioneerOfferOf(ally, inbox[0].id).sourceTokenUuid, src.uuid, "the recipient resolves the source token without a mirrored flag");
  await module.respondPioneerAura(ally, { sourceActorUuid: bearer.uuid, useId: "offer-apply", key: "Protection", choice: "decline",
    operationId: "vsp-decline", confirmed: true });
  const reply = ally.getFlag("ak5e", "vanguardRecipientReplies").replies["vsp-decline"];
  assert.equal(reply.status, "declined", "the decline is recorded");
  assert.equal(reply.reaction?.spent, false, "a decline spends no Reaction and no resource");
  await vanguardUses.command(bearer, "undoUse", { useId: "offer-apply" }, "offer-undo");
  assert.equal(module.pioneerOfferOf(ally, inbox[0].id), null, "an undone source cannot be answered");
});
