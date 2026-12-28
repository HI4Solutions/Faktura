// KI-assistenter (MCP, docs/mcp.md, 0144_mcp.sql): OAuth 2.1 for assistentene brukeren kobler til
// Admin Konsoll. Assistenten finner veien selv: /api/mcp svarer 401 med adressen til beskrivelsen av
// ressursen (RFC 9728), den peker på autorisasjonsserveren (RFC 8414), og der registrerer assistenten
// seg (RFC 7591) og sender brukeren til samtykkesiden i appen (/koble-til). Der logger brukeren inn,
// velger organisasjonen og tilgangene og godkjenner (med totrinnsbekreftelse i produksjon), og
// assistenten får en kode den bytter mot tokener med verifikatoren (PKCE, S256). Tilgangstokenet varer
// en time; fornyelsestokenet byttes hver gang det brukes, og et som brukes igjen, kobler fra.
//
// Bare SHA-256 av kodene, tokenene og klienthemmelighetene lagres. Utstederen og samtykkesiden er på
// hoveddomenet (APP_URL); ressursen er adressen assistenten brukte, når den er et av appens domener.
import { createHash, randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { appUrler } from "./appadresse.js";
import { krevMfa } from "./auth.js";
import { config } from "./config.js";
import { alle, en, somBruker, somSystem } from "./db.js";
import { ApiFeil } from "./feil.js";

// ---------------------------------------------------------------------------
// Tilgangene, tokenene og adressene
// ---------------------------------------------------------------------------

// faktura:les gis alltid; de andre velger brukeren på samtykkesiden. faktura:send (sende fakturaer,
// kreditnotaer og påminnelser, gjentakende fakturaer og betalinger) krever faktura:utkast.
export const TILGANGER = ["faktura:les", "faktura:utkast", "faktura:send", "rapporter:les"] as const;
export type Tilgang = (typeof TILGANGER)[number];
const erTilgang = (t: string): t is Tilgang => (TILGANGER as readonly string[]).includes(t);

export const TILGANG_SEKUNDER = 3600;

const KLIENT_ID = /^akk_[A-Za-z0-9_-]{22}$/;
const HEMMELIGHET = /^akh_[A-Za-z0-9_-]{43}$/;
const KODE = /^akc_[A-Za-z0-9_-]{43}$/;
const TILGANGSTOKEN = /^akt_[A-Za-z0-9_-]{43}$/;
const FORNYELSESTOKEN = /^akf_[A-Za-z0-9_-]{43}$/;
const UTFORDRING = /^[A-Za-z0-9_-]{43}$/;
const VERIFIKATOR = /^[A-Za-z0-9._~-]{43,128}$/;

const tilfeldig = (prefiks: string, byte = 32) => `${prefiks}${randomBytes(byte).toString("base64url")}`;
export const lagTilgangstoken = () => tilfeldig("akt_");
export const hashToken = (s: string) => createHash("sha256").update(s).digest();
// Utfordringen til en verifikator (RFC 7636, S256).
export const utfordringFor = (verifikator: string) => createHash("sha256").update(verifikator).digest("base64url");

const opprinnelse = (u: string): string | null => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

// Utstederen (RFC 8414) og samtykkesiden: hoveddomenet.
export const utsteder = () => opprinnelse(config.appUrl) ?? config.appUrl;

// Domenet forespørselen kom til, når det er et av appens (Firebase Hosting sender vertsnavnet i
// x-forwarded-host); ellers hoveddomenet.
export function adresseFra(c: Context): string {
  const vert = c.req.header("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase();
  if (vert) {
    for (const u of appUrler()) {
      try {
        if (new URL(u).host === vert) return new URL(u).origin;
      } catch {
        // En ugyldig adresse i oppsettet hoppes over.
      }
    }
  }
  return utsteder();
}

export const mcpAdresse = (base: string) => `${base}/api/mcp`;
export const ressursbeskrivelse = (base: string) => `${base}/.well-known/oauth-protected-resource/api/mcp`;

// Ressursen tokenene gjelder (RFC 8707): MCP-endepunktet på et av appens domener. Uten / til slutt.
export function gyldigRessurs(r: string): string | null {
  const ren = r.trim().replace(/\/+$/, "");
  const egne = appUrler()
    .map(opprinnelse)
    .filter((o): o is string => !!o)
    .map(mcpAdresse);
  return egne.includes(ren) ? ren : null;
}

// Tilbakeadressene, som i faktura.oauth_gyldig_tilbakeadresse (0144_mcp.sql): https, http til
// maskinen selv eller et eget skjema for et program, uten fragment.
const HTTPS = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?]|$)/;
const LOKAL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?([/?]|$)/;
const SKJEMA = /^[a-z][a-z0-9+.-]*:\//;
const FORBUDT_SKJEMA = /^(https?|javascript|data|file|vbscript|about|blob|ftp|wss?):/i;
export const gyldigTilbakeadresse = (a: string) =>
  a.length <= 500 && !/[\s#]/.test(a) && (HTTPS.test(a) || LOKAL.test(a) || (SKJEMA.test(a) && !FORBUDT_SKJEMA.test(a)));
// Porten teller ikke for http til maskinen selv (RFC 8252, 7.3).
const utenPort = (a: string) => a.replace(/^(http:\/\/(localhost|127\.0\.0\.1|\[::1\])):[0-9]{1,5}/, "$1");
export const tillattTilbakeadresse = (a: string, registrerte: string[]) => registrerte.some((r) => utenPort(r) === utenPort(a));

// Hvor brukeren sendes etter godkjenningen, slik samtykkesiden viser det: domenet, eller programmet
// på maskinen (http til localhost eller et eget skjema).
function tilbakeVert(a: string): { vert: string; lokal: boolean } {
  try {
    const u = new URL(a);
    if (LOKAL.test(a)) return { vert: u.host, lokal: true };
    if (u.protocol === "https:") return { vert: u.host, lokal: false };
    return { vert: u.host ? `${u.protocol}//${u.host}` : u.protocol, lokal: true };
  } catch {
    return { vert: a.slice(0, 100), lokal: true };
  }
}

// Adressen tilbake til assistenten, med svaret (koden eller feilen), state og utstederen (RFC 9207).
function tilbakeMed(adresse: string, felt: Record<string, string | undefined>): string {
  const u = new URL(adresse);
  for (const [k, v] of Object.entries(felt)) if (v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set("iss", utsteder());
  return u.toString();
}

// ---------------------------------------------------------------------------
// Klientene
// ---------------------------------------------------------------------------

type Autentisering = "none" | "client_secret_post" | "client_secret_basic";
type Klient = { navn: string; nettside: string | null; tilbakeadresser: string[]; autentisering: Autentisering };

async function hentKlient(id: string | undefined): Promise<Klient | undefined> {
  if (!id || !KLIENT_ID.test(id)) return undefined;
  return somSystem((db) => en<Klient>(db, "select * from faktura.oauth_klient($1)", [id]));
}

// Feilene til assistenten (RFC 6749, 5.2, og RFC 7591, 3.2.2). Beskrivelsen er for utviklerne av
// assistenten og skal bare ha ASCII-tegn, så den er på engelsk.
function oauthFeil(c: Context, status: 400 | 401 | 429, error: string, beskrivelse: string) {
  c.header("cache-control", "no-store");
  return c.json({ error, error_description: beskrivelse }, status);
}

// Høyst 30 registreringer i timen fra samme IP-adresse (per instans); databasen har et tak for alle.
const REGISTRERINGER_PER_IP = 30;
const TIME = 3_600_000;
const registreringer = new Map<string, number[]>();
export function begrensRegistrering(ip: string, na = Date.now()): boolean {
  const egne = (registreringer.get(ip) ?? []).filter((t) => na - t < TIME);
  if (egne.length >= REGISTRERINGER_PER_IP) return false;
  egne.push(na);
  registreringer.set(ip, egne);
  if (registreringer.size > 10_000) registreringer.clear();
  return true;
}
const ipFra = (c: Context) => c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "ukjent";

const registreringSkjema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  client_name: z.string().optional(),
  client_uri: z.string().optional(),
});

// Navnet assistenten oppgir, uten kontrolltegn og høyst 100 tegn; uten navn: domenet den sendes til.
function klientnavn(navn: string | undefined, tilbakeadresse: string): string {
  const rent = (navn ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100).trim();
  return rent || tilbakeVert(tilbakeadresse).vert.slice(0, 100);
}

// Tokenforespørslene kommer som skjema (application/x-www-form-urlencoded); JSON godtas også.
async function skjemaKropp(c: Context): Promise<Record<string, string>> {
  const raa: Record<string, unknown> = (c.req.header("content-type") ?? "").includes("application/json")
    ? await c.req.json().catch(() => ({}))
    : await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(Object.entries(raa ?? {}).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}

// Klienten viser hvem den er (RFC 6749, 2.3): uten hemmelighet med client_id, ellers med hemmeligheten
// i kroppen eller i Authorization (Basic), uansett hvilken av dem den registrerte.
async function autentiser(c: Context, b: Record<string, string>): Promise<{ id: string; klient: Klient } | Response> {
  let id = b.client_id;
  let hemmelighet = b.client_secret;
  const basic = /^Basic\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const ugyldig = () => {
    if (basic) c.header("www-authenticate", 'Basic realm="Admin Konsoll"');
    return oauthFeil(c, 401, "invalid_client", "Unknown client or wrong client secret");
  };
  if (basic) {
    const tekst = Buffer.from(basic, "base64").toString("utf8");
    const i = tekst.indexOf(":");
    if (i < 0) return ugyldig();
    try {
      id = decodeURIComponent(tekst.slice(0, i).replace(/\+/g, " "));
      hemmelighet = decodeURIComponent(tekst.slice(i + 1).replace(/\+/g, " "));
    } catch {
      return ugyldig();
    }
    if (b.client_id && b.client_id !== id) return ugyldig();
  }
  const klient = await hentKlient(id);
  if (!klient || !id) return ugyldig();
  if (klient.autentisering !== "none") {
    if (!hemmelighet || !HEMMELIGHET.test(hemmelighet)) return ugyldig();
    const ok = await somSystem((db) => en<{ ok: boolean }>(db, "select faktura.oauth_sjekk_hemmelighet($1, $2) as ok", [id, hashToken(hemmelighet!)]));
    if (!ok?.ok) return ugyldig();
  }
  return { id, klient };
}

function tokensvar(c: Context, tilgang: string, fornyelse: string, tilganger: string[]) {
  c.header("cache-control", "no-store");
  c.header("pragma", "no-cache");
  return c.json({ access_token: tilgang, token_type: "Bearer", expires_in: TILGANG_SEKUNDER, refresh_token: fornyelse, scope: tilganger.join(" ") });
}

// For assistentene (uten innlogging), med CORS for assistenter som kjører i nettleseren.
export const assistentCors = () =>
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Authorization", "Content-Type", "Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID"],
    exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id", "Mcp-Protocol-Version"],
    maxAge: 86400,
  });

// ---------------------------------------------------------------------------
// Beskrivelsene (monteres under /.well-known)
// ---------------------------------------------------------------------------

export function oauthBeskrivelser() {
  const app = new Hono();
  app.use("*", assistentCors());

  // RFC 9728: ressursen og autorisasjonsserveren. Også uten stien, for assistenter som leter der.
  const ressurs = (c: Context) => {
    c.header("cache-control", "public, max-age=300");
    return c.json({
      resource: mcpAdresse(adresseFra(c)),
      authorization_servers: [utsteder()],
      scopes_supported: TILGANGER,
      bearer_methods_supported: ["header"],
      resource_name: "Admin Konsoll",
    });
  };
  app.get("/oauth-protected-resource", ressurs);
  app.get("/oauth-protected-resource/api/mcp", ressurs);

  // RFC 8414: autorisasjonsserveren (samtykkesiden i appen og tokenendepunktene i API-et).
  app.get("/oauth-authorization-server", (c) => {
    const u = utsteder();
    c.header("cache-control", "public, max-age=300");
    return c.json({
      issuer: u,
      authorization_endpoint: `${u}/koble-til`,
      token_endpoint: `${u}/api/offentlig/oauth/token`,
      registration_endpoint: `${u}/api/offentlig/oauth/registrer`,
      revocation_endpoint: `${u}/api/offentlig/oauth/tilbakekall`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: TILGANGER,
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${u}/innstillinger?fane=konto&del=ki`,
    });
  });
  return app;
}

// ---------------------------------------------------------------------------
// Registreringen og tokenene (monteres under /api/offentlig/oauth)
// ---------------------------------------------------------------------------

export function oauthOffentlig() {
  const app = new Hono();
  app.use("*", assistentCors());
  app.use("*", bodyLimit({ maxSize: 64 * 1024, onError: () => { throw new ApiFeil(413, "Forespørselen er for stor"); } }));

  // RFC 7591: assistenten registrerer seg. Uten oppgitt måte å vise hvem den er, får den en
  // hemmelighet (client_secret_basic, som RFC 7591 sier).
  app.post("/registrer", async (c) => {
    const raa = await c.req.json().catch(() => null);
    const r = registreringSkjema.safeParse(raa);
    if (!r.success) return oauthFeil(c, 400, "invalid_client_metadata", "redirect_uris is missing or invalid");
    const m = r.data;
    if (!m.redirect_uris.every(gyldigTilbakeadresse))
      return oauthFeil(c, 400, "invalid_redirect_uri", "redirect_uris must use https, http on the loopback interface (localhost) or a private-use scheme, without a fragment");
    const autentisering = (m.token_endpoint_auth_method ?? "client_secret_basic") as Autentisering;
    if (!["none", "client_secret_post", "client_secret_basic"].includes(autentisering))
      return oauthFeil(c, 400, "invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic");
    if (m.grant_types && (!m.grant_types.includes("authorization_code") || m.grant_types.some((g) => g !== "authorization_code" && g !== "refresh_token")))
      return oauthFeil(c, 400, "invalid_client_metadata", "grant_types may only contain authorization_code and refresh_token");
    if (m.response_types && m.response_types.some((t) => t !== "code"))
      return oauthFeil(c, 400, "invalid_client_metadata", "response_types may only contain code");
    if (!begrensRegistrering(ipFra(c))) return oauthFeil(c, 429, "temporarily_unavailable", "Too many registrations, try again later");

    const id = tilfeldig("akk_", 16);
    const hemmelighet = autentisering === "none" ? undefined : tilfeldig("akh_");
    const navn = klientnavn(m.client_name, m.redirect_uris[0]!);
    const nettside = m.client_uri && m.client_uri.length <= 500 && /^https:\/\/[^\s]+$/.test(m.client_uri) && opprinnelse(m.client_uri) ? m.client_uri : null;
    try {
      await somSystem((db) =>
        db.query("select faktura.oauth_registrer_klient($1, $2, $3, $4, $5, $6)", [id, navn, nettside, m.redirect_uris, autentisering, hemmelighet ? hashToken(hemmelighet) : null]),
      );
    } catch (e) {
      if ((e as { code?: string }).code === "FA429") return oauthFeil(c, 429, "temporarily_unavailable", "Too many registrations, try again later");
      if ((e as { code?: string }).code === "FA400") return oauthFeil(c, 400, "invalid_redirect_uri", "redirect_uris is invalid");
      throw e;
    }
    c.header("cache-control", "no-store");
    return c.json(
      {
        client_id: id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        ...(hemmelighet ? { client_secret: hemmelighet, client_secret_expires_at: 0 } : {}),
        client_name: navn,
        ...(nettside ? { client_uri: nettside } : {}),
        redirect_uris: m.redirect_uris,
        token_endpoint_auth_method: autentisering,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: TILGANGER.join(" "),
      },
      201,
    );
  });

  // RFC 6749: koden byttes mot tokener (med verifikatoren), og fornyelsestokenet mot nye.
  app.post("/token", async (c) => {
    const b = await skjemaKropp(c);
    const k = await autentiser(c, b);
    if (k instanceof Response) return k;
    if (!b.grant_type) return oauthFeil(c, 400, "invalid_request", "grant_type is required");

    if (b.grant_type === "authorization_code") {
      if (!b.code || !b.code_verifier || !b.redirect_uri) return oauthFeil(c, 400, "invalid_request", "code, code_verifier and redirect_uri are required");
      if (!VERIFIKATOR.test(b.code_verifier)) return oauthFeil(c, 400, "invalid_request", "code_verifier is malformed (RFC 7636)");
      const ressurs = b.resource ? gyldigRessurs(b.resource) : null;
      if (b.resource && !ressurs) return oauthFeil(c, 400, "invalid_target", "Unknown resource");
      if (!KODE.test(b.code)) return oauthFeil(c, 400, "invalid_grant", "The code is invalid, expired or already used");
      const tilgang = tilfeldig("akt_");
      const fornyelse = tilfeldig("akf_");
      const r = await somSystem((db) =>
        en<{ tilganger: string[] }>(db, "select * from faktura.oauth_bytt_kode($1, $2, $3, $4, $5, $6, $7)", [
          hashToken(b.code!),
          k.id,
          b.redirect_uri,
          utfordringFor(b.code_verifier!),
          ressurs,
          hashToken(tilgang),
          hashToken(fornyelse),
        ]),
      );
      if (!r) return oauthFeil(c, 400, "invalid_grant", "The code is invalid, expired or already used, or the code_verifier does not match");
      return tokensvar(c, tilgang, fornyelse, r.tilganger);
    }

    if (b.grant_type === "refresh_token") {
      if (!b.refresh_token) return oauthFeil(c, 400, "invalid_request", "refresh_token is required");
      if (!FORNYELSESTOKEN.test(b.refresh_token)) return oauthFeil(c, 400, "invalid_grant", "The refresh token is invalid, expired or revoked");
      const tilgang = tilfeldig("akt_");
      const fornyelse = tilfeldig("akf_");
      const r = await somSystem((db) =>
        en<{ tilganger: string[] }>(db, "select * from faktura.oauth_forny($1, $2, $3, $4)", [hashToken(b.refresh_token!), k.id, hashToken(tilgang), hashToken(fornyelse)]),
      );
      if (!r) return oauthFeil(c, 400, "invalid_grant", "The refresh token is invalid, expired or revoked");
      return tokensvar(c, tilgang, fornyelse, r.tilganger);
    }

    return oauthFeil(c, 400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  });

  // RFC 7009: assistenten trekker tilbake et token, og tilkoblingen kobles fra. Svaret er det samme
  // for ukjente tokener.
  app.post("/tilbakekall", async (c) => {
    const b = await skjemaKropp(c);
    const k = await autentiser(c, b);
    if (k instanceof Response) return k;
    if (!b.token) return oauthFeil(c, 400, "invalid_request", "token is required");
    if (TILGANGSTOKEN.test(b.token) || FORNYELSESTOKEN.test(b.token))
      await somSystem((db) => db.query("select faktura.oauth_tilbakekall($1, $2)", [hashToken(b.token!), k.id]));
    c.header("cache-control", "no-store");
    return c.body(null, 200);
  });

  return app;
}

// ---------------------------------------------------------------------------
// MCP-endepunktet slår opp tokenet
// ---------------------------------------------------------------------------

// org_ider: organisasjonene tilkoblingen gjelder (etter navnet); verktøyene kjøres i én av dem (mcp.ts).
export type Tilkobling = { tilkobling_id: string; bruker_id: string; org_ider: string[]; tilganger: Tilgang[]; klient_navn: string; ressurs: string };

export async function slaOppTilgangstoken(token: string): Promise<Tilkobling | undefined> {
  if (!TILGANGSTOKEN.test(token)) return undefined;
  // Oppslaget kjøres før vi vet hvem det er, som nøklene i apiV1.ts.
  return somSystem((db) => en<Tilkobling>(db, "select * from faktura.oauth_bruk_token($1)", [hashToken(token)]));
}

// 401 med adressen til beskrivelsen av ressursen (RFC 9728, 5.1), så assistenten finner veien.
export function kreverTilkobling(c: Context, tokenSendt: boolean) {
  const deler = [`resource_metadata="${ressursbeskrivelse(adresseFra(c))}"`];
  if (tokenSendt) deler.push('error="invalid_token"', 'error_description="The access token is invalid, expired or revoked"');
  c.header("www-authenticate", `Bearer ${deler.join(", ")}`);
  c.header("cache-control", "no-store");
  return c.json({ error: "invalid_token", error_description: tokenSendt ? "The access token is invalid, expired or revoked" : "Connect to Admin Konsoll first (OAuth)" }, 401);
}

// ---------------------------------------------------------------------------
// Samtykkesiden og tilkoblingene i appen (innlogget, monteres under /api/ki-tilkoblinger)
// ---------------------------------------------------------------------------

const foresporselSkjema = z.object({
  response_type: z.string().max(50).optional(),
  client_id: z.string().max(100).optional(),
  redirect_uri: z.string().max(500).optional(),
  state: z.string().max(2000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  scope: z.string().max(1000).optional(),
  resource: z.string().max(500).optional(),
});
type Foresporsel = z.infer<typeof foresporselSkjema>;

type Sjekket =
  | { ok: true; klientId: string; klient: Klient; tilbakeadresse: string; tilbud: Tilgang[]; ressurs: string; utfordring: string; state?: string }
  | { ok: false; feil: string; adresse?: string };

// Forespørselen fra assistenten (RFC 6749, 4.1.1, og RFC 7636). Er klienten eller tilbakeadressen
// ukjent, sendes brukeren ikke tilbake (4.1.2.1); de andre feilene kan sendes tilbake til assistenten.
async function sjekkForesporsel(q: Foresporsel): Promise<Sjekket> {
  const klient = await hentKlient(q.client_id);
  if (!klient || !q.client_id) return { ok: false, feil: "Assistenten er ikke registrert hos Admin Konsoll. Start tilkoblingen på nytt fra assistenten." };
  const a = q.redirect_uri;
  if (!a || !gyldigTilbakeadresse(a) || !tillattTilbakeadresse(a, klient.tilbakeadresser))
    return { ok: false, feil: "Tilbakeadressen er ikke registrert for assistenten. Start tilkoblingen på nytt fra assistenten." };
  const tilbake = (error: string, beskrivelse: string, feil: string): Sjekket => ({
    ok: false,
    feil,
    adresse: tilbakeMed(a, { error, error_description: beskrivelse, state: q.state }),
  });
  if (q.response_type !== "code") return tilbake("unsupported_response_type", "response_type must be code", "Assistenten ba om en måte å koble til på som Admin Konsoll ikke har.");
  if (!q.code_challenge || q.code_challenge_method !== "S256" || !UTFORDRING.test(q.code_challenge))
    return tilbake("invalid_request", "PKCE with S256 is required", "Assistenten må bruke PKCE (S256) for å koble til.");
  let ressurs = mcpAdresse(utsteder());
  if (q.resource) {
    const r = gyldigRessurs(q.resource);
    if (!r) return tilbake("invalid_target", "Unknown resource", "Assistenten ba om tilgang til en ukjent adresse.");
    ressurs = r;
  }
  // Uten scope tilbys alle tilgangene; ellers de den ba om (og alltid lesing, og å lage utkast når den
  // ber om å sende).
  const onsket = (q.scope ?? "").split(/\s+/).filter(erTilgang);
  if (onsket.includes("faktura:send")) onsket.push("faktura:utkast");
  const tilbud = q.scope?.trim() ? TILGANGER.filter((t) => t === "faktura:les" || onsket.includes(t)) : [...TILGANGER];
  return { ok: true, klientId: q.client_id, klient, tilbakeadresse: a, tilbud, ressurs, utfordring: q.code_challenge, state: q.state };
}

const godkjennSkjema = foresporselSkjema.extend({
  // Organisasjonene brukeren krysset av for (oauth_lag_kode sjekker dem). org: én, fra appen før det
  // gikk an å velge flere.
  organisasjoner: z.array(z.string().uuid("Velg organisasjonene")).max(100, "Velg høyst 100 organisasjoner").optional(),
  org: z.string().uuid("Velg organisasjonen").optional(),
  tilganger: z.array(z.enum(TILGANGER)).max(TILGANGER.length),
});

export function kiTilkoblinger() {
  const app = new Hono();
  const bruker = (c: Context) => c.get("bruker");

  // Samtykkesiden: hvem som ber om tilgang, hvor brukeren sendes etterpå, og organisasjonene brukeren
  // kan koble til (der brukeren kan lese og Faktura er slått på), med om rollen kan lage og sende fakturaer.
  app.get("/foresporsel", async (c) => {
    const s = await sjekkForesporsel(foresporselSkjema.parse(c.req.query()));
    c.header("cache-control", "no-store");
    if (!s.ok) return c.json(s);
    const organisasjoner = await somBruker(bruker(c).id, (db) =>
      alle(
        db,
        `select o.id, o.navn, o.orgnr, o.rolle, faktura.kan(o.id, 'skriv') as kan_skrive, faktura.kan(o.id, 'utsted') as kan_sende
           from faktura.mine_organisasjoner o
          where faktura.kan(o.id, 'les') and faktura.har_funksjon(o.id, 'faktura')
          order by o.navn`,
      ),
    );
    return c.json({
      ok: true,
      klient: { navn: s.klient.navn, nettside: s.klient.nettside },
      tilbake: tilbakeVert(s.tilbakeadresse),
      tilganger: s.tilbud,
      organisasjoner,
      mfa: bruker(c).mfa,
      krever_mfa: config.produksjon,
    });
  });

  // Brukeren godkjenner, for én eller flere organisasjoner: koden lages, og appen sender brukeren
  // tilbake til assistenten med den.
  app.post("/godkjenn", async (c) => {
    krevMfa(c);
    const b = godkjennSkjema.parse(await c.req.json().catch(() => ({})));
    const s = await sjekkForesporsel(b);
    if (!s.ok) throw new ApiFeil(400, s.feil);
    // Å sende krever å lage utkast: uten den er sendingen ikke med (oauth_lag_kode sier det samme).
    const valgt = (t: Tilgang) => b.tilganger.includes(t) && s.tilbud.includes(t);
    const tilganger = TILGANGER.filter((t) => t === "faktura:les" || (valgt(t) && (t !== "faktura:send" || valgt("faktura:utkast"))));
    const kode = tilfeldig("akc_");
    await somBruker(bruker(c).id, (db) =>
      db.query("select faktura.oauth_lag_kode($1, $2, $3::uuid[], $4, $5, $6, $7)", [
        hashToken(kode),
        s.klientId,
        b.organisasjoner ?? (b.org ? [b.org] : []),
        tilganger,
        s.ressurs,
        s.tilbakeadresse,
        s.utfordring,
      ]),
    );
    c.header("cache-control", "no-store");
    return c.json({ adresse: tilbakeMed(s.tilbakeadresse, { code: kode, state: s.state }) });
  });

  // Brukeren avviser: assistenten får access_denied.
  app.post("/avvis", async (c) => {
    const s = await sjekkForesporsel(foresporselSkjema.parse(await c.req.json().catch(() => ({}))));
    if (!s.ok) {
      if (s.adresse) return c.json({ adresse: s.adresse });
      throw new ApiFeil(400, s.feil);
    }
    return c.json({ adresse: tilbakeMed(s.tilbakeadresse, { error: "access_denied", error_description: "The user denied access", state: s.state }) });
  });

  // Tilkoblingene som virker, med organisasjonene: alle for brukerens egne, og for de andres dem der
  // brukeren er eier eller administrator.
  app.get("/tilkoblinger", async (c) =>
    c.json(await somBruker(bruker(c).id, (db) => alle(db, "select * from faktura.oauth_tilkoblinger_liste()"))),
  );

  // Koble fra: brukerens egen kobles fra helt. I en annens tas organisasjonene der brukeren er eier eller
  // administrator, ut; den virker videre i de andre (oauth_trekk).
  app.post("/tilkoblinger/:id/trekk", async (c) => {
    const id = z.string().uuid().parse(c.req.param("id"));
    await somBruker(bruker(c).id, (db) => db.query("select faktura.oauth_trekk($1)", [id]));
    return c.json({ ok: true });
  });

  return app;
}
