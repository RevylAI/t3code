// @effect-diagnostics globalFetch:off - The fake browser follows Revyl's redirect to the real loopback listener.
import { describe, expect, it } from "@effect/vitest";
import type { RevylDeviceHostConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as RevylOAuth from "./RevylOAuth.ts";

const API = "https://revyl.test";
const ISSUER = `${API}/api/v1/oauth2`;
const SECRET = `revyl-device-host-${Base64Url.encode("revyl")}-oauth`;

const host: RevylDeviceHostConfig = {
  kind: "revyl",
  id: "revyl",
  label: "Revyl",
  apiKey: "",
  maxSessions: 2,
  maxSessionMinutes: 30,
  macs: true,
  webApps: false,
  macIdleMinutes: 15,
  oauthClientId: "revylapp_t3",
};

const session = (overrides: Record<string, unknown> = {}) => ({
  apiOrigin: API,
  clientId: "revylapp_t3",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: 3_600_000,
  account: "ada@example.com (Example)",
  ...overrides,
});

/** Revyl's authorization server and the server's secret store, recording what was asked of them. */
const fakeRevyl = (
  answerToken: (params: URLSearchParams) => { readonly status: number; readonly body: unknown },
) => {
  const store = new Map<string, Uint8Array>();
  const tokenRequests: Array<URLSearchParams> = [];
  const revocations: Array<URLSearchParams> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const json = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      const form = () =>
        new URLSearchParams(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        );
      switch (url.pathname) {
        case "/.well-known/oauth-authorization-server/api/v1/oauth2":
          return json({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            revocation_endpoint: `${ISSUER}/revoke`,
          });
        case "/api/v1/oauth2/token": {
          const params = form();
          tokenRequests.push(params);
          const answer = answerToken(params);
          return json(answer.body, answer.status);
        }
        case "/api/v1/oauth2/revoke":
          revocations.push(form());
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
        case "/api/v1/me":
          return request.headers.authorization === "Bearer access-new"
            ? json({ user: { email: "ada@example.com" }, organization: { name: "Example" } })
            : json({}, 401);
      }
      return json({}, 404);
    }),
  );
  const launched: Array<string> = [];
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
      set: (name, value) => Effect.sync(() => void store.set(name, value)),
      remove: (name) => Effect.sync(() => void store.delete(name)),
    }),
    Layer.mock(ExternalLauncher.ExternalLauncher)({
      launchBrowser: (target) =>
        Effect.sync(() => {
          launched.push(target);
          redirect(target);
        }),
    }),
  );
  let redirect = (_target: string) => {};
  const stored = () => {
    const value = store.get(SECRET);
    return value === undefined ? undefined : JSON.parse(new TextDecoder().decode(value));
  };
  const seed = (value: unknown) =>
    store.set(SECRET, new TextEncoder().encode(JSON.stringify(value)));
  return {
    layer,
    tokenRequests,
    revocations,
    launched,
    stored,
    seed,
    onBrowser: (open: (target: string) => void) => {
      redirect = open;
    },
  };
};

const rotate = (params: URLSearchParams) =>
  params.get("grant_type") === "refresh_token"
    ? {
        status: 200,
        body: {
          access_token: `access-for-${params.get("refresh_token")}`,
          refresh_token: `${params.get("refresh_token")}-next`,
          expires_in: 3600,
          token_type: "Bearer",
        },
      }
    : { status: 400, body: { error: "invalid_request" } };

describe("Sign in with Revyl PKCE", () => {
  it.effect("derives the S256 challenge of RFC 7636's example verifier", () =>
    Effect.gen(function* () {
      expect(yield* RevylOAuth.codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      );
    }),
  );

  it.effect("makes a fresh 43-character base64url verifier with its challenge and a state", () =>
    Effect.gen(function* () {
      const first = yield* RevylOAuth.makePkce;
      const second = yield* RevylOAuth.makePkce;
      expect(first.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.challenge).toBe(yield* RevylOAuth.codeChallenge(first.verifier));
      expect(first.state).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(second.verifier).not.toBe(first.verifier);
      expect(second.state).not.toBe(first.state);
    }),
  );

  it("takes a callback's code only for this sign-in's state and Revyl's issuer", () => {
    const expected = { state: "state-1", issuer: ISSUER };
    const callback = (query: string) =>
      RevylOAuth.readCallback(new URL(`http://127.0.0.1:5000/callback?${query}`), expected);
    expect(callback(`code=c1&state=state-1&iss=${ISSUER}`)).toEqual({ _tag: "Code", code: "c1" });
    expect(callback(`code=c1&state=other&iss=${ISSUER}`)).toEqual({ _tag: "Ignored" });
    expect(callback("code=c1&state=state-1&iss=https://evil.test/api/v1/oauth2")).toEqual({
      _tag: "Refused",
      error: "issuer_mismatch",
    });
    expect(callback("code=c1&state=state-1")).toEqual({
      _tag: "Refused",
      error: "issuer_mismatch",
    });
    expect(callback(`error=access_denied&state=state-1&iss=${ISSUER}`)).toEqual({
      _tag: "Refused",
      error: "access_denied",
    });
  });
});

describe("Sign in with Revyl scope discovery", () => {
  it("asks for a scope only a Revyl that lists it, or lists none, offers", () => {
    expect(RevylOAuth.offersScope({ scopes_supported: ["workspace"] }, "workspace")).toBe(true);
    expect(RevylOAuth.offersScope({ scopes_supported: ["account.read"] }, "workspace")).toBe(false);
    expect(RevylOAuth.offersScope({}, "workspace")).toBe(true);
  });
});

describe("Sign in with Revyl refusals", () => {
  it("says why Revyl refused a signed-in request", () => {
    expect(
      RevylOAuth.refusalReason(
        JSON.stringify({
          detail: { error: "not_available_to_oauth_apps", message: "No.", required_scope: null },
          code: "access_denied",
        }),
      ),
    ).toContain("(not_available_to_oauth_apps)");
    expect(
      RevylOAuth.refusalReason(
        JSON.stringify({
          detail: {
            error: "insufficient_scope",
            message: "This endpoint needs the computers scope.",
            required_scope: "computers",
          },
        }),
      ),
    ).toBe(
      "Sign in with Revyl lacks the computers scope for this (insufficient_scope). Sign in with Revyl again.",
    );
    expect(RevylOAuth.refusalReason('{"detail":"Forbidden"}')).toBe(
      "Revyl refused this request for Sign in with Revyl (HTTP 403).",
    );
  });
});

describe("Sign in with Revyl tokens", () => {
  it.effect("signs in through the loopback redirect and stores who signed in", () => {
    const revyl = fakeRevyl((params) =>
      params.get("grant_type") === "authorization_code"
        ? {
            status: 200,
            body: {
              access_token: "access-new",
              refresh_token: "refresh-new",
              expires_in: 3600,
              token_type: "Bearer",
            },
          }
        : { status: 400, body: { error: "invalid_grant" } },
    );
    const statuses: Array<number> = [];
    let browser = Promise.resolve();
    revyl.onBrowser((target) => {
      browser = (async () => {
        const authorize = new URL(target);
        const redirect = authorize.searchParams.get("redirect_uri")!;
        const state = authorize.searchParams.get("state")!;
        for (const query of [
          `code=stolen&state=forged&iss=${ISSUER}`,
          `code=code-1&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        ]) {
          const response = await fetch(`${redirect}?${query}`);
          statuses.push(response.status);
          await response.text();
        }
      })();
    });
    return Effect.gen(function* () {
      const accounts = yield* RevylOAuth.make;
      expect(yield* accounts.signIn(host, API)).toEqual({
        status: "signedIn",
        account: "ada@example.com (Example)",
      });
      yield* Effect.promise(() => browser);

      const authorize = new URL(revyl.launched[0]!);
      expect(authorize.origin + authorize.pathname).toBe(`${ISSUER}/authorize`);
      expect(authorize.searchParams.get("scope")).toBe(RevylOAuth.REVYL_OAUTH_SCOPE ?? null);
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
        response_type: "code",
        client_id: "revylapp_t3",
        code_challenge_method: "S256",
      });
      expect(authorize.searchParams.get("redirect_uri")).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
      );
      expect(statuses).toEqual([400, 200]);
      const [exchange] = revyl.tokenRequests;
      expect(Object.fromEntries(exchange!)).toMatchObject({
        grant_type: "authorization_code",
        code: "code-1",
        client_id: "revylapp_t3",
        redirect_uri: authorize.searchParams.get("redirect_uri"),
      });
      expect(yield* RevylOAuth.codeChallenge(exchange!.get("code_verifier")!)).toBe(
        authorize.searchParams.get("code_challenge"),
      );
      expect(revyl.stored()).toMatchObject({
        accessToken: "access-new",
        refreshToken: "refresh-new",
        clientId: "revylapp_t3",
        apiOrigin: API,
      });
    }).pipe(Effect.provide(revyl.layer));
  });

  it.effect(
    "uses the stored token until it nears expiry, then stores each rotated refresh token",
    () => {
      const revyl = fakeRevyl(rotate);
      revyl.seed(session());
      return Effect.gen(function* () {
        const accounts = yield* RevylOAuth.make;
        expect(yield* accounts.accessToken(host, API)).toEqual(Option.some("access-1"));
        expect(revyl.tokenRequests).toHaveLength(0);

        yield* TestClock.adjust("3570 seconds");
        expect(yield* accounts.accessToken(host, API)).toEqual(Option.some("access-for-refresh-1"));
        expect(Object.fromEntries(revyl.tokenRequests[0]!)).toEqual({
          grant_type: "refresh_token",
          refresh_token: "refresh-1",
          client_id: "revylapp_t3",
        });
        expect(revyl.stored()).toMatchObject({
          accessToken: "access-for-refresh-1",
          refreshToken: "refresh-1-next",
          account: "ada@example.com (Example)",
        });

        expect(yield* accounts.accessToken(host, API, "access-for-refresh-1")).toEqual(
          Option.some("access-for-refresh-1-next"),
        );
        expect(revyl.tokenRequests[1]?.get("refresh_token")).toBe("refresh-1-next");
        expect(yield* accounts.accessToken(host, API, "access-for-refresh-1")).toEqual(
          Option.some("access-for-refresh-1-next"),
        );
        expect(revyl.tokenRequests).toHaveLength(2);
      }).pipe(Effect.provide(revyl.layer));
    },
  );

  it.effect("ends the sign-in when Revyl refuses a refresh, without falling back", () => {
    const revyl = fakeRevyl(() => ({ status: 400, body: { error: "invalid_grant" } }));
    revyl.seed(session());
    return Effect.gen(function* () {
      const accounts = yield* RevylOAuth.make;
      const refused = yield* Effect.exit(accounts.accessToken(host, API, "access-1"));
      expect(refused).toEqual(
        Exit.fail(
          expect.objectContaining({
            reason:
              "Revyl ended the sign-in for Revyl. Sign in with Revyl again in Settings, or sign out to use the API key.",
          }),
        ),
      );
      expect(yield* accounts.account(host, API)).toMatchObject({ status: "ended" });
      expect(Exit.isFailure(yield* Effect.exit(accounts.accessToken(host, API)))).toBe(true);
      expect(revyl.tokenRequests).toHaveLength(1);
    }).pipe(Effect.provide(revyl.layer));
  });

  it.effect("keeps the sign-in when Revyl cannot refresh for now", () => {
    const revyl = fakeRevyl(() => ({ status: 503, body: { error: "temporarily_unavailable" } }));
    revyl.seed(session());
    return Effect.gen(function* () {
      const accounts = yield* RevylOAuth.make;
      expect(Exit.isFailure(yield* Effect.exit(accounts.accessToken(host, API, "access-1")))).toBe(
        true,
      );
      expect(yield* accounts.account(host, API)).toMatchObject({ status: "signedIn" });
      expect(revyl.stored()).toMatchObject({ refreshToken: "refresh-1" });
    }).pipe(Effect.provide(revyl.layer));
  });

  it.effect("ignores a sign-in made for another client id or API origin", () => {
    const revyl = fakeRevyl(rotate);
    revyl.seed(session());
    return Effect.gen(function* () {
      const accounts = yield* RevylOAuth.make;
      expect(
        yield* accounts.accessToken({ ...host, oauthClientId: "revylapp_other" }, API),
      ).toEqual(Option.none());
      expect(yield* accounts.account(host, "https://staging.revyl.test")).toEqual({
        status: "signedOut",
      });
    }).pipe(Effect.provide(revyl.layer));
  });

  it.effect("signing out releases what the host opened, then revokes and forgets the grant", () => {
    const revyl = fakeRevyl(rotate);
    revyl.seed(session());
    return Effect.gen(function* () {
      const accounts = yield* RevylOAuth.make;
      const order: Array<string> = [];
      yield* accounts.onSignOut(
        "revyl",
        Effect.sync(() => void order.push(`released with ${revyl.revocations.length} revoked`)),
      );
      expect(yield* accounts.signOut(host)).toEqual({ status: "signedOut" });
      expect(order).toEqual(["released with 0 revoked"]);
      expect(Object.fromEntries(revyl.revocations[0]!)).toEqual({
        token: "refresh-1",
        client_id: "revylapp_t3",
      });
      expect(revyl.stored()).toBeUndefined();
      expect(yield* accounts.accessToken(host, API)).toEqual(Option.none());
    }).pipe(Effect.scoped, Effect.provide(revyl.layer));
  });
});
