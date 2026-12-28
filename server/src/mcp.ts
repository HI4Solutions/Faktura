// KI-assistenter (MCP, docs/mcp.md): Model Context Protocol over Streamable HTTP, uten økter og uten
// SSE-strøm: hver POST til /api/mcp er én JSON-RPC-melding (eller en liste, som i 2025-03-26), og
// svaret er JSON. Assistenten sender tilgangstokenet fra OAuth (oauth.ts), og verktøyene kjører som
// brukeren som koblet den til (somAssistent: RLS og faktura.kan som i appen), i én av organisasjonene
// tilkoblingen gjelder (argumentet organisasjon når den gjelder flere), med tilgangene brukeren
// godkjente. Med faktura:utkast lager og endrer assistenten kunder, produkter og utkast. Med
// faktura:send gjør den resten av arbeidet: utsteder og sender fakturaer, krediterer, sender
// påminnelser, lager gjentakende fakturaer og registrerer betalinger, med de samme funksjonene i
// databasen og den samme køen som appen. Hver utsending telles (faktura.mcp_utsending, høyst 100 i
// døgnet per tilkobling). Uten faktura:send sendes ingenting herfra: utkastet sendes av brukeren i appen.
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
import { TILGANGER, assistentCors, kreverTilkobling, slaOppTilgangstoken, type Tilgang, type Tilkobling } from "./oauth.js";
import { sjekkEhf } from "./peppol.js";
import { kjorRapport, rapport, tilgjengelige } from "./rapportmodul.js";
import { leggIKo, type Oppgave } from "./tjenester.js";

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

// En gjentakende faktura med kunden og beløpet per faktura uten mva (som utstedelsen regner linjene,
// faktura.linje_netto; antallet er 1 når det mangler, som i faktura.lag_fra_gjentakelse).
const GJENTAKELSE = `
  select g.id, g.kunde_id, k.navn as kunde_navn, g.intervall, g.forfall_dag, g.neste_forfall, g.neste_dato as neste_sending,
         g.send_dager_foer, g.slutt_dato, g.aktiv, g.deres_referanse, g.kommentar, g.linjer,
         (select coalesce(sum(round(faktura.linje_netto(coalesce((l ->> 'antall')::numeric, 1), (l ->> 'enhetspris')::numeric,
                                                        (l ->> 'rabatt_prosent')::numeric, (l ->> 'rabatt_belop')::numeric), 2)), 0)
            from jsonb_array_elements(g.linjer) l) as sum_eks_mva,
         g.siste_faktura_id, count(*) over () as totalt
    from faktura.gjentakelser g join faktura.kunder k on k.id = g.kunde_id`;
const hentGjentakelse = async (db: Db, id: string) => {
  const g = await en(db, `${GJENTAKELSE} where g.id = $1`, [id]);
  if (g) delete g.totalt;
  return g;
};

// Kunden som verktøyene gir tilbake.
const KUNDEFELT = "id, kundenummer, type, navn, orgnr, epost, telefon, adresse, postnr, poststed, land, deres_referanse, aktiv, ehf as kan_motta_ehf";
const PRODUKTFELT = "id, varenummer, navn, beskrivelse, enhet, enhetspris, mva_sats, aktiv";

// Tilkoblingen i organisasjonen verktøyet kjøres i (kallVerktoy velger den blant org_ider).
type IOrg = Tilkobling & { org_id: string };

// Et verktøy: navnet, beskrivelsen for språkmodellen, argumentene (zod), tilgangen det krever, og om
// det bare leser. Verktøyene kjøres i én organisasjon, unntatt de som gjelder hele tilkoblingen
// (hele: list_organisasjoner). merke: hintene til assistenten (MCP-annotasjonene) for verktøyene som
// skriver: om det som gjøres, ikke kan gjøres om (destruktiv), om samme kall to ganger ikke gjør mer
// enn ett (idempotent), og om det når noen utenfor Admin Konsoll, som kundene (ytre).
type Verktoy = {
  navn: string;
  tittel: string;
  beskrivelse: string;
  inn: z.ZodObject;
  tilgang: Tilgang;
  leser: boolean;
  merke?: { destruktiv?: boolean; idempotent?: boolean; ytre?: boolean };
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

// Kunder, produkter og utkast: bare der rollen kan lage fakturaer (som faktura.krev(..., 'skriv')).
async function krevSkriv(db: Db, t: IOrg) {
  const k = await en<{ ok: boolean }>(db, "select faktura.kan($1, 'skriv') as ok", [t.org_id]);
  if (!k?.ok)
    throw new ApiFeil(403, "Rollen brukeren har i organisasjonen, kan ikke lage kunder eller fakturaer. Velg en organisasjon der kan_lage_utkast er true (list_organisasjoner).");
}

// Sendingen: bare der rollen kan sende fakturaer (funksjonene i databasen sjekker det også). Betalingene
// krever bokføring (registrer_betaling).
async function krevSende(db: Db, t: IOrg, handling: "utsted" | "bokfor" = "utsted") {
  const k = await en<{ ok: boolean }>(db, "select faktura.kan($1, $2) as ok", [t.org_id, handling]);
  if (!k?.ok)
    throw new ApiFeil(
      403,
      `Rollen brukeren har i organisasjonen, kan ikke ${handling === "utsted" ? "sende fakturaer" : "registrere betalinger"}. Velg en organisasjon der kan_sende er true (list_organisasjoner).`,
    );
}

// Gjentakende fakturaer er en egen funksjon (funksjoner.ts).
async function krevGjentakende(db: Db, t: IOrg) {
  const har = await en<{ ok: boolean }>(db, "select faktura.har_funksjon($1, 'gjentakende') as ok", [t.org_id]);
  if (!har?.ok) throw ikkePaa("gjentakende");
}

// Kan kunden ta imot EHF? Slås opp i PEPPOL når kunden lagres med (nytt) org.nr., som i appen (medEhf i
// api.ts), så en faktura som sendes med en gang, går riktig vei. Ukjent svar: workeren sjekker senere.
async function medEhf<K extends { id: string; orgnr: string | null; land?: string | null }>(t: IOrg, k: K): Promise<K> {
  if (!k.orgnr || (k.land && k.land !== "NO")) return k;
  const ja = await sjekkEhf(k.orgnr).catch(() => null);
  if (ja === null) return k;
  return (
    (await iOrg(t, (db) => en<K>(db, `update faktura.kunder set ehf = $3, ehf_sjekket = now() where id = $1 and org_id = $2 returning ${KUNDEFELT}`, [k.id, t.org_id, ja]))) ?? k
  );
}

// Hver utsending fra assistenten telles i samme transaksjon (0149): bare med faktura:send, og høyst 100
// i døgnet. Feiler den, rulles utsendingen tilbake.
type Utsending = "faktura" | "paa_nytt" | "kreditnota" | "purring" | "gjentakelse";
const tellUtsending = (db: Db, t: IOrg, type: Utsending, ref: string) => db.query("select faktura.mcp_utsending($1, $2, $3)", [t.org_id, type, ref]);

// Utsendingen legges i kø når transaksjonen er lagret (workeren leser fakturaen). Feiler køen, står
// fakturaen likevel: svaret sier fra, og den kan sendes på nytt.
async function iKo(o: Oppgave, oppgaveId?: string): Promise<boolean> {
  try {
    await leggIKo(o, undefined, oppgaveId);
    return true;
  } catch (e) {
    console.error(JSON.stringify({ severity: "ERROR", message: "Utsendingen fra KI-assistenten ble ikke lagt i kø", type: o.type, feil: (e as Error).message }));
    return false;
  }
}

// Hvordan kunden får fakturaen: som EHF når kunden kan ta imot det og organisasjonen sender EHF (som
// workeren, ehfSending.ts), ellers på e-post. null: ingen av delene, og fakturaen kommer ikke fram.
type Kanal = { kanal: "ehf" | "epost" | null; epost: string | null };
async function kanal(db: Db, org: string, kundeId: string): Promise<Kanal> {
  const k = await en<{ epost: string | null; ehf: boolean }>(
    db,
    `select k.epost, coalesce(k.ehf, false) and k.orgnr is not null and exists (
              select 1 from faktura.integrasjoner i
               where i.org_id = k.org_id and i.type = 'peppol' and i.status = 'aktiv' and faktura.har_funksjon(i.org_id, 'ehf')
                 and coalesce(i.konfig ->> 'sender', 'true') <> 'false') as ehf
       from faktura.kunder k where k.id = $1 and k.org_id = $2`,
    [kundeId, org],
  );
  return { kanal: k?.ehf ? "ehf" : k?.epost ? "epost" : null, epost: k?.epost ?? null };
}
const tilKunden = (k: Kanal) => (k.kanal === "ehf" ? "som EHF" : `på e-post til ${k.epost}`);

// Fakturaen verktøyet gjelder (id eller fakturanummer), låst for assistenten: to kall samtidig på samme
// faktura venter på hverandre, så sjekkene i verktøyene holder (funksjonene i databasen låser selv).
const fakturaRef = {
  id: z.string().uuid().optional().describe("Fakturaen (id fra sok_fakturaer eller lag_fakturautkast)"),
  fakturanummer: z.number().int().positive().optional().describe("Eller fakturanummeret (utkastene har ikke nummer)"),
};
type FakturaRef = { id?: string; fakturanummer?: number };
type FakturaRad = {
  id: string;
  fakturanummer: number | null;
  type: "faktura" | "kreditnota";
  status: "utkast" | "utstedt" | "betalt" | "kreditert";
  kunde_id: string;
  kunde_navn: string;
  fakturadato: string | null;
  forfallsdato: string | null;
  sum_inkl_mva: number | null;
  betalt_belop: number;
  kreditert_belop: number;
  sendt_at: string | null;
};
async function finnFaktura(db: Db, t: IOrg, a: FakturaRef): Promise<FakturaRad> {
  if (!a.id && !a.fakturanummer) throw new ApiFeil(400, "Oppgi id eller fakturanummer");
  const ref = await en<{ id: string }>(db, `select id from faktura.fakturaer where org_id = $1 and ${a.id ? "id = $2" : "fakturanummer = $2"}`, [
    t.org_id,
    a.id ?? a.fakturanummer,
  ]);
  if (!ref) throw new ApiFeil(404, "Fant ikke fakturaen");
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp_faktura:${ref.id}`]);
  return (await en<FakturaRad>(
    db,
    `select f.id, f.fakturanummer, f.type, f.status, f.kunde_id, coalesce(f.kunde ->> 'navn', k.navn) as kunde_navn, f.fakturadato, f.forfallsdato,
            coalesce(f.sum_inkl_mva, faktura.utkast_sum(f.id)) as sum_inkl_mva, f.betalt_belop, f.kreditert_belop, f.sendt_at
       from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id where f.id = $1`,
    [ref.id],
  ))!;
}

// Fakturaen kort, etter det som er gjort med den.
const fakturaKort = (db: Db, id: string) =>
  en(
    db,
    `select f.id, f.fakturanummer, f.type, f.status, coalesce(f.kunde ->> 'navn', k.navn) as kunde_navn, f.fakturadato, f.forfallsdato, f.kid,
            coalesce(f.sum_inkl_mva, faktura.utkast_sum(f.id)) as sum_inkl_mva, f.betalt_belop, f.kreditert_belop,
            case when ${ULIKT_BETALT} then ${UTESTAENDE} end as utestaende
       from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id where f.id = $1`,
    [id],
  );

// update med feltene som er med: undefined står som før, null tømmer feltet.
function settFelt(felt: Record<string, unknown>, start: number) {
  const navn = Object.keys(felt).filter((k) => felt[k] !== undefined);
  return { sql: navn.map((k, i) => `${k} = $${i + start}`), verdier: navn.map((k) => felt[k]) };
}

// Hvor lenge siden, i hele minutter (minst 1), for meldingene om noe som nettopp er gjort.
const minutter = (m: number) => `${Math.max(1, Math.round(m))} minutt${Math.max(1, Math.round(m)) === 1 ? "" : "er"}`;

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

// Feltene i endre_kunde, endre_produkt og endre_fakturautkast: det som ikke er med, står som før, og
// null tømmer feltet.
const tomt = <T extends z.ZodType>(s: T) => s.nullable().optional();

const kundeEndring = z.object({
  id: z.string().uuid().describe("Kunden (id fra sok_kunder)"),
  type: kundeInn.shape.type.optional(),
  navn: kundeInn.shape.navn.optional(),
  orgnr: tomt(z.string().regex(/^\d{9}$/, "Org.nr. er ni sifre")).describe("Organisasjonsnummeret, ni sifre uten mellomrom (null fjerner det)"),
  epost: tomt(z.string().trim().email("Ugyldig e-postadresse").max(254)).describe("Fakturaene sendes hit"),
  telefon: tomt(z.string().trim().max(30)),
  adresse: tomt(z.string().trim().max(200)),
  postnr: tomt(z.string().trim().max(10)),
  poststed: tomt(z.string().trim().max(100)),
  land: z.string().length(2).optional().describe("Landkode, f.eks. NO"),
  deres_referanse: tomt(z.string().trim().max(100)).describe("Kontaktpersonen hos kunden"),
  aktiv: z.boolean().optional().describe("false: kunden er ikke i bruk lenger (vises ikke i søket, og gjentakende fakturaer til den stopper)"),
});

const produktInn = z.object({
  navn: z.string().trim().min(1).max(200),
  varenummer: z.string().trim().min(1).max(50).optional(),
  beskrivelse: z.string().trim().max(2000).optional(),
  enhet: z.string().trim().min(1).max(20).optional().describe("F.eks. stk, timer, mnd (standard stk)"),
  enhetspris: z.number().min(-1_000_000_000).max(1_000_000_000).optional().describe("Pris per enhet i kroner, uten mva. Utelatt: variabel pris, som oppgis på hver faktura."),
  mva_sats: z.number().min(0).max(100).optional().describe("Mva-satsen i prosent: 25, 15, 12 eller 0 (standard 25)"),
});

const produktEndring = z.object({
  id: z.string().uuid().describe("Produktet (id fra sok_produkter)"),
  navn: produktInn.shape.navn.optional(),
  varenummer: tomt(z.string().trim().min(1).max(50)),
  beskrivelse: tomt(z.string().trim().max(2000)),
  enhet: produktInn.shape.enhet,
  enhetspris: tomt(z.number().min(-1_000_000_000).max(1_000_000_000)).describe("Pris per enhet i kroner, uten mva (null: variabel pris)"),
  mva_sats: produktInn.shape.mva_sats,
  aktiv: z.boolean().optional().describe("false: produktet er ikke i bruk lenger"),
});

const utkastEndring = z.object({
  id: z.string().uuid().describe("Utkastet (id fra lag_fakturautkast eller sok_fakturaer med status utkast)"),
  kunde_id: z.string().uuid().optional(),
  linjer: z.array(linjeInn).min(1).max(100).optional().describe("Alle linjene: de erstatter dem som er der"),
  fakturagebyr: z.boolean().optional().describe("true: med organisasjonens faste fakturagebyr; false: uten (utelatt: som før)"),
  fakturadato: tomt(dato).describe("null: datoen fakturaen sendes"),
  forfallsdato: tomt(dato).describe("null: organisasjonens betalingsfrist fra fakturadatoen"),
  deres_referanse: tomt(z.string().trim().max(100)),
  var_referanse: tomt(z.string().trim().max(100)),
  kommentar: tomt(z.string().trim().max(1000)).describe("Tekst som står på fakturaen"),
});

const INTERVALL = z.enum(["maaned", "kvartal", "aar"]).describe("Hvor ofte: maaned, kvartal eller aar");
const gjentakelseInn = z.object({
  kunde_id: z.string().uuid().describe("Kunden (id fra sok_kunder eller lag_kunde)"),
  linjer: z.array(linjeInn).min(1).max(100).describe("Linjene på hver faktura"),
  intervall: INTERVALL,
  forste_forfall: dato.describe("Forfallsdatoen for den første fakturaen (ÅÅÅÅ-MM-DD, i dag eller senere). De neste forfaller samme dag i måneden."),
  forfall_dag: z.number().int().min(1).max(31).optional().describe("Dagen i måneden fakturaene forfaller (31: den siste). Standard: dagen i forste_forfall."),
  send_dager_foer: z.number().int().min(0).max(60).optional().describe("Hvor mange dager før forfall hver faktura sendes (standard: organisasjonens valg)"),
  slutt_dato: dato.optional().describe("Ingen fakturaer forfaller etter denne datoen (utelatt: til den stoppes)"),
  deres_referanse: z.string().trim().max(100).optional(),
  kommentar: z.string().trim().max(1000).optional().describe("Tekst som står på hver faktura"),
});
const gjentakelseEndring = z.object({
  id: z.string().uuid().describe("Den gjentakende fakturaen (id fra list_gjentakende_fakturaer)"),
  aktiv: z.boolean().optional().describe("false: stopp den (ingen flere fakturaer); true: start den igjen"),
  linjer: z.array(linjeInn).min(1).max(100).optional().describe("Alle linjene: de erstatter dem som er der"),
  intervall: INTERVALL.optional(),
  neste_forfall: dato.optional().describe("Forfallsdatoen for den neste fakturaen (i dag eller senere)"),
  forfall_dag: z.number().int().min(1).max(31).optional().describe("Dagen i måneden fakturaene forfaller (31: den siste). Standard: dagen i neste_forfall når det endres."),
  send_dager_foer: z.number().int().min(0).max(60).optional().describe("Hvor mange dager før forfall hver faktura sendes"),
  slutt_dato: tomt(dato).describe("null: ingen sluttdato"),
  deres_referanse: tomt(z.string().trim().max(100)),
  kommentar: tomt(z.string().trim().max(1000)),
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
      "Organisasjonene assistenten er koblet til, med id (oppgi den, org.nr. eller navnet som organisasjon i de andre verktøyene), navn, org.nr., adresse, om den er mva-registrert, betalingsfristen og fakturagebyret, brukerens rolle, om assistenten kan lage kunder, produkter og utkast der (kan_lage_utkast), og om den kan sende fakturaer, kreditnotaer og påminnelser og registrere betalinger der (kan_sende). I tillegg dagens dato og hvilke tilganger tilkoblingen har.",
    inn: z.object({}),
    tilgang: "faktura:les",
    leser: true,
    hele: true,
    kjor: (_a, t) =>
      somAssistent(t.bruker_id, t.tilkobling_id, async (db) => {
        const orger = await alle<{ id: string; kan_skrive: boolean; kan_utstede: boolean }>(
          db,
          `select o.id, o.navn, o.orgnr, o.type, o.mva_registrert, o.adresse, o.postnr, o.poststed, o.land, o.epost, o.telefon,
                  o.standard_forfall_dager as betalingsfrist_dager, o.standard_gebyr as fakturagebyr, faktura.rolle(o.id) as din_rolle,
                  faktura.kan(o.id, 'skriv') as kan_skrive, faktura.kan(o.id, 'utsted') as kan_utstede, s.neste_fakturanummer
             from faktura.organisasjoner o left join faktura.nummerserier s on s.org_id = o.id
            where o.id = any($1::uuid[]) and faktura.kan(o.id, 'les') and faktura.har_funksjon(o.id, 'faktura')
            order by o.navn, o.id`,
          [t.org_ider],
        );
        const d = await en<{ i_dag: string }>(db, "select faktura.i_dag() as i_dag");
        return {
          i_dag: d!.i_dag,
          tilkoblingens_tilganger: t.tilganger,
          organisasjoner: orger.map(({ kan_skrive, kan_utstede, ...o }) => ({
            ...o,
            kan_lage_utkast: kan_skrive && t.tilganger.includes("faktura:utkast"),
            kan_sende: kan_utstede && t.tilganger.includes("faktura:send"),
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
      "Én faktura eller kreditnota med linjene (med id, for krediter_faktura), betalingene, kreditnotaene og purringene, med lenke til fakturaen i Admin Konsoll. Oppgi id eller fakturanummer.",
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
        const linjer = await alle(
          db,
          "select id, produkt_id, beskrivelse, antall, enhet, enhetspris, mva_sats, rabatt_prosent, rabatt_belop, belop_eks, mva_belop from faktura.faktura_linjer where faktura_id = $1 order by rekke, opprettet",
          [f.id],
        );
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
    navn: "list_gjentakende_fakturaer",
    tittel: "De gjentakende fakturaene",
    beskrivelse:
      "De gjentakende fakturaene: kunden, linjene, beløpet per faktura (eks. mva), hvor ofte, neste forfall og når den neste sendes (neste_sending), sluttdatoen og om de er i gang (aktiv). Workeren lager og sender dem av seg selv.",
    inn: z.object({
      kunde_id: z.string().uuid().optional().describe("Bare den gjentakende faktureringen til denne kunden"),
      bare_aktive: z.boolean().optional().describe("Standard true: bare de som er i gang"),
      grense: grense(25, 100),
      forskyvning,
    }),
    tilgang: "faktura:les",
    leser: true,
    kjor: (a: { kunde_id?: string; bare_aktive?: boolean; grense?: number; forskyvning?: number }, t) =>
      iOrg(t, async (db) => {
        await krevGjentakende(db, t);
        const rader = await alle(
          db,
          `${GJENTAKELSE} where g.org_id = $1 and ($2::uuid is null or g.kunde_id = $2) and (not $3 or g.aktiv)
            order by g.aktiv desc, g.neste_dato, k.navn limit ${a.grense ?? 25} offset ${a.forskyvning ?? 0}`,
          [t.org_id, a.kunde_id ?? null, a.bare_aktive ?? true],
        );
        return { totalt: rader[0]?.totalt ?? 0, gjentakende_fakturaer: rader.map(({ totalt: _, ...r }) => r), lenke: lenke(t, "/gjentakende") };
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
    merke: { idempotent: true },
    kjor: async (a: z.infer<typeof kundeInn>, t) => {
      const r = await iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const finnes = await en(
          db,
          `select ${KUNDEFELT} from faktura.kunder
            where org_id = $1 and ((orgnr is not null and orgnr = $2) or (lower(navn) = lower($3) and lower(coalesce(epost, '')) = lower(coalesce($4, ''))))
            order by aktiv desc, kundenummer limit 1`,
          [t.org_id, a.orgnr ?? null, a.navn, a.epost ?? null],
        );
        if (finnes) return { ny: false, kunde: finnes, melding: "Kunden finnes allerede; bruk den." };
        const k = await en(
          db,
          `insert into faktura.kunder (org_id, type, navn, orgnr, epost, telefon, adresse, postnr, poststed, land, deres_referanse)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, 'NO'), $11)
           returning ${KUNDEFELT}`,
          [t.org_id, a.type, a.navn, a.orgnr ?? null, a.epost ?? null, a.telefon ?? null, a.adresse ?? null, a.postnr ?? null, a.poststed ?? null, a.land?.toUpperCase() ?? null, a.deres_referanse ?? null],
        );
        return { ny: true, kunde: k };
      });
      return r.ny ? { ...r, kunde: await medEhf(t, r.kunde) } : r;
    },
  },
  {
    navn: "endre_kunde",
    tittel: "Endre en kunde",
    beskrivelse:
      "Endrer en kunde: bare feltene som er med, endres (null tømmer et felt). Med nytt org.nr. sjekkes det på nytt om kunden kan ta imot EHF. Spør brukeren før du endrer noe.",
    inn: kundeEndring,
    tilgang: "faktura:utkast",
    leser: false,
    merke: { idempotent: true },
    kjor: async (a: z.infer<typeof kundeEndring>, t) => {
      const { id, ...felt } = a;
      const k = await iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const s = settFelt({ ...felt, land: felt.land?.toUpperCase() }, 3);
        if (!s.sql.length) throw new ApiFeil(400, "Ingen felt å endre");
        // Nytt org.nr.: EHF-svaret gjaldt det gamle (som i appen, nyttOrgnr i api.ts). Uten org.nr. kan
        // kunden ikke få EHF.
        if (felt.orgnr !== undefined) {
          const n = 3 + s.verdier.length;
          s.sql.push(`ehf_sjekket = case when orgnr is distinct from $${n} then null else ehf_sjekket end`, `ehf = case when $${n}::text is null then false else ehf end`);
        }
        const r = await en(db, `update faktura.kunder set ${s.sql.join(", ")} where id = $1 and org_id = $2 returning ${KUNDEFELT}`, [
          id,
          t.org_id,
          ...s.verdier,
          ...(felt.orgnr !== undefined ? [felt.orgnr] : []),
        ]);
        if (!r) throw new ApiFeil(404, "Fant ikke kunden");
        return r;
      });
      return { kunde: felt.orgnr ? await medEhf(t, k) : k, lenke: lenke(t, "/kunder") };
    },
  },
  {
    navn: "lag_produkt",
    tittel: "Nytt produkt",
    beskrivelse:
      "Lager et produkt eller en tjeneste med pris per enhet uten mva. Finnes det allerede et produkt med samme varenummer (eller samme navn, uten varenummer), lages ingen nytt, og det som finnes, kommer tilbake (ny: false). Spør brukeren før du lager noe.",
    inn: produktInn,
    tilgang: "faktura:utkast",
    leser: false,
    merke: { idempotent: true },
    kjor: (a: z.infer<typeof produktInn>, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const finnes = await en(
          db,
          `select ${PRODUKTFELT} from faktura.produkter
            where org_id = $1 and (case when $2::text is null then lower(navn) = lower($3) else lower(varenummer) = lower($2) end)
            order by aktiv desc, opprettet limit 1`,
          [t.org_id, a.varenummer ?? null, a.navn],
        );
        if (finnes) return { ny: false, produkt: finnes, melding: "Produktet finnes allerede; bruk det (eller endre det med endre_produkt).", lenke: lenke(t, "/produkter") };
        const p = await en(
          db,
          `insert into faktura.produkter (org_id, navn, varenummer, beskrivelse, enhet, enhetspris, mva_sats)
           values ($1, $2, $3, $4, coalesce($5, 'stk'), $6, coalesce($7, 25)) returning ${PRODUKTFELT}`,
          [t.org_id, a.navn, a.varenummer ?? null, a.beskrivelse ?? null, a.enhet ?? null, a.enhetspris ?? null, a.mva_sats ?? null],
        );
        return { ny: true, produkt: p, lenke: lenke(t, "/produkter") };
      }),
  },
  {
    navn: "endre_produkt",
    tittel: "Endre et produkt",
    beskrivelse:
      "Endrer et produkt: bare feltene som er med, endres (null tømmer et felt; enhetspris null gir variabel pris). Fakturaene som er sendt, endres ikke. Spør brukeren før du endrer noe.",
    inn: produktEndring,
    tilgang: "faktura:utkast",
    leser: false,
    merke: { idempotent: true },
    kjor: (a: z.infer<typeof produktEndring>, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const { id, ...felt } = a;
        const s = settFelt(felt, 3);
        if (!s.sql.length) throw new ApiFeil(400, "Ingen felt å endre");
        const p = await en(db, `update faktura.produkter set ${s.sql.join(", ")} where id = $1 and org_id = $2 returning ${PRODUKTFELT}`, [id, t.org_id, ...s.verdier]);
        if (!p) throw new ApiFeil(404, "Fant ikke produktet");
        return { produkt: p, lenke: lenke(t, "/produkter") };
      }),
  },
  {
    navn: "lag_fakturautkast",
    tittel: "Nytt fakturautkast",
    beskrivelse:
      "Lager et fakturautkast til en kunde. Utkastet sendes ikke av seg selv: med tilgangen til å sende (kan_sende) sendes det med send_faktura når brukeren har sagt ja, ellers ser brukeren over og sender det i Admin Konsoll (lenken følger med). Beløpene er uten mva per enhet. Spør brukeren før du lager noe, og vis lenken etterpå.",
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
          melding: t.tilganger.includes("faktura:send")
            ? "Utkastet er laget, men ikke sendt. Vis brukeren kunden, beløpet og linjene, og send det med send_faktura når brukeren sier ja."
            : "Utkastet er laget, men ikke sendt. Brukeren ser over og sender det i Admin Konsoll.",
        };
      }),
  },
  {
    navn: "endre_fakturautkast",
    tittel: "Endre et fakturautkast",
    beskrivelse:
      "Endrer et fakturautkast: bare feltene som er med, endres (null tømmer et felt), og linjer erstatter alle linjene. Bare utkast kan endres; en sendt faktura rettes med en kreditnota (krediter_faktura). Spør brukeren før du endrer noe.",
    inn: utkastEndring,
    tilgang: "faktura:utkast",
    leser: false,
    merke: { idempotent: true },
    kjor: (a: z.infer<typeof utkastEndring>, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const f = await finnFaktura(db, t, { id: a.id });
        if (f.status !== "utkast") throw new ApiFeil(409, "Bare utkast kan endres. En sendt faktura rettes med en kreditnota (krediter_faktura).");
        const fd = a.fakturadato === undefined ? f.fakturadato : a.fakturadato;
        const ff = a.forfallsdato === undefined ? f.forfallsdato : a.forfallsdato;
        if (fd && ff && ff < fd) throw new ApiFeil(400, "Forfallsdatoen kan ikke være før fakturadatoen");
        const nyKunde = a.kunde_id !== undefined && a.kunde_id !== f.kunde_id;
        if (nyKunde && !(await en(db, "select 1 from faktura.kunder where id = $1 and org_id = $2", [a.kunde_id, t.org_id])))
          throw new ApiFeil(404, "Fant ikke kunden. Bruk sok_kunder eller lag_kunde.");
        const { id: _, linjer: nyeLinjer, fakturagebyr, ...felt } = a;
        const s = settFelt(felt, 3);
        // Ny kunde: den nye kundens makstak (som i appen).
        if (nyKunde) {
          s.verdier.push(a.kunde_id);
          s.sql.push(`makstak = (select k.makstak from faktura.kunder k where k.id = $${2 + s.verdier.length})`);
        }
        if (!s.sql.length && !nyeLinjer && fakturagebyr === undefined) throw new ApiFeil(400, "Ingen felt å endre");
        if (s.sql.length) await db.query(`update faktura.fakturaer set ${s.sql.join(", ")} where id = $1 and org_id = $2 and status = 'utkast'`, [f.id, t.org_id, ...s.verdier]);
        if (nyeLinjer || fakturagebyr !== undefined) {
          // Fakturagebyret er en egen linje uten produkt (skrivLinjer): det står som før når det ikke er oppgitt.
          const gamle = await alle<Linje>(
            db,
            "select produkt_id, beskrivelse, antall, enhet, enhetspris, mva_sats, rabatt_prosent, rabatt_belop from faktura.faktura_linjer where faktura_id = $1 and not makstak order by rekke, opprettet",
            [f.id],
          );
          const erGebyr = (l: Linje) => !l.produkt_id && l.beskrivelse === "Fakturagebyr";
          const linjer = nyeLinjer ? await fyllLinjer(db, t.org_id, nyeLinjer) : gamle.filter((l) => !erGebyr(l));
          await skrivLinjer(db, t.org_id, f.id, linjer, fakturagebyr ?? gamle.some(erGebyr));
        }
        const antall = await en<{ n: number }>(db, "select count(*)::int as n from faktura.faktura_linjer where faktura_id = $1", [f.id]);
        return { faktura: await fakturaKort(db, f.id), antall_linjer: antall?.n ?? 0, lenke: lenke(t, `/fakturaer/${f.id}`) };
      }),
  },
  {
    navn: "slett_fakturautkast",
    tittel: "Slett et fakturautkast",
    beskrivelse:
      "Sletter et fakturautkast for godt. Bare utkast kan slettes; en sendt faktura krediteres (krediter_faktura). Spør brukeren før du sletter.",
    inn: z.object({ id: z.string().uuid().describe("Utkastet (id fra lag_fakturautkast eller sok_fakturaer med status utkast)") }),
    tilgang: "faktura:utkast",
    leser: false,
    merke: { destruktiv: true, idempotent: true },
    kjor: (a: { id: string }, t) =>
      iOrg(t, async (db) => {
        await krevSkriv(db, t);
        const f = await finnFaktura(db, t, a);
        if (f.status !== "utkast") throw new ApiFeil(409, "Bare utkast kan slettes. En sendt faktura krediteres (krediter_faktura).");
        await db.query("delete from faktura.fakturaer where id = $1 and org_id = $2 and status = 'utkast'", [f.id, t.org_id]);
        return { slettet: true, id: f.id, kunde: f.kunde_navn, sum_inkl_mva: f.sum_inkl_mva };
      }),
  },
  {
    navn: "send_faktura",
    tittel: "Send en faktura",
    beskrivelse:
      "Utsteder et fakturautkast og sender det til kunden: som EHF når kunden kan ta imot det, ellers på e-post med PDF. Fakturaen får fakturanummer og KID og kan ikke endres eller slettes etterpå (bare krediteres). Vis brukeren kunden, beløpet og linjene, og send bare når brukeren har sagt ja. En faktura som er sendt, sendes på nytt med send_paa_nytt: true.",
    inn: z.object({
      ...fakturaRef,
      send_paa_nytt: z.boolean().optional().describe("true: send en faktura som allerede er sendt, på nytt (f.eks. til en ny e-postadresse)"),
      likevel: z.boolean().optional().describe("true: send på nytt selv om den ble sendt for under 5 minutter siden"),
    }),
    tilgang: "faktura:send",
    leser: false,
    merke: { destruktiv: true, ytre: true },
    kjor: async (a: FakturaRef & { send_paa_nytt?: boolean; likevel?: boolean }, t) => {
      const r = await iOrg(t, async (db) => {
        await krevSende(db, t);
        const f = await finnFaktura(db, t, a);
        if (f.status === "utkast") {
          const k = await kanal(db, t.org_id, f.kunde_id);
          if (!k.kanal)
            throw new ApiFeil(409, `${f.kunde_navn} har ingen e-postadresse og kan ikke ta imot EHF, så fakturaen ville ikke kommet fram. Legg inn e-postadressen med endre_kunde, og send igjen.`);
          await tellUtsending(db, t, "faktura", f.id);
          await db.query("select faktura.utsted($1)", [f.id]);
          return { id: f.id, k, oppgave: { type: "send-faktura", faktura_id: f.id, send_epost: true } as Oppgave, oppgaveId: f.id, paaNytt: false };
        }
        if (!a.send_paa_nytt)
          throw new ApiFeil(
            409,
            `Fakturaen er allerede sendt (fakturanummer ${f.fakturanummer}). Skal den sendes på nytt, spør brukeren og kall send_faktura med send_paa_nytt: true.`,
          );
        const sist = await en<{ min: number | null }>(db, "select extract(epoch from now() - greatest(utstedt_at, sendt_at)) / 60 as min from faktura.fakturaer where id = $1", [f.id]);
        if (!a.likevel && sist?.min != null && sist.min < 5)
          throw new ApiFeil(409, `Fakturaen ble sendt for ${minutter(sist.min)} siden. Skal den likevel sendes igjen nå, spør brukeren og kall send_faktura med likevel: true.`);
        // Kom EHF-en fram (eller venter den på kvittering), sendes den nye på e-post (som i appen).
        const siste = await en<{ status: string }>(db, "select status from faktura.ehf_sendinger where faktura_id = $1 order by opprettet desc limit 1", [f.id]);
        const ehfLevert = siste?.status === "levert" || siste?.status === "venter";
        const k = ehfLevert ? { ...(await kanal(db, t.org_id, f.kunde_id)), kanal: "epost" as const } : await kanal(db, t.org_id, f.kunde_id);
        if (!k.kanal || (k.kanal === "epost" && !k.epost))
          throw new ApiFeil(
            409,
            `${f.kunde_navn} har ingen e-postadresse${ehfLevert ? ", og fakturaen er allerede levert som EHF" : " og kan ikke ta imot EHF"}. Legg inn e-postadressen med endre_kunde, og send igjen.`,
          );
        await tellUtsending(db, t, "paa_nytt", f.id);
        return { id: f.id, k, oppgave: { type: "send-faktura", faktura_id: f.id, send_epost: true, ehf: !ehfLevert } as Oppgave, oppgaveId: undefined, paaNytt: true };
      });
      const lagtIKo = await iKo(r.oppgave, r.oppgaveId);
      const faktura = await iOrg(t, (db) => fakturaKort(db, r.id));
      return {
        faktura,
        sendt_paa_nytt: r.paaNytt,
        sendes_som: r.k.kanal,
        til: r.k.kanal === "ehf" ? "EHF" : r.k.epost,
        lagt_i_ko: lagtIKo,
        lenke: lenke(t, `/fakturaer/${r.id}`),
        melding: lagtIKo
          ? `Fakturaen ${faktura?.fakturanummer} sendes ${tilKunden(r.k)} nå.`
          : `Fakturaen ${faktura?.fakturanummer} er utstedt, men utsendingen kom ikke i kø. Send den på nytt med send_paa_nytt: true om litt, eller i Admin Konsoll.`,
      };
    },
  },
  {
    navn: "krediter_faktura",
    tittel: "Krediter en faktura",
    beskrivelse:
      "Lager en kreditnota for en sendt faktura og sender den til kunden. Uten linjer krediteres hele det som står igjen; med linjer bare antallet på hver av dem (linje_id fra hent_faktura). En kreditnota kan ikke angres. Vis brukeren hva som krediteres, og gjør det bare når brukeren har sagt ja.",
    inn: z.object({
      ...fakturaRef,
      linjer: z
        .array(z.object({ linje_id: z.string().uuid(), antall: z.number().positive().max(1_000_000).describe("Hvor mange av antallet på linjen som krediteres") }))
        .min(1)
        .max(100)
        .optional()
        .describe("Bare disse linjene (utelatt: hele fakturaen)"),
      likevel: z.boolean().optional().describe("true: krediter selv om det ble laget en kreditnota for fakturaen for under 5 minutter siden"),
    }),
    tilgang: "faktura:send",
    leser: false,
    merke: { destruktiv: true, ytre: true },
    kjor: async (a: FakturaRef & { linjer?: { linje_id: string; antall: number }[]; likevel?: boolean }, t) => {
      const r = await iOrg(t, async (db) => {
        await krevSende(db, t);
        const f = await finnFaktura(db, t, a);
        if (f.type !== "faktura") throw new ApiFeil(409, "En kreditnota kan ikke krediteres");
        if (f.status === "utkast") throw new ApiFeil(409, "Fakturaen er ikke sendt: et utkast endres (endre_fakturautkast) eller slettes (slett_fakturautkast).");
        if (f.status === "kreditert") throw new ApiFeil(409, "Fakturaen er allerede kreditert i sin helhet");
        const sist = await en<{ min: number }>(
          db,
          "select extract(epoch from now() - max(opprettet)) / 60 as min from faktura.fakturaer where kreditnota_for = $1 and status <> 'utkast' having max(opprettet) > now() - interval '5 minutes'",
          [f.id],
        );
        if (!a.likevel && sist)
          throw new ApiFeil(409, `Det ble laget en kreditnota for fakturaen for ${minutter(sist.min)} siden. Skal det krediteres mer, spør brukeren og kall krediter_faktura med likevel: true.`);
        const kn = await en<{ id: string }>(db, "select id from faktura.krediter($1, $2)", [f.id, a.linjer ? JSON.stringify(a.linjer) : null]);
        await tellUtsending(db, t, "kreditnota", kn!.id);
        return { faktura: f, kreditnota: kn!.id, k: await kanal(db, t.org_id, f.kunde_id) };
      });
      const lagtIKo = await iKo({ type: "send-faktura", faktura_id: r.kreditnota, send_epost: true }, r.kreditnota);
      const [kreditnota, faktura] = await iOrg(t, async (db) => [await fakturaKort(db, r.kreditnota), await fakturaKort(db, r.faktura.id)]);
      return {
        kreditnota,
        faktura,
        sendes_som: r.k.kanal,
        til: r.k.kanal === "ehf" ? "EHF" : r.k.epost,
        lagt_i_ko: lagtIKo,
        lenke: lenke(t, `/fakturaer/${r.kreditnota}`),
        melding: !r.k.kanal
          ? `Kreditnotaen ${kreditnota?.fakturanummer} er laget, men kunden har ingen e-postadresse og kan ikke ta imot EHF, så den kommer ikke fram. Brukeren kan laste den ned i Admin Konsoll.`
          : lagtIKo
            ? `Kreditnotaen ${kreditnota?.fakturanummer} er laget og sendes ${tilKunden(r.k)} nå.`
            : `Kreditnotaen ${kreditnota?.fakturanummer} er laget, men utsendingen kom ikke i kø. Send den på nytt med send_faktura (send_paa_nytt: true) om litt.`,
      };
    },
  },
  {
    navn: "send_paaminnelse",
    tittel: "Send en betalingspåminnelse",
    beskrivelse:
      "Sender en betalingspåminnelse (type paaminnelse) eller et inkassovarsel (type inkassovarsel) på e-post til kunden for en faktura som har forfalt og ikke er betalt, med fakturaen som vedlegg, ny frist og eventuelt gebyr etter organisasjonens innstillinger. Et inkassovarsel krever at det er sendt en påminnelse først, og fristen i den forrige må være ute. Spør brukeren før du sender.",
    inn: z.object({
      ...fakturaRef,
      type: z.enum(["paaminnelse", "inkassovarsel"]).optional().describe("Standard paaminnelse"),
    }),
    tilgang: "faktura:send",
    leser: false,
    merke: { destruktiv: true, ytre: true },
    kjor: async (a: FakturaRef & { type?: "paaminnelse" | "inkassovarsel" }, t) => {
      const r = await iOrg(t, async (db) => {
        await krevSende(db, t);
        const f = await finnFaktura(db, t, a);
        const k = await en<{ epost: string | null }>(db, "select coalesce(k.epost, f.kunde ->> 'epost') as epost from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id where f.id = $1", [f.id]);
        if (!k?.epost) throw new ApiFeil(409, `${f.kunde_navn} har ingen e-postadresse, og påminnelser sendes på e-post. Legg den inn med endre_kunde først.`);
        const p = await en<{ id: string; nummer: number; type: string; utestaende: number; gebyr: number; ny_frist: string }>(
          db,
          "select id, nummer, type, utestaende, gebyr, ny_frist from faktura.lag_purring($1, $2)",
          [f.id, a.type ?? "paaminnelse"],
        );
        await tellUtsending(db, t, "purring", p!.id);
        return { f, p: p!, epost: k.epost };
      });
      const lagtIKo = await iKo({ type: "send-purring", purring_id: r.p.id }, r.p.id);
      const navn = r.p.type === "inkassovarsel" ? "Inkassovarselet" : "Påminnelsen";
      return {
        faktura: { id: r.f.id, fakturanummer: r.f.fakturanummer, kunde_navn: r.f.kunde_navn },
        purring: r.p,
        til: r.epost,
        lagt_i_ko: lagtIKo,
        lenke: lenke(t, `/fakturaer/${r.f.id}`),
        melding: lagtIKo
          ? `${navn} for faktura ${r.f.fakturanummer} sendes på e-post til ${r.epost} nå, med ny frist ${r.p.ny_frist}.`
          : `${navn} er laget, men utsendingen kom ikke i kø. Brukeren kan sende den fra fakturaen i Admin Konsoll.`,
      };
    },
  },
  {
    navn: "registrer_betaling",
    tittel: "Registrer en betaling",
    beskrivelse:
      "Registrerer en innbetaling (eller med negativt beløp en tilbakebetaling) på en sendt faktura. Er alt betalt, blir fakturaen betalt. Betalinger som kommer via bankkoblingen, registreres av seg selv; bruk dette for det brukeren sier er betalt på annen måte. Spør brukeren før du registrerer.",
    inn: z.object({
      ...fakturaRef,
      belop: z.number().min(-1_000_000_000).max(1_000_000_000).refine((n) => n !== 0, "Beløpet kan ikke være 0").describe("Beløpet i kroner"),
      dato: dato.optional().describe("Datoen pengene kom (standard i dag; ikke fram i tid)"),
      notat: z.string().trim().max(500).optional(),
      likevel: z.boolean().optional().describe("true: registrer selv om en lik betaling ble registrert for under 15 minutter siden"),
    }),
    tilgang: "faktura:send",
    leser: false,
    kjor: (a: FakturaRef & { belop: number; dato?: string; notat?: string; likevel?: boolean }, t) =>
      iOrg(t, async (db) => {
        await krevSende(db, t, "bokfor");
        const f = await finnFaktura(db, t, a);
        if (f.status === "utkast") throw new ApiFeil(409, "Fakturaen er ikke sendt ennå");
        const d = a.dato ?? (await en<{ i_dag: string }>(db, "select faktura.i_dag() as i_dag"))!.i_dag;
        // Samme beløp på samme dag nettopp: trolig samme betaling to ganger.
        const lik = await en<{ min: number }>(
          db,
          "select extract(epoch from now() - opprettet) / 60 as min from faktura.betalinger where faktura_id = $1 and belop = $2 and betalt_dato = $3 and opprettet > now() - interval '15 minutes' order by opprettet desc limit 1",
          [f.id, a.belop, d],
        );
        if (lik && !a.likevel)
          throw new ApiFeil(409, `En betaling på samme beløp og dato ble registrert for ${minutter(lik.min)} siden. Er dette en betaling til, spør brukeren og kall registrer_betaling med likevel: true.`);
        await db.query("select faktura.registrer_betaling($1, $2, $3, $4)", [f.id, a.belop, d, a.notat ?? `Registrert av KI-assistenten «${t.klient_navn}».`]);
        const faktura = await fakturaKort(db, f.id);
        const rest = await en<{ rest: number }>(db, "select coalesce(sum_inkl_mva, 0) - kreditert_belop - betalt_belop as rest from faktura.fakturaer where id = $1", [f.id]);
        const ute = Number(rest?.rest ?? 0);
        return {
          faktura,
          lenke: lenke(t, `/fakturaer/${f.id}`),
          melding: ute < 0 ? `Betalingen er registrert. Kunden har betalt ${-ute} kr for mye.` : ute === 0 ? "Betalingen er registrert, og fakturaen er betalt." : `Betalingen er registrert. ${ute} kr står igjen.`,
        };
      }),
  },
  {
    navn: "lag_gjentakende_faktura",
    tittel: "Ny gjentakende faktura",
    beskrivelse:
      "Setter opp en faktura som sendes til kunden av seg selv hver måned, hvert kvartal eller hvert år (som EHF eller på e-post), send_dager_foer dager før hvert forfall, til den stoppes eller sluttdatoen er nådd. Finnes en lik som er i gang (samme kunde, hyppighet og linjer), lages ingen ny (ny: false). Vis brukeren kunden, linjene, hyppigheten og første forfall, og lag den bare når brukeren har sagt ja.",
    inn: gjentakelseInn,
    tilgang: "faktura:send",
    leser: false,
    merke: { idempotent: true, ytre: true },
    kjor: (a: z.infer<typeof gjentakelseInn>, t) =>
      iOrg(t, async (db) => {
        await krevSende(db, t);
        await krevGjentakende(db, t);
        const d = (await en<{ i_dag: string }>(db, "select faktura.i_dag() as i_dag"))!.i_dag;
        if (a.forste_forfall < d) throw new ApiFeil(400, "Det første forfallet kan ikke være før i dag");
        if (a.slutt_dato && a.slutt_dato < a.forste_forfall) throw new ApiFeil(400, "Sluttdatoen kan ikke være før det første forfallet");
        const kunde = await en<{ navn: string; aktiv: boolean }>(db, "select navn, aktiv from faktura.kunder where id = $1 and org_id = $2", [a.kunde_id, t.org_id]);
        if (!kunde) throw new ApiFeil(404, "Fant ikke kunden. Bruk sok_kunder eller lag_kunde.");
        if (!kunde.aktiv) throw new ApiFeil(409, `${kunde.navn} er ikke i bruk lenger (aktiv: false). Endre kunden med endre_kunde først.`);
        const linjer = await fyllLinjer(db, t.org_id, a.linjer);
        // Samme oppsett to ganger (et nytt forsøk): det som finnes, kommer tilbake.
        const finnes = await en<{ id: string }>(
          db,
          "select id from faktura.gjentakelser where org_id = $1 and kunde_id = $2 and intervall = $3 and aktiv and linjer = $4::jsonb order by opprettet desc limit 1",
          [t.org_id, a.kunde_id, a.intervall, JSON.stringify(linjer)],
        );
        if (finnes)
          return { ny: false, gjentakende_faktura: await hentGjentakelse(db, finnes.id), melding: "En lik gjentakende faktura er allerede i gang; ingen ny ble laget.", lenke: lenke(t, "/gjentakende") };
        const g = await en<{ id: string }>(
          db,
          `insert into faktura.gjentakelser (org_id, kunde_id, linjer, intervall, forfall_dag, neste_forfall, send_dager_foer, slutt_dato, aktiv,
                                            deres_referanse, kommentar, makstak, opprettet_av)
           values ($1, $2, $3, $4, $5, $6, coalesce($7, (select standard_dager_foer_forfall from faktura.organisasjoner where id = $1)), $8, true,
                   $9, $10, (select k.makstak from faktura.kunder k where k.id = $2), faktura.bruker_id())
           returning id`,
          [t.org_id, a.kunde_id, JSON.stringify(linjer), a.intervall, a.forfall_dag ?? Number(a.forste_forfall.slice(8, 10)), a.forste_forfall,
           a.send_dager_foer ?? null, a.slutt_dato ?? null, a.deres_referanse ?? null, a.kommentar ?? null],
        );
        await tellUtsending(db, t, "gjentakelse", g!.id);
        const ny = await hentGjentakelse(db, g!.id);
        return {
          ny: true,
          gjentakende_faktura: ny,
          lenke: lenke(t, "/gjentakende"),
          melding: `Den første fakturaen sendes ${ny?.neste_sending} med forfall ${ny?.neste_forfall}. Den kan stoppes med endre_gjentakende_faktura (aktiv: false) eller i Admin Konsoll.`,
        };
      }),
  },
  {
    navn: "endre_gjentakende_faktura",
    tittel: "Endre eller stopp en gjentakende faktura",
    beskrivelse:
      "Endrer en gjentakende faktura (bare feltene som er med, endres; linjer erstatter alle linjene), stopper den (aktiv: false) eller starter den igjen (aktiv: true). Fakturaene som er sendt, endres ikke. Spør brukeren før du endrer noe.",
    inn: gjentakelseEndring,
    tilgang: "faktura:send",
    leser: false,
    merke: { destruktiv: true, idempotent: true, ytre: true },
    kjor: (a: z.infer<typeof gjentakelseEndring>, t) =>
      iOrg(t, async (db) => {
        await krevSende(db, t);
        await krevGjentakende(db, t);
        const { id, linjer, ...felt } = a;
        const g = await en<{ neste_forfall: string; slutt_dato: string | null; aktiv: boolean }>(
          db,
          "select neste_forfall, slutt_dato, aktiv from faktura.gjentakelser where id = $1 and org_id = $2 for update",
          [id, t.org_id],
        );
        if (!g) throw new ApiFeil(404, "Fant ikke den gjentakende fakturaen. Bruk list_gjentakende_fakturaer.");
        const d = (await en<{ i_dag: string }>(db, "select faktura.i_dag() as i_dag"))!.i_dag;
        if (felt.neste_forfall && felt.neste_forfall < d) throw new ApiFeil(400, "Det neste forfallet kan ikke være før i dag");
        // Startes den igjen etter en stund, må neste forfall være fram i tid (ellers sendes det som er gått, med en gang).
        if (felt.aktiv && !g.aktiv && !felt.neste_forfall && g.neste_forfall < d)
          throw new ApiFeil(400, `Det neste forfallet (${g.neste_forfall}) er gått. Oppgi neste_forfall når den startes igjen.`);
        const slutt = felt.slutt_dato === undefined ? g.slutt_dato : felt.slutt_dato;
        if (slutt && slutt < (felt.neste_forfall ?? g.neste_forfall)) throw new ApiFeil(400, "Sluttdatoen kan ikke være før det neste forfallet");
        // Nytt forfall uten forfall_dag: de neste forfaller samme dag i måneden (som i lag_gjentakende_faktura).
        const forfallDag = felt.forfall_dag ?? (felt.neste_forfall ? Number(felt.neste_forfall.slice(8, 10)) : undefined);
        const s = settFelt({ ...felt, forfall_dag: forfallDag, linjer: linjer ? JSON.stringify(await fyllLinjer(db, t.org_id, linjer)) : undefined }, 3);
        if (!s.sql.length) throw new ApiFeil(400, "Ingen felt å endre");
        await db.query(`update faktura.gjentakelser set ${s.sql.join(", ")} where id = $1 and org_id = $2`, [id, t.org_id, ...s.verdier]);
        const ny = await hentGjentakelse(db, id);
        return {
          gjentakende_faktura: ny,
          lenke: lenke(t, "/gjentakende"),
          melding: ny?.aktiv ? `Den neste fakturaen sendes ${ny.neste_sending} med forfall ${ny.neste_forfall}.` : "Den gjentakende fakturaen er stoppet; ingen flere fakturaer sendes.",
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
  annotations: {
    title: v.tittel,
    readOnlyHint: v.leser,
    destructiveHint: v.merke?.destruktiv ?? false,
    idempotentHint: v.leser || (v.merke?.idempotent ?? false),
    openWorldHint: v.merke?.ytre ?? false,
  },
});

const TILGANGSNAVN: Record<Tilgang, string> = {
  "faktura:les": "lese fakturaene",
  "faktura:utkast": "lage og endre kunder, produkter og fakturautkast",
  "faktura:send": "sende fakturaer, kreditnotaer og påminnelser til kundene, lage gjentakende fakturaer og registrere betalinger",
  "rapporter:les": "lese rapportene i de andre modulene",
};

// ---------------------------------------------------------------------------
// Protokollen
// ---------------------------------------------------------------------------

// Organisasjonene (de ti første ved navn) står i instruksjonene; list_organisasjoner har alle.
async function instruksjoner(t: Tilkobling): Promise<string> {
  const orger = await organisasjonene(t).catch(() => [] as Org[]);
  const kan = TILGANGER.filter((x) => t.tilganger.includes(x))
    .map((x) => TILGANGSNAVN[x])
    .join("; ");
  const sender = t.tilganger.includes("faktura:send");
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
          `Verktøyene gjelder én organisasjon om gangen: oppgi organisasjon (id-en fra list_organisasjoner, org.nr. eller navnet), og spør brukeren når det er uklart hvilken det gjelder.${t.tilganger.includes("faktura:utkast") ? " Kunder og utkast kan bare lages der kan_lage_utkast er true." : ""}${sender ? " Fakturaer kan bare sendes der kan_sende er true." : ""}`,
        ]
      : []),
    `Tilkoblingen kan: ${kan}.`,
    "Beløp er i norske kroner (NOK). Datoer er ÅÅÅÅ-MM-DD. Fakturaene har status utkast (ikke sendt), utstedt (sendt, ikke betalt), betalt eller kreditert.",
    sender
      ? "Det du sender, går rett til kundene og kan ikke trekkes tilbake: en sendt faktura rettes bare med en kreditnota. Lag et utkast først (lag_fakturautkast), vis brukeren kunden, beløpet og linjene, og send det med send_faktura bare når brukeren har sagt ja. Det samme gjelder kreditnotaer, påminnelser og gjentakende fakturaer. Vis lenken etterpå. Assistenten kan sende høyst 100 ganger i døgnet."
      : "Ingenting sendes til kunder herfra: et fakturautkast må brukeren se over og sende selv i Admin Konsoll. Spør brukeren før du lager noe, og vis lenken til utkastet etterpå.",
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
