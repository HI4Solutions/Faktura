// Innbetalinger fra organisasjonens bankkontoer (Enable Banking): bare kontoene som er lagt
// inn i Admin Konsoll. Workeren henter nye transaksjoner på faste tider (HENTETIDER), lagrer
// innbetalingene og kobler dem til fakturaene (finnFaktura):
//
//   Registreres som betaling med en gang: KID-en (også i meldingen), fakturanummeret i
//   meldingen sammen med riktig beløp eller fra kunden selv (da også en delbetaling), og
//   riktig beløp fra kunden selv (samme navn; den eldste ubetalte når kunden har flere).
//   Forslag som brukeren bekrefter: det som nesten stemmer (fakturanummeret med «faktura»
//   foran, men et lavere beløp fra en annen; riktig beløp på bare én faktura, fra en annen;
//   et beløp som er høyere enn det som gjenstår).
//   Resten: AI-en (Gemini, se aiInnbetaling.ts) foreslår fakturaen når den er rimelig sikker
//   og noe i innbetalingen også stemmer med fakturaen (rimelig). Ellers uavklart, og brukeren
//   velger faktura selv eller ignorerer den. Et tall eller beløp som ikke passer med noen
//   faktura, blir altså ikke et forslag. Forslagene appen har laget, sjekkes på nytt ved hver
//   henting (sjekkForslagene).
//
// Applikasjonen hos Enable Banking og den krypterte nøkkelen ligger i faktura.integrasjoner
// (type 'bank'); bare workeren kan dekryptere nøkkelen. Hver bank (DNB, Storebrand …) har
// sin egen kobling i faktura.bankkoblinger med egen BankID-innlogging, økt og kontoer.
import { randomBytes } from "node:crypto";
import { appUrler } from "./appadresse.js";
import { config } from "./config.js";
import { alle, en, somSystem, type Db } from "./db.js";
import { dekrypter } from "./kryptering.js";
import {
  BankFeil,
  gyldigTil,
  hentBanker,
  hentSaldo,
  hentTransaksjoner,
  kontonr,
  opprettOkt,
  oppsummer,
  slettOkt,
  startAutorisering,
  tilBankposter,
  tilInnbetalinger,
  tilReserverte,
  velgBank,
  type BankNokkel,
  type Bankpost,
  type Innbetaling,
  type Psu,
} from "./enableBanking.js";
import { sendVarsel } from "./push.js";
import { kr } from "./regler.js";
import { leggIKo } from "./tjenester.js";
import { aiPaa } from "./ai.js";
import { foreslaFaktura } from "./aiInnbetaling.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

// En konto i banken. hent_fra: neste henting starter her. valgt: kontoen ble lest før appen
// begynte å lese kontoene som er lagt inn i Admin Konsoll (da gjaldt koblingens hent_fra).
export type BankKonto = { uid: string; kontonr: string; navn: string | null; hent_fra?: string; valgt?: boolean };
export type Bankkobling = {
  id: string;
  org_id: string;
  bank: string;
  land: string;
  psu_type: "business" | "personal";
  status: "venter" | "aktiv" | "feil";
  maks_sek: number | null;
  state: string | null;
  auth_url: string | null;
  auth_tid: string | null;
  auth_gyldig_til: string | null;
  okt_id: string | null;
  gyldig_til: string | null;
  fullfort: string | null;
  kontoer: BankKonto[];
  hent_fra: string | null;
  sist_hentet: string | null;
  varslet_utlop: string | null;
  siste_feil: string | null;
};
// Det som ligger i integrasjonens konfig (applikasjonen).
export type BankAppKonfig = { leverandor: "enablebanking"; app_id: string; app_navn?: string | null };

// Adressen banken sender brukeren tilbake til: på domenet brukeren startet fra (appadresse.ts).
export const tilbakeUrl = (appUrl = config.appUrl) => `${appUrl}/bank/tilbake`;
export const nyState = (orgId: string) => `${orgId}.${randomBytes(18).toString("base64url")}`;

const iDag = (dager = 0) => {
  const d = new Date(Date.now() + dager * 86400_000);
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(d);
};
const somDato = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : String(d));

// Når workeren henter av seg selv hver dag (norsk tid). Bankene tillater høyst fire hentinger
// i døgnet uten at brukeren er til stede (PSD2); «Hent nå» teller ikke med. Appen viser tidene.
// Den første er kl. 07: DNB bokfører innbetalingene som ble reservert dagen før, etter kl. 06.
export const HENTETIDER = ["07:00", "12:00", "18:00"];

// Dato (ÅÅÅÅ-MM-DD) og klokkeslett (TT:MM) i Oslo.
const osloFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Oslo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const iOslo = (t: Date) => {
  const d = Object.fromEntries(osloFormat.formatToParts(t).map((x) => [x.type, x.value]));
  return { dato: `${d.year}-${d.month}-${d.day}`, klokke: `${d.hour}:${d.minute}` };
};
// Tidspunktet for et klokkeslett i Oslo den dagen (med sommertid).
const osloTidspunkt = (dato: string, klokke: string) => {
  const utc = Date.parse(`${dato}T${klokke}:00Z`);
  const vist = iOslo(new Date(utc));
  return new Date(utc - (Date.parse(`${vist.dato}T${vist.klokke}:00Z`) - utc));
};
// Den siste hentetiden som er passert i dag, eller null før dagens første.
export function sisteHentetid(naa = new Date()): Date | null {
  const { dato, klokke } = iOslo(naa);
  const passert = HENTETIDER.filter((t) => t <= klokke).at(-1);
  return passert ? osloTidspunkt(dato, passert) : null;
}
const senest = (a: string, b: string) => (a > b ? a : b); // datoer som ÅÅÅÅ-MM-DD

// Applikasjonen med nøkkelen dekryptert (bare workeren kan dekryptere).
export async function bankApp(db: Db, orgId: string): Promise<{ appId: string; nokkel: BankNokkel } | null> {
  const k = await en(db, "select status, konfig, hemmelighet_kryptert from faktura.integrasjoner where org_id = $1 and type = 'bank'", [orgId]);
  if (!k?.hemmelighet_kryptert || k.status === "frakoblet" || k.konfig?.leverandor !== "enablebanking" || !k.konfig.app_id) return null;
  return { appId: k.konfig.app_id, nokkel: { appId: k.konfig.app_id, privatNokkel: await dekrypter(k.hemmelighet_kryptert) } };
}

// Kontonumrene som er lagt inn i Admin Konsoll (organisasjonens kontonummer og Flere
// kontonumre), med navnet brukeren har gitt kontoen. Bare disse kontoene i bankene leses.
export async function egneKontoer(db: Db, orgId: string): Promise<Map<string, string | null>> {
  const rader = await alle<{ kontonr: string; navn: string | null }>(
    db,
    `select kontonr, null::text as navn from faktura.organisasjoner where id = $1 and kontonr is not null
     union all
     select kontonr, navn from faktura.kontoer where org_id = $1`,
    [orgId],
  );
  const egne = new Map<string, string | null>();
  for (const r of rader) if (!egne.get(r.kontonr)) egne.set(r.kontonr, r.navn);
  return egne;
}

// Hvor neste henting fra kontoen starter, eller null for de siste 60 dagene (en konto som
// ikke er lest før).
const hentesFra = (k: Bankkobling, x: BankKonto) => x.hent_fra ?? (x.valgt && k.hent_fra ? somDato(k.hent_fra)!.slice(0, 10) : null);

const hentKobling = (db: Db, orgId: string, id: string) =>
  en<Bankkobling>(db, "select * from faktura.bankkoblinger where id = $1 and org_id = $2", [id, orgId]);

// Oppdaterer koblingen (kolonnenavnene kommer fra koden, ikke fra brukeren).
async function oppdater(id: string, felt: Partial<Bankkobling>) {
  const kolonner = Object.keys(felt) as (keyof Bankkobling)[];
  if (!kolonner.length) return;
  const verdier = kolonner.map((k) => (k === "kontoer" ? JSON.stringify(felt[k]) : felt[k]));
  await somSystem((db) => db.query(`update faktura.bankkoblinger set ${kolonner.map((k, i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [id, ...verdier]));
}

// ---------------------------------------------------------------------------
// Kobling til banken
// ---------------------------------------------------------------------------

// Ny BankID-adresse for koblingen: for en ny bank (navnet sjekkes mot Enable Banking
// først), eller for å fornye samtykket. Appen venter på auth_url. Banken sender brukeren tilbake
// til domenet brukeren startet fra (appUrl, når det er et av appens), ellers til hoveddomenet.
export async function lagBankAdresse(orgId: string, koblingId: string, appUrl?: string) {
  const [app, k] = await somSystem(async (db) => [await bankApp(db, orgId), await hentKobling(db, orgId, koblingId)] as const);
  if (!app || !k) return;
  const naa = new Date().toISOString();
  try {
    let bank = k.bank;
    let maks = k.maks_sek;
    if (maks == null) {
      const b = velgBank(await hentBanker(app.nokkel, k.land), k.bank, k.psu_type);
      bank = b.name;
      maks = b.maximum_consent_validity ?? null;
    }
    const state = nyState(orgId);
    const gyldig = gyldigTil(maks);
    const tilbake = tilbakeUrl(appUrl && appUrler().includes(appUrl) ? appUrl : config.appUrl);
    const url = await startAutorisering(app.nokkel, { bank, land: k.land, psuType: k.psu_type, gyldigTil: gyldig, state, redirect: tilbake });
    await oppdater(k.id, { bank, maks_sek: maks, state, auth_url: url, auth_tid: naa, auth_gyldig_til: gyldig.toISOString(), siste_feil: null });
  } catch (e) {
    // 23505: banken (med det nøyaktige navnet) er lagt til fra før.
    const melding = (e as { code?: string }).code === "23505" ? "Banken er allerede lagt til. Forny tilgangen på den i stedet." : (e as Error).message;
    await oppdater(k.id, { state: null, auth_url: null, auth_tid: naa, siste_feil: `Kunne ikke starte BankID: ${melding}` });
  }
}

// Koden fra banken (etter BankID) byttes mot en økt med lesetilgang til kontoene. Alle
// kontoene i økten lagres, men bare de som er lagt inn i Admin Konsoll leses (også de som
// legges inn senere). Hvor langt hver konto er hentet, følger kontonummeret fra forrige økt.
export async function fullforBankOkt(orgId: string, koblingId: string, kode: string, psu?: Psu) {
  const [app, k] = await somSystem(async (db) => [await bankApp(db, orgId), await hentKobling(db, orgId, koblingId)] as const);
  if (!app || !k) return;
  try {
    const okt = await opprettOkt(app.nokkel, kode);
    const tidligere = new Map((k.kontoer ?? []).map((x) => [x.kontonr, x]));
    const kontoer: BankKonto[] = okt.accounts.map((a) => {
      const nr = kontonr(a);
      const f = tidligere.get(nr);
      const fra = f ? hentesFra(k, f) : null;
      return { uid: a.uid, kontonr: nr, navn: a.name ?? a.product ?? a.details ?? null, ...(fra ? { hent_fra: fra } : {}) };
    });
    await oppdater(k.id, {
      status: "aktiv",
      okt_id: okt.session_id,
      gyldig_til: okt.access?.valid_until ?? somDato(k.auth_gyldig_til),
      fullfort: new Date().toISOString(),
      kontoer,
      state: null,
      auth_url: null,
      varslet_utlop: null,
      siste_feil: kontoer.length
        ? null
        : "Banken ga ikke tilgang til noen kontoer. Sjekk at kontoen er koblet til applikasjonen hos Enable Banking, og koble til på nytt.",
    });
    // Den gamle økten (ved fornyelse) trengs ikke lenger.
    if (k.okt_id && k.okt_id !== okt.session_id) await slettOkt(app.nokkel, k.okt_id).catch(() => undefined);
    // Brukeren er til stede (kom nettopp tilbake fra BankID): den første hentingen teller ikke
    // mot bankens grense for hentinger uten brukeren.
    if (kontoer.length) await leggIKo({ type: "bank-hent", org_id: orgId, kobling_id: k.id, kilde: "tilkoblet", ...(psu ? { psu } : {}) });
  } catch (e) {
    await oppdater(k.id, { state: null, auth_url: null, siste_feil: `Koblingen til banken ble ikke fullført: ${(e as Error).message}` });
  }
}

// Avslutter øktene hos Enable Banking (så godt det går). alt: hele bankkoblingen er
// koblet fra, og applikasjonen med nøkkelen slettes etterpå.
export async function slettBankOkter(orgId: string, oktIder: string[], alt = false) {
  const app = await somSystem((db) => bankAppUansett(db, orgId)).catch(() => null);
  for (const id of oktIder) {
    if (!app) break;
    try {
      await slettOkt(app.nokkel, id);
    } catch (e) {
      logg("WARNING", "Kunne ikke avslutte bankøkten", { org_id: orgId, feil: (e as Error).message });
    }
  }
  if (alt) await somSystem((db) => db.query("delete from faktura.integrasjoner where org_id = $1 and type = 'bank' and status = 'frakoblet'", [orgId]));
}

// Som bankApp, men også når koblingen er i ferd med å fjernes.
async function bankAppUansett(db: Db, orgId: string): Promise<{ nokkel: BankNokkel } | null> {
  const k = await en(db, "select konfig, hemmelighet_kryptert from faktura.integrasjoner where org_id = $1 and type = 'bank'", [orgId]);
  if (!k?.hemmelighet_kryptert || !k.konfig?.app_id) return null;
  return { nokkel: { appId: k.konfig.app_id, privatNokkel: await dekrypter(k.hemmelighet_kryptert) } };
}

// ---------------------------------------------------------------------------
// Kobling av innbetalinger til fakturaer
// ---------------------------------------------------------------------------

export type ApenFaktura = {
  id: string;
  fakturanummer: number;
  kid: string | null;
  kunde_id: string;
  kunde: string;
  utestaende: number;
  forfallsdato: string;
};
export type Treff = { status: "koblet" | "forslag" | "uavklart"; faktura_id?: string; grunn: string | null };

const STOPPORD = new Set(["as", "asa", "ans", "da", "ba", "sa", "enk", "nuf", "ltd", "ab", "og"]);
function navneord(navn: string | null): Set<string> {
  const s = (navn ?? "").toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa").normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return new Set(s.split(/[^a-z0-9]+/).filter((o) => o.length > 1 && !STOPPORD.has(o)));
}

// Er betaleren kunden? Alle ordene i det korteste navnet finnes i det andre (rekkefølgen
// spiller ingen rolle: banker skriver ofte etternavnet først).
export function sammeNavn(a: string | null, b: string | null): boolean {
  const x = navneord(a);
  const y = navneord(b);
  if (!x.size || !y.size) return false;
  const [kort, lang] = x.size <= y.size ? [x, y] : [y, x];
  return [...kort].every((o) => lang.has(o));
}

// Sikkert nok til å registrere en betaling på beløpet og navnet alene: navnene er like (uten AS
// o.l.), eller det korteste har minst to ord som begge finnes i det andre. «Hansen» alene kan være
// mange.
export function sikkertNavn(a: string | null, b: string | null): boolean {
  const x = navneord(a);
  const y = navneord(b);
  if (!x.size || !y.size) return false;
  const [kort, lang] = x.size <= y.size ? [x, y] : [y, x];
  return [...kort].every((o) => lang.has(o)) && (kort.size >= 2 || kort.size === lang.size);
}

// «faktura», «fakt.», «fa», «invoice» eller «inv» rett foran tallet, gjerne med «nr», «nummer» eller
// «#» etter. Ikke «nr» alene: «ordre nr», «kundenr» og «leilighet nr» er noe annet.
const MERKE = /(?:^|[^\p{L}\d])(?:faktura|fakt|fa|invoice|inv)\.?\s*(?:nr|no|nummer|number|#)?\.?\s*[:#]?\s*$/iu;

// Tallene i teksten (uten nuller foran), med om det står «faktura» e.l. foran: rett foran, eller
// foran en liste («faktura 1041, 1043 og 1044»). Datoer og desimaltall («12.10.2026», «12/10»,
// «1500.00») er ikke fakturanumre.
function tallITekst(tekst: string): { tall: string; merket: boolean; slutt: number }[] {
  const ut: { tall: string; merket: boolean; slutt: number }[] = [];
  for (const m of tekst.matchAll(/(?<!\d|\d[./])(\d{1,12})(?!\d|[./]\d)/g)) {
    const forrige = ut.at(-1);
    const iListe = forrige?.merket === true && /^\s*(?:[,&+]|og)\s*$/i.test(tekst.slice(forrige.slutt, m.index));
    ut.push({ tall: m[1].replace(/^0+(?=\d)/, ""), merket: iListe || MERKE.test(tekst.slice(0, m.index)), slutt: m.index + m[0].length });
  }
  return ut;
}

// Sifrene i teksten, også der mellomrom, punktum eller bindestrek deler dem (en KID skrives ofte i
// grupper), uten nuller foran: en KID er 14 sifre og begynner som regel med 0, og ikke alle
// banker tar med nullene.
function sifferITekst(tekst: string): Set<string> {
  const s = new Set<string>();
  for (const x of [tekst, tekst.replace(/[\s.-]/g, "")]) for (const m of x.matchAll(/\d+/g)) s.add(m[0].replace(/^0+(?=\d)/, ""));
  return s;
}

const like = (a: number, b: number) => Math.abs(a - b) < 0.005;
const tekstIInnbetaling = (t: Pick<Innbetaling, "melding" | "referanse">) => [t.melding, t.referanse].filter(Boolean).join(" ");
// Fakturanumrene i en grunn: de fem første, og hvor mange til.
function nummerliste(f: { fakturanummer: number }[]): string {
  const n = f.map((x) => x.fakturanummer).sort((a, b) => a - b);
  return n.length > 5 ? `${n.slice(0, 5).join(", ")} og ${n.length - 5} til` : n.join(", ");
}

export function finnFaktura(t: Innbetaling, apne: ApenFaktura[]): Treff {
  const tekst = tekstIInnbetaling(t);
  const tall = tallITekst(tekst);

  // KID: entydig, registreres når beløpet ikke er for høyt.
  const siffer = sifferITekst(tekst);
  const viaKid = apne.filter((f) => {
    const kid = f.kid?.replace(/^0+(?=\d)/, "");
    return !!kid && kid.length >= 6 && siffer.has(kid);
  });
  if (viaKid.length === 1) {
    const f = viaKid[0];
    if (t.belop <= f.utestaende + 0.005) return { status: "koblet", faktura_id: f.id, grunn: `KID ${f.kid}${t.belop < f.utestaende - 0.005 ? " (delbetaling)" : ""}` };
    return { status: "forslag", faktura_id: f.id, grunn: `KID ${f.kid}, men beløpet er høyere enn det som gjenstår (${kr(f.utestaende)})` };
  }

  // Fakturanummeret i meldingen. Et tall kan være noe annet (et årstall, en leilighet, et antall):
  // det teller bare når det står «faktura» e.l. foran, når betaleren er kunden, eller når beløpet
  // stemmer og tallet ikke er kort (et tall under 100 uten «faktura» foran kan være hva som helst).
  const viaNummer = apne
    .map((f) => {
      const her = tall.filter((x) => x.tall === String(f.fakturanummer));
      const merket = her.some((x) => x.merket);
      return { f, her: her.length > 0, merket, kort: !merket && f.fakturanummer < 100, belop: like(t.belop, f.utestaende), betaler: sammeNavn(t.betaler, f.kunde) };
    })
    .filter((x) => x.her && (x.merket || x.betaler || (x.belop && !x.kort)));
  if (viaNummer.length === 1) {
    const { f, kort, belop, betaler } = viaNummer[0];
    const grunn = `Fakturanummer ${f.fakturanummer} i meldingen`;
    if (t.belop > f.utestaende + 0.005) return { status: "forslag", faktura_id: f.id, grunn: `${grunn}, men beløpet er høyere enn det som gjenstår (${kr(f.utestaende)})` };
    if (belop) return { status: "koblet", faktura_id: f.id, grunn };
    if (betaler && !kort) return { status: "koblet", faktura_id: f.id, grunn: `${grunn} (delbetaling)` };
    // «faktura» foran, eller et kort tall, og et lavere beløp: kanskje en delbetaling.
    return { status: "forslag", faktura_id: f.id, grunn: `${grunn}, men beløpet er ${kr(t.belop)} av ${kr(f.utestaende)}` };
  }
  if (viaNummer.length > 1) return { status: "uavklart", grunn: `Kan gjelde fakturaene ${nummerliste(viaNummer.map((x) => x.f))}` };

  // Samme beløp som det som gjenstår. Fra kunden selv (sikkert navn, og bare den kunden): registreres
  // på den eldste ubetalte. Ellers et forslag når betaleren kan være kunden, eller når bare én
  // faktura har beløpet.
  const sammeBelop = apne.filter((f) => like(f.utestaende, t.belop));
  const fraKunden = sammeBelop.filter((f) => sammeNavn(t.betaler, f.kunde));
  const kandidater = fraKunden.length ? fraKunden : sammeBelop.length === 1 ? sammeBelop : [];
  if (kandidater.length) {
    const eldste = [...kandidater].sort((a, b) => (a.forfallsdato ?? "").localeCompare(b.forfallsdato ?? "") || a.fakturanummer - b.fakturanummer)[0];
    if (!fraKunden.length) return { status: "forslag", faktura_id: eldste.id, grunn: "Samme beløp" };
    const sikker = new Set(fraKunden.map((f) => f.kunde_id)).size === 1 && sikkertNavn(t.betaler, eldste.kunde);
    const grunn = `Samme beløp og betaler${kandidater.length > 1 ? ` (den eldste av ${kandidater.length} ubetalte)` : ""}`;
    return { status: sikker ? "koblet" : "forslag", faktura_id: eldste.id, grunn };
  }
  if (sammeBelop.length > 1) return { status: "uavklart", grunn: `Samme beløp som fakturaene ${nummerliste(sammeBelop)}` };
  return { status: "uavklart", grunn: null };
}

// Kan innbetalingen gjelde fakturaen? For forslagene fra AI-en: beløpet er ikke høyere enn det som
// gjenstår, og beløpet, betaleren eller fakturanummeret (med «faktura» foran) stemmer. Uten noe av
// det er det en gjetning, og da blir det ikke noe forslag av seg selv.
export function rimelig(
  t: Pick<Innbetaling, "belop" | "betaler" | "melding" | "referanse">,
  f: { fakturanummer: number; kunde: string; utestaende: number },
): boolean {
  if (t.belop > f.utestaende + 0.005) return false;
  return (
    like(t.belop, f.utestaende) ||
    sammeNavn(t.betaler, f.kunde) ||
    tallITekst(tekstIInnbetaling(t)).some((x) => x.merket && x.tall === String(f.fakturanummer))
  );
}

export const apneFakturaer = (db: Db, orgId: string) =>
  alle<ApenFaktura>(
    db,
    `select f.id, f.fakturanummer, f.kid, f.kunde_id, coalesce(f.kunde ->> 'navn', k.navn) as kunde, f.forfallsdato,
            f.sum_inkl_mva - f.kreditert_belop - f.betalt_belop as utestaende
       from faktura.fakturaer f join faktura.kunder k on k.id = f.kunde_id
      where f.org_id = $1 and f.type = 'faktura' and f.status = 'utstedt'
        and f.sum_inkl_mva - f.kreditert_belop - f.betalt_belop > 0`,
    [orgId],
  );

// ---------------------------------------------------------------------------
// Henting
// ---------------------------------------------------------------------------

// Samtykket er gått ut eller trukket tilbake (eller nøkkelen virker ikke lenger): brukeren
// må koble til på nytt. Andre feil (banken svarer ikke o.l.) prøves igjen neste gang.
const utloptFeil = (f: BankFeil) =>
  f.status === 401 || f.status === 403 || /(EXPIRED|REVOKED|CLOSED|INVALID)_?SESSION|SESSION_?(EXPIRED|REVOKED|CLOSED|INVALID)|CONSENT/i.test(f.kode ?? "");

type Resultat = { nye: number; koblet: number; forslag: number };
// Hvorfor det hentes: de faste hentetidene (uten brukeren), «Hent nå», appen er åpnet, eller
// rett etter BankID. Bare de automatiske teller mot bankens grense (fire i døgnet).
export type Hentekilde = "automatisk" | "manuell" | "apnet" | "tilkoblet";
type Hentelogg = { fra: string | null; kontoer: number; transaksjoner: number; inn: number; ventende: number; nyeste: string | null };
// Hvor mange innbetalinger AI-en kan se på i én henting (tak på kostnaden, og den første
// hentingen kan ha mange). feil: feil på rad; etter to prøves det ikke mer denne gangen.
type AiBudsjett = { igjen: number; feil: number };
const AI_PER_HENTING = 20;

// Lagrer innbetalingen (én gang) og kobler den til en faktura om det går.
async function lagreOgKoble(orgId: string, kontonummer: string, t: Innbetaling, r: Resultat, ai: AiBudsjett) {
  const ny = await somSystem((db) =>
    en<{ id: string }>(
      db,
      `insert into faktura.banktransaksjoner (org_id, konto, ekstern_id, dato, belop, valuta, betaler, betaler_konto, melding, referanse)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (org_id, konto, ekstern_id) do nothing returning id`,
      [orgId, kontonummer, t.ekstern_id, t.dato, t.belop, t.valuta, t.betaler, t.betaler_konto, t.melding, t.referanse],
    ),
  );
  if (!ny) return;
  r.nye++;
  if (t.valuta !== "NOK") return;
  const apne = await somSystem((db) => apneFakturaer(db, orgId));
  let treff = finnFaktura(t, apne);
  if (treff.status === "koblet") {
    try {
      await somSystem((db) => db.query("select faktura.koble_banktransaksjon($1, $2, $3)", [ny.id, treff.faktura_id, treff.grunn]));
      r.koblet++;
      return;
    } catch (e) {
      logg("WARNING", "Kunne ikke registrere innbetalingen automatisk", { org_id: orgId, id: ny.id, feil: (e as Error).message });
      treff.status = "forslag";
    }
  }
  // AI-en spørres bare når en av fakturaene kan passe (rimelig): ellers blir det ikke noe forslag uansett.
  if (treff.status === "uavklart" && ai.igjen > 0 && apne.some((f) => rimelig(t, f))) treff = await medAi(orgId, ny.id, t, treff, ai);
  if (treff.status === "forslag") r.forslag++;
  await somSystem((db) =>
    db.query("update faktura.banktransaksjoner set status = $2, faktura_id = $3, grunn = $4 where id = $1", [
      ny.id,
      treff.status,
      treff.status === "forslag" ? treff.faktura_id : null,
      treff.grunn,
    ]),
  );
}

// Reglene fant ingen faktura: et forslag fra AI-en når den er rimelig sikker og noe i
// innbetalingen også stemmer med fakturaen (rimelig). Alltid bare et forslag som brukeren
// bekrefter. Ellers, eller går det galt, blir innbetalingen uavklart.
async function medAi(orgId: string, id: string, t: Innbetaling, treff: Treff, ai: AiBudsjett): Promise<Treff> {
  ai.igjen--;
  try {
    const f = await foreslaFaktura(somSystem, orgId, { id, ...t });
    ai.feil = 0;
    if (f.faktura && f.sikkerhet !== "lav" && rimelig(t, f.faktura)) return { status: "forslag", faktura_id: f.faktura.id, grunn: `AI: ${f.grunn}` };
  } catch (e) {
    // Kvoten for måneden er brukt opp: ikke flere forsøk denne gangen.
    if ((e as { status?: number }).status === 429 || ++ai.feil >= 2) ai.igjen = 0;
    logg("WARNING", "AI-forslaget for innbetalingen feilet", { org_id: orgId, id, feil: (e as Error).message });
  }
  return treff;
}

// Forslagene appen har laget av seg selv (ikke rørt av noen), sjekkes på nytt ved hver henting
// mot fakturaene slik de er nå: det reglene nå er sikre på, registreres; et forslag som ikke
// lenger passer (fakturaen er betalt, eller forslaget ble laget med de gamle, løsere reglene),
// blir uavklart; og et AI-forslag beholdes så lenge det er rimelig. Forslag brukeren selv har
// bedt AI-en om, røres ikke: de har behandlet_av (0134), og de fra før har «AI (usikker)», som bare
// «Foreslå med AI» i appen lager. Gir hvor mange som ble registrert.
export async function sjekkForslagene(orgId: string): Promise<number> {
  const [forslag, forst] = await somSystem(
    async (db) =>
      [
        await alle<Innbetaling & { id: string; faktura_id: string | null; grunn: string | null }>(
          db,
          `select id, ekstern_id, dato, belop, valuta, betaler, betaler_konto, melding, referanse, faktura_id, grunn
             from faktura.banktransaksjoner
            where org_id = $1 and status = 'forslag' and behandlet_av is null and valuta = 'NOK'
              and coalesce(grunn, '') not like 'AI (usikker)%'
            order by dato, opprettet`,
          [orgId],
        ),
        await apneFakturaer(db, orgId),
      ] as const,
  );
  let apne = forst;
  let registrert = 0;
  for (const t of forslag) {
    let treff = finnFaktura(t, apne);
    if (treff.status === "uavklart" && t.grunn?.startsWith("AI")) {
      const f = apne.find((x) => x.id === t.faktura_id);
      if (f && rimelig(t, f)) continue;
    }
    if (treff.status === "koblet") {
      try {
        await somSystem((db) => db.query("select faktura.koble_banktransaksjon($1, $2, $3)", [t.id, treff.faktura_id, treff.grunn]));
        registrert++;
        // Det som gjenstår på fakturaen, er endret.
        apne = await somSystem((db) => apneFakturaer(db, orgId));
        continue;
      } catch (e) {
        logg("WARNING", "Kunne ikke registrere innbetalingen automatisk", { org_id: orgId, id: t.id, feil: (e as Error).message });
        treff = { ...treff, status: "forslag" };
      }
    }
    if (treff.status === "forslag" && treff.faktura_id === t.faktura_id && treff.grunn === t.grunn) continue;
    // Bare om ingen har rørt den i mellomtiden.
    await somSystem((db) =>
      db.query("update faktura.banktransaksjoner set status = $2, faktura_id = $3, grunn = $4 where id = $1 and status = 'forslag' and behandlet_av is null", [
        t.id,
        treff.status,
        treff.status === "forslag" ? treff.faktura_id : null,
        treff.grunn,
      ]),
    );
  }
  if (registrert) logg("INFO", "Forslag registrert ved ny sjekk", { org_id: orgId, antall: registrert });
  return registrert;
}

// Neste henting fra kontoene starter her, uten å røre resten av koblingen: en fornyelse
// kan ha byttet ut kontoene i mellomtiden.
const merkHentet = (id: string, kontonr: string[], fra: string) =>
  somSystem((db) =>
    db.query(
      `update faktura.bankkoblinger
          set kontoer = (select coalesce(jsonb_agg(case when x ->> 'kontonr' = any($2::text[]) then x || jsonb_build_object('hent_fra', $3::text) else x end
                                                   order by n), '[]')
                           from jsonb_array_elements(kontoer) with ordinality as e(x, n)),
              sist_hentet = now(), siste_feil = null
        where id = $1`,
      [id, kontonr, fra],
    ),
  );

// Hver henting fra en bank lagres (faktura.bankhentinger), med hva banken sendte og hva som ble
// nytt eller feilen, og logges, så det går an å se hva de automatiske hentingene får.
async function loggHenting(orgId: string, k: Bankkobling, kilde: Hentekilde, h: Hentelogg, r: Resultat, feil: string | null) {
  logg(feil ? "WARNING" : "INFO", "Henting fra banken", { org_id: orgId, bank: k.bank, kilde, ...h, ...r, ...(feil ? { feil } : {}) });
  try {
    await somSystem(async (db) => {
      await db.query(
        `insert into faktura.bankhentinger (org_id, kobling_id, bank, kilde, fra, kontoer, transaksjoner, inn, ventende, nye, koblet, forslag, nyeste, feil)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [orgId, k.id, k.bank, kilde, h.fra, h.kontoer, h.transaksjoner, h.inn, h.ventende, r.nye, r.koblet, r.forslag, h.nyeste, feil],
      );
      await db.query("select faktura.rydd_bankhentinger($1)", [orgId]);
    });
  } catch (e) {
    logg("WARNING", "Kunne ikke lagre hentingen", { org_id: orgId, feil: (e as Error).message });
  }
}

// Kontoens reserverte innbetalinger (ikke bokført i banken ennå) erstattes med dem banken sender
// nå, så de som er bokført eller slettet i banken, forsvinner. Hver får fakturaen den trolig
// gjelder (samme regler som for de bokførte), men registreres ikke før banken har bokført den.
async function lagreReserverte(orgId: string, kontonummer: string, reserverte: Innbetaling[]) {
  await somSystem(async (db) => {
    await db.query("delete from faktura.reserverte_innbetalinger where org_id = $1 and konto = $2 and not (ekstern_id = any($3::text[]))", [
      orgId,
      kontonummer,
      reserverte.map((t) => t.ekstern_id),
    ]);
    const apne = reserverte.length ? await apneFakturaer(db, orgId) : [];
    for (const t of reserverte) {
      const treff = t.valuta === "NOK" ? finnFaktura(t, apne) : null;
      await db.query(
        `insert into faktura.reserverte_innbetalinger (org_id, konto, ekstern_id, dato, belop, valuta, betaler, betaler_konto, melding, referanse, faktura_id, grunn)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         on conflict (org_id, konto, ekstern_id) do update
            set dato = excluded.dato, belop = excluded.belop, valuta = excluded.valuta, betaler = excluded.betaler,
                betaler_konto = excluded.betaler_konto, melding = excluded.melding, referanse = excluded.referanse,
                faktura_id = excluded.faktura_id, grunn = excluded.grunn, sist_sett = now()`,
        [orgId, kontonummer, t.ekstern_id, t.dato, t.belop, t.valuta, t.betaler, t.betaler_konto, t.melding, t.referanse,
         treff?.faktura_id ?? null, treff?.faktura_id ? treff.grunn : null],
      );
    }
  });
}

// Bankpostene (0091_bankposter.sql, bankAvstemming.ts): alle de bokførte transaksjonene på kontoen,
// inn og ut, lagres én gang (saldoen etter hver oppdateres), og at kontoen er hentet fra datoen.
async function lagreBankposter(orgId: string, kontonummer: string, poster: Bankpost[], fra: string) {
  await somSystem(async (db) => {
    for (const p of poster)
      await db.query(
        `insert into faktura.bankposter (org_id, konto, ekstern_id, dato, belop, valuta, motpart, motpart_konto, melding, referanse, saldo)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (org_id, konto, ekstern_id) do update set saldo = coalesce(excluded.saldo, faktura.bankposter.saldo)`,
        [orgId, kontonummer, p.ekstern_id, p.dato, p.belop, p.valuta, p.motpart, p.motpart_konto, p.melding, p.referanse, p.saldo],
      );
    await db.query(
      `insert into faktura.bankpost_kontoer (org_id, konto, hentet_fra) values ($1, $2, $3)
       on conflict (org_id, konto) do update set hentet_fra = least(faktura.bankpost_kontoer.hentet_fra, excluded.hentet_fra), oppdatert = now()`,
      [orgId, kontonummer, fra],
    );
  });
}

// Henter nye innbetalinger fra kontoene som er lagt inn i Admin Konsoll, i én eller alle
// bankene, og kobler dem til fakturaene.
export async function hentInnbetalinger(orgId: string, valg: { koblingId?: string; psu?: Psu; kilde?: Hentekilde } = {}): Promise<Resultat> {
  const resultat: Resultat = { nye: 0, koblet: 0, forslag: 0 };
  const kilde: Hentekilde = valg.kilde ?? (valg.psu ? "manuell" : "automatisk");
  const [app, koblinger, egne, start, aiAktiv, regnskap] = await somSystem(
    async (db) =>
      [
        await bankApp(db, orgId),
        await alle<Bankkobling>(
          db,
          "select * from faktura.bankkoblinger where org_id = $1 and status = 'aktiv' and okt_id is not null and ($2::uuid is null or id = $2) order by opprettet",
          [orgId, valg.koblingId ?? null],
        ),
        await egneKontoer(db, orgId),
        (await en<{ fra: string | null }>(db, "select faktura.bank_fra($1)::text as fra", [orgId]))?.fra ?? null,
        Boolean(
          (await en<{ ai_aktiv: boolean }>(db, "select ai_aktiv and faktura.har_funksjon(id, 'ai') as ai_aktiv from faktura.organisasjoner where id = $1", [orgId]))
            ?.ai_aktiv,
        ),
        // Regnskapet: bankpostene lagres, fra og med startdatoen for banken, og hvor langt tilbake
        // de er hentet for hver konto.
        (await en<{ paa: boolean; fra: string | null; hentet: Record<string, string> | null }>(
          db,
          `select faktura.har_funksjon($1, 'regnskap') as paa, (select to_char(bank_fra, 'YYYY-MM-DD') from faktura.regnskap_oppsett where org_id = $1) as fra,
                  (select jsonb_object_agg(konto, to_char(hentet_fra, 'YYYY-MM-DD')) from faktura.bankpost_kontoer where org_id = $1) as hentet`,
          [orgId],
        ))!,
      ] as const,
  );
  if (!app) return resultat;
  const ai: AiBudsjett = { igjen: aiPaa() && aiAktiv ? AI_PER_HENTING : 0, feil: 0 };
  // Innbetalinger fra før startdatoen (som standard dagen organisasjonen begynte med Admin
  // Konsoll) hentes ikke, og de som er hentet fra før, ryddes bort.
  const startdato = start ?? iDag(-60);
  try {
    await somSystem(async (db) => {
      await db.query("select faktura.rydd_banktransaksjoner($1)", [orgId]);
      // Reserverte fra kontoer som ikke er hentet fra på flere dager (banken eller kontoen er fjernet).
      await db.query("delete from faktura.reserverte_innbetalinger where org_id = $1 and sist_sett < now() - interval '3 days'", [orgId]);
    });
  } catch (e) {
    logg("ERROR", "Kunne ikke rydde gamle innbetalinger", { org_id: orgId, feil: (e as Error).message });
  }
  // Forslagene fra før sjekkes mot fakturaene slik de er nå, før de nye innbetalingene kobles:
  // da får de eldste innbetalingene de eldste fakturaene.
  await sjekkForslagene(orgId).catch((e) => logg("WARNING", "Kunne ikke sjekke forslagene på nytt", { org_id: orgId, feil: (e as Error).message }));

  for (const k of koblinger) {
    const kontoer = (k.kontoer ?? []).filter((x) => egne.has(x.kontonr));
    if (!kontoer.length) continue;
    const h: Hentelogg = { fra: null, kontoer: 0, transaksjoner: 0, inn: 0, ventende: 0, nyeste: null };
    const for_ = { ...resultat };
    const iBanken = (): Resultat => ({ nye: resultat.nye - for_.nye, koblet: resultat.koblet - for_.koblet, forslag: resultat.forslag - for_.forslag });
    try {
      for (const konto of kontoer) {
        const fra = senest(hentesFra(k, konto) ?? iDag(-60), startdato);
        // Bankpostene fra startdatoen for banken i regnskapet som ikke er hentet før (høyst 89 dager
        // tilbake, som bankene tillater uten BankID): samme kall, fra en tidligere dato.
        const tilbake = regnskap.paa && regnskap.fra ? senest(regnskap.fra, iDag(-89)) : null;
        const hentet = regnskap.hentet?.[konto.kontonr] ?? null;
        const fraKall = tilbake && tilbake < fra && (!hentet || tilbake < hentet) ? tilbake : fra;
        const rader = await hentTransaksjoner(app.nokkel, konto.uid, fraKall, valg.psu);
        const o = oppsummer(rader, iDag(), konto.kontonr);
        // Betalinger fra kontoen som ligger klare i banken, er ikke reserverte innbetalinger
        // (erReservertInn i enableBanking.ts).
        let reserverte: Innbetaling[] | null = tilReserverte(rader, iDag(), konto.kontonr);
        // Med brukeren til stede, og uten reserverte i svaret: spør etter dem for seg (ikke alle
        // banker sender dem uten at det bes om det). Aldri på de faste hentetidene, der det ville
        // brukt av bankens grense for hentinger uten brukeren. Går det galt, blir de reserverte
        // som er lagret fra før, stående.
        if (valg.psu && !reserverte.length) {
          try {
            reserverte = tilReserverte(await hentTransaksjoner(app.nokkel, konto.uid, fra, valg.psu, "PDNG"), iDag(), konto.kontonr);
          } catch (e) {
            reserverte = null;
            logg("WARNING", "Kunne ikke hente reserverte innbetalinger", { org_id: orgId, bank: k.bank, feil: (e as Error).message });
          }
        }
        Object.assign(h, {
          fra: !h.fra || fraKall < h.fra ? fraKall : h.fra,
          kontoer: h.kontoer + 1,
          transaksjoner: h.transaksjoner + o.transaksjoner,
          inn: h.inn + o.inn,
          ventende: h.ventende + (reserverte?.length ?? o.ventende),
          nyeste: o.nyeste && (!h.nyeste || o.nyeste > h.nyeste) ? o.nyeste : h.nyeste,
        });
        for (const t of tilInnbetalinger(rader)) if (t.dato >= startdato) await lagreOgKoble(orgId, konto.kontonr, t, resultat, ai);
        if (regnskap.paa) {
          await lagreBankposter(orgId, konto.kontonr, tilBankposter(rader), fraKall);
          // Saldoen i banken, når brukeren er til stede (teller ikke mot grensen for hentinger).
          if (valg.psu)
            await hentSaldo(app.nokkel, konto.uid, valg.psu, iDag())
              .then((s) =>
                s
                  ? somSystem((db) =>
                      db.query("update faktura.bankpost_kontoer set saldo = $3, saldo_dato = $4, oppdatert = now() where org_id = $1 and konto = $2", [
                        orgId,
                        konto.kontonr,
                        s.belop,
                        s.dato,
                      ]),
                    )
                  : null,
              )
              .catch((e) => logg("WARNING", "Kunne ikke hente saldoen", { org_id: orgId, bank: k.bank, feil: (e as Error).message }));
        }
        if (reserverte)
          await lagreReserverte(
            orgId,
            konto.kontonr,
            reserverte.filter((t) => t.dato >= startdato),
          ).catch((e) => logg("WARNING", "Kunne ikke lagre de reserverte innbetalingene", { org_id: orgId, bank: k.bank, feil: (e as Error).message }));
      }
      // Neste gang hentes de siste dagene på nytt: banker kan bokføre noen dager etter.
      await merkHentet(k.id, kontoer.map((x) => x.kontonr), iDag(-5));
      await loggHenting(orgId, k, kilde, h, iBanken(), null);
    } catch (e) {
      const f = e instanceof BankFeil ? e : new BankFeil((e as Error).message, 500);
      const utlopt = utloptFeil(f);
      logg(utlopt ? "WARNING" : "ERROR", "Henting fra banken feilet", { org_id: orgId, bank: k.bank, kilde, status: f.status, feil: f.message });
      await loggHenting(orgId, k, kilde, h, iBanken(), f.status ? `${f.message} (${f.status}${f.kode ? ` ${f.kode}` : ""})` : f.message);
      await oppdater(
        k.id,
        utlopt
          ? { sist_hentet: new Date().toISOString(), status: "feil", siste_feil: "Tilgangen til banken har gått ut eller er trukket tilbake. Koble til banken på nytt." }
          : { sist_hentet: new Date().toISOString(), siste_feil: f.message },
      );
      if (utlopt)
        await varsle(orgId, `Koble til ${k.bank} på nytt`, `Appen får ikke lenger lese innbetalingene fra ${k.bank}. Forny tilgangen med BankID.`, "/innstillinger?fane=faktura&del=bank");
    }
  }
  if (resultat.forslag > 0)
    await varsle(
      orgId,
      resultat.forslag === 1 ? "En innbetaling må bekreftes" : `${resultat.forslag} innbetalinger må bekreftes`,
      "Appen har funnet fakturaen som trolig er betalt. Se over og bekreft.",
      "/innbetalinger",
    );
  return resultat;
}

async function varsle(orgId: string, tittel: string, tekst: string, url: string) {
  try {
    await sendVarsel({ hendelse: "bank", org_id: orgId, tittel, tekst, url, tag: `bank-${orgId}` });
  } catch (e) {
    logg("WARNING", "Kunne ikke sende varsel", { org_id: orgId, feil: (e as Error).message });
  }
}

// Merker banken som hentet nå, om den ikke er hentet siden hentetiden. Gir false når en
// annen kjøring (eller «Hent nå») kom først.
const taHentetid = async (id: string, naa: Date, hentetid: Date) =>
  Boolean(
    await somSystem((db) =>
      en(
        db,
        "update faktura.bankkoblinger set sist_hentet = $2 where id = $1 and (sist_hentet is null or sist_hentet < $3) returning id",
        [id, naa.toISOString(), hentetid.toISOString()],
      ),
    ),
  );

// Planlegger henting for bankene som ikke er hentet siden siste hentetid. Kjøres hvert
// minutt; en hentetid som ble gått glipp av (f.eks. under en utrulling), tas igjen til neste.
// Varsler også (på dagtid) når samtykket til en bank snart går ut.
export async function planleggBankhenting(naa = new Date()): Promise<number> {
  const hentetid = sisteHentetid(naa);
  const timeOslo = Number(iOslo(naa).klokke.slice(0, 2));
  const dagtid = timeOslo >= 6 && timeOslo <= 21;
  if (!hentetid && !dagtid) return 0;
  const uke = new Date(naa.getTime() + 7 * 86400_000).toISOString();
  const rader = await somSystem((db) =>
    alle<Bankkobling & { skal_hentes: boolean }>(
      db,
      `select k.*,
              coalesce(k.sist_hentet < $1::timestamptz, $1 is not null)
              and exists (select 1 from jsonb_array_elements(k.kontoer) x
                           where x ->> 'kontonr' in (select o.kontonr from faktura.organisasjoner o where o.id = k.org_id
                                                     union select e.kontonr from faktura.kontoer e where e.org_id = k.org_id)) as skal_hentes
         from faktura.bankkoblinger k
         join faktura.integrasjoner i on i.org_id = k.org_id and i.type = 'bank' and i.status <> 'frakoblet'
        where k.status = 'aktiv' and k.okt_id is not null and faktura.har_funksjon(k.org_id, 'bank')
          and ((k.sist_hentet is null or k.sist_hentet < $1::timestamptz)
               or ($2 and k.gyldig_til < $3::timestamptz and k.varslet_utlop is null))`,
      [hentetid?.toISOString() ?? null, dagtid, uke],
    ),
  );
  let antall = 0;
  for (const k of rader) {
    // Banker uten noen konto som er lagt inn i Admin Konsoll, har ingenting å hente. Bare én
    // kjøring får ta hentetiden (de andre ser at banken alt er merket som hentet).
    if (k.skal_hentes && (await taHentetid(k.id, naa, hentetid!))) {
      await leggIKo({ type: "bank-hent", org_id: k.org_id, kobling_id: k.id });
      antall++;
    }
    const utlop = k.gyldig_til ? Date.parse(somDato(k.gyldig_til)!) : NaN;
    if (dagtid && Number.isFinite(utlop) && utlop - naa.getTime() < 7 * 86400_000 && !k.varslet_utlop) {
      await oppdater(k.id, { varslet_utlop: naa.toISOString() });
      await varsle(
        k.org_id,
        `Tilgangen til ${k.bank} går snart ut`,
        `Appen kan lese innbetalingene til ${new Date(utlop).toLocaleDateString("nb-NO", { timeZone: "Europe/Oslo" })}. Forny med BankID under Innstillinger → Faktura → Bank.`,
        "/innstillinger?fane=faktura&del=bank",
      );
    }
  }
  return antall;
}
