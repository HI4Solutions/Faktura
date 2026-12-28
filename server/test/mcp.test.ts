// KI-assistentene (MCP, mcp.ts): uten token får assistenten veien til OAuth; med token svarer
// endepunktet på JSON-RPC (initialize, ping, tools/list og tools/call), med verktøyene tilgangene gir,
// som brukeren som koblet til og bare i organisasjonene tilkoblingen gjelder (argumentet organisasjon
// når den gjelder flere). Utkastene sendes ikke, og revisjonsloggen viser hvilken assistent som gjorde
// endringen.
import { createHash, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { VERKTOY, VERSJONER, mcpRuter } from "../src/mcp.js";
import { settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";

const c = config as any;
const base = () => new URL(config.appUrl).origin;

describe("verktøyene", () => {
  it("har unike navn, beskrivelser og argumenter som JSON Schema-objekter", async () => {
    expect(new Set(VERKTOY.map((v) => v.navn)).size).toBe(VERKTOY.length);
    for (const v of VERKTOY) {
      expect(v.navn).toMatch(/^[a-z_]{3,40}$/);
      expect(v.beskrivelse.length).toBeGreaterThan(30);
    }
    expect(VERKTOY.filter((v) => !v.leser).map((v) => [v.navn, v.tilgang])).toEqual([
      ["lag_kunde", "faktura:utkast"],
      ["lag_fakturautkast", "faktura:utkast"],
    ]);
  });

  it("svarer 401 uten token, og 405 på GET", async () => {
    const app = lagApi();
    const r = await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource/api/mcp"`);
    // Et token som ikke er vårt, slås ikke opp i databasen.
    const f = await app.request("/api/mcp", { method: "POST", headers: { authorization: "Bearer feil", "content-type": "application/json" }, body: "{}" });
    expect(f.status).toBe(401);
    expect(f.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(mcpRuter).toBeTypeOf("function");
  });
});

describe.skipIf(!process.env.DATABASE_URL)("MCP-endepunktet", () => {
  const app = lagApi();
  const ko: Oppgave[] = [];
  // Egne bruker-id-er: databasetestene (98_mcp.sql) har kjørt i samme database.
  const eier = "Bearer test:uid-mcp-srv-eier:mcp-eier@server.test:mfa:Mia Eier";
  const annen = "Bearer test:uid-mcp-srv-annen:mcp-annen@server.test:mfa";
  const CB = "https://claude.ai/api/mcp/auth_callback";
  let org: string;
  let org2: string; // en annens, der eieren er regnskapsfører
  let fremmed: string;
  let klient: string;
  let kunde: string;
  let bergenKunde: string;
  let produkt: string;
  let faktura: string;
  let fremmedKunde: string;
  let les: string; // bare faktura:les
  let alt: string; // alle tilgangene
  let altTilkobling: string;
  let nr = 0;

  const kall = async (m: string, sti: string, hvem: string, k?: unknown) => {
    const r = await app.request(sti, { method: m, headers: { authorization: hvem, "content-type": "application/json" }, body: k === undefined ? undefined : JSON.stringify(k) });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, data: (type.includes("json") ? await r.json() : await r.text()) as any };
  };
  const mcp = async (token: string, kropp: unknown, hoder: Record<string, string> = {}, sti = "/api/mcp") => {
    const r = await app.request(sti, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...hoder },
      body: typeof kropp === "string" ? kropp : JSON.stringify(kropp),
    });
    const tekst = await r.text();
    return { status: r.status, hoder: r.headers, data: tekst ? JSON.parse(tekst) : null };
  };
  const rpc = (token: string, method: string, params?: unknown) => mcp(token, { jsonrpc: "2.0", id: ++nr, method, ...(params === undefined ? {} : { params }) });
  // Verktøyet kalles; resultatet er structuredContent, eller teksten når det er en feil.
  const verktoy = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc(token, "tools/call", { name, arguments: args });
    expect(r.status).toBe(200);
    const res = r.data.result;
    if (res.isError) return { feil: res.content[0].text as string };
    expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
    return res.structuredContent as any;
  };
  const kobleTil = async (klient: string, tilganger: string[], organisasjoner = [org]) => {
    const verifikator = randomBytes(32).toString("base64url");
    const g = await kall("POST", "/api/ki-tilkoblinger/godkjenn", eier, {
      response_type: "code",
      client_id: klient,
      redirect_uri: CB,
      state: "s",
      code_challenge: createHash("sha256").update(verifikator).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${base()}/api/mcp`,
      organisasjoner,
      tilganger,
    });
    expect(g.status).toBe(200);
    const kode = new URL(g.data.adresse).searchParams.get("code")!;
    const t = await app.request("/api/offentlig/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: kode, code_verifier: verifikator, redirect_uri: CB, client_id: klient }).toString(),
    });
    expect(t.status).toBe(200);
    return ((await t.json()) as any).access_token as string;
  };

  beforeAll(async () => {
    c.prosjekt ??= "test";
    settLokalOppgavekjorer(async (o) => {
      ko.push(o);
    });
    org = (await kall("POST", "/api/organisasjoner", eier, { navn: "Eksempel AS", orgnr: "123456785" })).data.id;
    expect((await kall("PATCH", `/api/org/${org}`, eier, { kontonr: "86011117947", mva_registrert: true, standard_gebyr: 8, epost: "post@eksempel.no" })).status).toBe(200);
    kunde = (await kall("POST", `/api/org/${org}/kunder`, eier, { navn: "Kari Nordmann AS", orgnr: "974760673", epost: "faktura@kunde.no" })).data.id;
    produkt = (await kall("POST", `/api/org/${org}/produkter`, eier, { navn: "Konsulenttime", varenummer: "K-100", enhetspris: 1000, enhet: "time" })).data.id;
    // Én utstedt faktura på 3 750 kr, med 1 000 kr betalt.
    faktura = (
      await kall("POST", `/api/org/${org}/fakturaer`, eier, {
        kunde_id: kunde,
        linjer: [{ produkt_id: produkt, beskrivelse: "Konsulenttime", antall: 3, enhet: "time", enhetspris: 1000, mva_sats: 25 }],
      })
    ).data.id;
    expect((await kall("POST", `/api/org/${org}/fakturaer/${faktura}/utsted`, eier, { send_epost: false })).status).toBe(200);
    const idag = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date());
    expect((await kall("POST", `/api/org/${org}/fakturaer/${faktura}/betalinger`, eier, { belop: 1000, dato: idag })).status).toBe(200);
    // En annen organisasjon, med en kunde assistenten ikke skal se.
    fremmed = (await kall("POST", "/api/organisasjoner", annen, { navn: "Fremmed AS", orgnr: "987654325" })).data.id;
    fremmedKunde = (await kall("POST", `/api/org/${fremmed}/kunder`, annen, { navn: "Hemmelig Kunde AS" })).data.id;
    // Og en der eieren er regnskapsfører (for tilkoblingen med flere organisasjoner).
    org2 = (await kall("POST", "/api/organisasjoner", annen, { navn: "Bergen Eksempel AS", orgnr: "916000006" })).data.id;
    bergenKunde = (await kall("POST", `/api/org/${org2}/kunder`, annen, { navn: "Bergen Kunde AS" })).data.id;
    const inv = await kall("POST", `/api/org/${org2}/invitasjoner`, annen, { epost: "mcp-eier@server.test", rolle: "regnskap" });
    expect((await kall("POST", "/api/invitasjoner/aksepter", eier, { token: inv.data.lenke.split("/").pop() })).status).toBe(200);

    const reg = await kall("POST", "/api/offentlig/oauth/registrer", "", { client_name: "Testassistent", redirect_uris: [CB], token_endpoint_auth_method: "none" });
    expect(reg.status).toBe(201);
    klient = reg.data.client_id;
    les = await kobleTil(klient, ["faktura:les"]);
    alt = await kobleTil(klient, ["faktura:les", "faktura:utkast", "rapporter:les"]);
    const liste = (await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", eier)).data as any[];
    altTilkobling = liste.find((t) => t.tilganger.includes("faktura:utkast")).id;
  });

  // --- Protokollen ------------------------------------------------------------

  it("initialize: versjonen assistenten ba om, verktøyene og instruksjonene med organisasjonen", async () => {
    const r = await rpc(les, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(r.status).toBe(200);
    expect(r.hoder.get("cache-control")).toBe("no-store");
    expect(r.data).toMatchObject({
      jsonrpc: "2.0",
      id: nr,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "admin-konsoll", title: "Admin Konsoll" } },
    });
    expect(r.data.result.instructions).toContain("«Eksempel AS» (org.nr. 123456785)");
    expect(r.data.result.instructions).toContain("Ingenting sendes til kunder herfra");
    // En versjon vi ikke kjenner: den nyeste vi har.
    expect((await rpc(les, "initialize", { protocolVersion: "2099-01-01" })).data.result.protocolVersion).toBe(VERSJONER[0]);
  });

  it("varsler får 202 uten svar, og en liste får en liste med svarene", async () => {
    const v = await mcp(les, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(v.status).toBe(202);
    expect(v.data).toBeNull();
    const b = await mcp(les, [
      { jsonrpc: "2.0", id: "a", method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 7, method: "finnes/ikke" },
      { jsonrpc: "2.0", id: 8 },
      { jsonrpc: "2.0", id: 9, result: {} },
    ]);
    expect(b.status).toBe(200);
    expect(b.data).toEqual([
      { jsonrpc: "2.0", id: "a", result: {} },
      { jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found: finnes/ikke" } },
      { jsonrpc: "2.0", id: 8, error: { code: -32600, message: "Invalid Request" } },
    ]);
    expect((await mcp(les, [])).status).toBe(400);
  });

  it("avviser ugyldig JSON, ukjente protokollversjoner, GET og andre adresser", async () => {
    const p = await mcp(les, "{ikke json");
    expect(p.status).toBe(400);
    expect(p.data.error.code).toBe(-32700);
    expect((await mcp(les, { jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
    const g = await app.request("/api/mcp", { headers: { authorization: `Bearer ${les}` } });
    expect(g.status).toBe(405);
    expect(g.headers.get("allow")).toBe("POST");
    // Med / til slutt virker det også; andre adresser finnes ikke.
    expect((await mcp(les, { jsonrpc: "2.0", id: 1, method: "ping" }, {}, "/api/mcp/")).data.result).toEqual({});
    expect((await mcp(les, { jsonrpc: "2.0", id: 1, method: "ping" }, {}, "/api/mcp/annet")).status).toBe(404);
    // Ukjent verktøy er en protokollfeil; feil argumenter er en verktøyfeil assistenten kan rette.
    expect((await rpc(les, "tools/call", { name: "slett_alt" })).data.error.code).toBe(-32602);
    expect((await verktoy(les, "hent_faktura", { fakturanummer: "en" })).feil).toMatch(/^Ugyldige argumenter: fakturanummer/);
  });

  it("tools/list viser bare verktøyene tilgangene gir", async () => {
    const navn = async (t: string) => ((await rpc(t, "tools/list")).data.result.tools as any[]).map((v) => v.name);
    const lese = await navn(les);
    expect(lese).toContain("sok_fakturaer");
    expect(lese).not.toContain("lag_fakturautkast");
    expect(await navn(alt)).toEqual(VERKTOY.map((v) => v.navn));
    const verktoyene = (await rpc(alt, "tools/list")).data.result.tools as any[];
    const utkast = verktoyene.find((v) => v.name === "lag_fakturautkast");
    expect(utkast.inputSchema).toMatchObject({ type: "object", required: ["kunde_id", "linjer"] });
    expect(utkast.inputSchema.$schema).toBeUndefined();
    // Tilkoblingen gjelder én organisasjon: argumentet organisasjon trengs ikke.
    expect(utkast.inputSchema.properties.organisasjon).toBeUndefined();
    expect(utkast.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(verktoyene.find((v) => v.name === "sok_kunder").annotations.readOnlyHint).toBe(true);
  });

  // --- Leseverktøyene ---------------------------------------------------------

  it("organisasjonen, fakturaene og én faktura med lenke", async () => {
    expect(await verktoy(les, "list_organisasjoner")).toMatchObject({
      tilkoblingens_tilganger: ["faktura:les"],
      organisasjoner: [{ id: org, navn: "Eksempel AS", orgnr: "123456785", din_rolle: "eier", kan_lage_utkast: false, lenke: `${config.appUrl}/?org=${org}` }],
    });
    expect((await verktoy(alt, "list_organisasjoner")).organisasjoner).toEqual([expect.objectContaining({ id: org, kan_lage_utkast: true, mva_registrert: true })]);
    const s = await verktoy(les, "sok_fakturaer", { sok: "nordmann" });
    expect(s.totalt).toBe(1);
    expect(s.fakturaer[0]).toMatchObject({ id: faktura, fakturanummer: 1, status: "utstedt", kunde_navn: "Kari Nordmann AS", sum_inkl_mva: 3750, utestaende: 2750, forfalt: false });
    expect((await verktoy(les, "sok_fakturaer", { sok: "1" })).totalt).toBe(1);
    expect((await verktoy(les, "sok_fakturaer", { forfalt: true })).totalt).toBe(0);
    expect((await verktoy(les, "sok_fakturaer", { status: "utkast" })).totalt).toBe(0);
    // %- og _-tegn er vanlige tegn i søket.
    expect((await verktoy(les, "sok_fakturaer", { sok: "%" })).totalt).toBe(0);

    const f = await verktoy(les, "hent_faktura", { fakturanummer: 1 });
    expect(f).toMatchObject({ id: faktura, kunde_navn: "Kari Nordmann AS", sum_eks_mva: 3000, mva: 750, betalt_belop: 1000, utestaende: 2750 });
    expect(f.linjer).toEqual([expect.objectContaining({ beskrivelse: "Konsulenttime", antall: 3, enhetspris: 1000, belop_eks: 3000 })]);
    expect(f.betalinger).toEqual([expect.objectContaining({ type: "betaling", belop: 1000 })]);
    expect(f.lenke).toBe(`${config.appUrl}/fakturaer/${faktura}?org=${org}`);
    expect((await verktoy(les, "hent_faktura", {})).feil).toBe("Oppgi id eller fakturanummer");
    expect((await verktoy(les, "hent_faktura", { fakturanummer: 999 })).feil).toBe("Fant ikke fakturaen");
  });

  it("kundene, produktene og nøkkeltallene", async () => {
    expect((await verktoy(les, "sok_kunder", { sok: "974 760 673" })).kunder).toEqual([expect.objectContaining({ id: kunde, navn: "Kari Nordmann AS", kundenummer: 10001 })]);
    expect((await verktoy(les, "sok_kunder", { sok: "nordmann" })).totalt).toBe(1);
    const k = await verktoy(les, "hent_kunde", { kundenummer: 10001 });
    expect(k).toMatchObject({ id: kunde, antall_fakturaer: 1, antall_utkast: 0, utestaende: 2750, forfalt: 0, fakturert_i_aar: 3750 });
    expect(k.siste_fakturaer).toHaveLength(1);
    expect((await verktoy(les, "sok_produkter", { sok: "K-100" })).produkter).toEqual([expect.objectContaining({ navn: "Konsulenttime", enhetspris: 1000, enhet: "time" })]);

    // Organisasjonen kan oppgis også når tilkoblingen gjelder én.
    expect((await verktoy(les, "nokkeltall", { organisasjon: "123456785" })).utestaende).toBe(2750);
    const n = await verktoy(les, "nokkeltall");
    expect(n).toMatchObject({
      utestaende: 2750,
      antall_ubetalte: 1,
      forfalt: 0,
      antall_forfalte: 0,
      fakturert_maaned_eks_mva: 3000,
      fakturert_maaned_inkl_mva: 3750,
      fakturert_i_aar_inkl_mva: 3750,
      innbetalt_maaned: 1000,
      antall_utkast: 0,
      valuta: "NOK",
    });
  });

  it("rapportene: Faktura med lesetilgangen, de andre modulene bare med rapporter:les", async () => {
    const lese = (await verktoy(les, "list_rapporter")).rapporter as any[];
    expect(lese.map((r) => r.id)).toContain("faktura.reskontro");
    expect(lese.every((r) => r.modul === "faktura")).toBe(true);
    expect(((await verktoy(alt, "list_rapporter")).rapporter as any[]).some((r) => r.modul !== "faktura")).toBe(true);

    const r = await verktoy(les, "kjor_rapport", { id: "faktura.reskontro" });
    expect(r).toMatchObject({ id: "faktura.reskontro", antall_rader: 1, avkortet: false, sum: expect.objectContaining({ utestaende: 2750 }) });
    expect(r.rader[0]).toMatchObject({ navn: "Kari Nordmann AS", utestaende: 2750 });
    expect((await verktoy(les, "kjor_rapport", { id: "faktura.salg", aar: 2026, grense: 1 })).rader).toHaveLength(1);
    expect((await verktoy(les, "kjor_rapport", { id: "finnes.ikke" })).feil).toMatch(/^Fant ikke rapporten/);
    const lonn = (await verktoy(alt, "list_rapporter")).rapporter.find((x: any) => x.modul === "lonn");
    expect((await verktoy(les, "kjor_rapport", { id: lonn.id })).feil).toMatch(/rapporter:les/);
  });

  it("ser ikke andre organisasjoner", async () => {
    expect((await verktoy(alt, "hent_kunde", { id: fremmedKunde })).feil).toBe("Fant ikke kunden");
    expect((await verktoy(alt, "sok_kunder", { sok: "hemmelig" })).totalt).toBe(0);
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: fremmedKunde, linjer: [{ beskrivelse: "X", antall: 1, enhetspris: 1 }] })).feil).toMatch(/^Fant ikke kunden/);
  });

  // --- Utkastene --------------------------------------------------------------

  it("lager kunder og utkast med faktura:utkast, men sender ingenting", async () => {
    expect((await verktoy(les, "lag_kunde", { type: "firma", navn: "Ny Kunde AS" })).feil).toMatch(/^Tilkoblingen har ikke tilgang til å lage fakturautkast og kunder/);
    const ny = await verktoy(alt, "lag_kunde", { type: "person", navn: "Ola Nordmann", epost: "ola@example.com", postnr: "0150", poststed: "Oslo" });
    expect(ny).toMatchObject({ ny: true, kunde: { navn: "Ola Nordmann", type: "person", kundenummer: 10002 } });
    // Samme kunde en gang til: den som finnes, kommer tilbake.
    expect(await verktoy(alt, "lag_kunde", { type: "person", navn: "ola nordmann", epost: "OLA@example.com" })).toMatchObject({ ny: false, kunde: { id: ny.kunde.id } });
    expect(await verktoy(alt, "lag_kunde", { type: "firma", navn: "Annet navn", orgnr: "974760673" })).toMatchObject({ ny: false, kunde: { id: kunde } });
    expect((await verktoy(alt, "lag_kunde", { type: "firma", navn: "X", orgnr: "123" })).feil).toMatch(/^Ugyldige argumenter: orgnr: Org.nr. er ni sifre/);

    const forKo = ko.length;
    const u = await verktoy(alt, "lag_fakturautkast", {
      kunde_id: ny.kunde.id,
      linjer: [
        { beskrivelse: "Rådgivning", antall: 2, enhet: "timer", enhetspris: 1200 },
        { beskrivelse: "Bok", antall: 1, enhetspris: 400, mva_sats: 0, rabatt_prosent: 10 },
      ],
      fakturagebyr: true,
      kommentar: "Takk for oppdraget",
    });
    expect(u).toMatchObject({ status: "utkast", kunde: "Ola Nordmann", antall_linjer: 3 });
    // 2 × 1 200 + 25 % = 3 000, boken 360 uten mva, gebyret 8 + 25 % = 10.
    expect(u.sum_inkl_mva).toBe(3370);
    expect(u.lenke).toBe(`${config.appUrl}/fakturaer/${u.id}?org=${org}`);
    const iAppen = (await kall("GET", `/api/org/${org}/fakturaer/${u.id}`, eier)).data;
    expect(iAppen).toMatchObject({ status: "utkast", fakturanummer: null, sendt_at: null, kommentar: "Takk for oppdraget", notat: "Laget av KI-assistenten «Testassistent».", opprettet_av: expect.any(String) });
    expect(ko.length).toBe(forKo);
    expect((await verktoy(alt, "nokkeltall")).antall_utkast).toBe(1);
    expect((await verktoy(alt, "hent_kunde", { id: ny.kunde.id })).antall_utkast).toBe(1);
    expect((await verktoy(alt, "sok_fakturaer", { status: "utkast" })).fakturaer[0]).toMatchObject({ id: u.id, fakturanummer: null, sum_inkl_mva: 3370, utestaende: null });

    // Produktet fyller inn beskrivelsen, prisen, enheten og mva-satsen.
    const p = await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [{ produkt_id: produkt, antall: 2 }] });
    expect(p.sum_inkl_mva).toBe(2500);
    expect((await verktoy(alt, "hent_faktura", { id: p.id })).linjer).toEqual([
      expect.objectContaining({ beskrivelse: "Konsulenttime", antall: 2, enhet: "time", enhetspris: 1000, mva_sats: 25 }),
    ]);
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [{ produkt_id: kunde, antall: 1 }] })).feil).toBe("Fant ikke produktet på linje 1. Bruk sok_produkter.");
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [{ antall: 1, enhetspris: 5 }] })).feil).toBe("Linje 1 mangler beskrivelse");
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [{ beskrivelse: "X", antall: 1 }] })).feil).toBe("Linje 1 mangler enhetspris");
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [] })).feil).toMatch(/^Ugyldige argumenter: linjer/);
    expect((await verktoy(alt, "lag_fakturautkast", { kunde_id: kunde, linjer: [{ beskrivelse: "X", antall: 1, enhetspris: 1 }], fakturadato: "2026-02-01", forfallsdato: "2026-01-01" })).feil).toBe(
      "Forfallsdatoen kan ikke være før fakturadatoen",
    );

    // Revisjonsloggen viser assistenten.
    const logg = (await kall("GET", `/api/org/${org}/revisjonslogg`, eier)).data as any[];
    const fraAssistenten = logg.filter((r) => r.mcp_tilkobling === altTilkobling);
    expect(fraAssistenten.map((r) => r.tabell)).toEqual(expect.arrayContaining(["kunder", "fakturaer", "faktura_linjer"]));
    expect(fraAssistenten.every((r) => r.ki_navn === "Testassistent" && r.bruker_epost === "mcp-eier@server.test")).toBe(true);
    expect(logg.find((r) => r.tabell === "fakturaer" && r.rad_id === faktura && r.handling === "INSERT")?.mcp_tilkobling ?? null).toBeNull();
  });

  // --- Flere organisasjoner ---------------------------------------------------

  it("én tilkobling for flere organisasjoner: organisasjon i verktøyene, og eieren av den ene tar den ut", async () => {
    const flere = await kobleTil(klient, ["faktura:les", "faktura:utkast"], [org2, org]);
    const init = await rpc(flere, "initialize", { protocolVersion: "2025-06-18" });
    expect(init.data.result.instructions).toContain("Du er koblet til 2 organisasjoner: «Bergen Eksempel AS» (org.nr. 916000006), «Eksempel AS» (org.nr. 123456785).");
    expect(init.data.result.instructions).toContain("Kunder og utkast kan bare lages der kan_lage_utkast er true.");
    // Verktøyene som gjelder én organisasjon, krever organisasjon.
    const verktoyene = (await rpc(flere, "tools/list")).data.result.tools as any[];
    expect(verktoyene.find((v) => v.name === "sok_kunder").inputSchema.required).toEqual(["organisasjon"]);
    expect(verktoyene.find((v) => v.name === "lag_fakturautkast").inputSchema.required).toEqual(["kunde_id", "linjer", "organisasjon"]);
    expect(verktoyene.find((v) => v.name === "list_organisasjoner").inputSchema.properties).toEqual({});

    expect((await verktoy(flere, "list_organisasjoner")).organisasjoner).toEqual([
      expect.objectContaining({ id: org2, navn: "Bergen Eksempel AS", din_rolle: "regnskap", kan_lage_utkast: false }),
      expect.objectContaining({ id: org, navn: "Eksempel AS", din_rolle: "eier", kan_lage_utkast: true }),
    ]);
    // Uten organisasjon får assistenten vite hvilke det er.
    const uten = await verktoy(flere, "sok_kunder", { sok: "kari" });
    expect(uten.feil).toMatch(/^Tilkoblingen gjelder flere organisasjoner/);
    expect(uten.feil).toContain(`«Eksempel AS» (org.nr. 123456785), id ${org}`);
    // Id-en, org.nr. (med mellomrom) eller navnet.
    for (const organisasjon of [org, org.toUpperCase(), "123 456 785", "eksempel as"])
      expect((await verktoy(flere, "sok_kunder", { sok: "kari", organisasjon })).kunder).toEqual([expect.objectContaining({ id: kunde })]);
    expect((await verktoy(flere, "sok_kunder", { organisasjon: org2 })).kunder).toEqual([expect.objectContaining({ id: bergenKunde })]);
    expect((await verktoy(flere, "hent_kunde", { id: bergenKunde, organisasjon: org })).feil).toBe("Fant ikke kunden");
    // En organisasjon utenfor tilkoblingen.
    expect((await verktoy(flere, "sok_kunder", { organisasjon: fremmed })).feil).toMatch(/^Organisasjonen er ikke med i tilkoblingen/);
    expect((await verktoy(flere, "sok_kunder", { organisasjon: "987654325" })).feil).toMatch(/^Organisasjonen er ikke med i tilkoblingen/);
    // Kunder og utkast bare der rollen kan lage fakturaer.
    expect((await verktoy(flere, "lag_kunde", { type: "firma", navn: "Ny AS", organisasjon: org2 })).feil).toMatch(/^Rollen brukeren har i organisasjonen, kan ikke lage kunder/);
    expect((await verktoy(flere, "lag_fakturautkast", { kunde_id: bergenKunde, linjer: [{ beskrivelse: "X", antall: 1, enhetspris: 1 }], organisasjon: org2 })).feil).toMatch(/^Rollen/);

    // I appen ser brukeren begge, og eieren av den andre bare sin.
    const id = ((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", eier)).data as any[]).find((t) => t.organisasjoner.length === 2).id;
    expect((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", annen)).data).toEqual([
      expect.objectContaining({ id, egen: false, bruker_navn: "Mia Eier", organisasjoner: [{ id: org2, navn: "Bergen Eksempel AS" }] }),
    ]);
    // Hun tar organisasjonen sin ut: tilkoblingen virker videre i den andre, uten organisasjon.
    expect((await kall("POST", `/api/ki-tilkoblinger/tilkoblinger/${id}/trekk`, annen)).status).toBe(200);
    expect((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", annen)).data).toEqual([]);
    expect(((await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", eier)).data as any[]).find((t) => t.id === id).organisasjoner).toEqual([{ id: org, navn: "Eksempel AS" }]);
    expect((await verktoy(flere, "list_organisasjoner")).organisasjoner.map((x: any) => x.id)).toEqual([org]);
    expect((await verktoy(flere, "sok_kunder", { sok: "kari" })).totalt).toBe(1);
    expect((await verktoy(flere, "sok_kunder", { organisasjon: org2 })).feil).toMatch(/^Organisasjonen er ikke med i tilkoblingen/);
    expect((await rpc(flere, "tools/list")).data.result.tools.find((v: any) => v.name === "sok_kunder").inputSchema.properties.organisasjon).toBeUndefined();
    // Revisjonsloggen hennes viser assistenten, og hvem som la til og tok ut.
    const logg = ((await kall("GET", `/api/org/${org2}/revisjonslogg`, annen)).data as any[]).filter((r) => r.tabell === "oauth_tilkobling_organisasjoner");
    expect(logg.map((r) => [r.handling, r.ki_navn, r.bruker_epost, r.rad_id])).toEqual(
      expect.arrayContaining([
        ["INSERT", "Testassistent", "mcp-eier@server.test", id],
        ["UPDATE", "Testassistent", "mcp-annen@server.test", id],
      ]),
    );
    // Brukeren kobler fra: tokenet virker ikke lenger.
    expect((await kall("POST", `/api/ki-tilkoblinger/tilkoblinger/${id}/trekk`, eier)).status).toBe(200);
    expect((await rpc(flere, "ping")).status).toBe(401);
  });

  // --- Tilgangen endres -------------------------------------------------------

  it("en tilkobling som er koblet fra, eller en bruker som har mistet tilgangen, kommer ikke inn", async () => {
    const liste = (await kall("GET", "/api/ki-tilkoblinger/tilkoblinger", eier)).data as any[];
    const lesTilkobling = liste.find((t) => !t.tilganger.includes("faktura:utkast")).id;
    expect((await kall("POST", `/api/ki-tilkoblinger/tilkoblinger/${lesTilkobling}/trekk`, eier)).status).toBe(200);
    const r = await rpc(les, "ping");
    expect(r.status).toBe(401);
    expect(r.hoder.get("www-authenticate")).toContain('error="invalid_token"');
    // Faktura slått av for organisasjonen: verktøyene sier fra.
    const admin = "Bearer test:uid-mcp-admin:mcp-admin@server.test:mfa";
    const forrige = c.adminEposter;
    c.adminEposter = ["mcp-admin@server.test"];
    try {
      expect((await kall("PUT", `/api/admin/organisasjoner/${org}/funksjoner`, admin, { faktura: false })).status).toBe(200);
      expect((await verktoy(alt, "nokkeltall")).feil).toMatch(/ikke slått på/);
      expect((await kall("PUT", `/api/admin/organisasjoner/${org}/funksjoner`, admin, { faktura: true })).status).toBe(200);
      expect((await verktoy(alt, "nokkeltall")).utestaende).toBe(2750);
    } finally {
      c.adminEposter = forrige;
    }
  });
});
