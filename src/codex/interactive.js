// One owner, one turn. The ledger and partial answers live only in this process.
// Public ids are random per question/approval. Protocol ids can be 0, repeat on
// another connection, or be shared by every question of a single reverse RPC.
import { randomUUID } from "node:crypto";
import { interactiveApproval } from "./host.js";

const MAX_PENDING = 16;
const MAX_DETAIL_BYTES = 3072;
const MAX_OPERATIONS = 4096;
export const MAX_INPUT_BYTES = 8192;
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 256;
const refused = (reason) => ({ ok: false, reason });
const sensitive = /(?:\b(?:bearer\s+|sk-[\w-]{8,}|gh[pousr]_\w+|(?:access[_-]?token|api[_-]?key|password|secret|authorization|token|account[_-]?id|user[_-]?id|email)["']?\s*[:=])|[\w.+-]+@[\w.-]+\.[a-z]{2,})/i;

export function validText(text) {
  return typeof text === "string" && Boolean(text.trim()) && !text.includes("\0")
    && Buffer.byteLength(text) <= MAX_INPUT_BYTES && !sensitive.test(text);
}

function questionView(q) {
  return { question: q?.question ?? q?.title, header: q?.header, options: q?.options, isOther: q?.isOther };
}

function safeDetails(view) {
  const json = JSON.stringify(view);
  return Buffer.byteLength(json) <= MAX_DETAIL_BYTES && !sensitive.test(json);
}

export class TurnControl {
  #pending = new Map();
  #rpc = new Map();
  #seen = new Set();
  #async = new Set();
  #operations = new Set();
  #submitted = new Set();
  #lifetime = new AbortController();
  #steering = false;

  constructor({ runId, timeoutMs, checkpoint, emit }) {
    this.runId = runId;
    this.timeoutMs = timeoutMs;
    this.checkpoint = checkpoint;
    this.emit = emit;
    this.active = false;
  }

  begin({ threadId, turnId, client, record, stop, tracker, deadline }) {
    Object.assign(this, { threadId, turnId, client, record, stop, tracker, deadline });
    this.active = true;
    this.#publish();
  }

  #event(action, detail = {}) {
    this.emit("control", { runId: this.runId, turnId: this.turnId, action, ...detail });
  }

  #snapshot(details) {
    const pending = Array.from(this.#pending.values(), ({ meta, view }) => details ? { ...meta, ...view } : meta);
    const state = pending.some((p) => p.kind === "approval") ? "waiting_for_approval"
      : pending.some((p) => p.kind === "userInput") ? "waiting_for_input" : "running";
    return { state, pending, controlActive: this.active };
  }

  #publish() {
    this.checkpoint(this.#snapshot(false));
  }

  // In particular, never show a partial command and then let it be approved.
  #add(group, items) {
    if (!items.length || items.length + this.#pending.size > MAX_PENDING || !items.every(({ view }) => safeDetails(view))) return false;
    const until = Math.min(Date.now() + this.timeoutMs, this.deadline);
    const expiresAt = new Date(until).toISOString();
    group.ids = new Set();
    group.until = until;
    const tick = () => {
      if (until <= Date.now()) this.#expire();
      else group.timer = setTimeout(tick, until - Date.now());
    };
    group.timer = setTimeout(tick, Math.max(0, until - Date.now()));
    for (const { key, view } of items) {
      const meta = { id: randomUUID(), kind: group.kind, threadId: this.threadId, turnId: this.turnId, expiresAt };
      group.ids.add(meta.id);
      this.#pending.set(meta.id, { group, key, view, meta });
      this.#event("pending", { id: meta.id, kind: group.kind, expiresAt });
    }
    this.#publish();
    return true;
  }

  #release(group) {
    clearTimeout(group.timer);
    for (const id of group.ids) this.#pending.delete(id);
    if (group.kind !== "asyncQuestion") this.#rpc.delete(group.requestId);
  }

  #record(group, reason, allow = false) {
    if (group.kind === "approval") {
      const entry = group.approval.entry(allow, reason === "sent" ? "interactive" : `interactive:${reason}`);
      this.record.permissions.push(entry);
      this.emit("permission", entry);
    } else {
      group.entry.resolution = reason === "sent" ? "answered" : reason;
      group.entry.interactive = true;
      this.emit("question", group.entry);
    }
  }

  #expire() {
    if (!this.active) return;
    const now = Date.now();
    if (now >= this.deadline) return this.stop("timeout");
    for (const { group } of this.#pending.values()) {
      if (group.until > now) continue;
      this.#event("expired", { kind: group.kind });
      if (group.kind !== "asyncQuestion") return this.stop("timeout");
      this.#release(group);
      this.#record(group, "expired");
      this.#publish();
    }
  }

  reverse(message) {
    const { id, method, params: p = {} } = message;
    // A duplicate id must not answer (and thereby cancel) the first RPC.
    if (this.#seen.has(id) || !(Number.isSafeInteger(id) || validId(id))) return;
    this.#seen.add(id);
    if (!this.active || p.threadId !== this.threadId || p.turnId !== this.turnId || !validId(p.itemId)) {
      this.#event("wrong-route");
      return this.client.respondError(id, -32600, "Request does not match the active turn");
    }
    let group;
    let items;
    if (method === "item/tool/requestUserInput") {
      const questions = Array.isArray(p.questions) ? p.questions : [];
      const supported = (p.isBlocking === true || p.isBlocking === undefined)
        && questions.length <= MAX_PENDING && questions.every((q) => validId(q?.id) && q.isSecret === false && typeof q.question === "string")
        && new Set(questions.map((q) => q.id)).size === questions.length;
      items = supported ? questions.map((q) => ({ key: q.id, view: questionView(q) })) : [];
      const entry = { requestId: id, threadId: this.threadId, kind: "userInput", toolName: "request_user_input", questions: [], resolution: "pending" };
      this.record.questions.push(entry);
      group = { kind: "userInput", requestId: id, answers: new Map(), entry };
    } else {
      const approval = interactiveApproval(message, this.tracker.toolCall(p.itemId)?.input?.changes);
      group = { kind: "approval", requestId: id, approval };
      items = [{ view: approval.view }];
    }
    if (!this.#add(group, items)) {
      this.#event("unsupported", { kind: group.kind });
      this.#record(group, "unsupported");
      return this.client.respond(id, group.approval?.reply(false) ?? { answers: {} });
    }
    if (group.entry) group.entry.questions = items.map(({ key, view }) => ({ id: key, ...view }));
    this.#rpc.set(id, group);
  }

  resolved({ threadId, requestId }) {
    if (threadId !== this.threadId) return;
    this.#seen.add(requestId);
    const group = this.#rpc.get(requestId);
    if (!group) return;
    this.#release(group);
    this.#record(group, "withdrawn");
    this.#publish();
  }

  asyncQuestion(item, entry) {
    if (!this.active || item.delivery !== "async" || !validId(item.id) || this.#async.has(item.id)) return;
    this.#async.add(item.id);
    const questions = item.questions;
    const supported = Array.isArray(questions) && questions.length <= MAX_PENDING
      && questions.every((q) => typeof q?.title === "string" && !q.isSecret);
    if (supported && this.#add({ kind: "asyncQuestion", entry, resolutions: [] }, questions.map((q) => ({ view: questionView(q) })))) {
      entry.resolution = "pending";
    } else {
      entry.questions = [];
      entry.resolution = "unsupported";
    }
    return true;
  }

  finish(reason) {
    if (!this.active) return;
    this.active = false;
    this.#lifetime.abort();
    for (const group of new Set(Array.from(this.#pending.values(), (p) => p.group))) {
      this.#release(group);
      this.#record(group, reason);
      // Interrupt went out first. If the RPC is still pending, grant nothing.
      if ((reason === "timeout" || reason === "stopped") && group.kind !== "asyncQuestion") {
        this.client.respond(group.requestId, group.approval?.reply(false) ?? { answers: {} });
      }
    }
    this.#publish();
  }

  async handle({ runId, threadId, turnId, opId, deadline, command, id, text }) {
    this.#expire();
    if (!this.active || runId !== this.runId || threadId !== this.threadId || turnId !== this.turnId) return refused("inactive-turn");
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return refused("expired");
    if (command === "status") return { ok: true, ...this.#snapshot(true) };
    if (this.#operations.has(opId) || this.#operations.size >= MAX_OPERATIONS) return refused("duplicate-or-limit");
    this.#operations.add(opId);
    if (command === "steer" || command === "answer") {
      if (!validText(text)) return refused("invalid-text");
    } else if (!["approve", "deny"].includes(command) || text !== undefined) return refused("invalid-command");
    if (command === "steer" && id === undefined) return this.#steer(text);
    const item = this.#pending.get(id);
    if (!item) return refused("not-pending");
    const { group, key, view } = item;
    const allow = command === "approve";
    if ((group.kind === "approval") !== (command !== "answer")) return refused("wrong-kind");
    if (allow && !view.canApprove) return refused("approval-unavailable");
    if (group.kind === "asyncQuestion" && this.#steering) return refused("steer-busy");

    // Claim synchronously. No second client can answer during an async write.
    group.ids.delete(id);
    this.#pending.delete(id);
    if (text !== undefined) this.#submitted.add(text);
    if (group.kind === "userInput") group.answers.set(key, { answers: [text] });
    if (!group.ids.size) this.#release(group);
    this.#publish();
    if (group.kind === "asyncQuestion") {
      const ack = await this.#steer(`Reply to "${view.question}": ${text}`);
      group.resolutions.push(ack.ok ? "steer_accepted" : ack.reason);
      if (!group.ids.size) this.#record(group, group.resolutions.find((r) => r !== "steer_accepted") ?? "steer_accepted");
      return ack;
    }
    if (group.ids.size) {
      this.#event("staged", { id });
      return { ok: true, status: "staged" };
    }
    const result = group.approval?.reply(allow) ?? { answers: Object.fromEntries(group.answers) };
    const sent = await new Promise((resolve) => {
      this.client.respond(group.requestId, result, (error) => resolve(!error));
    });
    this.#record(group, sent ? "sent" : "write-failed", sent && allow);
    this.#event(sent ? "sent" : "write-failed", { id });
    return sent ? { ok: true, status: "sent" } : refused("delivery-unknown");
  }

  async #steer(text) {
    if (this.#steering) return refused("steer-busy");
    this.#steering = true;
    this.#submitted.add(text);
    this.#event("steer-requested");
    let result;
    try {
      const ack = await this.client.request("turn/steer", {
        threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: "text", text, text_elements: [] }],
      }, { timeoutMs: 5000, signal: this.#lifetime.signal });
      result = ack?.turnId === this.turnId ? { ok: true, status: "accepted" } : refused("ack-mismatch");
    } catch (error) {
      // Error text and data can quote the user's input. Never forward either.
      result = refused(error.kind === "protocol" ? "steer-rejected" : "delivery-unknown");
    } finally {
      this.#steering = false;
    }
    this.#event(result.ok ? "steer-accepted" : result.reason);
    return result;
  }

  // Defense in depth for literal echoes in model/tool output. The underlying
  // Codex thread is outside the bridge, so control input must still be non-secret.
  redact(value) {
    if (typeof value !== "string") return value;
    if (sensitive.test(value)) return "<redacted>";
    for (const text of this.#submitted) {
      if (value === text || (text.length >= 4 && value.includes(text))) return "<redacted>";
    }
    return value;
  }

  // Leave protocol enums and routing fields alone even when someone answers
  // "allow" or "completed". Scrub free-form fields before any reporter sees them.
  sanitize(value, key = "") {
    if (Array.isArray(value)) return value.map((item) => this.sanitize(item, key));
    if (value && typeof value === "object") {
      if (value.isSecret) return { isSecret: true };
      if (value.type === "userMessage") return { ...value, text: "<redacted>" };
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, this.sanitize(item, name)]));
    }
    if (/(?:token|email|accountId|userId|apiKey|authorization|password|secret)$/i.test(key) && typeof value === "string") return "<redacted>";
    if (/^(?:schema|state|type|status|kind|decision|decidedBy|resolution|resultType|stopReason|action|method|direction|id|runId|turnId|threadId|sessionId)$/.test(key)) return value;
    return this.redact(value);
  }
}
