// KI-assistenter (MCP, docs/mcp.md): Model Context Protocol over Streamable HTTP, uten økter og uten
// SSE-strøm: hver POST til /api/mcp er én JSON-RPC-melding (eller en liste, som i 2025-03-26), og
// svaret er JSON. Assistenten sender tilgangstokenet fra OAuth (oauth.ts), og verktøyene kjører som
// brukeren som koblet den til (somAssistent: RLS og faktura.kan som i appen), i én av organisasjonene
// tilkoblingen gjelder (argumentet organisasjon når den gjelder flere), med tilgangene brukeren
// godkjente. Ingenting sendes til kunder herfra: et utkast sendes av brukeren i appen.
//
// Protokollen er liten (initialize, ping, tools/list og tools/call), så den er skrevet her i stedet
// for å ta inn SDK-et med alle avhengighetene. Assistentene ber om versjonen de kan; de eldre svares
// med samme versjon, de nyere med den nyeste vi har.
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { config } from "./config.js";
import { alle, en, modulKontekst, somAssistent, type Db } from "./db.js";
import { ApiFeil, tilHttp } from "./feil.js";
import { skrivLinjer, type Linje } from "./fakturalinjer.js";
import { ikkePaa, modulFor } from "./funksjoner.js";
import { assistentCors, kreverTilkobling, slaOppTilgangstoken, type Tilgang, type Tilkobling } from "./oauth.js";
import { kjorRapport, rapport, tilgjengelige } from "./rapportmodul.js";

export const VERSJONER = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// ---------------------------------------------------------------------------
// Hjelperne
// ---------------------------------------------------------------------------

type Id = string | number;
class RpcFeil extends Error {
  constructor(public kode: number, melding: string) {
    super(melding);
  }
}
const rpcSvar = (id: Id, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcFeil = (id: Id | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

const dato = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datoen må være ÅÅÅÅ-MM-DD");
const grense = (std: number, maks: number) => z.number().int().min(1).max(maks).optional().describe(`Høyst så mange rader (standard ${std}, høyst ${maks})`);
const forskyvning = z.number().int().min(0).max(100_000).optional().describe("Hopp over så mange rader (for neste side)");
// Søketekst i ILIKE, med % og _ som vanlige tegn.
const sokeord = (s: string) => `%${s.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const lenke = (t: IOrg, sti: string) => `${config.appUrl}${sti}?org=${t.org_id}`;

const UTESTAENDE = "coalesce(f.sum_inkl_mva, 0) - f.kreditert_belop - f.betalt_belop";
const ULIKT_BETALT = "f.status = 'utstedt' and f.type = 'faktura'";
const FORFALT = `${ULIKT_BETALT} and f.forfallsdato < faktura.i_dag()`;
// Fakturert (fakturaene og kreditnotaene, uten utkastene) i måneden og året vi er i (d i nokkeltall).
const I_MAANED = "f.status <> 'utkast' and f.fakturadato >= d.mnd and f.fakturadato < d.neste_mnd";
const I_AAR = "f.status <> 'utkast' and f.fakturadato >= d.aar and f.fakturadato < d.neste_aar";

// Tilkoblingen i organisasjonen verktøyet kjøres i (kallVerktoy velger den blant org_ider).
type IOrg = Tilkobling & { org_id: string };

// Et verktøy: navnet, beskrivelsen for språkmodellen, argumentene (zod), tilgangen det krever, og om
// det bare leser. Verktøyene kjøres i én organisasjon, unntatt de som gjelder hele tilkoblingen
// (hele: list_organisasjoner).
type Verktoy = {
  navn: string;
  tittel: string;
  beskrivelse: string;
  inn: z.ZodObject;
  tilgang: Tilgang;
  leser: boolean;
} & (
  | { hele: true; kjor: (a: any, t: Tilkobling) => Promise<Record<string, unknown>> }
  | { hele?: undefined; kjor: (a: any, t: IOrg) => Promise<Record<string, unknown>> }
);

// Som brukeren, i organisasjonen verktøyet kjøres i: brukeren må fortsatt kunne lese der, og Faktura
// må være slått på. modul: for tilgangen med de egne rollene (som rutene i funksjoner.ts).
function iOrg<T>(t: IOrg, fn: (db: Db) => Promise<T>, modul?: string | null): Promise<T> {
  const kjor = () =>
    somAssistent(t.bruker_id, t.tilkobling_id, async (db) => {
      await db.query("select faktura.krev($1, 'les')", [t.org_id]);
      const har = await en<{ ok: boolean }>(db, "select faktura.har_funksjon($1, 'faktura') as ok", [t.org_id]);
      if (!har?.ok) throw ikkePaa("faktura");
      return fn(db);
    });
  return modul ? modulKontekst.run(modul, kjor) : kjor();
}

// Kunder og utkast: bare der rollen kan lage fakturaer (som faktura.krev(..., 'skriv')).
async function krevSkriv(db: Db, t: IOrg) {
  const k = await en<{ ok: boolean }>(db, "select faktura.kan($1, 'skriv') as ok", [t.org_id]);
  if (!k?.ok)
    throw new ApiFeil(403, "Rollen brukeren har i organisasjonen, kan ikke lage kunder eller fakturaer. Velg en organisasjon der kan_lage_utkast er true (list_organisasjoner).");
}

// ---------------------------------------------------------------------------
// Organisasjonene
// ---------------------------------------------------------------------------

type Org = { id: string; navn: string; orgnr: string | null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Organisasjonene i tilkoblingen som brukeren fortsatt kan lese i, med Faktura slått på.
const organisasjonene = (t: Tilkobling) =>
  somAssistent(t.bruker_id, t.tilkobling_id, (db) =>
    alle<Org>(
      db,
      `select o.id, o.navn, o.orgnr from faktura.organisasjoner o
        where o.id = any($1::uuid[]) and faktura.kan(o.id, 'les') and faktura.har_funksjon(o.id, 'faktura')
        order by o.navn, o.id`,
      [t.org_ider],
    ),
  );

const navnPaa = (o: Org) => `«${o.navn}»${o.orgnr ? ` (org.nr. ${o.orgnr})` : ""}`;
const oppramsing = (orger: Org[]) => orger.map((o) => `${navnPaa(o)}, id ${o.id}`).join("; ");

// Argumentet organisasjon i verktøyene som kjøres i én organisasjon.
const organisasjonArg = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("Organisasjonen verktøyet gjelder: id-en fra list_organisasjoner, organisasjonsnummeret eller navnet");

// Organisasjonen verktøyet kjøres i: id-en, org.nr. (med eller uten mellomrom) eller navnet, blant dem
// tilkoblingen gjelder. Uten argumentet: den ene, når tilkoblingen gjelder én.
async function velgOrganisasjon(t: Tilkobling, verdi?: string): Promise<{ org_id: string } | { feil: string }> {
  if (!verdi && t.org_ider.length === 1) return { org_id: t.org_ider[0] };
  if (verdi && UUID.test(verdi) && t.org_ider.includes(verdi.toLowerCase())) return { org_id: verdi.toLowerCase() };
  const orger = await organisasjonene(t);
  if (!orger.length) return { feil: "Brukeren har ikke lenger tilgang til Faktura i noen av organisasjonene i tilkoblingen." };
  if (!verdi)
    return { feil: `Tilkoblingen gjelder flere organisasjoner. Oppgi organisasjon (id-en, org.nr. eller navnet) – én av: ${oppramsing(orger)}.` };
  const nr = verdi.replace(/\s/g, "");
  const treff = /^\d{9}$/.test(nr) ? orger.filter((o) => o.orgnr === nr) : orger.filter((o) => o.navn.toLowerCase() === verdi.toLowerCase());
  if (treff.length === 1) return { org_id: treff[0].id };
  if (treff.length > 1) return { feil: `Flere av organisasjonene passer. Oppgi id-en – én av: ${oppramsing(treff)}.` };
  return {
    feil: `Organisasjonen er ikke med i tilkoblingen (eller brukeren har ikke tilgang der lenger). Tilkoblingen gjelder: ${oppramsing(orger)}. Skal assistenten få tilgang til flere, kan brukeren koble til på nytt og krysse av for dem.`,
  };
}

// ---------------------------------------------------------------------------
// Verktøyene
// ---------------------------------------------------------------------------

const fakturaSok = z.object({
  status: z
    .enum(["utkast", "utstedt", "betalt", "kreditert"])
    .optional()
    .describe("utkast: ikke sendt ennå; utstedt: sendt og ikke betalt (helt); betalt; kreditert"),
  forfalt: z.boolean().optional().describe("true: bare utstedte fakturaer der forfallsdatoen er passert"),
  kunde_id: z.string().uuid().optional().describe("Bare fakturaene til denne kunden (id fra sok_kunder)"),
  sok: z.string().max(200).optional().describe("Fakturanummeret, eller en del av kundenavnet"),
  fra: dato.optional().describe("Fakturadato fra og med (ÅÅÅÅ-MM-DD)"),
  til: dato.optional().describe("Fakturadato til og med (ÅÅÅÅ-MM-DD)"),
  type: z.enum(["faktura", "kreditnota"]).optional(),
  grense: grense(25, 100),
  forskyvning,
});

const kundeInn = z.object({
  type: z.enum(["firma", "person"]).describe("firma (med org.nr.) eller person (privatkunde)"),
  navn: z.string().trim().min(1).max(200),
  orgnr: z.string().regex(/^\d{9}$/, "Org.nr. er ni sifre").optional().describe("Organisasjonsnummeret, ni sifre uten mellomrom"),
  epost: z.string().trim().email("Ugyldig e-postadresse").max(254).optional().describe("Fakturaen sendes hit når brukeren sender den"),
  telefon: z.string().trim().max(30).optional(),
  adresse: z.string().trim().max(200).optional(),
  postnr: z.string().trim().max(10).optional(),
  poststed: z.string().trim().max(100).optional(),
  land: z.string().length(2).optional().describe("Landkode, f.eks. NO (standard)"),
  deres_referanse: z.string().trim().max(100).optional().describe("Kontaktpersonen hos kunden"),
});

const linjeInn = z.object({
  produkt_id: z.string().uuid().optional().describe("Produktet (id fra sok_produkter): beskrivelsen, prisen, enheten og mva-satsen hentes derfra når de ikke er oppgitt"),
  beskrivelse: z.string().trim().min(1).max(1000).optional().describe("Teksten på linjen (standard: produktets navn)"),
  antall: z.number().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, "Antallet kan ikke være 0"),
  enhetspris: z.number().min(-1_000_000_000).max(1_000_000_000).optional().describe("Pris per enhet i kroner, uten mva (standard: produktets pris)"),
  mva_sats: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Mva-satsen i prosent: 25, 15, 12 eller 0 (standard: produktets, ellers 25). Alltid 0 når organisasjonen ikke er mva-registrert."),
  enhet: z.string().trim().min(1).max(20).optional().describe("F.eks. stk, timer, mnd (standard: produktets, ellers stk)"),
  rabatt_prosent: z.number().gt(0).max(100).optional().describe("Rabatt i prosent av linjen"),
});

const utkastInn = z.object({
  kunde_id: z.string().uuid().describe("Kunden (id fra sok_kunder eller lag_kunde)"),
  linjer: z.array(linjeInn).min(1).max(100),
  fakturadato: dato.optional().describe("Standard: datoen fakturaen sendes"),
  forfallsdato: dato.optional().describe("Standard: organisasjonens betalingsfrist fra fakturadatoen"),
  deres_referanse: z.string().trim().max(100).optional(),
  var_referanse: z.string().trim().max(100).optional(),
  kommentar: z.string().trim().max(1000).optional().describe("Tekst som står på fakturaen"),
  fakturagebyr: z.boolean().optional().describe("true: legg til organisasjonens faste fakturagebyr som egen linje"),
});

const rapportInn = z.object({
  id: z.string().max(100).describe("Rapporten (id fra list_rapporter)"),
  fra: dato.optional().describe("For valget periode: fra og med (standard: den første i denne måneden)"),
  til: dato.optional().describe("For valget periode: til og med (standard: den siste i denne måneden)"),
  aar: z.number().int().min(2000).max(2100).optional().describe("For valgene aar og termin (standard: i år)"),
  termin: z.number().int().min(1).max(6).optional().describe("For valget termin: 1–6, to måneder hver (standard: terminen vi er i)"),
  kjoring: z.string().uuid().optional().describe("Lønnskjøringen, for rapportene som gjelder én kjøring"),
  grense: grense(200, 1000),
});

export const VERKTOY: Verktoy[] = [
  {
    navn: "list_organisasjoner",
    tittel: "Organisasjonene",
    beskrivelse:
      "Organisasjonene assistenten er koblet til, med id (oppgi den, org.nr. eller navnet som organisasjon i de andre verktøyene), navn, org.nr., adresse, om den er mva-registrert, betalingsfristen og fakturagebyret, brukerens rolle og om assistenten kan lage kunder og utkast der (kan_lage_utkast). I tillegg dagens dato og hvilke tilganger tilkoblingen har.",
    inn: z.object({}),
    tilgang: "faktura:les",
    leser: true,
    hele: true,
    kjor: (_a, t) =>
      somAssistent(t.bruker_id, t.tilkobling_id, async (db) => {
        const orger = await alle<{ id: string; kan_skrive: boolean }>(
          db,
          `select o.id, o.navn, o.orgnr, o.type, o.mva_registrert, o.adresse, o.postnr, o.poststed, o.land, o.epost, o.telefon,
                  o.standard_forfall_dager as betalingsfrist_dager, o.standard_gebyr as fakturagebyr, faktura.rolle(o.id) as din_rolle,
                  faktura.kan(o.id, 'skriv') as kan_skrive, s.neste_fakturanummer
             from faktura.organisasjoner o left join faktura.nummerserier s on s.org_id = o.id
            where o.id = any($1::uuid[]) and faktura.kan(o.id, 'les') and faktura.har_funksjon(o.id, 'faktura')
            order by o.navn, o.id`,
          [t.org_ider],
        );
        const d = await en<{ i_dag: string }>(db, "select faktura.i_dag() as i_dag");
        return {
          i_dag: d!.i_dag,
          tilkoblingens_tilganger: t.tilganger,
          organisasjoner: orger.map(({ kan_skrive, ...o }) => ({
            ...o,
            kan_lage_utkast: kan_skrive && t.tilganger.includes("faktura:utkast"),
            lenke: lenke({ ...t, org_id: o.id }, "/"),
          })),
        };
      }),
  },
  {
    navn: "sok_fakturaer",
    tittel: "Søk i fakturaene",
    beskrivelse:
      "Søk i fakturaene og kreditnotaene, nyeste først. Beløp i kroner inkl. mva; utestaende er det som gjenstår å betale av en utstedt faktura. totalt er antallet treff (bruk forskyvning for neste side).",
    inn: fakturaSok,
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: z.infer<typeof fakturaSok>, t) =>
      iOrg(t, async (db) => {
        const vilkar = ["f.org_id = $1"];
        const verdier: unknown[] = [t.org_id];
        const legg = (sql: (n: number) => string, v: unknown) => {
          verdier.push(v);
          vilkar.push(sql(verdier.length));
        };
        if (a.status) legg((n) => `f.status = $${n}`, a.status);
        if (a.type) legg((n) => `f.type = $${n}`, a.type);
        if (a.kunde_id) legg((n) => `f.kunde_id = $${n}`, a.kunde_id);
        if (a.fra) legg((n) => `f.fakturadato >= $${n}::date`, a.fra);
        if (a.til) legg((n) => `f.fakturadato <= $${n}::date`, a.til);
        if (a.forfalt) vilkar.push(FORFALT);
        if (a.sok?.trim()) {
          const nr = /^\d{1,15}$/.test(a.sok.trim()) ? Number(a.sok.trim()) : null;
          verdier.push(sokeord(a.sok), nr);
          vilkar.push(`(coalesce(f.kunde ->> 'navn', k.navn) ilike $${verdier.length - 1} or f.fakturanummer = $${verdier.length}::bigint)`);
        }
        const rader = await alle(
          db,
          `select f.id, f.fakturanummer, f.type, f.status, f.kunde_id, coalesce(f.kunde ->> 'navn', k.navn) as kunde_navn,
                  f.fakturadato, f.forfallsdato, coalesce(f.sum_inkl_mva, faktura.utkast_sum(f.id)) as sum_inkl_mva,
                  f.betalt_belop, f.kreditert_belop,
                  case when ${ULIKT_BETALT} then ${UTESTAENDE} end as utestaende,
                  (${FORFALT}) as forfalt, f.sendt_at, count(*) over () as totalt
             from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id
            where ${vilkar.join(" and ")}
            order by f.fakturanummer desc nulls first, f.opprettet desc
            limit ${a.grense ?? 25} offset ${a.forskyvning ?? 0}`,
          verdier,
        );
        return { totalt: rader[0]?.totalt ?? 0, fakturaer: rader.map(({ totalt: _, ...r }) => r) };
      }),
  },
  {
    navn: "hent_faktura",
    tittel: "Én faktura",
    beskrivelse:
      "Én faktura eller kreditnota med linjene, betalingene, kreditnotaene og purringene, med lenke til fakturaen i Admin Konsoll. Oppgi id eller fakturanummer.",
    inn: z.object({
      id: z.string().uuid().optional(),
      fakturanummer: z.number().int().positive().optional(),
    }),
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: { id?: string; fakturanummer?: number }, t) =>
      iOrg(t, async (db) => {
        if (!a.id && !a.fakturanummer) throw new ApiFeil(400, "Oppgi id eller fakturanummer");
        const f = await en(
          db,
          `select f.id, f.fakturanummer, f.type, f.status, f.kunde_id, coalesce(f.kunde ->> 'navn', k.navn) as kunde_navn,
                  coalesce(f.kunde ->> 'epost', k.epost) as kunde_epost, coalesce(f.kunde ->> 'orgnr', k.orgnr) as kunde_orgnr,
                  f.fakturadato, f.forfallsdato, f.periode_fra, f.periode_til, f.kid, f.deres_referanse, f.var_referanse,
                  f.kommentar, f.notat as internt_notat, f.sum_eks_mva, f.mva,
                  coalesce(f.sum_inkl_mva, faktura.utkast_sum(f.id)) as sum_inkl_mva, f.betalt_belop, f.kreditert_belop,
                  case when ${ULIKT_BETALT} then ${UTESTAENDE} end as utestaende, (${FORFALT}) as forfalt,
                  f.kreditnota_for, f.planlagt_sending, f.sendt_at, f.sendt_til, f.betalt_at
             from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id
            where f.org_id = $1 and ${a.id ? "f.id = $2" : "f.fakturanummer = $2"}`,
          [t.org_id, a.id ?? a.fakturanummer],
        );
        if (!f) throw new ApiFeil(404, "Fant ikke fakturaen");
        // Etter hverandre: én tilkobling tar én spørring om gangen.
        const linjer = await alle(db, "select beskrivelse, antall, enhet, enhetspris, mva_sats, rabatt_prosent, rabatt_belop, belop_eks, mva_belop from faktura.faktura_linjer where faktura_id = $1 order by rekke, opprettet", [f.id]);
        const betalinger = await alle(db, "select type, belop, betalt_dato, kilde from faktura.betalinger where faktura_id = $1 order by betalt_dato, opprettet", [f.id]);
        const kreditnotaer = await alle(db, "select id, fakturanummer, sum_inkl_mva, fakturadato from faktura.fakturaer where kreditnota_for = $1 order by fakturanummer", [f.id]);
        const purringer = await alle(db, "select nummer, type, utestaende, gebyr, ny_frist, sendt_at from faktura.purringer where faktura_id = $1 order by nummer", [f.id]);
        return { ...f, linjer, betalinger, kreditnotaer, purringer, lenke: lenke(t, `/fakturaer/${f.id}`) };
      }),
  },
  {
    navn: "sok_kunder",
    tittel: "Søk i kundene",
    beskrivelse: "Søk i kundene på navn, org.nr., kundenummer eller e-post. Uten søk: alle kundene, sortert på navn.",
    inn: z.object({
      sok: z.string().max(200).optional(),
      bare_aktive: z.boolean().optional().describe("Standard true"),
      grense: grense(25, 100),
      forskyvning,
    }),
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: { sok?: string; bare_aktive?: boolean; grense?: number; forskyvning?: number }, t) =>
      iOrg(t, async (db) => {
        const vilkar = ["k.org_id = $1"];
        const verdier: unknown[] = [t.org_id];
        if (a.bare_aktive ?? true) vilkar.push("k.aktiv");
        if (a.sok?.trim()) {
          verdier.push(sokeord(a.sok), a.sok.trim());
          vilkar.push(`(k.navn ilike $2 or k.epost ilike $2 or k.orgnr = replace($3, ' ', '') or k.kundenummer::text = $3)`);
        }
        const rader = await alle(
          db,
          `select k.id, k.kundenummer, k.type, k.navn, k.orgnr, k.epost, k.telefon, k.adresse, k.postnr, k.poststed, k.land, k.aktiv,
                  k.ehf as kan_motta_ehf, count(*) over () as totalt
             from faktura.kunder k where ${vilkar.join(" and ")}
            order by k.navn, k.kundenummer limit ${a.grense ?? 25} offset ${a.forskyvning ?? 0}`,
          verdier,
        );
        return { totalt: rader[0]?.totalt ?? 0, kunder: rader.map(({ totalt: _, ...r }) => r) };
      }),
  },
  {
    navn: "hent_kunde",
    tittel: "Én kunde",
    beskrivelse: "Én kunde med det utestående, det forfalte, det som er fakturert i år og de siste fakturaene. Oppgi id eller kundenummer.",
    inn: z.object({
      id: z.string().uuid().optional(),
      kundenummer: z.number().int().positive().optional(),
    }),
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: { id?: string; kundenummer?: number }, t) =>
      iOrg(t, async (db) => {
        if (!a.id && !a.kundenummer) throw new ApiFeil(400, "Oppgi id eller kundenummer");
        const k = await en(
          db,
          `select id, kundenummer, type, navn, orgnr, epost, telefon, adresse, postnr, poststed, land, deres_referanse, notat as internt_notat,
                  aktiv, ehf as kan_motta_ehf, makstak
             from faktura.kunder where org_id = $1 and ${a.id ? "id = $2" : "kundenummer = $2"}`,
          [t.org_id, a.id ?? a.kundenummer],
        );
        if (!k) throw new ApiFeil(404, "Fant ikke kunden");
        const sammendrag = await en(
          db,
          `select count(*) filter (where f.status <> 'utkast')::int as antall_fakturaer,
                  count(*) filter (where f.status = 'utkast')::int as antall_utkast,
                  coalesce(sum(${UTESTAENDE}) filter (where ${ULIKT_BETALT}), 0) as utestaende,
                  coalesce(sum(${UTESTAENDE}) filter (where ${FORFALT}), 0) as forfalt,
                  coalesce(sum(f.sum_inkl_mva) filter (where f.status <> 'utkast' and f.fakturadato >= date_trunc('year', faktura.i_dag())::date), 0) as fakturert_i_aar,
                  max(f.fakturadato) filter (where f.status <> 'utkast') as siste_fakturadato
             from faktura.fakturaer f where f.org_id = $1 and f.kunde_id = $2`,
          [t.org_id, k.id],
        );
        const siste = await alle(
          db,
          `select f.id, f.fakturanummer, f.type, f.status, f.fakturadato, f.forfallsdato, coalesce(f.sum_inkl_mva, faktura.utkast_sum(f.id)) as sum_inkl_mva,
                  case when ${ULIKT_BETALT} then ${UTESTAENDE} end as utestaende, (${FORFALT}) as forfalt
             from faktura.fakturaer f where f.org_id = $1 and f.kunde_id = $2
            order by f.fakturanummer desc nulls first, f.opprettet desc limit 10`,
          [t.org_id, k.id],
        );
        return { ...k, ...sammendrag, siste_fakturaer: siste, lenke: lenke(t, "/kunder") };
      }),
  },
  {
    navn: "sok_produkter",
    tittel: "Søk i produktene",
    beskrivelse: "Søk i produktene og tjenestene på navn eller varenummer. Prisene er per enhet uten mva.",
    inn: z.object({
      sok: z.string().max(200).optional(),
      bare_aktive: z.boolean().optional().describe("Standard true"),
      grense: grense(25, 100),
      forskyvning,
    }),
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: { sok?: string; bare_aktive?: boolean; grense?: number; forskyvning?: number }, t) =>
      iOrg(t, async (db) => {
        const vilkar = ["p.org_id = $1"];
        const verdier: unknown[] = [t.org_id];
        if (a.bare_aktive ?? true) vilkar.push("p.aktiv");
        if (a.sok?.trim()) {
          verdier.push(sokeord(a.sok));
          vilkar.push(`(p.navn ilike $2 or p.varenummer ilike $2)`);
        }
        const rader = await alle(
          db,
          `select p.id, p.varenummer, p.navn, p.beskrivelse, p.enhet, p.enhetspris, p.mva_sats, p.aktiv, count(*) over () as totalt
             from faktura.produkter p where ${vilkar.join(" and ")}
            order by p.navn limit ${a.grense ?? 25} offset ${a.forskyvning ?? 0}`,
          verdier,
        );
        return { totalt: rader[0]?.totalt ?? 0, produkter: rader.map(({ totalt: _, ...r }) => r) };
      }),
  },
  {
    navn: "nokkeltall",
    tittel: "Nøkkeltall",
    beskrivelse:
      "Nøkkeltallene for faktureringen i dag: utestående og forfalt (inkl. mva, med antall), fakturert denne måneden og i år (eks. og inkl. mva, med kreditnotaene trukket fra), innbetalt denne måneden og antall utkast.",
    inn: z.object({}),
    tilgang: "faktura:les",
    leser: true,
    kjor: (_a, t) =>
      iOrg(t, async (db) => {
        const n = await en(
          db,
          `with d as (select faktura.i_dag() as i_dag, date_trunc('month', faktura.i_dag())::date as mnd, date_trunc('year', faktura.i_dag())::date as aar),
                p as (select d.*, (d.mnd + interval '1 month')::date as neste_mnd, (d.aar + interval '1 year')::date as neste_aar from d)
           select d.i_dag,
                  coalesce(sum(${UTESTAENDE}) filter (where ${ULIKT_BETALT}), 0) as utestaende,
                  count(*) filter (where ${ULIKT_BETALT})::int as antall_ubetalte,
                  coalesce(sum(${UTESTAENDE}) filter (where ${FORFALT}), 0) as forfalt,
                  count(*) filter (where ${FORFALT})::int as antall_forfalte,
                  coalesce(sum(f.sum_eks_mva) filter (where ${I_MAANED}), 0) as fakturert_maaned_eks_mva,
                  coalesce(sum(f.sum_inkl_mva) filter (where ${I_MAANED}), 0) as fakturert_maaned_inkl_mva,
                  coalesce(sum(f.sum_eks_mva) filter (where ${I_AAR}), 0) as fakturert_i_aar_eks_mva,
                  coalesce(sum(f.sum_inkl_mva) filter (where ${I_AAR}), 0) as fakturert_i_aar_inkl_mva,
                  count(*) filter (where f.status = 'utkast')::int as antall_utkast,
                  (select coalesce(sum(b.belop), 0) from faktura.betalinger b
                    where b.org_id = $1 and b.betalt_dato >= d.mnd and b.betalt_dato < d.neste_mnd) as innbetalt_maaned
             from p d left join faktura.fakturaer f on f.org_id = $1
            group by d.i_dag, d.mnd, d.neste_mnd`,
          [t.org_id],
        );
        return { ...n, valuta: "NOK" };
      }),
  },
  {
    navn: "list_rapporter",
    tittel: "Rapportene",
    beskrivelse:
      "Rapportene tilkoblingen kan kjøre (Faktura, og med tilgangen rapporter:les også Personal, Lønn og Regnskap), med id, navn, beskrivelse og hvilket valg de tar: periode (fra og til), termin (aar og termin 1–6), aar, eller ingen.",
    inn: z.object({}),
    tilgang: "faktura:les",
    leser: true,
    kjor: (_a, t) =>
      iOrg(t, async (db) => {
        const alleRapporter = await tilgjengelige(db, t.org_id);
        return {
          rapporter: alleRapporter
            .filter((r) => r.modul === "faktura" || t.tilganger.includes("rapporter:les"))
            .map((r) => ({ id: r.id, modul: r.modul, navn: r.navn, beskrivelse: r.beskrivelse, valg: r.parameter })),
        };
      }),
  },
  {
    navn: "kjor_rapport",
    tittel: "Kjør en rapport",
    beskrivelse:
      "Kjører en rapport fra list_rapporter. Periode: fra og til (ÅÅÅÅ-MM-DD, standard denne måneden); termin: aar og termin (1–6); aar: aar. Gir kolonnene, radene (avkortet etter grense), summene og perioden.",
    inn: rapportInn,
    tilgang: "faktura:les",
    leser: true,
    kjor: async (a: z.infer<typeof rapportInn>, t) => {
      const def = rapport(a.id);
      if (!def) throw new ApiFeil(404, "Fant ikke rapporten. Bruk list_rapporter.");
      if (def.modul !== "faktura" && !t.tilganger.includes("rapporter:les"))
        throw new ApiFeil(403, "Tilkoblingen har ikke tilgang til rapportene utenom Faktura (rapporter:les). Koble til på nytt og kryss av for rapportene.");
      const { id: _, grense: maks, ...valg } = a;
      const r = await iOrg(t, (db) => kjorRapport(db, t.org_id, def, valg), modulFor(`/rapportmodul/${def.id}`));
      const n = maks ?? 200;
      return {
        id: r.id,
        navn: r.navn,
        modul: r.modul,
        periode: r.periode,
        kolonner: r.kolonner.map((k) => ({ nokkel: k.nokkel, navn: k.navn, type: k.type ?? "tekst" })),
        rader: r.rader.slice(0, n),
        antall_rader: r.rader.length,
        avkortet: r.rader.length > n,
        sum: r.sum,
        ...(r.merknad ? { merknad: r.merknad } : {}),
        lenke: lenke(t, "/rapporter"),
      };
    },
  },
  {
    navn: "lag_kunde",
    tittel: "Ny kunde",
    beskrivelse:
      "Lager en ny kunde. Finnes det allerede en kunde med samme org.nr. (eller samme navn og e-post), lages ingen ny, og den som finnes, kommer tilbake (ny: false). Spør brukeren før du lager noe.",
    inn: kundeInn,
    tilgang: "faktura:utkast",
    leser: false,
    kjor: (a: z.infer<typeof kundeInn>, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const finnes = await en(
          db,
          `select id, kundenummer, type, navn, orgnr, epost from faktura.kunder
            where org_id = $1 and ((orgnr is not null and orgnr = $2) or (lower(navn) = lower($3) and lower(coalesce(epost, '')) = lower(coalesce($4, ''))))
            order by aktiv desc, kundenummer limit 1`,
          [t.org_id, a.orgnr ?? null, a.navn, a.epost ?? null],
        );
        if (finnes) return { ny: false, kunde: finnes, melding: "Kunden finnes allerede; bruk den." };
        const k = await en(
          db,
          `insert into faktura.kunder (org_id, type, navn, orgnr, epost, telefon, adresse, postnr, poststed, land, deres_referanse)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, 'NO'), $11)
           returning id, kundenummer, type, navn, orgnr, epost`,
          [t.org_id, a.type, a.navn, a.orgnr ?? null, a.epost ?? null, a.telefon ?? null, a.adresse ?? null, a.postnr ?? null, a.poststed ?? null, a.land?.toUpperCase() ?? null, a.deres_referanse ?? null],
        );
        return { ny: true, kunde: k };
      }),
  },
  {
    navn: "lag_fakturautkast",
    tittel: "Nytt fakturautkast",
    beskrivelse:
      "Lager et fakturautkast til en kunde. Utkastet sendes IKKE: brukeren ser over og sender det selv i Admin Konsoll (lenken følger med). Beløpene er uten mva per enhet. Spør brukeren før du lager noe, og vis lenken etterpå.",
    inn: utkastInn,
    tilgang: "faktura:utkast",
    leser: false,
    kjor: (a: z.infer<typeof utkastInn>, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        if (a.fakturadato && a.forfallsdato && a.forfallsdato < a.fakturadato) throw new ApiFeil(400, "Forfallsdatoen kan ikke være før fakturadatoen");
        const kunde = await en<{ id: string; navn: string }>(db, "select id, navn from faktura.kunder where id = $1 and org_id = $2", [a.kunde_id, t.org_id]);
        if (!kunde) throw new ApiFeil(404, "Fant ikke kunden. Bruk sok_kunder eller lag_kunde.");
        const linjer = await fyllLinjer(db, t.org_id, a.linjer);
        const f = await en<{ id: string }>(
          db,
          `insert into faktura.fakturaer (org_id, kunde_id, fakturadato, forfallsdato, deres_referanse, var_referanse, kommentar, notat, makstak, opprettet_av)
           values ($1, $2, $3, $4, $5, $6, $7, $8, (select k.makstak from faktura.kunder k where k.id = $2), faktura.bruker_id())
           returning id`,
          [t.org_id, a.kunde_id, a.fakturadato ?? null, a.forfallsdato ?? null, a.deres_referanse ?? null, a.var_referanse ?? null, a.kommentar ?? null,
           `Laget av KI-assistenten «${t.klient_navn}».`],
        );
        await skrivLinjer(db, t.org_id, f!.id, linjer, a.fakturagebyr ?? false);
        const sum = await en<{ sum: number; antall: number }>(
          db,
          "select faktura.utkast_sum($1) as sum, (select count(*)::int from faktura.faktura_linjer where faktura_id = $1) as antall",
          [f!.id],
        );
        return {
          id: f!.id,
          status: "utkast",
          kunde: kunde.navn,
          antall_linjer: sum?.antall ?? a.linjer.length,
          sum_inkl_mva: sum?.sum ?? null,
          lenke: lenke(t, `/fakturaer/${f!.id}`),
          melding: "Utkastet er laget, men ikke sendt. Brukeren ser over og sender det i Admin Konsoll.",
        };
      }),
  },
];

// Linjene fra assistenten: det som mangler, hentes fra produktet, og uten mva-registrering er
// mva-satsen 0 (som i appen, linjer.tsx).
async function fyllLinjer(db: Db, org: string, inn: z.infer<typeof linjeInn>[]): Promise<Linje[]> {
  const o = await en<{ mva_registrert: boolean }>(db, "select mva_registrert from faktura.organisasjoner where id = $1", [org]);
  const ider = [...new Set(inn.map((l) => l.produkt_id).filter((x): x is string => !!x))];
  type Produkt = { id: string; navn: string; enhet: string; enhetspris: number | null; mva_sats: number };
  const produkter = new Map(
    (ider.length ? await alle<Produkt>(db, "select id, navn, enhet, enhetspris, mva_sats from faktura.produkter where org_id = $1 and id = any($2::uuid[])", [org, ider]) : []).map(
      (p) => [p.id, p],
    ),
  );
  return inn.map((l, i) => {
    const p = l.produkt_id ? produkter.get(l.produkt_id) : undefined;
    if (l.produkt_id && !p) throw new ApiFeil(404, `Fant ikke produktet på linje ${i + 1}. Bruk sok_produkter.`);
    const beskrivelse = l.beskrivelse ?? p?.navn;
    const enhetspris = l.enhetspris ?? p?.enhetspris ?? undefined;
    if (!beskrivelse) throw new ApiFeil(400, `Linje ${i + 1} mangler beskrivelse`);
    if (enhetspris === undefined) throw new ApiFeil(400, `Linje ${i + 1} mangler enhetspris${p ? " (produktet har variabel pris)" : ""}`);
    return {
      produkt_id: l.produkt_id ?? null,
      beskrivelse,
      antall: l.antall,
      enhet: l.enhet ?? p?.enhet ?? "stk",
      enhetspris,
      mva_sats: o?.mva_registrert ? (l.mva_sats ?? p?.mva_sats ?? 25) : 0,
      rabatt_prosent: l.rabatt_prosent ?? null,
    };
  });
}

// JSON Schema for argumentene (MCP: inputSchema er et objekt).
function skjemaFor(inn: z.ZodObject): Record<string, unknown> {
  const s = z.toJSONSchema(inn, { target: "draft-7", io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  return { ...s, type: "object" };
}

// Argumentene: med organisasjon (valgfri) for verktøyene som kjøres i én organisasjon.
const INN = new Map(VERKTOY.map((v) => [v.navn, v.hele ? v.inn : v.inn.extend({ organisasjon: organisasjonArg.optional() })]));

// I listen: organisasjon er med, og påkrevd, når tilkoblingen gjelder flere organisasjoner. Gjelder
// den én, trengs den ikke (den godtas likevel).
const SKJEMA_EN = new Map(VERKTOY.map((v) => [v.navn, skjemaFor(v.inn)]));
const SKJEMA_FLERE = new Map(VERKTOY.map((v) => [v.navn, skjemaFor(v.hele ? v.inn : v.inn.extend({ organisasjon: organisasjonArg }))]));

const beskriv = (v: Verktoy, flere: boolean) => ({
  name: v.navn,
  title: v.tittel,
  description: v.beskrivelse,
  inputSchema: (flere ? SKJEMA_FLERE : SKJEMA_EN).get(v.navn),
  annotations: { title: v.tittel, readOnlyHint: v.leser, destructiveHint: false, idempotentHint: v.leser, openWorldHint: false },
});

const TILGANGSNAVN: Record<Tilgang, string> = {
  "faktura:les": "lese fakturaene",
  "faktura:utkast": "lage fakturautkast og kunder",
  "rapporter:les": "lese rapportene i de andre modulene",
};

// ---------------------------------------------------------------------------
// Protokollen
// ---------------------------------------------------------------------------

// Organisasjonene (de ti første ved navn) står i instruksjonene; list_organisasjoner har alle.
async function instruksjoner(t: Tilkobling): Promise<string> {
  const orger = await organisasjonene(t).catch(() => [] as Org[]);
  const kan = t.tilganger.map((x) => TILGANGSNAVN[x]).join(", ");
  const hvor =
    orger.length === 1
      ? ` Du er koblet til organisasjonen ${navnPaa(orger[0])}.`
      : orger.length > 1
        ? ` Du er koblet til ${orger.length} organisasjoner: ${orger.slice(0, 10).map(navnPaa).join(", ")}${orger.length > 10 ? " med flere (list_organisasjoner)" : ""}.`
        : "";
  return [
    `Admin Konsoll er et norsk system for fakturering og administrasjon.${hvor}`,
    ...(orger.length > 1
      ? [
          `Verktøyene gjelder én organisasjon om gangen: oppgi organisasjon (id-en fra list_organisasjoner, org.nr. eller navnet), og spør brukeren når det er uklart hvilken det gjelder.${t.tilganger.includes("faktura:utkast") ? " Kunder og utkast kan bare lages der kan_lage_utkast er true." : ""}`,
        ]
      : []),
    `Tilkoblingen kan: ${kan}.`,
    "Beløp er i norske kroner (NOK). Datoer er ÅÅÅÅ-MM-DD. Fakturaene har status utkast (ikke sendt), utstedt (sendt, ikke betalt), betalt eller kreditert.",
    "Ingenting sendes til kunder herfra: et fakturautkast må brukeren se over og sende selv i Admin Konsoll. Spør brukeren før du lager noe, og vis lenken til utkastet etterpå.",
  ].join("\n");
}

async function kallVerktoy(params: unknown, t: Tilkobling) {
  const p = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).nullish() }).safeParse(params);
  if (!p.success) throw new RpcFeil(-32602, "Invalid params: name is required");
  const v = VERKTOY.find((x) => x.navn === p.data.name);
  if (!v) throw new RpcFeil(-32602, `Unknown tool: ${p.data.name}`);
  const feil = (tekst: string) => ({ content: [{ type: "text", text: tekst }], isError: true });
  if (!t.tilganger.includes(v.tilgang))
    return feil(`Tilkoblingen har ikke tilgang til å ${TILGANGSNAVN[v.tilgang]}. Brukeren kan koble til på nytt fra assistenten og krysse av for det på godkjenningssiden.`);
  const inn = INN.get(v.navn)!.safeParse(p.data.arguments ?? {});
  if (!inn.success) return feil(`Ugyldige argumenter: ${inn.error.issues.map((i) => `${i.path.join(".") || "argumentene"}: ${i.message}`).join("; ")}`);
  try {
    let resultat: Record<string, unknown>;
    if (v.hele) resultat = await v.kjor(inn.data, t);
    else {
      const { organisasjon, ...a } = inn.data as { organisasjon?: string };
      const valgt = await velgOrganisasjon(t, organisasjon);
      if ("feil" in valgt) return feil(valgt.feil);
      resultat = await v.kjor(a, { ...t, org_id: valgt.org_id });
    }
    return { content: [{ type: "text", text: JSON.stringify(resultat) }], structuredContent: resultat };
  } catch (e) {
    const { status, error } = tilHttp(e);
    if (status >= 500) {
      console.error(JSON.stringify({ severity: "ERROR", message: "MCP-verktøyet feilet", verktoy: v.navn, feil: (e as Error).message, stack: (e as Error).stack }));
      return feil("Noe gikk galt i Admin Konsoll. Prøv igjen om litt.");
    }
    return feil(error);
  }
}

async function metode(method: string, params: unknown, t: Tilkobling): Promise<unknown> {
  switch (method) {
    case "initialize": {
      const onsket = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return {
        protocolVersion: typeof onsket === "string" && VERSJONER.includes(onsket) ? onsket : VERSJONER[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "admin-konsoll", title: "Admin Konsoll", version: "1.0.0", websiteUrl: config.appUrl },
        instructions: await instruksjoner(t),
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: VERKTOY.filter((v) => t.tilganger.includes(v.tilgang)).map((v) => beskriv(v, t.org_ider.length > 1)) };
    case "tools/call":
      return kallVerktoy(params, t);
    // Assistenter som spør selv om serveren ikke har dem, får tomme lister.
    case "resources/list":
      return { resources: [] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "prompts/list":
      return { prompts: [] };
    default:
      throw new RpcFeil(-32601, `Method not found: ${method}`);
  }
}

// Én melding: en forespørsel får svar; varsler (uten id) og svar fra assistenten får ikke.
async function behandle(m: unknown, t: Tilkobling): Promise<object | null> {
  if (!m || typeof m !== "object" || Array.isArray(m)) return rpcFeil(null, -32600, "Invalid Request");
  const { id, method, params } = m as { id?: unknown; method?: unknown; params?: unknown };
  if (typeof method !== "string") {
    if ("result" in m || "error" in m) return null; // et svar fra assistenten (vi spør den aldri)
    return rpcFeil(typeof id === "string" || typeof id === "number" ? id : null, -32600, "Invalid Request");
  }
  if (id === undefined) return null;
  if (typeof id !== "string" && typeof id !== "number") return rpcFeil(null, -32600, "Invalid Request: id must be a string or a number");
  try {
    return rpcSvar(id, await metode(method, params, t));
  } catch (e) {
    if (e instanceof RpcFeil) return rpcFeil(id, e.kode, e.message);
    console.error(JSON.stringify({ severity: "ERROR", message: "MCP-forespørselen feilet", metode: method, feil: (e as Error).message, stack: (e as Error).stack }));
    return rpcFeil(id, -32603, "Internal error");
  }
}

// ---------------------------------------------------------------------------
// Ruten (monteres under /api/mcp)
// ---------------------------------------------------------------------------

// Adressen kan limes inn med eller uten / til slutt.
const ADRESSER = new Set(["/api/mcp", "/api/mcp/"]);

export function mcpRuter() {
  const app = new Hono<{ Variables: { tilkobling: Tilkobling } }>();
  app.use("*", assistentCors());
  app.use("*", async (c, next) => {
    if (!ADRESSER.has(c.req.path)) return c.json({ error: "Finnes ikke" }, 404);
    c.header("cache-control", "no-store");
    await next();
  });
  app.use("*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json(rpcFeil(null, -32600, "Request too large"), 413) }));
  // Tokenet først, for alle metodene: uten (gyldig) token svarer vi 401 med veien til OAuth.
  app.use("*", async (c, next) => {
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const t = token ? await slaOppTilgangstoken(token) : undefined;
    if (!t) return kreverTilkobling(c, !!token);
    c.set("tilkobling", t);
    await next();
  });

  // Ingen strøm fra serveren (GET) og ingen økter å avslutte (DELETE).
  const ikkeHer = (c: Context) => {
    c.header("allow", "POST");
    return c.json(rpcFeil(null, -32000, "Method not allowed: use POST"), 405);
  };
  app.on(["GET", "DELETE"], ["/", "/*"], ikkeHer);

  app.on("POST", ["/", "/*"], async (c) => {
    const versjon = c.req.header("mcp-protocol-version");
    if (versjon && !VERSJONER.includes(versjon)) return c.json(rpcFeil(null, -32600, `Unsupported MCP-Protocol-Version: ${versjon}`), 400);
    let kropp: unknown;
    try {
      kropp = JSON.parse(await c.req.text());
    } catch {
      return c.json(rpcFeil(null, -32700, "Parse error"), 400);
    }
    const t = c.get("tilkobling");
    if (Array.isArray(kropp)) {
      if (!kropp.length) return c.json(rpcFeil(null, -32600, "Invalid Request"), 400);
      const svarene: object[] = [];
      for (const m of kropp) {
        const s = await behandle(m, t);
        if (s) svarene.push(s);
      }
      return svarene.length ? c.json(svarene) : c.body(null, 202);
    }
    const s = await behandle(kropp, t);
    return s ? c.json(s) : c.body(null, 202);
  });
  return app;
}
