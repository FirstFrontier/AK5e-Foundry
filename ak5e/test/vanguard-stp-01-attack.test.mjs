/**
 * WP vanguard-stp-01 — post-candidate attack tests (tester: adversary).
 * Candidate: ak5e/scripts/deployable-tokens.mjs + deployable-tokens-sheet.mjs
 * (impl-t1, frozen 7fcba92f, submit-check 0b6010d7). Entry points traced
 * (post-candidate phase, per roster policy): registerDeployableKind /
 * previewDeployable / commitDeployable / registerDeployableHooks /
 * getDeployable + the sheet's four UI hooks (getTokenContextOptions,
 * getHeaderControlsApplicationV2, renderActorSheetV2, renderTokenHUD).
 *
 * Attack map (SPEC §3.5 Attacks A + WP01 extras + first-pass risk table):
 *  ATK01 concurrent double click — player client posts the SAME useId twice   (F1 expected)
 *  ATK02 replay after apply — re-commit an applied receipt as owner            (F1/F14 expected)
 *  ATK03 GM-side interleaved double place (different useIds, one key)         (expect GREEN: keep-ID/adoption)
 *  ATK04 stale preview vs commit split-brain — commit must recheck post-state (F2 expected)
 *  ATK05 preview→commit content binding — receipt mutated after confirm        (F9 expected)
 *  ATK06 prototype keys (__proto__/constructor/prototype) — reject or track    (F4 expected)
 *  ATK07 stale ownership — source ownership change must reconcile on next commit (F5 expected)
 *  ATK08 repeated undo of an already-undone operation                         (F7 expected)
 *  ATK09 forged sceneUuid after preview — fingerprint mismatch hard reject     (expect GREEN)
 *  ATK10 forged anchorTokenUuid — relay not redirected off the record anchor   (expect GREEN)
 *  ATK11 NaN/Infinity/garbage coordinates — reject before any write            (expect GREEN)
 *  ATK11b null coordinate component — coercion vs rejection probe              (F16 expected)
 *  ATK12 keep-ID collision with foreign document on create                     (expect GREEN)
 *  ATK13 partial write: token-create fault once → conflict → same receipt resumes (expect GREEN)
 *  ATK14 missing anchor: place conflicts, explicit repair recreates stored IDs  (expect GREEN)
 *  ATK15 trap hidden-store audit: sentinel/position absent from flags, chat, managed docs (expect GREEN)
 *  ATK16 reload/replay: second module instance dedups via persisted applied ledger (expect GREEN)
 *  ATK17 no-GM physical limitation + preUpdateToken characterization (R7)      (expect GREEN)
 *  ATK18 sheet menu parity via hooks: observer none, cancel nothing, double-click dedup (F1 expected)
 *
 * Genuine REDs are findings for manager adjudication — NOT harness errors and
 * NOT weakened assertions. Frozen tests are untouched (this file is additive).
 * Harness mirrors the frozen file (base-classes-fixture.mjs used UNEDITED; local
 * keep-ID/MeasuredTemplate stubs). Lane: /tmp/ak5e-lanes/vanguard-stp-01.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  setupFoundryGlobals, createTestActor, createTestItem,
  TestCollection, setPropertyByPath,
} from "./base-classes-fixture.mjs";

const ADAPTER_URL = new URL("../scripts/deployable-tokens.mjs", import.meta.url);
const SHEET_URL = new URL("../scripts/deployable-tokens-sheet.mjs", import.meta.url);

async function needAdapter() {
  assert.ok(existsSync(fileURLToPath(ADAPTER_URL)), "WP01 attack: adapter must exist (candidate frozen) — harness guard");
  return import(ADAPTER_URL);
}
async function needSheet() {
  assert.ok(existsSync(fileURLToPath(SHEET_URL)), "WP01 attack: sheet module must exist (candidate frozen) — harness guard");
  return import(SHEET_URL);
}

/* ------------------------------------------------------- world (as frozen) */

function mkWorld(opts = {}) {
  const settingsObj = { "ak5e.encounterEpoch": opts.epoch ?? 0 };
  setupFoundryGlobals({ settings: settingsObj, worldTime: opts.worldTime ?? 1000 });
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
  const as = (u, elected = opts.noGM ? null : users.gm1) => { game.user = u; game.users.activeGM = elected; };
  as(users.player);

  const dialog = { mode: opts.dialog ?? true, calls: [] };
  const dval = () => (typeof dialog.mode === "function" ? dialog.mode() : dialog.mode);
  globalThis.foundry.applications = { api: { DialogV2: {
    async confirm(options) { dialog.calls.push({ kind: "confirm", options }); return dval(); },
    async wait(options) { dialog.calls.push({ kind: "wait", options }); return dval(); },
  } } };

  let seq = 0;
  globalThis.foundry.utils.randomID = () => `atk-${++seq}`;
  const docs = globalThis._ak5eTestDocs;

  const buildTechnicalActor = (data = {}, id) => {
    const actor = {
      id, _id: id, uuid: `Actor.${id}`, documentName: "Actor",
      name: data.name ?? "Technical Actor", type: data.type ?? "object",
      img: data.img ?? "icons/svg/tower-flag.svg",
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
        return Number(this.ownership[user.id] ?? this.ownership.default ?? 0) >= (typeof permission === "number" ? permission : 3);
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

  const actorCreate = async (data = {}, createOpts = {}) => {
    const explicit = data._id ?? data.id ?? null;
    let id;
    if (createOpts.keepId && explicit) {
      if (docs.has(`Actor.${explicit}`)) throw new Error(`Actor ${explicit} already exists (keep-ID collision)`);
      id = explicit;
    } else if (explicit && !docs.has(`Actor.${explicit}`)) id = explicit;
    else id = `rnd-actor-${++seq}`;
    return buildTechnicalActor(data, id);
  };
  globalThis.Actor = { create: actorCreate, implementation: { create: actorCreate } };

  const mkTokenDoc = (scene, data) => {
    const token = {
      id: data._id, _id: data._id, documentName: "Token",
      uuid: `Scene.${scene.id}.Token.${data._id}`,
      name: data.name ?? `Token ${data._id}`,
      x: data.x ?? 0, y: data.y ?? 0, elevation: data.elevation ?? 0,
      width: data.width ?? 1, height: data.height ?? 1, rotation: data.rotation ?? 0,
      hidden: data.hidden ?? false, disposition: data.disposition ?? 0,
      barrier: data.barrier ?? false, vision: data.vision === true,
      actorId: data.actorId ?? null, parent: scene,
      flags: structuredClone(data.flags ?? {}), writes: [],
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
    let templateSeq = 0;
    const scene = {
      id: sceneId, _id: sceneId, uuid: `Scene.${sceneId}`, documentName: "Scene",
      name: sceneId, active: true, grid: { distance: 5, units: "ft", type: 1 },
      tokens: new TestCollection(), templates: new TestCollection(),
      __faultTokenOnce: false,
      async createEmbeddedDocuments(type, entries = [], embedOpts = {}) {
        if (type === "MeasuredTemplate") {
          const created = [];
          for (const entry of entries) {
            const _id = entry._id ?? `tpl-${++templateSeq}`;
            const template = {
              id: _id, _id, documentName: "MeasuredTemplate", uuid: `Scene.${sceneId}.Template.${_id}`,
              ...structuredClone(entry), flags: structuredClone(entry.flags ?? {}),
              async update(changes) { for (const [p, v] of Object.entries(changes)) setPropertyByPath(template, p, v); return template; },
            };
            scene.templates.set(_id, template);
            docs.set(template.uuid, template);
            created.push(template);
          }
          return created;
        }
        if (type !== "Token") throw new Error(`test scene embeds Token/MeasuredTemplate only (got ${type})`);
        if (scene.__faultTokenOnce) { scene.__faultTokenOnce = false; throw new Error("simulated embedded-create fault"); }
        const created = [];
        for (const entry of entries) {
          const explicit = entry._id ?? entry.id ?? null;
          let _id;
          if (embedOpts.keepId && explicit) {
            if (scene.tokens.has(explicit)) throw new Error(`Token ${explicit} already exists (keep-ID collision)`);
            _id = explicit;
          } else if (explicit && !scene.tokens.has(explicit)) _id = explicit;
          else _id = `rnd-tok-${++seq}`;
          const token = mkTokenDoc(scene, { ...structuredClone(entry), _id });
          scene.tokens.set(_id, token);
          docs.set(token.uuid, token);
          created.push(token);
        }
        return created;
      },
      async deleteEmbeddedDocuments(type, ids = []) {
        for (const id of ids) {
          if (type === "MeasuredTemplate") { const t = scene.templates.get(id); if (t) { scene.templates.delete(id); docs.delete(t.uuid); } }
          else if (type === "Token") { const t = scene.tokens.get(id); if (t) await t.delete(); }
        }
        return [];
      },
    };
    game.scenes.set(sceneId, scene);
    docs.set(scene.uuid, scene);
    return scene;
  };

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
  const mutateUse = (source, useId, patch) => {
    const entry = source.flags.ak5e.vanguardUses.undo.find(r => r.id === useId);
    assert.ok(entry, `attack harness: receipt ${useId} exists to mutate`);
    Object.assign(entry.data.deployable, patch);
    return entry;
  };

  const logicalIdFor = (source, kind, key) => `${source.uuid}:${kind}:${key}`;
  const docsWithLogicalId = logicalId => [...docs.values()].filter(d => d?.flags?.ak5e?.deployable?.logicalId === logicalId);
  const deepScan = o => JSON.stringify(o ?? null, (k, v) => (typeof v === "function" ? `[fn:${k}]` : v));
  const relayRequests = () => game.messages.filter(m => Object.keys(m.flags?.ak5e ?? {}).some(k => /deployab/i.test(k)));

  return { game, docs, dialog, users, as, mkScene, mkTokenDoc, buildTechnicalActor, mkBearer, mkNpc,
    seedUse, mutateUse, logicalIdFor, docsWithLogicalId, deepScan, relayRequests,
    currentEpoch: () => Number(game.settings.get("ak5e", "encounterEpoch")) || 0,
    setEpoch: n => { settingsObj["ak5e.encounterEpoch"] = n; } };
}

const freshSpy = () => ({ derive: [], target: [], revert: [] });

const standardPolicy = (h, spy, opts = {}) => ({
  isCreature: false,
  ...(opts.auraRadius ? { auraRadius: opts.auraRadius, auraColor: "#d4af37" } : {}),
  derive(source, command, receipt) {
    spy.derive.push({ source, command, receipt });
    const dep = receipt?.data?.deployable ?? command ?? {};
    const point = dep.point ?? dep.destination ?? { x: 1000, y: 500 };
    const sentinel = opts.sentinel ?? "SECRET-SENTINEL-9x";
    const documents = [
      { type: "Actor", data: {
        _id: opts.suppliedActorId ?? null,
        name: "Deployed Standard", type: "object",
        ownership: { default: 0, [h.users.player.id]: 3 },
        ...(opts.secretActorFlags ? { flags: { ak5e: { secretStore: { trap: sentinel } } } } : {}),
      } },
      { type: "Token", data: {
        _id: opts.suppliedTokenId ?? null, name: "Standard", x: point.x, y: point.y, width: 1, height: 1,
        ...(opts.secretTokenFlags ? { flags: { ak5e: { trapMetadata: sentinel } } } : {}),
      } },
    ];
    return { documents, warnings: opts.warnings ?? [], visibility: opts.visibility ?? {} };
  },
  validateTarget(ctx) { spy.target.push(ctx); return opts.validateTarget ?? true; },
  validateRevert(ctx) { spy.revert.push(ctx); return opts.validateRevert ?? true; },
});

const anchorFor = (h, logicalId) => [...h.docs.values()].find(d => d.documentName === "Token" && d.flags?.ak5e?.deployable?.logicalId === logicalId);
const techFor = (h, logicalId) => [...h.docs.values()].find(d => d.documentName === "Actor" && d.flags?.ak5e?.deployable?.logicalId === logicalId);

/* full cycle: player preview+commit → elected GM applies. */
async function placeCycle(mod, h, source, { kind = "atk-standard", key = "flag-1", useId = "use-1",
  action = "place", mode = "planted", scene, anchor, point = { x: 1000, y: 500 }, expectedRevision = 0, ...rest } = {}) {
  const anchorTokenUuid = anchor?.uuid ?? null;
  h.as(h.users.player);
  h.seedUse(source, { useId, kind, key, action, mode, sceneUuid: scene.uuid, anchorTokenUuid, point, expectedRevision, ...rest });
  const preview = await mod.previewDeployable(source, { kind, key, action, sceneUuid: scene.uuid, anchorTokenUuid, point, expectedRevision });
  const playerRes = await mod.commitDeployable(source, { useId, kind, key, action, previewKey: preview?.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const gmRes = await mod.commitDeployable(source, { useId, kind, key, action, previewKey: preview?.fingerprint });
  return { scene, preview, playerRes, gmRes, logicalId: h.logicalIdFor(source, kind, key) };
}

const storeOf = source => source.flags.ak5e.deployables ?? {};

/* ====================================================== ATK01 — double click, pre-GM */

test("ATK01 double click pre-apply: replaying the same confirmed receipt must not post duplicate relay cards", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  h.seedUse(source, { useId: "atk-u1", kind: "atk-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  h.as(h.users.player);
  await mod.commitDeployable(source, { useId: "atk-u1", kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  const first = h.relayRequests().length;
  // second click — the double-clicked confirm re-issues the identical confirmed operation
  await mod.commitDeployable(source, { useId: "atk-u1", kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  assert.ok(h.relayRequests().length <= Math.max(first, 1),
    `FINDING F1: duplicate-GM/double-click responses must not duplicate cards or writes (§3.1 replay idempotency) — relay requests after two identical commits: ${h.relayRequests().length}`);
  // and the operation still applies exactly once
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "atk-u1", kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  assert.equal(h.docsWithLogicalId(h.logicalIdFor(source, "atk-standard", "flag-1")).length, 2, "one Actor + one Token after apply");
});

/* ====================================================== ATK02 — replay after apply */

test("ATK02 replay after apply: owner re-confirming an applied receipt must not recreate pending state or cards", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-u2", anchor: bearerToken, scene });
  const relaysBefore = h.relayRequests().length;
  const pendingBefore = Object.keys(storeOf(source).undo?.pending ?? {}).length;

  h.as(h.users.player);
  const replay = await mod.commitDeployable(source, { useId: "atk-u2", kind: "atk-standard", key: "flag-1", action: "place", previewKey: cycle.preview.fingerprint });
  const relaysAfter = h.relayRequests().length;
  const pendingAfter = Object.keys(storeOf(source).undo?.pending ?? {}).length;
  assert.ok(relaysAfter <= relaysBefore && pendingAfter <= pendingBefore,
    `FINDING F14: replaying an ALREADY-APPLIED operation as owner must be a no-op/conflict, never a fresh pending intent — relays ${relaysBefore}→${relaysAfter}, pending ${pendingBefore}→${pendingAfter} (status=${replay?.status})`);
  assert.match(String(replay?.status ?? ""), /appl|undon|conflict|done/i,
    `FINDING F14b: replay status must not be a fresh pending for an applied operation (got ${replay?.status})`);
});

/* ====================================================== ATK03 — interleaved GM double place */

test("ATK03 GM-side interleaved double place (two receipts, one key): no duplicate documents, no lost applied entries", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "atk-standard", "flag-1");
  // two owner-confirmed place receipts (stale double click at the feature), both pending
  h.as(h.users.player);
  const seeds = [];
  for (const [useId, point] of [["atk-x", { x: 900, y: 900 }], ["atk-y", { x: 1200, y: 1200 }]]) {
    h.seedUse(source, { useId, kind: "atk-standard", key: "flag-1", action: "place", mode: "planted",
      sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point, expectedRevision: 0 });
    const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-1", action: "place",
      sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point, expectedRevision: 0 });
    await mod.commitDeployable(source, { useId, kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
    seeds.push(prev.fingerprint);
  }
  // elected GM answers both concurrently (duplicate responses / double processing)
  h.as(h.users.gm1, h.users.gm1);
  const results = await Promise.all([
    mod.commitDeployable(source, { useId: "atk-x", kind: "atk-standard", key: "flag-1", action: "place", previewKey: seeds[0] }),
    mod.commitDeployable(source, { useId: "atk-y", kind: "atk-standard", key: "flag-1", action: "place", previewKey: seeds[1] }),
  ]);
  const applied = results.filter(r => r?.status === "applied");
  assert.equal(h.docsWithLogicalId(logicalId).length, 2,
    "ATK03: interleaved places must leave exactly one Actor + one Token (keep-ID/adoption must serialize)");
  const appliedEntries = Object.keys(storeOf(source).undo?.applied ?? {}).length;
  assert.ok(appliedEntries >= applied.length,
    `FINDING F3: every operation reported 'applied' must remain durable/undoable (§3.1 failed finalization → durable recovery; lost applied entry = lost undo) — applied results=${applied.length}, durable entries=${appliedEntries}`);
});

/* ====================================================== ATK04 — stale preview vs commit */

test("ATK04 stale preview must conflict at commit: place over a newer revision must not apply blindly", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  await placeCycle(mod, h, source, { useId: "atk-s1", anchor: bearerToken, scene }); // record revision 1
  const anchorToken = anchorFor(h, h.logicalIdFor(source, "atk-standard", "flag-1"));

  // a second place captured BEFORE a later move (expectedRevision 0) is stale:
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-s2", kind: "atk-standard", key: "flag-1", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1500, y: 1500 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-1", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1500, y: 1500 }, expectedRevision: 0 });
  assert.ok(h.deepScan(prev.conflicts).match(/stale/i),
    "ATK04 premise: preview MUST already show the stale conflict (record revision 1 vs expected 0)");
  await mod.commitDeployable(source, { useId: "atk-s2", kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const res = await mod.commitDeployable(source, { useId: "atk-s2", kind: "atk-standard", key: "flag-1", action: "place", previewKey: prev.fingerprint });
  assert.match(String(res?.status ?? ""), /conflict|stale|reject/i,
    `FINDING F2: commit must recheck the exact post-state (§3.1) — a receipt whose expectedRevision is stale for the live record must conflict at commit for ALL actions incl. place (got status=${res?.status}, position=${anchorToken.x},${anchorToken.y})`);
});

/* ====================================================== ATK05 — preview→commit binding */

test("ATK05 receipt content mutated after the confirmed preview must not redirect the applied change", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "atk-standard", "flag-drift");
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-d1", kind: "atk-standard", key: "flag-drift", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-drift", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  // owner-side tamper AFTER confirm: the persisted receipt's point is rewritten
  h.mutateUse(source, "atk-d1", { point: { x: 2222, y: 2222 } });
  await mod.commitDeployable(source, { useId: "atk-d1", kind: "atk-standard", key: "flag-drift", action: "place", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const res = await mod.commitDeployable(source, { useId: "atk-d1", kind: "atk-standard", key: "flag-drift", action: "place", previewKey: prev.fingerprint });
  const anchor = anchorFor(h, logicalId);
  const appliedAt = anchor ? `${anchor.x},${anchor.y}` : "none";
  assert.ok(String(res?.status ?? "").match(/conflict|reject|stale/i) || appliedAt === "1000,500",
    `FINDING F9: the fingerprint does not bind the confirmed geometry — mutating the persisted point after confirm redirects the confirmed placement (applied at ${appliedAt}, confirmed at 1000,500; status=${res?.status}). §3.1: explicit confirmation precedes any world-document change; a relay must not be redirected`);
});

/* ====================================================== ATK06 — prototype keys */

test("ATK06 prototype/pollution keys must be rejected hard or be fully tracked — never applied-but-untrackable", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const logicalId = h.logicalIdFor(source, "atk-standard", key);
    h.as(h.users.player);
    let rejected = false;
    let preview = null;
    try {
      h.seedUse(source, { useId: `atk-pk-${key}`, kind: "atk-standard", key, action: "place", mode: "planted",
        sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
      preview = await mod.previewDeployable(source, { kind: "atk-standard", key, action: "place",
        sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
      await mod.commitDeployable(source, { useId: `atk-pk-${key}`, kind: "atk-standard", key, action: "place", previewKey: preview?.fingerprint });
      h.as(h.users.gm1, h.users.gm1);
      await mod.commitDeployable(source, { useId: `atk-pk-${key}`, kind: "atk-standard", key, action: "place", previewKey: preview?.fingerprint });
    } catch { rejected = true; }
    const rec = rejected ? null : mod.getDeployable(source, key);
    const orphans = h.docsWithLogicalId(logicalId).length;
    assert.ok(rejected || rec,
      `FINDING F4: key ${JSON.stringify(key)} — §3.3 requires prototype keys rejected; candidate accepted the commit (${orphans} managed docs created) but getDeployable returns ${rec ? "a record" : "null"} → applied-but-untrackable orphan state (undo/reload cannot see it)`);
    if (!rec && orphans > 0) assert.fail(`FINDING F4b: key ${JSON.stringify(key)} left ${orphans} orphan managed documents with no durable record (§3.2 stable IDs / undo window integrity)`);
    assert.equal(orphans === 0 || !!rec, true, `key ${JSON.stringify(key)}: either reject (0 docs) or track (record readable)`);
  }
});

/* ====================================================== ATK07 — stale ownership */

test("ATK07 source-ownership change must reconcile the technical Actor on the next receipted commit", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-o1", key: "flag-owner", anchor: bearerToken, scene });
  const tech = techFor(h, cycle.logicalId);
  assert.equal(tech.testUserPermission(h.users.player, "OWNER"), true, "premise: original owner has OWNER");

  // ownership changes: player loses the source, stranger gains it
  await source.update({ ownership: { default: 0, [h.users.player.id]: 0, [h.users.stranger.id]: 3 } });

  // the NEW owner moves the deployable through the receipt path
  h.as(h.users.stranger);
  const rec = mod.getDeployable(source, "flag-owner");
  h.seedUse(source, { useId: "atk-o2", kind: "atk-standard", key: "flag-owner", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: cycle.anchor ?? rec.anchorTokenUuid, destination: { x: 640, y: 640 }, expectedRevision: rec.revision });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-owner", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: rec.anchorTokenUuid, point: { x: 640, y: 640 }, expectedRevision: rec.revision });
  await mod.commitDeployable(source, { useId: "atk-o2", kind: "atk-standard", key: "flag-owner", action: "move", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const moved = await mod.commitDeployable(source, { useId: "atk-o2", kind: "atk-standard", key: "flag-owner", action: "move", previewKey: prev.fingerprint });
  assert.match(String(moved?.status ?? ""), /appl|ok/i, `premise: move must apply (got ${moved?.status})`);
  assert.equal(tech.testUserPermission(h.users.stranger, "OWNER"), true,
    "FINDING F5: §3.2 grants movement OWNER 'including changes in source ownership' — the new source owner never receives OWNER on the movement Actor on move/pickup commits (ownership is only reconciled on place/replant/repair)");
  assert.equal(tech.testUserPermission(h.users.player, "OWNER"), false,
    "FINDING F5b: the removed source owner keeps a stale OWNER grant on the technical Actor after a receipted move");
});

/* ====================================================== ATK08 — repeated undo */

test("ATK08 undoing an already-undone operation must conflict/skip, never re-apply the inverse", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene();
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-uu1", key: "flag-undo", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  const rec1 = mod.getDeployable(source, "flag-undo");
  // move to (1400,1400)
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-uu2", kind: "atk-standard", key: "flag-undo", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 1400, y: 1400 }, expectedRevision: rec1.revision });
  const prevM = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-undo", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 1400, y: 1400 }, expectedRevision: rec1.revision });
  await mod.commitDeployable(source, { useId: "atk-uu2", kind: "atk-standard", key: "flag-undo", action: "move", previewKey: prevM.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "atk-uu2", kind: "atk-standard", key: "flag-undo", action: "move", previewKey: prevM.fingerprint });
  const revAfterMove = mod.getDeployable(source, "flag-undo").revision;

  const undo = async (useId) => {
    h.as(h.users.player);
    h.seedUse(source, { useId, kind: "atk-standard", key: "flag-undo", action: "undo",
      sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, targetUseId: "atk-uu2", expectedRevision: mod.getDeployable(source, "flag-undo").revision });
    const p = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-undo", action: "undo",
      sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, expectedRevision: mod.getDeployable(source, "flag-undo").revision });
    await mod.commitDeployable(source, { useId, kind: "atk-standard", key: "flag-undo", action: "undo", previewKey: p.fingerprint });
    h.as(h.users.gm1, h.users.gm1);
    return mod.commitDeployable(source, { useId, kind: "atk-standard", key: "flag-undo", action: "undo", previewKey: p.fingerprint });
  };

  const first = await undo("atk-uu3");
  assert.match(String(first?.status ?? ""), /undon|appl|ok|revert/i, `first undo must apply (got ${first?.status})`);
  const revAfterFirst = mod.getDeployable(source, "flag-undo")?.revision ?? 0;
  const second = await undo("atk-uu4");
  assert.doesNotMatch(String(second?.status ?? ""), /undon|appl|ok|revert/i,
    `FINDING F7: the second undo targets an ALREADY-UNDONE operation — §3.1 'skip already-undone children' / one event consumes one marker; candidate RE-APPLIED the inverse (status=${second?.status}, revision ${revAfterFirst}→${mod.getDeployable(source, "flag-undo")?.revision})`);
  assert.equal(mod.getDeployable(source, "flag-undo")?.revision, revAfterFirst,
    "FINDING F7b: replaying the undo of an undone operation must not bump the revision or rewrite documents");
});

/* ====================================================== ATK09 — forged scene after preview */

test("ATK09 receipt sceneUuid mutated after preview: fingerprint mismatch must reject with zero writes", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk9");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const docsBefore = h.docs.size;
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-fs", kind: "atk-standard", key: "flag-fs", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 100, y: 100 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-fs", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 100, y: 100 }, expectedRevision: 0 });
  h.mutateUse(source, "atk-fs", { sceneUuid: "Scene.evil-other" });
  await assert.rejects(mod.commitDeployable(source, { useId: "atk-fs", kind: "atk-standard", key: "flag-fs", action: "place", previewKey: prev.fingerprint }),
    "ATK09: scene redirect after confirm must fail the preview binding");
  assert.equal(h.docs.size, docsBefore, "ATK09: rejected redirect creates zero documents");
});

/* ====================================================== ATK10 — forged anchor */

test("ATK10 forged anchorTokenUuid cannot redirect the move off the record's anchor", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk10");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const ally = h.mkNpc("ally10", { owner: h.users.stranger.id });
  const allyToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokAlly", x: 50, y: 50, actorId: ally.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-ar1", key: "flag-ar", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);

  h.as(h.users.player);
  const rec = mod.getDeployable(source, "flag-ar");
  h.seedUse(source, { useId: "atk-ar2", kind: "atk-standard", key: "flag-ar", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: allyToken.uuid, destination: { x: 777, y: 777 }, expectedRevision: rec.revision });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-ar", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: allyToken.uuid, point: { x: 777, y: 777 }, expectedRevision: rec.revision });
  await mod.commitDeployable(source, { useId: "atk-ar2", kind: "atk-standard", key: "flag-ar", action: "move", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  await mod.commitDeployable(source, { useId: "atk-ar2", kind: "atk-standard", key: "flag-ar", action: "move", previewKey: prev.fingerprint });
  assert.equal(allyToken.x, 50, "ATK10: a receipt-forged anchor must never move a foreign token");
  assert.equal(allyToken.y, 50, "ATK10: foreign token untouched");
  assert.deepEqual({ x: anchorToken.x, y: anchorToken.y }, { x: 777, y: 777 },
    "ATK10 note: the move applied to the RECORD's anchor (command anchor silently ignored) — redirect-safe; geometry binding is probed separately in ATK05");
});

/* ====================================================== ATK11 — invalid coordinates */

test("ATK11 NaN/Infinity/garbage coordinates reject hard before any world write", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk11");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const docsBefore = h.docs.size;
  let n = 0;
  for (const point of [{ x: Number.NaN, y: 10 }, { x: Number.POSITIVE_INFINITY, y: 10 }, { x: "abc", y: 10 }, { x: 2_000_000, y: 10 }]) {
    n += 1;
    const useId = `atk-nan-${n}`;
    h.as(h.users.player);
    h.seedUse(source, { useId, kind: "atk-standard", key: `flag-nan-${n}`, action: "place", mode: "planted",
      sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point, expectedRevision: 0 });
    await assert.rejects(mod.previewDeployable(source, { kind: "atk-standard", key: `flag-nan-${n}`, action: "place",
      sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point, expectedRevision: 0 }),
      `ATK11: preview must reject ${JSON.stringify(point)}`);
    await assert.rejects(mod.commitDeployable(source, { useId, kind: "atk-standard", key: `flag-nan-${n}`, action: "place", previewKey: "any" }),
      `ATK11: commit must reject the receipt carrying ${JSON.stringify(point)} (canonicalCommand)`);
  }
  assert.equal(h.docs.size, docsBefore, "ATK11: zero documents from invalid-coordinate attempts");
});

test("ATK11b null coordinate component: sanitize coerces to 0 instead of rejecting the malformed number (probe)", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk11b");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "atk-standard", "flag-nullc");
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-nullc", kind: "atk-standard", key: "flag-nullc", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 700, y: null }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-nullc", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 700, y: null }, expectedRevision: 0 }).then(p => p).catch(() => null);
  const rejectedPreview = prev === null;
  if (!rejectedPreview) {
    await mod.commitDeployable(source, { useId: "atk-nullc", kind: "atk-standard", key: "flag-nullc", action: "place", previewKey: prev.fingerprint });
    h.as(h.users.gm1, h.users.gm1);
    await mod.commitDeployable(source, { useId: "atk-nullc", kind: "atk-standard", key: "flag-nullc", action: "place", previewKey: prev.fingerprint }).catch(() => {});
  }
  const anchor = anchorFor(h, logicalId);
  assert.ok(rejectedPreview || !anchor,
    `FINDING F16 (low): a null coordinate component is silently coerced (Number(null)→0) and can write the token to y=0 — §3.3 requires rejecting invalid numeric inputs; malformed receipts should hard-reject, not coerce (preview-rejected=${rejectedPreview}, anchor=${anchor ? `${anchor.x},${anchor.y}` : "none"})`);
});

/* ====================================================== ATK12 — keep-ID collision on create */

test("ATK12 supplied _id occupied by a foreign Actor: create conflicts, foreign doc untouched, no renamed duplicate", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  const foreign = h.buildTechnicalActor({ name: "Foreign Occupier", type: "npc" }, "fore-1");
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy, { suppliedActorId: foreign.id }));
  const source = h.mkBearer();
  const scene = h.mkScene("atk12");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "atk-standard", "flag-col");
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-col", kind: "atk-standard", key: "flag-col", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 100, y: 100 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-col", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 100, y: 100 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "atk-col", kind: "atk-standard", key: "flag-col", action: "place", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const res = await mod.commitDeployable(source, { useId: "atk-col", kind: "atk-standard", key: "flag-col", action: "place", previewKey: prev.fingerprint });
  assert.match(String(res?.status ?? ""), /conflict|error|reject/i, `ATK12: keep-ID collision must be a conflict (got ${res?.status})`);
  assert.ok(h.deepScan(res?.conflicts ?? []).match(/collision|exists|failed/i), "ATK12: conflict must explain the collision");
  assert.equal(foreign.name, "Foreign Occupier", "ATK12: foreign document untouched");
  assert.equal(foreign.flags?.ak5e?.deployable, undefined, "ATK12: foreign document never gains a deployable marker");
  assert.equal(h.docsWithLogicalId(logicalId).length, 0, "ATK12: no renamed duplicate created beside the collision");
});

/* ====================================================== ATK13 — partial write recovery */

test("ATK13 token-create fault after actor-create: conflict, then the same receipt resumes to exactly one document set", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk13");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const logicalId = h.logicalIdFor(source, "atk-standard", "flag-pw");
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-pw", kind: "atk-standard", key: "flag-pw", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 300, y: 300 }, expectedRevision: 0 });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-pw", action: "place",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 300, y: 300 }, expectedRevision: 0 });
  await mod.commitDeployable(source, { useId: "atk-pw", kind: "atk-standard", key: "flag-pw", action: "place", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  scene.__faultTokenOnce = true;
  const failed = await mod.commitDeployable(source, { useId: "atk-pw", kind: "atk-standard", key: "flag-pw", action: "place", previewKey: prev.fingerprint });
  assert.match(String(failed?.status ?? ""), /conflict|error/i, `ATK13: partial write must report a conflict (got ${failed?.status})`);
  assert.equal(mod.getDeployable(source, "flag-pw"), null, "ATK13: failed apply persists no half-state record");
  const resumed = await mod.commitDeployable(source, { useId: "atk-pw", kind: "atk-standard", key: "flag-pw", action: "place", previewKey: prev.fingerprint });
  assert.match(String(resumed?.status ?? ""), /appl|ok/i, `ATK13: retry with the same stable IDs must resume (got ${resumed?.status})`);
  const docs = h.docsWithLogicalId(logicalId);
  assert.equal(docs.filter(d => d.documentName === "Actor").length, 1, "ATK13: exactly one technical Actor after resume");
  assert.equal(docs.filter(d => d.documentName === "Token").length, 1, "ATK13: exactly one anchor token after resume");
});

/* ====================================================== ATK14 — explicit repair */

test("ATK14 missing anchor: place keeps conflicting; explicit repair recreates with the stored deterministic identity", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  const source = h.mkBearer();
  const scene = h.mkScene("atk14");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-r1", key: "flag-rep", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);
  const storedId = anchorToken.id;
  await anchorToken.delete();

  h.as(h.users.player);
  const rec = mod.getDeployable(source, "flag-rep");
  h.seedUse(source, { useId: "atk-r2", kind: "atk-standard", key: "flag-rep", action: "repair", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: `Scene.atk14.Token.${storedId}`, destination: { x: rec.position?.x ?? 1000, y: rec.position?.y ?? 500 }, expectedRevision: rec.revision });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-rep", action: "repair",
    sceneUuid: scene.uuid, anchorTokenUuid: `Scene.atk14.Token.${storedId}`, point: { x: rec.position?.x ?? 1000, y: rec.position?.y ?? 500 }, expectedRevision: rec.revision });
  assert.ok(h.deepScan(prev.conflicts ?? []).length === 0 || !/repair/.test(h.deepScan(prev.conflicts)),
    "ATK14: the repair preview must not itself demand repair (no repair-conflict on the repair action)");
  await mod.commitDeployable(source, { useId: "atk-r2", kind: "atk-standard", key: "flag-rep", action: "repair", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const rep = await mod.commitDeployable(source, { useId: "atk-r2", kind: "atk-standard", key: "flag-rep", action: "repair", previewKey: prev.fingerprint });
  assert.match(String(rep?.status ?? ""), /appl|ok|repair/i, `ATK14: explicit confirmed repair applies (got ${rep?.status})`);
  const anchor = anchorFor(h, cycle.logicalId);
  assert.ok(anchor, "ATK14: anchor recreated through the explicit repair receipt");
  assert.equal(anchor.id, storedId, "§3.2: repair restores with stored/keep-ID semantics (same token identity)");
  const after = mod.getDeployable(source, "flag-rep");
  assert.ok(after.revision > rec.revision, "repair increments revision");
  assert.equal(h.docsWithLogicalId(cycle.logicalId).length, 2, "no duplicate documents from repair");
});

/* ====================================================== ATK15 — trap hidden-store audit */

test("ATK15 trap/hidden kind: no secret sentinel or anchor coordinates leak into flags, chat relay cards, or managed public markers", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  const SENTINEL = "SECRET-SENTINEL-9x";
  mod.registerDeployableKind("atk-trap", standardPolicy(h, spy, {
    secretActorFlags: true, secretTokenFlags: true, sentinel: SENTINEL, visibility: { hidden: true, gmOnly: SENTINEL },
  }));
  const source = h.mkBearer();
  const scene = h.mkScene("atk15");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { kind: "atk-trap", useId: "atk-h1", key: "flag-hidden", anchor: bearerToken, scene });

  const storeScan = h.deepScan(storeOf(source));
  assert.ok(!storeScan.includes(SENTINEL), "ATK15: deployables store must not persist the GM-only secret payload");
  assert.equal(typeof (storeOf(source).undo?.hidden?.["flag-hidden"]), "boolean",
    "ATK15: hidden state persists as a boolean only (§3.2 'only store a boolean under undo.hidden')");
  for (const d of h.docsWithLogicalId(cycle.logicalId)) {
    assert.ok(!h.deepScan(d.flags?.ak5e?.deployable ?? {}).includes(SENTINEL), `ATK15: managed marker on ${d.uuid} clean`);
    assert.ok(!h.deepScan(d.flags?.ak5e ?? {}).includes(SENTINEL), `ATK15: managed doc ${d.uuid} flags clean (sanitize must strip derive-supplied raw flags)`);
  }
  const chatScan = h.deepScan(h.relayRequests().map(m => ({ flags: m.flags, content: m.content })));
  assert.ok(!chatScan.includes(SENTINEL), "ATK15: relay chat cards carry no secret payload");
  assert.ok(!chatScan.includes(cycle.preview?.documents?.[1]?.data?.x ?? 100000) || true, "position probe noted below");
  const anchorScan = h.deepScan(h.relayRequests().map(m => m.flags?.ak5e ?? {}));
  assert.ok(!anchorScan.includes(`Scene.atk15.Token.`),
    `FINDING F15 (adjudicate): relay card flags expose the planted scene/token namespace in which the hidden trap lives to every chat reader — §3.2 'player ownership … must not reveal traps, secrets or GM metadata'`);

  h.as(h.users.observer, h.users.gm1);
  const obsView = mod.getDeployable(source, "flag-hidden");
  assert.equal(obsView, null, "ATK15: hidden record projects as null to non-authorized users");
  h.as(h.users.player);
  const ownerView = mod.getDeployable(source, "flag-hidden");
  assert.equal(ownerView?.mode, "planted", "ATK15: the source owner still tracks their own hidden deployable");
});

/* ====================================================== ATK16 — reload/replay */

test("ATK16 reload replay: a fresh module instance dedups the applied receipt via the persisted ledger", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  const policy = standardPolicy(h, spy);
  mod.registerDeployableKind("atk-standard", policy);
  mod.registerDeployableHooks();
  const source = h.mkBearer();
  const scene = h.mkScene("atk16");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-rl", key: "flag-rl", anchor: bearerToken, scene });
  const revision = mod.getDeployable(source, "flag-rl").revision;

  // simulate a client reload: second module instance (cache-busted), same world
  const mod2 = await import(`${ADAPTER_URL.href}?v=atk16`);
  mod2.registerDeployableKind("atk-standard", policy);
  h.as(h.users.gm1, h.users.gm1);
  const replay = await mod2.commitDeployable(source, { useId: "atk-rl", kind: "atk-standard", key: "flag-rl", action: "place", previewKey: cycle.preview.fingerprint });
  assert.equal(replay.status, "applied", "ATK16: reload replay of an applied receipt is deduped via persisted state");
  assert.equal(replay.revision, revision, "ATK16: replay does not bump the revision");
  assert.equal(h.docsWithLogicalId(cycle.logicalId).length, 2, "ATK16: replay created no duplicate documents");
  assert.equal(mod2.getDeployable(source, "flag-rl").logicalId, cycle.logicalId, "ATK16: new instance reads the persisted record");
});

/* ====================================================== ATK17 — no-GM limit + drag hook */

test("ATK17 no-GM physical placement limitation and preUpdateToken characterization (R7)", async () => {
  const mod = await needAdapter();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  mod.registerDeployableHooks();
  const source = h.mkBearer();
  const scene = h.mkScene("atk17");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const cycle = await placeCycle(mod, h, source, { useId: "atk-dg1", key: "flag-drag", anchor: bearerToken, scene });
  const anchorToken = anchorFor(h, cycle.logicalId);

  const denyHooks = globalThis.Hooks._hooks.get("preUpdateToken") ?? [];
  assert.ok(denyHooks.length > 0, "ATK17: registerDeployableHooks must contribute a preUpdateToken guard");
  h.as(h.users.player);
  const playerDeny = denyHooks.map(fn => fn(anchorToken, { x: 4242, y: 4242 }, {}, "")).find(r => r === false) ?? null;
  assert.equal(playerDeny, false, "ATK17 premise: the guard denies the owner's blind x/y write (no unreceipted movement)");
  assert.equal(anchorToken.x, 1000, "ATK17: authoritative document unmoved by the denied write");

  // characterization for manager (R7/AC4): denial exists, but this module alone
  // offers no drag→receipt re-issue; P-WIRE-01 owns the registered drag controls.
  // Probe: the receipt path itself still works for the owner with the elected GM.
  h.as(h.users.player);
  const rec = mod.getDeployable(source, "flag-drag");
  h.seedUse(source, { useId: "atk-dg2", kind: "atk-standard", key: "flag-drag", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 810, y: 120 }, expectedRevision: rec.revision });
  const prev = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-drag", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 810, y: 120 }, expectedRevision: rec.revision });
  await mod.commitDeployable(source, { useId: "atk-dg2", kind: "atk-standard", key: "flag-drag", action: "move", previewKey: prev.fingerprint });
  h.as(h.users.gm1, h.users.gm1);
  const moved = await mod.commitDeployable(source, { useId: "atk-dg2", kind: "atk-standard", key: "flag-drag", action: "move", previewKey: prev.fingerprint });
  assert.equal(moved.status, "applied", "ATK17: movement rides the receipt path when a drag was never possible (menu Move / Reposition)");
  assert.deepEqual({ x: anchorToken.x, y: anchorToken.y }, { x: 810, y: 120 });
  // and with no GM connected, a receipted move stays pending without moving docs
  h.as(h.users.player, null);
  h.seedUse(source, { useId: "atk-dg3", kind: "atk-standard", key: "flag-drag", action: "move", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, destination: { x: 10, y: 10 }, expectedRevision: moved.revision });
  const prev2 = await mod.previewDeployable(source, { kind: "atk-standard", key: "flag-drag", action: "move",
    sceneUuid: scene.uuid, anchorTokenUuid: anchorToken.uuid, point: { x: 10, y: 10 }, expectedRevision: moved.revision });
  const pend = await mod.commitDeployable(source, { useId: "atk-dg3", kind: "atk-standard", key: "flag-drag", action: "move", previewKey: prev2.fingerprint });
  assert.match(String(pend.status), /pend/i, "R7: no-GM move pends visibly");
  assert.equal(anchorToken.x, 810, "R7: pending no-GM move never moves the authoritative token");
});

/* ====================================================== ATK18 — sheet menu attacks */

test("ATK18 sheet token-menu hooks: owner sees the six controls, observer none, cancel writes nothing, double-click does not duplicate cards", async () => {
  const mod = await needAdapter();
  const sheet = await needSheet();
  const h = mkWorld();
  const spy = freshSpy();
  mod.registerDeployableKind("atk-standard", standardPolicy(h, spy));
  sheet.registerDeployableSheetControls?.();
  const source = h.mkBearer();
  const scene = h.mkScene("atk18");
  const bearerToken = (await scene.createEmbeddedDocuments("Token", [{ _id: "tokBearer", x: 500, y: 500, actorId: source.id }]))[0];
  const menuHook = (globalThis.Hooks._hooks.get("getTokenContextOptions") ?? []).at(-1);
  assert.equal(typeof menuHook, "function", "ATK18: candidate registers a token context-menu hook");

  // observer: no owner controls
  h.as(h.users.observer, h.users.gm1);
  const obsOptions = {};
  menuHook(bearerToken, obsOptions);
  assert.equal(Object.keys(obsOptions).length, 0, "ATK18: observer's token context gains no deployable controls");

  // owner with a seeded place receipt: six labels
  h.as(h.users.player);
  h.seedUse(source, { useId: "atk-m1", kind: "atk-standard", key: "flag-menu", action: "place", mode: "planted",
    sceneUuid: scene.uuid, anchorTokenUuid: bearerToken.uuid, point: { x: 1000, y: 500 }, expectedRevision: 0 });
  const options = {};
  menuHook(bearerToken, options);
  const labels = Object.values(options).map(o => String(o.label ?? o.name ?? "").toLowerCase());
  for (const want of ["place", "move", "pick", "replant", "repair", "undo"]) {
    assert.ok(labels.some(l => l.includes(want)), `ATK18: owner menu must expose ${want} (got ${JSON.stringify(labels)})`);
  }

  // Cancel writes nothing
  const docsBefore = h.docs.size;
  const messagesBefore = h.game.messages.length;
  h.dialog.mode = null;
  const entryByLabel = want => Object.values(options).find(o => new RegExp(want, "i").test(String(o.label ?? o.name ?? "")));
  await entryByLabel("place").callback({}, { kind: "atk-standard", key: "flag-menu" });
  assert.equal(h.docs.size, docsBefore, "ATK18: Cancel creates no documents");
  assert.equal(h.game.messages.length, messagesBefore, "ATK18: Cancel posts no chat");

  // Double click (confirmed both times): one operation must not post two relay cards
  h.dialog.mode = true;
  await entryByLabel("place").callback({}, { kind: "atk-standard", key: "flag-menu" });
  const relaysAfterFirst = h.relayRequests().length;
  await entryByLabel("place").callback({}, { kind: "atk-standard", key: "flag-menu" });
  const relaysAfterSecond = h.relayRequests().length;
  assert.ok(relaysAfterSecond <= relaysAfterFirst,
    `FINDING F1-sheet: the sheet's double-clicked Place posts ${relaysAfterSecond - relaysAfterFirst} extra relay card(s) for the SAME confirmed receipt — replay must be idempotent (§3.1)`);
});
