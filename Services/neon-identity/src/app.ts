import { resolvePublicHost, resolvePublicEndpoint, type PublicHostResolver } from "./server-public-host.js";

import { androidProofSchema, verifyAndroidProof, type AndroidKeyJwk } from "./android-admission.js";
import { playIntegrityDecoder, registerInstallEnrollment, type DecodeInstallToken } from "./android-install.js";
import { InstallCertificateAuthority } from "./install-certificate.js";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyServerOptions } from "fastify";
import { z } from "zod";

import { probeMtaAse, type AseProbe } from "./ase-probe.js";
import { isCanonicalIpv4Endpoint, SERVER_ID_PATTERN, type ServiceConfig } from "./config.js";
import { constantTimeStringEqual, hashToken, openJson, pkceChallenge, randomToken, sealJson } from "./crypto.js";
import type { DiscordClient } from "./discord.js";
import type { IdentityStore, NeonAccount } from "./model.js";
import type { DiscordIdentityPolicy } from "./policy.js";
import { fetchServerAsset, type ServerAssetFetcher } from "./server-assets.js";
import { verifyServerHeartbeatProof } from "./server-identity.js";
import {
    buildPublicServerCatalog,
    isPublicIpv4Address,
    serverHeartbeatSchema,
} from "./server-catalog.js";
import type { TicketSigner } from "./tickets.js";

const OAUTH_COOKIE_NAME = "neon_oauth_v1";
const SERVER_REGISTRY_ACTIVE_SECONDS = 5 * 60;
const SERVER_ASSET_REFRESH_SECONDS = 6 * 60 * 60;
const serverAssetHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const serverIdSchema = z.string().regex(SERVER_ID_PATTERN);
const startAuthorizationSchema = z.object({
    flow_id: z.uuid(),
    browser_token: z.string().min(32).max(256),
});
const pollSchema = z.object({
    flow_id: z.uuid(),
    poll_token: z.string().min(32).max(256),
});
const ticketRequestSchema = z.object({
    android_proof: androidProofSchema.optional(),
    server_id: serverIdSchema,
    server_endpoint: z.string().refine(isCanonicalIpv4Endpoint),
});

interface OAuthCookieState {
    flowId: string;
    state: string;
    verifier: string;
    expiresAt: number;
}

export interface AppDependencies {
    config: ServiceConfig;
    store: IdentityStore;
    discord: DiscordClient;
    policy: DiscordIdentityPolicy;
    ticketSigner: TicketSigner;
    androidTicketSigner?: TicketSigner;
    androidVerifier?: typeof verifyAndroidProof;
    decodeInstallToken?: DecodeInstallToken;
    aseProbe?: AseProbe;
    publicHostResolver?: PublicHostResolver;
    serverAssetFetcher?: ServerAssetFetcher;
    now?: () => Date;
    logger?: FastifyServerOptions["logger"];
}

function accountResponse(account: NeonAccount) {
    return {
        id: account.id,
        discord_id: account.discordId,
        discord_username: account.discordUsername,
        discord_display_name: account.discordDisplayName,
        discord_avatar_hash: account.discordAvatarHash,
    };
}

function authorizationBridgeHtml(): string {
    const nonce = randomToken(18);
    const script = `
(() => {
  const output = document.getElementById("status");
  const values = new URLSearchParams(window.location.hash.slice(1));
  history.replaceState(null, "", window.location.pathname);
  const flow_id = values.get("flow_id");
  const browser_token = values.get("browser_token");
  if (!flow_id || !browser_token) { output.textContent = "This San Andreas Online sign-in link is invalid."; return; }
  fetch(window.location.pathname, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ flow_id, browser_token })
  }).then(async (response) => {
    if (!response.ok) throw new Error("invalid");
    const body = await response.json();
    window.location.replace(body.authorization_url);
  }).catch(() => { output.textContent = "This San Andreas Online sign-in link is invalid or expired."; });
})();`;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>San Andreas Online account</title></head><body><main><h1>San Andreas Online account</h1>
<p id="status">Opening Discord…</p></main><script nonce="${nonce}">${script}</script></body></html>`;
}

function resultHtml(success: boolean): string {
    const title = success ? "Discord linked" : "Sign-in failed";
    const message = success
        ? "Authentication succeeded. You can close this tab and return to San Andreas Online."
        : "Authentication could not be completed. Return to San Andreas Online and try again.";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title></head><body><main><h1>${title}</h1><p>${message}</p></main></body></html>`;
}

function extractBearer(value: string | undefined): string | null {
    if (!value) return null;
    const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(value);
    return match?.[1] ?? null;
}

function registeredServerId(securityRegistry: ReadonlyMap<string, ReadonlySet<string>>, endpoint: string): string {
    for (const [serverId, endpoints] of securityRegistry) {
        if (endpoints.has(endpoint)) return serverId;
    }
    return `community-${endpoint.replaceAll(".", "-").replace(":", "-")}`;
}

function registrationAddress(headers: Record<string, string | string[] | undefined>): string | null {
    const value = headers["x-real-ip"];
    if (typeof value !== "string" || !isPublicIpv4Address(value)) return null;
    return value;
}

export async function buildApp(dependencies: AppDependencies) {
    const { config, discord, policy, store, ticketSigner, androidTicketSigner } = dependencies;
    if (config.androidAdmission && !androidTicketSigner) throw new Error("Missing Android ticket signer");
    const aseProbe = dependencies.aseProbe ?? probeMtaAse;
    const serverAssetFetcher = dependencies.serverAssetFetcher ?? fetchServerAsset;
    const now = dependencies.now ?? (() => new Date());
    const app = Fastify({
        logger: dependencies.logger ?? false,
        trustProxy: config.trustProxy,
        bodyLimit: 16 * 1024,
    });
    const rawJsonBodies = new WeakMap<object, string>();
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
        const rawBody = typeof body === "string" ? body : body.toString("utf8");
        rawJsonBodies.set(request.raw, rawBody);
        try {
            done(null, JSON.parse(rawBody));
        } catch (error) {
            // Preserve Fastify's normal client-error semantics after replacing
            // its JSON parser solely to retain the exact signed bytes.
            (error as Error & { statusCode?: number }).statusCode = 400;
            done(error as Error, undefined);
        }
    });

    await app.register(cookie);
    await app.register(helmet, {
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
    });
    await app.register(rateLimit, {
        global: true,
        max: 300,
        timeWindow: "1 minute",
    });

    app.addHook("onClose", async () => store.close());
    app.addHook("onSend", async (request, reply, payload) => {
        if (request.url.startsWith("/v1/") && !request.url.startsWith("/v1/server-registry/assets/")) {
            reply.header("cache-control", "no-store");
        }
        return payload;
    });
    app.setErrorHandler((error, request, reply) => {
        request.log.error({ err: error }, "Unhandled Neon Identity request error");
        const errorStatus = (error as { statusCode?: number }).statusCode;
        const statusCode = errorStatus === 400 || errorStatus === 429 ? errorStatus : 500;
        const errorCode = statusCode === 400 ? "invalid_json" : statusCode === 429 ? "rate_limited" : "internal_error";
        return reply.code(statusCode).send({ error: errorCode });
    });

    app.get("/healthz", async () => ({ status: "ok" }));

    if (config.androidInstall) {
        const policy = config.androidInstall;
        const [certificate, key] = await Promise.all([readFile(policy.ca_cert_file, "utf8"), readFile(policy.ca_key_file, "utf8")]);
        const ca = await InstallCertificateAuthority.create(certificate, key);
        registerInstallEnrollment(app, store, config.issuer, policy, ca, dependencies.decodeInstallToken ?? playIntegrityDecoder(), now);
        app.get("/.well-known/neon-android-install-ca.pem", (_request, reply) =>
            reply.type("application/x-pem-file").header("cache-control", "public, max-age=300").send(ca.publicCertificate));
    }

    app.get("/v1/server-registry/assets/:hash", async (request, reply) => {
        const parsed = serverAssetHashSchema.safeParse((request.params as { hash?: unknown }).hash);
        if (!parsed.success) return reply.code(404).send({ error: "server_asset_not_found" });
        const asset = await store.findServerAssetByHash(parsed.data);
        if (!asset) return reply.code(404).send({ error: "server_asset_not_found" });
        reply
            .header("cache-control", "public, max-age=31536000, immutable")
            .header("access-control-allow-origin", "*")
            .header("cross-origin-resource-policy", "cross-origin")
            .header("x-content-type-options", "nosniff")
            .type(asset.mimeType);
        return asset.bytes;
    });

    app.get("/.well-known/neon-identity", async (_request, reply) => {
        reply.header("cache-control", "public, max-age=300");
        return {
            issuer: config.issuer,
            jwks_uri: new URL("/.well-known/jwks.json", config.publicBaseUrl).href,
            discord_start_endpoint: new URL("/v1/auth/discord/start", config.publicBaseUrl).href,
            discord_poll_endpoint: new URL("/v1/auth/discord/poll", config.publicBaseUrl).href,
            ticket_endpoint: new URL("/v1/tickets", config.publicBaseUrl).href,
            ...(config.androidInstall ? {
                android_install_challenge_endpoint: new URL("/v1/android/installs/challenge", config.publicBaseUrl).href,
                android_install_enrollment_endpoint: new URL("/v1/android/installs/enroll", config.publicBaseUrl).href,
                android_install_ca_uri: new URL("/.well-known/neon-android-install-ca.pem", config.publicBaseUrl).href,
            } : {}),
            server_registry_uri: new URL("/.well-known/neon-server-registry", config.publicBaseUrl).href,
            ticket_signing_alg_values_supported: ["EdDSA"],
        };
    });

    app.post(
        "/v1/server-registry/heartbeat",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (request, reply) => {
            const parsed = serverHeartbeatSchema.safeParse(request.body);
            if (!parsed.success) return reply.code(400).send({ error: "invalid_server_heartbeat" });
            if (new Set(parsed.data.countries).size !== parsed.data.countries.length ||
                new Set(parsed.data.languages).size !== parsed.data.languages.length) {
                return reply.code(400).send({ error: "duplicate_server_metadata" });
            }

            // Nginx overwrites X-Real-IP with the actual TCP peer. The service
            // binds to loopback. This is the default publication address; a
            // signed relay declaration below requires separate DNS/ASE proof.
            let address = registrationAddress(request.headers);
            if (!address) return reply.code(403).send({ error: "public_ipv4_required" });

            let serverId: string;
            let signedPublicKey: string | null = null;
            let signedNonce: string | null = null;
            if (parsed.data.registry_protocol === 2) {
                const rawBody = rawJsonBodies.get(request.raw);
                const header = (name: string) => {
                    const value = request.headers[name];
                    return typeof value === "string" ? value : "";
                };
                const proof = rawBody ? verifyServerHeartbeatProof({
                    publicKey: header("x-neon-server-key"),
                    timestamp: header("x-neon-server-timestamp"),
                    nonce: header("x-neon-server-nonce"),
                    signature: header("x-neon-server-signature"),
                }, rawBody, now()) : { valid: false as const };
                if (!proof.valid) return reply.code(401).send({ error: "invalid_server_identity_proof" });
                serverId = proof.serverId;
                signedPublicKey = proof.publicKey;
                signedNonce = proof.nonce;
            } else {
                serverId = "";
            }

            const publicHost = parsed.data.registry_protocol === 2 ? parsed.data.public_host : undefined;
            if (publicHost) {
                // A relay may differ from the heartbeat's source IP. Only a
                // signed identity can choose it, and ASE must confirm that same
                // identity at the resolved public endpoint before it is leased.
                const resolved = await resolvePublicEndpoint(publicHost, dependencies.publicHostResolver ?? resolvePublicHost);
                if (!resolved) return reply.code(422).send({ error: "invalid_public_host_resolution" });
                address = resolved;
            }

            if (!(await aseProbe(address, parsed.data.game_port, parsed.data.server_version, parsed.data.registry_protocol === 2 ? serverId : undefined))) {
                return reply.code(422).send({ error: "ase_verification_failed" });
            }

            const currentTime = now();
            const endpoint = `${address}:${parsed.data.game_port}`;
            if (parsed.data.registry_protocol === 1) {
                if (await store.isEndpointReservedByIdentity(endpoint, currentTime)) {
                    return reply.code(409).send({ error: "endpoint_in_use" });
                }
                serverId = registeredServerId(config.serverRegistry, endpoint);
            } else {
                const expiresAt = new Date(currentTime.getTime() + SERVER_REGISTRY_ACTIVE_SECONDS * 1_000);
                const claimResult = await store.claimServerIdentityLease({
                    serverId,
                    publicKey: signedPublicKey!,
                    endpoint,
                    nonceHash: hashToken(signedNonce!),
                    verifiedAt: currentTime,
                    expiresAt,
                    authEnabled: parsed.data.auth_enabled,
                    published: parsed.data.published,
                });
                if (claimResult !== "accepted") {
                    const conflict = claimResult === "identity_in_use" || claimResult === "endpoint_in_use";
                    const forbidden = claimResult === "identity_suspended" || claimResult === "endpoint_blocked";
                    return reply.code(conflict ? 409 : forbidden ? 403 : 401).send({ error: claimResult });
                }
                if (!parsed.data.published) {
                    return reply.code(202).send({
                        status: "registered",
                        server_id: serverId,
                        endpoint,
                        expires_in: SERVER_REGISTRY_ACTIVE_SECONDS,
                    });
                }
            }

            const resolveAsset = async (sourceUrl: string | undefined) => {
                if (!sourceUrl) return null;
                const freshSince = new Date(currentTime.getTime() - SERVER_ASSET_REFRESH_SECONDS * 1_000);
                const cached = await store.findServerAssetSource(sourceUrl, freshSince);
                if (cached) return cached.assetHash;
                try {
                    const asset = await serverAssetFetcher(sourceUrl, currentTime);
                    await store.putServerAsset(asset, { sourceUrl, assetHash: asset.hash, fetchedAt: currentTime });
                    return asset.hash;
                } catch (error) {
                    // Artwork is presentation-only. A broken host must not make
                    // an otherwise healthy game server disappear from Neon.
                    request.log.warn(
                        { err: error, serverId, sourceHost: new URL(sourceUrl).hostname },
                        "Neon server artwork could not be refreshed",
                    );
                    return (await store.findServerAssetSource(sourceUrl, new Date(0)))?.assetHash ?? null;
                }
            };
            const [logoAssetHash, bannerAssetHash] = await Promise.all([
                resolveAsset(parsed.data.logo_url),
                resolveAsset(parsed.data.banner_url),
            ]);
            await store.upsertRegisteredServer({
                id: serverId,
                endpoint,
                publicHost: publicHost ?? null,
                registryProtocol: parsed.data.registry_protocol,
                httpPort: parsed.data.http_port,
                serverVersion: parsed.data.server_version,
                name: parsed.data.name,
                tagline: parsed.data.tagline || "A San Andreas Online community server.",
                description: parsed.data.description || `${parsed.data.name} is powered by San Andreas Online.`,
                countries: parsed.data.countries,
                languages: parsed.data.languages,
                links: parsed.data.links,
                accent: parsed.data.accent ?? null,
                logoAssetHash,
                bannerAssetHash,
                firstSeenAt: currentTime,
                lastSeenAt: currentTime,
            }, true);
            return reply.code(202).send({ status: "registered", server_id: serverId, endpoint, expires_in: SERVER_REGISTRY_ACTIVE_SECONDS });
        },
    );

    app.get("/.well-known/neon-server-registry", async (_request, reply) => {
        // This document is intentionally readable by the local CEF origin. It
        // contains only public presentation metadata and approved endpoints.
        reply
            .header("cache-control", "public, max-age=30, stale-if-error=300")
            .header("access-control-allow-origin", "*")
            .header("cross-origin-resource-policy", "cross-origin");
        const currentTime = now();
        const activeSince = new Date(currentTime.getTime() - SERVER_REGISTRY_ACTIVE_SECONDS * 1_000);
        const assetUrl = (hash: string) => new URL(`/v1/server-registry/assets/${hash}`, config.publicBaseUrl).href;
        return buildPublicServerCatalog(await store.listRegisteredServers(activeSince, currentTime), assetUrl);
    });

    app.get("/.well-known/jwks.json", async (_request, reply) => {
        reply.header("cache-control", "public, max-age=300, stale-if-error=86400");
        return { keys: androidTicketSigner ? [ticketSigner.publicJwk, androidTicketSigner.publicJwk] : [ticketSigner.publicJwk] };
    });

    app.post(
        "/v1/auth/discord/start",
        { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
        async (_request, reply) => {
            const currentTime = now();
            const flowId = randomUUID();
            const pollToken = randomToken();
            const browserToken = randomToken();
            const expiresAt = new Date(currentTime.getTime() + config.flowTtlSeconds * 1000);
            await store.createFlow({
                id: flowId,
                pollTokenHash: hashToken(pollToken),
                browserTokenHash: hashToken(browserToken),
                oauthStateHash: null,
                status: "pending",
                accountId: null,
                failureCode: null,
                createdAt: currentTime,
                expiresAt,
            });

            const authorizationUrl = new URL("/v1/auth/discord/authorize", config.publicBaseUrl);
            // A fragment keeps the one-time browser capability out of HTTP access
            // logs and Referer headers; the bridge page posts it same-origin.
            authorizationUrl.hash = new URLSearchParams({ flow_id: flowId, browser_token: browserToken }).toString();
            return reply.code(201).send({
                flow_id: flowId,
                poll_token: pollToken,
                authorization_url: authorizationUrl.href,
                expires_at: expiresAt.toISOString(),
            });
        },
    );

    app.get("/v1/auth/discord/authorize", async (_request, reply) => {
        const html = authorizationBridgeHtml();
        const nonceMatch = /nonce="([^"]+)"/.exec(html);
        reply
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header(
                "content-security-policy",
                `default-src 'none'; script-src 'nonce-${nonceMatch?.[1] ?? "invalid"}'; connect-src 'self'; style-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
            )
            .type("text/html; charset=utf-8");
        return html;
    });

    app.post(
        "/v1/auth/discord/authorize",
        { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
        async (request, reply) => {
            const parsed = startAuthorizationSchema.safeParse(request.body);
            if (!parsed.success) return reply.code(400).send({ error: "invalid_authorization_request" });

            const currentTime = now();
            const state = randomToken();
            const verifier = randomToken(48);
            const started = await store.beginFlow(
                parsed.data.flow_id,
                hashToken(parsed.data.browser_token),
                hashToken(state),
                currentTime,
            );
            if (!started) return reply.code(400).send({ error: "invalid_or_expired_flow" });

            const cookieState: OAuthCookieState = {
                flowId: parsed.data.flow_id,
                state,
                verifier,
                expiresAt: currentTime.getTime() + config.flowTtlSeconds * 1000,
            };
            reply
                .setCookie(OAUTH_COOKIE_NAME, sealJson(cookieState, config.oauthCookieKey), {
                    httpOnly: true,
                    secure: config.nodeEnv === "production",
                    sameSite: "lax",
                    path: "/v1/auth/discord/callback",
                    maxAge: config.flowTtlSeconds,
                })
                .header("cache-control", "no-store")
                .header("referrer-policy", "no-referrer");
            return {
                authorization_url: discord.createAuthorizationUrl(state, pkceChallenge(verifier)),
            };
        },
    );

    app.get("/v1/auth/discord/callback", async (request, reply) => {
        const currentTime = now();
        const query = request.query as Record<string, unknown>;
        const cookieValue = request.cookies[OAUTH_COOKIE_NAME];
        const state = cookieValue ? openJson<OAuthCookieState>(cookieValue, config.oauthCookieKey) : null;
        reply
            .clearCookie(OAUTH_COOKIE_NAME, { path: "/v1/auth/discord/callback" })
            .header("cache-control", "no-store")
            .header("referrer-policy", "no-referrer")
            .header("content-security-policy", "default-src 'none'; style-src 'none'; base-uri 'none'; frame-ancestors 'none'")
            .type("text/html; charset=utf-8");

        if (
            !state ||
            typeof state.flowId !== "string" ||
            typeof state.state !== "string" ||
            typeof state.verifier !== "string" ||
            typeof state.expiresAt !== "number" ||
            state.expiresAt <= currentTime.getTime() ||
            typeof query.state !== "string" ||
            !constantTimeStringEqual(query.state, state.state)
        ) {
            return reply.code(400).send(resultHtml(false));
        }

        if (typeof query.error === "string" || typeof query.code !== "string") {
            await store.denyFlow(state.flowId, hashToken(state.state), "discord_oauth_denied", currentTime);
            return reply.code(403).send(resultHtml(false));
        }

        try {
            const accessToken = await discord.exchangeCode(query.code, state.verifier);
            const profile = await discord.getCurrentUser(accessToken);
            const policyResult = await policy.evaluate(profile);
            if (!policyResult.allowed) {
                await store.denyFlow(state.flowId, hashToken(state.state), policyResult.code, currentTime);
                return reply.code(403).send(resultHtml(false));
            }
            const account = await store.completeFlow(state.flowId, hashToken(state.state), profile, currentTime);
            if (!account) return reply.code(400).send(resultHtml(false));
            return reply.code(200).send(resultHtml(true));
        } catch (error) {
            request.log.warn({ err: error, flowId: state.flowId }, "Discord OAuth callback failed");
            await store.denyFlow(state.flowId, hashToken(state.state), "discord_oauth_unavailable", currentTime);
            return reply.code(502).send(resultHtml(false));
        }
    });

    app.post(
        "/v1/auth/discord/poll",
        { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
        async (request, reply) => {
            const parsed = pollSchema.safeParse(request.body);
            if (!parsed.success) return reply.code(400).send({ error: "invalid_poll_request" });
            const currentTime = now();
            const pollHash = hashToken(parsed.data.poll_token);
            const flow = await store.inspectFlow(parsed.data.flow_id, pollHash, currentTime);
            if (!flow) return reply.code(404).send({ error: "invalid_or_expired_flow" });
            if (flow.status === "pending") return { status: "pending" };
            if (flow.status === "denied") {
                return reply.code(403).send({ status: "denied", error: flow.failureCode });
            }
            if (flow.status === "consumed") return reply.code(409).send({ error: "flow_already_consumed" });

            const sessionToken = `ns_v1_${randomToken()}`;
            const sessionExpiresAt = new Date(currentTime.getTime() + config.sessionTtlSeconds * 1000);
            const account = await store.consumeFlow(
                parsed.data.flow_id,
                pollHash,
                randomUUID(),
                hashToken(sessionToken),
                sessionExpiresAt,
                currentTime,
            );
            if (!account) return reply.code(409).send({ error: "flow_already_consumed" });
            return {
                session_token: sessionToken,
                session_expires_at: sessionExpiresAt.toISOString(),
                account: accountResponse(account),
            };
        },
    );

    app.post(
        "/v1/tickets",
        { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
        async (request, reply) => {
            const sessionToken = extractBearer(request.headers.authorization);
            if (!sessionToken) {
                return reply.header("www-authenticate", "Bearer").code(401).send({ error: "invalid_session" });
            }
            const parsed = ticketRequestSchema.safeParse(request.body);
            if (!parsed.success) return reply.code(400).send({ error: "invalid_ticket_request" });
            const currentTime = now();
            const account = await store.findAccountBySession(hashToken(sessionToken), currentTime);
            if (!account) {
                return reply.header("www-authenticate", "Bearer").code(401).send({ error: "invalid_session" });
            }
            const registeredEndpoints = config.serverRegistry.get(parsed.data.server_id);
            const legacyAuthorized = registeredEndpoints?.has(parsed.data.server_endpoint) ?? false;
            const automaticallyAuthorized = await store.isServerEndpointAuthorized(parsed.data.server_id, parsed.data.server_endpoint, currentTime);
            if (!legacyAuthorized && !automaticallyAuthorized) {
                return reply.code(403).send({ error: "server_endpoint_not_allowed" });
            }
            let verifiedAndroidSigner: TicketSigner | undefined;
            let androidKey: AndroidKeyJwk | undefined;
            const android = config.androidAdmission;
            if (android?.server_ids.includes(parsed.data.server_id)) {
                if (!androidTicketSigner) return reply.code(503).send({ error: "android_verifier_unavailable" });
                reply.header("cache-control", "no-store");
                const binding = hashToken(JSON.stringify([sessionToken, parsed.data.server_id, parsed.data.server_endpoint]));
                const proof = parsed.data.android_proof;
                if (!proof) {
                    const challenge = randomToken();
                    const expiresAt = new Date(currentTime.getTime() + 60_000);
                    await store.setAndroidChallenge(binding, challenge, expiresAt, currentTime);
                    return reply.code(428).send({ error: "android_proof_required", challenge });
                }
                if (!await store.takeAndroidChallenge(binding, proof.challenge, currentTime)) {
                    return reply.code(403).send({ error: "invalid_android_challenge" });
                }
                try {
                    const key = await (dependencies.androidVerifier ?? verifyAndroidProof)(android, proof);
                    if (!key) return reply.code(403).send({ error: "android_proof_rejected" });
                    androidKey = key;
                } catch {
                    return reply.code(503).send({ error: "android_verifier_unavailable" });
                }
                verifiedAndroidSigner = androidTicketSigner;
            }
            const signer = verifiedAndroidSigner ?? ticketSigner;
            const signed = await signer.sign(
                account,
                parsed.data.server_id,
                parsed.data.server_endpoint,
                currentTime,
                verifiedAndroidSigner ? androidKey : undefined,
            );
            return { ticket: signed.ticket, expires_at: signed.expiresAt.toISOString() };
        },
    );

    return app;
}
