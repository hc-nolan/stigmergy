// A fake OpenID Connect provider: discovery, an authorization endpoint that signs the browser in at
// once as `subject`, and a token endpoint that checks the client's secret, the redirect URI and the
// PKCE verifier before it hands back an ID token. The token is unsigned, because a client that gets
// it straight from the token endpoint checks its claims and not its signature.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface FakeOidcOptions {
  clientId: string;
  clientSecret: string;
  /** Who signs in. Changeable between sign-ins. */
  subject?: string;
}

interface Grant {
  challenge: string;
  nonce: string;
  redirectUri: string;
}

export class FakeOidc {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Who the next sign-in is. */
  subject: string;
  /** Claims laid over the next ID tokens, to make one wrong on purpose. */
  override: Record<string, unknown> = {};
  /** The token endpoint's requests, in order. */
  readonly tokenRequests: URLSearchParams[] = [];
  readonly #server: Server;
  readonly #grants = new Map<string, Grant>();

  private constructor(server: Server, options: FakeOidcOptions) {
    this.#server = server;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.subject = options.subject ?? "operator";
  }

  /** Listen on a free loopback port. */
  static async start(options: FakeOidcOptions): Promise<FakeOidc> {
    let provider: FakeOidc | undefined;
    const server = createServer((request, response) => {
      void provider?.serve(request, response);
    });
    provider = new FakeOidc(server, options);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return provider;
  }

  get issuer(): string {
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("not listening");
    return `http://127.0.0.1:${address.port}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      json(response, 200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
      });
      return;
    }
    if (url.pathname === "/authorize") {
      this.authorize(url, response);
      return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      this.token(request, new URLSearchParams(await bodyOf(request)), response);
      return;
    }
    response.writeHead(404).end();
  }

  private authorize(url: URL, response: ServerResponse): void {
    const query = url.searchParams;
    const redirectUri = query.get("redirect_uri");
    const challenge = query.get("code_challenge");
    if (
      query.get("client_id") !== this.clientId ||
      query.get("response_type") !== "code" ||
      query.get("code_challenge_method") !== "S256" ||
      redirectUri === null ||
      challenge === null
    ) {
      response.writeHead(400).end("bad authorization request");
      return;
    }
    const code = randomBytes(16).toString("hex");
    this.#grants.set(code, { challenge, nonce: query.get("nonce") ?? "", redirectUri });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", query.get("state") ?? "");
    response.writeHead(302, { location: back.href }).end();
  }

  private token(request: IncomingMessage, form: URLSearchParams, response: ServerResponse): void {
    this.tokenRequests.push(form);
    const expected = `Basic ${Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString("base64")}`;
    if (request.headers.authorization !== expected) {
      json(response, 401, { error: "invalid_client" });
      return;
    }
    const code = form.get("code") ?? "";
    const grant = this.#grants.get(code);
    this.#grants.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    if (
      grant === undefined ||
      form.get("grant_type") !== "authorization_code" ||
      form.get("redirect_uri") !== grant.redirectUri ||
      createHash("sha256").update(verifier).digest("base64url") !== grant.challenge
    ) {
      json(response, 400, { error: "invalid_grant" });
      return;
    }
    const claims = {
      iss: this.issuer,
      aud: this.clientId,
      sub: this.subject,
      nonce: grant.nonce,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
      ...this.override,
    };
    const part = (value: object): string =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    json(response, 200, {
      access_token: "unused",
      token_type: "Bearer",
      id_token: `${part({ alg: "none" })}.${part(claims)}.`,
    });
  }
}

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
