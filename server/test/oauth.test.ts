// KI-assistentene (MCP, oauth.ts): assistenten finner beskrivelsene, registrerer seg, brukeren
// godkjenner på samtykkesiden (med totrinnsbekreftelse i produksjon), koden byttes én gang med riktig
// verifikator, fornyelsestokenet byttes hver gang, og et som brukes igjen, kobler fra. Brukeren ser og
// kobler fra sine egne tilkoblinger, eieren også de andre i organisasjonen.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { begrensRegistrering, gyldigTilbakeadresse, slaOppTilgangstoken, tillattTilbakeadresse, utfordringFor } from "../src/oauth.js";

const c = config as any;
const base = () => new URL(config.appUrl).origin;

describe("tilbakeadressene og verifikatoren", () => {
  it("godtar https, http til maskinen selv og egne skjemaer, men ikke resten", () => {
    for (const a of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:33418/callback", "http://127.0.0.1:8080", "cursor://anysphere.cursor-mcp/oauth/callback", "com.example.app:/cb"])
      expect(gyldigTilbakeadresse(a), a).toBe(true);
    for (const a of ["http://example.com/cb", "http://localhost.example.com/cb", "https://claude.ai/cb#x", "https://evil@claude.ai/cb", "javascript://alert(1)", "data:/x", "https:///sti", "https://claude.ai/ cb", "ftp://x/y"])
      expect(gyldigTilbakeadresse(a), a).toBe(false);
  });

  it("porten teller ikke for http til maskinen selv (RFC 8252)", () => {
    expect(tillattTilbakeadresse("http://127.0.0.1:51234/callback", ["http://127.0.0.1:33418/callback"])).toBe(true);
    expect(tillattTilbakeadresse("http://127.0.0.1:51234/annen", ["http://127.0.0.1:33418/callback"])).toBe(false);
    expect(tillattTilbakeadresse("https://claude.ai:8443/cb", ["https://claude.ai/cb"])).toBe(false);
  });

  it("utfordringen er base64url av SHA-256 (RFC 7636, vedlegg B)", () => {
    expect(utfordringFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("høyst 30 registreringer i timen fra samme IP-adresse", () => {
    const na = 1_000_000;
    for (let i = 0; i < 30; i++) expect(begrensRegistrering("203.0.113.9", na + i)).toBe(true);
    expect(begrensRegistrering("203.0.113.9", na + 31)).toBe(false);
    expect(begrensRegistrering("203.0.113.10", na + 31)).toBe(true);
    expect(begrensRegistrering("203.0.113.9", na + 3_600_001)).toBe(true);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("OAuth for KI-assistentene", () => {
  const app = lagApi();
  const eier = "Bearer test:uid-oauth-eier:oauth-eier@server.test:mfa:Eva Eier";
  const eierUtenMfa = "Bearer test:uid-oauth-eier:oauth-eier@server.test";
  const regnskap = "Bearer test:uid-oauth-regn:oauth-regn@server.test:mfa:Rolf Regnskap";
  const annen = "Bearer test:uid-oauth-annen:oauth-annen@server.test:mfa";
  const CB = "https://claude.ai/api/mcp/auth_callback";
  const UKJENT = `akk_${randomBytes(16).toString("base64url")}`;
  let org: string;
  let annenOrg: string;
  let klient: string;

  const kall = async (m: string, sti: string, hvem: string, k?: unknown, hoder: Record<string, string> = {}) => {
    const r = await app.request(sti, {
      method: m,
      headers: { ...(hvem ? { authorization: hvem } : {}), "content-type": "application/json", ...hoder },
      body: k === undefined ? undefined : JSON.stringify(k),
    });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, hoder: r.headers, data: (type.includes("json") ? await r.json() : await r.text()) as any };
  };
  // Tokenendepunktet tar skjema (application/x-www-form-urlencoded).
  const skjema = async (sti: string, felt: Record<string, string>, hoder: Record<string, string> = {}) => {
    const r = await app.request(sti, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...hoder }, body: new URLSearchParams(felt).toString() });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, hoder: r.headers, data: (type.includes("json") ? await r.json() : await r.text()) as any };
  };
  const registrer = (k: Record<string, unknown>) => kall("POST", "/api/offentlig/oauth/registrer", "", k);
  const pkce = () => {
    const verifikator = randomBytes(32).toString("base64url");
    return { verifikator, utfordring: createHash("sha256").update(verifikator).digest("base64url") };
  };
  const foresporsel = (felt: Record<string, string>) => kall("GET", `/api/ki-tilkoblinger/foresporsel?${new URLSearchParams(felt)}`, eier);
  const standard = (utfordring: string, mer: Record<string, string> = {}) => ({
    response_type: "code",
    client_id: klient,
    redirect_uri: CB,
    state: "tilstand-123",
    code_challenge: utfordring,
    code_challenge_method: "S256",
    scope: "faktura:les faktura:utkast rapporter:les",
    resource: `${base()}/api/mcp`,
    ...mer,
  });
  // Brukeren godkjenner, og assistenten får koden i tilbakeadressen. En liste: organisasjonene brukeren
  // krysser av for; én (org): som appen gjorde før det gikk an å velge flere.
  const godkjenn = async (hvem: string, felt: Record<string, string>, tilganger: string[], orgId: string | string[] = org) => {
    const r = await kall("POST", "/api/ki-tilkoblinger/godkjenn", hvem, { ...felt, ...(Array.isArray(orgId) ? { organisasjoner: orgId } : { org: orgId }), tilganger });
    return { ...r, adresse: r.data.adresse ? new URL(r.data.adresse) : undefined };
  };
  const bytt = (kode: string, verifikator: string, mer: Record<string, string> = {}) =>
    skjema("/api/offentlig/oauth/token", { grant_type: "authorization_code", code: kode, code_verifier: verifikator, redirect_uri: CB, client_id: klient, ...mer });
  const kobleTil = async (hvem = eier, tilganger = ["faktura:les"]) => {
    const p = pkce();
    const g = await godkjenn(hvem, standard(p.utfordring), tilganger);
    expect(g.status).toBe(200);
    const t = await bytt(g.adresse!.searchParams.get("code")!, p.verifikator);
    expect(t.status).toBe(200);
    return t.data as { access_token: string; refresh_token: string; scope: string };
  };

  beforeAll(async () => {
    c.prosjekt ??= "test";
    org = (await kall("POST", "/api/organisasjoner", eier, { navn: "KI Leverandør AS", orgnr: "923609016" })).data.id;
    annenOrg = (await kall("POST", "/api/organisasjoner", annen, { navn: "Fremmed AS", orgnr: "987654325" })).data.id;
    const inv = await kall("POST", `/api/org/${org}/invitasjoner`, eier, { epost: "oauth-regn@server.test", rolle: "regnskap" });
    expect((await kall("POST", "/api/invitasjoner/aksepter", regnskap, { token: inv.data.lenke.split("/").pop() })).status).toBe(200);
  });

  // --- Beskrivelsene ----------------------------------------------------------

  it("beskriver ressursen og autorisasjonsserveren, med CORS", async () => {
    for (const sti of ["/.well-known/oauth-protected-resource/api/mcp", "/.well-known/oauth-protected-resource"]) {
      const r = await kall("GET", sti, "", undefined, { origin: "https://inspector.example" });
      expect(r.status).toBe(200);
      expect(r.hoder.get("access-control-allow-origin")).toBe("*");
      expect(r.data).toEqual({
        resource: `${base()}/api/mcp`,
        authorization_servers: [base()],
        scopes_supported: ["faktura:les", "faktura:utkast", "faktura:send", "rapporter:les"],
        bearer_methods_supported: ["header"],
        resource_name: "Admin Konsoll",
      });
    }
    const a = await kall("GET", "/.well-known/oauth-authorization-server", "");
    expect(a.data).toMatchObject({
      issuer: base(),
      authorization_endpoint: `${base()}/koble-til`,
      token_endpoint: `${base()}/api/offentlig/oauth/token`,
      registration_endpoint: `${base()}/api/offentlig/oauth/registrer`,
      revocation_endpoint: `${base()}/api/offentlig/oauth/tilbakekall`,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      authorization_response_iss_parameter_supported: true,
    });
    // Forhåndssjekken fra nettleseren.
    const f = await app.request("/api/offentlig/oauth/token", {
      method: "OPTIONS",
      headers: { origin: "https://inspector.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    expect(f.status).toBe(204);
    expect(f.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("ressursen følger domenet forespørselen kom til, når det er et av appens", async () => {
    const for_ = c.andreAppUrler;
    c.andreAppUrler = ["https://app.ny.test"];
    try {
      const r = await kall("GET", "/.well-known/oauth-protected-resource/api/mcp", "", undefined, { "x-forwarded-host": "app.ny.test" });
      expect(r.data.resource).toBe("https://app.ny.test/api/mcp");
      expect(r.data.authorization_servers).toEqual([base()]);
      const f = await kall("GET", "/.well-known/oauth-protected-resource/api/mcp", "", undefined, { "x-forwarded-host": "evil.test" });
      expect(f.data.resource).toBe(`${base()}/api/mcp`);
    } finally {
      c.andreAppUrler = for_;
    }
  });

  // --- Registreringen -----------------------------------------------------------

  it("registrerer en assistent uten hemmelighet", async () => {
    const r = await registrer({ client_name: "Claude", client_uri: "https://claude.ai", redirect_uris: [CB], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    expect(r.status).toBe(201);
    expect(r.hoder.get("cache-control")).toBe("no-store");
    expect(r.data).toMatchObject({ client_name: "Claude", client_uri: "https://claude.ai", redirect_uris: [CB], token_endpoint_auth_method: "none" });
    expect(r.data.client_id).toMatch(/^akk_[A-Za-z0-9_-]{22}$/);
    expect(r.data.client_secret).toBeUndefined();
    klient = r.data.client_id;
  });

  it("gir en hemmelighet når assistenten ikke sier noe annet (RFC 7591)", async () => {
    const r = await registrer({ redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
    expect(r.status).toBe(201);
    expect(r.data.token_endpoint_auth_method).toBe("client_secret_basic");
    expect(r.data.client_secret).toMatch(/^akh_[A-Za-z0-9_-]{43}$/);
    // Uten navn: domenet den sendes til.
    expect(r.data.client_name).toBe("chatgpt.com");
  });

  it("avviser ugyldige registreringer", async () => {
    expect((await registrer({ redirect_uris: ["http://evil.example/cb"] })).data.error).toBe("invalid_redirect_uri");
    expect((await registrer({ redirect_uris: [CB + "#x"] })).data.error).toBe("invalid_redirect_uri");
    expect((await registrer({ redirect_uris: [] })).data.error).toBe("invalid_client_metadata");
    expect((await registrer({ client_name: "Uten adresser" })).data.error).toBe("invalid_client_metadata");
    expect((await registrer({ redirect_uris: [CB], token_endpoint_auth_method: "private_key_jwt" })).data.error).toBe("invalid_client_metadata");
    expect((await registrer({ redirect_uris: [CB], grant_types: ["client_credentials"] })).data.error).toBe("invalid_client_metadata");
    expect((await registrer({ redirect_uris: [CB], response_types: ["token"] })).data.error).toBe("invalid_client_metadata");
    const r = await kall("POST", "/api/offentlig/oauth/registrer", "", undefined);
    expect([r.status, r.data.error]).toEqual([400, "invalid_client_metadata"]);
    // Navnet uten kontrolltegn og høyst 100 tegn; en nettside som ikke er https, tas ikke med.
    const n = await registrer({ client_name: `  Lang\u0007 ${"x".repeat(200)}`, client_uri: "http://usikker.example", redirect_uris: [CB] });
    expect(n.data.client_name).toBe(`Lang ${"x".repeat(95)}`);
    expect(n.data.client_uri).toBeUndefined();
  });

  // --- Samtykkesiden ------------------------------------------------------------

  it("viser hvem som ber om tilgang, hvor brukeren sendes og organisasjonene", async () => {
    const r = await foresporsel(standard(pkce().utfordring));
    expect(r.status).toBe(200);
    expect(r.hoder.get("cache-control")).toBe("no-store");
    expect(r.data).toMatchObject({
      ok: true,
      klient: { navn: "Claude", nettside: "https://claude.ai" },
      tilbake: { vert: "claude.ai", lokal: false },
      tilganger: ["faktura:les", "faktura:utkast", "rapporter:les"],
      mfa: true,
      krever_mfa: false,
    });
    expect(r.data.organisasjoner).toEqual([{ id: org, navn: "KI Leverandør AS", orgnr: "923609016", rolle: "eier", kan_skrive: true, kan_sende: true }]);
    // Regnskapsføreren kan lese, men ikke lage eller sende fakturaer.
    const rf = await kall("GET", `/api/ki-tilkoblinger/foresporsel?${new URLSearchParams(standard(pkce().utfordring))}`, regnskap);
    expect(rf.data.organisasjoner).toEqual([expect.objectContaining({ id: org, rolle: "regnskap", kan_skrive: false, kan_sende: false })]);
    // Ba den bare om lesing, tilbys bare lesing; uten scope tilbys alt; å sende tilbys med å lage utkast.
    expect((await foresporsel(standard(pkce().utfordring, { scope: "faktura:les" }))).data.tilganger).toEqual(["faktura:les"]);
    expect((await foresporsel(standard(pkce().utfordring, { scope: "" }))).data.tilganger).toEqual(["faktura:les", "faktura:utkast", "faktura:send", "rapporter:les"]);
    expect((await foresporsel(standard(pkce().utfordring, { scope: "faktura:send" }))).data.tilganger).toEqual(["faktura:les", "faktura:utkast", "faktura:send"]);
    expect((await foresporsel(standard(pkce().utfordring, { scope: "openid rapporter:les" }))).data.tilganger).toEqual(["faktura:les", "rapporter:les"]);
    // Et program på maskinen.
    const lokal = (await registrer({ client_name: "Claude Code", redirect_uris: ["http://localhost:33418/callback"], token_endpoint_auth_method: "none" })).data.client_id;
    const l = await foresporsel(standard(pkce().utfordring, { client_id: lokal, redirect_uri: "http://localhost:40000/callback" }));
    expect(l.data.tilbake).toEqual({ vert: "localhost:40000", lokal: true });
  });

  it("sender ikke brukeren tilbake når assistenten eller tilbakeadressen er ukjent", async () => {
    const u = pkce().utfordring;
    const ukjent = await foresporsel(standard(u, { client_id: UKJENT }));
    expect(ukjent.data).toEqual({ ok: false, feil: expect.stringContaining("ikke registrert") });
    const feilAdresse = await foresporsel(standard(u, { redirect_uri: "https://evil.example/cb" }));
    expect(feilAdresse.data).toEqual({ ok: false, feil: expect.stringContaining("Tilbakeadressen") });
    // De andre feilene kan sendes tilbake til assistenten, med state og utstederen.
    const utenPkce = await foresporsel(standard(u, { code_challenge_method: "plain" }));
    expect(utenPkce.data.ok).toBe(false);
    const a = new URL(utenPkce.data.adresse);
    expect(`${a.origin}${a.pathname}`).toBe(CB);
    expect(Object.fromEntries(a.searchParams)).toMatchObject({ error: "invalid_request", state: "tilstand-123", iss: base() });
    expect(new URL((await foresporsel(standard(u, { response_type: "token" }))).data.adresse).searchParams.get("error")).toBe("unsupported_response_type");
    expect(new URL((await foresporsel(standard(u, { resource: "https://evil.example/api/mcp" }))).data.adresse).searchParams.get("error")).toBe("invalid_target");
    // Uten innlogging: 401.
    expect((await kall("GET", `/api/ki-tilkoblinger/foresporsel?${new URLSearchParams(standard(u))}`, "")).status).toBe(401);
  });

  it("brukeren avviser: assistenten får access_denied", async () => {
    const r = await kall("POST", "/api/ki-tilkoblinger/avvis", eier, standard(pkce().utfordring));
    const a = new URL(r.data.adresse);
    expect(Object.fromEntries(a.searchParams)).toMatchObject({ error: "access_denied", state: "tilstand-123", iss: base() });
    expect(a.searchParams.get("code")).toBeNull();
  });

  // --- Godkjenningen og tokenene ------------------------------------------------

  it("krever totrinnsbekreftelse i produksjon, en organisasjon brukeren er med i, og skrivetilgang for utkast", async () => {
    const p = pkce();
    c.produksjon = true;
    try {
      const r = await godkjenn(eierUtenMfa, standard(p.utfordring), ["faktura:les"]);
      expect(r.status).toBe(403);
    } finally {
      c.produksjon = false;
    }
    expect((await godkjenn(eier, standard(p.utfordring), ["faktura:les"], annenOrg)).status).toBe(403);
    expect((await godkjenn(regnskap, standard(p.utfordring), ["faktura:les", "faktura:utkast"])).status).toBe(403);
    expect((await godkjenn(eier, standard(p.utfordring, { client_id: UKJENT }), ["faktura:les"])).status).toBe(400);
    // Organisasjonene brukeren krysser av for: minst én og høyst 100, og alle må være brukerens.
    const ingen = await godkjenn(eier, standard(p.utfordring), ["faktura:les"], []);
    expect([ingen.status, ingen.data.error]).toEqual([400, "Velg minst én organisasjon"]);
    expect((await kall("POST", "/api/ki-tilkoblinger/godkjenn", eier, { ...standard(p.utfordring), tilganger: ["faktura:les"] })).status).toBe(400);
    expect((await godkjenn(eier, standard(p.utfordring), ["faktura:les"], Array.from({ length: 101 }, () => randomUUID()))).status).toBe(400);
    expect((await godkjenn(eier, standard(p.utfordring), ["faktura:les"], [org, annenOrg])).status).toBe(403);
    expect((await godkjenn(eier, standard(p.utfordring), ["faktura:les"], [org, org])).status).toBe(200);
  });

  it("godkjenner, og koden byttes én gang med riktig verifikator", async () => {
    const p = pkce();
    const g = await godkjenn(eier, standard(p.utfordring), ["faktura:utkast", "rapporter:les"]);
    expect(g.status).toBe(200);
    expect(g.hoder.get("cache-control")).toBe("no-store");
    expect(`${g.adresse!.origin}${g.adresse!.pathname}`).toBe(CB);
    expect(g.adresse!.searchParams.get("state")).toBe("tilstand-123");
    expect(g.adresse!.searchParams.get("iss")).toBe(base());
    const kode = g.adresse!.searchParams.get("code")!;
    expect(kode).toMatch(/^akc_[A-Za-z0-9_-]{43}$/);

    // Feil verifikator: koden er brukt opp.
    const feil = await bytt(kode, pkce().verifikator);
    expect([feil.status, feil.data.error]).toEqual([400, "invalid_grant"]);
    expect((await bytt(kode, p.verifikator)).data.error).toBe("invalid_grant");

    const p2 = pkce();
    const g2 = await godkjenn(eier, standard(p2.utfordring), ["faktura:utkast", "rapporter:les"]);
    const kode2 = g2.adresse!.searchParams.get("code")!;
    expect((await bytt(kode2, p2.verifikator, { code_verifier: "for-kort" })).data.error).toBe("invalid_request");
    const t = await bytt(kode2, p2.verifikator, { resource: `${base()}/api/mcp/` });
    expect(t.status).toBe(200);
    expect(t.hoder.get("cache-control")).toBe("no-store");
    expect(t.hoder.get("pragma")).toBe("no-cache");
    expect(t.data).toEqual({ access_token: expect.stringMatching(/^akt_/), token_type: "Bearer", expires_in: 3600, refresh_token: expect.stringMatching(/^akf_/), scope: "faktura:les faktura:utkast rapporter:les" });
    const tilkobling = await slaOppTilgangstoken(t.data.access_token);
    expect(tilkobling).toMatchObject({ org_ider: [org], klient_navn: "Claude", tilganger: ["faktura:les", "faktura:utkast", "rapporter:les"], ressurs: `${base()}/api/mcp` });

    // Koden en gang til: tilkoblingen den ga, kobles fra.
    expect((await bytt(kode2, p2.verifikator)).data.error).toBe("invalid_grant");
    expect(await slaOppTilgangstoken(t.data.access_token)).toBeUndefined();
  });

  it("brukeren kan ikke gi tilganger assistenten ikke ba om, og å sende krever å lage utkast", async () => {
    const p = pkce();
    const g = await godkjenn(eier, standard(p.utfordring, { scope: "faktura:les" }), ["faktura:les", "faktura:utkast", "rapporter:les"]);
    expect((await bytt(g.adresse!.searchParams.get("code")!, p.verifikator)).data.scope).toBe("faktura:les");
    const send = { scope: "faktura:les faktura:utkast faktura:send" };
    const p2 = pkce();
    const uten = await godkjenn(eier, standard(p2.utfordring, send), ["faktura:les", "faktura:send"]);
    expect((await bytt(uten.adresse!.searchParams.get("code")!, p2.verifikator)).data.scope).toBe("faktura:les");
    const p3 = pkce();
    const med = await godkjenn(eier, standard(p3.utfordring, send), ["faktura:les", "faktura:utkast", "faktura:send"]);
    expect((await bytt(med.adresse!.searchParams.get("code")!, p3.verifikator)).data.scope).toBe("faktura:les faktura:send faktura:utkast");
    // Regnskapsføreren kan ikke sende fakturaer, og får ikke tilgangen til det.
    expect((await godkjenn(regnskap, standard(pkce().utfordring, send), ["faktura:les", "faktura:utkast", "faktura:send"])).status).toBe(403);
  });

  it("fornyelsestokenet byttes hver gang, og et som brukes igjen, kobler fra", async () => {
    const t = await kobleTil();
    const f = await skjema("/api/offentlig/oauth/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: klient });
    expect(f.status).toBe(200);
    expect(f.data.refresh_token).not.toBe(t.refresh_token);
    expect(f.data.scope).toBe("faktura:les");
    expect(await slaOppTilgangstoken(f.data.access_token)).toBeDefined();
    // Det gamle igjen: alt kobles fra.
    const igjen = await skjema("/api/offentlig/oauth/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: klient });
    expect([igjen.status, igjen.data.error]).toEqual([400, "invalid_grant"]);
    expect(await slaOppTilgangstoken(f.data.access_token)).toBeUndefined();
    expect((await skjema("/api/offentlig/oauth/token", { grant_type: "refresh_token", refresh_token: f.data.refresh_token, client_id: klient })).data.error).toBe("invalid_grant");
    // Andre feil.
    expect((await skjema("/api/offentlig/oauth/token", { grant_type: "password", client_id: klient })).data.error).toBe("unsupported_grant_type");
    expect((await skjema("/api/offentlig/oauth/token", { client_id: klient })).data.error).toBe("invalid_request");
    const ukjent = await skjema("/api/offentlig/oauth/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: UKJENT });
    expect([ukjent.status, ukjent.data.error]).toEqual([401, "invalid_client"]);
  });

  it("en assistent med hemmelighet må vise den, i kroppen eller med Basic", async () => {
    const CB2 = "https://chatgpt.com/connector_platform_oauth_redirect";
    const r = (await registrer({ client_name: "ChatGPT", redirect_uris: [CB2], token_endpoint_auth_method: "client_secret_post" })).data;
    const flyt = async () => {
      const p = pkce();
      const g = await godkjenn(eier, { ...standard(p.utfordring), client_id: r.client_id, redirect_uri: CB2 }, ["faktura:les"]);
      return { kode: g.adresse!.searchParams.get("code")!, verifikator: p.verifikator };
    };
    const felt = (k: { kode: string; verifikator: string }) => ({ grant_type: "authorization_code", code: k.kode, code_verifier: k.verifikator, redirect_uri: CB2 });

    const uten = await skjema("/api/offentlig/oauth/token", { ...felt(await flyt()), client_id: r.client_id });
    expect([uten.status, uten.data.error]).toEqual([401, "invalid_client"]);
    const feil = await skjema("/api/offentlig/oauth/token", { ...felt(await flyt()), client_id: r.client_id, client_secret: `akh_${"A".repeat(43)}` });
    expect(feil.status).toBe(401);
    const iKroppen = await skjema("/api/offentlig/oauth/token", { ...felt(await flyt()), client_id: r.client_id, client_secret: r.client_secret });
    expect(iKroppen.status).toBe(200);
    const basic = `Basic ${Buffer.from(`${encodeURIComponent(r.client_id)}:${encodeURIComponent(r.client_secret)}`).toString("base64")}`;
    const medBasic = await skjema("/api/offentlig/oauth/token", felt(await flyt()), { authorization: basic });
    expect(medBasic.status).toBe(200);
    const feilBasic = await skjema("/api/offentlig/oauth/token", felt(await flyt()), { authorization: `Basic ${Buffer.from(`${r.client_id}:feil`).toString("base64")}` });
    expect(feilBasic.status).toBe(401);
    expect(feilBasic.hoder.get("www-authenticate")).toBe('Basic realm="Admin Konsoll"');

    // Tilbakekallingen (RFC 7009): bare assistenten selv, og svaret er det samme for ukjente tokener.
    expect((await skjema("/api/offentlig/oauth/tilbakekall", { token: medBasic.data.refresh_token, client_id: klient })).status).toBe(200);
    expect(await slaOppTilgangstoken(medBasic.data.access_token)).toBeDefined();
    expect((await skjema("/api/offentlig/oauth/tilbakekall", { token: medBasic.data.access_token }, { authorization: basic })).status).toBe(200);
    expect(await slaOppTilgangstoken(medBasic.data.access_token)).toBeUndefined();
    expect((await skjema("/api/offentlig/oauth/tilbakekall", { token: "ukjent" }, { authorization: basic })).status).toBe(200);
    expect((await skjema("/api/offentlig/oauth/tilbakekall", { token: iKroppen.data.access_token, client_id: r.client_id })).status).toBe(401);
  });

  // --- Tilkoblingene i appen --------------------------------------------------

  it("brukeren ser og kobler fra sine egne, eieren også de andre i organisasjonen", async () => {
    const egen = await kobleTil(eier);
    const regn = await kobleTil(regnskap, ["faktura:les", "rapporter:les"]);
    const sinListe = (await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", regnskap)).data;
    expect(sinListe).toEqual([
      expect.objectContaining({
        organisasjoner: [{ id: org, navn: "KI Leverandør AS" }],
        bruker_navn: "Rolf Regnskap",
        egen: true,
        klient_navn: "Claude",
        tilganger: ["faktura:les", "rapporter:les"],
      }),
    ]);
    const eierens = (await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", eier)).data;
    const regnId = eierens.find((t: any) => !t.egen).id;
    expect(eierens.some((t: any) => t.egen)).toBe(true);
    // Andre ser ingen, og kan ikke koble fra.
    expect((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", annen)).data).toEqual([]);
    expect((await kall("POST", `/api/ki-tilkoblinger/tilkoblinger/${regnId}/trekk`, annen)).status).toBe(404);
    // Eieren kobler fra regnskapsførerens.
    expect((await kall("POST", `/api/ki-tilkoblinger/tilkoblinger/${regnId}/trekk`, eier)).status).toBe(200);
    expect(await slaOppTilgangstoken(regn.access_token)).toBeUndefined();
    expect(await slaOppTilgangstoken(egen.access_token)).toBeDefined();
    expect((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", regnskap)).data).toEqual([]);
    // Revisjonsloggen viser tilkoblingen og hvem som koblet fra.
    const logg = (await kall("GET", `/api/org/${org}/revisjonslogg`, eier)).data.filter((r: any) => r.tabell === "oauth_tilkobling_organisasjoner" && r.rad_id === regnId);
    expect(logg.map((r: any) => [r.handling, r.ki_navn, r.bruker_epost])).toEqual(
      expect.arrayContaining([
        ["INSERT", "Claude", "oauth-regn@server.test"],
        ["UPDATE", "Claude", "oauth-eier@server.test"],
      ]),
    );
  });
});
