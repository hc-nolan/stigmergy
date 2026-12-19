// Signing in through an OpenID Connect provider, for a browser that is not on the hub's machine.
//
// The hub is a confidential client using the authorization code flow with PKCE. It learns the
// provider's endpoints from its discovery document, exchanges the code at the token endpoint over a
// direct connection, and reads the subject from the ID token that exchange returns. Only subjects on
// the allowlist get a sign-in session: a random token in an HttpOnly cookie, stored here as its hash
// with an expiry, so a restart keeps everyone signed in and a stolen database holds no usable token.

import { createHash, randomBytes } from "node:crypto";
import type { Database } from "./db.ts";

/** Where the provider sends the browser back to, under the public origin. */
export const CALLBACK_PATH = "/auth/callback";
/** Where a browser starts signing in. `?next=` is the hub path to return to. */
export const LOGIN_PATH = "/auth/login";
/** Where a browser signs out (POST). */
export const LOGOUT_PATH = "/auth/logout";

const SESSION_COOKIE = "stigmergy_session";
const LOGIN_COOKIE = "stigmergy_login";

/** How long a sign-in lasts before the provider is asked again. */
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a browser has to come back from the provider. */
const LOGIN_MS = 10 * 60 * 1000;
/** Clock skew allowed when reading an ID token's expiry. */
const SKEW_MS = 60 * 1000;
/** How long a request to the provider may take. */
const PROVIDER_TIMEOUT_MS = 10 * 1000;

export interface OidcSettings {
  /** The provider's issuer URL, exactly as its discovery document states it. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** The `sub` claims allowed in. Never empty: a hub open to everyone the provider knows is refused. */
  allowedSubjects: readonly string[];
  /** The origin the browser reaches the hub at, such as `https://hub.example.org`. */
  publicOrigin: string;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
}

/** What a route answers: a status, the headers to set and a short text body. */
export interface AuthResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
}

/** A sign-in that failed for a reason the browser should see. */
export class SignInError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Oidc {
  readonly #db: Database;
  readonly #settings: OidcSettings;
  readonly #allowed: ReadonlySet<string>;
  readonly #origin: URL;
  readonly #secure: boolean;
  readonly #now: () => number;
  #discovery: Promise<Discovery> | undefined;

  constructor(db: Database, settings: OidcSettings, now: () => number = Date.now) {
    if (settings.allowedSubjects.length === 0) {
      throw new Error("OIDC needs at least one allowed subject");
    }
    if (settings.clientId === "" || settings.clientSecret === "") {
      throw new Error("OIDC needs a client id and a client secret");
    }
    const origin = new URL(settings.publicOrigin);
    if (origin.origin !== settings.publicOrigin.replace(/\/$/, "")) {
      throw new Error(`the public origin must be an origin only, such as https://hub.example.org`);
    }
    // A session cookie sent in the clear can be replayed by anyone on the path, so plain http is
    // only accepted for a loopback origin, which is what a test on one machine uses.
    if (origin.protocol !== "https:" && !isLoopbackHost(origin.hostname)) {
      throw new Error("the public origin must be https");
    }
    this.#db = db;
    this.#settings = settings;
    this.#allowed = new Set(settings.allowedSubjects);
    this.#origin = origin;
    this.#secure = origin.protocol === "https:";
    this.#now = now;
  }

  /** The public origin, as a browser's `Origin` header states it. */
  get origin(): string {
    return this.#origin.origin;
  }

  /** The allowed subject a request's session cookie belongs to, or undefined. */
  subjectOf(cookieHeader: string | undefined): string | undefined {
    const token = cookieValue(cookieHeader, SESSION_COOKIE);
    if (token === undefined) return undefined;
    const row = this.#db
      .prepare("select subject, expires_at from auth_session where token_hash = ?")
      .get(hashOf(token)) as { subject: string; expires_at: number } | undefined;
    if (row === undefined || row.expires_at <= this.#now()) return undefined;
    // The allowlist is read on every use, so a subject taken off it is out at the next request.
    return this.#allowed.has(row.subject) ? row.subject : undefined;
  }

  /** Send the browser to the provider, remembering where it should come back to. */
  async login(next: string | null): Promise<AuthResponse> {
    const discovery = await this.#discover();
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const now = this.#now();
    this.#db.prepare("delete from auth_login where expires_at <= ?").run(now);
    this.#db
      .prepare(
        "insert into auth_login (state, verifier, nonce, next, expires_at) values (?, ?, ?, ?, ?)",
      )
      .run(state, verifier, nonce, safeNext(next), now + LOGIN_MS);
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.#settings.clientId);
    url.searchParams.set("redirect_uri", this.#redirectUri());
    url.searchParams.set("scope", "openid");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
    url.searchParams.set("code_challenge_method", "S256");
    return {
      status: 302,
      headers: {
        location: url.href,
        "set-cookie": this.#cookie(LOGIN_COOKIE, state, LOGIN_MS, CALLBACK_PATH),
        "cache-control": "no-store",
      },
      body: "",
    };
  }

  /**
   * Finish a sign-in: check the state against the cookie that started it, exchange the code, and
   * mint a session for an allowed subject. Throws a `SignInError` the route shows as it is.
   */
  async callback(query: URLSearchParams, cookieHeader: string | undefined): Promise<AuthResponse> {
    const state = query.get("state");
    // The state has to match the cookie set on this browser when it left, or someone else's
    // sign-in could be finished in it.
    if (state === null || state !== cookieValue(cookieHeader, LOGIN_COOKIE)) {
      throw new SignInError(400, "this sign-in was not started in this browser");
    }
    const pending = this.#db
      .prepare("delete from auth_login where state = ? returning verifier, nonce, next, expires_at")
      .get(state) as
      | { verifier: string; nonce: string; next: string; expires_at: number }
      | undefined;
    if (pending === undefined || pending.expires_at <= this.#now()) {
      throw new SignInError(400, "this sign-in expired; start again");
    }
    const failure = query.get("error");
    if (failure !== null) {
      throw new SignInError(403, `the provider refused the sign-in: ${failure}`);
    }
    const code = query.get("code");
    if (code === null) throw new SignInError(400, "the provider sent no code");

    const subject = await this.#exchange(code, pending.verifier, pending.nonce);
    if (!this.#allowed.has(subject)) {
      throw new SignInError(403, "this account is not allowed on this hub");
    }
    const token = randomToken();
    const now = this.#now();
    this.#db.prepare("delete from auth_session where expires_at <= ?").run(now);
    this.#db
      .prepare(
        "insert into auth_session (token_hash, subject, created_at, expires_at) values (?, ?, ?, ?)",
      )
      .run(hashOf(token), subject, now, now + SESSION_MS);
    return {
      status: 302,
      headers: {
        location: pending.next,
        "set-cookie": [
          this.#cookie(SESSION_COOKIE, token, SESSION_MS, "/"),
          this.#cookie(LOGIN_COOKIE, "", 0, CALLBACK_PATH),
        ],
        "cache-control": "no-store",
      },
      body: "",
    };
  }

  /** End the session the cookie names, and clear the cookie. */
  logout(cookieHeader: string | undefined): AuthResponse {
    const token = cookieValue(cookieHeader, SESSION_COOKIE);
    if (token !== undefined) {
      this.#db.prepare("delete from auth_session where token_hash = ?").run(hashOf(token));
    }
    return {
      status: 204,
      headers: { "set-cookie": this.#cookie(SESSION_COOKIE, "", 0, "/") },
      body: "",
    };
  }

  #redirectUri(): string {
    return new URL(CALLBACK_PATH, this.#origin).href;
  }

  /** The provider's endpoints, read once. A failed read is forgotten so the next sign-in retries. */
  #discover(): Promise<Discovery> {
    this.#discovery ??= this.#readDiscovery().catch((error: unknown) => {
      this.#discovery = undefined;
      throw error;
    });
    return this.#discovery;
  }

  async #readDiscovery(): Promise<Discovery> {
    const issuer = this.#settings.issuer.replace(/\/$/, "");
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new SignInError(502, `the provider's discovery answered ${response.status}`);
    }
    const document = (await response.json()) as Partial<Discovery>;
    // The issuer in the document must be the one configured, or ID tokens would be checked
    // against an issuer nobody chose.
    if (document.issuer !== this.#settings.issuer) {
      throw new SignInError(502, "the provider's discovery names a different issuer");
    }
    if (
      typeof document.authorization_endpoint !== "string" ||
      typeof document.token_endpoint !== "string"
    ) {
      throw new SignInError(502, "the provider's discovery has no authorization or token endpoint");
    }
    return document as Discovery;
  }

  /**
   * Exchange the code and return the ID token's subject. The token comes straight from the token
   * endpoint over a connection the hub opened, so its claims are checked but its signature is not:
   * OpenID Connect Core 3.1.3.7 allows that for a token received this way.
   */
  async #exchange(code: string, verifier: string, nonce: string): Promise<string> {
    const discovery = await this.#discover();
    const credentials = `${encodeURIComponent(this.#settings.clientId)}:${encodeURIComponent(this.#settings.clientSecret)}`;
    const response = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.#redirectUri(),
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new SignInError(502, `the provider's token endpoint answered ${response.status}`);
    }
    const body = (await response.json()) as { id_token?: unknown };
    if (typeof body.id_token !== "string") {
      throw new SignInError(502, "the provider returned no ID token");
    }
    const claims = claimsOf(body.id_token);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const problem =
      claims.iss !== discovery.issuer
        ? "it names a different issuer"
        : !audience.includes(this.#settings.clientId)
          ? "it is for a different client"
          : audience.length > 1 && claims.azp !== this.#settings.clientId
            ? "it was issued to a different client"
            : typeof claims.exp !== "number" || claims.exp * 1000 + SKEW_MS <= this.#now()
              ? "it has expired"
              : claims.nonce !== nonce
                ? "it does not answer this sign-in"
                : typeof claims.sub !== "string" || claims.sub === ""
                  ? "it names no subject"
                  : undefined;
    if (problem !== undefined) {
      throw new SignInError(502, `the provider's ID token was refused: ${problem}`);
    }
    return claims.sub as string;
  }

  #cookie(name: string, value: string, maxAgeMs: number, path: string): string {
    const parts = [
      `${name}=${value}`,
      `Path=${path}`,
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (this.#secure) parts.push("Secure");
    return parts.join("; ");
  }
}

/** A JWT's payload, without checking its signature. */
function claimsOf(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1];
  if (payload === undefined) throw new SignInError(502, "the provider's ID token is malformed");
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims === "object" && claims !== null) return claims as Record<string, unknown>;
  } catch {
    // Falls through to the error below.
  }
  throw new SignInError(502, "the provider's ID token is malformed");
}

/** Where to go after signing in: a path on this hub, never another site. */
export function safeNext(next: string | null): string {
  // Browsers drop tabs and newlines from a URL and read a backslash as a slash, so any of them
  // could turn a path into another host; and a newline would not survive as a header anyway.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it looks for.
  if (next === null || !next.startsWith("/") || /[\u0000-\u001f\u007f\\\s]/.test(next)) {
    return "/";
  }
  const base = "http://hub.invalid";
  const url = new URL(next, base);
  return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : "/";
}

/** One cookie's value from a `Cookie` header. */
function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index !== -1 && part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      return value === "" ? undefined : value;
    }
  }
  return undefined;
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Whether a URL host names this machine. */
export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
