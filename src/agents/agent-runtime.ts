import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ContentBlock, Message, ToolDefinition } from "@cline/llms";
import { resolveUserAiConfiguration } from "../auth/ai-provider-configuration.js";
import type { WorkspaceService } from "../workspaces/workspace-service.js";
import { MAX_FILE_BYTES, validateWorkspacePath, WorkspaceError } from "../workspaces/workspace-service.js";
import { createRuntimeProvider, type RuntimeProvider } from "./provider-adapter.js";
import { containsDetectedSecret, redactProviderMessages, scanAndRedactSecrets } from "./secret-scanner.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TASK_BYTES = 8_000;
const MAX_MESSAGES = 20;
const MAX_TOOL_CALLS = 12;
const MAX_PROVIDER_ROUNDS = MAX_TOOL_CALLS + 1;
const MAX_CONTEXT_BYTES = 48_000;
const MAX_HISTORY_BYTES = 16_000;
const MAX_OUTPUT_BYTES = 12_000;
const MAX_GENERATED_TEXT_BYTES = 24_000;
const MAX_TOOL_OUTPUT_BYTES = 32_000;
const MAX_TOOL_ARGUMENT_BYTES = MAX_FILE_BYTES + 16_384;
const MAX_TOOL_ARGUMENT_TOTAL_BYTES = 1024 * 1024;
const MAX_LISTED_FILES = 50;
const MAX_SEARCH_MATCHES = 20;
const MAX_SEARCH_LINE_BYTES = 200;
const MAX_READ_FILE_BYTES = 8_000;
const MAX_PENDING_PROPOSALS = 24;
const MAX_PENDING_PROPOSAL_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 240_000;
const DEFAULT_OVERALL_TIMEOUT_MS = 300_000;
const MAX_ACTIVE_RUNS_PER_USER = 2;
const MAX_EVENT_HISTORY = 100;

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNRESET",
]);

const tools: ToolDefinition[] = [
  {
    name: "list_files",
    description: "List relative file paths in the current workspace. After listing, use read_file to inspect the contents of specific files.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_file",
    description: "Read a workspace text file using its relative path. Required after list_files to inspect file contents before proposing edits.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "search_code",
    description: "Search for literal text across workspace text files.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_create_file",
    description: "Propose creating a new file at the given relative path. Proposals require owner approval before taking effect.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_edit_file",
    description: "Propose editing an existing file at the given relative path with the full updated content. Proposals require owner approval before taking effect.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_delete_file",
    description: "Propose deleting an existing file at the given relative path. Proposals require owner approval before taking effect.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

export type ProviderFactory = (providerId: string, modelId: string, apiKey: string) => RuntimeProvider;

export interface AgentEvent {
  id: string;
  type: "progress" | "tool" | "complete" | "error" | "cancelled";
  timestamp: string;
  data: Record<string, unknown>;
}

export interface RecordedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  path?: string;
  success: boolean;
  error?: string;
}

export interface AgentMessageRecord {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export interface AgentSessionSummary {
  id: string;
  workspaceId: string;
  providerId: string;
  modelId: string;
  status: "active" | "complete" | "cancelled" | "error";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AgentSessionDetail extends AgentSessionSummary {
  messages: AgentMessageRecord[];
}

export interface ProviderErrorDiagnostics {
  httpStatus?: number;
  providerErrorCode?: string;
  providerErrorType?: string;
  sanitizedMessage?: string;
  retryAfterSeconds?: number;
  requestId?: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  workspace_id: string;
  provider_id: string;
  model_id: string;
  status: "active" | "complete" | "cancelled" | "error";
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  argumentBytes: number;
  signature?: string;
}

interface ActiveRun {
  userId: string;
  controller: AbortController;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateUtf8(value: string, limit: number): string {
  if (Buffer.byteLength(value, "utf8") <= limit) return value;
  return new TextDecoder().decode(Buffer.from(value, "utf8").subarray(0, limit));
}

function sanitizeDiagnosticText(value: string, literalSecrets: readonly string[] = []): string {
  let out = value
    .replace(/\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi, "Bearer [REDACTED]")
    .replace(/\bAuthorization:\s*(?:Basic|Bearer|Token)\s+\S+/gi, "Authorization: [REDACTED]");
  out = scanAndRedactSecrets(out).content;
  for (const secret of literalSecrets) {
    if (secret) out = out.split(secret).join("[REDACTED:configured-credential]");
  }
  return out;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get(key: string): string | null }).get(name);
    return typeof val === "string" ? val : undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === target && typeof v === "string") return v;
  }
  return undefined;
}

function parsePositiveSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

export function extractProviderErrorDetails(
  error: unknown,
  literalSecrets: readonly string[] = [],
): ProviderErrorDiagnostics {
  const diagnostics: ProviderErrorDiagnostics = {};
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (typeof current === "string") {
      if (!diagnostics.sanitizedMessage) {
        diagnostics.sanitizedMessage = sanitizeDiagnosticText(current, literalSecrets);
      }
      break;
    }
    if (!isRecord(current) && !(current instanceof Error)) break;
    const obj = current as Record<string, unknown>;
    const resp = isRecord(obj.response) ? obj.response : undefined;
    const nestedErr = isRecord(obj.error) ? obj.error : undefined;

    if (diagnostics.httpStatus === undefined) {
      const candidate =
        typeof obj.httpStatus === "number"
          ? obj.httpStatus
          : typeof obj.statusCode === "number"
            ? obj.statusCode
            : typeof obj.status === "number"
              ? obj.status
              : typeof resp?.status === "number"
                ? resp.status
                : undefined;
      if (candidate !== undefined && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        diagnostics.httpStatus = candidate;
      }
    }
    if (diagnostics.providerErrorCode === undefined) {
      if (typeof obj.providerErrorCode === "string") diagnostics.providerErrorCode = obj.providerErrorCode;
      else if (typeof obj.code === "string") diagnostics.providerErrorCode = obj.code;
      else if (typeof nestedErr?.code === "string") diagnostics.providerErrorCode = nestedErr.code;
    }
    if (diagnostics.providerErrorType === undefined) {
      if (typeof obj.providerErrorType === "string") diagnostics.providerErrorType = obj.providerErrorType;
      else if (typeof obj.type === "string") diagnostics.providerErrorType = obj.type;
      else if (typeof nestedErr?.type === "string") diagnostics.providerErrorType = nestedErr.type;
    }
    if (diagnostics.retryAfterSeconds === undefined) {
      diagnostics.retryAfterSeconds =
        parsePositiveSeconds(obj.retryAfterSeconds) ??
        parsePositiveSeconds(obj.retryAfter) ??
        parsePositiveSeconds(readHeader(resp?.headers, "retry-after"));
    }
    if (diagnostics.requestId === undefined) {
      if (typeof obj.requestId === "string") diagnostics.requestId = obj.requestId;
      else {
        const hdr = readHeader(resp?.headers, "x-request-id");
        if (hdr) diagnostics.requestId = hdr;
      }
    }
    if (diagnostics.sanitizedMessage === undefined) {
      const msg = typeof obj.sanitizedMessage === "string" ? obj.sanitizedMessage
        : typeof obj.message === "string" && obj.message ? obj.message
          : typeof obj.error === "string" && obj.error ? obj.error
            : typeof nestedErr?.message === "string" ? nestedErr.message
              : typeof obj.incompleteReason === "string" ? obj.incompleteReason : undefined;
      if (msg) diagnostics.sanitizedMessage = sanitizeDiagnosticText(msg, literalSecrets);
    }

    current = obj.cause;
  }

  return diagnostics;
}

export function isNetworkError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (typeof current !== "object") break;
    const obj = current as Record<string, unknown>;
    if (typeof obj.code === "string" && NETWORK_ERROR_CODES.has(obj.code)) return true;
    const name = typeof obj.name === "string" ? obj.name : "";
    const message = typeof obj.message === "string" ? obj.message : "";
    if (name === "NetworkError") return true;
    if (name === "FetchError" && /fetch|network|connect|socket|timeout/i.test(message)) return true;
    if (name === "TypeError" && /fetch failed/i.test(message)) return true;
    current = obj.cause;
  }
  return false;
}

function hasNameInChain(error: unknown, target: string): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (typeof current !== "object") break;
    const obj = current as Record<string, unknown>;
    if (obj.name === target) return true;
    current = obj.cause;
  }
  return false;
}

export class AgentError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly diagnostics?: ProviderErrorDiagnostics;

  constructor(code: string, statusCode: number, diagnostics?: ProviderErrorDiagnostics) {
    super(code);
    this.name = "AgentError";
    this.code = code;
    this.statusCode = statusCode;
    if (diagnostics) {
      this.diagnostics = diagnostics;
    }
  }
}

export function providerError(error: unknown, literalSecrets: readonly string[] = []): AgentError {
  if (error instanceof AgentError) return error;
  const details = extractProviderErrorDetails(error, literalSecrets);
  if (hasNameInChain(error, "TimeoutError")) {
    return new AgentError("provider_timeout", 504, details);
  }
  if (isNetworkError(error)) {
    return new AgentError("provider_connection_error", 502, details);
  }
  const status = details.httpStatus;
  if (status !== undefined) {
    if (status === 400 || status === 404) return new AgentError("provider_bad_request", status, details);
    if (status === 401 || status === 403) return new AgentError("provider_auth_error", 401, details);
    if (status === 413) return new AgentError("provider_payload_too_large", 413, details);
    if (status === 429) return new AgentError("provider_rate_limited", 429, details);
    if (status >= 500 && status <= 599) return new AgentError("provider_unavailable", 503, details);
  }
  return new AgentError("provider_error", 502, details);
}

function redactText(text: string, literalSecrets: readonly string[]): string {
  let out = scanAndRedactSecrets(text).content;
  for (const secret of literalSecrets) {
    if (secret) out = out.split(secret).join("[REDACTED:configured-credential]");
  }
  return out;
}

function redactValue<T>(value: T, literalSecrets: readonly string[], depth = 0): T {
  if (depth >= 16) return "[TRUNCATED]" as unknown as T;
  if (typeof value === "string") return redactText(value, literalSecrets) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, literalSecrets, depth + 1)) as unknown as T;
  if (typeof value !== "object" || value === null) return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[redactText(key, literalSecrets)] = redactValue(entry, literalSecrets, depth + 1);
  }
  return output as T;
}

function hasLiteralSecret(text: string, literalSecrets: readonly string[]): boolean {
  return literalSecrets.some((secret) => Boolean(secret) && text.includes(secret));
}

function abortError(signal: AbortSignal): AgentError {
  return signal.reason === "timeout"
    ? new AgentError("provider_timeout", 504)
    : new AgentError("cancelled", 499);
}

function parseToolCall(raw: unknown, literalSecrets: readonly string[], signature?: string): ParsedToolCall {
  if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== "string") {
    throw new AgentError("invalid_provider_response", 502);
  }
  const name = raw.function.name;
  const id =
    typeof raw.call_id === "string" && raw.call_id
      ? raw.call_id
      : typeof raw.function.id === "string" && raw.function.id
        ? raw.function.id
        : randomUUID();
  const rawArgs = raw.function.arguments;
  let parsed: unknown;
  let argumentBytes = 0;

  if (rawArgs === undefined || rawArgs === "") {
    parsed = {};
  } else if (typeof rawArgs === "string") {
    argumentBytes = Buffer.byteLength(rawArgs, "utf8");
    if (argumentBytes > MAX_TOOL_ARGUMENT_BYTES) {
      throw new AgentError("tool_limit", 429);
    }
    try {
      parsed = JSON.parse(rawArgs);
    } catch {
      return { id, name, args: { __invalid: true }, argumentBytes, ...(signature ? { signature } : {}) };
    }
  } else if (isRecord(rawArgs)) {
    const serialized = JSON.stringify(rawArgs);
    argumentBytes = Buffer.byteLength(serialized, "utf8");
    if (argumentBytes > MAX_TOOL_ARGUMENT_BYTES) {
      throw new AgentError("tool_limit", 429);
    }
    parsed = rawArgs;
  } else {
    return { id, name, args: { __invalid: true }, argumentBytes: 0, ...(signature ? { signature } : {}) };
  }

  if (!isRecord(parsed)) {
    return { id, name, args: { __invalid: true }, argumentBytes, ...(signature ? { signature } : {}) };
  }
  const cleanArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    cleanArgs[k] = v;
  }
  void literalSecrets;
  return { id, name, args: cleanArgs, argumentBytes, ...(signature ? { signature } : {}) };
}

function assertExactKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  if ("__invalid" in args) throw new AgentError("invalid_tool_arguments", 400);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) throw new AgentError("invalid_tool_arguments", 400);
  }
}

function requireStringPath(args: Record<string, unknown>): string {
  if (typeof args.path !== "string") throw new AgentError("invalid_tool_arguments", 400);
  try {
    return validateWorkspacePath(args.path);
  } catch {
    throw new AgentError("invalid_tool_arguments", 400);
  }
}

export class AgentRuntime {
  private readonly db: Database.Database;
  private readonly workspace: WorkspaceService;
  private readonly secretKey: string;
  private readonly providerFactory: ProviderFactory;
  private readonly active = new Map<string, ActiveRun>();
  private readonly eventHistory = new Map<string, AgentEvent[]>();
  private readonly requestTimeoutMs: number;
  private readonly overallTimeoutMs: number;

  constructor(
    db: Database.Database,
    workspaceService: WorkspaceService,
    secretKey: string,
    providerFactory: ProviderFactory = createRuntimeProvider,
    runtimeOptions?: { requestTimeoutMs?: number; overallTimeoutMs?: number },
  ) {
    this.db = db;
    this.workspace = workspaceService;
    this.secretKey = secretKey;
    this.providerFactory = providerFactory;
    this.requestTimeoutMs = runtimeOptions?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.overallTimeoutMs = runtimeOptions?.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
    this.sweepExpiredSessions();
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private sweepExpiredSessions(): void {
    const now = this.nowIso();
    const expired = this.db
      .prepare(
        `SELECT s.id FROM agent_sessions s
         LEFT JOIN workspaces w ON w.id = s.workspace_id
         WHERE s.expires_at <= ? OR w.id IS NULL OR w.expires_at <= ?`,
      )
      .all(now, now) as Array<{ id: string }>;
    if (expired.length === 0) return;
    const deleteMessages = this.db.prepare("DELETE FROM agent_messages WHERE session_id = ?");
    const deleteSession = this.db.prepare("DELETE FROM agent_sessions WHERE id = ?");
    this.db.transaction(() => {
      for (const { id } of expired) {
        deleteMessages.run(id);
        deleteSession.run(id);
        this.eventHistory.delete(id);
      }
    })();
  }

  private getSessionRow(sessionId: string, userId: string): SessionRow {
    this.sweepExpiredSessions();
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE id = ? AND user_id = ?")
      .get(sessionId, userId) as SessionRow | undefined;
    if (!row) throw new AgentError("session_not_found", 404);
    try {
      this.workspace.getInfo(row.workspace_id, userId);
    } catch {
      this.db.transaction(() => {
        this.db.prepare("DELETE FROM agent_messages WHERE session_id = ?").run(row.id);
        this.db.prepare("DELETE FROM agent_sessions WHERE id = ?").run(row.id);
      })();
      throw new AgentError("session_not_found", 404);
    }
    return row;
  }

  private assertSessionRetained(sessionId: string, userId: string): SessionRow {
    return this.getSessionRow(sessionId, userId);
  }

  private userLiteralSecrets(userId: string): string[] {
    if (!this.secretKey || !/^[\da-fA-F]{64}$/.test(this.secretKey)) return [];
    try {
      const resolved = resolveUserAiConfiguration(this.db, userId, this.secretKey);
      return resolved?.apiKey ? [resolved.apiKey] : [];
    } catch {
      return [];
    }
  }

  private emit(sessionId: string, type: AgentEvent["type"], data: Record<string, unknown>, literalSecrets: readonly string[] = []): void {
    const safeData = redactValue(data, literalSecrets);
    const list = this.eventHistory.get(sessionId) ?? [];
    list.push({
      id: randomUUID(),
      type,
      timestamp: this.nowIso(),
      data: safeData,
    });
    if (list.length > MAX_EVENT_HISTORY) {
      list.splice(0, list.length - MAX_EVENT_HISTORY);
    }
    this.eventHistory.set(sessionId, list);
  }

  create(userId: string, workspaceId: string): AgentSessionSummary {
    this.sweepExpiredSessions();
    let wsInfo;
    try {
      wsInfo = this.workspace.getInfo(workspaceId, userId);
    } catch {
      throw new AgentError("workspace_not_found", 404);
    }
    if (!this.secretKey || !/^[\da-fA-F]{64}$/.test(this.secretKey)) {
      throw new AgentError("credential_storage_unavailable", 503);
    }
    let config: ReturnType<typeof resolveUserAiConfiguration>;
    try {
      config = resolveUserAiConfiguration(this.db, userId, this.secretKey);
    } catch {
      throw new AgentError("provider_credential_unavailable", 503);
    }
    if (!config) throw new AgentError("provider_not_configured", 400);
    if (!config.apiKey) throw new AgentError("credential_missing", 400);

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const maxExpiryMs = Math.min(nowMs + SESSION_TTL_MS, Date.parse(wsInfo.expiresAt));
    const expiresAt = new Date(maxExpiryMs).toISOString();
    const id = randomUUID();

    this.db
      .prepare(
        `INSERT INTO agent_sessions (id, user_id, workspace_id, provider_id, model_id, status, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(id, userId, workspaceId, config.providerId, config.modelId, createdAt, createdAt, expiresAt);

    return {
      id,
      workspaceId,
      providerId: config.providerId,
      modelId: config.modelId,
      status: "active",
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    };
  }

  list(userId: string): AgentSessionSummary[] {
    this.sweepExpiredSessions();
    const rows = this.db
      .prepare("SELECT * FROM agent_sessions WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC")
      .all(userId) as SessionRow[];
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      providerId: row.provider_id,
      modelId: row.model_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }));
  }

  get(sessionId: string, userId: string): AgentSessionDetail {
    const row = this.getSessionRow(sessionId, userId);
    const literalSecrets = this.userLiteralSecrets(userId);
    const messageRows = this.db
      .prepare("SELECT id, role, content, created_at AS createdAt FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(row.id) as AgentMessageRecord[];
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      providerId: row.provider_id,
      modelId: row.model_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      messages: messageRows.map((msg) => ({
        ...msg,
        content: redactText(msg.content, literalSecrets),
      })),
    };
  }

  events(sessionId: string, userId: string): AgentEvent[] {
    this.getSessionRow(sessionId, userId);
    return [...(this.eventHistory.get(sessionId) ?? [])];
  }

  cancel(sessionId: string, userId: string): void {
    this.getSessionRow(sessionId, userId);
    const running = this.active.get(sessionId);
    if (running) {
      running.controller.abort("cancelled");
    }
    this.db
      .prepare("UPDATE agent_sessions SET status = 'cancelled', updated_at = ? WHERE id = ? AND user_id = ?")
      .run(this.nowIso(), sessionId, userId);
    this.emit(sessionId, "cancelled", { reason: "cancelled" });
  }

  private dispatch(
    name: string,
    args: Record<string, unknown>,
    workspaceId: string,
    userId: string,
    literalSecrets: readonly string[],
  ): { result: unknown; path?: string } {
    switch (name) {
      case "list_files": {
        assertExactKeys(args, []);
        const entries = this.workspace.listFiles(workspaceId, userId);
        const limited = entries.slice(0, MAX_LISTED_FILES).map((entry) => entry.path);
        return { result: { files: limited, truncated: entries.length > MAX_LISTED_FILES } };
      }
      case "read_file": {
        assertExactKeys(args, ["path"]);
        const filePath = requireStringPath(args);
        const file = this.workspace.readFile(workspaceId, userId, filePath);
        const rawBytes = Buffer.byteLength(file.content, "utf8");
        const content = truncateUtf8(redactText(file.content, literalSecrets), MAX_READ_FILE_BYTES);
        return {
          path: filePath,
          result: { path: filePath, content, truncated: rawBytes > MAX_READ_FILE_BYTES },
        };
      }
      case "search_code": {
        assertExactKeys(args, ["query"]);
        if (typeof args.query !== "string" || !args.query || args.query.length > 500) {
          throw new AgentError("invalid_tool_arguments", 400);
        }
        const query = args.query;
        const files = this.workspace.listFiles(workspaceId, userId);
        const matches: Array<{ path: string; line: number; preview: string }> = [];
        let truncated = false;
        for (const entry of files) {
          if (matches.length >= MAX_SEARCH_MATCHES) {
            truncated = true;
            break;
          }
          let content: string;
          try {
            content = this.workspace.readFile(workspaceId, userId, entry.path).content;
          } catch {
            continue;
          }
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (line.includes(query)) {
              matches.push({
                path: entry.path,
                line: i + 1,
                preview: truncateUtf8(redactText(line, literalSecrets), MAX_SEARCH_LINE_BYTES),
              });
              if (matches.length >= MAX_SEARCH_MATCHES) {
                truncated = true;
                break;
              }
            }
          }
        }
        return { result: { query: redactText(query, literalSecrets), matches, truncated } };
      }
      case "propose_create_file":
      case "propose_edit_file": {
        assertExactKeys(args, ["path", "content"]);
        const filePath = requireStringPath(args);
        if (typeof args.content !== "string") throw new AgentError("invalid_tool_arguments", 400);
        if (containsDetectedSecret(args.content) || hasLiteralSecret(args.content, literalSecrets)) {
          throw new AgentError("secret_detected", 400);
        }
        this.assertPendingProposalBudget(workspaceId, userId, Buffer.byteLength(args.content, "utf8"));
        const op = name === "propose_create_file" ? "create_file" : "edit_file";
        const created = this.workspace.propose(workspaceId, userId, op, filePath, args.content);
        return {
          path: filePath,
          result: { id: created.id, path: created.path, operation: created.operation, status: created.status },
        };
      }
      case "propose_delete_file": {
        assertExactKeys(args, ["path"]);
        const filePath = requireStringPath(args);
        this.assertPendingProposalBudget(workspaceId, userId, 0);
        const created = this.workspace.propose(workspaceId, userId, "delete_file", filePath);
        return {
          path: filePath,
          result: { id: created.id, path: created.path, operation: created.operation, status: created.status },
        };
      }
      default:
        throw new AgentError("unknown_tool", 400);
    }
  }

  private assertPendingProposalBudget(workspaceId: string, userId: string, incomingBytes: number): void {
    const pending = this.workspace
      .changes(workspaceId, userId)
      .filter((item: { status: string }) => item.status === "pending");
    if (pending.length >= MAX_PENDING_PROPOSALS) {
      throw new AgentError("proposal_limit", 429);
    }
    const totalBytes = pending.reduce((sum: number, item: { proposed?: string | null }) => {
      return sum + (typeof item.proposed === "string" ? Buffer.byteLength(item.proposed, "utf8") : 0);
    }, 0);
    if (totalBytes + incomingBytes > MAX_PENDING_PROPOSAL_BYTES) {
      throw new AgentError("proposal_limit", 429);
    }
  }

  private buildInitialContext(workspaceId: string, userId: string, literalSecrets: readonly string[]): string {
    const files = this.workspace.listFiles(workspaceId, userId);
    if (files.length === 0) return "";
    const parts: string[] = ["Workspace files:"];
    let usedBytes = Buffer.byteLength(parts[0]!, "utf8");
    for (const file of files.slice(0, MAX_LISTED_FILES)) {
      const header = `- ${file.path}`;
      if (usedBytes + Buffer.byteLength(header, "utf8") + 1 > MAX_CONTEXT_BYTES) break;
      parts.push(header);
      usedBytes += Buffer.byteLength(header, "utf8") + 1;
    }
    for (const file of files.slice(0, MAX_LISTED_FILES)) {
      if (usedBytes >= MAX_CONTEXT_BYTES) break;
      try {
        const content = redactText(this.workspace.readFile(workspaceId, userId, file.path).content, literalSecrets);
        const snippet = truncateUtf8(content, Math.min(MAX_READ_FILE_BYTES, MAX_CONTEXT_BYTES - usedBytes));
        const block = `\n[${file.path}]\n${snippet}`;
        const blockBytes = Buffer.byteLength(block, "utf8");
        if (usedBytes + blockBytes > MAX_CONTEXT_BYTES) break;
        parts.push(block);
        usedBytes += blockBytes;
      } catch {
        // Skip unreadable or excluded files
      }
    }
    return parts.join("\n");
  }

  private loadHistoryMessages(sessionId: string, literalSecrets: readonly string[]): Message[] {
    const rows = this.db
      .prepare("SELECT role, content FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sessionId) as Array<{ role: "user" | "assistant"; content: string }>;
    const selected: Message[] = [];
    let bytes = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      const redacted = redactText(row.content, literalSecrets);
      const size = Buffer.byteLength(redacted, "utf8");
      if (bytes + size > MAX_HISTORY_BYTES && selected.length > 0) break;
      selected.unshift({ role: row.role, content: truncateUtf8(redacted, MAX_HISTORY_BYTES) });
      bytes += size;
    }
    return selected;
  }

  private async runRound(
    provider: RuntimeProvider,
    messages: Message[],
    sessionId: string,
    userId: string,
    controller: AbortController,
    literalSecrets: readonly string[],
    state: { calls: number; generatedTextBytes: number; toolArgumentBytes: number },
  ): Promise<{ text: string; callsFound: ParsedToolCall[] }> {
    let text = "";
    let done = false;
    const callsFound: ParsedToolCall[] = [];
    const requestTimeout = setTimeout(() => controller.abort("timeout"), this.requestTimeoutMs);

    try {
      const safeMessages = redactProviderMessages(messages, literalSecrets);
      for await (const rawChunk of provider.stream(safeMessages, tools, controller.signal)) {
        if (controller.signal.aborted) throw abortError(controller.signal);
        this.assertSessionRetained(sessionId, userId);

        if (!isRecord(rawChunk) || typeof rawChunk.type !== "string") {
          throw new AgentError("invalid_provider_response", 502);
        }
        if (done) throw new AgentError("invalid_provider_response", 502);

        if (rawChunk.type === "text") {
          if (typeof rawChunk.text !== "string") {
            throw new AgentError("invalid_provider_response", 502);
          }
          text += rawChunk.text;
          const chunkBytes = Buffer.byteLength(rawChunk.text, "utf8");
          state.generatedTextBytes += chunkBytes;
          if (
            Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES ||
            state.generatedTextBytes > MAX_GENERATED_TEXT_BYTES
          ) {
            throw new AgentError("output_limit", 502);
          }
        } else if (rawChunk.type === "tool_calls") {
          if (state.calls + callsFound.length >= MAX_TOOL_CALLS) {
            throw new AgentError("tool_limit", 429);
          }
          const parsed = parseToolCall(
            rawChunk.tool_call,
            literalSecrets,
            typeof rawChunk.signature === "string" ? rawChunk.signature : undefined,
          );
          state.toolArgumentBytes += parsed.argumentBytes;
          if (state.toolArgumentBytes > MAX_TOOL_ARGUMENT_TOTAL_BYTES) {
            throw new AgentError("tool_limit", 429);
          }
          callsFound.push(parsed);
        } else if (rawChunk.type === "done") {
          if (typeof rawChunk.success !== "boolean" || done) {
            throw new AgentError("invalid_provider_response", 502);
          }
          done = true;
          if (!rawChunk.success) {
            throw providerError(rawChunk, literalSecrets);
          }
        } else if (!["reasoning", "usage", "media"].includes(rawChunk.type)) {
          throw new AgentError("invalid_provider_response", 502);
        }
      }
      if (controller.signal.aborted) throw abortError(controller.signal);
      if (!done) throw new AgentError("invalid_provider_response", 502);
      return { text: redactText(text, literalSecrets), callsFound };
    } catch (error) {
      if (controller.signal.aborted) throw abortError(controller.signal);
      if (error instanceof AgentError) throw error;
      throw providerError(error, literalSecrets);
    } finally {
      clearTimeout(requestTimeout);
    }
  }

  private executeCalls(
    sessionId: string,
    workspaceId: string,
    userId: string,
    callsFound: ParsedToolCall[],
    literalSecrets: readonly string[],
    state: { calls: number; toolOutputBytes: number },
    recordedToolCalls: RecordedToolCall[],
    messages: Message[],
    assistantText: string,
  ): void {
    const assistantBlocks: ContentBlock[] = [];
    if (assistantText) assistantBlocks.push({ type: "text", text: assistantText });
    const toolResultMessages: Message[] = [];

    for (const call of callsFound) {
      state.calls++;
      assistantBlocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: redactValue(call.args, literalSecrets),
        ...(call.signature ? { signature: call.signature } : {}),
      });
      try {
        this.assertSessionRetained(sessionId, userId);
        const dispatched = this.dispatch(call.name, call.args, workspaceId, userId, literalSecrets);
        const serialized = redactText(JSON.stringify(dispatched.result), literalSecrets);
        const outputSize = Buffer.byteLength(serialized, "utf8");
        if (state.toolOutputBytes + outputSize > MAX_TOOL_OUTPUT_BYTES) {
          throw new AgentError("tool_output_limit", 429);
        }
        state.toolOutputBytes += outputSize;
        toolResultMessages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: call.id,
              name: call.name,
              content: serialized,
            },
          ],
        });
        recordedToolCalls.push({
          name: call.name,
          arguments: redactValue(call.args, literalSecrets),
          ...(dispatched.path ? { path: dispatched.path } : {}),
          success: true,
        });
        this.emit(
          sessionId,
          "tool",
          { name: call.name, ...(dispatched.path ? { path: dispatched.path } : {}), success: true },
          literalSecrets,
        );
      } catch (error) {
        const code =
          error instanceof AgentError
            ? error.code
            : error instanceof WorkspaceError
              ? error.code
              : "tool_error";
        toolResultMessages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: call.id,
              name: call.name,
              content: code,
              is_error: true,
            },
          ],
        });
        recordedToolCalls.push({
          name: call.name,
          arguments: redactValue(call.args, literalSecrets),
          ...(typeof call.args.path === "string" ? { path: redactText(call.args.path, literalSecrets) } : {}),
          success: false,
          error: code,
        });
        this.emit(sessionId, "tool", { name: call.name, success: false, error: code }, literalSecrets);
      }
    }

    messages.push({ role: "assistant", content: assistantBlocks });
    for (const msg of toolResultMessages) {
      messages.push(msg);
    }
  }

  private prepareMessageRun(sessionId: string, userId: string, rawMessage: unknown) {
    if (typeof rawMessage !== "string" || !rawMessage.trim()) {
      throw new AgentError("invalid_message", 400);
    }
    if (Buffer.byteLength(rawMessage, "utf8") > MAX_TASK_BYTES) {
      throw new AgentError("task_too_large", 413);
    }

    const session = this.getSessionRow(sessionId, userId);
    if (session.status === "cancelled") {
      throw new AgentError("session_cancelled", 409);
    }
    if (this.active.has(sessionId)) {
      throw new AgentError("run_in_progress", 409);
    }
    let userActiveCount = 0;
    for (const activeRun of this.active.values()) {
      if (activeRun.userId === userId) userActiveCount++;
    }
    if (userActiveCount >= MAX_ACTIVE_RUNS_PER_USER) {
      throw new AgentError("concurrency_limit", 429);
    }

    if (!this.secretKey || !/^[\da-fA-F]{64}$/.test(this.secretKey)) {
      throw new AgentError("credential_storage_unavailable", 503);
    }
    const config = resolveUserAiConfiguration(this.db, userId, this.secretKey);
    if (!config) throw new AgentError("provider_not_configured", 400);
    if (!config.apiKey) throw new AgentError("credential_missing", 400);
    if (config.providerId !== session.provider_id || config.modelId !== session.model_id) {
      throw new AgentError("provider_configuration_changed", 409);
    }

    const existingCount = (
      this.db.prepare("SELECT count(*) AS count FROM agent_messages WHERE session_id = ?").get(sessionId) as { count: number }
    ).count;
    if (existingCount >= MAX_MESSAGES) {
      throw new AgentError("message_limit", 429);
    }

    const literalSecrets = [config.apiKey];
    const priorMessages = this.loadHistoryMessages(sessionId, literalSecrets);
    const safeUserMessage = redactText(rawMessage, literalSecrets);
    const now = this.nowIso();
    this.db
      .prepare("INSERT INTO agent_messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)")
      .run(randomUUID(), sessionId, safeUserMessage, now);

    const messages: Message[] = [...priorMessages];
    if (priorMessages.length === 0) {
      const context = this.buildInitialContext(session.workspace_id, userId, literalSecrets);
      const initialPrompt = context ? `${safeUserMessage}\n\n${context}` : safeUserMessage;
      messages.push({ role: "user", content: initialPrompt });
    } else {
      messages.push({ role: "user", content: safeUserMessage });
    }

    const provider = this.providerFactory(config.providerId, config.modelId, config.apiKey);
    const controller = new AbortController();
    this.active.set(sessionId, { userId, controller });
    this.db
      .prepare("UPDATE agent_sessions SET status = 'active', updated_at = ? WHERE id = ?")
      .run(now, sessionId);

    return { session, provider, controller, literalSecrets, messages };
  }

  private finalizeSuccess(
    sessionId: string,
    workspaceId: string,
    userId: string,
    answer: string,
    recordedToolCalls: RecordedToolCall[],
    literalSecrets: readonly string[],
  ) {
    this.assertSessionRetained(sessionId, userId);
    const saved = this.nowIso();
    const safeAnswer = redactText(answer, literalSecrets);
    this.db
      .prepare("INSERT INTO agent_messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)")
      .run(randomUUID(), sessionId, safeAnswer, saved);
    this.db
      .prepare("UPDATE agent_sessions SET status = 'complete', updated_at = ? WHERE id = ?")
      .run(saved, sessionId);
    this.emit(sessionId, "complete", { message: safeAnswer }, literalSecrets);

    const pendingProposals = this.workspace
      .changes(workspaceId, userId)
      .filter((change: { status: string }) => change.status === "pending");

    return {
      message: safeAnswer,
      toolCalls: recordedToolCalls,
      proposals: redactValue(pendingProposals, literalSecrets),
    };
  }

  private handleRunError(
    sessionId: string,
    userId: string,
    error: unknown,
    literalSecrets: readonly string[],
  ): never {
    const safeError =
      error instanceof AgentError
        ? error
        : error instanceof WorkspaceError
          ? new AgentError("workspace_unavailable", 503)
          : providerError(error, literalSecrets);

    if (safeError.code !== "session_not_found") {
      try {
        this.db
          .prepare("UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?")
          .run(safeError.code === "cancelled" ? "cancelled" : "error", this.nowIso(), sessionId, userId);
        this.emit(sessionId, "error", { error: safeError.code }, literalSecrets);
      } catch {
        // Session may have been deleted concurrently (e.g., key rotation)
      }
    }
    throw safeError;
  }

  async message(
    sessionId: string,
    userId: string,
    rawMessage: unknown,
  ): Promise<{ message: string; toolCalls: RecordedToolCall[]; proposals: any[] }> {
    const prep = this.prepareMessageRun(sessionId, userId, rawMessage);
    const overallTimeout = setTimeout(() => prep.controller.abort("timeout"), this.overallTimeoutMs);
    const state = { calls: 0, generatedTextBytes: 0, toolArgumentBytes: 0, toolOutputBytes: 0 };
    const recordedToolCalls: RecordedToolCall[] = [];
    let answer = "";

    try {
      for (let round = 0; round < MAX_PROVIDER_ROUNDS; round++) {
        if (prep.controller.signal.aborted) throw abortError(prep.controller.signal);
        this.assertSessionRetained(sessionId, userId);
        this.emit(sessionId, "progress", { phase: "model_request", round: round + 1 }, prep.literalSecrets);

        const roundResult = await this.runRound(
          prep.provider,
          prep.messages,
          sessionId,
          userId,
          prep.controller,
          prep.literalSecrets,
          state,
        );

        this.assertSessionRetained(sessionId, userId);

        if (roundResult.callsFound.length === 0) {
          answer = roundResult.text;
          prep.messages.push({ role: "assistant", content: roundResult.text });
          break;
        }

        if (round === MAX_PROVIDER_ROUNDS - 1) {
          throw new AgentError("tool_limit", 429);
        }

        this.executeCalls(
          sessionId,
          prep.session.workspace_id,
          userId,
          roundResult.callsFound,
          prep.literalSecrets,
          state,
          recordedToolCalls,
          prep.messages,
          roundResult.text,
        );
      }

      if (prep.controller.signal.aborted) throw abortError(prep.controller.signal);
      return this.finalizeSuccess(
        sessionId,
        prep.session.workspace_id,
        userId,
        answer,
        recordedToolCalls,
        prep.literalSecrets,
      );
    } catch (error) {
      return this.handleRunError(sessionId, userId, error, prep.literalSecrets);
    } finally {
      clearTimeout(overallTimeout);
      this.active.delete(sessionId);
    }
  }

  async runOneShotForTesting(
    sessionId: string,
    userId: string,
    rawMessage: unknown,
  ): Promise<{ message: string; toolCalls: RecordedToolCall[]; proposals: any[] }> {
    if (process.env.POCKETCODE_ENABLE_AGENT_SMOKE !== "1") {
      throw new AgentError("smoke_not_enabled", 403);
    }
    const prep = this.prepareMessageRun(sessionId, userId, rawMessage);
    const overallTimeout = setTimeout(() => prep.controller.abort("timeout"), this.overallTimeoutMs);
    const state = { calls: 0, generatedTextBytes: 0, toolArgumentBytes: 0, toolOutputBytes: 0 };
    const recordedToolCalls: RecordedToolCall[] = [];

    try {
      if (prep.controller.signal.aborted) throw abortError(prep.controller.signal);
      this.assertSessionRetained(sessionId, userId);
      this.emit(sessionId, "progress", { phase: "model_request", round: 1 }, prep.literalSecrets);

      const roundResult = await this.runRound(
        prep.provider,
        prep.messages,
        sessionId,
        userId,
        prep.controller,
        prep.literalSecrets,
        state,
      );

      this.assertSessionRetained(sessionId, userId);

      if (roundResult.callsFound.length > 0) {
        this.executeCalls(
          sessionId,
          prep.session.workspace_id,
          userId,
          roundResult.callsFound,
          prep.literalSecrets,
          state,
          recordedToolCalls,
          prep.messages,
          roundResult.text,
        );
      }

      return this.finalizeSuccess(
        sessionId,
        prep.session.workspace_id,
        userId,
        roundResult.text,
        recordedToolCalls,
        prep.literalSecrets,
      );
    } catch (error) {
      return this.handleRunError(sessionId, userId, error, prep.literalSecrets);
    } finally {
      clearTimeout(overallTimeout);
      this.active.delete(sessionId);
    }
  }

  close(): void {
    for (const { controller } of this.active.values()) {
      controller.abort("cancelled");
    }
    this.active.clear();
    this.eventHistory.clear();
  }
}
