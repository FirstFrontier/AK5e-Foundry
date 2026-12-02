/**
 * P-G frozen acceptance tests — vanguard-pg (tests-first, drafted from BRIEF-vanguard-pg-TESTER.md
 * and SPEC-vanguard-acp.md §3.3 / SPEC-vanguard-stp.md WP03, not from implementation behavior).
 *
 * Contract under test: a registered Tip grant validator may return durable dependency metadata
 * ({ok:true, parentUseId?, operatorSources?, ...}); the shared consumer (checkVanguardTipGrant +
 * the Tip plan) validates it, copies only enumerated fields into the Tip receipt before the target
 * commit, and refuses claims whose metadata references do not resolve (active same-actor parent
 * receipt; committed source activations). Caller-supplied dependency fields can never manufacture
 * proof. Ordinary grants (`true`) and existing kinds keep current behavior and receipt shape.
 *
 * Expected baseline (post-candidate/spec-revision, brief §6): PG01 GREEN; PG02–PG05 and PG07–PG08
 * RED because the checker currently discards everything except ok/reason; PG06 GREEN core with
 * reload/undo cases to verify. Node built-in test runner only.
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
// Directed (choice) Tips warn for range/visibility/alliance plus the level-15 and Reaction notes on
// the first Directed use; every warning id is overridden so the claim itself, not the table, decides.
const WARN = ["range", "range-unverified", "visibility-unverified", "alliance-unverified", "level", "reaction"];

function vanguardActor({ name = "Vanguard", operatorEvents = null } = {}) {
  const items = [
    createTestItem({ name: "Vanguard", type: "class", system: { levels: 5 }, flags: { ak5e: { chapterThreeId: VANGUARD_CLASS_ID } } }),
    createTestItem({ name: "1st Level: Tip of the Spear", type: "feat", flags: { ak5e: { chapterThreeId: TIP_FEATURE_ID } } })
  ];
  const ak5eFlags = { vanguard: { enabled: true } };
  if (operatorEvents) ak5eFlags.operatorSkills = { points: 5, maximum: 10, operatorEvents };
  return createTestActor({ name, items, system: { attributes: { prof: 3, hp: { value: 20, max: 20, temp: 0 } } }, flags: { ak5e: ak5eFlags } });
}
const allyOf = name => createTestActor({ name, system: { attributes: { hp: { value: 10, max: 10, temp: 0 }, movement: { walk: 30 } } } });
const activation = (activationId, extra = {}) => ({ id: `${activationId}:activation`, activationId, kind: "activation",
  sourceId: "operator-skill-vanguard-basic-leading-lance", committed: true, spSpent: 2, name: "PG test activation", ...extra });

const tipCmd = (actor, target, opId, grant = {}) => vanguardUses.command(actor, "tipOfTheSpear",
  { targetUuid: target.uuid, targetName: target.name, overrides: WARN, confirmed: true, choice: 1, ...grant }, opId);
const undo = (actor, useId, opId) => vanguardUses.command(actor, "undoUse", { useId }, opId ?? `undo-${useId}`);
const receiptOf = (actor, useId) => vanguardUses.receipt(actor, useId);
const storedLedger = actor => actor.flags?.ak5e?.vanguardUses?.undo ?? [];
const liveKeyCount = (actor, kind, eventId, index) => vanguardUses.state(actor).undo.filter(entry => entry.command === "tipOfTheSpear"
  && entry.status !== "undone" && entry.data?.grantKind === kind && entry.data?.sourceEventId === eventId && entry.data?.grantIndex === index).length;
const effectsWithOpId = (ally, opId) => [...ally.effects.values()].filter(effect => effect.flags?.ak5e?.vanguardUsesEffect?.opId === opId);
/** Public-flag rewrite of a stored receipt (models a corrupted/tampered ledger a document owner can produce). */
async function tamper(actor, useId, patch) {
  const state = structuredClone(actor.flags.ak5e.vanguardUses ?? { undo: [], data: {} });
  const entry = state.undo.find(candidate => candidate.id === useId);
  if (!entry) throw new Error(`tamper precondition: no stored receipt ${useId}`);
  Object.assign(entry, patch);
  await actor.update({ [`flags.ak5e.vanguardUses`]: state });
  return entry;
}

/* ------------------------------------------------------------------ PG01: ordinary `true` grants are unchanged. */
registerVanguardTipGrantSource("pg01-true", () => true);

test("PG01: a validator returning true yields the same receipt shape and behavior as an ordinary Tip", async () => {
  const plainActor = vanguardActor({ name: "Plain" }), grantedActor = vanguardActor({ name: "Granted" });
  const plainAlly = allyOf("Plain ally"), grantedAlly = allyOf("Granted ally");
  await tipCmd(plainActor, plainAlly, "pg01-plain");
  await tipCmd(grantedActor, grantedAlly, "pg01-grant", { grantKind: "pg01-true", sourceEventId: "ev", grantIndex: 1 });
  const plain = receiptOf(plainActor, "pg01-plain"), granted = receiptOf(grantedActor, "pg01-grant");
  assert.ok(plain && granted, "both uses are recorded");
  assert.equal(granted.status, plain.status, "same lifecycle status");
  assert.deepEqual(Object.keys(granted).sort(), Object.keys(plain).sort(), "the true-grant receipt has exactly the ordinary receipt fields");
  assert.equal(granted.parentUseId, undefined, "no dependency authority");
  assert.equal(granted.operatorSources, undefined, "no dependency authority");
  assert.equal(checkVanguardTipGrant("pg01-true", grantedActor, "ev", 2).ok, true);
  assert.deepEqual(checkVanguardTipGrant("pg01-true", grantedActor, "ev", 2), { ok: true }, "plain true returns the plain shape");
  // Ordinary (unganted) behavior stays unchanged: any number of uses, existing kinds keep validating.
  await tipCmd(grantedActor, grantedAlly, "pg01-plain2");
  await tipCmd(grantedActor, grantedAlly, "pg01-plain3");
  assert.equal(receiptOf(grantedActor, "pg01-plain2").status, "complete");
  assert.equal(receiptOf(grantedActor, "pg01-plain3").status, "complete");
  assert.equal(liveKeyCount(grantedActor, "pg01-true", "ev", 1), 1, "the grant itself stays single-live");
});

/* ------------------------------------------------------------------ PG02: parentUseId copy, validation and persistence. */
const pg02 = { parent: null };
registerVanguardTipGrantSource("pg02-parent", () => ({ ok: true, parentUseId: pg02.parent }));

test("PG02: a live same-actor parentUseId is validated, copied into the receipt and survives reload", async () => {
  const actor = vanguardActor(), parentAlly = allyOf("Parent ally"), ally = allyOf("Benefit ally");
  pg02.parent = "pg02-source";
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: WARN, confirmed: true }, "pg02-source");
  assert.equal(receiptOf(actor, "pg02-source")?.status, "complete", "precondition: live same-actor source receipt");
  await tipCmd(actor, ally, "pg02-tip", { grantKind: "pg02-parent", sourceEventId: "pg02-ev", grantIndex: 1 });
  const receipt = receiptOf(actor, "pg02-tip");
  assert.ok(receipt, "the claim succeeded");
  assert.equal(receipt.parentUseId, "pg02-source", "the validated parentUseId is copied into the Tip receipt");
  assert.equal(storedLedger(actor).find(entry => entry.id === "pg02-tip")?.parentUseId, "pg02-source", "it is durable in the stored ledger");
  assert.deepEqual(checkVanguardTipGrant("pg02-parent", actor, "pg02-ev", 1), { ok: true, parentUseId: "pg02-source" },
    "the shared checker surfaces the validated field, nothing else");
  // Claim-once: the same key cannot back a second live receipt.
  await assert.rejects(() => tipCmd(actor, ally, "pg02-dup", { grantKind: "pg02-parent", sourceEventId: "pg02-ev", grantIndex: 1 }), /already used/);
  assert.equal(receiptOf(actor, "pg02-dup"), null);
  // Reload: reserialization neither duplicates the receipt nor loses the copied dependency.
  const reloaded = createTestActor(actor.toObject());
  assert.equal(reloaded.flags.ak5e.vanguardUses.undo.filter(entry => entry.id === "pg02-tip").length, 1, "reserialization does not duplicate");
  assert.equal(receiptOf(reloaded, "pg02-tip")?.parentUseId, "pg02-source", "the copied dependency survives the reload");
  await assert.rejects(() => tipCmd(reloaded, ally, "pg02-reload", { grantKind: "pg02-parent", sourceEventId: "pg02-ev", grantIndex: 1 }), /already used/);
});

test("PG02d: dependency metadata is copied before the target commit, leaving a recoverable receipt on target failure", async () => {
  const actor = vanguardActor(), ally = allyOf("Doomed ally");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: WARN, confirmed: true }, "pg02d-source");
  pg02.parent = "pg02d-source";
  const allyId = ally.id;
  globalThis._ak5eTestDocs.delete(ally.uuid); // the target document vanishes between claim and commit
  await assert.rejects(() => tipCmd(actor, ally, "pg02d-tip", { grantKind: "pg02-parent", sourceEventId: "pg02d-ev", grantIndex: 1 }), /Not applied yet/);
  const pending = receiptOf(actor, "pg02d-tip");
  assert.ok(pending, "the failed use still records a receipt");
  assert.equal(pending.status, "pending");
  assert.equal(pending.parentUseId, "pg02d-source", "the recoverable receipt already names its parent");
  // Recovery: restore the document and resume the same operation id.
  const restored = createTestActor({ id: allyId, name: "Doomed ally", system: { attributes: { hp: { value: 10, max: 10, temp: 0 }, movement: { walk: 30 } } } });
  await tipCmd(actor, restored, "pg02d-tip", { grantKind: "pg02-parent", sourceEventId: "pg02d-ev", grantIndex: 1 });
  const done = receiptOf(actor, "pg02d-tip");
  assert.equal(done.status, "complete", "retrying the same operation id resumes the recorded use");
  assert.equal(done.parentUseId, "pg02d-source", "the parent link survives recovery");
  assert.equal(effectsWithOpId(restored, "pg02d-tip").length, 1, "the deferred target applies exactly once on retry");
});

/* ------------------------------------------------------------------ PG03: operatorSources validation and exact copy. */
const pg03 = { sources: null };
registerVanguardTipGrantSource("pg03-ops", () => ({ ok: true, operatorSources: pg03.sources }));

test("PG03: operatorSources naming committed activations validate and copy exactly", async () => {
  const actor = vanguardActor({ name: "Marker", operatorEvents: [activation("pg3-act")] });
  const partner = createTestActor({ name: "Partner", system: { attributes: { hp: { value: 10, max: 10, temp: 0 } } },
    flags: { ak5e: { operatorSkills: { operatorEvents: [activation("pg3-act2", { sourceId: "operator-skill-vanguard-advanced-devastating-blow" })] } } } });
  const ally = allyOf("Tip recipient");
  pg03.sources = [{ actorUuid: actor.uuid, activationId: "pg3-act", note: "drop-me" }, { actorUuid: partner.uuid, activationId: "pg3-act2" }];
  await tipCmd(actor, ally, "pg3-tip", { grantKind: "pg03-ops", sourceEventId: "pg3-ev", grantIndex: 1 });
  const copied = receiptOf(actor, "pg3-tip")?.operatorSources;
  assert.ok(Array.isArray(copied), "operatorSources are copied into the receipt");
  assert.deepEqual(copied, [{ actorUuid: actor.uuid, activationId: "pg3-act" }, { actorUuid: partner.uuid, activationId: "pg3-act2" }],
    "each entry carries exactly {actorUuid, activationId}; unknown fields are never copied");
});

test("PG03: one invalid or missing activation rejects the whole claim with no partial copy", async () => {
  const actor = vanguardActor({ operatorEvents: [activation("pg3-ok")] });
  const missingCommit = vanguardActor({ name: "Uncommitted", operatorEvents: [activation("pg3-pending", { committed: false })] });
  const ally = allyOf("Untouched ally");
  const before = structuredClone(actor.flags.ak5e ?? {});
  const cases = [
    [{ actorUuid: actor.uuid, activationId: "pg3-nothing" }], // no such activation on a known actor
    [{ actorUuid: actor.uuid, activationId: "pg3-ok" }, { actorUuid: actor.uuid, activationId: "pg3-nothing" }], // mixed: one bad entry
    [{ actorUuid: "Actor.nope", activationId: "pg3-ok" }], // unknown actor uuid
    [{ actorUuid: missingCommit.uuid, activationId: "pg3-pending" }] // an activation that is not committed
  ];
  for (const [index, sources] of cases.entries()) {
    pg03.sources = sources;
    await assert.rejects(() => tipCmd(actor, ally, `pg3-bad-${index}`, { grantKind: "pg03-ops", sourceEventId: `pg3-ev-${index}`, grantIndex: 1 }),
      `invalid operatorSources entry ${index} must reject the claim`);
    assert.equal(receiptOf(actor, `pg3-bad-${index}`), null, "a rejected claim stores no receipt and no partial metadata");
  }
  assert.deepEqual(actor.flags.ak5e, before, "rejected claims write no resource or flag change");
  assert.equal(ally.effects.size, 0, "rejected claims touch no target");
});

/* ------------------------------------------------------------------ PG04: enumerated fields only; strict inputs. */
const pg04 = { parent: null, sources: null };
registerVanguardTipGrantSource("pg04-unknown", () => ({ ok: true, parentUseId: pg04.parent, bogusField: "must-be-discarded", nested: { keep: "no" },
  reason: "ignored while ok", spSnapshot: { any: "thing" } }));
registerVanguardTipGrantSource("pg04-parent-value", () => ({ ok: true, parentUseId: pg04.parent }));
registerVanguardTipGrantSource("pg04-sources-value", () => ({ ok: true, operatorSources: pg04.sources }));
registerVanguardTipGrantSource("pg04-proto", () => JSON.parse('{"ok":true,"__proto__":{"pgPolluted":true}}'));

test("PG04: unknown validator fields are discarded while enumerated ones are kept", async () => {
  const actor = vanguardActor(), ally = allyOf("PG04 ally");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: WARN, confirmed: true }, "pg4-source");
  pg04.parent = "pg4-source";
  await tipCmd(actor, ally, "pg4-unknown", { grantKind: "pg04-unknown", sourceEventId: "pg4-ev", grantIndex: 1 });
  const receipt = receiptOf(actor, "pg4-unknown");
  assert.equal(receipt?.parentUseId, "pg4-source", "the enumerated field is validated and copied");
  assert.equal(receipt.bogusField, undefined);
  assert.equal(receipt.nested, undefined);
  assert.equal(receipt.spSnapshot, undefined);
  for (const key of ["bogusField", "nested", "spSnapshot"]) assert.equal(storedLedger(actor).find(entry => entry.id === "pg4-unknown")[key], undefined,
    `unknown field ${key} is never copied into the stored receipt`);
  assert.deepEqual(checkVanguardTipGrant("pg04-unknown", actor, "pg4-ev", 1), { ok: true, parentUseId: "pg4-source" },
    "the checker returns only validated enumerated fields");
});

test("PG04: wrong-typed or unresolved dependency references reject cleanly", async () => {
  const actor = vanguardActor(), other = vanguardActor({ name: "Other" }), ally = allyOf("Reject ally");
  await vanguardUses.command(other, "quickOffTheMark", { overrides: WARN, confirmed: true }, "pg4-foreign-parent");
  const badParents = [7, "", null, {}, Number.NaN, "pg4-no-such-receipt", "pg4-foreign-parent"];
  for (const [index, parent] of badParents.entries()) {
    pg04.parent = parent;
    await assert.rejects(() => tipCmd(actor, ally, `pg4-parent-bad-${index}`, { grantKind: "pg04-parent-value", sourceEventId: `pg4-p-ev-${index}`, grantIndex: 1 }),
      `parentUseId ${JSON.stringify(parent) ?? String(parent)} must reject the claim`);
    assert.equal(receiptOf(actor, `pg4-parent-bad-${index}`), null);
  }
  const badSources = ["x", 7, null, {}, ["not-an-entry"], [{ actorUuid: 5 }], [{ activationId: "pg3-ok" }], [{ actorUuid: "Actor.x" }]];
  for (const [index, sources] of badSources.entries()) {
    pg04.sources = sources;
    await assert.rejects(() => tipCmd(actor, ally, `pg4-sources-bad-${index}`, { grantKind: "pg04-sources-value", sourceEventId: `pg4-s-ev-${index}`, grantIndex: 1 }),
      `operatorSources ${JSON.stringify(sources)} must reject the claim`);
    assert.equal(receiptOf(actor, `pg4-sources-bad-${index}`), null);
  }
  assert.equal(ally.effects.size, 0, "no rejected claim wrote a target");
});

test("PG04: a __proto__ key in the validator return is rejected without polluting prototypes", async () => {
  const actor = vanguardActor(), ally = allyOf("Proto ally");
  await assert.rejects(() => tipCmd(actor, ally, "pg4-proto", { grantKind: "pg04-proto", sourceEventId: "pg4-proto-ev", grantIndex: 1 }),
    "prototype-path keys in the grant return must reject the claim");
  assert.equal(receiptOf(actor, "pg4-proto"), null);
  assert.equal({}.pgPolluted, undefined, "no prototype pollution");
  assert.equal(actor.flags?.ak5e?.pgPolluted, undefined);
});

test("PG04 controls: technical command inputs stay strict", async () => {
  const actor = vanguardActor(), ally = allyOf("Control ally");
  const base = { grantKind: "pg01-true", sourceEventId: "pg4c-ev" };
  for (const [index, grantIndex] of [0, -1, 1.5, "1", "2", Number.NaN, Number.Infinity, null, {}, true].entries()) {
    await assert.rejects(() => tipCmd(actor, ally, `pg4c-gi-${index}`, { ...base, grantIndex }), `grantIndex ${String(grantIndex)} must be rejected`);
  }
  await assert.rejects(() => tipCmd(actor, ally, "pg4c-noid", { grantKind: "pg01-true", grantIndex: 1 }), /source event|grant index/i);
  await assert.rejects(() => tipCmd(actor, ally, "pg4c-empty", { grantKind: "pg01-true", sourceEventId: "", grantIndex: 1 }), /source event|grant index/i);
  await assert.rejects(() => tipCmd(actor, ally, "pg4c-kind", { grantKind: "", sourceEventId: "x", grantIndex: 1 }), /not recognised/i);
  await assert.rejects(() => tipCmd(actor, ally, "pg4c-kind7", { grantKind: 7, sourceEventId: "x", grantIndex: 1 }), /not recognised/i);
  await assert.rejects(() => tipCmd(actor, ally, "pg4c-proto", { grantKind: "__proto__", sourceEventId: "x", grantIndex: 1 }), /not registered|not recognised/i);
  assert.equal(vanguardUses.state(actor).undo.length, 0, "every rejected input wrote no receipt");
});

test("PG04: prototype-path keys smuggled in command data are rejected or never persisted", async () => {
  const actor = vanguardActor(), ally = allyOf("Control ally");
  // A forged command-data prototype key (a JSON-round-tripped own "__proto__" entry).
  const poisoned = JSON.parse('{"targetUuid":"x","__proto__":{"pgPolluted2":true}}');
  poisoned.targetUuid = ally.uuid; poisoned.targetName = ally.name; poisoned.overrides = WARN; poisoned.confirmed = true; poisoned.choice = 1;
  await vanguardUses.command(actor, "tipOfTheSpear", poisoned, "pg4-poison");
  assert.equal({}.pgPolluted2, undefined, "no prototype pollution from command data");
  assert.equal(JSON.stringify(actor.flags.ak5e.vanguardUses).includes("pgPolluted2"), false,
    "the stored ledger must not persist prototype-path keys from caller data");
  await undo(actor, "pg4-poison");
  assert.equal(receiptOf(actor, "pg4-poison").status, "undone", "the use remains fully undoable");
});

/* ------------------------------------------------------------------ PG05: caller-supplied proof is worthless. */
registerVanguardTipGrantSource("pg05-true", () => true);

test("PG05: caller-passed parentUseId/operatorSources cannot manufacture proof", async () => {
  const actor = vanguardActor(), victim = vanguardActor({ name: "Victim" }), victimAlly = allyOf("Victim ally");
  await tipCmd(victim, victimAlly, "pg05-victim-use");
  assert.equal(effectsWithOpId(victimAlly, "pg05-victim-use").length, 1, "precondition: the victim use applied its target");
  const ally = allyOf("PG05 ally");
  await tipCmd(actor, ally, "pg05-claim", { grantKind: "pg05-true", sourceEventId: "pg5-ev", grantIndex: 1,
    parentUseId: "pg05-victim-use", operatorSources: [{ actorUuid: victim.uuid, activationId: "ghost-activation" }], spSnapshot: { proof: "pg05-victim-use" } });
  const receipt = receiptOf(actor, "pg05-claim");
  assert.ok(receipt, "an ordinary true grant still succeeds when the caller smuggles dependency fields");
  assert.equal(receipt.parentUseId, undefined, "the caller cannot set the receipt's parent link");
  assert.equal(receipt.operatorSources, undefined, "the caller cannot set the receipt's activation dependencies");
  assert.equal(JSON.stringify(receipt).includes("pg05-victim-use"), false, "the stored receipt carries no forged proof anywhere");
  assert.equal(JSON.stringify(storedLedger(actor)).includes("ghost-activation"), false, "the stored ledger carries no forged activation reference");
  // The forged reference must also not chain the victim to this actor's undo graph.
  await undo(actor, "pg05-claim");
  assert.equal(receiptOf(victim, "pg05-victim-use").status, "complete", "undoing the claim does not touch the victim receipt");
  assert.equal(effectsWithOpId(victimAlly, "pg05-victim-use").length, 1, "undoing the claim does not reverse the victim's target");
  // Positive control: a clean claim is accepted normally.
  await tipCmd(actor, ally, "pg05-clean", { grantKind: "pg05-true", sourceEventId: "pg5-clean", grantIndex: 1 });
  assert.equal(receiptOf(actor, "pg05-clean").status, "complete");
});

/* ------------------------------------------------------------------ PG06: claim key lifecycle. */
registerVanguardTipGrantSource("pg06-always", () => true);

test("PG06: duplicate, replay, undo-release and reload behave around the (kind, sourceEventId, grantIndex) key", async () => {
  const actor = vanguardActor(), ally = allyOf("PG06 ally");
  const grant = { grantKind: "pg06-always", sourceEventId: "pg6-ev", grantIndex: 1 };
  await tipCmd(actor, ally, "pg6-a", grant);
  await assert.rejects(() => tipCmd(actor, ally, "pg6-b", { ...grant, targetName: "Different name" }), /already used/);
  assert.equal(receiptOf(actor, "pg6-b"), null, "a duplicate claim under a new operation id writes nothing");
  // Replaying the exact operation id is idempotent, even with changed data.
  await tipCmd(actor, ally, "pg6-a", { ...grant, targetName: "Changed after commit" });
  assert.equal(liveKeyCount(actor, grant.grantKind, grant.sourceEventId, 1), 1, "replay produces no second live receipt");
  assert.equal(receiptOf(actor, "pg6-a").data.grantIndex, 1, "replay does not re-judge or rewrite the recorded grant");
  // Undo releases the key for one new live receipt.
  await undo(actor, "pg6-a");
  assert.equal(receiptOf(actor, "pg6-a").status, "undone");
  await tipCmd(actor, ally, "pg6-c", grant);
  assert.equal(liveKeyCount(actor, grant.grantKind, grant.sourceEventId, 1), 1, "the released key backs exactly one new live receipt");
  // Reload: reserialized state must not duplicate and still refuses the key.
  const reloaded = createTestActor(actor.toObject());
  assert.equal(reloaded.flags.ak5e.vanguardUses.undo.filter(entry => entry.id === "pg6-c").length, 1, "reload keeps a single stored receipt");
  await tipCmd(reloaded, ally, "pg6-c", grant); // same operation id replay against reloaded state
  assert.equal(liveKeyCount(reloaded, grant.grantKind, grant.sourceEventId, 1), 1, "a reload-time replay does not duplicate the live receipt");
  await assert.rejects(() => tipCmd(reloaded, ally, "pg6-d", grant), /already used/, "the reloaded ledger still holds the key claimed");
});

/* ------------------------------------------------------------------ PG07: dependency loss and causal undo. */
const pg07 = { parent: null, sources: null };
registerVanguardTipGrantSource("pg07-parent", () => ({ ok: true, parentUseId: pg07.parent }));
registerVanguardTipGrantSource("pg07-activation", () => ({ ok: true, operatorSources: pg07.sources }));

test("PG07: undoing the parent releases the key, cascades causally and blocks stale re-claims", async () => {
  const actor = vanguardActor(), parentAlly = allyOf("Parent recipient"), benefitAlly = allyOf("Benefit recipient");
  await tipCmd(actor, parentAlly, "pg7-parent", {}); // the source receipt is itself a Tip grant to another ally
  pg07.parent = "pg7-parent";
  await tipCmd(actor, benefitAlly, "pg7-child", { grantKind: "pg07-parent", sourceEventId: "pg7-ev", grantIndex: 1 });
  assert.equal(receiptOf(actor, "pg7-child")?.parentUseId, "pg7-parent", "precondition: the dependent receipt names its parent");
  // The parent's undo preview reports the dependent benefit (its descendant target change).
  const preview = vanguardUses.previewUndo(actor, "pg7-parent");
  assert.ok(preview.lines.some(line => line.includes("Benefit recipient")), "the undo preview reports the dependent receipt");
  // Causal undo: undoing the parent reverses the dependent Tip as well.
  await undo(actor, "pg7-parent");
  assert.equal(receiptOf(actor, "pg7-parent").status, "undone");
  assert.equal(receiptOf(actor, "pg7-child").status, "undone", "the dependent benefit is undone with its parent, not left dangling");
  assert.equal(effectsWithOpId(benefitAlly, "pg7-child").length, 0, "the dependent target change was reversed");
  // A stale re-claim whose validator still names the undone parent must be refused by the consumer.
  await assert.rejects(() => tipCmd(actor, benefitAlly, "pg7-stale", { grantKind: "pg07-parent", sourceEventId: "pg7-ev", grantIndex: 1 }));
  assert.equal(receiptOf(actor, "pg7-stale"), null, "no dependent claim may stand on an undone parent");
});

test("PG07: a committed activation dependency blocks the activation undo and a lost dependency blocks new claims", async () => {
  const actor = vanguardActor({ operatorEvents: [activation("pg7-act")] }), ally = allyOf("Activation ally");
  pg07.sources = [{ actorUuid: actor.uuid, activationId: "pg7-act" }];
  await tipCmd(actor, ally, "pg7-dep", { grantKind: "pg07-activation", sourceEventId: "pg7-act-ev", grantIndex: 1 });
  assert.deepEqual(receiptOf(actor, "pg7-dep")?.operatorSources, [{ actorUuid: actor.uuid, activationId: "pg7-act" }],
    "precondition: the activation dependency is copied into the receipt");
  await assert.rejects(() => vanguardUses.command(actor, "undoOperatorActivation", { activationId: "pg7-act", confirmed: true, overrides: [] }, "pg7-act-undo"),
    /dependent/i);
  assert.equal((actor.flags.ak5e.operatorSkills.operatorEvents ?? []).some(event => event.activationId === "pg7-act"), true,
    "the refused activation undo left the ledger unchanged");
  await undo(actor, "pg7-dep");
  await vanguardUses.command(actor, "undoOperatorActivation", { activationId: "pg7-act", confirmed: true, overrides: [] }, "pg7-act-undo-2");
  assert.equal((actor.flags.ak5e.operatorSkills.operatorEvents ?? []).some(event => event.activationId === "pg7-act"), false,
    "with no live dependent the activation undo removes the committed activation");
  // The dependency is gone: a new claim naming it must be refused even though the validator still says ok.
  await assert.rejects(() => tipCmd(actor, ally, "pg7-after", { grantKind: "pg07-activation", sourceEventId: "pg7-act-ev", grantIndex: 1 }));
  assert.equal(receiptOf(actor, "pg7-after"), null, "no receipt stands on an activation that is no longer committed");
});

test("PG07: undo preview of a receipt whose stored parent dependency vanished reports the conflict", async () => {
  const actor = vanguardActor(), parentAlly = allyOf("Vanishing parent ally"), ally = allyOf("Orphan ally");
  await vanguardUses.command(actor, "quickOffTheMark", { overrides: WARN, confirmed: true }, "pg7-orphan-parent");
  pg07.parent = "pg7-orphan-parent";
  await tipCmd(actor, ally, "pg7-orphan", { grantKind: "pg07-parent", sourceEventId: "pg7-orphan-ev", grantIndex: 1 });
  assert.equal(receiptOf(actor, "pg7-orphan")?.parentUseId, "pg7-orphan-parent", "precondition: the parent link is stored");
  const state = structuredClone(actor.flags.ak5e.vanguardUses);
  state.undo = state.undo.filter(entry => entry.id !== "pg7-orphan-parent");
  await actor.update({ "flags.ak5e.vanguardUses": state });
  const preview = vanguardUses.previewUndo(actor, "pg7-orphan");
  assert.ok(preview.lines.some(line => /parent|depend/i.test(line)), "the preview reports the lost parent dependency rather than staying silent");
  assert.deepEqual(actor.flags.ak5e.vanguardUses, state, "previewUndo is read-only");
});

/* ------------------------------------------------------------------ PG08: tampered stored receipts fail closed. */
const pg08 = { parent: null };
registerVanguardTipGrantSource("pg08-parent", () => ({ ok: true, parentUseId: pg08.parent }));

test("PG08: a tampered parent link on a dependent receipt cannot drag an unrelated receipt's undo", async () => {
  const actor = vanguardActor(), parentAlly = allyOf("PG08 parent ally"), victim = vanguardActor({ name: "PG08 victim" });
  const victimAlly = allyOf("Victor"), benefitAlly = allyOf("Benedict");
  await tipCmd(actor, parentAlly, "pg8-parent");
  await tipCmd(victim, victimAlly, "pg8-victim-use");
  pg08.parent = "pg8-parent";
  await tipCmd(actor, benefitAlly, "pg8-dep", { grantKind: "pg08-parent", sourceEventId: "pg8-ev", grantIndex: 1 });
  assert.equal(receiptOf(actor, "pg8-dep")?.parentUseId, "pg8-parent", "precondition: real parent link");
  await tamper(actor, "pg8-dep", { parentUseId: "pg8-victim-use" });
  const victimAllyWrites = victimAlly.writes.length;
  await undo(actor, "pg8-dep", "pg8-undo-dep");
  assert.equal(receiptOf(victim, "pg8-victim-use").status, "complete", "the unrelated victim receipt is not undone or blocked");
  assert.equal(effectsWithOpId(victimAlly, "pg8-victim-use").length, 1, "the victim's applied target is untouched");
  assert.equal(victimAlly.writes.length, victimAllyWrites, "the tampered undo wrote nothing to the victim document");
  assert.equal(receiptOf(actor, "pg8-dep").status, "undone", "the dependent receipt undoes its own change and nothing else");
  assert.equal(effectsWithOpId(benefitAlly, "pg8-dep").length, 0, "its own target was reversed");
});

test("PG08: a tampered target reference on a stored receipt fails closed and leaves state unchanged", async () => {
  const actor = vanguardActor(), parentAlly = allyOf("Parent eight ally"), victim = vanguardActor({ name: "Victim eight" });
  const victimAlly = allyOf("Vera"), mine = allyOf("Mine");
  await tipCmd(actor, parentAlly, "pg8-parent2");
  await tipCmd(victim, victimAlly, "pg8-victim2");
  pg08.parent = "pg8-parent2";
  await tipCmd(actor, mine, "pg8-dep2", { grantKind: "pg08-parent", sourceEventId: "pg8-ev2", grantIndex: 2 });
  assert.equal(receiptOf(actor, "pg8-dep2")?.parentUseId, "pg8-parent2", "precondition: real parent link");
  assert.equal(effectsWithOpId(mine, "pg8-dep2").length, 1, "precondition: the dependent applied its own target");
  const stored = structuredClone(receiptOf(actor, "pg8-dep2"));
  const before = JSON.stringify(actor.flags.ak5e.vanguardUses);
  const victimWrites = victimAlly.writes.length;
  await tamper(actor, "pg8-dep2", {
    targets: (stored.targets ?? []).map(entry => ({ ...entry, uuid: victimAlly.uuid })),
    parentUseId: "pg8-victim2", operatorSources: [{ actorUuid: victim.uuid, activationId: "ghost" }]
  });
  await assert.rejects(() => undo(actor, "pg8-dep2", "pg8-undo2"),
    "an undo whose stored identity no longer derives consistently must fail closed");
  assert.equal(receiptOf(actor, "pg8-dep2").status, "complete", "the failed-closed undo left the receipt state unchanged");
  assert.equal(effectsWithOpId(victimAlly, "pg8-victim2").length, 1, "the forged undo reversed no part of the victim receipt's target");
  assert.equal(victimAlly.writes.length, victimWrites, "the victim document was not written");
  assert.equal(effectsWithOpId(mine, "pg8-dep2").length, 1, "its own applied effect is preserved while the conflict is unresolved");
  assert.notEqual(JSON.stringify(actor.flags.ak5e.vanguardUses), before, "(sanity) the tamper is really stored");
});

test("PG08 control: a wholly forged dependent receipt written into the ledger reverses no existing target", async () => {
  const actor = vanguardActor(), victim = vanguardActor({ name: "Frame victim" }), victimAlly = allyOf("Faye");
  await tipCmd(victim, victimAlly, "pg8-real-use");
  const forged = { id: "pg8-forged", command: "tipOfTheSpear", title: "Tip of the Spear", userId: game.user.id, epoch: 0, createdAt: Date.now(),
    status: "complete", data: { grantKind: "pg08-parent", sourceEventId: "ev", grantIndex: 1 }, targets: [], parentUseId: "pg8-real-use" };
  forged.targets = [{ uuid: victimAlly.uuid, name: victimAlly.name, kind: "effect", applied: true, attempted: true, ready: true }];
  const state = structuredClone(actor.flags.ak5e?.vanguardUses ?? { undo: [], data: {} });
  state.undo = [...(state.undo ?? []), forged];
  await actor.update({ "flags.ak5e.vanguardUses": state });
  const victimWrites = victimAlly.writes.length;
  try { await undo(actor, "pg8-forged", "pg8-undo-forged"); } catch { /* failing closed is equally acceptable */ }
  assert.equal(effectsWithOpId(victimAlly, "pg8-real-use").length, 1, "the forged undo removed no effect it did not apply");
  assert.equal(victimAlly.writes.length, victimWrites, "the victim document was not written");
  assert.equal(receiptOf(victim, "pg8-real-use").status, "complete", "the real victim receipt remains live");
});
