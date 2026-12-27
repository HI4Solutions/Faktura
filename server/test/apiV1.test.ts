// API-et for andre systemer (/api/v1, apiV1.ts) og nøklene (apiNokler.ts): fakturaer lages, sendes,
// krediteres og betales med en nøkkel, et nytt forsøk gir aldri en faktura til, og nøkkelen kommer
// bare til fakturaene som er laget med API-et.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { alle, en, somNokkel, somSystem } from "../src/db.js";
import { settEhfOppslag } from "../src/peppol.js";
import { lagring, settEpost, settLokalOppgavekjorer, type EpostMelding, type Oppgave } from "../src/tjenester.js";
import { sendFaktura } from "../src/worker.js";

const c = config as any;

describe.skipIf(!process.env.DATABASE_URL)("API-et for andre systemer", () => {
  const app = lagApi();
  const eier = "Bearer test:uid-apiv1:apiv1@server.test:mfa";
  const annen = "Bearer test:uid-apiv1-2:apiv1-annen@server.test:mfa";
  const admin = "Bearer test:uid-apiv1-admin:apiv1-admin@server.test:mfa";
  const ko: (Oppgave & { oppgave_id: string })[] = [];
  const sendt: EpostMelding[] = [];
  let koFeiler = false;
  let org: string;
  let nokkel: string;

  const kall = async (m: string, sti: string, hvem: string, k?: unknown) => {
    const r = await app.request(sti, {
      method: m,
      headers: { ...(hvem ? { authorization: hvem } : {}), "content-type": "application/json" },
      body: k === undefined ? undefined : typeof k === "string" ? k : JSON.stringify(k),
    });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, hoder: r.headers, data: (type.includes("json") ? await r.json() : new Uint8Array(await r.arrayBuffer())) as any };
  };
  const v1 = (m: string, sti: string, k?: unknown, med = nokkel) => kall(m, `/api/v1${sti}`, med ? `Bearer ${med}` : "", k);
  const appen = (m: string, sti: string, k?: unknown) => kall(m, `/api/org/${org}${sti}`, eier, k);

  const kunde = (id: string, mer: Record<string, unknown> = {}) => ({ ekstern_id: id, type: "firma", navn: `Kunde ${id}`, epost: `${id}@kunde.test`, ...mer });
  const faktura = (id: string, mer: Record<string, unknown> = {}) => ({
    ekstern_id: id,
    kunde: kunde("k1"),
    linjer: [
      { beskrivelse: "MedSide-abonnement", antall: 1, enhet: "mnd", enhetspris: 100, mva_sats: 25 },
      { beskrivelse: "Fakturagebyr", antall: 1, enhetspris: 8, mva_sats: 25 },
    ],
    sum_inkl_mva: 135,
    ...mer,
  });
  // Kjører det som ligger i kø, slik workeren gjør det.
  const kjorKo = async () => {
    for (const o of ko.splice(0)) if (o.type === "send-faktura") await sendFaktura(o);
  };
  const antall = async (tabell: string) => (await somSystem((db) => en(db, `select count(*)::int as n from faktura.${tabell} where org_id = $1`, [org])))!.n as number;
  const nesteNummer = async () => (await v1("GET", "/konto")).data.neste_fakturanummer as number;
  const lagKunde = async (k: Record<string, unknown>) => (await appen("POST", "/kunder", k)).data;

  beforeAll(async () => {
    c.fakturaBucket = "test-fakturaer";
    c.prosjekt ??= "test"; // så innloggingen avviser det som ikke er et innloggingstoken, uten nettverk
    config.adminEposter.push("apiv1-admin@server.test");
    const filer = new Map<string, Uint8Array>();
    lagring.hent = async (_b, sti) => filer.get(sti) ?? null;
    lagring.lagre = async (_b, sti, data) => void filer.set(sti, data);
    settEpost({ async send(m) { sendt.push(m); return { id: `epost-${sendt.length}-${Math.random()}` }; } });
    settLokalOppgavekjorer(async (o) => {
      if (koFeiler) throw new Error("Køen er nede");
      ko.push(o);
    });
    settEhfOppslag(async () => false);

    org = (await kall("POST", "/api/organisasjoner", eier, { navn: "Leverandør AS", orgnr: "923609016" })).data.id;
    expect((await appen("PATCH", "", { mva_registrert: true, bruk_kid: true, epost: "post@leverandor.test" })).status).toBe(200);
    await kall("POST", "/api/organisasjoner", annen, { navn: "Et Annet AS" });
  });
  afterAll(() => settEhfOppslag(undefined));

  // --- Nøklene ---------------------------------------------------------------

  it("lager en nøkkel som bare vises én gang", async () => {
    expect((await appen("POST", "/api-nokler", { navn: " " })).data.error).toBe("Skriv hvilket system nøkkelen er til");
    const r = await appen("POST", "/api-nokler", { navn: "MedSide" });
    expect(r.status).toBe(201);
    expect(r.hoder.get("cache-control")).toBe("no-store");
    nokkel = r.data.nokkel;
    expect(nokkel).toMatch(/^ak_[A-Za-z0-9_-]{43}$/);

    const liste = await appen("GET", "/api-nokler");
    expect(liste.data).toEqual([{ id: r.data.id, navn: "MedSide", starter_med: nokkel.slice(0, 8), opprettet: expect.any(String), sist_brukt: null }]);
    expect(JSON.stringify(liste.data)).not.toContain(nokkel);
  });

  it("krever totrinnsbekreftelse i produksjon, og at brukeren er eier eller administrator", async () => {
    c.produksjon = true;
    try {
      const uten = "Bearer test:uid-apiv1:apiv1@server.test";
      expect((await kall("POST", `/api/org/${org}/api-nokler`, uten, { navn: "Uten MFA" })).status).toBe(403);
    } finally {
      c.produksjon = false;
    }
    for (const [m, sti, k] of [["GET", "/api-nokler", undefined], ["POST", "/api-nokler", { navn: "Fremmed" }]] as const)
      expect((await kall(m, `/api/org/${org}${sti}`, annen, k)).status).toBe(403);
    // Den som fakturerer, kommer ikke til nøklene.
    const inv = await appen("POST", "/invitasjoner", { epost: "apiv1-fakt@server.test", rolle: "fakturerer" });
    const fakt = "Bearer test:uid-apiv1-3:apiv1-fakt@server.test:mfa";
    expect((await kall("POST", "/api/invitasjoner/aksepter", fakt, { token: inv.data.lenke.split("/").pop() })).status).toBe(200);
    expect((await kall("GET", `/api/org/${org}/kunder`, fakt)).status).toBe(200);
    expect((await kall("GET", `/api/org/${org}/api-nokler`, fakt)).status).toBe(403);
    expect((await kall("POST", `/api/org/${org}/api-nokler`, fakt, { navn: "Fakturerer" })).status).toBe(403);
  });

  it("slipper bare inn den som har en gyldig nøkkel", async () => {
    for (const feil of ["", "tull", "ak_kort", `ak_${"A".repeat(43)}`, `${nokkel}x`]) {
      const r = await v1("GET", "/konto", undefined, feil);
      expect([feil, r.status, r.data.error]).toEqual([feil, 401, "Nøkkelen er ugyldig eller trukket tilbake"]);
    }
    // Innloggingen til appen gjelder ikke her, og nøkkelen gjelder ikke i appen.
    expect((await kall("GET", "/api/v1/konto", eier)).status).toBe(401);
    expect((await kall("GET", `/api/org/${org}/fakturaer`, `Bearer ${nokkel}`)).status).toBe(401);
    expect((await kall("GET", "/api/meg", `Bearer ${nokkel}`)).status).toBe(401);
    // En adresse som ikke finnes, ender her og ikke i innloggingen.
    expect((await v1("GET", "/finnes-ikke")).status).toBe(404);
    expect((await v1("DELETE", "/fakturaer")).status).toBe(404);
  });

  it("viser organisasjonen nøkkelen hører til", async () => {
    const r = await v1("GET", "/konto");
    expect(r.status).toBe(200);
    expect(r.hoder.get("cache-control")).toBe("no-store");
    expect(r.data).toEqual({
      nokkel: "MedSide", id: org, navn: "Leverandør AS", orgnr: "923609016", kontonr: null, epost: "post@leverandor.test", mva_registrert: true, bruk_kid: true,
      verifisering: "ny", maks_fakturaer_mnd: 20, maks_belop_mnd: 50000, standard_forfall_dager: 14, purring_auto: false, purring_dager: expect.any(Number),
      neste_fakturanummer: 1, antall_utstedt: 0, ehf: false,
    });
    expect((await appen("GET", "/api-nokler")).data[0].sist_brukt).not.toBeNull();
  });

  // --- Fakturaer -------------------------------------------------------------

  it("sier fra når organisasjonen ikke er klar, og lager da ingenting", async () => {
    const r = await v1("POST", "/fakturaer", faktura("f-uten-konto"));
    expect([r.status, r.data.error]).toEqual([400, "Organisasjonen mangler kontonummer"]);
    expect([await antall("fakturaer"), await antall("kunder"), await nesteNummer()]).toEqual([0, 0, 1]);
    expect((await appen("PATCH", "", { kontonr: "86011117947" })).status).toBe(200);
  });

  it("lager, utsteder og sender fakturaen", async () => {
    const r = await v1("POST", "/fakturaer", faktura("f1", {
      fakturadato: "2026-12-01", forfallsdato: "2026-12-15", periode_fra: "2026-12-01", periode_til: "2026-12-31",
      deres_referanse: "Kari", var_referanse: " ", kommentar: "Takk for handelen", notat: "Internt notat",
      kunde: kunde("k1", { orgnr: "974760673", adresse: "Storgata 1", postnr: "0155", poststed: "Oslo" }),
    }));
    expect(r.status).toBe(201);
    expect(r.data.lagt_i_ko).toBe(true);
    const f = r.data.faktura;
    expect(f).toMatchObject({
      ekstern_id: "f1", type: "faktura", status: "utstedt", fakturanummer: 1, fakturadato: "2026-12-01", forfallsdato: "2026-12-15",
      periode_fra: "2026-12-01", periode_til: "2026-12-31", deres_referanse: "Kari", var_referanse: null, kommentar: "Takk for handelen",
      sum_eks_mva: 108, mva: 27, sum_inkl_mva: 135, betalt_belop: 0, refusjon_belop: 0, kreditert_belop: 0, kreditnota_for: null,
      sendt_til: null, sendt_at: null, betalinger: [], purringer: [], utsending: null,
    });
    expect(f.kid).toMatch(/^\d+$/);
    expect(f.selger).toMatchObject({ navn: "Leverandør AS", orgnr: "923609016", kontonr: "86011117947" });
    expect(Object.keys(f.selger)).not.toContain("logo_sti");
    expect(f.kunde).toMatchObject({ navn: "Kunde k1", orgnr: "974760673", epost: "k1@kunde.test", adresse: "Storgata 1", poststed: "Oslo" });
    expect(f.linjer).toEqual([
      { beskrivelse: "MedSide-abonnement", antall: 1, enhet: "mnd", enhetspris: 100, mva_sats: 25, belop_eks: 100, mva_belop: 25 },
      { beskrivelse: "Fakturagebyr", antall: 1, enhet: "stk", enhetspris: 8, mva_sats: 25, belop_eks: 8, mva_belop: 2 },
    ]);
    // Notatet er internt, og kommer ikke med i svaret.
    expect(JSON.stringify(f)).not.toContain("Internt notat");
    expect(ko).toEqual([{ type: "send-faktura", faktura_id: f.id, send_epost: true, oppgave_id: f.id }]);

    await kjorKo();
    expect(sendt.map((m) => m.til)).toEqual([["k1@kunde.test"]]);
    expect(sendt[0]!.idempotensnokkel).toBe(`faktura-${f.id}`);
    const etter = (await v1("GET", `/fakturaer/${f.id}`)).data.faktura;
    expect(etter).toMatchObject({ sendt_til: "k1@kunde.test", sendt_at: expect.any(String), utsending: { kanal: "epost", status: "sendt", detaljer: null } });
    // I appen er den en vanlig faktura, uten en bruker som utsteder.
    expect((await appen("GET", `/fakturaer/${f.id}`)).data).toMatchObject({ fakturanummer: 1, status: "utstedt", utstedt_av: null, notat: "Internt notat" });
  });

  it("gir samme faktura når forespørselen kommer på nytt, og sender den ikke igjen", async () => {
    const før = await antall("fakturaer");
    const r = await v1("POST", "/fakturaer", faktura("f1"));
    expect([r.status, r.data.faktura.fakturanummer, r.data.lagt_i_ko]).toEqual([200, 1, true]);
    expect([await antall("fakturaer"), ko.length, await nesteNummer()]).toEqual([før, 0, 2]);
    // Samme ID med en annen sum er en feil i det andre systemet.
    const annenSum = await v1("POST", "/fakturaer", faktura("f1", { linjer: [{ beskrivelse: "Noe annet", antall: 1, enhetspris: 1, mva_sats: 0 }], sum_inkl_mva: 1 }));
    expect([annenSum.status, annenSum.data.error]).toEqual([409, "ID-en er allerede brukt på en annen faktura i Admin Konsoll"]);
  });

  it("lager én faktura når samme forespørsel kommer flere ganger samtidig", async () => {
    const svar = await Promise.all([1, 2, 3, 4].map(() => v1("POST", "/fakturaer", faktura("f-samtidig", { kunde: kunde("k-samtidig") }))));
    expect(svar.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(svar.map((r) => r.data.faktura.id)).size).toBe(1);
    // Lagt i kø flere ganger før den er sendt, men med samme oppgave-ID.
    expect(new Set(ko.map((o) => o.oppgave_id))).toEqual(new Set([svar[0]!.data.faktura.id]));
    ko.splice(0);
    // To fakturaer til samme nye kunde samtidig: én kunde.
    const to = await Promise.all(["f-a", "f-b"].map((f) => v1("POST", "/fakturaer", faktura(f, { kunde: kunde("k-ny") }))));
    expect(to.map((r) => r.status)).toEqual([201, 201]);
    expect(to[0]!.data.faktura.kunde.kundenummer).toBe(to[1]!.data.faktura.kunde.kundenummer);
    ko.splice(0);
  });

  it("lager ingenting når summen ikke stemmer", async () => {
    const [fakturaer, kunder, nummer] = [await antall("fakturaer"), await antall("kunder"), await nesteNummer()];
    const r = await v1("POST", "/fakturaer", faktura("f-feil-sum", { kunde: kunde("k-feil"), sum_inkl_mva: 134.99 }));
    expect([r.status, r.data.error]).toEqual([409, "Fakturaen ble på 135,00 kr i Admin Konsoll, men skulle være på 134,99 kr. Den er ikke laget."]);
    expect([await antall("fakturaer"), await antall("kunder"), await nesteNummer(), ko.length]).toEqual([fakturaer, kunder, nummer, 0]);
  });

  it("avviser feil i forespørselen", async () => {
    const linje = { beskrivelse: "Vare", antall: 1, enhetspris: 100, mva_sats: 0 };
    for (const [mer, melding] of [
      [{ kunde: { ...kunde("k1"), epsot: "x" } }, "epsot"],
      [{ sum_inkl_mva: undefined }, "sum_inkl_mva"],
      [{ linjer: [] }, "Fakturaen må ha minst én linje"],
      [{ linjer: [{ ...linje, enhetspris: 99.999 }] }, "Beløpet kan ha høyst to desimaler"],
      [{ linjer: [{ ...linje, antall: 0 }] }, "Antallet kan ikke være 0"],
      [{ linjer: [{ ...linje, antall: 1.0001 }] }, "Antallet kan ha høyst tre desimaler"],
      [{ linjer: [{ ...linje, rabatt_prosent: 10 }] }, "rabatt_prosent"],
      [{ fakturadato: "2026-12-10", forfallsdato: "2026-12-09" }, "Forfallsdatoen kan ikke være før fakturadatoen"],
      [{ periode_fra: "2026-12-10", periode_til: "2026-12-09" }, "Perioden kan ikke slutte før den begynner"],
      [{ fakturadato: "2026-02-30" }, "Ugyldig dato"],
      [{ kunde: kunde("k1", { epost: "ikke en adresse" }) }, "Ugyldig e-postadresse til kunden"],
      [{ kunde: kunde("k1", { orgnr: "123" }) }, "Organisasjonsnummeret har ni siffer"],
      [{ ekstern_id: "med mellomrom" }, "ID-en kan ha høyst 100 tegn"],
    ] as const) {
      const r = await v1("POST", "/fakturaer", faktura("f-ugyldig", mer));
      expect([JSON.stringify(mer), r.status]).toEqual([JSON.stringify(mer), 400]);
      expect(r.data.error).toContain(melding);
    }
    expect((await v1("POST", "/fakturaer", "{ikke json")).status).toBe(400);
    expect((await v1("POST", "/fakturaer", faktura("f-stor", { notat: "x".repeat(600_000) }))).status).toBe(413);
    expect((await v1("GET", "/fakturaer?ekstern_id=f-ugyldig")).data).toEqual({ fakturaer: [], flere: false });
  });

  it("viser fakturaen på forhånd uten å lagre noe", async () => {
    const [fakturaer, kunder, nummer] = [await antall("fakturaer"), await antall("kunder"), await nesteNummer()];
    const r = await v1("POST", "/forhandsvisning", faktura("f-prove", { kunde: kunde("k-prove", { orgnr: "974760673" }) }));
    expect([r.status, r.hoder.get("content-type"), new TextDecoder().decode(r.data.slice(0, 5))]).toEqual([200, "application/pdf", "%PDF-"]);
    expect([await antall("fakturaer"), await antall("kunder"), await nesteNummer(), ko.length]).toEqual([fakturaer, kunder, nummer, 0]);
  });

  // --- Kundene ---------------------------------------------------------------

  it("bruker kunden som finnes fra før, i stedet for å lage den en gang til", async () => {
    const firma = await lagKunde({ type: "firma", navn: "Legesenteret AS", orgnr: "889640782", epost: "gammel@legesenteret.test", telefon: "22334455", adresse: "Gamleveien 1", postnr: "0001", poststed: "Oslo", notat: "Ring før levering" });
    const person = await lagKunde({ type: "person", navn: "Per Person", epost: "Per@Person.test" });
    const før = await antall("kunder");

    await v1("POST", "/fakturaer", faktura("f-firma", { send: false, kunde: kunde("k-firma", { navn: "Legesenteret Nord AS", orgnr: "889640782", epost: "ny@legesenteret.test" }) }));
    let k = (await appen("GET", `/kunder/${firma.id}`)).data;
    // Det som er sendt med, skrives inn; resten står.
    expect(k).toMatchObject({ ekstern_id: "k-firma", navn: "Legesenteret Nord AS", epost: "ny@legesenteret.test", telefon: "22334455", adresse: "Gamleveien 1", postnr: "0001", notat: "Ring før levering" });

    await v1("POST", "/fakturaer", faktura("f-person", { send: false, kunde: { ekstern_id: "k-person", type: "person", navn: "Per Person", epost: "per@person.test" } }));
    expect((await appen("GET", `/kunder/${person.id}`)).data.ekstern_id).toBe("k-person");
    expect(await antall("kunder")).toBe(før);

    // Ny adresse: hele adressen byttes, så gammelt poststed ikke blir stående.
    await v1("POST", "/fakturaer", faktura("f-firma-2", { send: false, kunde: kunde("k-firma", { navn: "Legesenteret Nord AS", orgnr: "889640782", adresse: "Nyveien 2" }) }));
    k = (await appen("GET", `/kunder/${firma.id}`)).data;
    expect([k.adresse, k.postnr, k.poststed]).toEqual(["Nyveien 2", null, null]);

    // En annen kunde i det andre systemet med samme org.nr. er en egen kunde.
    await v1("POST", "/fakturaer", faktura("f-firma-3", { send: false, kunde: kunde("k-firma-avd2", { orgnr: "889640782" }) }));
    expect(await antall("kunder")).toBe(før + 1);
    ko.splice(0);
  });

  it("kobler ikke når det er tvil om hvilken kunde det er", async () => {
    await lagKunde({ type: "person", navn: "Kari A", epost: "felles@post.test" });
    await lagKunde({ type: "person", navn: "Kari B", epost: "felles@post.test" });
    await lagKunde({ type: "firma", navn: "Firma med org.nr.", orgnr: "974760673", epost: "firma@post.test" });
    const før = await antall("kunder");
    const p = (id: string, epost: string, type = "person") => ({ ekstern_id: id, type, navn: "Fra det andre systemet", epost });
    await v1("POST", "/fakturaer", faktura("f-to", { send: false, kunde: p("k-to", "felles@post.test") }));
    await v1("POST", "/fakturaer", faktura("f-orgnr", { send: false, kunde: p("k-orgnr", "firma@post.test", "firma") }));
    expect(await antall("kunder")).toBe(før + 2);
    ko.splice(0);
  });

  it("slår opp om kunden kan motta EHF før fakturaen legges i kø", async () => {
    settEhfOppslag(async (nr) => nr === "987654325");
    try {
      const r = await v1("POST", "/fakturaer", faktura("f-ehf", { kunde: kunde("k-ehf", { orgnr: "987654325" }) }));
      expect(r.status).toBe(201);
      const ehf = async () => (await appen("GET", "/kunder?sok=k-ehf")).data[0];
      expect(await ehf()).toMatchObject({ ehf: true, ehf_sjekket: expect.any(String) });
      // Uten svar står det gamle for samme org.nr., men ikke for et nytt.
      settEhfOppslag(async () => null);
      await v1("POST", "/fakturaer", faktura("f-ehf-2", { kunde: kunde("k-ehf", { orgnr: "987654325" }) }));
      expect((await ehf()).ehf).toBe(true);
      await v1("POST", "/fakturaer", faktura("f-ehf-3", { kunde: kunde("k-ehf", { orgnr: "912345678" }) }));
      expect(await ehf()).toMatchObject({ orgnr: "912345678", ehf: null, ehf_sjekket: null });
    } finally {
      settEhfOppslag(async () => false);
      ko.splice(0);
    }
  });

  // --- Sending, betaling og kreditering ----------------------------------------

  it("leverer fakturaen selv om køen er nede, og sender den ved neste forsøk", async () => {
    koFeiler = true;
    const r = await v1("POST", "/fakturaer", faktura("f-ko"));
    koFeiler = false;
    expect([r.status, r.data.lagt_i_ko, r.data.faktura.status]).toEqual([201, false, "utstedt"]);
    const igjen = await v1("POST", "/fakturaer", faktura("f-ko"));
    expect([igjen.status, igjen.data.lagt_i_ko, igjen.data.faktura.id]).toEqual([200, true, r.data.faktura.id]);
    expect(ko.map((o) => o.oppgave_id)).toEqual([r.data.faktura.id]);
    await kjorKo();
    expect(sendt.at(-1)!.til).toEqual(["k1@kunde.test"]);
  });

  it("sender ikke når det andre systemet ikke vil det", async () => {
    const før = sendt.length;
    const r = await v1("POST", "/fakturaer", faktura("f-uten-epost", { send: false }));
    expect(ko).toEqual([{ type: "send-faktura", faktura_id: r.data.faktura.id, send_epost: false, oppgave_id: r.data.faktura.id }]);
    await kjorKo();
    expect(sendt.length).toBe(før);
    expect((await v1("GET", `/fakturaer/${r.data.faktura.id}`)).data.faktura).toMatchObject({ sendt_til: null, utsending: null });
  });

  it("sender på nytt, også til en ny adresse", async () => {
    const f = (await v1("GET", "/fakturaer?ekstern_id=f1")).data.fakturaer[0];
    expect((await v1("POST", `/fakturaer/${f.id}/send`, { epost: "tull" })).status).toBe(400);
    const r = await v1("POST", `/fakturaer/${f.id}/send`, { epost: "ny@kunde.test" });
    expect([r.status, r.data.lagt_i_ko]).toEqual([200, true]);
    expect(ko[0]).toMatchObject({ faktura_id: f.id, send_epost: true, ehf: true });
    expect(ko[0]!.oppgave_id).not.toBe(f.id); // en ny utsending, ikke den samme en gang til
    await kjorKo();
    expect(sendt.at(-1)!.til).toEqual(["ny@kunde.test"]);
    expect((await v1("GET", `/fakturaer/${f.id}`)).data.faktura).toMatchObject({ sendt_til: "ny@kunde.test", kunde: { epost: "k1@kunde.test" } });
    // Kom EHF-en fram, går den nye på e-post.
    await somSystem((db) => db.query("insert into faktura.ehf_sendinger (org_id, faktura_id, oppgave_id, mottaker, status) values ($1, $2, 'ehf-prove', '0192:974760673', 'levert')", [org, f.id]));
    await v1("POST", `/fakturaer/${f.id}/send`, {});
    expect(ko.splice(0)[0]).toMatchObject({ ehf: false });
  });

  it("registrerer betalinger og refusjoner én gang", async () => {
    const f = (await v1("GET", "/fakturaer?ekstern_id=f1")).data.fakturaer[0];
    const b = { ekstern_ref: "bet-1", belop: 100, dato: "2026-12-10", notat: "Vipps" };
    expect((await v1("POST", `/fakturaer/${f.id}/betalinger`, b)).data.faktura).toMatchObject({ status: "utstedt", betalt_belop: 100 });
    expect((await v1("POST", `/fakturaer/${f.id}/betalinger`, b)).data.faktura.betalt_belop).toBe(100);
    const betalt = (await v1("POST", `/fakturaer/${f.id}/betalinger`, { ...b, ekstern_ref: "bet-2", belop: 35, notat: undefined })).data.faktura;
    expect(betalt).toMatchObject({ status: "betalt", betalt_belop: 135 });
    expect(betalt.betalinger).toEqual([
      { id: expect.any(String), type: "betaling", belop: 100, dato: "2026-12-10", notat: "Vipps", kilde: "api", ekstern_ref: "bet-1" },
      { id: expect.any(String), type: "betaling", belop: 35, dato: "2026-12-10", notat: null, kilde: "api", ekstern_ref: "bet-2" },
    ]);
    const r = { ekstern_ref: "ref-1", belop: 35, dato: "2026-12-11" };
    for (let i = 0; i < 2; i++) expect((await v1("POST", `/fakturaer/${f.id}/refusjoner`, r)).data.faktura.refusjon_belop).toBe(35);
    const forMye = await v1("POST", `/fakturaer/${f.id}/refusjoner`, { ...r, ekstern_ref: "ref-2", belop: 1000 });
    expect([forMye.status, forMye.data.error]).toEqual([400, "Kan ikke refundere mer enn 100.00 kr"]);
    expect((await v1("POST", `/fakturaer/${f.id}/betalinger`, { ...b, ekstern_ref: "bet-3", dato: "2099-01-01" })).status).toBe(400);
  });

  it("krediterer fakturaen én gang", async () => {
    const f = (await v1("GET", "/fakturaer?ekstern_id=f1")).data.fakturaer[0];
    const r = await v1("POST", `/fakturaer/${f.id}/krediter`, { ekstern_id: "kn1" });
    expect(r.status).toBe(201);
    expect(r.data.faktura).toMatchObject({ ekstern_id: "kn1", type: "kreditnota", kreditnota_for: f.id, status: "utstedt", sum_inkl_mva: -135 });
    expect(r.data.kreditert).toMatchObject({ id: f.id, ekstern_id: "f1", status: "kreditert", kreditert_belop: 135 });
    expect(ko).toEqual([{ type: "send-faktura", faktura_id: r.data.faktura.id, send_epost: true, oppgave_id: r.data.faktura.id }]);
    await kjorKo();
    expect(sendt.at(-1)!.emne).toContain("Kreditnota");
    const igjen = await v1("POST", `/fakturaer/${f.id}/krediter`, { ekstern_id: "kn1" });
    expect([igjen.status, igjen.data.faktura.id, igjen.data.kreditert.id, ko.length]).toEqual([200, r.data.faktura.id, f.id, 0]);
    expect((await v1("GET", `/fakturaer/${f.id}`)).data.faktura).toMatchObject({ status: "kreditert", kreditert_belop: 135 });
    // Allerede kreditert, og en ID som er brukt på noe annet.
    expect((await v1("POST", `/fakturaer/${f.id}/krediter`, { ekstern_id: "kn2" })).status).toBe(409);
    const annen = (await v1("GET", "/fakturaer?ekstern_id=f-ko")).data.fakturaer[0];
    expect((await v1("POST", `/fakturaer/${annen.id}/krediter`, { ekstern_id: "kn1" })).status).toBe(409);
    expect((await v1("POST", `/fakturaer/${annen.id}/krediter`, { ekstern_id: "f1" })).status).toBe(409);
    expect((await v1("POST", "/fakturaer", faktura("kn1"))).status).toBe(409);
  });

  it("gir PDF-en", async () => {
    const f = (await v1("GET", "/fakturaer?ekstern_id=f-samtidig")).data.fakturaer[0];
    const r = await v1("GET", `/fakturaer/${f.id}/pdf`);
    expect([r.status, r.hoder.get("content-type"), new TextDecoder().decode(r.data.slice(0, 5))]).toEqual([200, "application/pdf", "%PDF-"]);
    expect(r.hoder.get("content-disposition")).toBe(`inline; filename="Faktura-${f.fakturanummer}.pdf"`);
    // Bare PDF-en er laget; fakturaen er ikke sendt av den grunn.
    expect((await v1("GET", `/fakturaer/${f.id}`)).data.faktura.sendt_at).toBeNull();
  });

  // --- Det som skjer i appen -----------------------------------------------------

  it("viser det som skjer i appen, men ikke fakturaene som er laget der", async () => {
    const k = await lagKunde({ navn: "Bare i appen AS" });
    const egen = (await appen("POST", "/fakturaer", { kunde_id: k.id, linjer: [{ beskrivelse: "Arbeid", antall: 1, enhetspris: 100 }] })).data;
    await appen("POST", `/fakturaer/${egen.id}/utsted`, { send_epost: false });
    const kn = (await appen("POST", `/fakturaer/${egen.id}/krediter`, { send_epost: false })).data;
    for (const id of [egen.id, kn.id]) {
      expect((await v1("GET", `/fakturaer/${id}`)).status).toBe(404);
      expect((await v1("GET", `/fakturaer/${id}/pdf`)).status).toBe(404);
      expect((await v1("POST", `/fakturaer/${id}/send`, {})).status).toBe(404);
      expect((await v1("POST", `/fakturaer/${id}/krediter`, { ekstern_id: "kn-egen" })).status).toBe(404);
      expect((await v1("POST", `/fakturaer/${id}/betalinger`, { ekstern_ref: "x", belop: 1, dato: "2026-12-01" })).status).toBe(404);
    }

    // En betaling fra banken og en delvis kreditnota på en faktura fra det andre systemet.
    const f = (await v1("GET", "/fakturaer?ekstern_id=f-ko")).data.fakturaer[0];
    await somSystem((db) => db.query("select faktura.registrer_betaling($1, 35, '2026-12-12', null, 'bank', 'bankref-1')", [f.id]));
    const linje = (await appen("GET", `/fakturaer/${f.id}`)).data.linjer[1];
    const del = (await appen("POST", `/fakturaer/${f.id}/krediter`, { linjer: [{ linje_id: linje.id, antall: 1 }], send_epost: false })).data;
    ko.splice(0);

    const alt: any[] = [];
    let runder = 0;
    for (let flere = true; flere; runder++) {
      const s = (await v1("GET", `/fakturaer?antall=3&etter=${alt.at(-1)?.fakturanummer ?? 0}`)).data;
      alt.push(...s.fakturaer);
      flere = s.flere;
    }
    expect(runder).toBeGreaterThan(3);
    const numre = alt.map((x) => x.fakturanummer);
    expect(numre).toEqual([...numre].sort((a, b) => a - b));
    expect(new Set(numre).size).toBe(numre.length);
    const iDb = await somSystem((db) => alle(db, "select fakturanummer from faktura.fakturaer where org_id = $1 and status <> 'utkast' and id <> all($2) order by 1", [org, [egen.id, kn.id]]));
    expect(numre).toEqual(iDb.map((x) => x.fakturanummer));
    expect(alt.find((x) => x.id === f.id)).toMatchObject({ kreditert_belop: 10, betalt_belop: 35, betalinger: [{ kilde: "bank", belop: 35, ekstern_ref: null }] });
    expect(alt.find((x) => x.id === del.id)).toMatchObject({ type: "kreditnota", ekstern_id: null, kreditnota_for: f.id, sum_inkl_mva: -10 });
    expect((await v1("GET", "/fakturaer?antall=9999")).status).toBe(400);
  });

  it("viser i revisjonsloggen hvilken nøkkel som gjorde det", async () => {
    const logg = (await appen("GET", "/revisjonslogg")).data as any[];
    expect(logg.some((r) => r.tabell === "fakturaer" && r.nokkel_navn === "MedSide" && r.bruker_epost === null)).toBe(true);
    expect(logg.some((r) => r.tabell === "fakturaer" && r.nokkel_navn === null && r.bruker_epost === "apiv1@server.test")).toBe(true);
    expect(JSON.stringify(logg)).not.toContain("nokkel_hash");
  });

  // --- Når nøkkelen ikke lenger skal virke -------------------------------------------

  it("stopper når Faktura er slått av eller organisasjonen er sperret", async () => {
    const settFaktura = async (paa: boolean) =>
      expect((await kall("PUT", `/api/admin/organisasjoner/${org}/funksjoner`, admin, { faktura: paa })).status).toBeLessThan(300);
    await settFaktura(false);
    const av = await v1("GET", "/konto");
    expect([av.status, av.data.error]).toEqual([403, "Faktura er ikke slått på for organisasjonen"]);
    expect((await appen("GET", "/api-nokler")).status).toBe(403);
    await settFaktura(true);

    await kall("POST", `/api/admin/organisasjoner/${org}/status`, admin, { status: "sperret", grunn: "Prøve" });
    const sperret = await v1("POST", "/fakturaer", faktura("f-sperret"));
    expect([sperret.status, sperret.data.error]).toEqual([403, "Organisasjonen er sperret"]);
    await kall("POST", `/api/admin/organisasjoner/${org}/status`, admin, { status: "ny" });
  });

  // Utstedelsen låser organisasjonen. Tar forespørslene en svakere lås på den først, venter de på hverandre.
  it("tar imot mange fakturaer, kreditnotaer og betalinger samtidig", async () => {
    // Egen organisasjon, så månedsgrensen ikke nås.
    const egen = (await kall("POST", "/api/organisasjoner", eier, { navn: "Mange Samtidig AS" })).data.id;
    expect((await kall("PATCH", `/api/org/${egen}`, eier, { kontonr: "86011117947" })).status).toBe(200);
    const med = (await kall("POST", `/api/org/${egen}/api-nokler`, eier, { navn: "Mange" })).data.nokkel;
    const linjer = [{ beskrivelse: "Vare", antall: 1, enhetspris: 100, mva_sats: 0 }];
    const lag = (runde: string) =>
      Promise.all([1, 2, 3, 4, 5].map((i) => v1("POST", "/fakturaer", faktura(`${runde}-${i}`, { kunde: kunde(`mange-${i}`), linjer, sum_inkl_mva: 100, send: false }), med)));
    const nye = await lag("nye"); // kundene lages også
    const igjen = await lag("igjen"); // kundene finnes
    expect([...nye, ...igjen].map((r) => r.status)).toEqual(Array(10).fill(201));
    const betaling = ({ data: { faktura: f } }: (typeof nye)[number]) => v1("POST", `/fakturaer/${f.id}/betalinger`, { ekstern_ref: `b-${f.id}`, belop: 10, dato: f.fakturadato }, med);
    const [kreditert, betalt, tredje, delbetalt] = await Promise.all([
      Promise.all(igjen.map(({ data: { faktura: f } }) => v1("POST", `/fakturaer/${f.id}/krediter`, { ekstern_id: `kn-${f.id}`, send: false }, med))),
      Promise.all(igjen.map(betaling)),
      lag("tredje"),
      Promise.all(nye.map(betaling)),
    ]);
    expect([...kreditert, ...tredje].map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(delbetalt.map((r) => r.status)).toEqual(Array(5).fill(200));
    // Kommer betalingen etter kreditnotaen, avvises den.
    for (const r of betalt) if (r.status !== 200) expect([r.status, r.data.error]).toEqual([409, "Betaling kan bare registreres på en utstedt faktura"]);
    const numre = (await v1("GET", "/fakturaer", undefined, med)).data.fakturaer.map((f: { fakturanummer: number }) => f.fakturanummer);
    expect(numre).toEqual(Array.from({ length: 20 }, (_, i) => numre[0] + i)); // 15 fakturaer og 5 kreditnotaer, uten hull
    ko.splice(0);
  });

  it("slutter å virke når den trekkes tilbake", async () => {
    const [n] = (await appen("GET", "/api-nokler")).data;
    expect((await kall("POST", `/api/org/${org}/api-nokler/${n.id}/trekk`, annen, {})).status).toBe(403);
    expect((await v1("GET", "/konto")).status).toBe(200);
    expect((await appen("POST", `/api-nokler/${n.id}/trekk`, {})).status).toBe(200);
    expect((await v1("GET", "/konto")).status).toBe(401);
    expect((await v1("POST", "/fakturaer", faktura("f-trukket"))).status).toBe(401);
    expect((await appen("GET", "/api-nokler")).data).toEqual([]);
    // Heller ikke en forespørsel som var kommet forbi oppslaget da den ble trukket tilbake.
    await expect(somNokkel(n.id, (db) => db.query("select faktura.krev($1, 'utsted')", [org]))).rejects.toMatchObject({ code: "FA403" });
    // Med en ny nøkkel er ID-ene fra før de samme.
    nokkel = (await appen("POST", "/api-nokler", { navn: "MedSide, ny" })).data.nokkel;
    expect((await v1("POST", "/fakturaer", faktura("f-ko"))).status).toBe(200);
  });
});
