// One owner, one turn. Reverse RPC answers and private input stay in memory.
// Unanswered async notifications can outlive the completed turn as safe, bounded metadata.
// Public ids are random per question/approval. Protocol ids can be 0, repeat on
// another connection, or be shared by every question of a single reverse RPC.
import { randomUUID } from "node:crypto";
import { interactiveApproval } from "./host.js";
import { matchesScope } from "./scoped-approval.js";

const MAX_PENDING = 16;
const MAX_DETAIL_BYTES = 3072;
const MAX_OPERATIONS = 4096;
export const MAX_INPUT_BYTES = 8192;
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 256;
const refused = (reason) => ({ ok: false, reason });
// The email check starts at the @ so long tool output cannot trigger quadratic
// backtracking. These are tripwires, not a way to transport arbitrary secrets.
const sensitive = /(?:\b(?:bearer\s+|sk-[\w-]{8,}|gh[pousr]_\w+)|(?:api[_-]?key|password|secret|authorization|token|account[_-]?id|user[_-]?id|email)["']?\s*[:=]|[\w.+-]@[\w.-]+\.[a-z]{2,})/i;

export function validText(text) {
  return typeof text === "string" && Boolean(text.trim()) && !text.includes("\0")
    && Buffer.byteLength(text) <= MAX_INPUT_BYTES && !sensitive.test(text);
}

function questionView(q) {
  const options = Array.isArray(q.options) ? q.options.map((option) => typeof option === "string"
    ? option : { label: option?.label, description: option?.description }) : undefined;
  return { question: q.question ?? q.title, header: q.header, options, isOther: q.isOther };
}

export class TurnControl {
  #pending = new Map();
  #rpc = new Map();
  #seen = new Set();
  #async = new Set();
  #operations = new Set();
  #submitted = new Set();
  #writing = new Map();
  #deferred = new Map();
  #asyncWrites = new Set();
  #finishReason = null;
  #lifetime = new AbortController();
  #steering = false;
  #scope;

  constructor({ runId, timeoutMs, checkpoint, emit, privateTexts = [], scope }) {
    this.#scope = scope;
    this.runId = runId;
    this.timeoutMs = timeoutMs;
    this.checkpoint = checkpoint;
    this.emit = emit;
    this.active = false;
    for (const text of privateTexts) this.#submitted.add(text);
  }

  begin({ threadId, turnId, client, record, stop, tracker, deadline, scopeCwd }) {
    if (!scopeCwd || scopeCwd !== this.#scope?.cwd) this.#scope = null;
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

  // Only a confirmed completed turn can expose a deferred question to a new turn.
  // Unknown delivery is reviewable, never actionable: an ACK may have been lost.
  deferredQuestions() {
    return this.#finishReason === "completed"
      ? [...this.#deferred.values()].map((item) => this.sanitize(item))
      : [];
  }

  async drain() {
    await Promise.allSettled(this.#asyncWrites);
  }

  #defer(item, disposition = "awaiting_continuation") {
    if (this.#deferred.size >= MAX_PENDING && !this.#deferred.has(item.meta.id)) return;
    this.#deferred.set(item.meta.id, {
      ...item.meta, ...item.view, disposition,
      // expiresAt is a live-turn control deadline, not the lifetime of this question.
      deferredAt: new Date().toISOString(),
    });
  }

  #publish() {
    this.checkpoint({ ...this.#snapshot(false), deferredQuestions: this.deferredQuestions() });
  }

  // In particular, never show a partial command and then let it be approved.
  #canAdd(group, items) {
    if (!items.length || items.length + this.#pending.size + (group.kind === "asyncQuestion" ? this.#deferred.size + this.#asyncWrites.size : 0) > MAX_PENDING) return false;
    for (const { key, view } of items) {
      const detail = JSON.stringify({ key, view });
      if (Buffer.byteLength(detail) > MAX_DETAIL_BYTES || sensitive.test(detail)) return false;
      // Inspect the values, not the field names. An answer of "command" must
      // not suppress every subsequent approval just because it has that key.
      if (JSON.stringify(this.sanitize(view)) !== JSON.stringify(view)) return false;
      // Reserve room for the envelope too, including escaped routing ids.
      if (Buffer.byteLength(JSON.stringify([this.threadId, this.turnId, view])) > 3700) return false;
    }
    return true;
  }

  #add(group, items, until = Math.min(Date.now() + this.timeoutMs, this.deadline)) {
    group.until = until;
    const expiresAt = new Date(until).toISOString();
    group.ids = new Set();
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
  }

  #release(group) {
    clearTimeout(group.timer);
    for (const id of group.ids) this.#pending.delete(id);
    if (group.kind !== "asyncQuestion") this.#rpc.delete(group.requestId);
  }

  #record(group, reason, allow = false) {
    if (group.kind === "approval") {
      const source = group.source ?? "interactive";
      const entry = group.approval.entry(allow, reason === "sent" ? source : `${source}:${reason}`);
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
      for (const id of group.ids) {
        const item = this.#pending.get(id);
        if (item) this.#defer(item);
      }
      this.#release(group);
      this.#record(group, "expired");
      this.#publish();
    }
  }

  reverse(message, receivedAt = Date.now()) {
    const { id, method, params: p = {} } = message;
    if (this.#scope) this.#expire();
    const routed = this.active && p?.threadId === this.threadId && p.turnId === this.turnId && validId(p.itemId);
    // A duplicate id must not answer (and thereby cancel) the first RPC.
    if (this.#seen.has(id) || !(Number.isSafeInteger(id) || validId(id))) return;
    this.#seen.add(id);
    if (!routed) {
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
    if (this.#scope && method === "item/commandExecution/requestApproval") {
      const currentStart = this.tracker.takeApprovalStart(p.itemId);
      const until = Math.min(receivedAt + this.timeoutMs, this.deadline);
      // A withdrawal or completion can already be in the same input batch.
      // Keep the RPC cancellable, without publishing a speculative pending id.
      group.ids = new Set();
      this.#rpc.set(id, group);
      return Promise.resolve().then(() => {
        if (!this.active || !this.#rpc.delete(id)) return;
        const allow = this.#scope && group.approval.view.canApprove && this.#canAdd(group, items)
          && matchesScope(this.#scope, message, currentStart?.());
        if (Date.now() >= until) {
          this.#record(group, "timeout");
          this.stop("timeout");
          return this.client.respond(id, group.approval.reply(false));
        }
        if (!allow) return this.#pend(group, items, until);
        this.#scope = null;
        group.until = until;
        group.source = "policy:once";
        return this.#write(group, { kind: group.kind, decidedBy: group.source }, group.approval.reply(true), true);
      });
    }
    return this.#pend(group, items);
  }

  #pend(group, items, until) {
    const id = group.requestId;
    if (!this.#canAdd(group, items)) {
      this.#event("unsupported", { kind: group.kind });
      this.#record(group, "unsupported");
      return this.client.respond(id, group.approval?.reply(false) ?? { answers: {} });
    }
    this.#add(group, items, until);
    if (group.entry) group.entry.questions = items.map(({ key, view }) => ({ id: key, ...view }));
    this.#rpc.set(id, group);
  }

  resolved({ threadId, requestId }) {
    if (threadId !== this.threadId) return;
    this.#seen.add(requestId);
    this.#writing.get(requestId)?.("withdrawn");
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
    const group = { kind: "asyncQuestion", entry, resolutions: [] };
    const items = supported ? questions.map((q) => ({ view: questionView(q) })) : [];
    if (this.#canAdd(group, items)) {
      this.#add(group, items);
      entry.questions = questions.map((q) => ({ title: q.title, options: questionView(q).options }));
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
    this.#scope = null;
    this.#rpc.clear();
    this.#finishReason = reason;
    this.#lifetime.abort();
    for (const settle of this.#writing.values()) settle("cancelled");
    for (const group of new Set(Array.from(this.#pending.values(), (p) => p.group))) {
      if (reason === "completed" && group.kind === "asyncQuestion") {
        for (const id of group.ids) {
          const item = this.#pending.get(id);
          if (item) this.#defer(item);
        }
      }
      this.#release(group);
      this.#record(group, reason === "completed" && group.kind === "asyncQuestion" ? "awaiting_continuation" : reason === "completed" ? "cancelled" : reason);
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
    if (command === "steer") return id === undefined ? this.#steer(text, { opId }) : refused("invalid-command");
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
    // A choice already shown by Codex can legitimately appear in a later
    // approval (e.g. select "pytest", then review a command using pytest).
    const knownChoice = view.options?.some((option) => (option?.label ?? option) === text);
    if (text !== undefined && !knownChoice) this.#submitted.add(text);
    if (group.kind === "userInput") group.answers.set(key, { answers: [text] });
    if (!group.ids.size) this.#release(group);
    this.#publish();
    if (group.kind === "asyncQuestion") {
      const delivery = (async () => {
        const ack = await this.#steer(`Reply to "${view.question}": ${text}`, { opId, id }, { asynchronous: true });
        // If the server explicitly rejects the active-turn precondition, the input
        // did not reach that turn. A pipe/ACK race is not evidence of non-delivery.
        if (ack.reason === "inactive-turn") this.#defer(item);
        else if (!ack.ok && ["delivery-unknown", "ack-mismatch"].includes(ack.reason)) {
          this.#defer(item, "delivery_unknown");
        } else if (ack.reason === "steer-unsupported") this.#defer(item);
        else if (!ack.ok) this.#defer(item, "delivery_unknown");
        group.resolutions.push(ack.ok ? "steer_accepted" : ack.reason);
        if (!group.ids.size) this.#record(group, group.resolutions.find((r) => r !== "steer_accepted") ?? "steer_accepted");
        this.#publish();
        return ack;
      })();
      this.#asyncWrites.add(delivery);
      try { return await delivery; }
      finally { this.#asyncWrites.delete(delivery); }
    }
    if (group.ids.size) {
      this.#event("staged", { id, opId });
      return { ok: true, status: "staged" };
    }
    const result = group.approval?.reply(allow) ?? { answers: Object.fromEntries(group.answers) };
    return this.#write(group, { id, opId }, result, allow);
  }

  // A claimed request no longer has a pending timer. A stuck pipe must not
  // leave the turn waiting forever, even when the overall task has no timeout.
  #write(group, operation, result, allow) {
    return new Promise((resolve) => {
      const settle = (reason) => {
        if (!this.#writing.delete(group.requestId)) return;
        clearTimeout(timer);
        this.#record(group, reason, allow);
        this.#event(reason, operation);
        resolve(reason === "sent" ? { ok: true, status: "sent" } : refused("delivery-unknown"));
        if (this.active && reason === "write-failed") this.stop("stopped");
        if (this.active && reason === "write-timeout") this.stop("timeout");
      };
      this.#writing.set(group.requestId, settle);
      const timer = setTimeout(() => settle("write-timeout"), Math.min(5000, Math.max(1, group.until - Date.now())));
      try {
        this.client.respond(group.requestId, result, (error) => settle(error ? "write-failed" : "sent"));
      } catch {
        settle("write-failed");
      }
    });
  }

  async #steer(text, operation, { asynchronous = false } = {}) {
    if (this.#steering) return refused("steer-busy");
    this.#steering = true;
    this.#submitted.add(text);
    this.#event("steer-requested", operation);
    let result;
    try {
      const ack = await this.client.request("turn/steer", {
        threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: "text", text, text_elements: [] }],
      // A completed turn can race the reply. For a question, wait a bounded
      // interval for the RPC's actual rejection rather than infer non-delivery.
      }, { timeoutMs: 5000, ...(asynchronous ? {} : { signal: this.#lifetime.signal }) });
      result = !this.active && asynchronous ? refused("delivery-unknown")
        : ack?.turnId === this.turnId ? { ok: true, status: "accepted" } : refused("ack-mismatch");
    } catch (error) {
      // Error text and data can quote the user's input. Never forward either.
      const unsupported = error.code === -32601 || (error.code === -32600 && /unknown variant .turn\/steer/.test(error.message));
      const inactive = error.kind === "protocol" && error.code === -32600
        && /^(?:wrong active turn|no active turn(?: to steer)?|expected active turn does not match|active turn id mismatch)\.?$/i.test(error.message);
      result = refused(unsupported ? "steer-unsupported" : inactive ? "inactive-turn"
        : error.kind === "protocol" ? "steer-rejected" : "delivery-unknown");
    } finally {
      this.#steering = false;
    }
    this.#event(result.ok ? "steer-accepted" : result.reason, operation);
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
      if (value.type === "userMessage" || (Array.isArray(value.questions) && value.questions.some((q) => q?.isSecret))) {
        return { type: value.type, id: value.id, text: "<redacted>" };
      }
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, this.sanitize(item, name)]));
    }
    if (/(?:token|email|accountId|userId|apiKey|authorization|password|secret)$/i.test(key) && typeof value === "string") return "<redacted>";
    if (/^(?:schema|state|type|status|kind|decision|decidedBy|resolution|resultType|stopReason|action|method|direction|id|runId|turnId|threadId|sessionId)$/.test(key)) {
      return typeof value === "string" && sensitive.test(value) ? "<redacted>" : value;
    }
    return this.redact(value);
  }
}
