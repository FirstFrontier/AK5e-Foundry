/**
 * Owner-facing recipient action inbox (WP vanguard-subclasses-vsi, SPEC §2.3/§2.4).
 *
 * One surface for both the character sheet and the token menu: the same command, the same
 * canonical invitation projection, the same receipt and the same undo. Nothing is written
 * until the owner confirms one response in the dialog; Cancel resolves null.
 */
import {
  getVanguardRecipientActions, respondVanguardRecipientAction, undoVanguardRecipientAction,
} from "./vanguard-recipient-actions.mjs";

const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const newOperationId = () => globalThis.foundry?.utils?.randomID?.() ?? `recipient${Date.now()}`;

function choiceButtons(invitation) {
  return invitation.action.choices.map((choice, index) => ({
    action: `choice-${choice.value}`,
    label: choice.label,
    default: index === 0,
    callback: () => ({ choice: choice.value }),
  }));
}

/**
 * Respond from the sheet/token path. The caller has already confirmed; this wrapper is the
 * single bridge so both entry points produce the identical receipt.
 */
export async function respondFromSheet(actor, invitation, { choice, operationId = newOperationId(), overrideWarnings = [] } = {}) {
  if (!invitation || typeof invitation !== "object") throw new Error("Choose an open recipient action.");
  return respondVanguardRecipientAction(actor, {
    sourceActorUuid: invitation.sourceActorUuid, useId: invitation.useId, key: invitation.key,
    choice, operationId, confirmed: true, overrideWarnings,
  });
}

/** Undo from the sheet/token path (same receipt id as the original response). */
export async function undoFromSheet(actor, operationId) {
  return undoVanguardRecipientAction(actor, { operationId });
}

/** Read-only projection for the sheet panel: no dialogs, no writes. */
export function recipientActionRows(actor) {
  return getVanguardRecipientActions(actor).map(invitation => ({
    id: invitation.id,
    label: `${invitation.sourceActorName ?? "Source"}: ${invitation.action.label}`,
    kind: invitation.kind,
    key: invitation.key,
    useId: invitation.useId,
    choices: invitation.action.choices.map(choice => ({ ...choice })),
    warnings: [...invitation.warnings],
  }));
}

/**
 * Inbox dialog used by the character sheet and the token menu. Resolves the canonical reply
 * or null when cancelled. One dialog == one confirmation.
 */
export async function openVanguardRecipientInbox(actor) {
  if (!actor?.isOwner) throw new Error("Recipient actions are available to the Actor's owner.");
  const invitations = getVanguardRecipientActions(actor);
  if (!invitations.length) {
    return foundry.applications.api.DialogV2.wait({
      window: { title: `Recipient actions — ${actor.name}` }, rejectClose: false,
      content: `<p>There are no open recipient actions for ${esc(actor.name)}.</p>`,
      buttons: [{ action: "close", label: "Close" }],
    }).then(() => null);
  }
  const selected = await foundry.applications.api.DialogV2.wait({
    window: { title: `Recipient actions — ${actor.name}` }, position: { width: 620 }, rejectClose: false,
    content: `<section class="ak5e-recipient-inbox"><p>Respond once per invitation. Accepting charges at most one Reaction from the source-restricted budget; declining consumes nothing. No dice are rolled here.</p>${invitations.map((invitation, index) => `<fieldset data-invitation="${index}"><legend>${esc(invitation.sourceActorName ?? "Source")} — ${esc(invitation.action.label)}</legend>${invitation.warnings.length ? `<ul role="status">${invitation.warnings.map(warning => `<li>${esc(warning)}</li>`).join("")}</ul>` : ""}<p>Use <code>${esc(invitation.useId)}</code> · key <code>${esc(invitation.key)}</code></p></fieldset>`).join("")}</section>`,
    buttons: [...choiceButtons(invitations[0]), { action: "cancel", label: "Cancel", callback: () => false }],
  });
  if (!selected || typeof selected !== "object") return null;
  const reply = await respondFromSheet(actor, invitations[0], { choice: selected.choice });
  ui.notifications?.info?.(`Recipient response recorded: ${reply.choice}.`);
  return reply;
}

/** Undo menu: lists the recipient's recorded responses. */
export async function openVanguardRecipientUndo(actor) {
  if (!actor?.isOwner) throw new Error("Recipient actions are available to the Actor's owner.");
  const rows = recipientActionRows(actor);
  const selected = await foundry.applications.api.DialogV2.wait({
    window: { title: `Undo a recipient response — ${actor.name}` }, rejectClose: false,
    content: rows.length ? `<label>Response <select name="operation">${rows.map(row => `<option value="${esc(row.id)}">${esc(row.label)}</option>`).join("")}</select></label><p>Undo refunds the one Reaction that response charged and never touches later unrelated changes.</p>`
      : `<p>No open recipient actions are recorded.</p>`,
    buttons: [{ action: "undo", label: "Undo response", callback: (_event, button) => button.form?.elements?.operation?.value ?? false, default: true },
      { action: "cancel", label: "Cancel", callback: () => false }],
  });
  if (!selected) return null;
  return undoFromSheet(actor, selected);
}
