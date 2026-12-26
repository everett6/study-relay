// Linked contributor accounts (Mom, Dad, Tutor, …): each person gets their own
// invite link (/linked#<token>) with independent permissions and revocation.
// Pure DOM via h() — zero innerHTML — so Settings can drop the section in as-is.
// Backward compatible: if the relay has no /api/linked/accounts yet, the section
// explains that instead of breaking Settings.
import { api } from "../core/store";
import { h, toast, confirmSheet } from "./dom";

export interface LinkedAccount {
  id: string;
  label: string;
  name: string;
  canAddTasks: boolean;
  canAddEvents: boolean;
  canViewSchedule: boolean;
  /** true = auto-scheduled; false = lands in the Inbox for approval. */
  autoSchedule: boolean;
  lastUsedAt: string;
  createdAt: string;
  revoked: boolean;
  token?: string;
}

export interface LinkedAccountDraft {
  label: string;
  canAddTasks: boolean;
  canAddEvents: boolean;
  canViewSchedule: boolean;
  autoSchedule: boolean;
}

export type LinkedAccountsResponse =
  | { supported: true; accounts: LinkedAccount[] }
  | { supported: false; accounts: []; error?: string };

type ApiFn = <T = unknown>(path: string, body?: unknown) => Promise<T>;
type DeleteFn = (path: string) => Promise<unknown>;

function boolField(r: Record<string, unknown>, ...keys: string[]): boolean {
  for (const k of keys) if (typeof r[k] === "boolean") return r[k] as boolean;
  return false;
}

function strField(r: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) if (typeof r[k] === "string" && r[k]) return r[k] as string;
  return "";
}

export function normalizeLinkedAccount(raw: unknown): LinkedAccount | null {
  if (typeof raw === "string") return raw ? { ...emptyDraft(raw), id: raw, name: raw, lastUsedAt: "", createdAt: "", revoked: false } : null;
  const r = (raw ?? {}) as Record<string, unknown>;
  const label = strField(r, "label", "name", "display_name", "displayName");
  const id = strField(r, "id") || label;
  if (!id && !label) return null;
  // auto_schedule defaults to Inbox approval (autoSchedule=false) unless the relay says otherwise.
  const autoSchedule = typeof r.auto_schedule === "boolean" ? r.auto_schedule
    : typeof r.autoSchedule === "boolean" ? r.autoSchedule : false;
  return {
    id: id || label,
    label: label || id,
    name: label || id,
    canAddTasks: boolField(r, "can_add_tasks", "canAddTasks"),
    canAddEvents: boolField(r, "can_add_events", "canAddEvents"),
    canViewSchedule: boolField(r, "can_view_schedule", "canViewSchedule"),
    autoSchedule,
    lastUsedAt: strField(r, "last_used_at", "lastUsedAt", "last_used", "lastSeenAt"),
    createdAt: strField(r, "created_at", "createdAt"),
    revoked: boolField(r, "revoked"),
    token: strField(r, "token") || undefined,
  };
}

export function normalizeLinkedAccounts(raw: unknown): LinkedAccount[] {
  const obj = raw as { accounts?: unknown; items?: unknown } | null;
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.accounts) ? obj.accounts : Array.isArray(obj?.items) ? obj.items : [];
  return list.map(normalizeLinkedAccount).filter((a): a is LinkedAccount => a !== null);
}

export function emptyDraft(label = ""): LinkedAccountDraft {
  return { label, canAddTasks: true, canAddEvents: true, canViewSchedule: true, autoSchedule: false };
}

export function draftToPayload(draft: LinkedAccountDraft): Record<string, unknown> {
  return {
    label: draft.label.trim(),
    can_add_tasks: draft.canAddTasks,
    can_add_events: draft.canAddEvents,
    can_view_schedule: draft.canViewSchedule,
    auto_schedule: draft.autoSchedule,
  };
}

export function validateLinkedDraft(draft: LinkedAccountDraft): string {
  if (!draft.label.trim()) return "Give this link a name, like Mom, Dad or Tutor.";
  if (draft.label.trim().length > 60) return "That name is a bit long (60 letters max).";
  return "";
}

/** The invite URL a contributor opens: /linked#<token> on the current origin. */
export function linkedInviteUrl(token: string, origin?: string): string {
  const base = origin ?? (typeof location !== "undefined" ? location.origin : "");
  return `${base}/linked#${token}`;
}

export function permissionSummary(a: LinkedAccount): string {
  const bits = [
    a.revoked && "revoked — link no longer works",
    a.canAddTasks && "can add tasks",
    a.canAddEvents && "can add events",
    a.canViewSchedule && "can view schedule",
  ].filter(Boolean) as string[];
  if (!bits.length) bits.push("no permissions yet");
  bits.push(a.autoSchedule ? "auto-scheduled" : "Inbox approval");
  return bits.join(" · ");
}

export function formatLastUsed(iso: string): string {
  if (!iso) return "never used";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

async function defaultDelete(path: string): Promise<unknown> {
  const headers: Record<string, string> = {};
  const tok = typeof localStorage !== "undefined" ? localStorage.getItem("relay_token") : null;
  if (tok) headers["X-Relay-Token"] = tok;
  const r = await fetch(path, { credentials: "same-origin", method: "DELETE", headers });
  const j = await r.json().catch(() => ({})) as { error?: string };
  if (!r.ok) throw new Error(j.error ?? `DELETE ${path} ${r.status}`);
  return j;
}

/** True when an error means the relay has no linked-accounts endpoint (404/405/501 or an explicit not-supported message). */
export function isUnsupportedLinkedAccountsError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /\b404\b|\b405\b|\b501\b|not (?:found|supported)|unsupported|no route|unknown (?:api )?route/i.test(msg);
}

/** GET /api/linked/accounts; 404/unsupported -> supported:false (no error), transient failures -> supported:false+error (retryable). */
export async function fetchLinkedAccounts(apiFn: ApiFn = api): Promise<LinkedAccountsResponse> {
  try {
    return { supported: true, accounts: normalizeLinkedAccounts(await apiFn("/api/linked/accounts")) };
  } catch (e) {
    if (isUnsupportedLinkedAccountsError(e)) return { supported: false, accounts: [] };
    return { supported: false, accounts: [], error: e instanceof Error ? e.message : String(e ?? "offline") };
  }
}

/** POST /api/linked/accounts — returns the created account (with its one-time token when the relay sends it). */
export async function createLinkedAccount(draft: LinkedAccountDraft, apiFn: ApiFn = api): Promise<LinkedAccount> {
  const err = validateLinkedDraft(draft);
  if (err) throw new Error(err);
  const raw = await apiFn<unknown>("/api/linked/accounts", draftToPayload(draft));
  const rawObj = (raw ?? {}) as Record<string, unknown>;
  const account = normalizeLinkedAccount(raw)
    ?? normalizeLinkedAccount(rawObj.account);
  if (!account) throw new Error("The relay created the link but sent back nothing usable.");
  if (!account.token) {
    const topTok = strField(rawObj, "token");
    if (topTok) account.token = topTok;
  }
  return account;
}

/** DELETE /api/linked/accounts/{id} — revokes just that one contributor. */
export async function revokeLinkedAccount(id: string, deleteFn: DeleteFn = defaultDelete): Promise<void> {
  await deleteFn(`/api/linked/accounts/${encodeURIComponent(id)}`);
}

export interface LinkedAccountsDeps {
  apiFn?: ApiFn;
  deleteFn?: DeleteFn;
  /** Confirm before revoke (defaults to confirmSheet); inject false in tests to skip. */
  confirmFn?: (title: string, message: string, yes: string) => Promise<boolean>;
  /** Origin used for invite URLs (defaults to location.origin). */
  origin?: string;
  onChanged?: (accounts: LinkedAccount[]) => void;
}

/**
 * Settings section: create a named contributor link, copy its invite URL,
 * see permissions + last-used, and revoke accounts independently.
 */
export function linkedAccountsSection(deps?: LinkedAccountsDeps): HTMLElement {
  const apiFn = deps?.apiFn ?? api;
  const deleteFn = deps?.deleteFn ?? defaultDelete;
  const origin = deps?.origin;

  const status = h("p", { class: "muted small linked-accounts-status", "aria-live": "polite" }, "Checking linked accounts…");
  const listEl = h("ul", { class: "linked-accounts-list" });
  const labelInput = h("input", {
    class: "linked-account-label-input", placeholder: "Name, e.g. Mom", "aria-label": "Contributor name",
  }) as HTMLInputElement;
  const permBox = (cls: string, checked?: boolean) =>
    h("input", { type: "checkbox", class: cls, ...(checked ? { checked: true } : {}) }) as HTMLInputElement;
  const tasksBox = permBox("linked-perm-tasks", true);
  const eventsBox = permBox("linked-perm-events", true);
  const scheduleBox = permBox("linked-perm-schedule", true);
  const autoBox = permBox("linked-perm-auto-schedule");
  const createBtn = h("button", { type: "button", class: "btn sm linked-account-create-btn" }, "Create link") as HTMLButtonElement;
  const inviteOut = h("input", {
    class: "linked-account-invite-url", readonly: true, hidden: true, "aria-label": "Invite link",
  }) as HTMLInputElement;
  const clearInvite = () => { inviteOut.value = ""; inviteOut.hidden = true; };
  // One-time tokens from just-created accounts: the relay never re-sends them
  // on list, so keep them here so "Copy invite link" works right after create.
  const freshTokens = new Map<string, string>();
  const retryBtn = h("button", { type: "button", class: "btn ghost sm linked-account-retry-btn", hidden: true }, "Retry") as HTMLButtonElement;

  const copyInvite = async (token: string) => {
    const url = linkedInviteUrl(token, origin);
    inviteOut.value = url;
    inviteOut.hidden = false;
    inviteOut.select();
    try {
      await navigator.clipboard?.writeText(url);
      toast("Invite link copied. Send it to them — anyone with it can use these permissions.", "ok");
    } catch {
      toast("Copy the link shown below and send it to them.", "info");
    }
  };

  const render = (accounts: LinkedAccount[]) => {
    listEl.replaceChildren(...accounts.map((a) => {
      const revoked = !!a.revoked;
      const tok = a.token ?? freshTokens.get(a.id);
      const copyBtn = h("button", {
        type: "button", class: "btn ghost sm linked-account-copy-btn",
        onclick: () => { if (tok) void copyInvite(tok); else toast("That link's token isn't shown again — revoke it and make a new one to re-share.", "warn"); },
      }, "Copy invite link");
      const revokeBtn = h("button", {
        type: "button", class: "btn danger sm linked-account-revoke-btn",
        onclick: async () => {
          const confirmFn = deps?.confirmFn ?? confirmSheet;
          try {
            const ok = await confirmFn(`Revoke ${a.label}'s link?`, "Anyone using that invite link will lose access right away. This can't be undone — make a new link if they need access again.", "Revoke link");
            if (!ok) return;
          } catch { return; }
          revokeBtn.disabled = true;
          try {
            await revokeLinkedAccount(a.id, deleteFn);
            freshTokens.delete(a.id);
            clearInvite();
            toast(`${a.label}'s link was revoked.`, "ok");
            await refresh();
          } catch (e) {
            revokeBtn.disabled = false;
            toast(`Couldn't revoke ${a.label}'s link: ${(e as Error).message}`, "warn");
          }
        },
      }, "Revoke");
      return h("li", { class: `linked-account-row${revoked ? " revoked" : ""}` },
        h("span", { class: "linked-account-name" }, a.label),
        revoked ? h("span", { class: "pill danger linked-account-revoked-badge" }, "Revoked") : null,
        h("span", { class: "muted small linked-account-permissions" }, permissionSummary(a)),
        h("span", { class: "muted small linked-account-last-used" }, `Last used: ${formatLastUsed(a.lastUsedAt)}`),
        revoked ? null : h("span", { class: "row wrap linked-account-actions" }, copyBtn, revokeBtn));
    }));
    deps?.onChanged?.(accounts);
  };

  let refreshSeq = 0;
  const refresh = async (preserveInvite = false) => {
    const seq = ++refreshSeq;
    if (!preserveInvite) clearInvite();
    retryBtn.hidden = true;
    const res = await fetchLinkedAccounts(apiFn);
    if (seq !== refreshSeq) return; // a newer refresh superseded this one
    if (!res.supported) {
      if (!res.error) {
        status.textContent = "Linked contributor accounts aren't on this relay yet — the classic parent link below still works.";
        createBtn.disabled = true;
      } else {
        status.textContent = `Couldn't check linked accounts (${res.error ?? "offline"}). Check your connection and try again.`;
        createBtn.disabled = true;
        retryBtn.hidden = false;
      }
      render([]);
      return;
    }
    createBtn.disabled = false;
    status.textContent = res.accounts.length
      ? "Each person has their own link. Revoking one never touches the others."
      : "No linked accounts yet. Make one for Mom, Dad, a tutor, …";
    render(res.accounts);
  };
  retryBtn.onclick = () => void refresh();

  createBtn.onclick = async () => {
    const draft: LinkedAccountDraft = {
      label: labelInput.value,
      canAddTasks: tasksBox.checked,
      canAddEvents: eventsBox.checked,
      canViewSchedule: scheduleBox.checked,
      autoSchedule: autoBox.checked,
    };
    const err = validateLinkedDraft(draft);
    if (err) { toast(err, "warn"); return; }
    createBtn.disabled = true;
    try {
      const account = await createLinkedAccount(draft, apiFn);
      labelInput.value = "";
      if (account.token) {
        freshTokens.set(account.id, account.token);
        await copyInvite(account.token);
      } else toast(`Link for ${account.label} created.`, "ok");
      await refresh(true);
    } catch (e) {
      toast(`Couldn't create that link: ${(e as Error).message}`, "warn");
    } finally { createBtn.disabled = false; }
  };

  void refresh();

  return h("div", { class: "stack tight linked-accounts-section" },
    h("h3", null, "Linked contributor accounts"),
    status,
    retryBtn,
    h("div", { class: "row wrap linked-account-create-row" }, labelInput, createBtn),
    h("div", { class: "stack tight linked-account-permissions-row" },
      h("label", { class: "check-line" }, tasksBox, " Can add tasks"),
      h("label", { class: "check-line" }, eventsBox, " Can add events"),
      h("label", { class: "check-line" }, scheduleBox, " Can view schedule"),
      h("label", { class: "check-line" }, autoBox, " Auto-schedule (off = needs Inbox approval)")),
    inviteOut,
    listEl);
}
