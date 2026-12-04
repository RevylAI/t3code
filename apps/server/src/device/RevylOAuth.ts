/**
 * Sign in with Revyl: an OAuth 2.1 public client with S256 PKCE and a loopback redirect, found
 * through the configured Revyl API origin's RFC 8414 metadata. Each saved Revyl host keeps its
 * tokens in the server's secret store. Revyl rotates the refresh token on every refresh and treats
 * reuse of an old one as theft, so a refresh is stored before its access token is used.
 */
// @effect-diagnostics nodeBuiltinImport:off - The loopback OAuth callback is a Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  type DeviceRevylAccount,
  DeviceRevylAuthError,
  type RevylDeviceHostConfig,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";

/**
 * The one scope Sign in with Revyl asks for. Revyl's only scope is `workspace`, a partner
 * connection's access acting as the person; unset, the authorize request omits `scope` and Revyl
 * grants `workspace` anyway.
 */
export const REVYL_OAUTH_SCOPE: string | undefined = undefined;
const ISSUER_PATH = "/api/v1/oauth2";
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const SIGN_IN_TIMEOUT = Duration.minutes(5);
const REQUEST_TIMEOUT = Duration.seconds(15);
const REFRESH_EARLY_MS = 60_000;

const decodeMetadata = Schema.decodeUnknownEffect(
  Schema.Struct({
    issuer: Schema.String,
    authorization_endpoint: Schema.String,
    token_endpoint: Schema.String,
    revocation_endpoint: Schema.optional(Schema.String),
    scopes_supported: Schema.optional(Schema.Array(Schema.String)),
  }),
);
type Metadata = Effect.Success<ReturnType<typeof decodeMetadata>>;
const decodeTokens = Schema.decodeUnknownEffect(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
    expires_in: Schema.Number,
  }),
);
const decodeTokenError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const decodeMe = Schema.decodeUnknownOption(
  Schema.Struct({
    user: Schema.Struct({ email: Schema.String }),
    organization: Schema.Struct({ name: Schema.String }),
  }),
);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      detail: Schema.Struct({
        error: Schema.Literals(["insufficient_scope", "not_available_to_oauth_apps"]),
        required_scope: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
);

const Session = Schema.Struct({
  apiOrigin: Schema.String,
  clientId: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  account: Schema.optional(Schema.String),
  /** Revyl refused a refresh, so only signing in again or out helps. */
  ended: Schema.optional(Schema.Boolean),
});
type Session = typeof Session.Type;
const decodeSession = Schema.decodeUnknownEffect(Schema.fromJsonString(Session));
const encodeSession = Schema.encodeEffect(Schema.fromJsonString(Session));

/** RFC 7636 S256: the unpadded base64url SHA-256 of the verifier. */
export const codeChallenge = (verifier: string) =>
  Effect.service(Digest.Digest).pipe(
    Effect.flatMap((digest) => digest.digest(Digest.sha256, new TextEncoder().encode(verifier))),
    Effect.map(Base64Url.encode),
    Effect.orDie,
    Effect.provide(Digest.layerWebCrypto),
  );

/** A verifier of 43 base64url characters, its S256 challenge, and a state, all fresh. */
export const makePkce = Effect.gen(function* () {
  const verifier = Base64Url.encode(yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(32)));
  const state = Base64Url.encode(yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(16)));
  return { verifier, challenge: yield* codeChallenge(verifier), state };
});

/**
 * What a loopback callback carries for the sign-in that expects `state`. Another state is not
 * this sign-in's, so it is ignored; RFC 9207 requires the issuer, which Revyl always sends.
 */
export const readCallback = (
  url: URL,
  expected: { readonly state: string; readonly issuer: string },
):
  | { readonly _tag: "Code"; readonly code: string }
  | { readonly _tag: "Refused"; readonly error: string }
  | { readonly _tag: "Ignored" } => {
  if (url.searchParams.get("state") !== expected.state) return { _tag: "Ignored" };
  if (url.searchParams.get("iss") !== expected.issuer)
    return { _tag: "Refused", error: "issuer_mismatch" };
  const error = url.searchParams.get("error");
  if (error) return { _tag: "Refused", error };
  const code = url.searchParams.get("code");
  return code ? { _tag: "Code", code } : { _tag: "Ignored" };
};

/** Whether a Revyl that lists its scopes offers `scope`; one that lists none is asked anyway. */
export const offersScope = (
  metadata: { readonly scopes_supported?: ReadonlyArray<string> | undefined },
  scope: string,
) => metadata.scopes_supported?.includes(scope) ?? true;

/** Why Revyl answered a request made with a Sign in with Revyl token 403. */
export const refusalReason = (body: string) =>
  Option.match(decodeRefusal(body), {
    onNone: () => "Revyl refused this request for Sign in with Revyl (HTTP 403).",
    onSome: ({ detail }) =>
      detail.error === "not_available_to_oauth_apps"
        ? "Revyl does not let Sign in with Revyl do this yet (not_available_to_oauth_apps). Sign out of Revyl in Settings to use the API key."
        : `Sign in with Revyl lacks the ${detail.required_scope ?? "needed"} scope for this (insufficient_scope). Sign in with Revyl again.`,
  });

const accountOf = (session: Session | null): DeviceRevylAccount =>
  session === null
    ? { status: "signedOut" }
    : {
        status: session.ended ? "ended" : "signedIn",
        ...(session.account ? { account: session.account } : {}),
      };

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const launcher = yield* ExternalLauncher.ExternalLauncher;
  const locks = new Map<string, Semaphore.Semaphore>();
  const sessions = new Map<string, Session | null>();
  const metadataByOrigin = new Map<string, Metadata>();
  const beforeSignOut = new Map<string, Effect.Effect<void>>();

  const failed = (reason: string) => new DeviceRevylAuthError({ reason });
  const ended = (host: RevylDeviceHostConfig) =>
    failed(
      `Revyl ended the sign-in for ${host.label}. Sign in with Revyl again in Settings, or sign out to use the API key.`,
    );
  const lockFor = (hostId: string) => {
    const existing = locks.get(hostId);
    if (existing) return existing;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(hostId, lock);
    return lock;
  };
  const secretName = (hostId: string) => `revyl-device-host-${Base64Url.encode(hostId)}-oauth`;

  const readSession = Effect.fn("RevylOAuth.readSession")(
    function* (hostId: string) {
      const cached = sessions.get(hostId);
      if (cached !== undefined) return cached;
      const stored = yield* secrets.get(secretName(hostId));
      const session = Option.isNone(stored)
        ? null
        : yield* decodeSession(new TextDecoder().decode(stored.value));
      sessions.set(hostId, session);
      return session;
    },
    Effect.mapError(() => failed("Could not read the Revyl sign-in.")),
  );

  const writeSession = (hostId: string, session: Session | null) =>
    (session === null
      ? secrets.remove(secretName(hostId))
      : encodeSession(session).pipe(
          Effect.flatMap((json) => secrets.set(secretName(hostId), new TextEncoder().encode(json))),
        )
    ).pipe(
      Effect.andThen(Effect.sync(() => sessions.set(hostId, session))),
      Effect.mapError(() => failed("Could not save the Revyl sign-in.")),
    );

  /** The stored session, while it still belongs to the host's client id and API origin. */
  const currentSession = (host: RevylDeviceHostConfig, apiOrigin: string) =>
    readSession(host.id).pipe(
      Effect.map((session) =>
        session?.apiOrigin === apiOrigin && session.clientId === host.oauthClientId
          ? session
          : null,
      ),
    );

  const discover = (apiOrigin: string) =>
    Effect.suspend(() => {
      const known = metadataByOrigin.get(apiOrigin);
      if (known) return Effect.succeed(known);
      return http.execute(HttpClientRequest.get(apiOrigin + METADATA_PATH)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(decodeMetadata),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(() => failed(`${apiOrigin} did not describe Sign in with Revyl.`)),
        Effect.filterOrFail(
          (metadata) => metadata.issuer === apiOrigin + ISSUER_PATH,
          () => failed(`${apiOrigin} names another Sign in with Revyl issuer.`),
        ),
        Effect.tap((metadata) => Effect.sync(() => metadataByOrigin.set(apiOrigin, metadata))),
      );
    });

  const requestTokens = (endpoint: string, params: Record<string, string>) =>
    http
      .execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.bodyUrlParams(params),
          HttpClientRequest.acceptJson,
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status < 300)
              return { _tag: "Tokens" as const, tokens: yield* decodeTokens(yield* response.json) };
            const refusal = decodeTokenError(yield* response.text);
            return {
              _tag: "Refused" as const,
              status: response.status,
              error: Option.getOrUndefined(Option.map(refusal, ({ error }) => error)),
            };
          }),
        ),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
      );

  const revoke = (session: Session) =>
    discover(session.apiOrigin).pipe(
      Effect.flatMap((metadata) =>
        metadata.revocation_endpoint === undefined
          ? Effect.void
          : http
              .execute(
                HttpClientRequest.post(metadata.revocation_endpoint).pipe(
                  HttpClientRequest.bodyUrlParams({
                    token: session.refreshToken,
                    client_id: session.clientId,
                  }),
                ),
              )
              .pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.scoped,
                Effect.timeout(REQUEST_TIMEOUT),
              ),
      ),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not revoke a Sign in with Revyl grant", { cause }),
      ),
      Effect.ignore,
    );

  const whoSignedIn = (apiOrigin: string, accessToken: string) =>
    http
      .execute(
        HttpClientRequest.get(`${apiOrigin}/api/v1/me`).pipe(
          HttpClientRequest.bearerToken(accessToken),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.map((body) =>
          Option.getOrUndefined(
            Option.map(
              decodeMe(body),
              ({ user, organization }) => `${user.email} (${organization.name})`,
            ),
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );

  const account = (host: RevylDeviceHostConfig, apiOrigin: string) =>
    currentSession(host, apiOrigin).pipe(Effect.map(accountOf));

  /**
   * The host's access token, refreshed when it is about to expire or is the `rejected` one Revyl
   * just answered 401 to; none while signed out. Revyl refusing the refresh ends the sign-in, and
   * the host stays signed in but ended rather than quietly falling back to the API key.
   */
  const accessToken = (host: RevylDeviceHostConfig, apiOrigin: string, rejected?: string) =>
    lockFor(host.id).withPermits(1)(
      Effect.gen(function* () {
        const session = yield* currentSession(host, apiOrigin);
        if (session === null) return Option.none<string>();
        if (session.ended) return yield* ended(host);
        const now = yield* Clock.currentTimeMillis;
        if (session.accessToken !== rejected && session.expiresAt - REFRESH_EARLY_MS > now)
          return Option.some(session.accessToken);
        const metadata = yield* discover(apiOrigin);
        const outcome = yield* requestTokens(metadata.token_endpoint, {
          grant_type: "refresh_token",
          refresh_token: session.refreshToken,
          client_id: session.clientId,
        }).pipe(
          Effect.mapError(() => failed(`Revyl did not refresh the sign-in for ${host.label}.`)),
        );
        if (outcome._tag === "Refused") {
          // unauthorized_client: the app's organization lost early access, which keeps the grant.
          if (
            outcome.status >= 500 ||
            outcome.status === 429 ||
            outcome.error === "unauthorized_client" ||
            outcome.error === "temporarily_unavailable"
          )
            return yield* failed(
              `Revyl did not refresh the sign-in for ${host.label} (${outcome.error ?? `HTTP ${outcome.status}`}). Try again later.`,
            );
          yield* writeSession(host.id, { ...session, ended: true });
          yield* Effect.logInfo("Revyl ended a Sign in with Revyl session", {
            hostId: host.id,
            error: outcome.error ?? outcome.status,
          });
          return yield* ended(host);
        }
        const refreshed: Session = {
          ...session,
          accessToken: outcome.tokens.access_token,
          refreshToken: outcome.tokens.refresh_token,
          expiresAt: now + outcome.tokens.expires_in * 1_000,
        };
        yield* writeSession(host.id, refreshed);
        return Option.some(refreshed.accessToken);
      }).pipe(Effect.uninterruptible),
    );

  /**
   * Signs the host in on the server's machine: a loopback listener on an ephemeral port takes
   * Revyl's redirect, so the browser has to run on the same computer.
   */
  const signIn = Effect.fn("RevylOAuth.signIn")(function* (
    host: RevylDeviceHostConfig,
    apiOrigin: string,
  ) {
    const clientId = host.oauthClientId;
    if (!clientId)
      return yield* failed(`Save a Sign in with Revyl client ID for ${host.label} first.`);
    const metadata = yield* discover(apiOrigin);
    if (REVYL_OAUTH_SCOPE !== undefined && !offersScope(metadata, REVYL_OAUTH_SCOPE))
      return yield* failed(
        `${apiOrigin} does not offer the ${REVYL_OAUTH_SCOPE} scope Sign in with Revyl needs yet.`,
      );
    const { verifier, challenge, state } = yield* makePkce;
    const callback = yield* Deferred.make<string, DeviceRevylAuthError>();
    const server = Context.get(
      yield* Layer.build(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
          disablePreemptiveShutdown: true,
        }),
      ).pipe(Effect.mapError(() => failed("Could not listen for Revyl's answer on this machine."))),
      HttpServer.HttpServer,
    );
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.originalUrl, "http://127.0.0.1");
        if (url.pathname !== "/callback")
          return HttpServerResponse.text("Not Found", { status: 404 });
        const result = readCallback(url, { state, issuer: metadata.issuer });
        if (result._tag === "Ignored")
          return HttpServerResponse.text("This is not the sign-in T3 Code started.", {
            status: 400,
          });
        if (result._tag === "Refused") {
          yield* Deferred.fail(callback, failed(`Revyl did not sign in (${result.error}).`));
          return HttpServerResponse.text("Revyl did not sign in. You can close this tab.");
        }
        yield* Deferred.succeed(callback, result.code);
        return HttpServerResponse.text(
          "Signed in with Revyl. You can close this tab and go back to T3 Code.",
        );
      }),
    );
    const address = server.address;
    if (!("port" in address))
      return yield* failed("Could not listen for Revyl's answer on this machine.");
    const redirectUri = `http://127.0.0.1:${address.port}/callback`;
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      ...(REVYL_OAUTH_SCOPE === undefined ? {} : { scope: REVYL_OAUTH_SCOPE }),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })
      .toString()
      .replaceAll("+", "%20");
    yield* launcher
      .launchBrowser(authorizeUrl.href)
      .pipe(
        Effect.mapError(() =>
          failed(
            "Could not open a browser on the server's machine. Sign in with Revyl needs T3 Code's server and your browser on the same computer.",
          ),
        ),
      );
    const code = yield* Deferred.await(callback).pipe(
      Effect.timeoutOrElse({
        duration: SIGN_IN_TIMEOUT,
        orElse: () => Effect.fail(failed("Sign in with Revyl timed out. Try again.")),
      }),
    );
    const outcome = yield* requestTokens(metadata.token_endpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }).pipe(Effect.mapError(() => failed("Revyl did not finish the sign-in. Try again.")));
    if (outcome._tag === "Refused")
      return yield* failed(
        `Revyl refused the sign-in (${outcome.error ?? `HTTP ${outcome.status}`}).`,
      );
    const signedInAs = yield* whoSignedIn(apiOrigin, outcome.tokens.access_token);
    const session: Session = {
      apiOrigin,
      clientId,
      accessToken: outcome.tokens.access_token,
      refreshToken: outcome.tokens.refresh_token,
      expiresAt: (yield* Clock.currentTimeMillis) + outcome.tokens.expires_in * 1_000,
      ...(signedInAs ? { account: signedInAs } : {}),
    };
    const previous = yield* lockFor(host.id).withPermits(1)(
      readSession(host.id).pipe(Effect.tap(() => writeSession(host.id, session))),
    );
    if (previous && !previous.ended) yield* revoke(previous);
    yield* Effect.logInfo("Signed in with Revyl", { hostId: host.id });
    return accountOf(session);
  }, Effect.scoped);

  /** Lets the host stop what it opened with the sign-in while its token still works. */
  const onSignOut = (hostId: string, release: Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.sync(() => beforeSignOut.set(hostId, release)),
      () =>
        Effect.sync(() => {
          if (beforeSignOut.get(hostId) === release) beforeSignOut.delete(hostId);
        }),
    );

  const signOut = Effect.fn("RevylOAuth.signOut")(function* (host: RevylDeviceHostConfig) {
    yield* beforeSignOut.get(host.id) ?? Effect.void;
    const session = yield* lockFor(host.id).withPermits(1)(
      readSession(host.id).pipe(Effect.tap(() => writeSession(host.id, null))),
    );
    if (session && !session.ended) yield* revoke(session);
    yield* Effect.logInfo("Signed out of Revyl", { hostId: host.id });
    return accountOf(null);
  });

  return { account, accessToken, signIn, signOut, onSignOut };
});

export type RevylAccounts = Effect.Success<typeof make>;
