// Integrasjonstester for API-et mot en ekte Postgres med migreringene kjørt.
// Kjøres av scripts/test-db.sh med SERVER_TESTER=1 (DATABASE_URL peker på test_api).
import { describe, expect, it, beforeAll } from "vitest";
import { lagApi } from "../src/api.js";
import { settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";

const harDb = Boolean(process.env.DATABASE_URL);
const app = lagApi();
const ko: Oppgave[] = [];

const ola = "Bearer test:uid-ola:ola@server.test:mfa";
const per = "Bearer test:uid-per:per@server.test:mfa";

async function kall(metode: string, sti: string, token: string, kropp?: unknown) {
  const r = await app.request(sti, {
    method: metode,
    headers: { authorization: token, "content-type": "application/json" },
    body: kropp === undefined ? undefined : JSON.stringify(kropp),
  });
  const type = r.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await r.json() : new Uint8Array(await r.arrayBuffer());
  return { status: r.status, data: data as any };
}

describe.skipIf(!harDb)("API", () => {
  let org: string;
  let kunde: string;
  let produkt: string;

  beforeAll(() => {
    settLokalOppgavekjorer(async (o) => {
      ko.push(o);
    });
  });

  it("krever innlogging", async () => {
    expect((await kall("GET", "/api/meg", "")).status).toBe(401);
    expect((await kall("GET", "/helse", "")).status).toBe(200);
  });

  it("bruker kan sette navnet sitt", async () => {
    expect((await kall("PATCH", "/api/meg", ola, { navn: "" })).status).toBe(400);
    const r = await kall("PATCH", "/api/meg", ola, { navn: "Ola Nordmann" });
    expect(r.data.navn).toBe("Ola Nordmann");
    expect((await kall("GET", "/api/meg", ola)).data.bruker.navn).toBe("Ola Nordmann");
  });

  it("oppretter organisasjon og setter opp selger", async () => {
    const o = await kall("POST", "/api/organisasjoner", ola, { navn: "Firma AS", orgnr: "923609016" });
    expect(o.status).toBe(201);
    org = o.data.id;
    const p = await kall("PATCH", `/api/org/${org}`, ola, { kontonr: "86011117947", bruk_kid: true, mva_registrert: true, standard_gebyr: 8, epost: "post@firma.no" });
    expect(p.status).toBe(200);
    expect(p.data.kontonr).toBe("86011117947");
    expect((await kall("PATCH", `/api/org/${org}`, ola, { kontonr: "123" })).status).toBe(400);
    const meg = await kall("GET", "/api/meg", ola);
    expect(meg.data.organisasjoner.map((x: any) => x.rolle)).toEqual(["eier"]);
  });

  it("lager kunde og produkt", async () => {
    const k = await kall("POST", `/api/org/${org}/kunder`, ola, { navn: "Kunde AS", orgnr: "974760673", epost: "faktura@kunde.no" });
    expect(k.status).toBe(201);
    expect(k.data.kundenummer).toBe(10001);
    kunde = k.data.id;
    const p = await kall("POST", `/api/org/${org}/produkter`, ola, { navn: "Konsulenttime", enhetspris: 1000, enhet: "time" });
    expect(p.status).toBe(201);
    produkt = p.data.id;
    expect((await kall("GET", `/api/org/${org}/kunder?sok=kunde`, ola)).data).toHaveLength(1);
  });

  it("utkast, forhåndsvisning, utstedelse, betaling og delvis kreditering", async () => {
    const f = await kall("POST", `/api/org/${org}/fakturaer`, ola, {
      kunde_id: kunde,
      gebyr: true,
      linjer: [{ produkt_id: produkt, beskrivelse: "Konsulenttime", antall: 3, enhet: "time", enhetspris: 1000, mva_sats: 25 }],
    });
    expect(f.status).toBe(201);
    expect(f.data.linjer).toHaveLength(2);
    const id = f.data.id;
    // Neste nummer i serien vises før utsendelse; det settes først når fakturaen sendes.
    expect((await kall("GET", `/api/org/${org}`, ola)).data.neste_fakturanummer).toBe(1);
    expect((await kall("GET", `/api/org/${org}/fakturaer/${id}`, ola)).data).toMatchObject({ fakturanummer: null, neste_fakturanummer: 1 });

    const pdf = await kall("GET", `/api/org/${org}/fakturaer/${id}/pdf`, ola);
    expect(pdf.status).toBe(200);
    expect(new TextDecoder().decode(pdf.data.slice(0, 5))).toBe("%PDF-");

    const u = await kall("POST", `/api/org/${org}/fakturaer/${id}/utsted`, ola, {});
    expect(u.status).toBe(200);
    expect(u.data.fakturanummer).toBe(1);
    expect(u.data.sum_inkl_mva).toBe(3760);
    expect(ko.at(-1)).toMatchObject({ type: "send-faktura", faktura_id: id, send_epost: true });

    expect((await kall("PUT", `/api/org/${org}/fakturaer/${id}`, ola, { kunde_id: kunde, linjer: [] })).status).toBe(409);
    expect((await kall("DELETE", `/api/org/${org}/fakturaer/${id}`, ola)).status).toBe(409);

    const idag = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date());
    const b = await kall("POST", `/api/org/${org}/fakturaer/${id}/betalinger`, ola, { belop: 1000, dato: idag });
    expect(b.data.status).toBe("utstedt");

    const linje = (await kall("GET", `/api/org/${org}/fakturaer/${id}`, ola)).data.linjer[0];
    const kn = await kall("POST", `/api/org/${org}/fakturaer/${id}/krediter`, ola, { linjer: [{ linje_id: linje.id, antall: 1 }] });
    expect(kn.status).toBe(201);
    expect(kn.data.fakturanummer).toBe(2);
    expect(kn.data.sum_inkl_mva).toBe(-1250);

    const rest = await kall("POST", `/api/org/${org}/fakturaer/${id}/betalinger`, ola, { belop: 1510, dato: idag });
    expect(rest.data.status).toBe("betalt");

    const detaljer = await kall("GET", `/api/org/${org}/fakturaer/${id}`, ola);
    expect(detaljer.data.betalinger).toHaveLength(2);
    expect(detaljer.data.kreditnotaer).toHaveLength(1);

    const liste = await kall("GET", `/api/org/${org}/fakturaer`, ola);
    expect(liste.data.map((x: any) => x.fakturanummer)).toEqual([2, 1]);
    expect((await kall("GET", `/api/org/${org}`, ola)).data.neste_fakturanummer).toBe(3);
    expect(detaljer.data.neste_fakturanummer).toBeNull();
  });

  it("gjentakende faktura: opprett, kjør nå, stopp", async () => {
    const g = await kall("POST", `/api/org/${org}/gjentakelser`, ola, {
      kunde_id: kunde,
      linjer: [{ beskrivelse: "Abonnement", antall: 1, enhetspris: 500, mva_sats: 25 }],
      intervall: "maaned",
      forfall_dag: 15,
      neste_forfall: "2030-01-15",
    });
    expect(g.status).toBe(201);
    expect(g.data.send_dager_foer).toBe(14);
    const f = await kall("POST", `/api/org/${org}/gjentakelser/${g.data.id}/kjor`, ola);
    expect(f.status).toBe(201);
    expect(f.data.sum_inkl_mva).toBe(625);
    expect(f.data.gjentakelse_id).toBe(g.data.id);
    const etter = (await kall("GET", `/api/org/${org}/gjentakelser`, ola)).data.find((x: any) => x.id === g.data.id);
    expect(etter.neste_forfall).toBe("2030-02-15");
    await kall("PATCH", `/api/org/${org}/gjentakelser/${g.data.id}`, ola, { aktiv: false });
    expect((await kall("POST", `/api/org/${org}/gjentakelser/${g.data.id}/kjor`, ola)).status).toBe(409);
  });

  it("purring av forfalt faktura legges i kø", async () => {
    const f = await kall("POST", `/api/org/${org}/fakturaer`, ola, {
      kunde_id: kunde,
      fakturadato: "2026-01-01",
      forfallsdato: "2026-01-15",
      linjer: [{ beskrivelse: "Gammel jobb", antall: 1, enhetspris: 100, mva_sats: 25 }],
    });
    await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/utsted`, ola, {});
    const p = await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/purring`, ola, { type: "paaminnelse" });
    expect(p.status).toBe(201);
    expect(p.data.utestaende).toBe(125);
    expect(ko.at(-1)).toMatchObject({ type: "send-purring", purring_id: p.data.id });
    expect((await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/purring`, ola, { type: "paaminnelse" })).status).toBe(409);
    const d = await kall("GET", `/api/org/${org}/fakturaer/${f.data.id}`, ola);
    expect(d.data.purringer).toHaveLength(1);
  });

  it("lista: bare de forfalte, og fakturaene fra én måned (kortene på oversikten)", async () => {
    const lag = async (k: Record<string, unknown>) =>
      (await kall("POST", `/api/org/${org}/fakturaer`, ola, { kunde_id: kunde, linjer: [{ beskrivelse: "Jobb", antall: 1, enhetspris: 100, mva_sats: 25 }], ...k })).data.id as string;
    const gammel = await lag({ fakturadato: "2026-01-05", forfallsdato: "2026-01-19" });
    const ny = await lag({});
    const utkast = await lag({ fakturadato: "2026-01-10", forfallsdato: "2026-01-24" });
    for (const id of [gammel, ny]) expect((await kall("POST", `/api/org/${org}/fakturaer/${id}/utsted`, ola, { send_epost: false })).status).toBe(200);
    const liste = async (sporring: string) => (await kall("GET", `/api/org/${org}/fakturaer?${sporring}`, ola)).data as any[];

    // Forfalt: de ubetalte som har passert forfallsdatoen (som feltet forfalt).
    const forfalte = await liste("status=utstedt&type=faktura&forfalt=1");
    expect(forfalte.map((f) => f.id)).toContain(gammel);
    expect(forfalte.map((f) => f.id)).not.toContain(ny);
    expect(forfalte.every((f) => f.forfalt && f.status === "utstedt" && f.type === "faktura")).toBe(true);
    expect((await liste("status=utstedt&type=faktura")).map((f) => f.id)).toEqual(expect.arrayContaining([gammel, ny]));

    // Måned: fakturadatoen i måneden, uten utkastene.
    const januar = await liste("maaned=2026-01");
    expect(januar.map((f) => f.id)).toContain(gammel);
    expect(januar.map((f) => f.id)).not.toContain(utkast);
    expect(januar.map((f) => f.id)).not.toContain(ny);
    expect(januar.every((f) => f.status !== "utkast" && f.fakturadato >= "2026-01-01" && f.fakturadato <= "2026-01-31")).toBe(true);
    expect((await liste("maaned=2025-12")).map((f) => f.id)).not.toContain(gammel);
    for (const feil of ["2026-13", "januar", "2026-1"]) {
      const r = await kall("GET", `/api/org/${org}/fakturaer?maaned=${feil}`, ola);
      expect([r.status, r.data.error]).toEqual([400, "Ugyldig måned"]);
    }
  });

  it("rapporter og CSV-eksport", async () => {
    const res = await kall("GET", `/api/org/${org}/rapporter/reskontro`, ola);
    expect(res.status).toBe(200);
    expect(res.data[0].navn).toBe("Kunde AS");
    expect(res.data[0].utestaende).toBeGreaterThan(0);

    const aar = new Date().getFullYear();
    const mva = await kall("GET", `/api/org/${org}/rapporter/mva?fra=2000-01-01&til=${aar + 1}-12-31`, ola);
    const m25 = mva.data.satser.find((s: any) => s.mva_sats === 25);
    expect(m25.kreditert_mva).toBeLessThan(0);
    expect(m25.mva).toBeCloseTo(m25.grunnlag * 0.25, 1);

    const salg = await kall("GET", `/api/org/${org}/rapporter/salg?aar=${aar}`, ola);
    expect(salg.data).toHaveLength(12);

    const r = await app.request(`/api/org/${org}/eksport/fakturaer.csv?fra=2000-01-01&til=${aar + 1}-12-31`, { headers: { authorization: ola } });
    expect(r.headers.get("content-type")).toContain("text/csv");
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM, så Excel leser UTF-8
    const tekst = new TextDecoder().decode(bytes);
    expect(tekst.startsWith("Nummer;Type;")).toBe(true);
    expect(tekst).toContain(";Kreditnota;");
  });

  it("feil fra databasen blir riktige HTTP-statuser", async () => {
    const f = await kall("POST", `/api/org/${org}/fakturaer`, ola, { kunde_id: kunde, linjer: [] });
    expect((await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/utsted`, ola, {})).status).toBe(400);
    expect((await kall("POST", `/api/org/${org}/fakturaer`, ola, { kunde_id: "ikke-uuid", linjer: [] })).status).toBe(400);
  });

  it("logo: bare PNG/JPG", async () => {
    const r = await app.request(`/api/org/${org}/logo`, { method: "PUT", headers: { authorization: ola, "content-type": "image/gif" }, body: new Uint8Array([0x47, 0x49, 0x46]) });
    expect(r.status).toBe(400);
  });

  it("uten mva: produkter får 0 %", async () => {
    await kall("PATCH", `/api/org/${org}`, ola, { mva_registrert: false });
    const p = await kall("POST", `/api/org/${org}/produkter`, ola, { navn: "Uten mva", enhetspris: 100, mva_sats: 25 });
    expect(p.data.mva_sats).toBe(0);
    await kall("PATCH", `/api/org/${org}`, ola, { mva_registrert: true });
  });

  it("andre brukere ser ingenting", async () => {
    expect((await kall("GET", "/api/meg", per)).data.organisasjoner).toEqual([]);
    expect((await kall("GET", `/api/org/${org}/fakturaer`, per)).data).toEqual([]);
    expect((await kall("GET", `/api/org/${org}`, per)).status).toBe(404);
    expect((await kall("POST", `/api/org/${org}/kunder`, per, { navn: "Inntrenger" })).status).toBe(403);
  });

  it("invitasjon gir medlemskap", async () => {
    const inv = await kall("POST", `/api/org/${org}/invitasjoner`, ola, { epost: "per@server.test", rolle: "les" });
    expect(inv.status).toBe(201);
    const token = inv.data.lenke.split("/").pop();
    expect((await kall("POST", "/api/invitasjoner/aksepter", per, { token })).status).toBe(200);
    expect((await kall("GET", `/api/org/${org}/fakturaer`, per)).data.length).toBeGreaterThan(0);
    expect((await kall("POST", `/api/org/${org}/kunder`, per, { navn: "Les kan ikke skrive" })).status).toBe(403);
    expect((await kall("GET", `/api/org/${org}/medlemmer`, ola)).data).toHaveLength(2);
  });

  it("startnummeret kan settes til den første fakturaen er utstedt", async () => {
    const o = (await kall("POST", "/api/organisasjoner", ola, { navn: "Ny Serie AS", orgnr: "974760673" })).data.id as string;
    await kall("PATCH", `/api/org/${o}`, ola, { kontonr: "86011117947", mva_registrert: true });
    const serie = async () => {
      const d = (await kall("GET", `/api/org/${o}`, ola)).data;
      return [d.neste_fakturanummer, d.kan_sette_startnummer];
    };
    const sett = async (n: unknown, hvem = ola) => {
      const r = await kall("POST", `/api/org/${o}/startnummer`, hvem, { neste_fakturanummer: n });
      return [r.status, r.data?.error];
    };
    expect(await serie()).toEqual([1, true]);
    expect((await sett(1000026, per))[0]).toBe(403);
    expect((await sett(0))[0]).toBe(400);
    expect((await sett("1000026"))[0]).toBe(400);
    expect(await sett(9000001)).toEqual([400, "Startnummeret må være mellom 1 og 9 000 000"]);
    expect(await serie()).toEqual([1, true]);
    expect((await sett(1000026))[0]).toBe(204);
    expect(await serie()).toEqual([1000026, true]);

    const k = (await kall("POST", `/api/org/${o}/kunder`, ola, { navn: "Kunden", epost: "kunden@server.test" })).data.id;
    const f = await kall("POST", `/api/org/${o}/fakturaer`, ola, {
      kunde_id: k,
      fakturadato: "2027-01-05",
      forfallsdato: "2027-01-19",
      linjer: [{ beskrivelse: "Vare", antall: 1, enhetspris: 100, mva_sats: 25 }],
    });
    expect(f.status).toBe(201);
    const id = f.data.id as string;
    const u = await kall("POST", `/api/org/${o}/fakturaer/${id}/utsted`, ola, { send: false });
    expect(u.status).toBe(200);
    expect((await kall("GET", `/api/org/${o}/fakturaer/${id}`, ola)).data.fakturanummer).toBe(1000026);
    expect(await serie()).toEqual([1000027, false]);
    expect(await sett(5)).toEqual([409, "Nummerserien kan ikke endres etter at første faktura er utstedt"]);
    // Slettes den eneste fakturaen (en prøve), går ikke serien tilbake til 1.
    expect((await kall("POST", `/api/org/${o}/fakturaer/${id}/slett`, ola, { grunn: "Prøve" })).status).toBe(200);
    expect(await serie()).toEqual([1000026, true]);
  });
});
