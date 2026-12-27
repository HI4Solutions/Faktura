// Fakturaer → Innkommende: EHF-fakturaene og kreditnotaene leverandørene har sendt over Peppol
// (ehfMottak.ts, 0139_ehf_mottak.sql). Alle som ser fakturaene, ser dem; de som kan registrere
// betalinger, merker dem som betalt. En faktura er ny til noen har åpnet den.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { config } from "./config.js";
import { alle, en, somBruker, type Db } from "./db.js";
import { ApiFeil } from "./feil.js";
import { lagring, leggIKo } from "./tjenester.js";

const orgId = (c: Context) => z.string().uuid().parse(c.req.param("org"));
const id = (c: Context) => z.string().uuid().parse(c.req.param("id"));
const bruk = <T>(c: Context, fn: (db: Db) => Promise<T>) => somBruker<T>(c.get("bruker").id, fn);

// Feltene i lista (uten linjene).
const LISTE = `id, type, leverandor, leverandor_orgnr, fakturanummer, fakturadato, forfallsdato, valuta, belop, kid, kontonr,
  mottatt, sett is null as ny, betalt, pdf_sti is not null as har_pdf, jsonb_array_length(vedlegg) as vedlegg`;

// Antallet nye og ubetalte, for merkene i menyen og fanen (og alle, så fanen vises når det finnes noen).
const ANTALL = `select count(*)::int as alle, count(*) filter (where sett is null)::int as nye,
  count(*) filter (where type = 'faktura' and betalt is null)::int as ubetalte,
  count(*) filter (where type = 'faktura' and betalt is null and forfallsdato < faktura.i_dag())::int as forfalte
  from faktura.innkommende_fakturaer where org_id = $1`;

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
          fakturaer: await alle(db, `select ${LISTE} from faktura.innkommende_fakturaer where org_id = $1 order by mottatt desc, id limit 1000`, [org]),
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
    const f = await bruk(c, (db) =>
      en(
        db,
        `select i.*, sett is null as ny, b.navn as betalt_av_navn from faktura.innkommende_fakturaer i
           left join faktura.brukere b on b.id = i.betalt_av where i.id = $1 and i.org_id = $2`,
        [id(c), orgId(c)],
      ),
    );
    if (!f) throw new ApiFeil(404, "Fant ikke fakturaen");
    const { xml_sti, pdf_sti, sett_av, betalt_av, varslet, ...rest } = f;
    return c.json({
      ...rest,
      har_pdf: Boolean(pdf_sti),
      har_xml: Boolean(xml_sti),
      vedlegg: (f.vedlegg ?? []).map((v: any, n: number) => ({ n, navn: v.navn, type: v.type, storrelse: v.storrelse, lagret: Boolean(v.sti) })),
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

  return r;
}
