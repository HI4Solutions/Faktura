// API-et for andre systemer (docs/api.md), med en nøkkel (apiNokler.ts) i stedet for innlogging: de
// lager, sender og krediterer fakturaer gjennom organisasjonen, registrerer betaling, og henter det
// som har skjedd med fakturaene. Fakturaene er vanlige fakturaer: samme nummerserie, PDF, EHF, e-post,
// påminnelser og bank som når de lages i appen.
//
// ekstern_id er ID-en i det andre systemet. Den gjør det trygt å prøve igjen etter et brudd på linjen:
// samme ID gir samme faktura, ikke en ny. En nøkkel kommer bare til fakturaene som er laget her, og
// kreditnotaene på dem.
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { erNokkel, hashNokkel } from "./apiNokler.js";
import { alle, en, somNokkel, somSystem, type Db } from "./db.js";
import { hentFaktura, pdfData, pdfFilnavn, sikrePdf } from "./dokument.js";
import { ApiFeil } from "./feil.js";
import { ikkePaa } from "./funksjoner.js";
import { lagPdf } from "./pdf.js";
import { sjekkEhf } from "./peppol.js";
import { kr } from "./regler.js";
import { leggIKo } from "./tjenester.js";

type Nokkel = { nokkel_id: string; org_id: string; navn: string; har_faktura: boolean };
type Ctx = Context<{ Variables: { nokkel: Nokkel } }>;

// ---------------------------------------------------------------------------
// Skjemaer. Ukjente felt avvises, så en skrivefeil i et feltnavn ikke går stille forbi.
// ---------------------------------------------------------------------------

const eksternId = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/, "ID-en kan ha høyst 100 tegn: bokstaver (a–z), tall og . _ : -");
const dato = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "må være ÅÅÅÅ-MM-DD");
const tekst = (maks: number) =>
  z
    .string()
    .trim()
    .max(maks)
    .nullish()
    .transform((v) => v || null);
// Høyst så mange desimaler som databasen har, så ingenting rundes av uten at det synes.
const tall = (desimaler: number, melding: string) =>
  z
    .number()
    .min(-999_999_999)
    .max(999_999_999)
    .refine((n) => Math.abs(n * 10 ** desimaler - Math.round(n * 10 ** desimaler)) < 1e-4, melding);
const belop = tall(2, "Beløpet kan ha høyst to desimaler");

const kundeSkjema = z.strictObject({
  ekstern_id: eksternId,
  type: z.enum(["person", "firma"]),
  navn: z.string().trim().min(1, "Kunden mangler navn").max(200),
  orgnr: z.string().regex(/^\d{9}$/, "Organisasjonsnummeret har ni siffer").nullish(),
  epost: z.string().trim().max(254).email("Ugyldig e-postadresse til kunden").nullish(),
  adresse: tekst(200),
  postnr: tekst(10),
  poststed: tekst(100),
  telefon: tekst(30),
});

const fakturaSkjema = z
  .strictObject({
    ekstern_id: eksternId,
    kunde: kundeSkjema,
    fakturadato: dato.nullish(), // uten: i dag
    forfallsdato: dato.nullish(), // uten: organisasjonens vanlige frist
    periode_fra: dato.nullish(),
    periode_til: dato.nullish(),
    deres_referanse: tekst(100),
    var_referanse: tekst(100),
    notat: tekst(2000), // internt, står ikke på fakturaen
    kommentar: tekst(1000), // står på fakturaen
    linjer: z
      .array(
        z.strictObject({
          beskrivelse: z.string().trim().min(1, "En av linjene mangler beskrivelse").max(1000),
          antall: tall(3, "Antallet kan ha høyst tre desimaler").refine((n) => n !== 0, "Antallet kan ikke være 0"),
          enhet: z.string().trim().min(1).max(20).optional(),
          enhetspris: belop, // eks. mva
          mva_sats: z.number().min(0).max(100),
        }),
      )
      .min(1, "Fakturaen må ha minst én linje")
      .max(500),
    // Summen slik det andre systemet har regnet den. Stemmer den ikke, lages ikke fakturaen.
    sum_inkl_mva: belop,
    send: z.boolean().default(true), // til kunden, som EHF eller e-post
  })
  .refine((f) => !f.fakturadato || !f.forfallsdato || f.forfallsdato >= f.fakturadato, "Forfallsdatoen kan ikke være før fakturadatoen")
  .refine((f) => !f.periode_fra || !f.periode_til || f.periode_til >= f.periode_fra, "Perioden kan ikke slutte før den begynner");
type NyFaktura = z.infer<typeof fakturaSkjema>;

const betalingSkjema = z.strictObject({
  ekstern_ref: eksternId,
  belop,
  dato,
  notat: tekst(500),
});

async function kropp<T extends z.ZodTypeAny>(c: Context, skjema: T): Promise<z.infer<T>> {
  return skjema.parse(await c.req.json().catch(() => ({})));
}

// ---------------------------------------------------------------------------
// Fakturaen slik det andre systemet får den
// ---------------------------------------------------------------------------

// Fakturaene nøkkelen kommer til: de som er laget her, og kreditnotaene på dem.
const EGNE = `f.org_id = $1 and f.status <> 'utkast'
  and (f.ekstern_id is not null
       or exists (select 1 from faktura.fakturaer o where o.id = f.kreditnota_for and o.ekstern_id is not null))`;

const FAKTURA = `
  select f.id, f.ekstern_id, f.type, f.status, f.fakturanummer, f.kreditnota_for, f.kid,
         f.fakturadato, f.forfallsdato, f.periode_fra, f.periode_til, f.deres_referanse, f.var_referanse, f.kommentar,
         f.sum_eks_mva, f.mva, f.sum_inkl_mva, f.betalt_belop, f.refusjon_belop, f.kreditert_belop,
         f.utstedt_at, f.sendt_til, f.sendt_at,
         f.selger - 'logo_sti' - 'farge' as selger, f.kunde,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'beskrivelse', l.beskrivelse, 'antall', l.antall, 'enhet', l.enhet, 'enhetspris', l.enhetspris,
                     'mva_sats', l.mva_sats, 'belop_eks', l.belop_eks, 'mva_belop', l.mva_belop) order by l.rekke, l.opprettet)
                     from faktura.faktura_linjer l where l.faktura_id = f.id), '[]') as linjer,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'id', b.id, 'type', b.type, 'belop', b.belop, 'dato', b.betalt_dato, 'notat', b.notat,
                     'kilde', b.kilde, 'ekstern_ref', case when b.kilde = 'api' then b.ekstern_ref end) order by b.opprettet, b.id)
                     from faktura.betalinger b where b.faktura_id = f.id), '[]') as betalinger,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'type', p.type, 'ny_frist', p.ny_frist, 'sendt_til', p.sendt_til, 'sendt_at', p.sendt_at) order by p.nummer)
                     from faktura.purringer p where p.faktura_id = f.id), '[]') as purringer,
         -- Hvordan det gikk med utsendingen til kunden (sendt_til): EHF-en eller e-posten.
         case when f.sendt_til like 'EHF (%' then
                (select jsonb_build_object('kanal', 'ehf', 'status', e.status, 'detaljer', e.detaljer)
                   from faktura.ehf_sendinger e where e.faktura_id = f.id order by e.opprettet desc limit 1)
              when f.sendt_til is not null then
                (select jsonb_build_object('kanal', 'epost', 'status', m.status, 'detaljer', m.detaljer)
                   from faktura.eposter m where m.faktura_id = f.id and m.purring_id is null and m.til = f.sendt_til
                  order by m.opprettet desc limit 1)
         end as utsending
    from faktura.fakturaer f`;

const finn = async (db: Db, org: string, id: string) => {
  const f = await en(db, `${FAKTURA} where ${EGNE} and f.id = $2`, [org, id]);
  if (!f) throw new ApiFeil(404, "Fant ikke fakturaen");
  return f;
};

// ---------------------------------------------------------------------------
// Kunden og utkastet
// ---------------------------------------------------------------------------

// Samme ID i to forespørsler på en gang: den andre venter til den første er ferdig.
const las = (db: Db, hva: string) => db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [hva]);

// Kunden med ID-en fra det andre systemet. Finnes den ikke, brukes den ene kunden som ser ut til å
// være den samme (organisasjonsnummeret, eller e-postadressen uten org.nr.), så kundene som er her
// fra før, ikke blir doble. Ellers lages kunden. Det som er sendt med, skrives inn; tomme felt
// sletter ikke det som står fra før.
async function lagreKunde(db: Db, org: string, k: NyFaktura["kunde"], ehf: boolean | null): Promise<string> {
  await las(db, `kunde:${org}:${k.ekstern_id}`);
  let id = (await en<{ id: string }>(db, "select id from faktura.kunder where org_id = $1 and ekstern_id = $2", [org, k.ekstern_id]))?.id;
  if (!id && (k.orgnr || k.epost)) {
    const like = await alle<{ id: string }>(
      db,
      `select id from faktura.kunder
        where org_id = $1 and ekstern_id is null and aktiv
          and ${k.orgnr ? "orgnr = $2" : "orgnr is null and lower(epost) = lower($2) and type = $3"}
        limit 2 for update`,
      k.orgnr ? [org, k.orgnr] : [org, k.epost, k.type],
    );
    if (like.length === 1) id = like[0]!.id;
  }
  if (!id) {
    id = (await en<{ id: string }>(db, "insert into faktura.kunder (org_id, type, navn, ekstern_id) values ($1, $2, $3, $4) returning id", [
      org,
      k.type,
      k.navn,
      k.ekstern_id,
    ]))!.id;
  }
  // Adressen er ett felt: en ny gateadresse skal ikke stå sammen med det gamle poststedet. ehf er
  // svaret på om organisasjonsnummeret kan motta EHF; uten svar beholdes det gamle når nummeret er
  // det samme.
  await db.query(
    `update faktura.kunder
        set ekstern_id = $2, type = $3, navn = $4, orgnr = coalesce($5, orgnr), epost = coalesce($6, epost), telefon = coalesce($7, telefon),
            adresse = case when $11 then $8 else adresse end,
            postnr = case when $11 then $9 else postnr end,
            poststed = case when $11 then $10 else poststed end,
            ehf = case when $12::boolean is not null then $12 when $5 is distinct from orgnr and $5 is not null then null else ehf end,
            ehf_sjekket = case when $12::boolean is not null then now() when $5 is distinct from orgnr and $5 is not null then null else ehf_sjekket end
      where id = $1`,
    [id, k.ekstern_id, k.type, k.navn, k.orgnr ?? null, k.epost ?? null, k.telefon, k.adresse, k.postnr, k.poststed,
     Boolean(k.adresse || k.postnr || k.poststed), ehf],
  );
  return id;
}

// Uten makstak: summen er avtalt med det andre systemet (sum_inkl_mva).
async function lagUtkast(db: Db, org: string, b: Omit<NyFaktura, "ekstern_id" | "sum_inkl_mva" | "send"> & { ekstern_id?: string }, ehf: boolean | null): Promise<string> {
  const kunde = await lagreKunde(db, org, b.kunde, ehf);
  const { id } = (await en<{ id: string }>(
    db,
    `insert into faktura.fakturaer (org_id, kunde_id, ekstern_id, fakturadato, forfallsdato, periode_fra, periode_til,
                                    deres_referanse, var_referanse, notat, kommentar)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
    [org, kunde, b.ekstern_id ?? null, b.fakturadato ?? null, b.forfallsdato ?? null, b.periode_fra ?? null, b.periode_til ?? null,
     b.deres_referanse, b.var_referanse, b.notat, b.kommentar],
  ))!;
  for (const [i, l] of b.linjer.entries()) {
    await db.query(
      `insert into faktura.faktura_linjer (org_id, faktura_id, rekke, beskrivelse, antall, enhet, enhetspris, mva_sats)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [org, id, i + 1, l.beskrivelse, l.antall, l.enhet ?? "stk", l.enhetspris, l.mva_sats],
    );
  }
  return id;
}

const likSum = (a: number, b: number) => Math.abs(a - b) < 0.005;

// ---------------------------------------------------------------------------
// Rutene (monteres under /api/v1)
// ---------------------------------------------------------------------------

export function apiV1() {
  const app = new Hono<{ Variables: { nokkel: Nokkel } }>();
  const bruk = <T>(c: Ctx, fn: (db: Db, org: string) => Promise<T>) => {
    const n = c.get("nokkel");
    return somNokkel(n.nokkel_id, (db) => fn(db, n.org_id));
  };
  const id = (c: Ctx) => z.string().uuid().parse(c.req.param("id"));

  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    const nokkel = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    // Oppslaget kjøres før vi vet hvem det er, som registrer_bruker i auth.ts.
    const n = erNokkel(nokkel) ? await somSystem((db) => en<Nokkel>(db, "select * from faktura.bruk_api_nokkel($1)", [hashNokkel(nokkel)])) : undefined;
    if (!n) throw new ApiFeil(401, "Nøkkelen er ugyldig eller trukket tilbake");
    if (!n.har_faktura) throw ikkePaa("faktura");
    c.set("nokkel", n);
    await next();
  });
  app.use("*", bodyLimit({ maxSize: 512 * 1024, onError: () => { throw new ApiFeil(413, "Forespørselen er for stor"); } }));

  // Legger utsendingen i kø. Fakturaen er allerede utstedt, så feiler køen, får det andre systemet
  // likevel fakturaen, med lagt_i_ko: false (og kan prøve igjen).
  async function sendTilKunde(fakturaId: string, valg: { send: boolean; ehf?: boolean; oppgaveId?: string }): Promise<boolean> {
    try {
      await leggIKo({ type: "send-faktura", faktura_id: fakturaId, send_epost: valg.send, ...(valg.ehf === undefined ? {} : { ehf: valg.ehf }) }, undefined, valg.oppgaveId);
      return true;
    } catch (e) {
      console.error(JSON.stringify({ severity: "ERROR", message: "Fakturaen ble ikke lagt i kø", faktura_id: fakturaId, feil: (e as Error).message }));
      return false;
    }
  }

  // Organisasjonen nøkkelen hører til, så det andre systemet kan vise hva det er koblet til.
  app.get("/konto", async (c) =>
    c.json(
      await bruk(c, async (db, org) => ({
        nokkel: c.get("nokkel").navn,
        ...(await en(
          db,
          `select o.id, o.navn, o.orgnr, o.kontonr, o.epost, o.mva_registrert, o.bruk_kid, o.verifisering, o.maks_fakturaer_mnd, o.maks_belop_mnd,
                  o.standard_forfall_dager, o.purring_auto, o.purring_dager, s.neste_fakturanummer,
                  (select count(*)::int from faktura.fakturaer f where f.org_id = o.id and f.fakturanummer is not null) as antall_utstedt,
                  faktura.har_funksjon(o.id, 'ehf')
                    and exists (select 1 from faktura.integrasjoner i where i.org_id = o.id and i.type = 'peppol' and i.status = 'aktiv') as ehf
             from faktura.organisasjoner o join faktura.nummerserier s on s.org_id = o.id
            where o.id = $1`,
          [org],
        )),
      })),
    ),
  );

  // Slik fakturaen blir (PDF), uten at noe lagres.
  app.post("/forhandsvisning", async (c) => {
    const b = await kropp(c, fakturaSkjema);
    const pdf = await bruk(c, async (db, org) => {
      await db.query("savepoint forhandsvisning");
      const utkast = await lagUtkast(db, org, { ...b, ekstern_id: undefined }, null);
      const pdf = await lagPdf(await pdfData(db, await hentFaktura(db, org, utkast)));
      await db.query("rollback to savepoint forhandsvisning");
      return pdf;
    });
    return c.body(Buffer.from(pdf), 200, { "content-type": "application/pdf" });
  });

  // Lager og utsteder fakturaen, og sender den til kunden. Fins ekstern_id fra før, er svaret den
  // fakturaen (200, ikke 201), og den sendes bare hvis den ikke er sendt.
  app.post("/fakturaer", async (c) => {
    const b = await kropp(c, fakturaSkjema);
    const ehf = b.kunde.orgnr ? await sjekkEhf(b.kunde.orgnr) : null;
    const { fakturaId, ny, send } = await bruk(c, async (db, org) => {
      await las(db, `faktura:${org}:${b.ekstern_id}`);
      const finnes = await en(db, "select id, type, sum_inkl_mva, sendt_at from faktura.fakturaer where org_id = $1 and ekstern_id = $2", [org, b.ekstern_id]);
      if (finnes) {
        if (finnes.type !== "faktura" || !likSum(finnes.sum_inkl_mva, b.sum_inkl_mva))
          throw new ApiFeil(409, "ID-en er allerede brukt på en annen faktura i Admin Konsoll");
        return { fakturaId: finnes.id as string, ny: false, send: b.send && !finnes.sendt_at };
      }
      await db.query("select faktura.las_nokkel_org()");
      const utkast = await lagUtkast(db, org, b, ehf);
      const f = await en(db, "select sum_inkl_mva from faktura.utsted($1)", [utkast]);
      if (!likSum(f.sum_inkl_mva, b.sum_inkl_mva))
        throw new ApiFeil(409, `Fakturaen ble på ${kr(f.sum_inkl_mva)} kr i Admin Konsoll, men skulle være på ${kr(b.sum_inkl_mva)} kr. Den er ikke laget.`);
      return { fakturaId: utkast, ny: true, send: b.send };
    });
    // Fakturaens ID som oppgave-ID: legges den i kø to ganger, sendes den én gang.
    const lagtIKo = ny || send ? await sendTilKunde(fakturaId, { send, oppgaveId: fakturaId }) : true;
    return c.json({ faktura: await bruk(c, (db, org) => finn(db, org, fakturaId)), lagt_i_ko: lagtIKo }, ny ? 201 : 200);
  });

  // Alle fakturaene og kreditnotaene, eldst først. etter: fakturanummeret til den siste som er hentet.
  app.get("/fakturaer", async (c) => {
    const q = z
      .strictObject({
        etter: z.coerce.number().int().min(0).default(0),
        antall: z.coerce.number().int().min(1).max(200).default(100),
        ekstern_id: eksternId.optional(),
      })
      .parse(c.req.query());
    const fakturaer = await bruk(c, (db, org) =>
      alle(
        db,
        `${FAKTURA} where ${EGNE} and f.fakturanummer > $2 and ($3::text is null or f.ekstern_id = $3) order by f.fakturanummer limit $4`,
        [org, q.etter, q.ekstern_id ?? null, q.antall + 1],
      ),
    );
    return c.json({ fakturaer: fakturaer.slice(0, q.antall), flere: fakturaer.length > q.antall });
  });

  app.get("/fakturaer/:id", async (c) => c.json({ faktura: await bruk(c, (db, org) => finn(db, org, id(c))) }));

  app.get("/fakturaer/:id/pdf", async (c) => {
    const { data, navn } = await bruk(c, async (db, org) => {
      await finn(db, org, id(c));
      const f = await hentFaktura(db, org, id(c));
      const { sti, data } = await sikrePdf(db, f);
      if (!f.pdf_sti) await db.query("select faktura.marker_sendt($1, $2, null)", [f.id, sti]);
      return { data, navn: pdfFilnavn(f) };
    });
    return c.body(Buffer.from(data), 200, { "content-type": "application/pdf", "content-disposition": `inline; filename="${navn}"` });
  });

  // Sender på nytt. epost: ny adresse til kunden. Kom EHF-en fram (eller venter den på kvittering),
  // sendes den nye på e-post, som i appen.
  app.post("/fakturaer/:id/send", async (c) => {
    const b = await kropp(c, z.strictObject({ epost: z.string().trim().max(254).email("Ugyldig e-postadresse til kunden").nullish() }));
    const ehfLevert = await bruk(c, async (db, org) => {
      await finn(db, org, id(c));
      if (b.epost) await db.query("update faktura.kunder set epost = $2 where id = (select kunde_id from faktura.fakturaer where id = $1)", [id(c), b.epost]);
      const siste = await en(db, "select status from faktura.ehf_sendinger where faktura_id = $1 order by opprettet desc limit 1", [id(c)]);
      return siste?.status === "levert" || siste?.status === "venter";
    });
    const lagtIKo = await sendTilKunde(id(c), { send: true, ehf: !ehfLevert });
    return c.json({ faktura: await bruk(c, (db, org) => finn(db, org, id(c))), lagt_i_ko: lagtIKo });
  });

  // Kreditnota på det som gjenstår av fakturaen, dagens dato. Samme ekstern_id gir samme kreditnota.
  // kreditert: fakturaen slik den er etter kreditnotaen.
  app.post("/fakturaer/:id/krediter", async (c) => {
    const b = await kropp(c, z.strictObject({ ekstern_id: eksternId, send: z.boolean().default(true) }));
    const { fakturaId, ny, send } = await bruk(c, async (db, org) => {
      await finn(db, org, id(c));
      await las(db, `faktura:${org}:${b.ekstern_id}`);
      const finnes = await en(db, "select id, kreditnota_for, sendt_at from faktura.fakturaer where org_id = $1 and ekstern_id = $2", [org, b.ekstern_id]);
      if (finnes) {
        if (finnes.kreditnota_for !== id(c)) throw new ApiFeil(409, "ID-en er allerede brukt på en annen faktura i Admin Konsoll");
        return { fakturaId: finnes.id as string, ny: false, send: b.send && !finnes.sendt_at };
      }
      const kn = await en(db, "select id from faktura.krediter_ekstern($1, $2)", [id(c), b.ekstern_id]);
      return { fakturaId: kn.id as string, ny: true, send: b.send };
    });
    const lagtIKo = ny || send ? await sendTilKunde(fakturaId, { send, oppgaveId: fakturaId }) : true;
    const [faktura, kreditert] = await bruk(c, async (db, org) => [await finn(db, org, fakturaId), await finn(db, org, id(c))]);
    return c.json({ faktura, kreditert, lagt_i_ko: lagtIKo }, ny ? 201 : 200);
  });

  // Betalinger og refusjoner som registreres i det andre systemet. Samme ekstern_ref er samme betaling.
  for (const [sti, funksjon] of [
    ["betalinger", "registrer_betaling"],
    ["refusjoner", "registrer_refusjon"],
  ] as const) {
    app.post(`/fakturaer/:id/${sti}`, async (c) => {
      const b = await kropp(c, betalingSkjema);
      return c.json({
        faktura: await bruk(c, async (db, org) => {
          await finn(db, org, id(c));
          await db.query(`select faktura.${funksjon}($1, $2, $3, $4, 'api', $5)`, [id(c), b.belop, b.dato, b.notat, b.ekstern_ref]);
          return finn(db, org, id(c));
        }),
      });
    });
  }

  // Alt annet slutter her, og ikke i innloggingen til appen.
  app.all("*", () => {
    throw new ApiFeil(404, "Finnes ikke");
  });
  return app;
}
