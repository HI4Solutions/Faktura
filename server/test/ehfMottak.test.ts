// Mottak av EHF (ehfMottak.ts, innkommendeRuter.ts): valget mellom å sende, ta imot eller begge
// deler, innmeldingen hos Recommand, hentingen fra innboksen der (PDF-en leverandøren la ved, den
// Recommand lager, eller en appen lager selv), e-posten til dem som har tilgang til fakturaene, og
// fanen Innkommende i appen.
import { describe, expect, it, beforeAll } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { alle, en, somSystem } from "../src/db.js";
import { ehfKobling } from "../src/ehfSending.js";
import { endreEhfMottak, hentEhfMottak, leverandorOrgnr, omtale, planleggEhfMottak, tolkInnkommende } from "../src/ehfMottak.js";
import { lagInnkommendePdf } from "../src/innkommendePdf.js";
import { settKryptering } from "../src/kryptering.js";
import { settRecommandFetch } from "../src/recommand.js";
import { lagring, settEpost, settLokalOppgavekjorer, type EpostMelding, type Oppgave } from "../src/tjenester.js";

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const pdf = (tekst: string) => new Response(`%PDF-1.4 ${tekst}`, { status: 200, headers: { "content-type": "application/pdf" } });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const dag = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const norsk = (iso: string) => iso.split("-").reverse().join(".");
const forfalt = dag(-3);
const omEnMaaned = dag(30);

describe("tolkingen av det Recommand sender", () => {
  it("finner leverandørens organisasjonsnummer", () => {
    expect(leverandorOrgnr("0192:974760673", null)).toBe("974760673");
    expect(leverandorOrgnr("9908:abc", { vatNumber: "NO974760673MVA" })).toBe("974760673");
    expect(leverandorOrgnr("9908:abc", { enterpriseNumber: "974 760 673" })).toBe("974760673");
    expect(leverandorOrgnr("0208:0123456789", { enterpriseNumber: "0123456789" })).toBeNull();
  });

  it("leser fakturaen og kreditnotaen", () => {
    const f = tolkInnkommende({
      id: "d1",
      teamId: "t",
      companyId: "c",
      direction: "incoming",
      senderId: "0192:974760673",
      receiverId: "0192:927300001",
      type: "invoice",
      readAt: null,
      createdAt: "2026-12-20T10:00:00Z",
      xml: "<Invoice/>",
      parsed: {
        invoiceNumber: "2027-118",
        issueDate: "2026-12-20",
        dueDate: "2027-01-03",
        currency: "NOK",
        note: "Takk for handelen",
        seller: { name: "Kontorrekvisita AS" },
        paymentMeans: [{ reference: "0012345678903", iban: "8601 11 17947", financialInstitutionBranch: "DNBANOKK" }],
        lines: [{ name: "Printerpapir", description: "A4", quantity: "10.00", unitCode: "C62", netPriceAmount: "100.00", netAmount: "1000.00", vat: { percentage: "25.00" } }],
        totals: { taxInclusiveAmount: "1250.00", payableAmount: "1250.00" },
        vat: { totalVatAmount: "250.00" },
      },
    });
    expect(f).toMatchObject({
      type: "faktura",
      leverandor: "Kontorrekvisita AS",
      leverandor_orgnr: "974760673",
      fakturanummer: "2027-118",
      forfallsdato: "2027-01-03",
      belop: 1250,
      mva: 250,
      kid: "0012345678903",
      kontonr: "86011117947",
      bic: "DNBANOKK",
      merknad: "Takk for handelen",
    });
    expect(f.linjer).toEqual([{ beskrivelse: "Printerpapir – A4", antall: 10, enhet: "C62", pris: 100, belop: 1000, mva_sats: 25 }]);
    expect(omtale({ ...f, belop: "1250.00" })).toBe("Faktura 2027-118 fra Kontorrekvisita AS: 1 250,00 kr, forfall 03.01.2027");

    const k = tolkInnkommende({
      id: "d2",
      teamId: "t",
      companyId: "c",
      direction: "incoming",
      senderId: "0192:974760673",
      receiverId: "0192:927300001",
      type: "creditNote",
      readAt: null,
      createdAt: "2026-12-21T10:00:00Z",
      xml: null,
      parsed: { creditNoteNumber: "K-7", invoiceReferences: [{ id: "2027-118" }], seller: { name: "Kontorrekvisita AS" }, totals: { taxInclusiveAmount: "250.00" } },
    });
    expect(k).toMatchObject({ type: "kreditnota", fakturanummer: "K-7", krediterer: "2027-118", belop: 250, kid: null, kontonr: null });

    // Med koblingene: det som er kreditert av fakturaen, og fakturaene kreditnotaen krediterer.
    expect(omtale({ ...f, belop: "1250.00", kreditert: "250.00" })).toBe("Faktura 2027-118 fra Kontorrekvisita AS: 1 250,00 kr, forfall 03.01.2027, kreditert 250,00 kr");
    expect(omtale({ ...f, belop: "1250.00", kreditert: "1250.00" })).toBe("Faktura 2027-118 fra Kontorrekvisita AS: 1 250,00 kr, kreditert i sin helhet");
    expect(omtale({ ...k, koblet_til: ["2027-118", "2027-119"] })).toBe("Kreditnota K-7 fra Kontorrekvisita AS: 250,00 kr, krediterer faktura 2027-118, 2027-119");
    expect(omtale({ ...k, koblet_til: [] })).toBe("Kreditnota K-7 fra Kontorrekvisita AS: 250,00 kr, ikke koblet til en faktura");
  });

  it("lager en PDF når ingen annen finnes, også over flere sider", async () => {
    const linjer = Array.from({ length: 80 }, (_, i) => ({ beskrivelse: `Linje ${i + 1} med en ganske lang beskrivelse som må brytes over flere linjer i tabellen`, antall: 1, pris: 10, belop: 10, mva_sats: 25 }));
    const data = await lagInnkommendePdf({
      type: "faktura",
      leverandor: "Strøm & Nett AS",
      leverandor_orgnr: "974760673",
      fakturanummer: "S-1",
      fakturadato: "2026-12-20",
      forfallsdato: "2027-01-10",
      valuta: "NOK",
      belop: 1000,
      mva: 200,
      kid: "123",
      kontonr: "86011117947",
      referanse: "Eva",
      bestillingsnummer: null,
      merknad: "Betal innen fristen 🙂",
      krediterer: null,
      linjer,
      mottaker: "EHF Mottak AS",
    });
    expect(Buffer.from(data.subarray(0, 5)).toString()).toBe("%PDF-");
    const { PDFDocument } = await import("pdf-lib");
    expect((await PDFDocument.load(data)).getPageCount()).toBeGreaterThan(1);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("EHF-mottak via Recommand", () => {
  const app = lagApi();
  const eier = "Bearer test:uid-ehfmottak:ehfmottak@server.test:mfa";
  const leser = "Bearer test:uid-ehfmottak-les:ehfmottak-les@server.test:mfa";
  const orgnr = "927300001";
  const ko: (Oppgave & { oppgave_id: string })[] = [];
  const sendt: EpostMelding[] = [];
  const kall: { metode: string; sti: string; kropp: any }[] = [];
  const filer = new Map<string, Uint8Array>();
  const selskap = { id: "c_mottak", name: "EHF Mottak AS", enterpriseNumber: orgnr, enterpriseNumberScheme: "0192", country: "NO", isVerified: true, isSmpRecipient: false };
  // Innboksen hos Recommand, dokumentene med innholdet, og PDF-ene Recommand gir (null: 422).
  let innboks: any[] = [];
  let dokumenter: Record<string, any> = {};
  let pdfer: Record<string, string | null> = {};
  let svarSelskap: () => Response = () => json(200, { success: true, company: selskap });
  let svarInnboks: () => Response = () => json(200, { success: true, documents: innboks });
  let org: string;

  const api = async (m: string, sti: string, k?: unknown, hvem = eier) => {
    const r = await app.request(sti, { method: m, headers: { authorization: hvem, "content-type": "application/json" }, body: k === undefined ? undefined : JSON.stringify(k) });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, data: type.includes("json") ? ((await r.json()) as any) : null };
  };
  const inn = (id: string, type: string, createdAt = new Date().toISOString()) => ({
    id,
    teamId: "team_1",
    companyId: "c_mottak",
    direction: "incoming",
    senderId: "0192:974760673",
    receiverId: `0192:${orgnr}`,
    type,
    readAt: null,
    createdAt,
  });
  const rader = () => somSystem((db) => alle(db, "select * from faktura.innkommende_fakturaer where org_id = $1 order by fakturanummer", [org]));

  beforeAll(async () => {
    const c = config as any;
    c.fakturaBucket = "test-fakturaer";
    c.filerBucket = "test-filer";
    c.recommandUrl = "https://recommand.test";
    lagring.hent = async (b, sti) => filer.get(`${b}/${sti}`) ?? null;
    lagring.lagre = async (b, sti, data) => {
      if (filer.has(`${b}/${sti}`)) throw Object.assign(new Error("finnes"), { code: 412 });
      filer.set(`${b}/${sti}`, data);
    };
    lagring.signertUrl = async (b, sti, _m, _f, valg) => `https://lagring.test/${b}/${sti}#${valg?.disposisjon ?? ""}`;
    settKryptering(async (t) => Buffer.from(`kryptert:${t}`), async (d) => d.toString().replace(/^kryptert:/, ""));
    settEpost({ async send(m) { sendt.push(m); return { id: `epost-${sendt.length}` }; } });
    settLokalOppgavekjorer(async (o) => void ko.push(o));
    settRecommandFetch(async (url, init) => {
      const u = new URL(String(url));
      const sti = u.pathname + u.search;
      const metode = init?.method ?? "GET";
      kall.push({ metode, sti, kropp: init?.body ? JSON.parse(String(init.body)) : null });
      if (sti.startsWith("/api/v1/companies?")) return json(200, { success: true, companies: [selskap] });
      if (metode === "PUT" && sti === "/api/v1/companies/c_mottak") return svarSelskap();
      if (sti === "/api/v1/inbox?companyId=c_mottak") return svarInnboks();
      let m = /^\/api\/v1\/documents\/([^/]+)\/mark-as-read$/.exec(sti);
      if (m) return json(200, { success: true });
      m = /^\/api\/v1\/documents\/([^/]+)$/.exec(sti);
      if (m) return dokumenter[m[1]] ? json(200, { success: true, document: dokumenter[m[1]] }) : json(500, { success: false, errors: { root: ["Feil"] } });
      m = /^\/api\/v1\/team_1\/documents\/([^/]+)\/downloadPdf$/.exec(sti);
      if (m) return pdfer[m[1]] ? pdf(pdfer[m[1]]!) : json(422, { success: false, errors: { root: ["No PDF"] } });
      throw new Error(`Uventet kall til Recommand: ${metode} ${sti}`);
    });

    org = (await api("POST", "/api/organisasjoner", { navn: "EHF Mottak AS" })).data.id;
    expect((await api("PATCH", `/api/org/${org}`, { orgnr, kontonr: "86011117947" })).status).toBe(200);
    const inv = await api("POST", `/api/org/${org}/invitasjoner`, { epost: "ehfmottak-les@server.test", rolle: "les" });
    expect((await api("POST", "/api/invitasjoner/aksepter", { token: inv.data.lenke.split("/").pop() }, leser)).status).toBe(200);
    expect((await api("PUT", `/api/org/${org}/ehf`, { nokkel_id: "key_mottak", hemmelighet: "hemmelig-mottak-123" })).status).toBe(200);
  });

  it("sender og tar ikke imot, til mottak slås på", async () => {
    const r = await api("GET", `/api/org/${org}/ehf`);
    expect(r.data).toMatchObject({ tilkoblet: true, sender: true, mottak: false, mottak_status: null });
    expect((await api("GET", `/api/org/${org}/innkommende`)).data).toMatchObject({ fakturaer: [], nye: 0, ubetalte: 0, mottak: { tilkoblet: true, paa: false } });
    expect((await api("POST", `/api/org/${org}/innkommende/hent`)).data.error).toContain("Mottak av EHF er ikke slått på");
    await planleggEhfMottak();
    expect(ko.some((o) => o.type === "ehf-mottak-hent" && o.org_id === org)).toBe(false);
  });

  it("velger å sende, ta imot eller begge deler, og melder mottaket inn hos Recommand", async () => {
    expect((await api("PATCH", `/api/org/${org}/ehf`, { sender: false, mottak: false })).data.error).toContain("Velg å sende, ta imot eller begge deler");
    expect((await api("PATCH", `/api/org/${org}/ehf`, { mottak: true }, leser)).status).toBe(403);

    // Nøkkelen uten lov til å endre selskapet: feilen vises, og det kan prøves igjen.
    svarSelskap = () => json(403, { success: false, errors: { root: ["Missing permission exchange.companies.write"] } });
    const r = await api("PATCH", `/api/org/${org}/ehf`, { sender: false, mottak: true });
    expect(r.data).toMatchObject({ sender: false, mottak: true, mottak_status: "venter" });
    expect(ko.at(-1)).toMatchObject({ type: "ehf-mottak-endre", org_id: org });
    await endreEhfMottak(org);
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ mottak_status: "feil", mottak_feil: expect.stringContaining("exchange.companies.write") });

    svarSelskap = () => json(200, { success: true, company: { ...selskap, isSmpRecipient: true } });
    expect((await api("POST", `/api/org/${org}/ehf/mottak`)).data.mottak_status).toBe("venter");
    await endreEhfMottak(org);
    expect(kall.filter((k) => k.metode === "PUT").at(-1)).toEqual({ metode: "PUT", sti: "/api/v1/companies/c_mottak", kropp: { isSmpRecipient: true } });
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ sender: false, mottak: true, tar_imot: true, mottak_status: "aktiv", mottak_feil: null });
    expect(ko.at(-1)).toMatchObject({ type: "ehf-mottak-hent", org_id: org });

    // Bare mottak: fakturaene sendes på e-post, ikke som EHF.
    const k = await somSystem((db) => ehfKobling(db, org));
    expect([k?.sender, k?.mottak]).toEqual([false, true]);
    // Bytte av nøkkel tar ikke valgene med seg, og mottaket meldes inn med den nye.
    expect((await api("PUT", `/api/org/${org}/ehf`, { nokkel_id: "key_mottak", hemmelighet: "hemmelig-mottak-123" })).data).toMatchObject({ sender: false, mottak: true, mottak_status: "venter" });
    expect(ko.at(-1)).toMatchObject({ type: "ehf-mottak-endre", org_id: org });
    await endreEhfMottak(org);
    expect((await api("PATCH", `/api/org/${org}/ehf`, { sender: true })).data).toMatchObject({ sender: true, mottak: true, mottak_status: "aktiv" });
  });

  it("henter fakturaene med PDF-en, merker dem som lest og sender én e-post", async () => {
    const vedlagtPdf = b64("%PDF-1.4 vedlagt av leverandøren");
    innboks = [inn("doc_gammel", "invoice", "2026-01-05T10:00:00Z"), inn("doc_1", "invoice"), inn("doc_2", "creditNote"), inn("doc_3", "invoice"), inn("doc_svar", "invoiceResponse")];
    const selger = { name: "Kontorrekvisita AS", enterpriseNumber: "974760673" };
    dokumenter = {
      doc_gammel: { ...innboks[0], xml: "<Invoice>0</Invoice>", parsed: { invoiceNumber: "2026-001", issueDate: "2026-01-05", seller: selger, totals: { payableAmount: "100.00" }, attachments: [{ mimeCode: "application/pdf", filename: "f.pdf", embeddedDocument: vedlagtPdf }] } },
      doc_1: {
        ...innboks[1],
        xml: "<Invoice>1</Invoice>",
        parsed: {
          invoiceNumber: "2027-118",
          issueDate: "2026-12-20",
          dueDate: forfalt,
          seller: selger,
          paymentMeans: [{ reference: "0012345678903", iban: "86011117947" }],
          lines: [{ name: "Printerpapir", quantity: "10", netPriceAmount: "100", netAmount: "1000", vat: { percentage: "25" } }],
          totals: { payableAmount: "1250.00" },
          vat: { totalVatAmount: "250.00" },
          attachments: [
            { mimeCode: "application/pdf", filename: "Faktura 2027-118.pdf", embeddedDocument: vedlagtPdf },
            { mimeCode: "image/png", filename: "timeliste.png", embeddedDocument: b64("png") },
          ],
        },
      },
      doc_2: { ...innboks[2], xml: "<CreditNote/>", parsed: { creditNoteNumber: "2027-K1", issueDate: "2026-12-21", seller: selger, invoiceReferences: [{ id: "2027-118" }], totals: { payableAmount: "250.00" } } },
      doc_3: { ...innboks[3], xml: "<Invoice>3</Invoice>", parsed: { invoiceNumber: "2027-200", issueDate: "2026-12-22", dueDate: omEnMaaned, seller: { name: "Strøm & Nett AS" }, totals: { payableAmount: "990.50" } } },
    };
    pdfer = { doc_2: "laget av Recommand", doc_3: null };
    sendt.length = 0;
    const for_ = kall.length;

    expect(await hentEhfMottak(org)).toEqual({ hentet: 4, hoppet_over: 1 });
    const r = await rader();
    expect(r.map((x) => [x.fakturanummer, x.type, x.pdf_kilde, x.varslet])).toEqual([
      ["2026-001", "faktura", "vedlagt", true],
      ["2027-118", "faktura", "vedlagt", true],
      ["2027-200", "faktura", "laget", true],
      ["2027-K1", "kreditnota", "recommand", true],
    ]);
    const f1 = r.find((x) => x.fakturanummer === "2027-118")!;
    expect([f1.leverandor, f1.leverandor_orgnr, Number(f1.belop), f1.kid, f1.kontonr]).toEqual(["Kontorrekvisita AS", "974760673", 1250, "0012345678903", "86011117947"]);
    expect(f1.vedlegg).toEqual([{ navn: "timeliste.png", type: "image/png", storrelse: 3, sti: expect.stringMatching(/innkommende-doc_1-vedlegg-2-timeliste\.png$/) }]);
    for (const x of r) expect(Buffer.from(filer.get(`test-fakturaer/${x.pdf_sti}`)!.subarray(0, 5)).toString()).toBe("%PDF-");
    expect(new TextDecoder().decode(filer.get(`test-fakturaer/${f1.xml_sti}`))).toBe("<Invoice>1</Invoice>");
    // Alle er merket som lest hos Recommand, også svaret som ikke er en faktura.
    expect(kall.slice(for_).filter((k) => k.sti.endsWith("/mark-as-read")).map((k) => k.sti.split("/")[4])).toEqual(["doc_gammel", "doc_1", "doc_2", "doc_3", "doc_svar"]);

    // Én e-post til eieren om de tre nye (ikke den som lå der før mottak ble slått på), ingen til den som bare leser.
    expect(sendt.map((m) => [m.til, m.emne])).toEqual([[["ehfmottak@server.test"], "3 nye EHF-fakturaer til EHF Mottak AS"]]);
    // Kreditnotaen er koblet til fakturaen den krediterer, og det står i e-posten.
    expect(sendt[0].tekst).toContain(`- Faktura 2027-118 fra Kontorrekvisita AS: 1 250,00 kr, forfall ${norsk(forfalt)}, kreditert 250,00 kr\n`);
    expect(sendt[0].tekst).toContain("- Kreditnota 2027-K1 fra Kontorrekvisita AS: 250,00 kr, krediterer faktura 2027-118\n");
    expect(sendt[0].tekst).toContain(`- Faktura 2027-200 fra Strøm & Nett AS: 990,50 kr, forfall ${norsk(omEnMaaned)}\n`);
    expect(sendt[0].tekst).toContain(`${config.appUrl}/innkommende?org=${org}`);
    expect(sendt[0].tekst).not.toContain("2026-001");

    // Kom merkingen ikke fram, kommer de igjen: ingen nye rader og ingen ny e-post.
    expect(await hentEhfMottak(org)).toEqual({ hentet: 0, hoppet_over: 1 });
    expect((await rader()).length).toBe(4);
    expect(sendt.length).toBe(1);
  });

  it("hopper over et dokument som ikke kan hentes, og prøver det igjen neste gang", async () => {
    innboks = [inn("doc_feil", "invoice")];
    const for_ = kall.length;
    expect(await hentEhfMottak(org)).toEqual({ hentet: 0, hoppet_over: 0 });
    expect(kall.slice(for_).some((k) => k.sti.includes("doc_feil/mark-as-read"))).toBe(false);
    expect((await api("GET", `/api/org/${org}/innkommende`)).data.mottak.feil).toContain("doc_feil");
    // En nøkkel uten lov til å lese dokumentene.
    svarInnboks = () => json(403, { success: false, errors: { root: ["Forbidden"] } });
    expect(await hentEhfMottak(org)).toEqual({ hentet: 0, hoppet_over: 0 });
    expect((await api("GET", `/api/org/${org}/innkommende`)).data.mottak.feil).toContain("exchange.documents.read");
    svarInnboks = () => json(200, { success: true, documents: (innboks = []) });
    await hentEhfMottak(org);
    expect((await api("GET", `/api/org/${org}/innkommende`)).data.mottak.feil).toBeNull();
  });

  it("viser dem under Innkommende, med PDF-en, filene og betalingen", async () => {
    const l = (await api("GET", `/api/org/${org}/innkommende`, undefined, leser)).data;
    expect([l.fakturaer.length, l.nye, l.ubetalte, l.forfalte, l.kan_betale]).toEqual([4, 4, 3, 1, false]);
    expect(l.mottak).toMatchObject({ tilkoblet: true, paa: true, hentet: expect.any(String) });
    expect((await api("GET", `/api/org/${org}/innkommende/antall`)).data).toEqual({ alle: 4, nye: 4, ubetalte: 3, forfalte: 1, mottak: true });

    const id = l.fakturaer.find((x: any) => x.fakturanummer === "2027-118").id;
    const d = (await api("GET", `/api/org/${org}/innkommende/${id}`, undefined, leser)).data;
    expect(d).toMatchObject({ leverandor: "Kontorrekvisita AS", ny: true, har_pdf: true, har_xml: true, vedlegg: [{ n: 0, navn: "timeliste.png", lagret: true }] });
    expect(d.linjer).toEqual([{ beskrivelse: "Printerpapir", antall: 10, enhet: null, pris: 100, belop: 1000, mva_sats: 25 }]);
    expect(JSON.stringify(d)).not.toContain("innkommende-doc_1");
    const p = (await api("GET", `/api/org/${org}/innkommende/${id}/pdf`, undefined, leser)).data;
    expect(p.url).toContain("inline; filename=\"Faktura 2027-118 fra Kontorrekvisita AS.pdf\"");
    expect((await api("GET", `/api/org/${org}/innkommende/${id}/xml`)).data.url).toContain("attachment;");
    expect((await api("GET", `/api/org/${org}/innkommende/${id}/vedlegg/0`)).data.navn).toBe("timeliste.png");
    expect((await api("GET", `/api/org/${org}/innkommende/${id}/vedlegg/5`)).status).toBe(404);

    // Åpnet: ikke ny lenger.
    expect((await api("POST", `/api/org/${org}/innkommende/${id}/sett`, undefined, leser)).status).toBe(204);
    expect((await api("GET", `/api/org/${org}/innkommende/antall`)).data.nye).toBe(3);

    // Betalt: ikke den som bare leser, og ikke kreditnotaen.
    expect((await api("POST", `/api/org/${org}/innkommende/${id}/betalt`, { dato: dag(-1) }, leser)).status).toBe(403);
    const kreditnota = l.fakturaer.find((x: any) => x.type === "kreditnota").id;
    expect((await api("POST", `/api/org/${org}/innkommende/${kreditnota}/betalt`, { dato: dag(-1) })).status).toBe(400);
    expect((await api("POST", `/api/org/${org}/innkommende/${id}/betalt`, { dato: dag(-1) })).data).toEqual({ betalt: dag(-1) });
    expect((await api("GET", `/api/org/${org}/innkommende/antall`)).data).toEqual({ alle: 4, nye: 3, ubetalte: 2, forfalte: 0, mottak: true });
    expect((await api("POST", `/api/org/${org}/innkommende/${id}/betalt`, { dato: null })).data).toEqual({ betalt: null });
    expect((await api("GET", `/api/org/${org}/innkommende/antall`)).data.ubetalte).toBe(3);

    // En annen organisasjon ser dem ikke.
    const fremmed = "Bearer test:uid-ehfmottak-x:ehfmottak-x@server.test:mfa";
    expect((await api("GET", `/api/org/${org}/innkommende`, undefined, fremmed)).status).toBe(403);
    expect((await api("GET", `/api/org/${org}/innkommende/${id}/pdf`, undefined, fremmed)).status).toBe(404);
  });

  it("kobler kreditnotaene til fakturaene de krediterer, og lar dem som kan registrere betalinger, rette koblingen", async () => {
    const liste = async () => (await api("GET", `/api/org/${org}/innkommende`)).data;
    const detalj = async (id: string, hvem = eier) => (await api("GET", `/api/org/${org}/innkommende/${id}`, undefined, hvem)).data;
    const nr = (l: any, n: string) => l.fakturaer.find((x: any) => x.fakturanummer === n);
    const antall = async () => (await api("GET", `/api/org/${org}/innkommende/antall`)).data;
    let l = await liste();
    const [f1, k1, f3, gammel] = ["2027-118", "2027-K1", "2027-200", "2026-001"].map((n) => nr(l, n));
    // Kreditnotaen som kom sammen med fakturaen, er koblet av seg selv: 250 av 1 250 kr er kreditert.
    expect([f1, k1, f3].map((x) => Number(x.kreditert))).toEqual([250, 250, 0]);
    let d = await detalj(f1.id, leser);
    expect(Number(d.kreditert)).toBe(250);
    expect(d.krediteringer).toEqual([expect.objectContaining({ id: k1.id, type: "kreditnota", fakturanummer: "2027-K1", belop: 250, automatisk: true, av: null })]);
    expect(d).not.toHaveProperty("kobling_endret");
    const dk = await detalj(k1.id, leser);
    expect(dk.krediteringer).toEqual([expect.objectContaining({ id: f1.id, type: "faktura", fakturanummer: "2027-118", dokument_belop: 1250, belop: 250 })]);
    // Hele kreditnotaen er koblet: ingenting mer å koble den til.
    expect(dk.kandidater).toEqual([]);

    // En kreditnota til for resten: fakturaen er kreditert i sin helhet og ikke ubetalt lenger.
    const selger = { name: "Kontorrekvisita AS", enterpriseNumber: "974760673" };
    svarInnboks = () => json(200, { success: true, documents: innboks });
    innboks = [inn("doc_4", "creditNote")];
    dokumenter = { ...dokumenter, doc_4: { ...innboks[0], xml: "<CreditNote>4</CreditNote>", parsed: { creditNoteNumber: "2027-K2", issueDate: dag(0), seller: selger, invoiceReferences: [{ id: "2027-118" }], totals: { payableAmount: "1000.00" } } } };
    pdfer = { doc_4: "kreditnota 2" };
    sendt.length = 0;
    expect(await hentEhfMottak(org)).toEqual({ hentet: 1, hoppet_over: 0 });
    expect(sendt.map((m) => m.emne)).toEqual(["Ny EHF-kreditnota fra Kontorrekvisita AS"]);
    expect(sendt[0].tekst).toContain("- Kreditnota 2027-K2 fra Kontorrekvisita AS: 1 000,00 kr, krediterer faktura 2027-118\n");
    expect(await antall()).toEqual({ alle: 5, nye: 4, ubetalte: 2, forfalte: 0, mottak: true });
    l = await liste();
    const k2 = nr(l, "2027-K2");
    expect([Number(nr(l, "2027-118").kreditert), Number(k2.kreditert)]).toEqual([1250, 1000]);

    // Den som bare leser, kan ikke rette koblingene.
    expect((await api("DELETE", `/api/org/${org}/innkommende/${f1.id}/kobling/${k1.id}`, undefined, leser)).status).toBe(403);
    expect((await api("POST", `/api/org/${org}/innkommende/${k1.id}/kobling`, { med: gammel.id }, leser)).status).toBe(403);

    // Den første kreditnotaen gjaldt egentlig den gamle fakturaen: koblingen fjernes, og fakturaen har
    // 250 kr igjen å betale.
    expect((await api("DELETE", `/api/org/${org}/innkommende/${f1.id}/kobling/${k1.id}`)).status).toBe(204);
    expect((await api("DELETE", `/api/org/${org}/innkommende/${f1.id}/kobling/${k1.id}`)).status).toBe(404);
    expect(await antall()).toMatchObject({ ubetalte: 3, forfalte: 1 });
    // Den kan kobles til fakturaene fra samme leverandør som har noe igjen, først den den viser til.
    const kandidater = (await detalj(k1.id)).kandidater;
    expect(kandidater.map((x: any) => [x.fakturanummer, Number(x.ledig), x.viser_til])).toEqual([
      ["2027-118", 250, true],
      ["2027-200", 990.5, false],
      ["2026-001", 100, false],
    ]);
    // Uten beløp: så mye som går (den gamle fakturaen er på 100 kr).
    expect((await api("POST", `/api/org/${org}/innkommende/${k1.id}/kobling`, { med: gammel.id })).data).toEqual({ belop: 100 });
    expect(await antall()).toMatchObject({ ubetalte: 2, forfalte: 1 });
    // Med beløpet, høyst det som er igjen av kreditnotaen (150 kr); fakturaen kan komme først.
    expect((await api("POST", `/api/org/${org}/innkommende/${f1.id}/kobling`, { med: k1.id, belop: 200 })).data.error).toContain("høyst 150,00");
    expect((await api("POST", `/api/org/${org}/innkommende/${f1.id}/kobling`, { med: k1.id, belop: 0 })).status).toBe(400);
    expect((await api("POST", `/api/org/${org}/innkommende/${f1.id}/kobling`, { med: k1.id, belop: 150 })).data).toEqual({ belop: 150 });
    expect((await api("POST", `/api/org/${org}/innkommende/${f1.id}/kobling`, { med: k1.id })).status).toBe(409);
    expect((await api("POST", `/api/org/${org}/innkommende/${k1.id}/kobling`, { med: k2.id })).data.error).toContain("En kreditnota kobles til en faktura");
    expect((await api("POST", `/api/org/${org}/innkommende/${k1.id}/kobling`, { med: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);
    d = await detalj(f1.id);
    expect(Number(d.kreditert)).toBe(1150);
    expect(d.krediteringer.map((x: any) => [x.fakturanummer, x.belop, x.automatisk])).toEqual([
      ["2027-K2", 1000, true],
      ["2027-K1", 150, false],
    ]);
    expect(await antall()).toMatchObject({ ubetalte: 2, forfalte: 1 });

    // En annen organisasjon kan ikke koble.
    const fremmed = "Bearer test:uid-ehfmottak-x:ehfmottak-x@server.test:mfa";
    expect((await api("POST", `/api/org/${org}/innkommende/${f1.id}/kobling`, { med: k2.id }, fremmed)).status).toBe(404);
  });

  it("ser etter nye hvert tiende minutt, og når noen ber om det", async () => {
    await somSystem((db) => db.query("update faktura.ehf_mottak set forsokt = now() - interval '11 minutes' where org_id = $1", [org]));
    const n = ko.length;
    expect(await planleggEhfMottak()).toBeGreaterThanOrEqual(1);
    expect(ko.slice(n).filter((o) => o.type === "ehf-mottak-hent" && o.org_id === org).length).toBe(1);
    expect(ko.slice(n).length).toBeGreaterThanOrEqual(1);
    await planleggEhfMottak();
    expect(ko.slice(n).filter((o) => o.type === "ehf-mottak-hent" && o.org_id === org).length).toBe(1);
    // «Se etter nye» rett etterpå venter til det har gått et minutt.
    expect((await api("POST", `/api/org/${org}/innkommende/hent`)).data).toEqual({ bestilt: false });
    await somSystem((db) => db.query("update faktura.ehf_mottak set forsokt = now() - interval '2 minutes' where org_id = $1", [org]));
    expect((await api("POST", `/api/org/${org}/innkommende/hent`, undefined, leser)).data).toEqual({ bestilt: true });
    expect(ko.at(-1)).toMatchObject({ type: "ehf-mottak-hent", org_id: org });
  });

  it("melder mottaket ut hos Recommand når det slås av", async () => {
    svarSelskap = () => json(200, { success: true, company: { ...selskap, isSmpRecipient: false } });
    expect((await api("PATCH", `/api/org/${org}/ehf`, { mottak: false })).data).toMatchObject({ sender: true, mottak: false, mottak_status: "venter" });
    await endreEhfMottak(org);
    expect(kall.filter((k) => k.metode === "PUT").at(-1)!.kropp).toEqual({ isSmpRecipient: false });
    expect((await api("GET", `/api/org/${org}/ehf`)).data).toMatchObject({ mottak: false, tar_imot: false, mottak_status: "aktiv" });
    // Fakturaene som kom, står.
    expect((await api("GET", `/api/org/${org}/innkommende`)).data).toMatchObject({ mottak: { paa: false } });
    expect((await api("GET", `/api/org/${org}/innkommende`)).data.fakturaer.length).toBe(5);
    const lagret = await somSystem((db) => en(db, "select count(*)::int as n from faktura.innkommende_fakturaer where org_id = $1", [org]));
    expect(lagret!.n).toBe(5);
  });
});
