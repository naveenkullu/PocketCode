import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractProviderErrorDetails, isNetworkError } from "../src/agents/agent-runtime.js";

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
    assert.equal(isNetworkError({ code: "ECONNREFUSED" }), true);
  });

  it("detects ENOTFOUND", () => {
    assert.equal(isNetworkError({ code: "ENOTFOUND" }), true);
  });

  it("detects ETIMEDOUT", () => {
    assert.equal(isNetworkError({ code: "ETIMEDOUT" }), true);
  });

  it("detects ESOCKETTIMEDOUT", () => {
    assert.equal(isNetworkError({ code: "ESOCKETTIMEDOUT" }), true);
  });

  it("detects ENETUNREACH", () => {
    assert.equal(isNetworkError({ code: "ENETUNREACH" }), true);
  });

  it("detects EAI_AGAIN", () => {
    assert.equal(isNetworkError({ code: "EAI_AGAIN" }), true);
  });

  it("detects UND_ERR_CONNECT_TIMEOUT", () => {
    assert.equal(isNetworkError({ code: "UND_ERR_CONNECT_TIMEOUT" }), true);
  });

  it("detects FetchError with network message", () => {
    assert.equal(isNetworkError({ name: "FetchError", message: "fetch failed: network error" }), true);
  });

  it("detects NetworkError", () => {
    assert.equal(isNetworkError({ name: "NetworkError", message: "connection refused" }), true);
  });

  it("detects TypeError with fetch failed", () => {
    assert.equal(isNetworkError({ name: "TypeError", message: "fetch failed" }), true);
  });

  it("returns false for non-network errors", () => {
    assert.equal(isNetworkError({ code: "OTHER_ERROR" }), false);
  });
});
