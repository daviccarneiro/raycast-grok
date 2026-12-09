import { LocalStorage } from "@raycast/api";
import { z } from "zod";

// Public xAI OAuth client used by Grok Build. Consent is labeled Grok Build.
export const OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";
export const OAUTH_ISSUER = "https://auth.x.ai";
const DISCOVERY_URL = `${OAUTH_ISSUER}/.well-known/openid-configuration`;

export const API_BASE = "https://api.x.ai/v1";
export const SUBSCRIPTION_BASE = "https://cli-chat-proxy.grok.com/v1";
// The subscription proxy only serves clients that identify as the Grok CLI and
// advertise a version at or above its floor; otherwise it answers 426.
export const GROK_CLIENT_VERSION = "1.0.13";
export const USER_AGENT = "Raycast-Grok/1.0";

const SESSION_KEY = "grok-oauth-session";

const Discovery = z.object({
  device_authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
});

const DeviceCode = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url().optional(),
  expires_in: z.number().optional(),
  interval: z.number().optional(),
});

const TokenResponse = z.object({
  access_token: z.string().optional(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  expires_in: z.number().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const Session = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  idToken: z.string().optional(),
  expiresAt: z.number(),
  tokenEndpoint: z.string(),
  email: z.string().optional(),
});

export type Session = z.infer<typeof Session>;
export type DeviceAuthorization = z.infer<typeof DeviceCode> & { tokenEndpoint: string };

export class GrokError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

// Only a rejected credential means the user has to sign in again.
export function isAuthError(error: unknown) {
  return error instanceof GrokError && (error.status === 401 || error.status === 403);
}

export const MISSING_AUTH =
  "Sign in with your SuperGrok or X Premium+ subscription, or add an xAI API key in the extension preferences.";

export type Credentials = { token: string; source: "subscription" | "apiKey" };

const API_KEY_STORAGE = "grok-api-key";

export async function loadApiKey() {
  const stored = await LocalStorage.getItem<string>(API_KEY_STORAGE);
  return stored?.trim() || undefined;
}

export async function saveApiKey(apiKey: string) {
  await LocalStorage.setItem(API_KEY_STORAGE, apiKey.trim());
}

export async function clearApiKey() {
  await LocalStorage.removeItem(API_KEY_STORAGE);
}

// A subscription session wins over a stored key, so signing in switches accounts cleanly.
export async function resolveCredentials(): Promise<Credentials | undefined> {
  const session = await validSession();
  if (session) return { token: session.accessToken, source: "subscription" };
  const apiKey = await loadApiKey();
  return apiKey ? { token: apiKey, source: "apiKey" } : undefined;
}

export async function clearCredentials() {
  await clearSession();
  await clearApiKey();
}

export function baseUrlFor(source: Credentials["source"]) {
  return source === "subscription" ? SUBSCRIPTION_BASE : API_BASE;
}

// Subscription traffic carries the CLI identity the proxy requires; API-key traffic keeps the public contract.
export function headersFor(source: Credentials["source"], model?: string) {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
  if (source === "subscription") {
    headers["X-XAI-Token-Auth"] = "xai-grok-cli";
    headers["x-grok-client-version"] = GROK_CLIENT_VERSION;
    if (model) headers["x-grok-model-override"] = model;
  }
  return headers;
}

function trusted(endpoint: string, label: string) {
  const url = new URL(endpoint);
  if (url.protocol === "https:" && (url.hostname === "x.ai" || url.hostname.endsWith(".x.ai"))) return endpoint;
  throw new GrokError(`xAI returned an untrusted ${label}.`);
}

async function postForm(url: string, body: Record<string, string>, timeout = 30_000) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(timeout),
  });
  const json: unknown = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, json };
}

export async function startDeviceAuthorization(): Promise<DeviceAuthorization> {
  const discoveryResponse = await fetch(DISCOVERY_URL, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15_000),
  });
  if (!discoveryResponse.ok) throw new GrokError(`Could not start xAI sign-in (HTTP ${discoveryResponse.status}).`);
  const discovery = Discovery.parse(await discoveryResponse.json());
  const deviceEndpoint = trusted(discovery.device_authorization_endpoint, "sign-in endpoint");
  const tokenEndpoint = trusted(discovery.token_endpoint, "token endpoint");
  const { ok, status, json } = await postForm(deviceEndpoint, { client_id: OAUTH_CLIENT_ID, scope: OAUTH_SCOPE });
  if (!ok) throw new GrokError(`xAI did not start sign-in (HTTP ${status}).`);
  return { ...DeviceCode.parse(json), tokenEndpoint };
}

export async function pollDeviceAuthorization(authorization: DeviceAuthorization, signal?: AbortSignal) {
  const deadline = Date.now() + (authorization.expires_in ?? 300) * 1000;
  let interval = Math.max((authorization.interval ?? 5) * 1000, 1000);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new GrokError("Sign-in cancelled.");
    const { ok, status, json } = await postForm(authorization.tokenEndpoint, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: OAUTH_CLIENT_ID,
      device_code: authorization.device_code,
    });
    const token = TokenResponse.parse(json ?? {});
    if (ok && token.access_token && token.refresh_token) {
      await saveSession(token, authorization.tokenEndpoint);
      return loadSession();
    }
    if (token.error === "authorization_pending") {
      await delay(interval, signal);
      continue;
    }
    if (token.error === "slow_down") {
      interval += 5000;
      await delay(interval, signal);
      continue;
    }
    if (token.error === "access_denied" || token.error === "authorization_denied")
      throw new GrokError("xAI sign-in was denied.");
    if (token.error === "expired_token") throw new GrokError("The sign-in code expired. Try again.");
    throw new GrokError(token.error_description ?? `xAI sign-in failed (HTTP ${status}).`);
  }
  throw new GrokError("The sign-in code expired. Try again.");
}

export async function loadSession(): Promise<Session | undefined> {
  const raw = await LocalStorage.getItem<string>(SESSION_KEY);
  if (!raw) return undefined;
  const parsed = Session.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

async function validSession() {
  const session = await loadSession();
  if (!session) return undefined;
  if (session.expiresAt > Date.now() + 60_000) return session;
  return refreshSession(session);
}

async function refreshSession(session: Session) {
  const { ok, json } = await postForm(trusted(session.tokenEndpoint, "token endpoint"), {
    grant_type: "refresh_token",
    client_id: OAUTH_CLIENT_ID,
    refresh_token: session.refreshToken,
  });
  const token = TokenResponse.parse(json ?? {});
  if (!ok || !token.access_token) {
    await clearSession();
    throw new GrokError("The subscription session expired. Sign in again.", 401);
  }
  await saveSession({ ...token, refresh_token: token.refresh_token ?? session.refreshToken }, session.tokenEndpoint);
  return loadSession();
}

async function saveSession(token: z.infer<typeof TokenResponse>, tokenEndpoint: string) {
  if (!token.access_token || !token.refresh_token) throw new GrokError("xAI did not return a usable session.");
  const payload = jwtPayload(token.id_token ?? token.access_token);
  const session: Session = {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    idToken: token.id_token,
    expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
    tokenEndpoint,
    email: typeof payload.email === "string" ? payload.email : undefined,
  };
  await LocalStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export async function clearSession() {
  await LocalStorage.removeItem(SESSION_KEY);
}

function jwtPayload(token: string): Record<string, unknown> {
  try {
    const part = token.split(".")[1];
    if (!part) return {};
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new GrokError("Sign-in cancelled."));
      },
      { once: true },
    );
  });
}

const ListedModel = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    owned_by: z.string().optional(),
    context_length: z.number().optional(),
    context_window: z.number().optional(),
    max_context_length: z.number().optional(),
    api_backend: z.string().optional(),
    supports_reasoning_effort: z.boolean().optional(),
    reasoning_efforts: z.array(z.union([z.string(), z.object({ value: z.string() }).passthrough()])).optional(),
    aliases: z.array(z.string()).optional(),
  })
  .passthrough();

const ModelList = z.object({ data: z.array(ListedModel).optional(), models: z.array(ListedModel).optional() });

export type GrokModel = {
  id: string;
  title: string;
  description?: string;
  contextWindow?: number;
  tools: boolean;
  vision: boolean;
  reasoning: string[];
};

const EFFORTS = ["none", "low", "medium", "high", "xhigh"];
const NON_CHAT = /image|imagine|video|tts|stt|whisper|embed|audio|voice|realtime/i;

export async function loadModels(credentials: Credentials): Promise<GrokModel[]> {
  const response = await fetch(`${baseUrlFor(credentials.source)}/models`, {
    headers: { Authorization: `Bearer ${credentials.token}`, ...headersFor(credentials.source) },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new GrokError(
      credentials.source === "subscription"
        ? "xAI rejected the subscription session. Sign in again."
        : "xAI rejected the API key. Check it in the extension preferences.",
      response.status,
    );
  }
  if (!response.ok) {
    // The Console API reports a bad key as 400 invalid-argument rather than 401.
    const detail = await response.text().catch(() => "");
    if (credentials.source === "apiKey" && /api key/i.test(detail))
      throw new GrokError("xAI rejected the API key. Check it in the extension preferences.", 401);
    throw new GrokError(`Could not load Grok models (HTTP ${response.status}).`, response.status);
  }
  const list = ModelList.parse(await response.json());
  const seen = new Set<string>();
  return (list.data ?? list.models ?? [])
    .filter((model) => isChatModel(model))
    .filter((model) => !seen.has(model.id) && seen.add(model.id))
    .map((model) => ({
      id: model.id,
      title: titleFor(model),
      description: credentials.source === "subscription" ? "Included in your Grok subscription" : priceFor(model.id),
      contextWindow: model.context_length ?? model.context_window ?? model.max_context_length,
      tools: true,
      vision: /vision|grok-4|grok-2-vision/i.test(model.id),
      reasoning: effortsFor(model),
    }));
}

function isChatModel(model: z.infer<typeof ListedModel>) {
  if (NON_CHAT.test(model.id) || (model.owned_by && NON_CHAT.test(model.owned_by))) return false;
  const backend = model.api_backend?.toLowerCase();
  return !backend || backend === "responses" || backend === "chat" || backend === "language";
}

function titleFor(model: z.infer<typeof ListedModel>) {
  if (model.name && model.name !== model.id) return model.name;
  return model.id
    .replace(/^grok-/, "Grok ")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function effortsFor(model: z.infer<typeof ListedModel>) {
  const listed = (model.reasoning_efforts ?? [])
    .map((entry) => (typeof entry === "string" ? entry : entry.value))
    .filter((effort) => EFFORTS.includes(effort));
  if (listed.length > 0) return listed;
  if (model.supports_reasoning_effort || /grok-4|reasoning/i.test(model.id)) return ["low", "medium", "high"];
  return [];
}

function priceFor(id: string) {
  if (id.startsWith("grok-4.7") || id.startsWith("grok-4-7")) return "$2.00 in · $6.00 out per 1M tokens";
  return undefined;
}

export function defaultEffort(efforts: string[]) {
  return efforts.includes("high") ? "high" : efforts[efforts.length - 1];
}
