// Fakturaer → Innkommende: EHF-fakturaene og kreditnotaene leverandørene har sendt over Peppol
// (ehfMottak.ts, 0139_ehf_mottak.sql). Alle som ser fakturaene, ser dem; de som kan registrere
// betalinger, merker dem som betalt. En faktura er ny til noen har åpnet den.
//
// Kreditnotaene kobles av seg selv til fakturaene de krediterer (0150_innkommende_kreditering.sql);
// en faktura som er kreditert i sin helhet, er ikke ubetalt. De som kan registrere betalinger,
// kobler og fjerner koblinger for hånd når det ikke traff.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { config } from "./config.js";
import { alle, en, somBruker, type Db } from "./db.js";
import { ApiFeil } from "./feil.js";
import { lagring, leggIKo } from "./tjenester.js";

const orgId = (c: Context) => z.string().uuid().parse(c.req.param("org"));
const id = (c: Context) => z.string().uuid().parse(c.req.param("id"));
const bruk = <T>(c: Context, fn: (db: Db) => Promise<T>) => somBruker<T>(c.get("bruker").id, fn);

// Det som er kreditert av fakturaen, eller det kreditnotaen krediterer av fakturaene (i).
const KREDITERT = `(select coalesce(sum(k.belop), 0) from faktura.innkommende_krediteringer k where k.faktura_id = i.id or k.kreditnota_id = i.id)`;

// Feltene i lista (uten linjene).
const LISTE = `i.id, i.type, i.leverandor, i.leverandor_orgnr, i.fakturanummer, i.fakturadato, i.forfallsdato, i.valuta, i.belop, i.kid,
  i.kontonr, i.mottatt, i.sett is null as ny, i.betalt, i.pdf_sti is not null as har_pdf, jsonb_array_length(i.vedlegg) as vedlegg,
  ${KREDITERT} as kreditert`;

// Antallet nye og ubetalte, for merkene i menyen og fanen (og alle, så fanen vises når det finnes noen).
// Ubetalt: en faktura som ikke er betalt og ikke er kreditert i sin helhet.
const ANTALL = `select count(*)::int as alle, count(*) filter (where ny)::int as nye,
  count(*) filter (where ubetalt)::int as ubetalte,
  count(*) filter (where ubetalt and forfallsdato < faktura.i_dag())::int as forfalte
  from (select i.sett is null as ny, i.forfallsdato,
               i.type = 'faktura' and i.betalt is null and not coalesce(k.kreditert > 0 and k.kreditert >= i.belop, false) as ubetalt
          from faktura.innkommende_fakturaer i
          left join lateral (select sum(x.belop) as kreditert from faktura.innkommende_krediteringer x where x.faktura_id = i.id) k on true
         where i.org_id = $1) a`;

// Koblingene: kreditnotaene som krediterer fakturaen ($1), eller fakturaene kreditnotaen krediterer.
const KREDITERINGER = `select o.id, o.type, o.fakturanummer, o.fakturadato, o.belop as dokument_belop, k.belop, k.automatisk, k.opprettet, b.navn as av
  from faktura.innkommende_krediteringer k
  join faktura.innkommende_fakturaer o on o.id = case when k.faktura_id = $1 then k.kreditnota_id else k.faktura_id end
  left join faktura.brukere b on b.id = k.opprettet_av
 where k.faktura_id = $1 or k.kreditnota_id = $1
 order by k.opprettet, o.fakturanummer`;

// Det fakturaen eller kreditnotaen ($1) kan kobles til for hånd: fra samme leverandør, i samme valuta,
// med noe igjen (ledig), og ikke koblet fra før. Først de den viser til, så de som ikke er betalt,
// de nyeste først.
const KANDIDATER = `select o.id, o.type, o.fakturanummer, o.fakturadato, o.belop, o.betalt,
       case when o.type = 'faktura' then faktura.innkommende_apen(o) else faktura.innkommende_ukoblet(o) end as ledig,
       coalesce(faktura.innkommende_nr(case when i.type = 'faktura' then i.fakturanummer else o.fakturanummer end) in
         (select faktura.innkommende_nr(x)
            from regexp_split_to_table(coalesce(case when i.type = 'faktura' then o.krediterer else i.krediterer end, ''), '\\s*,\\s*') x), false) as viser_til
  from faktura.innkommende_fakturaer i
  join faktura.innkommende_fakturaer o on o.org_id = i.org_id and o.type <> i.type
 where i.id = $1
   and case when i.type = 'faktura' then faktura.innkommende_apen(i) else faktura.innkommende_ukoblet(i) end > 0
   and case when i.type = 'kreditnota' then faktura.innkommende_kan_kobles(i, o) else faktura.innkommende_kan_kobles(o, i) end
   and case when o.type = 'faktura' then faktura.innkommende_apen(o) else faktura.innkommende_ukoblet(o) end > 0
   and not exists (select 1 from faktura.innkommende_krediteringer x
                    where (x.kreditnota_id = i.id and x.faktura_id = o.id) or (x.kreditnota_id = o.id and x.faktura_id = i.id))
 order by viser_til desc, o.betalt is null desc, o.mottatt desc, o.id
 limit 50`;

const filnavn = (f: { leverandor: string; fakturanummer: string | null; type: string }, ext: string) =>
  `${f.type === "kreditnota" ? "Kreditnota" : "Faktura"}${f.fakturanummer ? ` ${f.fakturanummer}` : ""} fra ${f.leverandor}`
    .replace(/[\\/:*?"<>|\r\n]+/g, "-")
    .slice(0, 150) + ext;

export function innkommendeRuter() {
  const r = new Hono();

  // Lista og tellingen, og om organisasjonen tar imot EHF (og når det sist ble sett etter nye).
  r.get("/innkommende", async (c) => {
    const org = orgId(c);
    return c.json(
      await bruk(c, async (db) => {
        await db.query("select faktura.krev($1, 'les')", [org]);
        const k = await en(db, "select status, konfig from faktura.integrasjoner where org_id = $1 and type = 'peppol'", [org]);
        return {
          fakturaer: await alle(db, `select ${LISTE} from faktura.innkommende_fakturaer i where i.org_id = $1 order by i.mottatt desc, i.id limit 1000`, [org]),
          ...(await en(db, ANTALL, [org])),
          mottak: {
            tilkoblet: k?.status === "aktiv",
            paa: k?.status === "aktiv" && k.konfig?.mottak === true,
            ...((await en(db, "select faktura.ehf_mottak_status($1) as s", [org]))?.s ?? {}),
          },
          kan_betale: (await en(db, "select faktura.kan($1, 'bokfor') as k", [org]))!.k,
        };
      }),
    );
  });

  // Tellingen, og om organisasjonen tar imot EHF (da vises fanen også når lista er tom).
  r.get("/innkommende/antall", async (c) =>
    c.json(
      await bruk(c, async (db) => ({
        ...(await en(db, ANTALL, [orgId(c)])),
        mottak: Boolean(
          await en(db, "select 1 from faktura.integrasjoner where org_id = $1 and type = 'peppol' and status = 'aktiv' and konfig->>'mottak' = 'true'", [orgId(c)]),
        ),
      })),
    ),
  );

  // «Se etter nye»: høyst én gang i minuttet.
  r.post("/innkommende/hent", async (c) => {
    const org = orgId(c);
    const bestilt = (await bruk(c, (db) => en<{ b: boolean }>(db, "select faktura.bestill_ehf_mottak($1) as b", [org])))!.b;
    if (bestilt) await leggIKo({ type: "ehf-mottak-hent", org_id: org });
    return c.json({ bestilt });
  });

  r.get("/innkommende/:id", async (c) => {
    const svar = await bruk(c, async (db) => {
      const f = await en(
        db,
        `select i.*, i.sett is null as ny, b.navn as betalt_av_navn, ${KREDITERT} as kreditert from faktura.innkommende_fakturaer i
           left join faktura.brukere b on b.id = i.betalt_av where i.id = $1 and i.org_id = $2`,
        [id(c), orgId(c)],
      );
      if (!f) return null;
      return { f, krediteringer: await alle(db, KREDITERINGER, [f.id]), kandidater: await alle(db, KANDIDATER, [f.id]) };
    });
    if (!svar) throw new ApiFeil(404, "Fant ikke fakturaen");
    const { xml_sti, pdf_sti, sett_av, betalt_av, varslet, kobling_endret, ...rest } = svar.f;
    return c.json({
      ...rest,
      har_pdf: Boolean(pdf_sti),
      har_xml: Boolean(xml_sti),
      vedlegg: (svar.f.vedlegg ?? []).map((v: any, n: number) => ({ n, navn: v.navn, type: v.type, storrelse: v.storrelse, lagret: Boolean(v.sti) })),
      krediteringer: svar.krediteringer,
      kandidater: svar.kandidater,
    });
  });

  // Filene: en adresse som virker i ti minutter. PDF-en vises i appen, de andre lastes ned.
  const fil = async (c: Context, velg: (f: any) => { sti: string | null; navn: string; type?: string; vis?: boolean } | null) => {
    if (!config.fakturaBucket) throw new ApiFeil(503, "Fillagringen er ikke satt opp");
    const f = await bruk(c, (db) => en(db, "select * from faktura.innkommende_fakturaer where id = $1 and org_id = $2", [id(c), orgId(c)]));
    if (!f) throw new ApiFeil(404, "Fant ikke fakturaen");
    const v = velg(f);
    if (!v?.sti) throw new ApiFeil(404, "Fant ikke fila");
    const disposisjon = `${v.vis ? "inline" : "attachment"}; filename="${v.navn.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(v.navn)}`;
    return c.json({ url: await lagring.signertUrl(config.fakturaBucket, v.sti, 10, undefined, { disposisjon, type: v.type }), navn: v.navn });
  };
  r.get("/innkommende/:id/pdf", (c) => fil(c, (f) => ({ sti: f.pdf_sti, navn: filnavn(f, ".pdf"), type: "application/pdf", vis: c.req.query("last_ned") === undefined })));
  r.get("/innkommende/:id/xml", (c) => fil(c, (f) => ({ sti: f.xml_sti, navn: filnavn(f, ".xml"), type: "application/xml" })));
  r.get("/innkommende/:id/vedlegg/:n", (c) =>
    fil(c, (f) => {
      const v = (f.vedlegg ?? [])[z.coerce.number().int().min(0).max(1000).parse(c.req.param("n"))];
      return v ? { sti: v.sti, navn: v.navn, type: v.type } : null;
    }),
  );

  r.post("/innkommende/:id/sett", async (c) => {
    await bruk(c, (db) => db.query("select faktura.innkommende_sett($1)", [id(c)]));
    return c.body(null, 204);
  });

  // Betalt (dato), eller ikke betalt likevel (null).
  r.post("/innkommende/:id/betalt", async (c) => {
    const { dato } = z
      .object({ dato: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Ugyldig dato").nullable() })
      .parse(await c.req.json().catch(() => ({})));
    await bruk(c, async (db) => {
      if (!(await en(db, "select 1 from faktura.innkommende_fakturaer where id = $1 and org_id = $2", [id(c), orgId(c)]))) throw new ApiFeil(404, "Fant ikke fakturaen");
      await db.query("select faktura.innkommende_betalt($1, $2)", [id(c), dato]);
    });
    return c.json({ betalt: dato });
  });

  // Koble kreditnotaen til fakturaen for hånd (i hvilken som helst rekkefølge), med beløpet; uten
  // beløp så mye som går. Da kobles ikke kreditnotaen av seg selv lenger.
  r.post("/innkommende/:id/kobling", async (c) => {
    const { med, belop } = z
      .object({ med: z.string().uuid(), belop: z.number().positive("Beløpet må være over 0").max(1e11).nullable().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const koblet = await bruk(c, async (db) => {
      if (!(await en(db, "select 1 from faktura.innkommende_fakturaer where id = $1 and org_id = $2", [id(c), orgId(c)]))) throw new ApiFeil(404, "Fant ikke fakturaen");
      return (await en<{ b: number }>(db, "select faktura.innkommende_koble($1, $2, $3) as b", [id(c), med, belop ?? null]))!.b;
    });
    return c.json({ belop: koblet }, 201);
  });

  // Fjern en kobling som er feil.
  r.delete("/innkommende/:id/kobling/:med", async (c) => {
    const med = z.string().uuid().parse(c.req.param("med"));
    await bruk(c, async (db) => {
      if (!(await en(db, "select 1 from faktura.innkommende_fakturaer where id = $1 and org_id = $2", [id(c), orgId(c)]))) throw new ApiFeil(404, "Fant ikke fakturaen");
      await db.query("select faktura.innkommende_fjern_kobling($1, $2)", [id(c), med]);
    });
    return c.body(null, 204);
  });

  return r;
}
