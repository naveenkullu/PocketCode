import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { providerError, AgentError } from "../src/agents/agent-runtime.js";

describe("providerError mapping", () => {
  it("maps 400 to provider_bad_request", () => {
    const error = { statusCode: 400 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_bad_request");
    assert.equal(agentError.statusCode, 400);
    assert.equal(agentError.diagnostics?.httpStatus, 400);
  });

  it("maps 401 to provider_auth_error", () => {
    const error = { statusCode: 401 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_auth_error");
    assert.equal(agentError.statusCode, 401);
  });

  it("maps 403 to provider_auth_error", () => {
    const error = { statusCode: 403 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_auth_error");
    assert.equal(agentError.statusCode, 401);
  });

  it("maps 413 to provider_payload_too_large", () => {
    const error = { statusCode: 413 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_payload_too_large");
    assert.equal(agentError.statusCode, 413);
  });

  it("maps 429 to provider_rate_limited", () => {
    const error = { statusCode: 429 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_rate_limited");
    assert.equal(agentError.statusCode, 429);
  });

  it("maps 500 to provider_unavailable", () => {
    const error = { statusCode: 500 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_unavailable");
    assert.equal(agentError.statusCode, 503);
  });

  it("maps 502 to provider_unavailable", () => {
    const error = { statusCode: 502 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_unavailable");
    assert.equal(agentError.statusCode, 503);
  });

  it("maps 503 to provider_unavailable", () => {
    const error = { statusCode: 503 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_unavailable");
    assert.equal(agentError.statusCode, 503);
  });

  it("maps 404 to provider_bad_request", () => {
    const error = { statusCode: 404 };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_bad_request");
    assert.equal(agentError.statusCode, 404);
  });

  it("maps network errors to provider_connection_error", () => {
    const error = { code: "ECONNREFUSED" };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_connection_error");
    assert.equal(agentError.statusCode, 502);
  });

  it("maps timeout to provider_timeout", () => {
    const error = { name: "TimeoutError" };
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_timeout");
    assert.equal(agentError.statusCode, 504);
  });

  it("falls back to provider_error for unknown errors", () => {
    const error = new Error("unknown error");
    const agentError = providerError(error);
    assert.equal(agentError.code, "provider_error");
    assert.equal(agentError.statusCode, 502);
  });

  it("preserves diagnostics in AgentError", () => {
    const error = { statusCode: 429, code: "RATE_LIMIT", type: "RateLimitError", message: "Too many requests", retryAfter: "60", requestId: "req-123" };
    const agentError = providerError(error);
    assert.deepEqual(agentError.diagnostics, {
      httpStatus: 429,
      providerErrorCode: "RATE_LIMIT",
      providerErrorType: "RateLimitError",
      sanitizedMessage: "Too many requests",
      retryAfterSeconds: 60,
      requestId: "req-123",
    });
  });
});

describe("AgentError with diagnostics", () => {
  it("includes diagnostics in error", () => {
    const error = new AgentError("test_code", 500, { httpStatus: 500, providerErrorCode: "TEST" });
    assert.deepEqual(error.diagnostics, { httpStatus: 500, providerErrorCode: "TEST" });
  });

  it("has correct name", () => {
    const error = new AgentError("test_code", 500);
    assert.equal(error.name, "AgentError");
  });
});