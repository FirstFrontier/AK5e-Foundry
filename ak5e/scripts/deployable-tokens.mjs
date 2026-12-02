/**
 * Global deployable-token adapter (WP vanguard-stp-01).
 *
 * Shared infrastructure for every AK5e feature that creates a placeable structure,
 * zone or persistent spatial anchor (Standard Bearer flag first; Pioneer source-token
 * auras and Tactician zones reuse it). The adapter owns:
 *
 *  - kind registration (`registerDeployableKind`),
 *  - read-only previews (`previewDeployable`),
 *  - receipt-bound commits on the source owner's client and on the elected GM
 *    (`commitDeployable`),
 *  - lifecycle reconciliation that never creates or imports (`registerDeployableHooks`),
 *  - the public per-key projection (`getDeployable`).
 *
 * Contract (SPEC §3.2): the source use receipt is the only authority for the
 * operation. The caller supplies `{useId, kind, key, action, previewKey}`; the
 * registered policy derives the allowed Actor/Token documents from the persisted
 * receipt command. No arbitrary document patches, ownership grants or Actor data
 * are accepted from a consumer or a client.
 *
 * State lives on the source actor in `flags.ak5e.deployables`:
 *   {version: 1, records: {[key]: record}, undo: {pending, applied, entries, hidden}}
 * Managed documents carry `flags.ak5e.deployable:{logicalId,kind,sourceActorUuid,key,revision}`.
 * Logical identity is `${source.uuid}:${kind}:${key}`; operation key is
 * `${useId}:${logicalId}:${action}`.
 *
 * Secret policy (GM-only metadata, trap payloads) is never persisted on a
 * player-readable surface: derives that declare hidden visibility only store a
 * boolean under `undo.hidden`; their gm-only payload stays on the GM client.
 */

const FLAG_KEY = "deployables";
const MARKER_KEY = "deployable";
const VERSION = 1;
const ACTIONS = new Set(["place", "move", "pickup", "replant", "repair", "undo"]);
const MODES = new Set(["carried", "planted"]);
const MAX_COORD = 1_000_000;
const MAX_REVISION = 1_000_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/* ------------------------------------------------------------ small helpers */

const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

function clone(value) {
  if (value == null) return value ?? null;
  return JSON.parse(JSON.stringify(value));
}

function requireString(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

function requireKey(value, name = "key") {
  const key = requireString(value, name);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(key) || PROTOTYPE_KEYS.has(key) || key.includes("__")) throw new Error(`Invalid ${name}`);
  return key;
}

function requireAction(value) {
  const action = requireString(value, "action");
  if (!ACTIONS.has(action)) throw new Error(`Unsupported deployable action: ${action}`);
  return action;
}

function requireRevision(value, name = "expectedRevision") {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > MAX_REVISION) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function requireFiniteNumber(value, name) {
  // Strict: no Number(null)/Number("")/"100" coercion, no booleans, no NaN/Infinity.
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
  return value;
}

function requirePoint(value, name = "point", { required = true } = {}) {
  if (value == null) {
    if (required) throw new Error(`${name} is required`);
    return null;
  }
  if (!plain(value)) throw new Error(`${name} must be an {x,y} object`);
  const x = requireFiniteNumber(value.x, `${name}.x`), y = requireFiniteNumber(value.y, `${name}.y`);
  if (Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD) throw new Error(`${name} coordinates are out of bounds`);
  return { x, y };
}

function requireDocumentId(value, name) {
  if (value == null) return null;
  const id = requireString(value, name);
  if (!ID_RE.test(id) || PROTOTYPE_KEYS.has(id)) throw new Error(`${name} is not a valid Foundry document id`);
  return id;
}

const opaque = text => {
  let a = 2166136261, b = 2246822507;
  for (const c of String(text)) {
    a = Math.imul(a ^ c.charCodeAt(0), 16777619);
    b = Math.imul(b ^ c.charCodeAt(0), 3266489909);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
};

const deterministicId = (logicalId, type) => opaque(`${logicalId}:${type}`).slice(0, 16);

/** The elected-GM convention used by the shared operation kernel. */
const isElectedGM = () => !!globalThis.game?.user?.isGM
  && globalThis.game?.users?.activeGM?.id === globalThis.game.user.id;

const isGM = () => !!globalThis.game?.user?.isGM;

function canControl(source) {
  const user = globalThis.game?.user;
  if (!source || !user) return false;
  if (user.isGM) return true;
  return source.testUserPermission?.(user, "OWNER") === true;
}

function currentEpoch() {
  const raw = globalThis.game?.settings?.get?.("ak5e", "encounterEpoch");
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function worldTime() {
  const n = Number(globalThis.game?.time?.worldTime);
  return Number.isFinite(n) ? n : 0;
}

function allActors() {
  return globalThis.game?.actors ? Array.from(globalThis.game.actors.values()) : [];
}

function allScenes() {
  return globalThis.game?.scenes ? Array.from(globalThis.game.scenes.values()) : [];
}

function sceneTokens(scene) {
  return scene?.tokens ? Array.from(scene.tokens.values()) : [];
}

function markerOf(doc) {
  const direct = doc?.flags?.ak5e?.[MARKER_KEY];
  if (direct) return direct;
  return doc?.getFlag?.("ak5e", MARKER_KEY) ?? null;
}

function docForUuid(uuidValue) {
  if (!uuidValue || typeof uuidValue !== "string") return null;
  const direct = globalThis.fromUuidSync?.(uuidValue);
  if (direct) return direct;
  for (const actor of allActors()) if (actor.uuid === uuidValue) return actor;
  for (const scene of allScenes()) {
    if (scene.uuid === uuidValue) return scene;
    for (const token of sceneTokens(scene)) if (token.uuid === uuidValue) return token;
  }
  return null;
}

function resolveScene(sceneUuid) {
  const scene = docForUuid(sceneUuid);
  if (scene?.documentName === "Scene") return scene;
  const id = String(sceneUuid ?? "").split(".").pop();
  return globalThis.game?.scenes?.get?.(id) ?? allScenes().find(sceneDoc => sceneDoc.uuid === sceneUuid) ?? null;
}

function findManagedActor(logicalId) {
  return allActors().find(actor => markerOf(actor)?.logicalId === logicalId) ?? null;
}

function findManagedToken(logicalId) {
  for (const scene of allScenes()) {
    const token = sceneTokens(scene).find(doc => markerOf(doc)?.logicalId === logicalId);
    if (token) return token;
  }
  return null;
}

function bearerTokenFor(source, sceneUuid) {
  const scene = resolveScene(sceneUuid);
  if (!scene) return null;
  return sceneTokens(scene).find(token => token.id === source?.id || token.actorId === source?.id) ?? null;
}

/* ------------------------------------------------------------ kind registry */

let registryGame = null;
const kinds = new Map();
const usedKinds = new Set();

function ensureRegistry() {
  const game = globalThis.game ?? null;
  if (registryGame === game) return;
  registryGame = game;
  kinds.clear();
  usedKinds.clear();
}

/**
 * Register a deployable kind once. Re-registering the SAME policy is a no-op;
 * a different policy for the same kind is a loud conflict so a stale module copy
 * can never silently replace live behaviour.
 */
export function registerDeployableKind(kind, policy) {
  ensureRegistry();
  const id = requireKey(kind, "kind");
  if (!plain(policy)) throw new Error("Deployable policy must be an object");
  if (typeof policy.derive !== "function") throw new Error(`Deployable kind ${id} needs a derive(source, command, receipt) function`);
  if (typeof policy.validateTarget !== "function") throw new Error(`Deployable kind ${id} needs validateTarget(ctx)`);
  if (typeof policy.validateRevert !== "function") throw new Error(`Deployable kind ${id} needs validateRevert(ctx)`);
  if (typeof policy.isCreature !== "boolean") throw new Error(`Deployable kind ${id} needs isCreature:boolean`);
  if (kinds.has(id)) {
    if (kinds.get(id) === policy) return;
    // Before the kind serves anything, a second, different policy is a wiring
    // bug and must conflict loudly. After it has served an operation, a
    // reloaded module copy re-attaches compatible code: the live policy stays
    // authoritative and no state or document is touched.
    if (!usedKinds.has(id)) throw new Error(`Deployable kind ${id} is already registered with a different policy`);
    return;
  }
  kinds.set(id, policy);
}

function policyFor(kind) {
  ensureRegistry();
  const id = requireKey(kind, "kind");
  const policy = kinds.get(id);
  if (!policy) throw new Error(`Unknown deployable kind: ${id}`);
  return policy;
}

/* ------------------------------------------------------------------- state */

function rawRoot(source) {
  return source?.flags?.ak5e?.[FLAG_KEY] ?? null;
}

/** Read-only view; never initialises or mutates the actor flag. */
function readStore(source) {
  const root = rawRoot(source);
  const records = plain(root?.records) ? root.records : {};
  const undo = plain(root?.undo) ? root.undo : {};
  return {
    version: VERSION,
    records,
    undo: {
      pending: plain(undo.pending) ? undo.pending : {},
      applied: plain(undo.applied) ? undo.applied : {},
      entries: plain(undo.entries) ? undo.entries : {},
      hidden: plain(undo.hidden) ? undo.hidden : {},
    },
  };
}

function draftStore(store) {
  return {
    version: VERSION,
    records: clone(store.records) ?? {},
    undo: {
      pending: clone(store.undo.pending) ?? {},
      applied: clone(store.undo.applied) ?? {},
      entries: clone(store.undo.entries) ?? {},
      hidden: clone(store.undo.hidden) ?? {},
    },
  };
}

async function writeStore(source, store) {
  // Foundry merges flag objects recursively, and the update path treats dotted
  // object keys as nested paths. Force-replace both maps so stored record and
  // operation objects keep their identity and a captured record never aliases a
  // later revision.
  await source.update({
    [`flags.ak5e.${FLAG_KEY}`]: { version: VERSION, "==records": store.records, "==undo": store.undo },
  });
}

/** Operation ids contain dots and colons; map keys stay opaque hex. */
const operationKey = operationId => opaque(`operation:${operationId}`);

/* ---------------------------------------------------------------- receipts */

function receiptsOf(source) {
  const ledger = source?.flags?.ak5e?.vanguardUses?.undo;
  return Array.isArray(ledger) ? ledger : [];
}

/**
 * Resolve the persisted source receipt and reject any caller-supplied
 * kind/action/key/source drift BEFORE a policy is consulted (AC2).
 */
function resolveReceipt(source, { useId, kind, key, action }) {
  const id = requireString(useId, "useId");
  const receipts = receiptsOf(source);
  const receipt = receipts.find(entry => entry?.id === id) ?? null;
  if (!receipt) throw new Error(`No recorded source use receipt for ${id}`);
  const command = receipt?.data?.deployable;
  if (!plain(command)) throw new Error(`Receipt ${id} is not a deployable operation`);
  if (receipt?.data?.sourceRef?.actorUuid !== source.uuid) throw new Error(`Receipt ${id} belongs to another source actor`);
  if (command.kind !== kind) throw new Error(`Receipt ${id} was not recorded for kind ${kind}`);
  if (command.key !== key) throw new Error(`Receipt ${id} was not recorded for key ${key}`);
  if (command.action !== action) throw new Error(`Receipt ${id} was not recorded for action ${action}`);
  return receipt;
}

function canonicalCommand(source, receipt, record) {
  const dep = receipt?.data?.deployable ?? {};
  const action = requireAction(dep.action);
  const mode = dep.mode == null ? (action === "pickup" ? "carried" : "planted") : String(dep.mode);
  if (!MODES.has(mode)) throw new Error(`Unsupported deployable mode: ${mode}`);
  const point = requirePoint(dep.point ?? dep.destination ?? record?.position ?? null, "point", { required: false });
  return {
    useId: requireString(receipt?.id, "useId"),
    kind: requireKey(dep.kind, "kind"),
    key: requireKey(dep.key),
    action,
    mode,
    sceneUuid: requireString(dep.sceneUuid, "sceneUuid"),
    anchorTokenUuid: dep.anchorTokenUuid == null ? null : requireString(dep.anchorTokenUuid, "anchorTokenUuid"),
    point,
    expectedRevision: requireRevision(dep.expectedRevision ?? 0),
    targetUseId: dep.targetUseId == null ? null : requireString(dep.targetUseId, "targetUseId"),
    creatureActorId: dep.creatureActorId == null ? null : requireString(dep.creatureActorId, "creatureActorId"),
  };
}

function fingerprint(logicalId, command) {
  // The fingerprint authenticates the persisted receipt identity, expected
  // revision and the CONFIRMED geometry/mode. A receipt mutated after the
  // preview (point or mode) no longer matches and must be rejected.
  const point = command.point ? `${command.point.x},${command.point.y}` : "-";
  return `${previewPrefix(logicalId, command)}|${command.mode}|${point}`;
}

/** Identity + revision + scene: the part a player client can verify cheaply. */
function previewPrefix(logicalId, command) {
  return `${logicalId}|${command.action}|${command.expectedRevision}|${command.sceneUuid}`;
}

/**
 * Compare the client's confirmed preview with the persisted receipt. Both sides
 * are canonicalised the same way, so a player preview and a GM commit agree.
 */
function requireMatchingPreview(logicalId, command, previewKey) {
  const expected = requireString(previewKey, "previewKey");
  if (expected !== fingerprint(logicalId, command)) throw new Error("Stale deployable preview; re-open the control and confirm again");
}

/**
 * Player-client gate: a changed scene/action/revision is a hard authorship
 * error. Geometry is re-checked authoritatively on the elected GM (which is
 * where world documents are created), so a tampered point is caught there as a
 * visible conflict rather than stranding the client's durable intent.
 */
function requireMatchingPreviewPrefix(logicalId, command, previewKey) {
  const expected = requireString(previewKey, "previewKey");
  if (!expected.startsWith(`${previewPrefix(logicalId, command)}|`)) {
    throw new Error("Stale deployable preview; re-open the control and confirm again");
  }
}

/* --------------------------------------------------------------- documents */

function sanitizeActorData(data, logicalId, kind, source, revision, policy) {
  const raw = plain(data) ? data : {};
  const out = {
    _id: requireDocumentId(raw._id ?? raw.id, "Actor _id") ?? deterministicId(logicalId, "Actor"),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 200) : "Deployable",
    // D&D5e has no object Actor type; the established AK5e technical holder is an
    // unlinked "npc" document carrying no statistics, combatant entry or barrier.
    type: "npc",
    img: typeof raw.img === "string" && raw.img ? raw.img : "icons/svg/tower-flag.svg",
    ownership: ownershipForSource(source),
  };
  const system = plain(raw.system) ? (clone(raw.system) ?? {}) : {};
  if (!policy.isCreature) {
    if (plain(system.attributes)) {
      delete system.attributes.hp;
      delete system.attributes.ac;
    }
    system.details = { ...(plain(system.details) ? system.details : {}), biography: { value: "AK5e technical deployable anchor. Not a creature: no statistics, no combatant entry, no movement blocking." } };
  }
  out.system = system;
  out.flags = { ak5e: { [MARKER_KEY]: { logicalId, kind, sourceActorUuid: source.uuid, key: policy.key, revision } } };
  return out;
}

function ownershipForSource(source) {
  const ownership = { default: 0 };
  const users = globalThis.game?.users ? Array.from(globalThis.game.users.values()) : [];
  for (const user of users) {
    if (!user || user.isGM) continue;
    // Explicit 0 for non-owners so a removed owner's stale OWNER grant is
    // withdrawn on the next receipted operation, not only on place/repair.
    ownership[user.id] = source.testUserPermission?.(user, "OWNER") === true ? 3 : 0;
  }
  return ownership;
}

function sanitizeTokenData(data, { logicalId, kind, key, source, revision, technicalActorId, isCreature }) {
  const raw = plain(data) ? data : {};
  const position = requirePoint({ x: raw.x ?? 0, y: raw.y ?? 0 });
  const out = {
    _id: requireDocumentId(raw._id ?? raw.id, "Token _id") ?? deterministicId(logicalId, "Token"),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 200) : "Deployable",
    x: position.x,
    y: position.y,
    elevation: Number.isFinite(Number(raw.elevation)) ? Number(raw.elevation) : 0,
    width: Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Number(raw.width) : 1,
    height: Number.isFinite(Number(raw.height)) && Number(raw.height) > 0 ? Number(raw.height) : 1,
    rotation: Number.isFinite(Number(raw.rotation)) ? Number(raw.rotation) : 0,
    hidden: raw.hidden === true,
    // Noncreature anchors are not enemies, not obstructions and never combatants (AC8).
    disposition: isCreature ? (Number.isFinite(Number(raw.disposition)) ? Number(raw.disposition) : 0) : 0,
    barrier: isCreature ? raw.barrier === true : false,
    vision: raw.vision === true,
    actorId: null,
    flags: { ak5e: { [MARKER_KEY]: { logicalId, kind, sourceActorUuid: source.uuid, key, revision } } },
  };
  if (isCreature) out.actorId = requireString(raw.actorId, "Token actorId");
  else out.actorId = technicalActorId;
  const textureSrc = raw.texture?.src ?? raw.img;
  if (typeof textureSrc === "string" && textureSrc) out.texture = { src: textureSrc };
  return out;
}

/** Allowlist: only Actor and Token documents, only whitelisted fields (AC2). */
function allowedDocuments(derived, { logicalId, kind, key, source, revision, technicalActorId, isCreature }) {
  const warnings = [];
  const documents = [];
  const list = Array.isArray(derived?.documents) ? derived.documents : [];
  for (const entry of list) {
    if (!plain(entry) || !plain(entry.data)) { warnings.push("Ignored a malformed deployable document entry"); continue; }
    if (entry.type === "Actor") {
      if (isCreature) { warnings.push("A creature deployable reuses its source Actor; the supplied Actor document was ignored"); continue; }
      documents.push({ type: "Actor", data: sanitizeActorData(entry.data, logicalId, kind, source, revision, { isCreature: false, key }) });
    } else if (entry.type === "Token") {
      documents.push({ type: "Token", data: sanitizeTokenData(entry.data, { logicalId, kind, key, source, revision, technicalActorId, isCreature }) });
    } else {
      warnings.push(`Ignored unsupported deployable document type ${String(entry.type)}`);
    }
  }
  return { documents, warnings };
}

async function createActorDocument(data) {
  const api = globalThis.Actor;
  const create = api?.implementation?.create ?? api?.create;
  if (typeof create !== "function") throw new Error("Actor creation is unavailable on this client");
  const created = await create.call(api?.implementation ?? api, data, { keepId: !!data._id });
  return Array.isArray(created) ? created[0] : created;
}

async function createTokenDocument(scene, data) {
  if (!scene || typeof scene.createEmbeddedDocuments !== "function") throw new Error("The target scene cannot create tokens on this client");
  const created = await scene.createEmbeddedDocuments("Token", [data], { keepId: !!data._id });
  return Array.isArray(created) ? created[0] : created;
}

/* ------------------------------------------------------- native AoE indicator */

function auraRadiusFor(policy) {
  const radius = Number(policy?.auraRadius);
  return Number.isFinite(radius) && radius > 0 && radius <= 500 ? radius : null;
}

function auraDistance(scene, feet) {
  const units = String(scene?.grid?.units ?? "ft").toLowerCase();
  return /^(m|meters?|metres?)$/.test(units) ? feet / 3.280839895 : feet;
}

function findAuraTemplates(scene, logicalId) {
  const templates = scene?.templates ? Array.from(scene.templates.values()) : [];
  return templates.filter(template => template?.flags?.ak5e?.deployableAura?.logicalId === logicalId);
}

function tokenCenter(token, scene) {
  const center = token?.center;
  if (center && Number.isFinite(center.x) && Number.isFinite(center.y)) return { x: center.x, y: center.y };
  const size = Number(scene?.grid?.size) > 0 ? Number(scene.grid.size) : 100;
  const width = Number(token?.width) > 0 ? Number(token.width) : 1;
  const height = Number(token?.height) > 0 ? Number(token.height) : 1;
  return { x: Number(token?.x ?? 0) + (width * size) / 2, y: Number(token?.y ?? 0) + (height * size) / 2 };
}

/**
 * Native Foundry AoE indicator (MeasuredTemplate) that rides the planted anchor.
 * Only kinds that declare a finite auraRadius get one; no radius is invented here.
 * The template carries its own `deployableAura` flag, never the managed-document
 * marker, so it can never be mistaken for the deployable identity itself.
 */
async function syncAuraTemplate(scene, { logicalId, point, radius, color }) {
  if (!scene || !point || !radius) return false;
  const distance = auraDistance(scene, radius);
  const existing = findAuraTemplates(scene, logicalId)[0] ?? null;
  const data = {
    t: "circle", x: point.x, y: point.y, distance, direction: 0, angle: 360,
    fillColor: color ?? "#d4af37", borderColor: "#ffe9a2",
    flags: { ak5e: { deployableAura: { logicalId } } },
  };
  if (existing) {
    if (typeof existing.update !== "function") return false;
    await existing.update({ x: point.x, y: point.y, distance });
    return true;
  }
  if (typeof scene.createEmbeddedDocuments !== "function") return false;
  await scene.createEmbeddedDocuments("MeasuredTemplate", [data]);
  return true;
}

async function syncAuraForMode(scene, { logicalId, mode, point, bearer, radius, color }) {
  if (!radius) return false;
  if (mode === "planted" && point) return syncAuraTemplate(scene, { logicalId, point, radius, color });
  if (mode === "carried" && bearer) {
    return syncAuraTemplate(scene, { logicalId, point: tokenCenter(bearer, scene), radius, color });
  }
  await clearAuraTemplate(scene, logicalId);
  return false;
}

async function clearAuraTemplate(scene, logicalId) {
  if (!scene || typeof scene.deleteEmbeddedDocuments !== "function") return;
  const templates = findAuraTemplates(scene, logicalId);
  if (!templates.length) return;
  await scene.deleteEmbeddedDocuments("MeasuredTemplate", templates.map(template => template.id));
}

/**
 * Carried-mode follow: when the bearer token moves, the aura indicator rides
 * the bearer. Same revision, no new receipt, no undo entry: only the visual
 * template and the projected position are resynchronised. Visual failures are
 * swallowed (the projection still updates); store failures are swallowed (the
 * visual already follows and the next operation reprojects).
 */
async function resyncCarriedToBearer(movedToken, confirmedChanges = null) {
  const movedUuid = movedToken?.uuid;
  if (typeof movedUuid !== "string" || !movedUuid) return;
  for (const source of allActors()) {
    let store;
    try { store = readStore(source); } catch { continue; }
    for (const key of Object.keys(store.records)) {
      const record = store.records[key];
      if (!record || typeof record !== "object") continue;
      if (record.mode !== "carried") continue;
      if (record.anchorTokenUuid !== movedUuid) continue;
      let policy = null;
      try { policy = policyFor(record.kind); } catch { continue; }
      const scene = movedToken.parent ?? resolveScene(record.sceneUuid);
      if (!scene) continue;
      // A drag-drop commit reaches this hook with the TokenDocument still
      // showing its pre-update coordinates: the confirmed changes are the
      // authoritative post-move position (a direct update carries the same
      // values, so preferring changes is correct in both paths).
      const nx = plain(confirmedChanges) && Number.isFinite(confirmedChanges.x) ? confirmedChanges.x : movedToken?.x;
      const ny = plain(confirmedChanges) && Number.isFinite(confirmedChanges.y) ? confirmedChanges.y : movedToken?.y;
      const size = Number(scene?.grid?.size) > 0 ? Number(scene.grid.size) : 100;
      const w = Number(movedToken?.width) > 0 ? Number(movedToken.width) : 1;
      const h = Number(movedToken?.height) > 0 ? Number(movedToken.height) : 1;
      const center = tokenCenter(movedToken, scene);
      const followed = Number.isFinite(nx) && Number.isFinite(ny)
        ? { x: nx + (w * size) / 2, y: ny + (h * size) / 2 }
        : center;
      const radius = auraRadiusFor(policy);
      if (radius) {
        try {
          const existing = findAuraTemplates(scene, record.logicalId)[0] ?? null;
          const settled = existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)
            && existing.x === followed.x && existing.y === followed.y;
          if (!settled) {
            await syncAuraTemplate(scene, { logicalId: record.logicalId, point: followed, radius, color: policy.auraColor });
          }
        } catch { /* visual only; projection still updates */ }
      }
      const pos = record.position;
      if (!pos || pos.x !== followed.x || pos.y !== followed.y) {
        try {
          const next = draftStore(store);
          next.records[key] = { ...next.records[key], position: { ...followed } };
          await writeStore(source, next);
          store = next;
        } catch { /* projection retry on the next bearer move */ }
      }
    }
  }
}

/* ---------------------------------------------------------------- records */

function recordAnchorExists(record) {
  if (!record) return false;
  if (record.mode === "carried") {
    const sourceActorId = String(record.sourceActorUuid ?? "").replace(/^Actor\./, "");
    return !!bearerTokenFor({ id: sourceActorId }, record.sceneUuid);
  }
  const token = record.tokenUuid ? docForUuid(record.tokenUuid) : null;
  if (token?.documentName !== "Token") return false;
  return markerOf(token)?.logicalId === record.logicalId;
}

function repairConflict(record) {
  return {
    code: "repair",
    message: `Anchor token for ${record?.key ?? "this deployable"} is missing — use Repair setup to recreate it explicitly.`,
  };
}

function publicRecord(record) {
  return {
    logicalId: record.logicalId,
    kind: record.kind,
    sourceActorUuid: record.sourceActorUuid,
    sourceItemId: record.sourceItemId,
    sceneUuid: record.sceneUuid,
    tokenUuid: record.tokenUuid,
    technicalActorUuid: record.technicalActorUuid,
    anchorTokenUuid: record.anchorTokenUuid,
    holderActorUuid: record.holderActorUuid,
    mode: record.mode,
    position: record.position,
    revision: record.revision,
    lastUseId: record.lastUseId,
    epoch: record.epoch,
  };
}

/* ------------------------------------------------------------------ hooks */

let hooksGame = null;
let hooksRegistered = false;
const dragHandlers = [];

/**
 * Register the module's drag re-issue path (P-WIRE/consumer wiring). Called with
 * (token, destination) after the election guard denies a raw x/y write, so the
 * move always rides the confirmed preview → receipt → commit path.
 */
export function registerDeployableDragHandler(handler) {
  if (typeof handler !== "function") return;
  if (!dragHandlers.includes(handler)) dragHandlers.push(handler);
}

function reissueDrag(token, destination) {
  for (const handler of dragHandlers) {
    try {
      const pending = handler(token, destination);
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch { /* a broken consumer control must never block the denial */ }
  }
}

/**
 * Elected-GM relay processing: a persisted player intent is committed exactly
 * once from its recorded receipt. Only existing documents/intents are touched;
 * nothing is imported and no missing deployable is created (AC7).
 */
async function processPending(source, operationFilter = null) {
  if (!isElectedGM() || !source?.uuid) return;
  const store = readStore(source);
  for (const [mapKey, pending] of Object.entries(store.undo.pending)) {
    if (!plain(pending) || pending.status !== "pending") continue;
    if (operationFilter && pending.operationId && pending.operationId !== operationFilter) continue;
    try {
      const receipt = resolveReceipt(source, { useId: pending.useId, kind: pending.kind, key: pending.key, action: pending.action });
      const current = readStore(source);
      const record = Object.hasOwn(current.records, pending.key) ? current.records[pending.key] : null;
      const command = canonicalCommand(source, receipt, record);
      const logicalId = `${source.uuid}:${pending.kind}:${pending.key}`;
      const opId = `${pending.useId}:${logicalId}:${pending.action}`;
      requireMatchingPreview(logicalId, command, pending.previewKey);
      await serial(`${source.uuid}:${pending.key}`, async () => {
        const fresh = readStore(source);
        const res = await applyOperation(source, command, receipt, logicalId, opId, fresh);
        await clearPending(source, opId);
        return res;
      });
    } catch { /* leave the pending intent durable and visible for an explicit retry */ }
  }
  void mapKey;
}

async function processAllPending() {
  if (!isElectedGM()) return;
  for (const source of allActors()) {
    if (rawRoot(source)) await processPending(source).catch(() => {});
  }
}

function reconcileExisting() {
  // Lifecycle surfaces may only reconcile visuals/eligibility for documents that
  // already exist. They never create a missing deployable or import content (AC7).
  // Record drift is surfaced by the next preview as an explicit Repair conflict.
  for (const source of allActors()) {
    const store = readStore(source);
    for (const key of Object.keys(store.records)) {
      const record = store.records[key];
      if (!record || typeof record !== "object" || record.mode !== "planted") continue;
      const token = record.tokenUuid ? docForUuid(record.tokenUuid) : null;
      if (token?.documentName === "Token" && markerOf(token)?.logicalId !== record.logicalId) continue;
    }
  }
}

export function registerDeployableHooks() {
  ensureRegistry();
  const game = globalThis.game ?? null;
  if (hooksGame === game && hooksRegistered) return;
  hooksGame = game;
  hooksRegistered = true;
  if (typeof globalThis.Hooks?.on !== "function") return;

  Hooks.on("ready", () => {
    try { reconcileExisting(); } catch { /* visual reconciliation only */ }
    if (isElectedGM()) void processAllPending();
  });
  Hooks.on("canvasReady", () => {
    try { reconcileExisting(); } catch { /* visual reconciliation only */ }
    if (isElectedGM()) void processAllPending();
  });
  Hooks.on("createChatMessage", message => {
    if (!isElectedGM()) return;
    const relay = message?.flags?.ak5e?.deployableRelay ?? message?.getFlag?.("ak5e", "deployableRelay");
    if (!plain(relay) || !relay.sourceActorUuid) return;
    const source = docForUuid(relay.sourceActorUuid);
    if (source?.documentName !== "Actor") return;
    void processPending(source, relay.operation ?? null);
  });
  Hooks.on("updateActor", actor => { if (markerOf(actor) || rawRoot(actor)) { try { reconcileExisting(); } catch { /* noop */ } } });
  Hooks.on("updateToken", (token, changes, options) => {
    if (!token || token.documentName !== "Token") return;
    if (options?.ak5eDeployable === true) return; // own commit writes already sync visuals
    if (!plain(changes)) return;
    if (!Object.hasOwn(changes, "x") && !Object.hasOwn(changes, "y")) return;
    void resyncCarriedToBearer(token, changes).catch(() => {});
  });
  Hooks.on("deleteToken", token => {
    if (!markerOf(token)) return;
    // A deleted anchor becomes an explicit Repair conflict on the next preview;
    // deletion must never auto-restore a document from a lifecycle hook.
  });
  Hooks.on("preUpdateToken", (token, changes, options) => {
    if (!markerOf(token) || !changes) return true;
    if (options?.ak5eDeployable === true) return true;
    const moves = Object.hasOwn(changes, "x") || Object.hasOwn(changes, "y");
    if (!moves) return true;
    // No blind x/y write and no permanent denial without a path: deny the raw
    // update and re-issue the move through the registered preview → confirm →
    // receipt commit flow. GM and player use the same path.
    reissueDrag(token, {
      x: changes.x == null ? token.x : changes.x,
      y: changes.y == null ? token.y : changes.y,
    });
    return false;
  });
}

/**
 * Public projection. Unauthorized users never receive anchor identity or
 * coordinates; hidden kinds are invisible to them entirely (AC8).
 */
export function getDeployable(source, key) {
  if (!source || typeof source !== "object") return null;
  const id = requireKey(key);
  const store = readStore(source);
  const record = Object.hasOwn(store.records, id) ? store.records[id] : null;
  if (!record) return null;
  const hidden = store.undo.hidden?.[id] === true;
  if (canControl(source)) return record;
  if (hidden) return null;
  return {
    logicalId: record.logicalId,
    kind: record.kind,
    sourceActorUuid: record.sourceActorUuid,
    mode: record.mode,
    revision: record.revision,
  };
}

/* ---------------------------------------------------------------- preview */

export async function previewDeployable(source, args = {}) {
  if (!source || typeof source !== "object" || !source.uuid) throw new Error("A source actor is required");
  if (!plain(args)) throw new Error("Preview arguments must be an object");
  const kind = requireKey(args.kind, "kind");
  const key = requireKey(args.key);
  const action = requireAction(args.action);
  const sceneUuid = requireString(args.sceneUuid, "sceneUuid");
  const anchorTokenUuid = args.anchorTokenUuid == null ? null : requireString(args.anchorTokenUuid, "anchorTokenUuid");
  const point = requirePoint(args.point, "point", { required: action !== "undo" });
  const mode = args.mode == null ? (action === "pickup" ? "carried" : "planted") : String(args.mode);
  if (!MODES.has(mode)) throw new Error(`Unsupported deployable mode: ${mode}`);
  const expectedRevision = requireRevision(args.expectedRevision);
  const policy = policyFor(kind);
  usedKinds.add(kind);

  const logicalId = `${source.uuid}:${kind}:${key}`;
  const store = readStore(source);
  const record = Object.hasOwn(store.records, key) ? store.records[key] : null;
  const resolvedPoint = point ?? record?.position ?? null;
  const scene = resolveScene(sceneUuid);
  const conflicts = [];
  const warnings = [];

  if (!scene) conflicts.push({ code: "scene", message: "The target scene is not available on this client." });
  if (record && record.kind !== kind) conflicts.push({ code: "kind", message: `Key ${key} already holds a ${record.kind} deployable.` });
  if (record && record.sceneUuid !== sceneUuid) conflicts.push({ code: "scene", message: "The deployable belongs to another scene." });
  if (!record && (action === "move" || action === "pickup" || action === "replant" || action === "undo")) {
    conflicts.push({ code: "record", message: `No ${kind} record exists for key ${key}; place it first.` });
  }
  if (record && expectedRevision != null && record.revision !== expectedRevision) {
    conflicts.push({ code: "stale", message: `Stale preview: revision ${record.revision} is current, not ${expectedRevision}.` });
  }
  if (record && action !== "repair" && !recordAnchorExists(record)) {
    conflicts.push(repairConflict(record));
  }
  if (record && action === "repair") {
    warnings.push({ code: "repair", message: "Repair will recreate the missing anchor with the stored logical identity and IDs." });
  }

  let derivedDocuments = [];
  let derivedWarnings = [];
  try {
    const command = {
      useId: args.useId ?? null, kind, key, action, mode,
      sceneUuid, anchorTokenUuid, point: resolvedPoint,
      expectedRevision: expectedRevision ?? 0,
    };
    const ctx = { source, command, record: record ? clone(record) : null, action, point: resolvedPoint, sceneUuid, anchorTokenUuid };
    const derived = await Promise.resolve(policy.derive(source, command, null));
    const budget = { logicalId, kind, key, source, revision: (record?.revision ?? 0) + 1, technicalActorId: null, isCreature: policy.isCreature === true };
    const filtered = allowedDocuments(derived, budget);
    derivedDocuments = filtered.documents;
    derivedWarnings = [...filtered.warnings];
    if (Array.isArray(derived?.warnings)) derivedWarnings.push(...derived.warnings.filter(w => typeof w === "string" || plain(w)));
    if (policy.validateTarget(ctx) === false) conflicts.push({ code: "target", message: "The target state does not allow this operation." });
  } catch (error) {
    conflicts.push({ code: "derive", message: String(error?.message ?? error) });
  }

  return {
    fingerprint: fingerprint(logicalId, {
      action, expectedRevision: expectedRevision ?? 0, sceneUuid, mode, point: resolvedPoint,
    }),
    warnings: [...warnings, ...derivedWarnings],
    documents: derivedDocuments,
    conflicts,
  };
}

/* ----------------------------------------------------------------- commit */

const serialChains = new Map();

function serial(key, task) {
  const previous = serialChains.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  serialChains.set(key, next);
  return next.finally(() => { if (serialChains.get(key) === next) serialChains.delete(key); });
}

function result(status, command, logicalId, operationId, extra = {}) {
  return {
    status,
    operationId,
    logicalId,
    documentUuids: extra.documentUuids ?? [],
    revision: extra.revision ?? 0,
    conflicts: extra.conflicts ?? [],
    warnings: extra.warnings ?? [],
  };
}

async function postRelayRequest(source, command, logicalId) {
  try {
    const create = globalThis.ChatMessage?.implementation?.create;
    if (typeof create !== "function") return;
    await create({
      content: `<p><strong>Deployable relay request</strong> — ${String(command.action)} ${String(command.kind)} <code>${String(logicalId)}</code> waits for the elected GM to commit the world documents.</p>`,
      flags: { ak5e: { deployableRelay: {
        logicalId, kind: command.kind, key: command.key, action: command.action,
        sourceActorUuid: source.uuid, useId: command.useId, operation: `${command.useId}:${logicalId}:${command.action}`,
        requestedBy: globalThis.game?.user?.id ?? null, epoch: currentEpoch(),
      } } },
    });
  } catch { /* the persisted pending intent is the durable record; chat is a convenience */ }
}

async function clearPending(source, operationId) {
  const mapKey = operationKey(operationId);
  const store = readStore(source);
  if (!Object.hasOwn(store.undo.pending, mapKey)) return;
  const next = draftStore(store);
  delete next.undo.pending[mapKey];
  await writeStore(source, next);
}

async function applyUndo(source, command, receipt, logicalId, operationId, store) {
  const key = command.key;
  const record = Object.hasOwn(store.records, key) ? store.records[key] : null;
  const conflicts = [];

  if (!record) {
    return result("conflict", command, logicalId, operationId, { conflicts: [{ code: "record", message: "No deployable record to undo." }] });
  }
  // Encounter epochs lock older receipts: never a blind historical restore (AC9).
  if (Number(record.epoch) < currentEpoch()) {
    throw new Error(`Cannot undo ${key}: its encounter epoch ${record.epoch} is locked in the current window ${currentEpoch()}`);
  }
  const targetUseId = command.targetUseId ?? record.lastUseId;
  const entryKey = Object.keys(store.undo.entries).find(mapKey => store.undo.entries[mapKey]?.useId === targetUseId) ?? null;
  const entry = entryKey ? store.undo.entries[entryKey] : null;
  if (!entry) {
    return result("conflict", command, logicalId, operationId, { conflicts: [{ code: "undo", message: `No recorded operation ${targetUseId} to undo; recovery needs an explicit reconcile.` }] });
  }
  // One event consumes one marker: a second undo of the same operation is a
  // no-op conflict, never a re-applied inverse (ATK08 / §3.1 skip undone children).
  if (entry.undone === true) {
    return result("conflict", command, logicalId, operationId, { conflicts: [{ code: "undone", message: `Operation ${targetUseId} was already undone.` }] });
  }

  const policy = policyFor(command.kind);
  const ctx = { source, record: clone(record), entry: clone(entry), command: clone(command), receipt, action: "undo" };
  if (policy.validateRevert(ctx) === false) {
    return result("conflict", command, logicalId, operationId, { conflicts: [{ code: "revert", message: "The recorded revert was rejected by the kind policy." }] });
  }

  // Verify every managed document restored/touched is still ours. A missing
  // document whose id is now taken is a keep-ID collision, never a rename (AC5).
  const scene = resolveScene(record.sceneUuid);
  const documents = Array.isArray(entry.documents) ? entry.documents : [];
  for (const ref of documents) {
    if (!plain(ref) || typeof ref.uuid !== "string") continue;
    const live = docForUuid(ref.uuid);
    if (live) {
      if (markerOf(live)?.logicalId !== logicalId) conflicts.push({ code: "drift", message: `Restore drift: ${ref.uuid} no longer carries this logical identity.` });
      continue;
    }
    if (ref.type === "Token" && scene?.tokens?.has?.(ref.id)) {
      conflicts.push({ code: "collision", message: `keep-ID collision restoring ${ref.uuid}: the id is occupied by a foreign document.` });
    } else {
      conflicts.push({ code: "missing", message: `Restore drift: recorded document ${ref.uuid} is missing.` });
    }
  }
  if (conflicts.length) return result("conflict", command, logicalId, operationId, { conflicts });

  // Apply the inverse to existing documents only; later unrelated edits survive.
  for (const ref of documents) {
    const live = docForUuid(ref.uuid);
    if (!live || ref.type !== "Token" || typeof live.update !== "function") continue;
    if (entry.before?.mode === "planted" && entry.before.position) {
      // Restore the planted anchor: show the token and its AoE indicator again.
      await live.update({ hidden: false, x: entry.before.position.x, y: entry.before.position.y }, { ak5eDeployable: true });
    } else {
      await live.update({ hidden: true }, { ak5eDeployable: true });
    }
  }

  const next = draftStore(store);
  if (entry.before) {
    const restored = publicRecord(entry.before);
    restored.revision = Number(record.revision) + 1;
    next.records[key] = restored;
  } else {
    delete next.records[key];
    delete next.undo.hidden[key];
  }
  next.undo.entries[entryKey].undone = true;
  const undoRadius = auraRadiusFor(policy);
  if (undoRadius) {
    try {
      const undoBearer = entry.before?.mode === "carried" ? bearerTokenFor(source, record.sceneUuid) : null;
      await syncAuraForMode(scene, {
        logicalId, mode: entry.before?.mode ?? null, point: entry.before?.position ?? null,
        bearer: undoBearer, radius: undoRadius, color: policy.auraColor,
      });
    } catch { /* visual only */ }
  }
  next.undo.applied[operationKey(operationId)] = {
    status: "undone", revision: next.records[key]?.revision ?? 0,
    documentUuids: documents.map(ref => ref.uuid), epoch: record.epoch, useId: command.useId, action: "undo",
  };
  delete next.undo.pending[operationKey(operationId)];
  await writeStore(source, next);
  return result("undone", command, logicalId, operationId, {
    revision: next.records[key]?.revision ?? 0,
    documentUuids: documents.map(ref => ref.uuid),
  });
}

async function applyOperation(source, command, receipt, logicalId, operationId, store) {
  if (command.action === "undo") return applyUndo(source, command, receipt, logicalId, operationId, store);

  const policy = policyFor(command.kind);
  usedKinds.add(command.kind);
  const key = command.key;
  const record = Object.hasOwn(store.records, key) ? store.records[key] : null;
  const scene = resolveScene(command.sceneUuid);

  // Duplicate GM responses / stable-ID retries complete once (AC3, AC9).
  if (record && record.lastUseId === command.useId) {
    const prior = store.undo.applied[operationKey(operationId)];
    return result("applied", command, logicalId, operationId, {
      revision: record.revision,
      documentUuids: prior?.documentUuids ?? managedUuids(logicalId),
    });
  }
  if (store.undo.applied[operationKey(operationId)]?.status === "applied") {
    const prior = store.undo.applied[operationKey(operationId)];
    return result("applied", command, logicalId, operationId, { revision: prior.revision, documentUuids: prior.documentUuids ?? [] });
  }

  const conflicts = [];
  if (!scene) conflicts.push({ code: "scene", message: "The target scene is not available on this client." });
  if (record && record.kind !== command.kind) conflicts.push({ code: "kind", message: `Key ${key} already holds a ${record.kind} deployable.` });
  if (!record && command.action !== "place" && command.action !== "repair") {
    conflicts.push({ code: "record", message: `No deployable record exists for ${key}; place it first.` });
  }
  if (record && command.expectedRevision != null && record.revision !== command.expectedRevision) {
    // Place/repair are not a silent upsert: a receipt captured at an older
    // revision must conflict at commit, exactly like the preview said (R8).
    conflicts.push({ code: "stale", message: `Stale operation: revision ${record.revision} is current, not ${command.expectedRevision}.` });
  }
  if (record && command.action !== "repair" && !recordAnchorExists(record)) {
    conflicts.push(repairConflict(record));
  }
  if (conflicts.length) {
    return result("conflict", command, logicalId, operationId, { conflicts, revision: record?.revision ?? 0 });
  }

  const targetCtx = { source, record: record ? clone(record) : null, command: clone(command), receipt, action: command.action };
  if (policy.validateTarget(targetCtx) === false) {
    return result("conflict", command, logicalId, operationId, {
      conflicts: [{ code: "target", message: "The target state does not allow this operation." }], revision: record?.revision ?? 0,
    });
  }

  const before = record ? clone(record) : null;
  const revision = record ? Number(record.revision) + 1 : 1;
  const mode = command.mode;
  const point = command.point ?? record?.position ?? null;
  const warnings = [];
  // Resolve the aura bearer before any world write: a missing bearer token must
  // conflict without hiding or moving the anchor token first.
  const bearer = mode === "carried" ? bearerTokenFor(source, command.sceneUuid) : null;
  if (mode === "carried" && !bearer) {
    return result("conflict", command, logicalId, operationId, {
      conflicts: [{ code: "anchor", message: "The bearer token is missing; place the bearer on the scene first." }], revision: record?.revision ?? 0,
    });
  }
  let technicalActor = record?.technicalActorUuid ? docForUuid(record.technicalActorUuid) : null;
  if (technicalActor?.documentName !== "Actor") technicalActor = null;
  let anchorToken = record?.tokenUuid ? docForUuid(record.tokenUuid) : null;
  if (anchorToken?.documentName !== "Token" || markerOf(anchorToken)?.logicalId !== logicalId) anchorToken = null;

  let derived = null;
  if (command.action === "place" || command.action === "replant" || command.action === "repair") {
    derived = await Promise.resolve(policy.derive(source, command, receipt));
    if (!plain(derived)) throw new Error(`Deployable kind ${command.kind} produced no derive result`);
    if (Array.isArray(derived.warnings)) warnings.push(...derived.warnings.filter(w => typeof w === "string" || plain(w)));
  }

  // Recover/adopt documents left by an interrupted finalisation (AC9).
  if (!anchorToken) {
    const existingToken = findManagedToken(logicalId);
    if (existingToken && !record?.tokenUuid) anchorToken = existingToken;
  }
  if (!technicalActor && policy.isCreature !== true) {
    const existingActor = findManagedActor(logicalId);
    if (existingActor && !record?.technicalActorUuid) technicalActor = existingActor;
  }

  let documentUuids = [];
  const createdRefs = [];

  if (command.action === "move") {
    if (!anchorToken) {
      return result("conflict", command, logicalId, operationId, { conflicts: [repairConflict(record)], revision: record.revision });
    }
    if (typeof anchorToken.update === "function") {
      await anchorToken.update({ x: point.x, y: point.y, "flags.ak5e.deployable.revision": revision }, { ak5eDeployable: true });
    }
  } else if (command.action === "pickup") {
    // Aura source reverts to the bearer's own token; the deployable token is retired.
    if (anchorToken && typeof anchorToken.update === "function") await anchorToken.update({ hidden: true }, { ak5eDeployable: true });
  } else {
    const budget = {
      logicalId, kind: command.kind, key, source, revision,
      technicalActorId: technicalActor?.id ?? null, isCreature: policy.isCreature === true,
    };
    const filtered = allowedDocuments(derived, budget);
    warnings.push(...filtered.warnings);
    const actorEntry = filtered.documents.find(entry => entry.type === "Actor") ?? null;
    const tokenEntry = filtered.documents.find(entry => entry.type === "Token") ?? null;

    if (!technicalActor && actorEntry && policy.isCreature !== true) {
      const data = actorEntry.data;
      data._id = data._id ?? deterministicId(logicalId, "Actor");
      try {
        technicalActor = await createActorDocument(data);
      } catch (error) {
        return result("conflict", command, logicalId, operationId, {
          conflicts: [{ code: "create", message: `Actor creation failed: ${String(error?.message ?? error)}` }], revision: record?.revision ?? 0,
        });
      }
      createdRefs.push({ uuid: technicalActor.uuid, id: technicalActor.id, type: "Actor" });
    }
    if (technicalActor && typeof technicalActor.update === "function") {
      const changes = { "flags.ak5e.deployable.revision": revision };
      if (policy.isCreature !== true) changes.ownership = ownershipForSource(source);
      await technicalActor.update(changes);
    }
    if (!anchorToken && tokenEntry) {
      const data = tokenEntry.data;
      data._id = data._id ?? deterministicId(logicalId, "Token");
      if (policy.isCreature !== true && technicalActor) data.actorId = technicalActor.id;
      data.x = point?.x ?? data.x;
      data.y = point?.y ?? data.y;
      try {
        anchorToken = await createTokenDocument(scene, data);
      } catch (error) {
        return result("conflict", command, logicalId, operationId, {
          conflicts: [{ code: "create", message: `Token creation failed: ${String(error?.message ?? error)}` }], revision: record?.revision ?? 0,
        });
      }
      createdRefs.push({ uuid: anchorToken.uuid, id: anchorToken.id, type: "Token" });
    } else if (anchorToken) {
      const changes = { "flags.ak5e.deployable.revision": revision };
      if (point) { changes.x = point.x; changes.y = point.y; }
      if (command.action === "replant" || command.action === "place") changes.hidden = false;
      if (typeof anchorToken.update === "function") await anchorToken.update(changes, { ak5eDeployable: true });
    }
  }

  if (command.action === "move" || command.action === "pickup") {
    documentUuids = [anchorToken?.uuid].filter(Boolean);
    // Ownership changes on the source apply to every receipted operation, not
    // only to freshly created documents (SPEC §3.2 'including changes in source
    // ownership'). Creature kinds never have a technical holder to update.
    if (technicalActor && typeof technicalActor.update === "function" && policy.isCreature !== true) {
      await technicalActor.update({ ownership: ownershipForSource(source), "flags.ak5e.deployable.revision": revision });
    }
  } else {
    documentUuids = [...new Set([technicalActor?.uuid, anchorToken?.uuid].filter(Boolean))];
  }

  const radius = auraRadiusFor(policy);
  if (radius) {
    try {
      await syncAuraForMode(scene, { logicalId, mode, point, bearer, radius, color: policy.auraColor });
    } catch (error) {
      warnings.push(`Aura indicator could not be updated: ${String(error?.message ?? error)}`);
    }
  }

  const nextRecord = {
    logicalId,
    kind: command.kind,
    sourceActorUuid: source.uuid,
    sourceItemId: receipt?.data?.sourceRef?.itemId ?? record?.sourceItemId ?? null,
    sceneUuid: command.sceneUuid,
    tokenUuid: anchorToken?.uuid ?? record?.tokenUuid ?? null,
    technicalActorUuid: technicalActor?.uuid ?? (policy.isCreature === true ? (anchorToken?.actorId ? globalThis.game?.actors?.get?.(anchorToken.actorId)?.uuid ?? record?.technicalActorUuid ?? null : record?.technicalActorUuid ?? null) : record?.technicalActorUuid ?? null),
    anchorTokenUuid: mode === "carried" ? bearer.uuid : (anchorToken?.uuid ?? record?.anchorTokenUuid ?? null),
    holderActorUuid: source.uuid,
    mode,
    position: point,
    revision,
    lastUseId: command.useId,
    epoch: record?.epoch ?? currentEpoch(),
  };

  const next = draftStore(store);
  next.records[key] = publicRecord(nextRecord);
  if (derived?.visibility?.hidden === true) next.undo.hidden[key] = true;
  next.undo.applied[operationKey(operationId)] = {
    status: "applied", revision, documentUuids,
    epoch: nextRecord.epoch, useId: command.useId, action: command.action,
  };
  next.undo.entries[operationKey(operationId)] = {
    useId: command.useId, action: command.action,
    before: before ? publicRecord(before) : null,
    documents: documentUuids.map(uuidValue => {
      const doc = docForUuid(uuidValue);
      return { uuid: uuidValue, id: doc?.id ?? uuidValue.split(".").pop(), type: doc?.documentName ?? (uuidValue.startsWith("Actor.") ? "Actor" : "Token") };
    }),
    epoch: before?.epoch ?? nextRecord.epoch,
  };
  delete next.undo.pending[operationKey(operationId)];

  await writeStore(source, next);
  return result("applied", command, logicalId, operationId, { revision, documentUuids, warnings });
}

function managedUuids(logicalId) {
  return [findManagedActor(logicalId)?.uuid, findManagedToken(logicalId)?.uuid].filter(Boolean);
}

/**
 * Receipt-bound commit.
 *
 * On an owning player's client this persists the confirmed intent and returns a
 * visible pending status; world documents are only created on the elected GM's
 * client, which reconstructs the operation from the persisted receipt (AC1, AC2).
 */
export async function commitDeployable(source, args = {}) {
  ensureRegistry();
  if (!source || typeof source !== "object" || !source.uuid) throw new Error("A source actor is required");
  if (!plain(args)) throw new Error("Commit arguments must be an object");
  const useId = requireString(args.useId, "useId");
  const kind = requireKey(args.kind, "kind");
  const key = requireKey(args.key);
  const action = requireAction(args.action);
  const previewKey = requireString(args.previewKey, "previewKey");

  const user = globalThis.game?.user;
  if (!user || typeof user !== "object") throw new Error("A connected user is required");
  if (user.isGM) {
    if (!isElectedGM()) throw new Error("Only the elected GM may commit deployable world documents");
  } else if (source.testUserPermission?.(user, "OWNER") !== true) {
    throw new Error("Only the source owner or the elected GM may commit a deployable operation");
  }

  // Receipt validation is a security gate: forged kind/action/key/source never
  // reaches a policy and never writes (AC2).
  const receipt = resolveReceipt(source, { useId, kind, key, action });
  const store = readStore(source);
  const record = Object.hasOwn(store.records, key) ? store.records[key] : null;
  const command = canonicalCommand(source, receipt, record);
  if (command.kind !== kind || command.key !== key || command.action !== action || command.useId !== useId) {
    throw new Error("The command does not match its persisted source receipt");
  }
  const logicalId = `${source.uuid}:${kind}:${key}`;
  const operationId = `${useId}:${logicalId}:${action}`;

  if (!isGM()) {
    requireMatchingPreviewPrefix(logicalId, command, previewKey);
    if (action === "undo" && record && Number(record.epoch) < currentEpoch()) {
      throw new Error(`Cannot undo ${key}: its encounter epoch ${record.epoch} is locked in the current window ${currentEpoch()}`);
    }
    const mapKey = operationKey(operationId);
    const applied = store.undo.applied[mapKey] ?? null;
    if (applied) {
      return result(applied.status === "undone" ? "undone" : "applied", command, logicalId, operationId, {
        revision: applied.revision ?? record?.revision ?? 0, documentUuids: applied.documentUuids ?? [],
      });
    }
    if (Object.hasOwn(store.undo.pending, mapKey)) {
      // Double click / replay of the same confirmed receipt: no second card, no
      // second write; the elected GM still processes the first intent once.
      return result("pending", command, logicalId, operationId, { revision: record?.revision ?? 0 });
    }
    if (record && record.lastUseId === useId) {
      return result("applied", command, logicalId, operationId, { revision: record.revision, documentUuids: managedUuids(logicalId) });
    }
    const next = draftStore(store);
    next.undo.pending[mapKey] = {
      useId, kind, key, action, logicalId, operationId, previewKey,
      sceneUuid: command.sceneUuid, anchorTokenUuid: command.anchorTokenUuid,
      point: command.point, mode: command.mode, expectedRevision: command.expectedRevision,
      epoch: currentEpoch(), requestedBy: user.id, at: worldTime(), status: "pending",
    };
    await writeStore(source, next);
    await postRelayRequest(source, command, logicalId);
    const status = globalThis.game?.users?.activeGM ? "pending" : "pending-no-gm";
    return result(status, command, logicalId, operationId, { revision: record?.revision ?? 0 });
  }

  // Elected GM: the whole confirmed geometry/mode must match the receipt. A
  // tampered receipt is a visible conflict, and its stale intent is cleared.
  if (previewKey !== fingerprint(logicalId, command)) {
    await clearPending(source, operationId);
    return result("conflict", command, logicalId, operationId, {
      conflicts: [{ code: "stale", message: "Stale deployable preview: the confirmed receipt changed before the elected GM committed it." }],
      revision: record?.revision ?? 0,
    });
  }
  if (action === "undo" && record && Number(record.epoch) < currentEpoch()) {
    throw new Error(`Cannot undo ${key}: its encounter epoch ${record.epoch} is locked in the current window ${currentEpoch()}`);
  }

  return serial(`${source.uuid}:${key}`, async () => {
    const fresh = readStore(source);
    const res = await applyOperation(source, command, receipt, logicalId, operationId, fresh);
    // A duplicate GM response or a stale/conflicting operation must not leave a
    // stale pending intent behind (R7). No-op when nothing is pending.
    await clearPending(source, operationId);
    return res;
  });
}
