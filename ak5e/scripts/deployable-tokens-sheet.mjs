/**
 * Deployable-token controls: sheet, token menu and token HUD (WP vanguard-stp-01).
 *
 * Owner addendum 2026-11-04: every deployable is placed from the actor sheet AND
 * from the token menu, the aura/anchor follows the selected token, and pickup
 * returns the aura to the bearer token. The six controls are Place, Move /
 * Reposition, Pick up, Replant, Repair setup and Undo.
 *
 * The controls never write on their own: each opens the shared preview, asks the
 * owner to confirm, and only then calls the receipt-bound commit in
 * `deployable-tokens.mjs`. Cancel/close writes nothing (WORKFLOW §3.1).
 */

import { previewDeployable, commitDeployable, registerDeployableDragHandler } from "./deployable-tokens.mjs";

const LABELS = {
  place: "Place",
  move: "Move / Reposition",
  pickup: "Pick up",
  replant: "Replant",
  repair: "Repair setup",
  undo: "Undo",
};
const ICONS = {
  place: "fa-solid fa-flag",
  move: "fa-solid fa-arrows-up-down-left-right",
  pickup: "fa-solid fa-hand",
  replant: "fa-solid fa-location-dot",
  repair: "fa-solid fa-screwdriver-wrench",
  undo: "fa-solid fa-rotate-left",
};
const ORDER = ["place", "move", "pickup", "replant", "repair", "undo"];

let sheetGame = null;
let sheetRegistered = false;
const providers = [];

/**
 * Consumers (WP04 Standard first) register how an actor maps to a deployable
 * identity before any record exists. The provider is a pure read: it returns
 * `{kind, key}` or null and never mutates the actor.
 */
export function registerDeployableSheetProvider(provider) {
  if (typeof provider !== "function") return;
  if (!providers.includes(provider)) providers.push(provider);
}

const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

/** A caller-confirmed destination must be finite scene coordinates, else rejected. */
function confirmedPointFrom(value) {
  if (!plain(value)) return null;
  const { x, y } = value;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function userCanControl(source) {
  const user = globalThis.game?.user;
  if (!source || !user) return false;
  if (user.isGM) return true;
  return source.testUserPermission?.(user, "OWNER") === true;
}

function recordsFor(source) {
  const records = source?.flags?.ak5e?.deployables?.records;
  return plain(records) ? records : {};
}

function sourceForToken(token) {
  const marker = token?.flags?.ak5e?.deployable ?? token?.getFlag?.("ak5e", "deployable");
  if (!plain(marker)) return token?.actor ?? null;
  const actorId = String(marker.sourceActorUuid ?? "").replace(/^Actor\./, "");
  const actors = globalThis.game?.actors;
  if (!actors) return null;
  return actors.get?.(actorId)
    ?? Array.from(actors.values()).find(actor => actor.uuid === marker.sourceActorUuid)
    ?? null;
}

function identityFor(source, token) {
  const record = recordFor(source, token);
  if (record?.kind && record?.key) return { kind: record.kind, key: record.key };
  const marker = token?.flags?.ak5e?.deployable ?? token?.getFlag?.("ak5e", "deployable");
  if (marker?.kind && marker?.key) return { kind: marker.kind, key: marker.key };
  for (const provider of providers) {
    try {
      const identity = provider(source);
      if (identity?.kind && identity?.key) return { kind: identity.kind, key: identity.key };
    } catch { /* providers are read-only hints */ }
  }
  return null;
}

function sourceTokenFor(source, scene) {
  const tokens = scene?.tokens ? Array.from(scene.tokens.values()) : [];
  return tokens.find(doc => doc.actorId === source?.id || doc.actor?.id === source?.id) ?? null;
}

function sceneFor(source, token, record) {
  if (token?.parent?.uuid) return token.parent;
  const canvasScene = globalThis.canvas?.scene ?? null;
  if (canvasScene && record?.sceneUuid && canvasScene.uuid !== record.sceneUuid) return canvasScene;
  if (canvasScene) return canvasScene;
  return globalThis.game?.scenes?.current ?? null;
}

function tokenFromArgs(args) {
  for (const arg of args) {
    if (!arg || typeof arg !== "object") continue;
    if (arg.documentName === "Token") return arg;
    if (arg.document?.documentName === "Token") return arg.document;
    if (arg.object?.documentName === "Token") return arg.object;
    if (arg.object?.document?.documentName === "Token") return arg.object.document;
  }
  return null;
}

function actorFromArgs(args) {
  for (const arg of args) {
    if (!arg || typeof arg !== "object") continue;
    if (arg.documentName === "Actor") return arg;
    if (arg.document?.documentName === "Actor") return arg.document;
    if (arg.actor?.documentName === "Actor") return arg.actor;
  }
  return null;
}

function recordFor(source, token) {
  const records = recordsFor(source);
  const marker = token?.flags?.ak5e?.deployable ?? null;
  if (marker?.key != null && Object.hasOwn(records, marker.key)) return records[marker.key];
  const keys = Object.keys(records);
  return keys.length ? records[keys[0]] : null;
}

function latestReceiptEntry(source, kind, key, action) {
  const ledger = source?.flags?.ak5e?.vanguardUses?.undo;
  if (!Array.isArray(ledger)) return null;
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const dep = ledger[i]?.data?.deployable;
    if (dep && dep.kind === kind && dep.key === key && dep.action === action) return ledger[i];
  }
  return null;
}

function latestUseId(source, kind, key, action) {
  const entry = latestReceiptEntry(source, kind, key, action);
  if (entry) return entry.id;
  const ledger = source?.flags?.ak5e?.vanguardUses?.undo;
  return action === "undo" && Array.isArray(ledger) ? ledger.at(-1)?.id ?? null : null;
}

/** Receipt entry for an explicitly stated useId, constrained to the same op. */
function receiptEntryById(source, useId, kind, key, action) {
  const ledger = source?.flags?.ak5e?.vanguardUses?.undo;
  if (!Array.isArray(ledger) || typeof useId !== "string" || !useId) return null;
  const entry = ledger.find(item => item?.id === useId) ?? null;
  const dep = entry?.data?.deployable;
  if (!plain(dep) || dep.kind !== kind || dep.key !== key || dep.action !== action) return null;
  return entry;
}

const samePoint = (a, b) => plain(a) && plain(b)
  && typeof a.x === "number" && typeof a.y === "number"
  && typeof b.x === "number" && typeof b.y === "number"
  && Number.isFinite(a.x) && Number.isFinite(a.y)
  && Number.isFinite(b.x) && Number.isFinite(b.y)
  && a.x === b.x && a.y === b.y;

function mintUseId() {
  try {
    const rid = globalThis.foundry?.utils?.randomID?.();
    if (typeof rid === "string" && rid.trim()) return rid;
  } catch { /* fall through to the local mint */ }
  return `drag-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`;
}

function ledgerEpoch() {
  const n = Number(globalThis.game?.settings?.get?.("ak5e", "encounterEpoch"));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/**
 * Persist a confirmed NEW drag destination as a superseding move intent BEFORE
 * the GM commit, so the commit reads the confirmed dest instead of a stale
 * stored point. Idempotent by useId: an already-recorded intent is reused.
 */
async function persistMoveIntent(source, { kind, key, useId, mode, sceneUuid, anchorTokenUuid, point, expectedRevision, sourceItemId }) {
  const ak5e = source?.flags?.ak5e;
  if (!ak5e || typeof ak5e !== "object") throw new Error("Deployable: the source actor cannot record a move intent.");
  const ledger = ak5e.vanguardUses ??= { data: {}, undo: [] };
  if (!Array.isArray(ledger.undo)) ledger.undo = [];
  if (!ledger.undo.some(entry => entry?.id === useId)) {
    ledger.undo.push({
      id: useId, status: "active", title: `move ${kind}:${key}`, epoch: ledgerEpoch(),
      data: {
        sourceRef: { actorUuid: source.uuid, itemId: sourceItemId ?? null },
        deployable: {
          useId, kind, key, action: "move", mode, sceneUuid,
          anchorTokenUuid: anchorTokenUuid ?? null,
          point: { x: point.x, y: point.y }, expectedRevision,
        },
      },
    });
  }
  await source.update({ "flags.ak5e.vanguardUses": ledger });
  return useId;
}

function summaryContent(action, preview, { kind, key }) {
  const lines = [`<p><strong>${LABELS[action]}</strong> — ${escapeHtml(kind)} <code>${escapeHtml(key)}</code></p>`];
  if (Array.isArray(preview?.warnings) && preview.warnings.length) {
    lines.push("<p>Warnings:</p><ul>");
    for (const warning of preview.warnings) {
      lines.push(`<li>${escapeHtml(typeof warning === "string" ? warning : warning?.message ?? "")}</li>`);
    }
    lines.push("</ul>");
  }
  if (Array.isArray(preview?.conflicts) && preview.conflicts.length) {
    lines.push("<p>Conflicts:</p><ul>");
    for (const conflict of preview.conflicts) lines.push(`<li>${escapeHtml(conflict?.message ?? String(conflict))}</li>`);
    lines.push("</ul>");
  }
  lines.push("<p>Nothing changes unless you confirm. Cancel leaves documents, positions and flags untouched.</p>");
  return lines.join("");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

async function askConfirm(action, preview, identity) {
  const content = summaryContent(action, preview, identity);
  const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
  try {
    if (typeof DialogV2?.confirm === "function") {
      return await DialogV2.confirm({
        window: { title: `${LABELS[action]} — ${identity.kind}` },
        content, modal: true, rejectClose: false,
        yes: { label: "Confirm" }, no: { label: "Cancel" },
      });
    }
    if (typeof globalThis.Dialog?.confirm === "function") {
      return await globalThis.Dialog.confirm({ title: `${LABELS[action]} — ${identity.kind}`, content, yes: () => true, no: () => false, defaultYes: false });
    }
  } catch {
    return false;
  }
  return false;
}

async function runSheetAction(action, source, context = {}) {
  if (!source || !userCanControl(source)) return { status: "denied" };
  const token = context?.token ?? context?.object?.document ?? null;
  const record = recordFor(source, token);
  const identity = identityFor(source, token) ?? { kind: context?.kind, key: context?.key };
  const kind = identity?.kind ?? null;
  const key = identity?.key ?? null;
  if (!kind || !key) return { status: "no-deployable" };
  const scene = sceneFor(source, token, record);
  const statedEntry = context?.useId ? receiptEntryById(source, context.useId, kind, key, action) : null;
  const receiptCommand = statedEntry?.data?.deployable
    ?? latestReceiptEntry(source, kind, key, action)?.data?.deployable ?? null;
  const sceneUuid = receiptCommand?.sceneUuid ?? token?.parent?.uuid ?? record?.sceneUuid ?? scene?.uuid ?? null;
  if (!sceneUuid) return { status: "no-scene" };
  // A caller-confirmed point (HUD/drag destination) is authoritative for a NEW
  // move. The persisted receipt supplies only the idempotency key (useId) and
  // the expected revision below; its recorded point must never replace the
  // confirmed destination (stale-receipt-as-authority).
  let confirmedPoint = null;
  if (context?.point != null) {
    confirmedPoint = confirmedPointFrom(context.point);
    if (!confirmedPoint) return { status: "rejected", message: "Deployable: the confirmed destination is not a finite {x,y} point." };
  }
  const bearer = token ?? sourceTokenFor(source, scene);
  const point = confirmedPoint
    ?? receiptCommand?.point
    ?? receiptCommand?.destination
    ?? record?.position
    ?? (token ? { x: token.x ?? 0, y: token.y ?? 0 } : record?.position ?? (bearer ? { x: bearer.x ?? 0, y: bearer.y ?? 0 } : null));
  // The live token is the anchor authority; a persisted receipt anchor is only
  // a fallback for token-less (sheet button) invocations.
  const anchorUuid = token?.uuid ?? receiptCommand?.anchorTokenUuid ?? record?.anchorTokenUuid ?? null;
  const mode = receiptCommand?.mode ?? (action === "pickup" ? "carried" : "planted");
  // The live record revision anchors the new operation: a stale receipt's
  // revision must never replace what the owner sees and drags from. A genuine
  // race (record advanced between preview and commit) still conflicts honestly
  // at commit, where the persisted receipt is rechecked.
  const expectedRevision = record?.revision ?? receiptCommand?.expectedRevision ?? 0;

  let preview;
  try {
    preview = await previewDeployable(source, {
      kind, key, action, sceneUuid, mode,
      anchorTokenUuid: anchorUuid,
      point, expectedRevision,
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    globalThis.ui?.notifications?.warn?.(`Deployable: ${message}`);
    return { status: "rejected", message };
  }
  const confirmed = await askConfirm(action, preview, { kind, key });
  if (!confirmed) return { status: "cancelled" };

  let useId = context?.useId ?? latestUseId(source, kind, key, action);
  if (action === "move" && confirmedPoint) {
    const receiptPoint = receiptCommand?.point ?? receiptCommand?.destination ?? null;
    const receiptRev = receiptCommand?.expectedRevision ?? record?.revision ?? 0;
    // Reuse the persisted receipt only when it already records this exact
    // confirmed destination at the current revision. Otherwise persist the
    // confirmed destination as a new superseding move intent BEFORE the GM
    // commit, so the commit reads the confirmed dest, not a stale stored
    // point (the dual-write the Luna re-review caught).
    const fresh = useId && receiptPoint && samePoint(receiptPoint, confirmedPoint) && receiptRev === expectedRevision;
    if (!fresh) {
      try {
        const minted = mintUseId();
        await persistMoveIntent(source, {
          kind, key, useId: minted, mode, sceneUuid,
          anchorTokenUuid: anchorUuid, point: confirmedPoint,
          expectedRevision, sourceItemId: record?.sourceItemId ?? null,
        });
        useId = minted;
      } catch (error) {
        const message = String(error?.message ?? error);
        globalThis.ui?.notifications?.warn?.(`Deployable: ${message}`);
        return { status: "rejected", message };
      }
    }
  }
  if (!useId) {
    globalThis.ui?.notifications?.warn?.("Deployable: confirm this from the source feature use first.");
    return { status: "no-receipt", message: "Confirm this deployment from the source feature use first." };
  }
  try {
    return await commitDeployable(source, { useId, kind, key, action, previewKey: preview.fingerprint });
  } catch (error) {
    const message = String(error?.message ?? error);
    globalThis.ui?.notifications?.warn?.(`Deployable: ${message}`);
    return { status: "rejected", message };
  }
}

function entryFor(action, source, token) {
  const entry = {
    action: `ak5eDeployable${action[0].toUpperCase()}${action.slice(1)}`,
    icon: ICONS[action],
    label: LABELS[action],
    ownership: "OWNER",
  };
  const invoke = (event, context) => runSheetAction(action, source, { token, ...(plain(context) ? context : {}) });
  entry.callback = invoke;
  entry.onClick = invoke;
  return entry;
}

/** Owner-visible controls; non-owners get none (public read-only card). */
function controlsFor(source, token = null) {
  if (!userCanControl(source)) return [];
  return ORDER.map(action => entryFor(action, source, token));
}

function deployableSources() {
  const actors = globalThis.game?.actors;
  if (!actors) return [];
  return Array.from(actors.values()).filter(actor => {
    const records = recordsFor(actor);
    if (Object.keys(records).length) return true;
    return Array.from(actor.items?.values?.() ?? []).some(item => /battle-standard/i.test(String(item?.flags?.ak5e?.chapterThreeId ?? "")));
  });
}

function renderDeployableSheet(app, element) {
  const actor = app?.document?.documentName === "Actor" ? app.document : app?.actor ?? null;
  if (!actor || typeof element?.querySelector !== "function") return;
  const records = recordsFor(actor);
  if (!Object.keys(records).length && !deployableSources().includes(actor) && !identityFor(actor, null)) return;
  const root = element.querySelector(".window-content") ?? element;
  if (!root || typeof root.querySelector !== "function") return;
  root.querySelectorAll(".ak5e-deployable-controls").forEach(section => section.remove());
  const doc = element.ownerDocument ?? globalThis.document;
  if (!doc?.createElement) return;
  const section = doc.createElement("section");
  section.className = "ak5e-deployable-controls";
  section.style.position = "relative";
  section.style.zIndex = "5";
  section.style.background = "rgba(20, 20, 24, 0.92)";
  section.style.padding = "6px 8px";
  section.style.borderRadius = "4px";
  section.style.display = "flex";
  section.style.flexWrap = "wrap";
  section.style.gap = "4px";
  section.style.alignItems = "center";
  const heading = doc.createElement("h3");
  heading.textContent = "Deployable";
  section.append(heading);
  for (const entry of controlsFor(actor)) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "ak5e-deployable-control";
    button.dataset.action = entry.action;
    button.textContent = entry.label;
    button.style.position = "relative";
    button.style.zIndex = "6";
    button.addEventListener("click", event => { void entry.callback(event, { token: null }); });
    section.append(button);
  }
  const header = root.querySelector(".sheet-header");
  if (header && typeof header.insertAdjacentElement === "function") header.insertAdjacentElement("afterend", section);
  else root.prepend(section);
}

function renderDeployableHUD(app, element) {
  const token = app?.object?.document ?? app?.object;
  if (token?.documentName !== "Token" || typeof element?.querySelector !== "function") return;
  const source = sourceForToken(token);
  if (!source || !userCanControl(source)) return;
  element.querySelectorAll(".ak5e-deployable-hud-button").forEach(node => node.remove());
  const doc = element.ownerDocument ?? globalThis.document;
  if (!doc?.createElement) return;
  const target = element.querySelector(".col.right, .right, .token-hud") ?? element;
  if (!target || typeof target.append !== "function") return;
  for (const entry of controlsFor(source, token)) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "ak5e-deployable-hud-button";
    button.dataset.action = entry.action;
    button.textContent = entry.label;
    button.addEventListener("click", event => { void entry.callback(event, { token }); });
    target.append(button);
  }
}

/** Tolerant header-control hook: pushes the six controls into a controls array. */
function headerControls(...args) {
  const token = tokenFromArgs(args);
  const source = (token ? sourceForToken(token) : null) ?? actorFromArgs(args);
  if (!source || !userCanControl(source)) return undefined;
  const entries = controlsFor(source, token);
  let pushed = false;
  for (const arg of args) {
    if (Array.isArray(arg)) { arg.push(...entries); pushed = true; continue; }
    if (plain(arg) && Array.isArray(arg.actions)) { arg.actions.push(...entries); pushed = true; }
  }
  return pushed ? entries : undefined;
}

function tokenContextOptions(token, options) {
  const source = sourceForToken(token);
  if (!source || !userCanControl(source)) return;
  const entries = controlsFor(source, token);
  if (Array.isArray(options)) { options.push(...entries); return; }
  if (plain(options) && !options.documentName) {
    for (const entry of entries) {
      options[entry.action] = { name: entry.label, label: entry.label, icon: entry.icon, callback: entry.callback, ownership: "OWNER" };
    }
  }
}

/**
 * Register the sheet and token-menu surfaces once per game. Called by the parent
 * wiring (P-WIRE-01); safe to call from a reloaded module copy.
 */
export function registerDeployableSheetControls() {
  const game = globalThis.game ?? null;
  if (sheetGame === game && sheetRegistered) return;
  sheetGame = game;
  sheetRegistered = true;
  if (typeof globalThis.Hooks?.on !== "function") return;
  Hooks.on("renderActorSheetV2", renderDeployableSheet);
  Hooks.on("renderTokenHUD", renderDeployableHUD);
  Hooks.on("getHeaderControlsApplicationV2", headerControls);
  Hooks.on("getTokenContextOptions", tokenContextOptions);
  Hooks.on("getActorContextOptions", headerControls);
  // A denied raw drag re-issues through the same preview → confirm → receipt
  // commit path; P-WIRE owns the canvas wiring that records the move receipt.
  registerDeployableDragHandler((token, destination) => {
    const source = sourceForToken(token);
    if (!source || !userCanControl(source)) return { status: "denied" };
    return runSheetAction("move", source, { token, point: destination });
  });
}
