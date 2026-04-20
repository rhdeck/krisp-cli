import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";
import open from "open";
import { readConfig, updateConfig } from "./config.js";

export const MCP_URL = "https://mcp.krisp.ai/mcp";
const RESOURCE_METADATA_URL = "https://mcp.krisp.ai/.well-known/oauth-protected-resource";

interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
}

interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

interface RegistrationResponse {
  client_id: string;
  client_secret: string;
  redirect_uris: string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

async function fetchProtectedResourceMetadata(): Promise<ProtectedResourceMetadata> {
  const res = await fetch(RESOURCE_METADATA_URL);
  if (!res.ok) throw new Error(`Failed to fetch resource metadata (${res.status})`);
  return (await res.json()) as ProtectedResourceMetadata;
}

async function fetchAuthServerMetadata(issuer: string): Promise<AuthServerMetadata> {
  const url = `${issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch authorization server metadata (${res.status})`);
  return (await res.json()) as AuthServerMetadata;
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
): Promise<RegistrationResponse> {
  const res = await fetch(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "krisp-cli",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_basic",
    }),
  });
  if (!res.ok) throw new Error(`Client registration failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as RegistrationResponse;
}

function startCallbackServer(): Promise<{
  server: http.Server;
  port: number;
  waitForCode: () => Promise<{ code: string; state: string }>;
}> {
  return new Promise((resolve, reject) => {
    let resolveCode!: (v: { code: string; state: string }) => void;
    let rejectCode!: (e: Error) => void;
    const codePromise = new Promise<{ code: string; state: string }>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });
    const server = http.createServer((req, resp) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        resp.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      if (error) {
        const desc = url.searchParams.get("error_description") ?? "";
        resp.writeHead(400, { "Content-Type": "text/plain" }).end(`${error}: ${desc}`);
        rejectCode(new Error(`Authorization error: ${error} ${desc}`));
        return;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state") ?? "";
      if (!code) {
        resp.writeHead(400, { "Content-Type": "text/plain" }).end("Missing code");
        rejectCode(new Error("Missing code in callback"));
        return;
      }
      resp.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
        `<!doctype html><meta charset="utf-8"><title>Krisp CLI</title>
<body style="font-family: system-ui, sans-serif; padding: 2.5rem; max-width: 32rem;">
<h2>Signed in.</h2>
<p>You can close this tab and return to your terminal.</p>
</body>`,
      );
      resolveCode({ code, state });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind local callback server"));
        return;
      }
      resolve({ server, port: addr.port, waitForCode: () => codePromise });
    });
  });
}

export async function login(): Promise<void> {
  const resource = await fetchProtectedResourceMetadata();
  const issuer = resource.authorization_servers[0];
  if (!issuer) throw new Error("No authorization server advertised by Krisp MCP");
  const meta = await fetchAuthServerMetadata(issuer);
  if (!meta.registration_endpoint) {
    throw new Error("Krisp authorization server does not support dynamic client registration");
  }
  const scopes = (resource.scopes_supported ?? meta.scopes_supported ?? []).join(" ");

  const { server, port, waitForCode } = await startCallbackServer();
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const client = await registerClient(meta.registration_endpoint, redirectUri);
    const { verifier, challenge } = generatePKCE();
    const state = base64url(crypto.randomBytes(16));

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    if (scopes) authUrl.searchParams.set("scope", scopes);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    console.error("Opening browser to sign in to Krisp...");
    console.error(`If it doesn't open, visit:\n  ${authUrl.toString()}\n`);
    await open(authUrl.toString());

    const { code, state: returnedState } = await waitForCode();
    if (returnedState !== state) throw new Error("OAuth state mismatch; aborting.");

    const tokens = await exchangeCodeForToken({
      tokenEndpoint: meta.token_endpoint,
      clientId: client.client_id,
      clientSecret: client.client_secret,
      code,
      redirectUri,
      codeVerifier: verifier,
    });

    await updateConfig({
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: redirectUri,
      authorization_endpoint: meta.authorization_endpoint,
      token_endpoint: meta.token_endpoint,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000 - 30_000,
      scopes: scopes ? scopes.split(" ") : [],
    });
  } finally {
    server.close();
  }
}

async function exchangeCodeForToken(opts: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<TokenResponse> {
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
  const res = await fetch(opts.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.codeVerifier,
    }).toString(),
  });
  if (!res.ok) throw new Error(`Token exchange failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as TokenResponse;
}

export async function refreshAccessToken(): Promise<string> {
  const cfg = await readConfig();
  if (!cfg.refresh_token || !cfg.client_id || !cfg.client_secret || !cfg.token_endpoint) {
    throw new Error("Not authenticated. Run `krisp auth`.");
  }
  const basic = Buffer.from(`${cfg.client_id}:${cfg.client_secret}`).toString("base64");
  const res = await fetch(cfg.token_endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basic}`,
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cfg.refresh_token,
    }).toString(),
  });
  if (!res.ok) {
    throw new Error(
      `Token refresh failed (${res.status}). Run \`krisp auth\` to sign in again.`,
    );
  }
  const tokens = (await res.json()) as TokenResponse;
  await updateConfig({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? cfg.refresh_token,
    expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000 - 30_000,
  });
  return tokens.access_token;
}

export async function getAccessToken(): Promise<string> {
  const cfg = await readConfig();
  if (!cfg.access_token) throw new Error("Not authenticated. Run `krisp auth`.");
  if (cfg.expires_at && Date.now() >= cfg.expires_at) {
    return refreshAccessToken();
  }
  return cfg.access_token;
}
