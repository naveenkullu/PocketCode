import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createServer, type ServerConfig } from "../src/server/index.js";
import { serializeSessionCookie, serializeOAuthBindingCookie, clearOAuthBindingCookie, validateSession, createSession } from "../src/auth/session-service.js";
import { openDatabase } from "../src/storage/database.js";
import { randomBytes } from "node:crypto";

const KEY = "0123456789abcdef".repeat(4);

describe("CORS configuration", () => {
  it("allows requests from the configured FRONTEND_URL origin", async () => {
    const db = openDatabase(":memory:");
    const config: ServerConfig = { port: 3000, host: "127.0.0.1", publicBaseUrl: "http://localhost:3000", frontendUrl: "http://localhost:5173" };
    const server = createServer({ config, database: db });
    await server.ready();
    const response = await server.inject({ method: "GET", url: "/health", headers: { Origin: "http://localhost:5173" } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(response.headers["access-control-allow-credentials"], "true");
    await server.close();
    db.close();
  });

  it("rejects requests from non-configured origins", async () => {
    const db = openDatabase(":memory:");
    const config: ServerConfig = { port: 3000, host: "127.0.0.1", publicBaseUrl: "http://localhost:3000", frontendUrl: "http://localhost:5173" };
    const server = createServer({ config, database: db });
    await server.ready();
    const response = await server.inject({ method: "GET", url: "/health", headers: { Origin: "http://malicious.example.com" } });
    assert.equal(response.statusCode, 403);
    await server.close();
    db.close();
  });

  it("handles OPTIONS preflight correctly", async () => {
    const db = openDatabase(":memory:");
    const config: ServerConfig = { port: 3000, host: "127.0.0.1", publicBaseUrl: "http://localhost:3000", frontendUrl: "http://localhost:5173" };
    const server = createServer({ config, database: db });
    await server.ready();
    const response = await server.inject({
      method: "OPTIONS", url: "/health",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-csrf-token, content-type" },
    });
    assert.equal(response.statusCode, 204);
    assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(response.headers["access-control-allow-credentials"], "true");
    assert.ok(response.headers["access-control-allow-methods"]?.includes("POST"));
    await server.close();
    db.close();
  });
});

describe("Cookie SameSite behavior", () => {
  it("uses SameSite=None; Secure in production", () => {
    const token = randomBytes(32).toString("base64url");
    const cookie = serializeSessionCookie(token, { isProduction: true });
    assert.ok(cookie.includes("SameSite=None"), "Should use None in production");
    assert.ok(cookie.includes("Secure"), "Should be Secure in production");
    assert.ok(!cookie.includes("SameSite=Lax"), "Should not use Lax in production");
  });

  it("uses SameSite=Lax without Secure in development", () => {
    const token = randomBytes(32).toString("base64url");
    const cookie = serializeSessionCookie(token, { isProduction: false });
    assert.ok(cookie.includes("SameSite=Lax"), "Should use Lax in development");
    assert.ok(!cookie.includes("Secure"), "Should not be Secure in development");
  });

  it("uses SameSite=None for OAuth binding cookie in production", () => {
    const token = randomBytes(32).toString("base64url");
    const cookie = serializeOAuthBindingCookie(token, { isProduction: true });
    assert.ok(cookie.includes("SameSite=None"), "Should use None in production");
    assert.ok(cookie.includes("Secure"), "Should be Secure in production");
  });

  it("uses SameSite=Lax for OAuth binding cookie in development", () => {
    const token = randomBytes(32).toString("base64url");
    const cookie = serializeOAuthBindingCookie(token, { isProduction: false });
    assert.ok(cookie.includes("SameSite=Lax"), "Should use Lax in development");
    assert.ok(!cookie.includes("Secure"), "Should not be Secure in development");
  });

  it("clears OAuth binding cookie with matching attributes in production", () => {
    const cleared = clearOAuthBindingCookie({ isProduction: true });
    assert.ok(cleared.includes("SameSite=None"), "Clear should match None in production");
    assert.ok(cleared.includes("Secure"), "Clear should include Secure in production");
    assert.ok(cleared.includes("Max-Age=0"), "Clear should expire immediately");
  });

  it("clears OAuth binding cookie with matching attributes in development", () => {
    const cleared = clearOAuthBindingCookie({ isProduction: false });
    assert.ok(cleared.includes("SameSite=Lax"), "Clear should match Lax in development");
    assert.ok(!cleared.includes("Secure"), "Clear should omit Secure in development");
  });
});

describe("Session verification", () => {
  it("validates session tokens against the database", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO users (id, github_username) VALUES (?, ?)").run("user-123", "user-123");
    const session = createSession(db, "user-123");
    const validated = validateSession(db, session.token);
    assert.ok(validated !== null, "Session should be valid");
    assert.equal(validated.userId, "user-123");
    db.close();
  });

  it("returns null for invalid tokens", () => {
    const db = openDatabase(":memory:");
    const result = validateSession(db, "non-existent-token");
    assert.equal(result, null, "Invalid token should return null");
    db.close();
  });

  it("expires sessions past their TTL", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO users (id, github_username) VALUES (?, ?)").run("user-123", "user-123");
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const session = createSession(db, "user-123", { expiresInMs: 86400000, now: past });
    const result = validateSession(db, session.token, new Date());
    assert.equal(result, null, "Expired session should return null");
    db.close();
  });
});

describe("OAuth callback flow integration", () => {
  it("verifies cross-origin cookie behavior with Fastify server", async () => {
    const db = openDatabase(":memory:");
    const config: ServerConfig = {
      port: 3000, host: "127.0.0.1",
      publicBaseUrl: "http://localhost:3000",
      frontendUrl: "http://localhost:5173",
      isProduction: true,
      githubApp: {
        clientId: "client-id", clientSecret: "client-secret",
        callbackUrl: "http://localhost:3000/auth/github/callback",
        setupUrl: "http://localhost:3000/github/setup",
        tokenEncryptionKey: KEY,
      },
    };
    const server = createServer({ config, database: db });
    await server.ready();

    const response = await server.inject({ method: "GET", url: "/health", headers: { Origin: "http://localhost:5173" } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(response.headers["access-control-allow-credentials"], "true");

    const authResponse = await server.inject({ method: "GET", url: "/auth/me", headers: { Origin: "http://localhost:5173" } });
    assert.equal(authResponse.statusCode, 401);

    const token = randomBytes(32).toString("base64url");
    const cookie = serializeSessionCookie(token, { isProduction: true });
    assert.ok(cookie.includes("SameSite=None"));
    assert.ok(cookie.includes("Secure"));

    await server.close();
    db.close();
  });
});
