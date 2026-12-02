/**
 * WP vanguard-stp-01 — frozen tests (tester: adversary, drafted ONLY from
 * `.codex-work/vanguard-stp/SPEC-vanguard-stp.md` §3.1–§3.3 + §3.5 (WP01 row, H/A/C)
 * + owner global addendum (aura from bearer token when carried; deployable-token
 * aura source with native Foundry AoE indicator when planted; sheet + token-menu
 * parity) + WORKFLOW §3.1/§3.2 + source C3:8513–8515 (plant / pick up / replant,
 * 25-ft aura centered on the planted Standard), C3:8416–8417 (Pioneer aura moves
 * with its bearer token), C3:8714–8718,8749–8753 (Tactician zones / Lynchpin
 * follow the chosen source token).
 *
 * Black-box phase: ak5e/scripts/deployable-tokens.mjs and
 * deployable-tokens-sheet.mjs do NOT exist yet (absence verified in the lane).
 * Every test that needs the new adapter first makes an EXPLICIT missing-capability
 * assertion (file existence), so the baseline RED is behavioral ("intended missing
 * behaviour"), never a module-load crash. base-classes-fixture.mjs is used
 * UNEDITED; world-level creation stubs (Actor.create / Scene.createEmbeddedDocuments
 * with Foundry keep-ID semantics) are local to this file (collateral: fixture
 * completion is parent-owned per the spec's WP01 collateral row).
 *
 * Frozen API asserted (spec §3.2): registerDeployableKind(kind, policy) -> void;
 * previewDeployable(source, {kind,key,action,sceneUuid,anchorTokenUuid,point,expectedRevision})
 *   -> Promise<{fingerprint,warnings,documents,conflicts}>;
 * commitDeployable(source, {useId,kind,key,action,previewKey})
 *   -> Promise<{status,operationId,logicalId,documentUuids,revision,conflicts}>;
 * registerDeployableHooks() -> void; getDeployable(source,key) -> record|null.
 * State: source.flags.ak5e.deployables = {version:1, records:{[key]:{logicalId,kind,
 * sourceActorUuid,sourceItemId,sceneUuid,tokenUuid,technicalActorUuid,anchorTokenUuid,
 * holderActorUuid,mode,position,revision,lastUseId,epoch}}, undo:{...}}; managed docs
 * carry flags.ak5e.deployable:{logicalId,kind,sourceActorUuid,key,revision}.
 * logicalId = `${source.uuid}:${kind}:${key}`; operation key = `${useId}:${logicalId}:${action}`.
 *
 * Criterion → frozen test map (baseline predictions, static):
 *  AC1  wp01-ac01-preview-creates-no-documents-and-is-read-only            (RED)
 *       wp01-ac01-confirm-persists-source-intent-before-gm-creation        (RED)
 *       wp01-ac01-owner-pends-visibly-without-elected-gm-no-world-write    (RED)
 *  AC2  wp01-ac02-derive-rebuilds-from-persisted-receipt-allowlist-only    (RED)
 *       wp01-ac02-forged-kind-action-author-ownership-rejected-hard        (RED)
 *  AC3  wp01-ac03-registration-setup-hooks-idempotent                      (RED)
 *       wp01-ac03-retry-duplicate-gm-response-one-identity-supplied-ids    (RED)
 *  AC4  wp01-ac04-move-requires-receipt-relay-not-preupdate-denial-blind   (RED)
 *       wp01-ac04-sheet-token-menu-parity-controls-cancel-writes-nothing   (RED: sheet absent)
 *  AC5  wp01-ac05-pickup-replant-reposition-preserve-identity-modes        (RED)
 *       wp01-ac05-undo-restores-attributable-state-keepid-collision-is-conflict (RED)
 *  AC6  wp01-ac06-aura-anchor-follows-carried-vs-planted-token             (RED)
 *       wp01-ac06-no-silent-recipient-mutation-on-deploy-or-move           (RED)
 *  AC7  wp01-ac07-lifecycle-hooks-never-create-documents-or-import         (RED)
 *       wp01-ac07-missing-anchor-reports-conflict-offers-explicit-repair   (RED)
 *  AC8  wp01-ac08-object-anchor-noncreature-no-invented-hp-ac              (RED)
 *       wp01-ac08-creature-policy-reuses-source-actor-no-stat-writes       (RED)
 *       wp01-ac08-secret-metadata-never-player-readable-observer-null      (RED)
 *  AC9  wp01-ac09-finalization-failure-retries-once-elected-gm-change      (RED)
 *       wp01-ac09-locked-epoch-undo-blocked-later-unrelated-edits-kept     (RED)
 *  Guards (predicted GREEN):
 *       wp01-guard-operation-kernel-contract-intact (§3.2 'Do not alter shared
 *          operation-kernel implementation' — kernel exports remain usable)
 *       wp01-guard-harness-realism (DialogV2 nullish=cancel, ChatMock clone
 *          semantics, scene/token UUID shapes, elected-GM switch, worldTime/epoch — §3.5 H)
 *
 * Assumptions (manager may amend at freeze; frozen evidence is the §3.2/§3.3
 * persisted shapes and observable world state, not private keys):
 *  - Source use receipts come from the Vanguard play ledger
 *    `flags.ak5e.vanguardUses.undo` (§3.3), each entry {id:useId, status, epoch,
 *    data:{sourceRef:{actorUuid,itemId,featureId}, deployable:{kind,key,action,
 *    mode,sceneUuid,anchorTokenUuid,point|destination,...}}}. The adapter resolves
 *    useId against this ledger and reconstructs the command from the persisted
 *    receipt; caller-supplied kind/key/action must match the receipt exactly.
 *  - Action vocabulary mirrors the WP UI table: "place", "move", "pickup",
 *    "replant", "repair", "undo". Modes: "carried" | "planted".
 *  - previewKey is the fingerprint string returned by previewDeployable.
 *  - GM-side application is modelled by calling commitDeployable with the same
 *    arguments on the elected-GM client (game.user.isGM && users.activeGM.id ===
 *    game.user.id — the kernel's established electedGM convention); a non-elected
 *    GM must be rejected. A client commit while pending must be observable either
 *    as a durable write on the source actor and/or a persisted chat relay request
 *    (a flags.ak5e key matching /deployab/i) — tests accept either.
 *  - Policy.derive document entries are {type:"Actor"|"Token", data:{...}}; the
 *    adapter creates them via Actor.create(data, opts) /
 *    scene.createEmbeddedDocuments("Token", [data], opts) with Foundry keep-ID
 *    semantics (supplied _id honoured; collision is a thrown conflict the adapter
 *    must surface as a conflict, never a renamed duplicate).
 *  - UI parity is discovered shape-tolerantly: after importing/registering the
 *    sheet module, its newly contributed hooks are invoked with plausible V13
 *    argument shapes and anything label-shaped that appears counts as a control.
 *    Manager may pin the exact hook names at freeze.
 *  - For hidden/secret visibility kinds the GM-only secret store is out of player
 *    reach; getDeployable run by a non-authorized user on a hidden record must
 *    return null or a projection containing neither the secret sentinel nor the
 *    hidden anchorTokenUuid/position.
 *
 * No network. Deterministic IDs where supplied. Lane: /tmp/ak5e-lanes/vanguard-stp-01.
 * Kept for vanguard-stp-01-attack.test.mjs (later file): concurrent double click,
 * stale fingerprint/expectedRevision races, __proto__/constructor keys,
 * NaN/Infinity/fraction/string coordinates, forged relay payloads beyond the
 * receipt, owner removal during drag, deeper duplicate-GM-response races,
 * trap hidden-store observer probes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  setupFoundryGlobals, teardownFoundryGlobals, createTestActor, createTestItem,
  TestCollection, setPropertyByPath, triggerShortRest, triggerLongRest,
} from "./base-classes-fixture.mjs";

/* ================================================ capability gates (explicit RED) */

const ADAPTER_URL = new URL("../scripts/deployable-tokens.mjs", import.meta.url);
const SHEET_URL = new URL("../scripts/deployable-tokens-sheet.mjs", import.meta.url);

async function needAdapter() {
  assert.ok(existsSync(fileURLToPath(ADAPTER_URL)),
    "WP01-AC1..09: ak5e/scripts/deployable-tokens.mjs must exist with the §3.2 frozen exports — intended baseline RED, adapter not yet implemented");
  return import(ADAPTER_URL);
}
async function needSheet() {
  assert.ok(existsSync(fileURLToPath(SHEET_URL)),
    "WP01 AC4/UI: ak5e/scripts/deployable-tokens-sheet.mjs must exist (sheet + token-menu parity per owner addendum) — intended baseline RED, sheet module not yet implemented");
  return import(SHEET_URL);
}

/* ================================================ per-test world harness (§3.5 H) */

function mkWorld(opts = {}) {
  const settingsObj = { "ak5e.encounterEpoch": opts.epoch ?? 0 };
  const env = setupFoundryGlobals({ settings: settingsObj, worldTime: opts.worldTime ?? 1000 });
  const game = globalThis.game;
  game.system = { id: "dnd5e" };
  game.packs = [];
  game.modules = new Map();
  game.socket = { on() {}, emit() {} };

  const users = {
    gm1: { id: "gm1", name: "GM One", isGM: true },
    gm2: { id: "gm2", name: "GM Two", isGM: true },
    player: { id: "player", name: "Standard Bearer", isGM: false },
    stranger: { id: "stranger", name: "Stranger", isGM: false },
    observer: { id: "observer", name: "Observer", isGM: false },
  };
  for (const u of Object.values(users)) game.users.set(u.id, u);

  const as = (u, elected = opts.noGM ? null : users.gm1) => {
    game.user = u;
    game.users.activeGM = elected;
  };
  as(users.player);

  // DialogV2 — callback result OR action string; false/null/undefined/close cancel.
  const dialog = { mode: opts.dialog ?? true, calls: [] };
  const dval = () => (typeof dialog.mode === "function" ? dialog.mode() : dialog.mode);
  globalThis.foundry.applications = { api: { DialogV2: {
    async confirm(options) { dialog.calls.push({ kind: "confirm", options }); return dval(); },
    async wait(options) { dialog.calls.push({ kind: "wait", options }); return dval(); },
  } } };

  let seq = 0;
  globalThis.foundry.utils.randomID = () => `det-${++seq}`;
  const docs = globalThis._ak5eTestDocs;

  // --- lean technical-Actor builder (NO dnd5e stat defaults — AC8 depends on
  //     absence of invented HP/AC; createTestActor would inject them).
  const buildTechnicalActor = (data = {}, id) => {
    const actor = {
      id, _id: id, uuid: `Actor.${id}`, documentName: "Actor",
      name: data.name ?? "Technical Actor", type: data.type ?? "object",
      img: data.img ?? "icons/svg/flag.svg",
      system: structuredClone(data.system ?? {}),
      flags: structuredClone(data.flags ?? {}),
      ownership: structuredClone(data.ownership ?? { default: 0 }),
      items: new TestCollection(), effects: new TestCollection(), writes: [],
      getFlag(s, k) { return this.flags?.[s]?.[k]; },
      async setFlag(s, k, v) { return this.update({ [`flags.${s}.${k}`]: v }); },
      getRollData() { return { ...this.system }; },
      getActiveTokens: () => [],
      testUserPermission(user, permission = "OWNER") {
        if (user?.isGM) return true;
        if (!user || typeof user !== "object") return false;
        const level = this.ownership[user.id] ?? this.ownership.default ?? 0;
        return Number(level) >= (typeof permission === "number" ? permission : 3);
      },
      async update(changes, options = {}) {
        if (actor.__block) { const b = actor.__block; actor.__block = null; throw new Error(b); }
        actor.writes.push({ changes: structuredClone(changes), options });
        for (const [path, value] of Object.entries(changes)) setPropertyByPath(actor, path, value);
        return actor;
      },
      async delete() { docs.delete(this.uuid); game.actors.delete(this.id); return this; },
    };
    docs.set(actor.uuid, actor);
    game.actors.set(actor.id, actor);
    return actor;
  };

  // --- Actor.create with Foundry keep-ID semantics (local stub; fixture unedited)
  const actorCreate = async (data = {}, createOpts = {}) => {
    const explicit = data._id ?? data.id ?? null;
    let id;
    if (createOpts.keepId && explicit) {
      if (docs.has(`Actor.${explicit}`)) throw new Error(`Actor ${explicit} already exists (keep-ID collision)`);
      id = explicit;
    } else if (explicit && !docs.has(`Actor.${explicit}`)) {
      id = explicit;
    } else {
      id = `rnd-actor-${++seq}`; // renamed-duplicate path — observable and forbidden by §3.2
    }
    return buildTechnicalActor(data, id);
  };
  globalThis.Actor = { create: actorCreate, implementation: { create: actorCreate } };

  // --- Scene + Token documents (real scene/token UUID shapes)
  const mkTokenDoc = (scene, data) => {
    const token = {
      id: data._id, _id: data._id, documentName: "Token",
      uuid: `Scene.${scene.id}.Token.${data._id}`,
      name: data.name ?? `Token ${data._id}`,
      x: data.x ?? 0, y: data.y ?? 0, elevation: data.elevation ?? 0,
      width: data.width ?? 1, height: data.height ?? 1, rotation: data.rotation ?? 0,
      hidden: data.hidden ?? false, disposition: data.disposition ?? 0,
      barrier: data.barrier ?? false, vision: data.vision ?? false,
      actorId: data.actorId ?? (data.actor && typeof data.actor === "object" ? data.actor.id : data.actor) ?? null,
      parent: scene,
      flags: structuredClone(data.flags ?? {}),
      writes: [],
      getFlag(s, k) { return this.flags?.[s]?.[k]; },
      get actor() { return (this.actorId && docs.get(`Actor.${this.actorId}`)) ?? null; },
      testUserPermission(user) {
        if (user?.isGM) return true;
        const a = this.actor;
        return a ? a.testUserPermission(user, "OWNER") : false;
      },
      async update(changes, options = {}) {
        if (token.__block) { const b = token.__block; token.__block = null; throw new Error(b); }
        token.writes.push({ changes: structuredClone(changes), options });
        for (const [path, value] of Object.entries(changes)) setPropertyByPath(token, path, value);
        if ("actorId" in changes) token.actorId = changes.actorId;
        return token;
      },
      async delete() { scene.tokens.delete(this.id); docs.delete(this.uuid); return this; },
    };
    return token;
  };

  const mkScene = (sceneId = "scn1") => {
    const scene = {
      id: sceneId, _id: sceneId, uuid: `Scene.${sceneId}`, documentName: "Scene",
      name: sceneId, active: true, grid: { distance: 5, units: "ft", type: 1 },
      tokens: new TestCollection(),
      async createEmbeddedDocuments(type, entries = [], embedOpts = {}) {
        if (type !== "Token") throw new Error(`test scene only embeds Token documents (got ${type})`);
        const created = [];
        for (const entry of entries) {
          const explicit = entry._id ?? entry.id ?? null;
          let _id;
          if (embedOpts.keepId && explicit) {
            if (scene.tokens.has(explicit)) throw new Error(`Token ${explicit} already exists (keep-ID collision)`);
            _id = explicit;
          } else if (explicit && !scene.tokens.has(explicit)) {
            _id = explicit;
          } else {
            _id = `rnd-tok-${++seq}`;
          }
          const token = mkTokenDoc(scene, { ...structuredClone(entry), _id });
          scene.tokens.set(_id, token);
          docs.set(token.uuid, token);
          created.push(token);
        }
        return created;
      },
    };
    game.scenes.set(sceneId, scene);
    docs.set(scene.uuid, scene);
    return scene;
  };

  // --- source actors (characters keep real dnd5e defaults via createTestActor)
  const mkBearer = ({ id = "bearer", ownership } = {}) => {
    const stdItem = createTestItem({ id: `item-${id}-standard`, name: "Battle Standard", type: "weapon",
      flags: { ak5e: { chapterThreeId: "class-feature-vanguard-1st-level-battle-standard" } } });
    stdItem.uuid = `Item.${stdItem.id}`;
    const actor = createTestActor({
      id, name: "Standard Bearer", type: "character", level: 1,
      ownership: ownership ?? { default: 0, [users.player.id]: 3 },
      items: [stdItem],
      flags: { ak5e: { vanguard: { branch: "standardBearer" }, vanguardUses: { data: {}, undo: [] } } },
    });
    actor.stdItem = stdItem;
    docs.set(actor.uuid, actor);
    game.actors.set(actor.id, actor);
    return actor;
  };

  const mkNpc = (id, { owner, type = "npc" } = {}) => {
    const actor = createTestActor({ id, name: id, type, ownership: { default: 0, ...(owner ? { [owner]: 3 } : {}) } });
    docs.set(actor.uuid, actor);
    game.actors.set(actor.id, actor);
    return actor;
  };

  // --- durable source-use receipt in the play ledger (§3.3 shape)
  const seedUse = (source, cmd) => {
    const ledger = source.flags.ak5e.vanguardUses ??= { data: {}, undo: [] };
    const receipt = {
      id: cmd.useId, status: "active", title: `${cmd.action} ${cmd.kind}:${cmd.key}`,
      epoch: Number(game.settings.get("ak5e", "encounterEpoch")) || 0,
      data: {
        sourceRef: { actorUuid: source.uuid, itemId: source.stdItem.uuid, featureId: source.stdItem.flags.ak5e.chapterThreeId },
        deployable: { ...cmd },
      },
    };
    ledger.undo.push(receipt);
    return receipt;
  };

  const logicalIdFor = (source, kind, key) => `${source.uuid}:${kind}:${key}`;
  const docsWithLogicalId = logicalId => [...docs.values()]
    .filter(d => d?.flags?.ak5e?.deployable?.logicalId === logicalId);
  const deepScan = o => JSON.stringify(o ?? null, (k, v) => (typeof v === "function" ? `[fn:${k}]` : v));
  const relayRequests = () => game.messages.filter(m =>
    Object.keys(m.flags?.ak5e ?? {}).some(k => /deployab/i.test(k)));

  return { game, env, docs, dialog, users, as, mkScene, mkTokenDoc, mkBearer, mkNpc, buildTechnicalActor,
    seedUse, logicalIdFor, docsWithLogicalId, deepScan, relayRequests,
    currentEpoch: () => Number(game.settings.get("ak5e", "encounterEpoch")) || 0,
    setEpoch: n => { settingsObj["ak5e.encounterEpoch"] = n; },
    advanceTime: s => { game.time.worldTime += s; },
  };
}

/* ================================================ spy policy factory (§3.2) */

const freshSpy = () => ({ derive: [], target: [], revert: [] });

const standardPolicy = (h, spy, opts = {}) => ({
  isCreature: false,
  derive(source, command, receipt) {
    spy.derive.push({ source, command, receipt });
    const dep = receipt?.data?.deployable ?? command ?? {};
    const point = dep.point ?? dep.destination ?? { x: 1000, y: 500 };
    const sentinel = opts.sentinel ?? "SECRET-SENTINEL-9x";
    const documents = [
      { type: "Actor", data: {
        _id: opts.suppliedActorId ?? null,
        name: "Deployed Standard", type: "object",
        ownership: { default: 0, [h.users.player.id]: 3, ...(opts.grantStranger ? { [h.users.stranger.id]: 3 } : {}) },
        ...(opts.secretActorFlags ? { flags: { ak5e: { secretStore: { trap: sentinel } } } } : {}),
      } },
      { type: "Token", data: {
        _id: opts.suppliedTokenId ?? null, name: "Standard", x: point.x, y: point.y, width: 1, height: 1,
        ...(opts.secretTokenFlags ? { flags: { ak5e: { trapMetadata: sentinel } } } : {}),
      } },
    ];
    if (opts.extraDocuments) documents.push(...opts.extraDocuments);
    return { documents, warnings: opts.warnings ?? [], visibility: opts.visibility ?? {} };
  },
  validateTarget(ctx) { spy.target.push(ctx); return opts.validateTarget ?? true; },
  validateRevert(ctx) { spy.revert.push(ctx); return opts.validateRevert ?? true; },
});

/* helper: seed place receipt → player preview+commit → elected-GM apply. */
async function placeCycle(mod, h, source, { kind = "stp01-standard", key = "flag-1", useId = "use-1",
  action = "place", mode = "planted", scene, anchor, point = { x: 1000, y: 500 }, expectedRevision = 0, ...rest } = {}) {
  const anchorTokenUuid = anchor?.uuid ?? null;
  h.as(h.users.player);
  h.seedUse(source, { useId, kind, key, action, mode, sceneUuid: scene.uuid, anchorTokenUuid, point, expectedRevision, ...rest });
  const preview = await mod.previewDeployable(source, { kind, key, action, sceneUuid: scene.uuid, anchorTokenUuid, point, expectedRevision });
  const playerRes = await mod.commitDeployable(source, { useId, kind, key, action, previewKey: preview?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  let gmRes = await mod.commitDeployable(source, { useId, kind, key, action, previewKey: preview?.fingerprint });
  return { scene, anchor, preview, playerRes, gmRes, logicalId: h.logicalIdFor(source, kind, key) };
}

const anchorFor = (h, logicalId) => [...h.docs.values()]
  .find(d => d.documentName === "Token" && d.flags?.ak5e?.deployable?.logicalId === logicalId);
const techFor = (h, logicalId) => [...h.docs.values()]
  .find(d => d.documentName === "Actor" && d.flags?.ak5e?.deployable?.logicalId === logicalId);

/* ============================================================ GUARD (GREEN) */

test("wp01-guard-operation-kernel-contract-intact: shared kernel exports remain usable (adapter builds on it; §3.2 'Do not alter shared operation-kernel implementation')", async () => {
  const kernel = await import("../scripts/operation-kernel.mjs");
  assert.equal(typeof kernel.createOperationKernel, "function");
  assert.equal(typeof kernel.keyedSerial, "function");
  assert.equal(typeof kernel.opaqueKey, "function");
  const gm = { id: "g", isGM: true };
  globalThis.game = { user: gm, users: { activeGM: gm }, settings: { get: () => 0, set: async () => {} } };
  globalThis.foundry = { utils: { randomID: () => "k1" } };
  globalThis.Hooks = { on: () => () => {}, off: () => {} };
  const k = kernel.createOperationKernel({ label: "guard", stateFlag: "gState", requestFlag: "gReq",
    responseFlag: "gResp", receiptFlag: "gRec", benefitFlag: "gBen", rollFlag: "gRoll", tagPreset: "guard",
    getState: () => ({ operations: [] }), isMember: () => true, perform: async () => ({ operations: [] }) });
  assert.equal(typeof k.saveState, "function");
  assert.equal(typeof k.rollOnce, "function");
  assert.equal(typeof k.targetUpdate, "function");
});

test("wp01-guard-harness-realism: DialogV2 nullish=cancel passes through, ChatMock clones, scene/token UUID shapes, elected-GM switch, worldTime/epoch, keep-ID collision (§3.5 H self-check)", async () => {
  const h = mkWorld();
  for (const cancel of [false, null, undefined]) {
    h.dialog.mode = cancel;
    const v = await globalThis.foundry.applications.api.DialogV2.confirm({});
    assert.equal(v, cancel, `DialogV2 harness must pass the nullish cancel value ${String(cancel)} through unchanged`);
  }
  h.dialog.mode = "Move anyway";
  assert.equal(await globalThis.foundry.applications.api.DialogV2.wait({}), "Move anyway", "action-string results modelled");
  assert.ok(h.dialog.calls.length >= 4, "harness records dialog calls");

  const payload = { content: "hi", flags: { ak5e: { probe: { n: 1 } } } };
  const m = await globalThis.ChatMessage.implementation.create(payload);
  payload.flags.ak5e.probe.n = 99;
  payload.content = "mutated";
  assert.equal(m.getFlag("ak5e", "probe").n, 1, "ChatMock must clone flags at create time");
  assert.equal(m.content, "hi", "ChatMock must clone content at create time");

  const scene = h.mkScene("scn9");
  assert.equal(scene.uuid, "Scene.scn9");
  const [tok] = await scene.createEmbeddedDocuments("Token", [{ _id: "tok9", x: 100, y: 200 }]);
  assert.equal(tok.uuid, "Scene.scn9.Token.tok9");
  await assert.rejects(scene.createEmbeddedDocuments("Token", [{ _id: "tok9" }], { keepId: true }),
    /collision|exists/i, "keepId create over an existing _id must reject (collision is a conflict)");

  h.as(h.users.gm2, h.users.gm2);
  assert.equal(h.game.users.activeGM.id, "gm2", "elected-GM switch is observable");
  h.as(h.users.gm2, null);
  assert.equal(h.game.users.activeGM, null, "no-GM state is representable");
  h.setEpoch(3);
  assert.equal(h.currentEpoch(), 3);
  h.advanceTime(600);
  assert.equal(h.game.time.worldTime, 1600);
});

/* ==================================================== AC1 — preview/no-GM (§3.1/3.2) */

test("wp01-ac01-preview-creates-no-documents-and-is-read-only", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const docsBefore = [...h.docs.keys()];
  const flagsBefore = h.deepScan(source.flags);
  const messagesBefore = h.game.messages.length;
  const writesBefore = source.writes.length;

  const prev = await mod.previewDeployable(source, {
    kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 },
    expectedRevision: 0,
  });
  assert.ok(prev && typeof prev === "object", "previewDeployable must resolve a result object");
  for (const field of ["fingerprint", "warnings", "documents", "conflicts"]) {
    assert.ok(field in prev, `preview result must expose ${field} (§3.2)`);
  }
  assert.ok(Array.isArray(prev.warnings) && Array.isArray(prev.documents) && Array.isArray(prev.conflicts));
  assert.deepEqual([...h.docs.keys()], docsBefore, "AC1/§3.1: preview is read-only — no world documents may be created");
  assert.equal(h.deepScan(source.flags), flagsBefore, "preview must not mutate source flags");
  assert.equal(source.writes.length, writesBefore, "preview must not write to the source document");
  assert.equal(h.game.messages.length, messagesBefore, "preview must not post chat receipts");
});

test("wp01-ac01-confirm-persists-source-intent-before-gm-creation", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  h.seedUse(source, { useId: "use-a1", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });

  h.as(h.users.player);
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  const docsBefore = [...h.docs.keys()];
  const res = await mod.commitDeployable(source, { useId: "use-a1", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  assert.ok(res && typeof res === "object", "commit must resolve a result object (§3.2 shape)");

  // Confirmed source intent precedes elected-GM document creation (§3.1/AC1):
  const createdActors = [...h.docs.keys()].filter(k => !docsBefore.includes(k) && k.startsWith("Actor."));
  const intentDurable = source.writes.some(w => Object.keys(w.changes).some(p => /flags\.ak5e\.deployables/.test(p)))
    || h.relayRequests().length > 0;
  assert.ok(intentDurable, "AC1: the confirmed intent must be persisted durably (source flags.ak5e.deployables write or a chat relay request) before anything awaits the GM relay");
  assert.equal(createdActors.length, 0, "AC1: the player client must not create world documents itself — the elected GM commits them through the relay");

  // Now the elected GM applies; only then do documents exist.
  h.as(h.users.gm1, h.users.gm1);
  const applied = await mod.commitDeployable(source, { useId: "use-a1", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  assert.match(String(applied?.status ?? ""), /appl|ok|done|creat|commit/i, `GM application must report a completed status (got ${applied?.status})`);
  const managed = h.docsWithLogicalId(h.logicalIdFor(source, "stp01-standard", "flag-1"));
  assert.equal(managed.length, 2, "one managed Actor + one managed Token after GM-side application");
});

test("wp01-ac01-owner-pends-visibly-without-elected-gm-no-world-write", async () => {
  const mod = await needAdapter();
  const h = mkWorld({ noGM: true }); // no elected GM at all
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  h.seedUse(source, { useId: "use-a1c", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });

  h.as(h.users.player, null);
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  assert.ok(prev, "AC1: the owner's own preview must work with no GM present (no approval gate on the player's own choice, WORKFLOW §3.2)");
  const docsBefore = h.docs.size;
  const res = await mod.commitDeployable(source, { useId: "use-a1c", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  assert.match(String(res?.status ?? ""), /pend|await|queue|relay|no.?gm|no.?active/i,
    `AC1: with no elected GM the world-document part must become a visible pending operation (got status=${res?.status})`);
  assert.equal(h.docs.size, docsBefore, "no-GM pending must not create authoritative documents client-side");
  const visible = h.relayRequests().length > 0 || source.writes.some(w => Object.keys(w.changes).some(p => /deployab/i.test(p)));
  assert.ok(visible, "AC1: the pending map commit must be durable/visible (relay request or persisted pending record), not silently dropped");
  // and the owner's non-world gameplay surface keeps working
  const view = mod.getDeployable(source, "flag-1");
  assert.ok(view === null || typeof view === "object", "getDeployable must return record|null without throwing for the owner even while pending");
});

/* ==================================================== AC2 — receipt-derived docs */

test("wp01-ac02-derive-rebuilds-from-persisted-receipt-allowlist-only", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy, {
    grantStranger: true,
    extraDocuments: [{ type: "Item", data: { name: "forged embedded item" } }, { type: "ActiveEffect", data: {} }],
  }));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];

  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a2", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  // DISPUTE FIX (manager ruling 2026-11-04): base-classes-fixture pre-registers source
  // Item documents into _ak5eTestDocs (createTestItem, fixture lines 268–269), so the
  // forged-document scan must diff against the registry state BEFORE the commits —
  // not a raw whole-registry type scan. Same strength: any Item/ActiveEffect the
  // ADAPTER adds during commit/apply is still caught; harness-pre-existing docs are not
  // adapter output. Expected outcome unchanged.
  const docsKeysBeforeCommits = new Set(h.docs.keys());
  const docsSizeBeforeCommits = h.docs.size;
  await mod.commitDeployable(source, { useId: "use-a2", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const applied = await mod.commitDeployable(source, { useId: "use-a2", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  assert.ok(applied, "apply resolved");

  // derive was invoked with the PERSISTED receipt (identity + recorded command), not a caller-forged payload
  assert.ok(spy.derive.length >= 1, "policy.derive must be invoked on the GM-side application");
  const call = spy.derive.at(-1);
  assert.equal(call.source?.uuid, source.uuid, "derive receives the source actor");
  assert.equal(call.receipt?.id ?? call.receipt?.useId ?? call.command?.useId, "use-a2",
    "derive must receive the persisted source receipt (§3.2 'reconstructs allowed document changes from its recorded command')");
  const dep = call.receipt?.data?.deployable ?? call.command ?? {};
  assert.equal(dep.point?.x, 1000, "derived geometry comes from the receipt command");

  // Allowlist: only Actor/Token documents materialise — no forged Item/ActiveEffect
  // among the documents ADDED during this commit/apply (see dispute-fix snapshot above).
  const addedDocs = [...h.docs.entries()].filter(([uuid]) => !docsKeysBeforeCommits.has(uuid));
  const forged = addedDocs.filter(([, d]) => d.documentName === "Item" || d.documentName === "ActiveEffect");
  assert.ok(h.docs.size > docsSizeBeforeCommits, "setup sanity: apply added its managed documents");
  assert.equal(forged.length, 0, "AC2: no consumer-supplied arbitrary document type may reach the world ('No consumer may supply arbitrary document patches')");

  // Ownership policy: source owner gets OWNER; a stranger grant from derive is refused/stripped (§3.2)
  const managedActor = techFor(h, h.logicalIdFor(source, "stp01-standard", "flag-1"));
  assert.ok(managedActor, "managed technical Actor exists");
  assert.equal(managedActor.testUserPermission(h.users.player, "OWNER"), true, "explicit source owner gets OWNER on the movement Actor");
  assert.equal(managedActor.testUserPermission(h.users.stranger, "OWNER"), false,
    "AC2/§3.2: no arbitrary user-supplied ownership — a stranger must never receive OWNER through derive");
});

test("wp01-ac02-forged-kind-action-author-ownership-rejected-hard", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const other = h.mkBearer({ id: "other-bearer" });
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  h.seedUse(source, { useId: "use-a2f", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });
  const docsBefore = h.docs.size;
  const deriveBefore = spy.derive.length;

  const forge = [
    ["forged kind", { useId: "use-a2f", kind: "totally-other", key: "flag-1", action: "place", previewKey: "x" }],
    ["forged action", { useId: "use-a2f", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: "x" }],
    ["forged key", { useId: "use-a2f", kind: "stp01-standard", key: "other-key", action: "place", previewKey: "x" }],
    ["unknown receipt/useId", { useId: "does-not-exist", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: "x" }],
  ];
  h.as(h.users.player);
  for (const [label, args] of forge) {
    await assert.rejects(mod.commitDeployable(source, args),
      `${label}: forging against the persisted receipt is a security/authorship hard error (§3.1/§3.2), must reject`);
  }
  // foreign source authorship: a receipt on `source` may never deploy through `other`
  await assert.rejects(mod.commitDeployable(other, { useId: "use-a2f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: "x" }),
    "forged source authorship: a receipt on actor A may never deploy through actor B");

  assert.equal(h.docs.size, docsBefore, "rejections must create zero world documents");
  assert.equal(spy.derive.length, deriveBefore, "a forged command must be rejected BEFORE policy.derive runs");

  // non-owner cannot commit through the adapter at all (§3.1 hard error on security/authorship)
  h.as(h.users.stranger, h.users.gm1);
  await assert.rejects(mod.commitDeployable(source, { useId: "use-a2f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: "x" }),
    "AC2: a stranger (no ownership of the source) may not commit deployable operations");

  // a non-ELECTED GM is not the relay authority either (kernel electedGM convention)
  h.as(h.users.gm1, h.users.gm2);
  await assert.rejects(mod.commitDeployable(source, { useId: "use-a2f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: "x" }),
    "AC2/AC9: only the elected GM reconstructs documents; another connected GM must be rejected");
});

/* ==================================================== AC3 — idempotency/identity */

test("wp01-ac03-registration-setup-hooks-idempotent", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  const policy = standardPolicy(h, spy);
  mod.registerDeployableKind("stp01-standard", policy);
  mod.registerDeployableKind("stp01-standard", policy); // idempotent SAME registration → no throw, no duplicate
  assert.throws(() => mod.registerDeployableKind("stp01-standard", standardPolicy(h, freshSpy())),
    "AC3: re-registering a DIFFERENT policy for the same kind must conflict loudly, not silently replace");

  const hooks = globalThis.Hooks._hooks;
  const countHooks = () => [...hooks.values()].reduce((n, l) => n + l.length, 0);
  mod.registerDeployableHooks();
  const afterFirst = countHooks();
  assert.ok(afterFirst > 0, "registerDeployableHooks must register lifecycle hooks");
  mod.registerDeployableHooks(); // idempotent
  assert.equal(countHooks(), afterFirst, "AC3: setup is idempotent — a second registration adds no duplicate hooks");
});

test("wp01-ac03-retry-duplicate-gm-response-one-identity-supplied-ids", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy, { suppliedActorId: "std-actor-1", suppliedTokenId: "std-token-1" }));
  mod.registerDeployableHooks();
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "stp01-standard", "flag-1");
  h.seedUse(source, { useId: "use-a3", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });

  h.as(h.users.player);
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "use-a3", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });

  h.as(h.users.gm1, h.users.gm1);
  const first = await mod.commitDeployable(source, { useId: "use-a3", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  assert.equal(first.logicalId, logicalId, "logical ID must be exactly `${source.uuid}:${kind}:${key}` (§3.2)");
  assert.ok(Array.isArray(first.documentUuids) && first.documentUuids.length >= 2, "commit result carries documentUuids (§3.2)");
  assert.ok(first.operationId, "commit result carries an operationId (kernel operation key ${useId}:${logicalId}:${action})");

  // duplicate GM response — e.g. two GM clients answering the same relay
  await mod.commitDeployable(source, { useId: "use-a3", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  await mod.commitDeployable(source, { useId: "use-a3", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: first.previewKey ?? prev.fingerprint });
  const managed = h.docsWithLogicalId(logicalId);
  assert.equal(managed.length, 2, `AC3: retry/duplicate GM responses must retain exactly one Actor + one Token (found ${managed.length} docs for ${logicalId})`);
  const rec = mod.getDeployable(source, "flag-1");
  assert.ok(rec, "getDeployable returns the record after apply");
  assert.equal(rec.logicalId, logicalId, "one logical identity across retries");
  assert.equal(rec.kind, "stp01-standard");
  assert.equal(mod.getDeployable(source, "no-such-key"), null, "getDeployable returns null for an unknown key (§3.2)");
  // supplied compatible IDs are reused, not re-minted
  const tech = h.docs.get(rec.technicalActorUuid);
  assert.equal(tech?.id, "std-actor-1", "AC3/§3.2: existing supplied document IDs are reused (no second identity)");

  // reload replay: re-registration (same compatible policy + supplied IDs) must not mutate or duplicate
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy, { suppliedActorId: "std-actor-1", suppliedTokenId: "std-token-1" }));
  assert.equal(h.docsWithLogicalId(logicalId).length, 2, "re-registration must not mutate existing world documents");
  assert.equal(source.stdItem.id, "item-bearer-standard", "AC3/§3.2: no source/generated content IDs change");
});

/* ==================================================== AC4 — drag/receipt path + parity */

test("wp01-ac04-move-requires-receipt-relay-not-preupdate-denial-blind-write", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a4p", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  assert.ok(anchorToken, "planted anchor token exists before move tests");

  // (a) a drag/commit WITHOUT a receipt must be rejected — no unreceipted direct x/y write;
  //     failure is the receipt path refusing, not a permanent preUpdateToken-style denial.
  h.as(h.users.player);
  await assert.rejects(mod.commitDeployable(source, { useId: "no-such-use", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: "p" }),
    "AC4: movement must ride the confirmed receipt path, never a blind write");
  assert.notEqual(anchorToken.x, 777, "rejected move must not have moved the authoritative token");

  // (b) proper receipted move: preview → player commit → elected GM applies; token position + record update.
  const recBefore = mod.getDeployable(source, "flag-1");
  h.seedUse(source, { useId: "use-a4m", kind: "stp01-standard", key: "flag-1", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 700, y: 300 }, expectedRevision: recBefore.revision });
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 700, y: 300 }, expectedRevision: recBefore.revision });
  await mod.commitDeployable(source, { useId: "use-a4m", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const moved = await mod.commitDeployable(source, { useId: "use-a4m", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prev?.fingerprint });
  assert.match(String(moved?.status ?? ""), /appl|ok|done|commit/i, `receipted move must apply (got ${moved?.status})`);
  assert.deepEqual({ x: anchorToken.x, y: anchorToken.y }, { x: 700, y: 300 }, "AC4: receipted move relocates the anchor token via the relay path");
  const rec = mod.getDeployable(source, "flag-1");
  assert.deepEqual(rec.position, { x: 700, y: 300 }, "AC4/§3.2: the record's position tracks actual committed movement");
  assert.ok(rec.revision > recBefore.revision, "revision increments once per applied operation");

  // (c) GM drag uses the same receipt path (no special-casing, §3.2)
  h.as(h.users.gm1, h.users.gm1);
  h.seedUse(source, { useId: "use-a4g", kind: "stp01-standard", key: "flag-1", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 900, y: 900 }, expectedRevision: rec.revision });
  const prevG = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 900, y: 900 }, expectedRevision: rec.revision });
  const gmDrag = await mod.commitDeployable(source, { useId: "use-a4g", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prevG?.fingerprint });
  assert.equal(gmDrag.logicalId, cycle.logicalId, "GM drag retains the same logical identity (same path, one identity)");

  // (d) pending no-GM drag does not move authoritative world documents
  h.as(h.users.player, null);
  h.seedUse(source, { useId: "use-a4n", kind: "stp01-standard", key: "flag-1", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 1100, y: 1100 }, expectedRevision: gmDrag.revision ?? rec.revision });
  const prevN = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 1100, y: 1100 }, expectedRevision: gmDrag.revision ?? rec.revision });
  const pend = await mod.commitDeployable(source, { useId: "use-a4n", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prevN?.fingerprint });
  assert.match(String(pend?.status ?? ""), /pend|await|queue|relay|no.?gm/i, "no-GM move must pend, not fail approval-style");
  assert.notEqual(anchorToken.x, 1100, "AC4/§3.2: pending no-GM drag must not move authoritative world documents");
});

test("wp01-ac04-sheet-token-menu-parity-controls-cancel-writes-nothing", async () => {
  const mod = await needAdapter();
  const sheet = await needSheet();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  mod.registerDeployableHooks();

  const hookCountsBefore = new Map([...globalThis.Hooks._hooks.entries()].map(([n, l]) => [n, l.length]));
  const registerFns = Object.entries(sheet).filter(([, v]) => typeof v === "function" && /register|hook|control|sheet|menu/i.test(v.name));
  assert.ok(registerFns.length > 0,
    `AC4/owner addendum: the sheet module must export a registration entry point (found: ${Object.entries(sheet).map(([k, v]) => `${k}:${typeof v}`).join(", ")})`);
  for (const [, fn] of registerFns) { try { fn(); } catch { /* tolerate arg-shaped variants at draft */ } }
  const newHooks = [...globalThis.Hooks._hooks.entries()]
    .filter(([n, l]) => (hookCountsBefore.get(n) ?? 0) < l.length);
  assert.ok(newHooks.length > 0, "AC4: importing/registering the sheet must contribute UI hooks (token menu/HUD/sheet controls)");

  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a4s", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);

  const harvestFrom = pool => {
    const out = [];
    const scan = (v, d = 0) => {
      if (!v || d > 8) return;
      if (Array.isArray(v)) { for (const x of v) scan(x, d + 1); return; }
      if (typeof v === "object") {
        const label = v.label ?? v.name ?? v.title;
        if (typeof label === "string") out.push({ label, entry: v });
        for (const k of ["actions", "menuItems", "controls", "buttons", "entries"]) if (v[k]) scan(v[k], d + 1);
      }
    };
    scan(pool);
    return out;
  };

  // Shape-tolerant control discovery across all newly registered hooks.
  const collectFor = user => {
    h.as(user, h.users.gm1);
    const pool = [];
    const results = [];
    for (const [, list] of newHooks) {
      for (const fn of list) {
        const actions = [];
        pool.push(actions);
        for (const call of [
          () => fn(anchorToken, {}, actions),
          () => fn(actions, anchorToken),
          () => fn({ object: anchorToken, actions, html: {}, options: {} }),
          () => fn(actions),
          () => fn(),
        ]) {
          try { results.push(call()); } catch { /* wrong shape */ }
        }
      }
    }
    for (const r of results) {
      if (Array.isArray(r)) pool.push(...r);
      else if (r && typeof r === "object") pool.push(r);
    }
    return harvestFrom(pool);
  };

  const EXPECT = { place: /place/i, move: /move|reposition/i, pickup: /pick\s*up/i, replant: /replant/i, repair: /repair/i, undo: /undo/i };
  const ownerLabels = collectFor(h.users.player).map(x => x.label.toLowerCase());
  for (const [what, re] of Object.entries(EXPECT)) {
    assert.ok(ownerLabels.some(l => re.test(l)),
      `AC4/UI table: the authorized owner's surface must expose "${what}" (collected: ${JSON.stringify(ownerLabels)})`);
  }

  // Observer parity: no actionable owner controls for non-owners (§3.5 U last row)
  const obsLabels = collectFor(h.users.observer).map(x => x.label.toLowerCase());
  const actionable = obsLabels.filter(l => EXPECT.place.test(l) || EXPECT.move.test(l) || EXPECT.pickup.test(l) || EXPECT.replant.test(l));
  assert.equal(actionable.length, 0, `AC4: observer must see no actionable deploy controls (got ${JSON.stringify(actionable)})`);

  // Cancel semantics on the sheet path: nullish DialogV2 result writes nothing (§3.1).
  const docsBefore = h.docs.size;
  const messagesBefore = h.game.messages.length;
  const writesBefore = source.writes.length;
  const tokenWritesBefore = anchorToken.writes.length;
  h.dialog.mode = null; // Cancel/close
  const entries = collectFor(h.users.player);
  const placeEntry = entries.find(x => /place/i.test(x.label))?.entry;
  const handler = placeEntry?.callback ?? placeEntry?.onClick ?? placeEntry?.action ?? placeEntry?.handler ?? placeEntry?.onTap;
  if (typeof handler === "function") {
    try { await handler({ type: "click", currentTarget: {} }, { token: anchorToken, source }); } catch { /* cancel may reject */ }
  }
  assert.equal(h.docs.size, docsBefore, "AC4/§3.1: Cancel on the placement dialog creates no documents");
  assert.equal(h.game.messages.length, messagesBefore, "Cancel posts no chat receipt");
  assert.equal(source.writes.length, writesBefore, "Cancel mutates no source flags");
  assert.equal(anchorToken.writes.length, tokenWritesBefore, "Cancel moves no token");
});

/* ==================================================== AC5 — identity across cycles */

test("wp01-ac05-pickup-replant-reposition-preserve-identity-modes", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a5p", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  const plantedRec = mod.getDeployable(source, "flag-1");
  assert.equal(plantedRec.mode, "planted", "AC5: place records the actual mode");
  assert.equal(plantedRec.holderActorUuid, source.uuid, "AC5: planted receipt still attributes the holder/source (C3:8514 pickup by a Creature within 5 feet targets the holder)");

  // pick up (Bonus Action, C3:8514-8515): mode carried, anchor reverts to the bearer token
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a5k", kind: "stp01-standard", key: "flag-1", action: "pickup", mode: "carried",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, expectedRevision: plantedRec.revision });
  const prevK = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "pickup",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: anchorToken.x, y: anchorToken.y }, expectedRevision: plantedRec.revision });
  await mod.commitDeployable(source, { useId: "use-a5k", kind: "stp01-standard", key: "flag-1", action: "pickup", previewKey: prevK?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const pickedUp = await mod.commitDeployable(source, { useId: "use-a5k", kind: "stp01-standard", key: "flag-1", action: "pickup", previewKey: prevK?.fingerprint });
  assert.match(String(pickedUp?.status ?? ""), /appl|ok|done/i, `pickup must apply (got ${pickedUp?.status})`);
  const carriedRec = mod.getDeployable(source, "flag-1");
  assert.equal(carriedRec.logicalId, cycle.logicalId, "AC5: pickup preserves logical identity");
  assert.equal(carriedRec.mode, "carried", "AC5: actual mode change is recorded");
  assert.equal(carriedRec.anchorTokenUuid, bearerToken.uuid,
    "AC5/owner addendum: while carried the anchor follows the bearer's existing token (Pioneer rule C3:8416-8417), no detachable emitter");

  // replant: same logical identity + SAME managed documents reused (retire/hide preferred over delete, §3.2)
  const actorsBefore = h.docsWithLogicalId(cycle.logicalId).filter(d => d.documentName === "Actor").length;
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a5r", kind: "stp01-standard", key: "flag-1", action: "replant", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 800, y: 200 }, expectedRevision: carriedRec.revision });
  const prevR = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "replant",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 800, y: 200 }, expectedRevision: carriedRec.revision });
  await mod.commitDeployable(source, { useId: "use-a5r", kind: "stp01-standard", key: "flag-1", action: "replant", previewKey: prevR?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a5r", kind: "stp01-standard", key: "flag-1", action: "replant", previewKey: prevR?.fingerprint });
  const replanted = mod.getDeployable(source, "flag-1");
  assert.equal(replanted.logicalId, cycle.logicalId, "AC5/§3.2: replant reuses logical identity");
  assert.equal(replanted.mode, "planted");
  assert.equal(replanted.technicalActorUuid, plantedRec.technicalActorUuid, "§3.2: replant reuses the same managed documents (no second identity)");
  assert.equal(h.docsWithLogicalId(cycle.logicalId).filter(d => d.documentName === "Actor").length, actorsBefore,
    "no duplicate technical actors across the place→pickup→replant cycle");
  assert.ok(replanted.revision > carriedRec.revision, "revision advances monotonically with each applied operation");
});

test("wp01-ac05-undo-restores-attributable-state-keepid-collision-is-conflict", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];

  /* --- (a) clean undo within the encounter window reverts attributable state --- */
  const cycle = await placeCycle(mod, h, source, { useId: "use-a5u", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a5u-undo", kind: "stp01-standard", key: "flag-1", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, targetUseId: "use-a5u",
    expectedRevision: mod.getDeployable(source, "flag-1").revision });
  const prevU = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 1000, y: 500 },
    expectedRevision: mod.getDeployable(source, "flag-1").revision });
  assert.ok(Array.isArray(prevU.conflicts), "§3.1: undo preview lists safe inverses and conflicts (conflicts array)");
  await mod.commitDeployable(source, { useId: "use-a5u-undo", kind: "stp01-standard", key: "flag-1", action: "undo", previewKey: prevU?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const undone = await mod.commitDeployable(source, { useId: "use-a5u-undo", kind: "stp01-standard", key: "flag-1", action: "undo", previewKey: prevU?.fingerprint });
  assert.match(String(undone?.status ?? ""), /appl|undon|revert|ok|done|conflict/i, `undo must apply or honestly conflict (got ${JSON.stringify(undone)})`);
  const afterUndo = mod.getDeployable(source, "flag-1");
  assert.ok(!afterUndo || afterUndo.mode === "carried" || afterUndo.mode === "removed",
    `AC5: after undo the record is removed or reverted to its attributable before-state (got mode=${afterUndo?.mode})`);

  /* --- (b) keep-ID collision on restore → conflict, never a renamed duplicate --- */
  const planted = await placeCycle(mod, h, source, { useId: "use-a5c", key: "flag-collide", anchor: bearerToken, scene });
  const collAnchor = anchorFor(h, planted.logicalId);
  const storedId = collAnchor.id;
  await collAnchor.delete();
  await scene.createEmbeddedDocuments("Token", [{ _id: storedId, name: "Unrelated Occupier", x: 1, y: 1 }]); // squatter without our flags
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a5c-undo", kind: "stp01-standard", key: "flag-collide", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: `Scene.${scene.id}.Token.${storedId}`, targetUseId: "use-a5c",
    expectedRevision: mod.getDeployable(source, "flag-collide")?.revision ?? 1 });
  const prevC = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-collide", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: `Scene.${scene.id}.Token.${storedId}`, point: { x: 1000, y: 500 },
    expectedRevision: mod.getDeployable(source, "flag-collide")?.revision ?? 1 });
  await mod.commitDeployable(source, { useId: "use-a5c-undo", kind: "stp01-standard", key: "flag-collide", action: "undo", previewKey: prevC?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const collided = await mod.commitDeployable(source, { useId: "use-a5c-undo", kind: "stp01-standard", key: "flag-collide", action: "undo", previewKey: prevC?.fingerprint })
    .catch(e => ({ status: "rejected", conflicts: [String(e?.message ?? e)] }));
  const dupes = h.docsWithLogicalId(planted.logicalId).filter(d => d.documentName === "Token");
  assert.ok((collided?.conflicts?.length ?? 0) > 0 || /conflict|collision|drift/i.test(h.deepScan(collided ?? {})),
    "AC5/§3.2: a keep-ID collision during restore must be reported as a conflict/drift, not applied blindly");
  assert.equal(dupes.length, 0, "§3.2: collision must NOT produce a renamed duplicate anchor (no new token carrying our logicalId)");
});

/* ==================================================== AC6 — aura follows token */

test("wp01-ac06-aura-anchor-follows-carried-vs-planted-token", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];

  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a6p", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  assert.ok(prev.warnings.every(w => typeof w === "object" || typeof w === "string"), "warnings are public & structured");
  await mod.commitDeployable(source, { useId: "use-a6p", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a6p", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  h.advanceTime(600);
  let rec = mod.getDeployable(source, "flag-1");
  const anchorToken = h.docs.get(rec.anchorTokenUuid);

  // planted → aura source is the deployable token itself (C3:8513-8515: 25 ft centred on the Standard;
  // owner addendum: native Foundry AoE indicator rides the managed anchor token, not the bearer)
  assert.equal(anchorToken?.documentName, "Token", "AC6: the planted anchor resolves to a token document");
  assert.equal(rec.anchorTokenUuid, anchorToken.uuid, "AC6/owner addendum: while planted the aura anchor is the deployable token");
  assert.notEqual(rec.anchorTokenUuid, bearerToken.uuid, "and specifically NOT the bearer token while planted");
  assert.equal(anchorToken.getFlag?.("ak5e", "deployable")?.logicalId ?? anchorToken.flags?.ak5e?.deployable?.logicalId,
    h.logicalIdFor(source, "stp01-standard", "flag-1"), "the AoE-riding anchor is the managed deployable token (carries the frozen marker)");

  // move repositions the SAME anchor (indicator follows its token; no new emitter)
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a6m", kind: "stp01-standard", key: "flag-1", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 300, y: 300 }, expectedRevision: rec.revision });
  const prevM = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 300, y: 300 }, expectedRevision: rec.revision });
  await mod.commitDeployable(source, { useId: "use-a6m", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prevM?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a6m", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prevM?.fingerprint });
  rec = mod.getDeployable(source, "flag-1");
  assert.deepEqual(rec.position, { x: 300, y: 300 }, "AC6: the anchor/aura source follows its selected token");
  assert.equal(rec.anchorTokenUuid, anchorToken.uuid, "the same anchor token keeps being the aura source (no detachable emitter)");

  // pickup → aura reverts to the bearer token (C3:8416-8417 Pioneer semantics: moves with the bearer)
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a6k", kind: "stp01-standard", key: "flag-1", action: "pickup", mode: "carried",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, expectedRevision: rec.revision });
  const prevK = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "pickup",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 300, y: 300 }, expectedRevision: rec.revision });
  await mod.commitDeployable(source, { useId: "use-a6k", kind: "stp01-standard", key: "flag-1", action: "pickup", previewKey: prevK?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a6k", kind: "stp01-standard", key: "flag-1", action: "pickup", previewKey: prevK?.fingerprint });
  rec = mod.getDeployable(source, "flag-1");
  assert.equal(rec.anchorTokenUuid, bearerToken.uuid, "AC6/owner addendum: aura comes from the bearer token when carried");
});

test("wp01-ac06-no-silent-recipient-mutation-on-deploy-or-move", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const ally = h.mkNpc("ally-vanguard", { owner: h.users.stranger.id });
  ally.flags.ak5e.aura = { enabled: true, source: "ally-self", granted: [] };
  ally.flags.ak5e.vanguardUses = { data: {}, undo: [] };
  const otherToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokOther", x: 50, y: 50, actorId: ally.id }]))[0];
  const snap = () => h.deepScan({ flags: ally.flags, writes: ally.writes.length,
    token: { x: otherToken.x, y: otherToken.y, writes: otherToken.writes.length } });
  const before = snap();

  await placeCycle(mod, h, source, { useId: "use-a6n", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, h.logicalIdFor(source, "stp01-standard", "flag-1"));
  const recNow = mod.getDeployable(source, "flag-1");
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a6n2", kind: "stp01-standard", key: "flag-1", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 400, y: 400 }, expectedRevision: recNow.revision });
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 400, y: 400 }, expectedRevision: recNow.revision });
  await mod.commitDeployable(source, { useId: "use-a6n2", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a6n2", kind: "stp01-standard", key: "flag-1", action: "move", previewKey: prev?.fingerprint });

  assert.equal(snap(), before,
    "AC6: preview/commit may only update existing visualization/eligibility surfaces; no silent recipient mutation (no aura/flag/position writes on another actor's documents)");
});

/* ==================================================== AC7 — lifecycle never creates */

test("wp01-ac07-lifecycle-hooks-never-create-documents-or-import", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  mod.registerDeployableHooks();
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  await placeCycle(mod, h, source, { useId: "use-a7", anchor: bearerToken, scene });

  const docsBefore = [...h.docs.keys()];
  const itemsBefore = source.items.size;
  const packsBefore = h.game.packs.length;

  // Fire every plausible lifecycle surface: ready/canvas/update hooks via Hooks.callAll
  // plus the rest triggers the spec warns about ("Setup is idempotent... lifecycle hooks
  // may reconcile existing authorized documents/visuals but never auto-import content
  // or create a missing deployable").
  for (const [name, list] of globalThis.Hooks._hooks.entries()) {
    if (/ready|canvas|update|delete|render|control|hotbar/i.test(name)) {
      for (const fn of [...list]) {
        for (const arg of [scene, source, bearerToken]) {
          try { fn(arg, {}, {}); } catch { /* wrong arg shape for this hook */ }
        }
      }
    }
  }
  await globalThis.Hooks.callAll("ready", h.game).catch?.(() => {});
  await Promise.resolve(globalThis.Hooks.callAll("canvasInit", {}));
  await Promise.resolve(globalThis.Hooks.callAll("canvasReady", {}));
  await triggerShortRest(source);
  await triggerLongRest(source);

  assert.deepEqual([...h.docs.keys()].sort(), docsBefore.sort(),
    "AC7/§3.2: no ready/canvas/update/rest lifecycle hook may create a missing Actor/Token or alter the document set");
  assert.equal(source.items.size, itemsBefore, "AC7: lifecycle hooks import no content into the source");
  assert.equal(h.game.packs.length, packsBefore, "AC7: no pack installation from lifecycle hooks");
});

test("wp01-ac07-missing-anchor-reports-conflict-offers-explicit-repair", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  mod.registerDeployableHooks();
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a7m", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  await anchorToken.delete(); // anchor destroyed out-of-band

  const docsBefore = h.docs.size;
  h.as(h.users.player);
  const recNow = mod.getDeployable(source, "flag-1");
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 1000, y: 500 },
    expectedRevision: recNow?.revision ?? 0 });
  assert.ok((prev.conflicts?.length ?? 0) > 0, "AC7: preview after a missing anchor must report a conflict, not silently re-provision");
  assert.match(h.deepScan({ conflicts: prev.conflicts, warnings: prev.warnings }), /repair|missing/i,
    "AC7/§3.2: the missing-anchor conflict must point at the explicit Repair setup affordance");
  const err = await mod.commitDeployable(source, { useId: "use-a7m", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint })
    .then(r => r).catch(e => ({ status: "rejected", conflicts: [String(e?.message ?? e)] }));
  assert.ok(/conflict|reject|error|denied|pend|missing/i.test(String(err.status ?? "")) || (err.conflicts?.length ?? 0) > 0,
    `AC7: commit over a missing anchor must conflict (got ${h.deepScan(err)})`);
  assert.equal(h.docs.size, docsBefore, "AC7: no documents created by the preview or the conflicted commit — repair is explicit, confirmed and separate");
});

/* ==================================================== AC8 — noncreature/secrecy */

test("wp01-ac08-object-anchor-noncreature-no-invented-hp-ac", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a8", anchor: bearerToken, scene });
  const techActor = techFor(h, cycle.logicalId);
  const anchorToken = anchorFor(h, cycle.logicalId);
  assert.ok(techActor && anchorToken, "managed Actor + Token exist after place");

  // §3.2 / DECISIONS Standard precedent: noncreature, noncombatant, nonobstructing, no invented HP/AC.
  assert.equal(techActor.system?.attributes?.hp?.max ?? 0, 0, "AC8: an object anchor must not gain invented HP");
  assert.equal(techActor.system?.attributes?.ac?.total ?? techActor.system?.attributes?.ac ?? 0, 0,
    "AC8: an object anchor must not gain invented AC");
  assert.equal(anchorToken.disposition ?? 0, 0, "AC8: the anchor token is not an enemy by token convenience (C3:8514 'does not impede movement')");
  assert.equal(anchorToken.barrier ?? false, false, "AC8: the anchor token must not become an obstruction");
  assert.equal(h.game.combat, null, "AC8: nothing auto-added as a combatant");
  assert.ok(!h.game.combats?.length, "AC8: no combat document fabricated");

  // managed-document flag contract: exactly the five frozen keys, nothing leaking
  const marker = techActor.flags.ak5e.deployable;
  assert.deepEqual(Object.keys(marker).sort(), ["key", "kind", "logicalId", "revision", "sourceActorUuid"],
    "§3.2: managed docs carry exactly flags.ak5e.deployable:{logicalId,kind,sourceActorUuid,key,revision}");
  assert.equal(marker.sourceActorUuid, source.uuid);
  assert.equal(marker.kind, "stp01-standard");

  // record shape + epoch
  const rec = mod.getDeployable(source, "flag-1");
  const FROZEN_KEYS = ["logicalId", "kind", "sourceActorUuid", "sourceItemId", "sceneUuid", "tokenUuid",
    "technicalActorUuid", "anchorTokenUuid", "holderActorUuid", "mode", "position", "revision", "lastUseId", "epoch"];
  for (const k of Object.keys(rec)) assert.ok(FROZEN_KEYS.includes(k), `record key ${k} outside the frozen §3.2 shape`);
  assert.equal(rec.epoch, h.currentEpoch(), "record stores the encounter epoch it was created in");
  assert.equal(source.flags.ak5e.deployables.version, 1, "namespace carries version:1 (§3.2)");
  assert.equal(rec.sourceItemId, source.stdItem.uuid ?? `Item.${source.stdItem.id}`, "record links the source feature item identity");
});

test("wp01-ac08-creature-policy-reuses-source-actor-no-stat-writes", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const creatureSpy = freshSpy();
  const npc = h.mkNpc("summoned-ally");
  npc.system.attributes.hp = { value: 33, max: 33 };
  npc.system.abilities.str = { value: 16, mod: 3 };
  const creaturePolicy = {
    isCreature: true,
    derive(source, command, receipt) {
      creatureSpy.derive.push({ source, command, receipt });
      const dep = receipt?.data?.deployable ?? {};
      return { documents: [{ type: "Token", data: { actorId: dep.creatureActorId ?? npc.id, x: dep.point?.x ?? 0, y: dep.point?.y ?? 0 } }], warnings: [], visibility: {} };
    },
    validateTarget: ctx => { creatureSpy.target.push(ctx); return true; },
    validateRevert: ctx => { creatureSpy.revert.push(ctx); return true; },
  };
  mod.registerDeployableKind("stp01-creature", creaturePolicy);
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const statsBefore = h.deepScan({ system: npc.system, ownership: npc.ownership, flags: npc.flags });

  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a8c", kind: "stp01-creature", key: "ally-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 600, y: 600 }, creatureActorId: npc.id });
  const prev = await mod.previewDeployable(source, { kind: "stp01-creature", key: "ally-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 600, y: 600 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "use-a8c", kind: "stp01-creature", key: "ally-1", action: "place", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a8c", kind: "stp01-creature", key: "ally-1", action: "place", previewKey: prev?.fingerprint });

  const rec = mod.getDeployable(source, "ally-1");
  assert.ok(rec, "creature deployable recorded");
  assert.equal(rec.technicalActorUuid, npc.uuid,
    "§3.2: 'A creature uses its source creature Actor' — no second Actor document is minted for a creature kind");
  assert.equal(h.deepScan({ system: npc.system, ownership: npc.ownership, flags: npc.flags }), statsBefore,
    "AC8: source creature statistics and ownership are retained untouched (no privilege escalation, no stat authoring)");
});

test("wp01-ac08-secret-metadata-never-player-readable-observer-projects-null", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  const SENTINEL = "SECRET-SENTINEL-9x";
  mod.registerDeployableKind("stp01-trap", standardPolicy(h, spy, {
    secretActorFlags: true, secretTokenFlags: true, sentinel: SENTINEL, visibility: { hidden: true, gmOnly: SENTINEL },
  }));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];

  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a8s", kind: "stp01-trap", key: "hidden-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 200, y: 200 } });
  const prev = await mod.previewDeployable(source, { kind: "stp01-trap", key: "hidden-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 200, y: 200 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "use-a8s", kind: "stp01-trap", key: "hidden-1", action: "place", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a8s", kind: "stp01-trap", key: "hidden-1", action: "place", previewKey: prev?.fingerprint });

  // Player-readable surfaces must never carry the secret payload: the source namespace record,
  // managed public markers, and any player-readable technical actor are all scanned.
  const recordScan = h.deepScan(source.flags.ak5e?.deployables?.records?.["hidden-1"] ?? null);
  assert.ok(!recordScan.includes(SENTINEL), "AC8/§3.2: GM-only secret state never lives in the player-readable source flag");
  for (const d of h.docsWithLogicalId(h.logicalIdFor(source, "stp01-trap", "hidden-1"))) {
    const publicMarker = h.deepScan(d.flags?.ak5e?.deployable ?? {});
    assert.ok(!publicMarker.includes(SENTINEL), `managed public marker on ${d.uuid} leaks the secret store`);
  }
  const readable = [...h.docs.values()].filter(d => d.documentName === "Actor" && d.testUserPermission(h.users.player, "OWNER"));
  for (const a of readable) {
    assert.ok(!h.deepScan(a.flags ?? {}).includes(SENTINEL),
      "AC8: player-readable technical actors carry no trap/GM metadata (secret policy must live on a separately GM-owned store)");
  }

  // observer projection
  h.as(h.users.observer, h.users.gm1);
  const obsView = mod.getDeployable(source, "hidden-1");
  if (obsView !== null) {
    const t = h.deepScan(obsView);
    assert.ok(!t.includes(SENTINEL), "§3.2: clients see only the authorized public projection — no secret metadata");
    assert.ok(!("anchorTokenUuid" in obsView) || !obsView.anchorTokenUuid,
      "AC8: an observer's projection must not expose hidden anchor coordinates/identity");
    assert.ok(!("position" in obsView) || !obsView.position,
      "AC8: an observer's projection must not expose hidden positions");
  }
});

/* ==================================================== AC9 — recovery/locking */

test("wp01-ac09-finalization-failure-retries-once-elected-gm-change", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  h.seedUse(source, { useId: "use-a9f", kind: "stp01-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 } });

  h.as(h.users.player);
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "use-a9f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });

  // elected-GM change: gm1 is no longer elected; a plain GM must not commit world documents.
  h.as(h.users.gm1, h.users.gm2);
  await assert.rejects(mod.commitDeployable(source, { useId: "use-a9f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint }),
    "AC9: after an elected-GM change the old GM client must not commit world documents");

  // The new elected GM applies with a one-shot finalize fault on the source record write:
  h.as(h.users.gm2, h.users.gm2);
  const rawUpdate = source.update.bind(source);
  let faults = 0;
  source.update = async (changes, options) => {
    if (Object.keys(changes).some(p => /flags\.ak5e\.deployables/.test(p)) && faults < 1) { faults += 1; throw new Error("simulated finalization write failure"); }
    return rawUpdate(changes, options);
  };
  await mod.commitDeployable(source, { useId: "use-a9f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint })
    .catch(() => { /* finalization failure surfaces as a recoverable error, not silent data loss */ });
  assert.equal(faults, 1, "harness: the finalize fault must have exercised the record write path");
  source.update = rawUpdate;

  const logicalId = h.logicalIdFor(source, "stp01-standard", "flag-1");
  const afterFailure = h.docsWithLogicalId(logicalId);
  // durable discoverable recovery: retry with the same IDs completes the operation exactly once
  const retry = await mod.commitDeployable(source, { useId: "use-a9f", kind: "stp01-standard", key: "flag-1", action: "place", previewKey: prev?.fingerprint });
  assert.ok(retry, "AC9: retry after a finalization failure must resume, not strand");
  const docsNow = h.docsWithLogicalId(logicalId);
  assert.ok(docsNow.length <= Math.max(afterFailure.length, 2),
    `AC9: retry must not duplicate documents (found ${docsNow.length})`);
  assert.equal(docsNow.filter(d => d.documentName === "Token").length, 1, "AC9: partial-write retry leaves no orphan tokens — exactly one anchor");
  assert.ok(docsNow.filter(d => d.documentName === "Actor").length <= 1, "AC9: at most one technical actor for one logical identity");
  const rec = mod.getDeployable(source, "flag-1");
  assert.ok(rec, "AC9: the record is durably recoverable after the failed finalization + resume");
  assert.equal(rec.revision, 1, "AC9/§3.1: resumed stable-ID retry does not double-increment the revision");
});

test("wp01-ac09-locked-epoch-undo-blocked-later-unrelated-edits-kept", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("stp01-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "use-a9l", key: "flag-1", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);

  // later UNRELATED edits by the table on managed docs (rotation/name) must survive undo (§3.2)
  await anchorToken.update({ rotation: 45, name: "Windsong Banner" });
  const rec1 = mod.getDeployable(source, "flag-1");
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a9l-undo", kind: "stp01-standard", key: "flag-1", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, targetUseId: "use-a9l", expectedRevision: rec1.revision });
  const prev = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-1", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: rec1.revision });
  await mod.commitDeployable(source, { useId: "use-a9l-undo", kind: "stp01-standard", key: "flag-1", action: "undo", previewKey: prev?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "use-a9l-undo", kind: "stp01-standard", key: "flag-1", action: "undo", previewKey: prev?.fingerprint });
  assert.equal(anchorToken.rotation, 45, "AC9/§3.2: undo is source-attributed only — the unrelated later rotation edit is preserved");
  assert.equal(anchorToken.name, "Windsong Banner", "AC9: unrelated later name edit survives undo");

  // deploy a second anchor in the NEW epoch, then force a historical-epoch record and try to undo it
  h.setEpoch(h.currentEpoch() + 1); // simulate combat window advance (existing kernel semantics)
  await placeCycle(mod, h, source, { useId: "use-a9n", key: "flag-2", anchor: bearerToken, scene });
  const recStore = source.flags.ak5e.deployables;
  assert.ok(recStore?.records?.["flag-2"], "second deployable record exists");
  recStore.records["flag-2"].epoch = h.currentEpoch() - 1; // now belongs to the locked older window
  const rec2 = mod.getDeployable(source, "flag-2");
  h.as(h.users.player);
  h.seedUse(source, { useId: "use-a9n-undo", kind: "stp01-standard", key: "flag-2", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: rec2.anchorTokenUuid, targetUseId: "use-a9n", expectedRevision: rec2.revision });
  const prevN = await mod.previewDeployable(source, { kind: "stp01-standard", key: "flag-2", action: "undo",
    sceneUuid: scene.uuid, anchorTokenUuid: rec2.anchorTokenUuid, point: { x: 1000, y: 500 }, expectedRevision: rec2.revision });
  await assert.rejects(
    mod.commitDeployable(source, { useId: "use-a9n-undo", kind: "stp01-standard", key: "flag-2", action: "undo", previewKey: prevN?.fingerprint }),
    e => /epoch|lock|window|encounter/i.test(String(e?.message ?? "")),
    "AC9/§3.1: undoing a deployable record from a locked older encounter epoch is a visible conflict, never a blind restore");
  assert.ok(source.flags.ak5e.deployables.records["flag-2"], "locked-epoch handling never deletes the record (§3.1 receipts visible-not-deleted)");
});
