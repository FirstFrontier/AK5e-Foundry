/**
 * P-G attack suite — vanguard-pg, post-candidate attack pass (adversary).
 *
 * Target: the MERGED shared Tip grant-dependency candidate (`.codex-work/lanes/vanguard-pg/merge-1.diff`:
 * vanguard-extensions.mjs grant checker; vanguard-uses.mjs Tip plan dependency copy, `sanitizedTipData`,
 * `undoOperatorActivation` pre-check/apply/`activationUndoApplied` re-assertion, `tipOfTheSpear.undoNotes`,
 * `assertUndoTipTargets`). Expectations come from BRIEF-vanguard-pg-TESTER.md §4/§5 (clauses 1-8, PG01-PG08)
 * and SPEC-vanguard-acp.md §3.1-§3.4 — not from whatever the candidate happens to do. This suite attacks the
 * seams the frozen suite does not cover; no frozen case is duplicated, and no frozen test or production file
 * is edited. Node built-in runner only: no git, no network, no Foundry.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem } from "./base-classes-fixture.mjs";
import { vanguardUses } from "../scripts/vanguard-uses.mjs";
import { VANGUARD_CLASS_ID } from "../scripts/vanguard-rules.mjs";
import { registerVanguardTipGrantSource, checkVanguardTipGrant } from "../scripts/vanguard-extensions.mjs";

test.beforeEach(() => setupFoundryGlobals());
test.afterEach(() => teardownFoundryGlobals());

const TIP_FEATURE_ID = "class-feature-vanguard-1st-level-tip-of-the-spear-3092";
const WARN = ["range", "range-unverified", "visibility-unverified", "alliance-unverified", "level", "reaction"];
// A second Quick off the Mark on one actor also warns "already-armed"; the grant, not the table, decides these cases.
const ARM = [...WARN, "already-armed"];

const mkItem = (name, type, flags, system = {}) => createTestItem({ name, type, system, flags });
/** A Vanguard with the Tip feature; `operator` optionally seeds a real Operator Skill ledger. */
function vanguard({ name = "Vanguard", operator = null } = {}) {
  return createTestActor({ name,
    items: [mkItem("Vanguard", "class", { ak5e: { chapterThreeId: VANGUARD_CLASS_ID } }, { levels: 5 }),
      mkItem("1st Level: Tip of the Spear", "feat", { ak5e: { chapterThreeId: TIP_FEATURE_ID } })],
    system: { attributes: { prof: 3, hp: { value: 20, max: 20, temp: 0 } } },
    flags: { ak5e: { vanguard: { enabled: true }, ...(operator ? { operatorSkills: operator } : {}) } } });
}
const allyOf = name => createTestActor({ name, system: { attributes: { hp: { value: 10, max: 10, temp: 0 }, movement: { walk: 30 } } } });
const activation = (id, extra = {}) => ({ id: `${id}:activation`, activationId: id, kind: "activation",
  sourceId: "operator-skill-vanguard-basic-leading-lance", committed: true, spSpent: 2, name: "P-G attack activation", ...extra });
const ledger = (points, maximum, events) => ({ points, maximum, enabled: true, operatorEvents: events });

const tipCmd = (actor, target, opId, grant = {}) => vanguardUses.command(actor, "tipOfTheSpear",
  { targetUuid: target.uuid, targetName: target.name, overrides: WARN, confirmed: true, choice: 1, ...grant }, opId);
const undo = (actor, useId, opId) => vanguardUses.command(actor, "undoUse", { useId }, opId ?? `atk-undo-${useId}`);
const undoActivation = (actor, activationId, opId) => vanguardUses.command(actor, "undoOperatorActivation",
  { activationId, confirmed: true, overrides: [] }, opId);
const receiptOf = (actor, useId) => vanguardUses.receipt(actor, useId);
const storedLedger = actor => actor.flags?.ak5e?.vanguardUses?.undo ?? [];
const effectsOn = (target, opId) => [...target.effects.values()].filter(effect => effect.flags?.ak5e?.vanguardUsesEffect?.opId === opId);
const ledgerLength = actor => vanguardUses.state(actor).undo.length;
const liveForKey = (actor, kind, eventId, grantIndex) => vanguardUses.state(actor).undo.filter(entry => entry.command === "tipOfTheSpear"
  && entry.status !== "undone" && entry.data?.grantKind === kind && entry.data?.sourceEventId === eventId
  && (grantIndex === undefined || entry.data?.grantIndex === grantIndex)).length;
/** A stored-receipt rewrite of the kind a document owner can produce (the clause-8 tamper threat model). */
async function rewriteLedger(actor, mutate) {
  const state = structuredClone(actor.flags?.ak5e?.vanguardUses ?? { undo: [], data: {} });
  mutate(state.undo);
  await actor.update({ "flags.ak5e.vanguardUses": state });
}
const isLiveSelfReceipt = (actor, id) => vanguardUses.state(actor).undo.some(entry => entry.id === id && entry.status !== "undone");

/* ========================================================================= A. validator return surfaces */

const atk01 = { value: null };
registerVanguardTipGrantSource("atk01-shape", () => atk01.value);

/** Every case must reject the WHOLE claim (clauses 1/3/4 plus strict technical inputs) and write nothing. */
const REJECTIONS = [
  ["valid parent plus one unresolved activation", ctx => ({ ok: true, parentUseId: ctx.parent, operatorSources: [{ actorUuid: ctx.self, activationId: "real-act" }, { actorUuid: ctx.self, activationId: "ghost-act" }] })],
  ["valid parent plus malformed targetUuid", ctx => ({ ok: true, parentUseId: ctx.parent, targetUuid: 7 })],
  ["valid parent plus wrong-case rangeMode", ctx => ({ ok: true, parentUseId: ctx.parent, rangeMode: "BASE" })],
  ["valid parent plus unknown repeatPolicy", ctx => ({ ok: true, parentUseId: ctx.parent, repeatPolicy: "always" })],
  ["operatorSources array with a hole", ctx => ({ ok: true, operatorSources: [{ actorUuid: ctx.self, activationId: "real-act" }, ,] })], // eslint-disable-line no-sparse-arrays
  ["operatorSources array-like object", ctx => ({ ok: true, operatorSources: { 0: { actorUuid: ctx.self, activationId: "real-act" }, length: 1 } })],
  ["operatorSources string", ctx => ({ ok: true, operatorSources: `${ctx.self}/real-act` })],
  ["entry with only actorUuid", ctx => ({ ok: true, operatorSources: [{ actorUuid: ctx.self }] })],
  ["entry with an empty activationId", ctx => ({ ok: true, operatorSources: [{ actorUuid: ctx.self, activationId: "" }] })],
  ["entry that is an array", ctx => ({ ok: true, operatorSources: [[ctx.self, "real-act"]] })],
  ["ok truthy but not the literal true", ctx => ({ ok: 1, parentUseId: ctx.parent })],
  ["ok string true", ctx => ({ ok: "true", parentUseId: ctx.parent })],
  ["thenable answer", ctx => ({ ok: true, then() {}, parentUseId: ctx.parent })],
  ["prototype key nested under an unknown field", ctx => ({ ok: true, parentUseId: ctx.parent, extra: JSON.parse('{"deep":{"__proto__":{"atkPolluted":true}}}') })],
  ["prototype key inside an operatorSources entry", ctx => ({ ok: true, operatorSources: [JSON.parse(`{"actorUuid":"${ctx.self}","activationId":"real-act","__proto__":{"atkPolluted":true}}`)] })],
  ["whitespace-only parentUseId", ctx => ({ ok: true, parentUseId: "   " })],
  ["padded parentUseId of a live receipt", ctx => ({ ok: true, parentUseId: ` ${ctx.parent} ` })],
  ["parentUseId naming the claim's own receipt id", ctx => ({ ok: true, parentUseId: ctx.own })],
  ["parentUseId naming an undone same-actor receipt", ctx => ({ ok: true, parentUseId: ctx.dead })],
  ["parentUseId naming a live receipt of another actor", ctx => ({ ok: true, parentUseId: ctx.foreign })],
  ["uppercase actorUuid variant of a real activation", ctx => ({ ok: true, operatorSources: [{ actorUuid: ctx.self.toUpperCase(), activationId: "real-act" }] })],
  ["throwing getter", ctx => ({ ok: true, get parentUseId() { throw new Error(`side effect ${ctx.parent}`); } })]
];

test("ATK01: malformed or hostile validator returns reject the whole claim and write nothing", async () => {
  const actor = vanguard({ name: "Athena", operator: ledger(4, 10, [activation("real-act")]) });
  const foreign = vanguard({ name: "Foreign" });
  const ally = allyOf("Aimie");
  await vanguardUses.command(foreign, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk01-foreign");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk01-parent");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk01-dead");
  await undo(actor, "atk01-dead");
  for (const [index, [label, build]] of REJECTIONS.entries()) {
    const own = `atk01-reject-${index}`;
    atk01.value = build({ self: actor.uuid, parent: "atk01-parent", dead: "atk01-dead", foreign: "atk01-foreign", own });
    const checked = checkVanguardTipGrant("atk01-shape", actor, `atk01-ev-${index}`, 1);
    assert.equal(checked.ok, false, `${label}: the shared checker must not accept this return`);
    assert.ok(typeof checked.reason === "string" && checked.reason.length > 0, `${label}: a rejection carries a reason`);
    assert.equal(checked.parentUseId, undefined, `${label}: a rejected return leaks no parent authority`);
    assert.equal(checked.operatorSources, undefined, `${label}: a rejected return leaks no activation authority`);
    const before = JSON.stringify(actor.flags.ak5e);
    const allyWrites = ally.writes.length;
    await assert.rejects(() => tipCmd(actor, ally, own, { grantKind: "atk01-shape", sourceEventId: `atk01-ev-${index}`, grantIndex: 1 }),
      `${label}: the claim must reject`);
    assert.equal(receiptOf(actor, own), null, `${label}: no receipt is recorded`);
    assert.equal(JSON.stringify(actor.flags.ak5e), before, `${label}: a rejected claim writes no flag`);
    assert.equal(ally.writes.length, allyWrites, `${label}: a rejected claim touches no target document`);
    assert.equal(effectsOn(ally, own).length, 0, `${label}: no benefit is applied`);
  }
  assert.equal(ledgerLength(actor), 2, "only the two real Quick off the Mark receipts remain in the ledger");
  assert.equal({}.atkPolluted, undefined, "no prototype pollution from a validator return");
});

const atk02 = { sources: null, flips: null };
registerVanguardTipGrantSource("atk02-flip", () => ({ ok: true, get parentUseId() { return atk02.flips.shift() ?? "atk02-dead"; } }));
registerVanguardTipGrantSource("atk02-accessor", () => ({ ok: true, get parentUseId() { return "atk02-parent"; } }));
registerVanguardTipGrantSource("atk02-frozen", actor => Object.freeze({ ok: true, parentUseId: "atk02-parent",
  operatorSources: Object.freeze([Object.freeze({ actorUuid: actor.uuid, activationId: "real-act", note: "drop-me" })]) }));
registerVanguardTipGrantSource("atk02-alias", actor => ({ ok: true, operatorSources: atk02.sources ??= [{ actorUuid: actor.uuid, activationId: "real-act" }] }));
registerVanguardTipGrantSource("atk02-cyclic", () => { const shape = { ok: true, parentUseId: "atk02-parent", extra: {} }; shape.extra.self = shape; return shape; });

test("ATK02: accessor, frozen, aliasing and cyclic returns can only ever yield validated values", async () => {
  const actor = vanguard({ name: "Beltara", operator: ledger(4, 10, [activation("real-act")]) });
  const ally = allyOf("Bea");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk02-parent");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk02-dead");
  await undo(actor, "atk02-dead");
  // A getter that answers live first and with an undone receipt afterwards must never land the unvalidated read.
  atk02.flips = ["atk02-parent", "atk02-dead", "atk02-dead"];
  await assert.rejects(() => tipCmd(actor, ally, "atk02-flip", { grantKind: "atk02-flip", sourceEventId: "atk02-flip-ev", grantIndex: 1 }),
    "an unstable accessor must be judged on the value that is actually validated and copied");
  assert.equal(receiptOf(actor, "atk02-flip"), null, "no receipt stands on a value that failed on re-read");
  // A stable accessor is accepted and stores the validated id.
  await tipCmd(actor, ally, "atk02-accessor", { grantKind: "atk02-accessor", sourceEventId: "atk02-acc-ev", grantIndex: 1 });
  const accessed = receiptOf(actor, "atk02-accessor");
  assert.equal(accessed?.parentUseId, "atk02-parent", "an accessor-provided parent is validated then copied");
  assert.ok(isLiveSelfReceipt(actor, accessed.parentUseId), "the stored parent names a live same-actor receipt");
  // A deep-frozen return is accepted, and unknown entry fields are dropped.
  await tipCmd(actor, ally, "atk02-frozen", { grantKind: "atk02-frozen", sourceEventId: "atk02-frz-ev", grantIndex: 1 });
  assert.deepEqual(receiptOf(actor, "atk02-frozen")?.operatorSources, [{ actorUuid: actor.uuid, activationId: "real-act" }],
    "a frozen return validates and copies exactly {actorUuid, activationId}");
  // Post-claim mutation of the validator's own array must not rewrite the stored receipt (no live aliasing).
  atk02.sources = [{ actorUuid: actor.uuid, activationId: "real-act" }];
  await tipCmd(actor, ally, "atk02-alias", { grantKind: "atk02-alias", sourceEventId: "atk02-alias-ev", grantIndex: 1 });
  assert.deepEqual(receiptOf(actor, "atk02-alias")?.operatorSources, [{ actorUuid: actor.uuid, activationId: "real-act" }], "precondition: sources copied");
  atk02.sources.push({ actorUuid: actor.uuid, activationId: "ghost-after-claim" });
  atk02.sources[0].activationId = "rewritten";
  atk02.sources[0].parentUseId = "atk02-dead";
  assert.deepEqual(receiptOf(actor, "atk02-alias")?.operatorSources, [{ actorUuid: actor.uuid, activationId: "real-act" }],
    "the live receipt holds an independent copy of the validated sources");
  assert.deepEqual(storedLedger(actor).find(entry => entry.id === "atk02-alias")?.operatorSources, [{ actorUuid: actor.uuid, activationId: "real-act" }],
    "the stored ledger holds the same independent copy");
  assert.equal(Object.hasOwn(receiptOf(actor, "atk02-alias").operatorSources[0], "parentUseId"), false, "post-claim fields never leak in");
  // A cyclic (non-prototype) return is safe: the cycle is never copied, only the validated parent.
  await tipCmd(actor, ally, "atk02-cyclic", { grantKind: "atk02-cyclic", sourceEventId: "atk02-cyc-ev", grantIndex: 1 });
  const cyclic = receiptOf(actor, "atk02-cyclic");
  assert.equal(cyclic?.parentUseId, "atk02-parent", "only the validated parent is copied from a cyclic return");
  assert.equal(cyclic?.extra, undefined, "the cyclic payload is never attached to the receipt");
  assert.equal(JSON.stringify(storedLedger(actor)).includes("self"), false, "no cycle reference is persisted");
});

const atk03 = { sources: null };
registerVanguardTipGrantSource("atk03-sources", () => ({ ok: true, operatorSources: atk03.sources }));

test("ATK03: duplicate, empty and cross-actor operatorSources collapse to validated independent entries", async () => {
  const actor = vanguard({ name: "Cyrus", operator: ledger(4, 10, [activation("cyrus-act")]) });
  const partner = vanguard({ name: "Priya", operator: ledger(6, 10, [activation("priya-act")]) });
  const ally = allyOf("Cal");
  atk03.sources = [{ actorUuid: actor.uuid, activationId: "cyrus-act" }, { actorUuid: actor.uuid, activationId: "cyrus-act" },
    { actorUuid: partner.uuid, activationId: "priya-act" }];
  await tipCmd(actor, ally, "atk03-dup", { grantKind: "atk03-sources", sourceEventId: "atk03-dup-ev", grantIndex: 1 });
  const copied = receiptOf(actor, "atk03-dup")?.operatorSources;
  assert.deepEqual(copied, [{ actorUuid: actor.uuid, activationId: "cyrus-act" }, { actorUuid: partner.uuid, activationId: "priya-act" }],
    "every recorded entry names a distinct committed activation and carries exactly {actorUuid, activationId}");
  assert.equal(new Set(copied.map(entry => `${entry.actorUuid}/${entry.activationId}`)).size, copied.length, "no duplicate dependency is stored");
  // An activation id shared by two actors is not collapsed into one dependency.
  const twin = vanguard({ name: "Twin", operator: ledger(1, 10, [activation("shared-act")]) });
  const twinPartner = vanguard({ name: "Twinora", operator: ledger(1, 10, [activation("shared-act")]) });
  atk03.sources = [{ actorUuid: twin.uuid, activationId: "shared-act" }, { actorUuid: twinPartner.uuid, activationId: "shared-act" }];
  await tipCmd(twin, ally, "atk03-twins", { grantKind: "atk03-sources", sourceEventId: "atk03-twins-ev", grantIndex: 1 });
  assert.deepEqual(receiptOf(twin, "atk03-twins")?.operatorSources,
    [{ actorUuid: twin.uuid, activationId: "shared-act" }, { actorUuid: twinPartner.uuid, activationId: "shared-act" }],
    "the same activation id on two actors stays two dependencies");
  // Its own activation is the one it must protect: the twin's undo is blocked by the exact-match entry.
  await assert.rejects(() => undoActivation(twin, "shared-act", "atk03-twin-undo"), /dependent/i,
    "a live dependent naming this actor's activation blocks its undo");
  assert.equal((twin.flags.ak5e.operatorSkills.operatorEvents ?? []).length, 1, "the blocked undo left the ledger unchanged");
  // An empty array is a validated "no dependencies" answer, not a partial copy.
  atk03.sources = [];
  await tipCmd(actor, ally, "atk03-empty", { grantKind: "atk03-sources", sourceEventId: "atk03-empty-ev", grantIndex: 1 });
  const empty = receiptOf(actor, "atk03-empty");
  assert.ok(empty, "the claim with no sources still succeeds");
  assert.deepEqual(empty.operatorSources, [], "the receipt records no dependency");
  assert.equal(Object.keys(empty).filter(key => /depend|parent|snapshot/i.test(key)).length, 0, "no other dependency field appears");
  assert.equal(effectsOn(ally, "atk03-empty").length, 1, "the benefit applies normally");
});

test("ATK04: the claim key is (kind, sourceEventId, grantIndex) and kinds never collide", async () => {
  registerVanguardTipGrantSource("atk04-a", () => true);
  registerVanguardTipGrantSource("atk04-b", () => true);
  const actor = vanguard({ name: "Dara" }), ally = allyOf("Dee");
  await tipCmd(actor, ally, "atk04-a1", { grantKind: "atk04-a", sourceEventId: "shared-ev", grantIndex: 1 });
  await tipCmd(actor, ally, "atk04-b1", { grantKind: "atk04-b", sourceEventId: "shared-ev", grantIndex: 1 });
  await tipCmd(actor, ally, "atk04-a2", { grantKind: "atk04-a", sourceEventId: "shared-ev", grantIndex: 2 });
  assert.equal(ledgerLength(actor), 3, "different kinds and indices of one source event are separate grants");
  await assert.rejects(() => tipCmd(actor, ally, "atk04-a1-dup", { grantKind: "atk04-a", sourceEventId: "shared-ev", grantIndex: 1 }), /already used/);
  await assert.rejects(() => tipCmd(actor, ally, "atk04-b1-dup", { grantKind: "atk04-b", sourceEventId: "shared-ev", grantIndex: 1 }), /already used/);
  assert.equal(liveForKey(actor, "atk04-a", "shared-ev", 1), 1, "one live receipt per key");
  assert.equal(liveForKey(actor, "atk04-a", "shared-ev", 2), 1, "the second index of the same kind is a separate key");
  assert.equal(liveForKey(actor, "atk04-b", "shared-ev", 1), 1, "one live receipt per key");
  assert.equal(liveForKey(actor, "atk04-b", "shared-ev", 2), 0, "an index that was never claimed backs nothing");
  // A caller cannot pick a key's kind, source event or index without that key resolving through the validator.
  await assert.rejects(() => tipCmd(actor, ally, "atk04-unknown", { grantKind: "atk04-not-registered", sourceEventId: "shared-ev", grantIndex: 9 }), /not registered|not recognised/);
  assert.equal(receiptOf(actor, "atk04-unknown"), null, "an unregistered kind claims nothing");
  await assert.rejects(() => tipCmd(actor, ally, "atk04-swap", { grantKind: "atk04-a", sourceEventId: "shared-ev", grantIndex: 1, parentUseId: "atk04-a1" }), /already used/);
  assert.equal(liveForKey(actor, "atk04-a", "shared-ev", 1), 1, "smuggled dependency fields cannot re-open a spent key");
});

/* ==================================================== B. copy timing, retry, replay, reload */

const atk10 = { parent: null };
registerVanguardTipGrantSource("atk10-parent", () => ({ ok: true, parentUseId: atk10.parent }));

test("ATK10: a pending metadata-copied receipt cannot be re-targeted by a retry", async () => {
  const actor = vanguard({ name: "Elgin" }), lost = allyOf("Osric"), substitute = allyOf("Sinead");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk10-parent");
  atk10.parent = "atk10-parent";
  globalThis._ak5eTestDocs.delete(lost.uuid);
  await assert.rejects(() => tipCmd(actor, lost, "atk10-tip", { grantKind: "atk10-parent", sourceEventId: "atk10-ev", grantIndex: 1 }), /Not applied yet/);
  const pending = receiptOf(actor, "atk10-tip");
  assert.equal(pending.status, "pending", "precondition: the use stays recoverable");
  assert.equal(pending.parentUseId, "atk10-parent", "precondition: the parent link is already copied");
  // Restore the vanished document, then retry the same operation id while naming a DIFFERENT target.
  const revived = createTestActor({ id: lost.id, name: lost.name, system: { attributes: { hp: { value: 10, max: 10, temp: 0 }, movement: { walk: 30 } } } });
  await tipCmd(actor, substitute, "atk10-tip", { grantKind: "atk10-parent", sourceEventId: "atk10-ev", grantIndex: 1 });
  const done = receiptOf(actor, "atk10-tip");
  assert.equal(done.status, "complete", "retrying the same operation id resumes the recorded use");
  assert.equal(done.targetUuid, lost.uuid, "the retry cannot re-point the recorded target");
  assert.equal(done.data.targetUuid, lost.uuid, "the stored command data still names the original target");
  assert.equal(done.parentUseId, "atk10-parent", "the retry does not re-derive the link from a new payload");
  assert.equal(effectsOn(substitute, "atk10-tip").length, 0, "the substituted target gets nothing");
  assert.equal(effectsOn(revived, "atk10-tip").length, 1, "the recorded target is the one that receives the benefit");
  await undo(actor, "atk10-tip");
  assert.equal(receiptOf(actor, "atk10-tip").status, "undone", "the recorded use undoes itself");
  assert.equal(effectsOn(revived, "atk10-tip").length, 0, "and reverses that recorded target only");
  assert.equal(effectsOn(substitute, "atk10-tip").length, 0, "the substitute is still untouched");
  assert.equal(liveForKey(actor, "atk10-parent", "atk10-ev"), 0, "undo released the key");
});

test("ATK11: copied dependency metadata survives the roll stage and the parent's cascade reaches it", async () => {
  const actor = vanguard({ name: "Fen" }), ally = allyOf("Flip");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: ARM, confirmed: true }, "atk11-parent");
  atk10.parent = "atk11-parent";
  await vanguardUses.command(actor, "tipOfTheSpear", { targetUuid: ally.uuid, targetName: ally.name, overrides: WARN, confirmed: true,
    grantKind: "atk10-parent", sourceEventId: "atk11-ev", grantIndex: 1 }, "atk11-tip");
  const waiting = receiptOf(actor, "atk11-tip");
  assert.equal(waiting.status, "awaitingRoll", "precondition: the use waits for its owner's roll");
  assert.equal(waiting.parentUseId, "atk11-parent", "the parent link is copied before the outcome roll");
  await vanguardUses.command(actor, "useRoll", { useId: "atk11-tip" }, "atk11-roll");
  assert.equal(receiptOf(actor, "atk11-tip").status, "complete", "the roll stage completed the use");
  assert.equal(receiptOf(actor, "atk11-tip").parentUseId, "atk11-parent", "re-running the plan for resolveRoll does not drop the link");
  assert.equal(effectsOn(ally, "atk11-tip").length, 1, "precondition: the benefit is applied");
  await undo(actor, "atk11-parent");
  assert.equal(receiptOf(actor, "atk11-tip").status, "undone", "undoing the parent cascades into the dependent");
  assert.equal(effectsOn(ally, "atk11-tip").length, 0, "the dependent's own target was reversed");
  await assert.rejects(() => vanguardUses.command(actor, "useRoll", { useId: "atk11-tip" }, "atk11-roll-2"), /undone/);
  assert.equal(ledgerLength(actor), 2, "no third receipt appears after the cascade");
  assert.equal(liveForKey(actor, "atk10-parent", "atk11-ev"), 0, "the cascade released the grant key");
});

test("ATK12: undo-release-then-reclaim never backs one key with two live receipts", async () => {
  registerVanguardTipGrantSource("atk12-true", () => true);
  const actor = vanguard({ name: "Gorn" }), ally = allyOf("Gia");
  const grant = { grantKind: "atk12-true", sourceEventId: "atk12-ev", grantIndex: 1 };
  await tipCmd(actor, ally, "atk12-first", grant);
  await undo(actor, "atk12-first");
  await tipCmd(actor, ally, "atk12-second", grant);
  const replay = await tipCmd(actor, ally, "atk12-first", grant).then(() => "COMPLETED", error => `REJECTED ${error.message}`);
  assert.equal(liveForKey(actor, "atk12-true", "atk12-ev"), 1, `replaying a released operation id leaves exactly one live receipt (${replay})`);
  assert.equal(receiptOf(actor, "atk12-first").status, "undone", "the replayed receipt stays undone");
  assert.equal(effectsOn(ally, "atk12-first").length, 0, "the replay re-applies nothing");
  assert.equal(vanguardUses.state(actor).undo.filter(entry => entry.id === "atk12-first").length, 1, "the replay does not duplicate the stored receipt");
  await assert.rejects(() => tipCmd(actor, ally, "atk12-third", grant), /already used/, "the live claim still holds the key");
});

test("ATK13: a reloaded dependent keeps byte-identical metadata and still blocks its own activation undo", async () => {
  const actor = vanguard({ name: "Hale", operator: ledger(4, 10, [activation("hale-act")]) });
  const ally = allyOf("Hana");
  atk03.sources = [{ actorUuid: actor.uuid, activationId: "hale-act" }];
  await tipCmd(actor, ally, "atk13-tip", { grantKind: "atk03-sources", sourceEventId: "atk13-ev", grantIndex: 1 });
  atk03.sources = null;
  const original = structuredClone(actor.flags.ak5e.vanguardUses);
  const once = createTestActor(actor.toObject());
  const twice = createTestActor(once.toObject());
  for (const [label, doc] of [["reload 1", once], ["reload 2", twice]]) {
    const stored = storedLedger(doc).find(entry => entry.id === "atk13-tip");
    assert.deepEqual(stored?.operatorSources, [{ actorUuid: actor.uuid, activationId: "hale-act" }], `${label}: the dependency survives reserialization unchanged`);
    assert.equal(stored?.status, "complete", `${label}: the receipt is not duplicated or downgraded`);
    assert.equal(storedLedger(doc).filter(entry => entry.id === "atk13-tip").length, 1, `${label}: exactly one stored receipt`);
  }
  assert.deepEqual(twice.flags.ak5e.vanguardUses, original, "reload is idempotent for the whole uses flag");
  await assert.rejects(() => undoActivation(twice, "hale-act", "atk13-undo"), /dependent/i,
    "a reloaded dependent receipt still blocks the activation it names");
  assert.equal(twice.flags.ak5e.operatorSkills.operatorEvents.length, 1, "the blocked undo left the activation ledger alone");
});

/* ============================== C. activation-dependency enforcement across the ledger boundary */

const atk20 = { sources: undefined, parent: undefined };
registerVanguardTipGrantSource("atk20-dep", () => ({ ok: true, parentUseId: atk20.parent, operatorSources: atk20.sources }));

test("ATK20: a live dependent naming another actor's activation blocks that actor's activation undo", async () => {
  const beneficiary = vanguard({ name: "Ivo" }), owner = vanguard({ name: "Ilse", operator: ledger(3, 10, [activation("ilse-act")]) });
  const ally = allyOf("Ines");
  atk20.parent = undefined;
  atk20.sources = [{ actorUuid: owner.uuid, activationId: "ilse-act" }];
  await tipCmd(beneficiary, ally, "atk20-tip", { grantKind: "atk20-dep", sourceEventId: "atk20-ev", grantIndex: 1 });
  const dependent = receiptOf(beneficiary, "atk20-tip");
  assert.deepEqual(dependent?.operatorSources, [{ actorUuid: owner.uuid, activationId: "ilse-act" }], "precondition: the cross-actor dependency is accepted and stored");
  assert.equal(dependent?.status, "complete", "precondition: the dependent benefit is live");
  assert.equal(effectsOn(ally, "atk20-tip").length, 1, "precondition: the dependent's target was applied");
  const outcome = await undoActivation(owner, "ilse-act", "atk20-undo").then(() => "allowed", () => "refused");
  const status = receiptOf(beneficiary, "atk20-tip").status;
  assert.ok(outcome === "refused" || status === "undone",
    `a live Tip dependent cannot be left standing on an activation that was just undone (undo ${outcome}, dependent ${status})`);
});

test("ATK21: the undo preview of a dependent whose activation dependency is gone reports it", async () => {
  const beneficiary = vanguard({ name: "Jori" }), owner = vanguard({ name: "Juno", operator: ledger(3, 10, [activation("juno-act")]) });
  const ally = allyOf("Jill");
  atk20.parent = undefined;
  atk20.sources = [{ actorUuid: owner.uuid, activationId: "juno-act" }];
  await tipCmd(beneficiary, ally, "atk21-tip", { grantKind: "atk20-dep", sourceEventId: "atk21-ev", grantIndex: 1 });
  // Reach "recorded activation no longer committed" through the public path the guard allows today; if that
  // path is closed, close it through the activation owner's own document write. The clause under test is only
  // what the dependent's own preview reports, so both routes are equivalent evidence.
  const blocked = await undoActivation(owner, "juno-act", "atk21-undo").then(() => false, () => true);
  if (blocked) await owner.update({ "flags.ak5e.operatorSkills.operatorEvents": [] });
  assert.equal((owner.flags.ak5e.operatorSkills.operatorEvents ?? []).length, 0, "precondition: the recorded activation is no longer committed");
  assert.equal(receiptOf(beneficiary, "atk21-tip").status, "complete", "precondition: the dependent receipt is still live");
  const before = structuredClone(beneficiary.flags.ak5e.vanguardUses);
  const preview = vanguardUses.previewUndo(beneficiary, "atk21-tip");
  assert.deepEqual(structuredClone(beneficiary.flags.ak5e.vanguardUses), before, "previewUndo stays read-only");
  assert.equal(preview.lines.some(line => /depend|activation/i.test(line)), true,
    `the preview of a dependent whose operatorSources activation is gone must report the dependency, got ${JSON.stringify(preview.lines)}`);
});

test("ATK22 control: a dependent with a lost activation dependency is still undoable and reverses only its own target", async () => {
  const beneficiary = vanguard({ name: "Kofi" }), owner = vanguard({ name: "Kira", operator: ledger(3, 10, [activation("kira-act")]) });
  const ally = allyOf("Kim"), other = allyOf("Katie");
  atk20.parent = undefined;
  atk20.sources = [{ actorUuid: owner.uuid, activationId: "kira-act" }];
  await tipCmd(beneficiary, ally, "atk22-tip", { grantKind: "atk20-dep", sourceEventId: "atk22-ev", grantIndex: 1 });
  atk20.sources = undefined;
  await tipCmd(beneficiary, other, "atk22-unrelated");
  await undoActivation(owner, "kira-act", "atk22-undo").catch(() => {});
  await undo(beneficiary, "atk22-tip");
  assert.equal(receiptOf(beneficiary, "atk22-tip").status, "undone", "the dependent's own undo still works");
  assert.equal(effectsOn(ally, "atk22-tip").length, 0, "its own recorded target is reversed");
  assert.equal(effectsOn(other, "atk22-unrelated").length, 1, "an unrelated use of the same actor is preserved");
  assert.equal(receiptOf(beneficiary, "atk22-unrelated").status, "complete", "the unrelated receipt stays live");
});

/* ============================== D. the activation-undo guard, its marker and its preview */

test("ATK30: the undo preview of an applied activation-undo receipt matches what that undo actually does", async () => {
  const actor = vanguard({ name: "Lorn", operator: ledger(3, 10, [activation("lorn-act")]) });
  await undoActivation(actor, "lorn-act", "atk30-receipt");
  const applied = receiptOf(actor, "atk30-receipt");
  assert.equal(applied.activationUndoApplied, true, "precondition: the command applied the removal itself");
  assert.deepEqual(actor.flags.ak5e.operatorSkills.operatorEvents, [], "precondition: the activation is removed");
  assert.equal(actor.flags.ak5e.operatorSkills.points, 5, "precondition: the refund landed");
  const before = structuredClone(actor.flags.ak5e.operatorSkills);
  const preview = vanguardUses.previewUndo(actor, "atk30-receipt");
  const promisedPoints = preview.lines.some(line => /operatorSkills\.points/i.test(line) && /Restores/i.test(line));
  const promisedEvents = preview.lines.some(line => /operatorSkills\.operatorEvents/i.test(line) && /Restores/i.test(line));
  await undo(actor, "atk30-receipt", "atk30-double-undo");
  const after = actor.flags.ak5e.operatorSkills;
  assert.equal(after.points, before.points, "undoing the applied activation-undo receipt must not change the SP pool");
  assert.deepEqual(after.operatorEvents, before.operatorEvents, "undoing the applied activation-undo receipt must not resurrect the activation");
  assert.equal(promisedPoints, after.points !== before.points,
    `previewUndo promises an SP restore the undo does not perform: ${JSON.stringify(preview.lines)}`);
  assert.equal(promisedEvents, JSON.stringify(after.operatorEvents) !== JSON.stringify(before.operatorEvents),
    `previewUndo promises an activation-ledger restore the undo does not perform: ${JSON.stringify(preview.lines)}`);
});

test("ATK31: double undo of the applied activation-undo receipt is inert and preserves later pool changes", async () => {
  const actor = vanguard({ name: "Mira", operator: ledger(2, 10, [activation("m1-act"), activation("m2-act")]) });
  await undoActivation(actor, "m1-act", "atk31-r1");
  await undoActivation(actor, "m2-act", "atk31-r2");
  assert.equal(actor.flags.ak5e.operatorSkills.points, 6, "precondition: both refunds landed (2 + 2)");
  await undo(actor, "atk31-r1", "atk31-u1");
  const afterFirst = structuredClone(actor.flags.ak5e.operatorSkills);
  assert.deepEqual(afterFirst.operatorEvents, [], "undoing the bookkeeping receipt resurrects nothing");
  assert.equal(afterFirst.points, 6, "undoing it keeps the later pool state");
  const replay = await undo(actor, "atk31-r1", "atk31-u1-again");
  assert.deepEqual(replay, { undone: "atk31-r1", already: true }, "a second undo of the same receipt answers as already undone");
  assert.deepEqual(structuredClone(actor.flags.ak5e.operatorSkills), afterFirst, "the replay writes nothing");
  atk20.sources = [{ actorUuid: actor.uuid, activationId: "m1-act" }];
  const ally = allyOf("Maya");
  await assert.rejects(() => tipCmd(actor, ally, "atk31-claim", { grantKind: "atk20-dep", sourceEventId: "atk31-ev", grantIndex: 1 }), /committed/i);
  assert.equal(receiptOf(actor, "atk31-claim"), null, "no new receipt stands on a removed activation");
});

test("ATK32: stripping the applied marker cannot turn an activation-undo receipt against another activation", async () => {
  const actor = vanguard({ name: "Nils", operator: ledger(3, 10, [activation("n-keep"), activation("n-drop")]) });
  await undoActivation(actor, "n-drop", "atk32-receipt");
  assert.deepEqual(actor.flags.ak5e.operatorSkills.operatorEvents.map(event => event.activationId), ["n-keep"], "precondition: only n-drop was removed");
  const before = structuredClone(actor.flags.ak5e.operatorSkills);
  await rewriteLedger(actor, undoList => {
    const entry = undoList.find(candidate => candidate.id === "atk32-receipt");
    delete entry.activationUndoApplied;
    entry.activationId = "n-keep";
  });
  await undo(actor, "atk32-receipt", "atk32-undo").catch(() => {});
  const after = actor.flags.ak5e.operatorSkills;
  assert.equal(after.points, before.points,
    `a repointed activation-undo receipt must not refund again for an activation it never recorded (${before.points} -> ${after.points})`);
  assert.deepEqual(after.operatorEvents.map(event => event.activationId), ["n-keep"],
    "a stored receipt whose identity was repointed must not remove an activation it never recorded");
});

test("ATK33: a Leading Lance grant for the activation blocks the activation undo before any ledger write", async () => {
  const actor = vanguard({ name: "Ola", operator: ledger(4, 20, [activation("o-act")]) });
  await vanguardUses.command(actor, "leadingLanceSP", { eventId: "o-act", confirmed: true, overrides: [] }, "atk33-sp");
  assert.equal(receiptOf(actor, "atk33-sp")?.eventId, "o-act", "precondition: the grant receipt names the activation");
  const points = actor.flags.ak5e.operatorSkills.points;
  await assert.rejects(() => undoActivation(actor, "o-act", "atk33-undo"), /Leading Lance/i);
  assert.equal(actor.flags.ak5e.operatorSkills.points, points, "the refused undo changed nothing");
  assert.equal((actor.flags.ak5e.operatorSkills.operatorEvents ?? []).some(event => event.activationId === "o-act" && event.kind === "activation" && event.committed === true), true,
    "the activation is still committed");
  await undo(actor, "atk33-sp", "atk33-sp-undo");
  await undoActivation(actor, "o-act", "atk33-undo-2");
  assert.deepEqual(actor.flags.ak5e.operatorSkills.operatorEvents, [], "with the grant undone, the activation undo proceeds");
});

/* ================================================= E. tampered stored receipts (clause 8) */

test("ATK40: swapping parentUseId between two live dependents only redirects each receipt's own inverse", async () => {
  const actor = vanguard({ name: "Pia" }), p1 = allyOf("Paul"), p2 = allyOf("Pete"), d1 = allyOf("Dana"), d2 = allyOf("Dora");
  await tipCmd(actor, p1, "atk40-p1");
  await tipCmd(actor, p2, "atk40-p2");
  atk10.parent = "atk40-p1";
  await tipCmd(actor, d1, "atk40-d1", { grantKind: "atk10-parent", sourceEventId: "atk40-ev1", grantIndex: 1 });
  atk10.parent = "atk40-p2";
  await tipCmd(actor, d2, "atk40-d2", { grantKind: "atk10-parent", sourceEventId: "atk40-ev2", grantIndex: 1 });
  await rewriteLedger(actor, undoList => {
    undoList.find(entry => entry.id === "atk40-d1").parentUseId = "atk40-p2";
    undoList.find(entry => entry.id === "atk40-d2").parentUseId = "atk40-p1";
  });
  const p1Created = p1.created.length, d1Created = d1.created.length;
  await undo(actor, "atk40-p1", "atk40-undo-p1");
  assert.equal(receiptOf(actor, "atk40-p1").status, "undone", "the parent undoes itself");
  assert.equal(effectsOn(p1, "atk40-p1").length, 0, "the parent's own target is reversed");
  assert.equal(receiptOf(actor, "atk40-d2").status, "undone", "the receipt now linked to it is undone as its child");
  assert.equal(effectsOn(d2, "atk40-d2").length, 0, "that child reverses only its own recorded target");
  assert.equal(receiptOf(actor, "atk40-d1").status, "complete", "the other dependent is left standing with its own target");
  assert.equal(effectsOn(d1, "atk40-d1").length, 1, "no unrelated target is reversed");
  assert.equal(p1.created.length < p1Created, true, "(sanity) the parent undo really removed its own embedded benefit");
  assert.equal(d1.created.length, d1Created, "the untouched dependent's document was not written");
});

test("ATK41: a tampered foreign parent is inert and the dependent's preview reports the orphan", async () => {
  const actor = vanguard({ name: "Quinn" }), victim = vanguard({ name: "Qira" }), ally = allyOf("Que"), victimAlly = allyOf("Quis");
  await tipCmd(victim, victimAlly, "atk41-victim");
  await tipCmd(actor, ally, "atk41-parent");
  atk10.parent = "atk41-parent";
  await tipCmd(actor, ally, "atk41-dep", { grantKind: "atk10-parent", sourceEventId: "atk41-ev", grantIndex: 1 });
  await rewriteLedger(actor, undoList => { undoList.find(entry => entry.id === "atk41-dep").parentUseId = "atk41-victim"; });
  const preview = vanguardUses.previewUndo(actor, "atk41-dep");
  assert.equal(preview.lines.some(line => /parent|depend/i.test(line)), true,
    `a dependent whose stored parent is not in this ledger must say so, got ${JSON.stringify(preview.lines)}`);
  const victimCreated = victimAlly.created.length;
  await undo(victim, "atk41-victim", "atk41-undo-victim");
  assert.equal(receiptOf(actor, "atk41-dep").status, "complete", "another actor's undo does not reach across the ledger");
  assert.equal(effectsOn(ally, "atk41-dep").length, 1, "the dependent keeps its own applied benefit");
  assert.equal(victimAlly.created.length < victimCreated, true, "(sanity) the victim's own undo removed its own embedded benefit");
  assert.equal(effectsOn(victimAlly, "atk41-victim").length, 0, "the victim's own use reversed correctly");
  await undo(actor, "atk41-dep", "atk41-undo-dep");
  assert.equal(receiptOf(actor, "atk41-dep").status, "undone", "the orphaned dependent is still undoable");
  assert.equal(effectsOn(ally, "atk41-dep").length, 0, "and it reverses only its own target");
});

test("ATK42: forged stored undoNotes never reach the undo output or the preview", async () => {
  const actor = vanguard({ name: "Rhea" }), ally = allyOf("Roe"), other = allyOf("Rita");
  await tipCmd(actor, ally, "atk42-tip");
  await tipCmd(actor, other, "atk42-plain");
  await rewriteLedger(actor, undoList => {
    const entry = undoList.find(candidate => candidate.id === "atk42-tip");
    entry.undoNotes = ["FORGED: undoing this also removes every other benefit.", "FORGED: the GM approved this"];
    entry.summary = "FORGED summary";
    entry.parentUseId = "atk42-plain";
  });
  const preview = vanguardUses.previewUndo(actor, "atk42-tip");
  assert.equal(JSON.stringify(preview.lines).includes("FORGED"), false, "previewUndo ignores stored undoNotes");
  await undo(actor, "atk42-tip", "atk42-undo");
  const undone = receiptOf(actor, "atk42-tip");
  assert.deepEqual(undone.undoNotes, [], "the undo re-derives its notes from the plan, not from the stored receipt");
  assert.equal(effectsOn(ally, "atk42-tip").length, 0, "its own target is reversed");
  assert.equal(effectsOn(other, "atk42-plain").length, 1, "the forged parent link reversed nothing of the other use");
  const cards = game.messages.filter(message => String(message.content).includes("FORGED"));
  assert.equal(cards.length, 0, "no card repeats forged stored text");
});

test("ATK43: a cyclic stored parentUseId fails closed instead of exhausting the call stack", async () => {
  const actor = vanguard({ name: "Sila", operator: ledger(4, 10, [activation("sila-act")]) }), ally = allyOf("Sana"), other = allyOf("Sela");
  atk03.sources = [{ actorUuid: actor.uuid, activationId: "sila-act" }];
  await tipCmd(actor, ally, "atk43-tip", { grantKind: "atk03-sources", sourceEventId: "atk43-ev", grantIndex: 1 });
  atk03.sources = null;
  await tipCmd(actor, other, "atk43-unrelated");
  await rewriteLedger(actor, undoList => { undoList.find(entry => entry.id === "atk43-tip").parentUseId = "atk43-tip"; });
  assert.ok(vanguardUses.previewUndo(actor, "atk43-tip"), "previewing a cyclic-parent receipt terminates");
  const error = await undo(actor, "atk43-tip", "atk43-undo").then(() => null, cause => cause);
  assert.ok(error, "the undo of a self-parented receipt must not complete");
  assert.equal(receiptOf(actor, "atk43-tip").status, "complete", "the refused undo leaves the receipt state unchanged");
  assert.equal(effectsOn(ally, "atk43-tip").length, 1, "the refused undo reverses nothing");
  await undo(actor, "atk43-unrelated", "atk43-undo-other");
  assert.equal(receiptOf(actor, "atk43-unrelated").status, "undone", "the rest of the ledger stays undoable after the refused undo");
  assert.equal(effectsOn(other, "atk43-unrelated").length, 0, "and the unrelated use reverses normally");
  assert.equal(error.constructor.name, "Error",
    `undo must fail closed with a recorded conflict, not crash the client (${error?.constructor?.name}: ${error?.message})`);
});

/* ======================================================= F. caller payload smuggling */

registerVanguardTipGrantSource("atk50-true", () => true);

test("ATK50: dependency keys smuggled at nested paths, in arrays and in spSnapshot-shaped payloads never reach the receipt", async () => {
  const actor = vanguard({ name: "Toro" }), ally = allyOf("Tess");
  class Snapshot { constructor() { this.parentUseId = "forged-parent"; this.operatorSources = [{ actorUuid: "Actor.forged", activationId: "forged" }]; } }
  const poison = {
    targetUuid: ally.uuid, targetName: ally.name, overrides: WARN, confirmed: true, choice: 1,
    grantKind: "atk50-true", sourceEventId: "atk50-ev", grantIndex: 1,
    parentUseId: "forged-parent", operatorSources: [{ actorUuid: "Actor.forged", activationId: "forged" }],
    spSnapshot: { parentUseId: "forged-parent", nested: { operatorSources: [{ actorUuid: "Actor.forged", activationId: "forged" }] } },
    list: [{ parentUseId: "forged-parent" }, [{ operatorSources: "forged" }], "plain"],
    bag: new Map([["parentUseId", "forged-parent"]]),
    set: new Set(["none"]),
    classed: new Snapshot(),
    tuple: Object.assign(["innocuous"], { parentUseId: "forged-parent" })
  };
  const before = JSON.stringify(actor.flags.ak5e ?? {});
  await vanguardUses.command(actor, "tipOfTheSpear", poison, "atk50-tip");
  const receipt = receiptOf(actor, "atk50-tip");
  assert.ok(receipt, "a valid ordinary grant with smuggled keys still succeeds");
  assert.equal(receipt.parentUseId, undefined, "the caller cannot set the receipt's parent link");
  assert.equal(receipt.operatorSources, undefined, "the caller cannot set the receipt's activation dependencies");
  const stored = storedLedger(actor).find(entry => entry.id === "atk50-tip");
  assert.equal(JSON.stringify(stored).includes("forged"), false, `no smuggled reference is persisted in the receipt: ${JSON.stringify(stored)}`);
  assert.equal(JSON.stringify(actor.flags.ak5e.vanguardUses).includes("forged"), false, "nothing in the ledger carries a forged reference");
  assert.equal(receipt.data.spSnapshot, undefined, "the spSnapshot-shaped payload is dropped wholesale");
  assert.deepEqual(receipt.data.list, [{}, [{}], "plain"], "nested objects and arrays are stripped of dependency keys");
  assert.equal(receipt.data.classed?.parentUseId, undefined, "a class-instance payload is flattened and stripped");
  assert.equal(receipt.data.classed?.operatorSources, undefined, "and its sources are dropped too");
  assert.equal(receipt.data.tuple?.parentUseId, undefined, "an array with an extra dependency property keeps only its elements");
  // A rejected claim under the same payload shape writes nothing at all.
  const allyWrites = ally.writes.length;
  await vanguardUses.command(actor, "tipOfTheSpear", { ...poison, grantKind: "atk50-not-registered", sourceEventId: "atk50-ev2" }, "atk50-bad").catch(() => {});
  assert.equal(receiptOf(actor, "atk50-bad"), null, "a rejected smuggled claim records nothing");
  assert.equal(ally.writes.length, allyWrites, "and touches no target document");
  assert.equal(JSON.stringify(actor.flags.ak5e.vanguardUses).includes("forged"), false, "the ledger stays clean after the rejected claim");
  assert.notEqual(JSON.stringify(actor.flags.ak5e), before, "(sanity) the accepted claim did write its receipt");
});
