import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractProviderErrorDetails, isNetworkError, providerError, ProviderErrorDiagnostics, AgentError } from "../src/agents/agent-runtime.js";

describe("Provider Error Diagnostics", () => {
  describe("extractProviderErrorDetails", () => {
    it("extracts HTTP status from error.statusCode", () => {
      const error = { statusCode: 429 };
      const details = extractProviderErrorDetails(error);
      assert.equal(details.httpStatus, 429);
    });

    it("extracts HTTP status from error.status", () => {
      const error = { status: 500 };
      const details = extractProviderErrorDetails(error);
      assert.equal(details.httpStatus, 500);
    });

    it("extracts HTTP status from error.response.status", () => {
      const error = { response: { status: 413 } };
      const details = extractProviderErrorDetails(error);
      assert.equal(details.httpStatus, 413);
    });

    it("extracts provider error code", () => {
      const error = { code: "TOKEN_LIMIT_EXCEEDED" };
      const details = extractProviderErrorDetails(error);
      assert.equal(details.providerErrorCode, "TOKEN_LIMIT_EXCEEDED");
    });

    it("extracts provider error type", () => {
      const error = { type: "RateLimitError" };
      const details = extractProviderErrorDetails(error);
      assert.equal(details.providerErrorType, "RateLimitError");
    });

    it("sanitizes message and redacts API keys", () => {
      const error = { message: "Invalid API key: sk-abcdefghijklmnopqrstuvwxyz123456" };
      const details = extractProviderErrorDetails(error);
      assert.ok(details.sanitizedMessage.includes("[REDACTED_API_KEY]"));
      assert.ok(!details.sanitizedMessage.includes("sk-abcdefghijklmnopqrstuvwxyz123456"));
    });

    it("sanitizes message and redacts GitHub tokens", () => {
      const error = { message: "Token ghp_abcdefghijklmnopqrstuvwxyz123456 invalid" };
      const details = extractProviderErrorDetails(error);
      assert.ok(details.sanitizedMessage.includes("[REDACTED_GITHUB_TOKEN]"));
      assert.ok(!details.sanitizedMessage.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"));
    });

    it("sanitizes Bearer tokens", () => {
      const error = { message: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" };
      const details = extractProviderErrorDetails(error);
      // Current production behavior: both Bearer and Authorization regexes match,
      // resulting in "Authorization: [REDACTED] [REDACTED]"
      assert.equal(details.sanitizedMessage, "Authorization: [REDACTED] [REDACTED]");
      assert.ok(!details.sanitizedMessage.includes("abcdefghijklmnopqrstuvwxyz123456"));
    });

    it("sanitizes Authorization header", () => {
      const error = { message: 'Authorization: Basic dXNlcjpwYXNz' };
      const details = extractProviderErrorDetails(error);
      assert.ok(details.sanitizedMessage.includes("Authorization: [REDACTED]"));
    });
  });
});