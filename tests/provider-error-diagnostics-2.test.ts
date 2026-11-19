import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractProviderErrorDetails, isNetworkError, providerError, ProviderErrorDiagnostics, AgentError } from "../src/agents/agent-runtime.js";

describe("Provider Error Diagnostics - extractProviderErrorDetails (more)", () => {
  it("extracts retry-after from error.retryAfter", () => {
    const error = { retryAfter: "60" };
    const details = extractProviderErrorDetails(error);
    assert.equal(details.retryAfterSeconds, 60);
  });

  it("extracts retry-after from error.response.headers", () => {
    const error = { response: { headers: { "retry-after": "120" } } };
    const details = extractProviderErrorDetails(error);
    assert.equal(details.retryAfterSeconds, 120);
  });

  it("extracts request ID from error.requestId", () => {
    const error = { requestId: "req-abc123" };
    const details = extractProviderErrorDetails(error);
    assert.equal(details.requestId, "req-abc123");
  });

  it("extracts request ID from error.response.headers", () => {
    const error = { response: { headers: { "x-request-id": "req-xyz789" } } };
    const details = extractProviderErrorDetails(error);
    assert.equal(details.requestId, "req-xyz789");
  });

  it("traverses error.cause chain", () => {
    const rootCause = { statusCode: 503 };
    const error = { cause: rootCause };
    const details = extractProviderErrorDetails(error);
    assert.equal(details.httpStatus, 503);
  });

  it("handles string error", () => {
    const error = "network error";
    const details = extractProviderErrorDetails(error);
    assert.equal(details.httpStatus, undefined);
  });

  it("handles null error", () => {
    const error = null;
    const details = extractProviderErrorDetails(error);
    assert.equal(details.httpStatus, undefined);
  });
});

describe("isNetworkError", () => {
  it("detects ECONNREFUSED", () => {
    const error = { code: "ECONNREFUSED" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects ENOTFOUND", () => {
    const error = { code: "ENOTFOUND" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects ETIMEDOUT", () => {
    const error = { code: "ETIMEDOUT" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects ESOCKETTIMEDOUT", () => {
    const error = { code: "ESOCKETTIMEDOUT" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects ENETUNREACH", () => {
    const error = { code: "ENETUNREACH" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects EAI_AGAIN", () => {
    const error = { code: "EAI_AGAIN" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects UND_ERR_CONNECT_TIMEOUT", () => {
    const error = { code: "UND_ERR_CONNECT_TIMEOUT" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects FetchError with network message", () => {
    const error = { name: "FetchError", message: "fetch failed: network error" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects NetworkError", () => {
    const error = { name: "NetworkError", message: "connection refused" };
    assert.equal(isNetworkError(error), true);
  });

  it("detects TypeError with fetch failed", () => {
    const error = { name: "TypeError", message: "fetch failed" };
    assert.equal(isNetworkError(error), true);
  });

  it("returns false for non-network errors", () => {
    const error = { code: "OTHER_ERROR" };
    assert.equal(isNetworkError(error), false);
  });
});