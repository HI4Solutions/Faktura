// Den felles EHF-kontoen (ehfFelles.ts, ehfRuter.ts): plattformadministratoren legger inn nøkkelen til
// MedInnova AS' konto hos Recommand, organisasjonen velger kontoen og meldes inn som eget selskap,
// ID-sjekken følges opp, fakturaene sendes og tas imot med plattformens nøkkel (og bare selskapets
// egne dokumenter tas inn), bruken telles, og selskapet meldes ut av mottaket når organisasjonen går
// over til en egen konto.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { alle, en, somSystem } from "../src/db.js";
import { forlatEhfFelles, nyIdSjekkEhfFelles, planleggEhfFelles, registrerEhfFelles, sjekkEhfFelles } from "../src/ehfFelles.js";
import { hentEhfMottak } from "../src/ehfMottak.js";
import { ehfKobling } from "../src/ehfSending.js";
import { settKryptering } from "../src/kryptering.js";
import { settEhfOppslag } from "../src/peppol.js";
import { settRecommandFetch } from "../src/recommand.js";
import { lagring, settEpost, settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";
import { sendFaktura } from "../src/worker.js";

type Kall = { metode: string; sti: string; auth: string | null; kropp: any };
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const basic = (id: string, hemmelighet: string) => `Basic ${Buffer.from(`${id}:${hemmelighet}`).toString("base64")}`;

describe.skipIf(!process.env.DATABASE_URL)("den felles EHF-kontoen", () => {
  const app = lagApi();
  const admin = "Bearer test:uid-ehffelles-admin:ehffelles-admin@server.test:mfa";
  const eier = "Bearer test:uid-ehffelles:ehffelles@server.test:mfa";
  const annenEier = "Bearer test:uid-ehffelles-2:ehffelles-2@server.test:mfa";
  const orgnr = "923609016";
  const PLATTFORM = basic("felles_key", "felles-hemmelig-123");
  const EGEN = basic("egen_key", "egen-hemmelig-123");
  const linjer = [{ beskrivelse: "Konsulentbistand", antall: 2, enhet: "time", enhetspris: 500, mva_sats: 25 }];
  const ko: (Oppgave & { oppgave_id: string })[] = [];
  const kall: Kall[] = [];
  // Selskapene på den felles kontoen hos Recommand, innboksen der og dokumentene.
  const selskaper = new Map<string, any>();
  let godtarNokkelen = true;
  let innboks: any[] = [];
  let dokumenter: Record<string, any> = {};
  const egetSelskap = { id: "c_egen", name: "Felles Test AS", enterpriseNumber: orgnr, enterpriseNumberScheme: "0192", country: "NO", isVerified: true, isSmpRecipient: false };
  let org: string;
  let kunde: string;

  const api = async (m: string, sti: string, k?: unknown, hvem = eier) => {
    const r = await app.request(sti, { method: m, headers: { authorization: hvem, "content-type": "application/json" }, body: k === undefined ? undefined : JSON.stringify(k) });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, data: type.includes("json") ? ((await r.json()) as any) : null };
  };
  const send = async () => {
    const f = (await api("POST", `/api/org/${org}/fakturaer`, { kunde_id: kunde, deres_referanse: "Lise", linjer })).data;
    expect((await api("POST", `/api/org/${org}/fakturaer/${f.id}/utsted`, { send_epost: true })).status).toBe(200);
    await sendFaktura(ko.filter((x) => x.type === "send-faktura" && x.faktura_id === f.id).at(-1) as any);
    return f.id as string;
  };
  const sist = (type: string) => ko.filter((o) => o.type === type).at(-1) as any;
  const inn = (id: string, companyId: string) => ({
    id,
    teamId: "team_felles",
    companyId,
    direction: "incoming",
    senderId: "0192:974760673",
    receiverId: `0192:${orgnr}`,
    type: "invoice",
    readAt: null,
    createdAt: new Date().toISOString(),
  });

  beforeAll(async () => {
    const c = config as any;
    c.fakturaBucket = "test-fakturaer";
    c.filerBucket = "test-filer";
    c.recommandUrl = "https://recommand.test";
    if (!config.adminEposter.includes("ehffelles-admin@server.test")) config.adminEposter.push("ehffelles-admin@server.test");
    const filer = new Map<string, Uint8Array>();
    lagring.hent = async (b, sti) => filer.get(`${b}/${sti}`) ?? null;
    lagring.lagre = async (b, sti, data) => void filer.set(`${b}/${sti}`, data);
    settKryptering(async (t) => Buffer.from(`kryptert:${t}`), async (d) => d.toString().replace(/^kryptert:/, ""));
    settEpost({ async send() { return { id: `epost-${Math.random()}` }; } });
    settLokalOppgavekjorer(async (o) => void ko.push(o));
    settEhfOppslag(async (nr) => nr === "974760673");
    settRecommandFetch(async (url, init) => {
      const u = new URL(String(url));
      const sti = u.pathname + u.search;
      const metode = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      const kropp = init?.body ? JSON.parse(String(init.body)) : null;
      kall.push({ metode, sti, auth, kropp });
      if (auth === EGEN) {
        if (sti.startsWith("/api/v1/companies?")) return json(200, { success: true, companies: [egetSelskap] });
        if (metode === "PUT" && sti === "/api/v1/companies/c_egen") return json(200, { success: true, company: { ...egetSelskap, ...kropp } });
        throw new Error(`Uventet kall til den egne kontoen: ${metode} ${sti}`);
      }
      if (auth !== PLATTFORM || !godtarNokkelen) return json(401, { success: false, errors: { root: ["Unauthorized"] } });
      if (metode === "GET" && sti === "/api/v1/companies") return json(200, { success: true, companies: [...selskaper.values()] });
      if (metode === "GET" && sti.startsWith("/api/v1/companies?")) {
        const nr = u.searchParams.get("enterpriseNumber");
        return json(200, { success: true, companies: [...selskaper.values()].filter((s) => s.enterpriseNumber === nr) });
      }
      if (metode === "POST" && sti === "/api/v1/companies") {
        const id = `c_felles_${selskaper.size + 1}`;
        const s = { id, teamId: "team_felles", ...kropp, isVerified: false };
        selskaper.set(id, s);
        return json(200, { success: true, company: s, verificationUrl: `https://app.recommand.test/company-verification/${id}-1/verify`, verificationLogId: `${id}-1` });
      }
      let m = /^\/api\/v1\/companies\/([^/]+)\/verify$/.exec(sti);
      if (m && metode === "POST") return json(200, { success: true, verificationUrl: `https://app.recommand.test/company-verification/${m[1]}-2/verify` });
      m = /^\/api\/v1\/companies\/([^/]+)$/.exec(sti);
      if (m && !selskaper.has(m[1])) return json(404, { success: false, errors: { root: ["Company not found"] } });
      if (m && metode === "GET") return json(200, { success: true, company: selskaper.get(m[1]) });
      if (m && metode === "PUT") return json(200, { success: true, company: Object.assign(selskaper.get(m[1]), kropp) });
      m = /^\/api\/v1\/([^/]+)\/send$/.exec(sti);
      if (m && metode === "POST")
        return json(200, { success: true, sentOverPeppol: true, id: `doc_ut_${kall.length}`, deliveryStatus: "delivered", deliveries: [{ channel: "peppol", address: "0192:974760673", status: "delivered" }] });
      if (sti.startsWith("/api/v1/inbox?companyId=")) return json(200, { success: true, documents: innboks });
      m = /^\/api\/v1\/documents\/([^/]+)\/mark-as-read$/.exec(sti);
      if (m) return json(200, { success: true });
      m = /^\/api\/v1\/documents\/([^/]+)$/.exec(sti);
      if (m) return json(200, { success: true, document: dokumenter[m[1]] });
      m = /^\/api\/v1\/team_felles\/documents\/([^/]+)\/downloadPdf$/.exec(sti);
      if (m) return new Response("%PDF-1.4 fra Recommand", { status: 200, headers: { "content-type": "application/pdf" } });
      throw new Error(`Uventet kall til Recommand: ${metode} ${sti}`);
    });

    org = (await api("POST", "/api/organisasjoner", { navn: "Felles Test AS" })).data.id;
    expect((await api("PATCH", `/api/org/${org}`, { orgnr, kontonr: "86011117947", mva_registrert: true, epost: "post@fellestest.no" })).status).toBe(200);
    kunde = (await api("POST", `/api/org/${org}/kunder`, { navn: "Fjordline Logistikk AS", orgnr: "974760673", adresse: "Kaigata 5", postnr: "5003", poststed: "Bergen", epost: "faktura@fjordline.no" })).data.id;
  });
  afterAll(() => settEhfOppslag(undefined));

  it("plattformadministratoren legger inn nøkkelen; den sjekkes hos Recommand og vises aldri igjen", async () => {
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ tilkoblet: false, konto: null });
    expect((await api("POST", `/api/org/${org}/ehf/felles`, {})).data.error).toContain("ikke satt opp ennå");

    expect((await api("GET", "/api/admin/ehf-felles", undefined, eier)).status).toBe(403);
    expect((await api("PUT", "/api/admin/ehf-felles/nokkel", { nokkel_id: "felles_key", hemmelighet: "felles-hemmelig-123" }, eier)).status).toBe(403);
    expect((await api("PUT", "/api/admin/ehf-felles/nokkel", { nokkel_id: "feil_key", hemmelighet: "feil-hemmelig-123" }, admin)).data.error).toContain("Recommand godtok ikke nøkkelen");
    const r = await api("PUT", "/api/admin/ehf-felles/nokkel", { nokkel_id: "felles_key", hemmelighet: "felles-hemmelig-123" }, admin);
    expect(r.data).toEqual({ ok: true, selskaper: 0, meldes_inn: 0 });
    expect(kall.at(-1)).toMatchObject({ metode: "GET", sti: "/api/v1/companies", auth: PLATTFORM });

    const d = (await api("GET", "/api/admin/ehf-felles", undefined, admin)).data;
    expect(d).toMatchObject({ nokkel: { nokkel_id: "felles_key" }, kvote: 50, pris_over_kvote: 3, organisasjoner: [], bruk: [] });
    expect(JSON.stringify(d)).not.toContain("felles-hemmelig");

    expect((await api("PUT", "/api/admin/ehf-felles/pris", { kvote: -1, pris_over_kvote: 3 }, admin)).status).toBe(400);
    expect((await api("PUT", "/api/admin/ehf-felles/pris", { kvote: 40, pris_over_kvote: 2.5 }, admin)).data).toEqual({ ok: true });
    expect((await api("GET", "/api/admin/ehf-felles", undefined, admin)).data).toMatchObject({ kvote: 40, pris_over_kvote: 2.5 });
  });

  it("melder organisasjonen inn som eget selskap og gir lenken til ID-sjekken", async () => {
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ tilkoblet: false, felles_tilgjengelig: true });
    expect((await api("POST", `/api/org/${org}/ehf/felles`, {})).data.error).toContain("Legg inn adressen");
    expect((await api("PATCH", `/api/org/${org}`, { adresse: "Storgata 1", postnr: "0155", poststed: "Oslo" })).status).toBe(200);
    expect((await api("POST", `/api/org/${org}/ehf/felles`, { sender: false, mottak: false })).data.error).toContain("Velg å sende, ta imot eller begge deler");
    expect((await api("POST", `/api/org/${org}/ehf/felles`, {}, annenEier)).status).toBe(403);

    const r = await api("POST", `/api/org/${org}/ehf/felles`, {});
    expect(r.data).toMatchObject({ tilkoblet: true, konto: "felles", felles_status: "registrerer", sender: true, mottak: true, id_sjekk_url: null });
    expect(sist("ehf-felles-registrer")).toMatchObject({ org_id: org });

    await registrerEhfFelles(org);
    const ny = kall.find((k) => k.metode === "POST" && k.sti === "/api/v1/companies")!;
    expect(ny.auth).toBe(PLATTFORM);
    expect(ny.kropp).toEqual({
      name: "Felles Test AS",
      address: "Storgata 1",
      postalCode: "0155",
      city: "Oslo",
      country: "NO",
      enterpriseNumberScheme: "0192",
      enterpriseNumber: orgnr,
      vatNumber: `NO${orgnr}MVA`,
      email: "post@fellestest.no",
      phone: null,
      isSmpRecipient: true,
    });
    const s = (await api("GET", `/api/org/${org}/ehf`)).data;
    expect(s).toMatchObject({
      konto: "felles",
      felles_status: "id_sjekk",
      id_sjekk_url: "https://app.recommand.test/company-verification/c_felles_1-1/verify",
      verifisert: false,
      selskap: "Felles Test AS",
      orgnr,
      bruk: { ut: 0, inn: 0, kvote: 40 },
    });
    // Nøkkelen er plattformens: ingenting hemmelig på organisasjonen.
    const lagret = await somSystem((db) => en(db, "select konfig, hemmelighet_kryptert from faktura.integrasjoner where org_id = $1 and type = 'peppol'", [org]));
    expect([lagret!.konfig.selskap_id, lagret!.hemmelighet_kryptert]).toEqual(["c_felles_1", null]);

    // Kjøres innmeldingen på nytt, brukes selskapet som finnes, med en ny lenke.
    await registrerEhfFelles(org);
    expect(selskaper.size).toBe(1);
    expect((await api("GET", `/api/org/${org}/ehf`)).data.id_sjekk_url).toBe("https://app.recommand.test/company-verification/c_felles_1-2/verify");
  });

  it("sender på e-post til ID-sjekken er godkjent, og ser etter mens den venter", async () => {
    expect((await somSystem((db) => ehfKobling(db, org)))).toMatchObject({ felles: true, klar: false, selskapId: "c_felles_1" });
    const for_ = kall.length;
    await send();
    expect(kall.slice(for_).some((k) => k.sti.endsWith("/send"))).toBe(false);

    // Mens Innstillinger → EHF er åpen: workeren ser etter høyst én gang i minuttet.
    ko.length = 0;
    await somSystem((db) => db.query("update faktura.integrasjoner set konfig = konfig - 'felles_sjekket' where org_id = $1", [org]));
    await api("GET", `/api/org/${org}/ehf`);
    await api("GET", `/api/org/${org}/ehf`);
    expect(ko.filter((o) => o.type === "ehf-felles-sjekk" && o.org_id === org)).toHaveLength(1);
    await sjekkEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data.felles_status).toBe("id_sjekk");

    // Og hvert tiende minutt fra minuttjobben.
    await somSystem((db) => db.query("update faktura.integrasjoner set konfig = konfig - 'felles_sjekket' where org_id = $1", [org]));
    ko.length = 0;
    await planleggEhfFelles();
    expect(ko.filter((o) => o.type === "ehf-felles-sjekk" && o.org_id === org)).toHaveLength(1);

    // En ny lenke når den forrige er brukt.
    expect((await api("POST", `/api/org/${org}/ehf/felles/id-sjekk`)).data).toMatchObject({ felles_status: "registrerer", id_sjekk_url: null });
    await nyIdSjekkEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ felles_status: "id_sjekk", id_sjekk_url: expect.stringContaining("c_felles_1-2") });
  });

  it("er klar når ID-sjekken er godkjent: sender med plattformens nøkkel og teller", async () => {
    selskaper.get("c_felles_1").isVerified = true;
    ko.length = 0;
    await sjekkEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ felles_status: "klar", verifisert: true, id_sjekk_url: null, felles_feil: null });
    expect(sist("ehf-mottak-hent")).toMatchObject({ org_id: org });
    expect((await api("POST", `/api/org/${org}/ehf/felles/id-sjekk`)).status).toBe(409);

    const fakturaId = await send();
    const s = kall.filter((k) => k.sti === "/api/v1/c_felles_1/send").at(-1)!;
    expect(s.auth).toBe(PLATTFORM);
    const [sending] = await somSystem((db) => alle(db, "select status, dokument_id from faktura.ehf_sendinger where faktura_id = $1", [fakturaId]));
    expect(sending).toMatchObject({ status: "levert" });
    expect((await api("GET", `/api/org/${org}/ehf`)).data.bruk).toMatchObject({ ut: 1, inn: 0 });
  });

  it("tar bare inn dokumentene til organisasjonens eget selskap, og teller dem", async () => {
    innboks = [inn("doc_inn_1", "c_felles_1"), inn("doc_annen", "c_annet_selskap")];
    const selger = { name: "Kontorrekvisita AS", enterpriseNumber: "974760673" };
    dokumenter = {
      doc_inn_1: { ...innboks[0], xml: "<Invoice>1</Invoice>", parsed: { invoiceNumber: "2027-7", issueDate: "2027-01-02", seller: selger, totals: { payableAmount: "500.00" } } },
      doc_annen: { ...innboks[1], xml: "<Invoice>2</Invoice>", parsed: { invoiceNumber: "HEMMELIG", seller: selger, totals: { payableAmount: "1.00" } } },
    };
    const for_ = kall.length;
    expect(await hentEhfMottak(org)).toEqual({ hentet: 1, hoppet_over: 0 });
    const nye = kall.slice(for_);
    expect(nye.find((k) => k.sti.startsWith("/api/v1/inbox"))).toMatchObject({ sti: "/api/v1/inbox?companyId=c_felles_1", auth: PLATTFORM });
    expect(nye.some((k) => k.sti.includes("doc_annen"))).toBe(false);
    const rader = await somSystem((db) => alle(db, "select fakturanummer from faktura.innkommende_fakturaer where org_id = $1", [org]));
    expect(rader.map((r) => r.fakturanummer)).toEqual(["2027-7"]);
    expect((await api("GET", `/api/org/${org}/ehf`)).data.bruk).toMatchObject({ ut: 1, inn: 1 });

    // Plattformadministratoren ser organisasjonen og bruken denne måneden.
    const d = (await api("GET", "/api/admin/ehf-felles", undefined, admin)).data;
    expect(d.organisasjoner).toEqual([expect.objectContaining({ org_id: org, navn: "Felles Test AS", orgnr, status: "klar", sender: true, mottak: true })]);
    expect(d.bruk).toEqual([expect.objectContaining({ org_id: org, ut: 1, inn: 1, over_kvote: 0 })]);
  });

  it("lar ikke to organisasjoner bruke samme org.nr. på kontoen", async () => {
    const annen = (await api("POST", "/api/organisasjoner", { navn: "Samme Nummer AS" }, annenEier)).data.id;
    expect((await api("PATCH", `/api/org/${annen}`, { orgnr, adresse: "Torget 2", postnr: "0150", poststed: "Oslo" }, annenEier)).status).toBe(200);
    const r = await api("POST", `/api/org/${annen}/ehf/felles`, {}, annenEier);
    expect(r.status).toBe(409);
    expect(r.data.error).toContain("brukes allerede av en annen organisasjon");
  });

  it("melder feil med plattformens nøkkel til plattformadministratoren", async () => {
    godtarNokkelen = false;
    await somSystem((db) => db.query("update faktura.integrasjoner set konfig = konfig || '{\"felles_status\": \"id_sjekk\"}' where org_id = $1", [org]));
    await sjekkEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ felles_status: "feil", felles_feil: expect.stringContaining("ikke tilgjengelig akkurat nå") });
    expect((await api("GET", "/api/admin/ehf-felles", undefined, admin)).data.siste_feil).toContain("Recommand godtok ikke nøkkelen (401)");
    godtarNokkelen = true;
    // En ny nøkkel: organisasjonen meldes inn på nytt av seg selv, og selskapet som finnes, brukes.
    ko.length = 0;
    const r = await api("PUT", "/api/admin/ehf-felles/nokkel", { nokkel_id: "felles_key", hemmelighet: "felles-hemmelig-123" }, admin);
    expect(r.data).toEqual({ ok: true, selskaper: 1, meldes_inn: 1 });
    expect(ko.filter((o) => o.type === "ehf-felles-registrer")).toEqual([expect.objectContaining({ org_id: org })]);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ felles_status: "registrerer", felles_feil: null });
    expect((await api("GET", "/api/admin/ehf-felles", undefined, admin)).data.siste_feil).toBeNull();
    await registrerEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ felles_status: "klar", felles_feil: null });
    expect(selskaper.size).toBe(1);
  });

  it("melder selskapet ut av mottaket på den felles kontoen når organisasjonen bytter til en egen konto", async () => {
    ko.length = 0;
    const r = await api("PUT", `/api/org/${org}/ehf`, { nokkel_id: "egen_key", hemmelighet: "egen-hemmelig-123" });
    expect(r.data).toMatchObject({ konto: "egen", felles_status: null, nokkel_id: "egen_key", mottak: true, mottak_status: "venter" });
    expect(sist("ehf-felles-forlat")).toMatchObject({ org_id: org, selskap_id: "c_felles_1" });
    await forlatEhfFelles(sist("ehf-felles-forlat"));
    expect(kall.filter((k) => k.metode === "PUT").at(-1)).toEqual({ metode: "PUT", sti: "/api/v1/companies/c_felles_1", auth: PLATTFORM, kropp: { isSmpRecipient: false } });
    expect((await somSystem((db) => ehfKobling(db, org)))).toMatchObject({ felles: false, klar: true, selskapId: "c_egen" });

    // Tilbake til den felles kontoen: først mottaket av på den egne.
    expect((await api("POST", `/api/org/${org}/ehf/felles`, {})).data.error).toContain("Slå av «Ta imot EHF» først");
    expect((await api("PATCH", `/api/org/${org}/ehf`, { mottak: false })).status).toBe(200);
    await somSystem((db) => db.query("update faktura.integrasjoner set konfig = konfig || '{\"tar_imot\": false}' where org_id = $1", [org]));
    expect((await api("POST", `/api/org/${org}/ehf/felles`, { mottak: true })).data).toMatchObject({ konto: "felles", felles_status: "registrerer" });
    await registrerEhfFelles(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ konto: "felles", felles_status: "klar", selskap: "Felles Test AS" });
    expect(selskaper.get("c_felles_1").isSmpRecipient).toBe(true);

    // Kobler den fra, meldes selskapet ut av mottaket igjen.
    ko.length = 0;
    expect((await api("DELETE", `/api/org/${org}/ehf`)).status).toBe(204);
    expect(sist("ehf-felles-forlat")).toMatchObject({ org_id: org, selskap_id: "c_felles_1" });
  });
});
