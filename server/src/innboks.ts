// Innboksen for plattformen (Plattform → Innboks, 0132_innboks.sql, docs/domene.md «E-post til
// domenet»). E-post til adminkonsoll.no (post@adminkonsoll.no) tas imot av Resend (MX-oppføringen),
// som sier fra med hendelsen email.received til webhooken (resendWebhook.ts). Webhooken lagrer det
// Resend melder (avsender, mottakere, emne) og legger hentingen i køen. Workeren varsler
// plattformadministratorene (push) første gang og henter teksten, html-en og vedleggene fra Resend
// med API-nøkkelen. Nøkkelen må ha full tilgang: en nøkkel som bare kan sende, får ikke lese
// e-posten som kommer inn, og da står det i innboksen hva som må gjøres.
//
// Plattformadministratoren arkiverer, sletter, svarer og videresender, og kan krysse av for flere
// e-poster og merke dem som lest eller ulest, arkivere eller slette dem på én gang
// (0142_innboks_flere.sql). Svaret sendes fra Admin Konsoll gjennom Resend med svaradressen til
// innboksen (KONTAKT_EPOST), og lagres på e-posten (0140_innboks_arkiv_svar.sql). Videresendingen
// sendes på samme måte, med egen tekst over e-posten og vedleggene som er valgt
// (0143_innboks_videresend.sql).
// Ingenting videresendes eller besvares automatisk (det kunne gitt en sløyfe).
//
// DMARC-rapportene fra mottakerne kommer hit også (rua=post@adminkonsoll.no). Workeren leser dem
// (dmarc.ts): en rapport der alt besto, arkiveres uten varsel, og består noe ikke, får
// plattformadministratorene et eget varsel. Kan rapporten ikke leses, er den en vanlig e-post.
import { Hono, type Context } from "hono";
import { Resend, type ErrorResponse } from "resend";
import { z } from "zod";
import { config } from "./config.js";
import { en, somBetrodd, somSystem } from "./db.js";
import { erDmarcEmne, lesDmarcEpost, type Fil } from "./dmarc.js";
import { ApiFeil } from "./feil.js";
import { sendVarsel } from "./push.js";
import { epost, leggIKo, type EpostMelding } from "./tjenester.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

// Grensene for det som lagres (databasen har de samme). Vedlegg over grensen står i lista med
// navn og størrelse, men lastes ikke ned.
export const MAKS_TEKST = 1024 * 1024; // tegn
export const MAKS_HTML = 8 * 1024 * 1024; // tegn; bildene i e-posten står i html-en (data:)
export const MAKS_VEDLEGG = 10 * 1024 * 1024; // byte per vedlegg
export const MAKS_VEDLEGG_TOTALT = 25 * 1024 * 1024; // byte per e-post

// Tekst fra avsenderen: uten NUL-tegn (Postgres tar dem ikke) og ikke lenger enn grensen.
const ren = (t: string | null | undefined, maks: number) => (t ?? "").replace(/\u0000/g, "").slice(0, maks);
const liste = (l: (string | null | undefined)[] | null | undefined) =>
  (l ?? [])
    .map((a) => ren(a, 500).trim())
    .filter(Boolean)
    .slice(0, 50);

// Tidspunktet fra Resend (ISO 8601, eller med mellomrom og «+00» slik Postgres skriver det).
function tidspunkt(t: string | null | undefined): string | null {
  if (!t) return null;
  const iso = t.trim().replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// «Kari Kunde <kari@example.com>» → «Kari Kunde»; uten navn: adressen.
export function avsendernavn(fra: string): string {
  const m = fra.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return (m ? m[1].trim() || m[2].trim() : fra.trim()) || "ukjent avsender";
}

// ---------------------------------------------------------------------------
// Webhooken (API-et): hendelsen email.received
// ---------------------------------------------------------------------------

const Mottatt = z.object({
  email_id: z.string().trim().min(1).max(200),
  created_at: z.string().max(100).nullish(),
  from: z.string().nullish(),
  to: z.array(z.string().nullable()).nullish(),
  cc: z.array(z.string().nullable()).nullish(),
  subject: z.string().nullish(),
  message_id: z.string().nullish(),
});

export async function mottaInnboksEpost(data: unknown): Promise<void> {
  const d = Mottatt.parse(data);
  const r = (await somSystem((db) =>
    en<{ r: { id: string; ny: boolean; hentet: boolean } }>(db, "select faktura.motta_innboks_epost($1, $2, $3, $4, $5, $6, $7) as r", [
      d.email_id,
      tidspunkt(d.created_at),
      ren(d.from, 500),
      liste(d.to),
      liste(d.cc),
      ren(d.subject, 998),
      ren(d.message_id, 500) || null,
    ]),
  ))!.r;
  // Samme e-post igjen (Resend prøver på nytt når den ikke fikk svar): hentingen legges i køen
  // igjen bare om den ikke er gjort. Plattformadministratorene varsles uansett bare én gang.
  if (r.ny || !r.hentet) await leggIKo({ type: "innboks-hent", id: r.id, varsle: config.adminEposter });
  logg("INFO", "E-post til innboksen", { innboks_id: r.id, ny: r.ny });
}

// ---------------------------------------------------------------------------
// Workeren: varselet, og innholdet og vedleggene fra Resend
// ---------------------------------------------------------------------------

// Feil som ikke blir borte av å prøve igjen: de lagres på e-posten og vises i innboksen.
function varigFeil(f: ErrorResponse): string | null {
  if (f.name === "restricted_api_key")
    return "Resend-nøkkelen kan bare sende e-post. For å lese e-posten som kommer inn, trenger appen en nøkkel med full tilgang (Full access): lag den i Resend og legg den inn som resend-api-key i Secret Manager.";
  if (f.name === "invalid_api_key" || f.name === "missing_api_key") return "Resend godtok ikke API-nøkkelen (resend-api-key i Secret Manager).";
  if (f.name === "not_found" || f.statusCode === 404) return "Resend finner ikke e-posten (den kan være slettet der).";
  if (f.statusCode === 401 || f.statusCode === 403 || f.statusCode === 422 || f.name === "validation_error" || f.name === "invalid_access")
    return `Resend svarte: ${f.message}`;
  return null;
}

const lagreFeil = (id: string, feil: string) =>
  somSystem((db) => db.query("select faktura.lagre_innboks_innhold($1, null, null, null, null, $2)", [id, feil]));

export async function hentInnboksEpost(o: { id: string; varsle?: string[] }): Promise<void> {
  const e = (
    await somSystem((db) =>
      en<{ r: { resend_id: string; fra: string; emne: string; varsle: boolean } | null }>(db, "select faktura.ta_innboks_til_henting($1) as r", [o.id]),
    )
  )?.r;
  if (!e) return; // slettet i mellomtiden

  // Varselet går først (avsenderen og emnet har vi fra webhooken), så det ikke venter på Resend.
  // En DMARC-rapport varsles først når den er lest (dmarc.ts), og med dette varselet bare når den
  // ikke kan leses.
  const varsle = async () => {
    if (e.varsle && o.varsle?.length)
      await sendVarsel({
        hendelse: "innboks",
        eposter: o.varsle,
        tittel: `E-post fra ${avsendernavn(e.fra)}`,
        tekst: e.emne || "(uten emne)",
        url: `/admin?fane=innboks&epost=${o.id}`,
        tag: `innboks-${o.id}`,
      }).catch((f) => logg("WARNING", "Varselet om e-post til innboksen ble ikke sendt", { innboks_id: o.id, feil: (f as Error).message }));
  };
  const dmarc = erDmarcEmne(e.emne);
  if (!dmarc) await varsle();

  if (!config.resendNokkel || config.resendNokkel === "ikke-satt") {
    await lagreFeil(o.id, "Resend er ikke satt opp (resend-api-key i Secret Manager).");
    if (dmarc) await varsle();
    return;
  }
  const resend = new Resend(config.resendNokkel);
  const { data, error } = await resend.emails.receiving.get(e.resend_id);
  if (error) {
    const varig = varigFeil(error);
    if (!varig) throw new Error(`Resend svarte ikke på hentingen av e-posten: ${error.message}`); // Cloud Tasks prøver igjen
    logg("WARNING", "E-posten til innboksen kunne ikke hentes", { innboks_id: o.id, feil: error.name });
    await lagreFeil(o.id, varig);
    if (dmarc) await varsle();
    return;
  }

  const html = data.html && data.html.length <= MAKS_HTML ? ren(data.html, MAKS_HTML) : null;
  let tekst = data.text ? ren(data.text, MAKS_TEKST) : null;
  if (data.html && !html) tekst = `${tekst ?? ""}${tekst ? "\n\n" : ""}(HTML-versjonen av e-posten var for stor til å vises her.)`;

  // Vedleggene først: innholdet lagres sist, så en henting som feiler halvveis, prøves igjen.
  let totalt = 0;
  const filer: Fil[] = []; // det som er lastet ned, for DMARC-rapporten
  for (const v of (data.attachments ?? []).slice(0, 50)) {
    // Bildene i selve e-posten står alt i html-en; uten html-en er de vanlige vedlegg.
    const innebygd = !!html && v.content_disposition === "inline" && !!v.content_id;
    let innhold: Buffer | null = null;
    if (!innebygd && v.size <= MAKS_VEDLEGG && totalt + v.size <= MAKS_VEDLEGG_TOTALT) {
      innhold = await lastNedVedlegg(resend, e.resend_id, v.id);
      if (innhold && (innhold.length > MAKS_VEDLEGG || totalt + innhold.length > MAKS_VEDLEGG_TOTALT)) innhold = null;
      totalt += innhold?.length ?? 0;
      if (innhold) filer.push({ filnavn: v.filename ?? null, type: v.content_type, innhold });
    }
    await somSystem((db) =>
      db.query("select faktura.lagre_innboks_vedlegg($1, $2, $3, $4, $5, $6, $7)", [
        o.id,
        v.id,
        ren(v.filename, 255) || null,
        ren(v.content_type, 255),
        v.size,
        innebygd,
        innhold,
      ]),
    );
  }

  await somSystem((db) =>
    db.query("select faktura.lagre_innboks_innhold($1, $2, $3, $4, $5, null)", [o.id, tekst, html, liste(data.cc), liste(data.reply_to)]),
  );
  logg("INFO", "E-posten til innboksen er hentet", { innboks_id: o.id, vedlegg: data.attachments?.length ?? 0 });
  if (dmarc && !(await lesDmarcEpost(o.id, filer, o.varsle))) await varsle();
}

// Vedlegget fra Resend: en adresse som gjelder en kort stund, og så innholdet derfra. null: Resend
// har det ikke (lenger).
async function lastNedVedlegg(resend: Resend, epostId: string, id: string): Promise<Buffer | null> {
  const { data, error } = await resend.emails.receiving.attachments.get({ emailId: epostId, id });
  if (error) {
    if (varigFeil(error)) return null;
    throw new Error(`Resend svarte ikke på hentingen av vedlegget: ${error.message}`);
  }
  const url = new URL(data.download_url);
  if (url.protocol !== "https:") return null;
  const svar = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (svar.status === 403 || svar.status === 404) return null;
  if (!svar.ok) throw new Error(`Vedlegget kunne ikke lastes ned fra Resend (${svar.status})`);
  return Buffer.from(await svar.arrayBuffer());
}

// Den daglige jobben (worker.ts): e-post som kom for mer enn 12 måneder siden.
export async function slettGammelInnboks(): Promise<number> {
  const n = (await somSystem((db) => en<{ n: number }>(db, "select faktura.slett_gammel_innboks() as n")))!.n;
  if (n) logg("INFO", "Gammel e-post i innboksen er slettet", { antall: n });
  return n;
}

// ---------------------------------------------------------------------------
// Svar fra innboksen
// ---------------------------------------------------------------------------

export const MAKS_SITAT = 20_000; // tegn av e-posten det svares på, sitert under svaret

const escHtml = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
// Linjeskiftene som <br>: e-postprogrammene (Outlook) tar ikke alltid white-space: pre-wrap.
const somHtml = (t: string) => escHtml(t).replace(/\n/g, "<br>");

const osloDato = new Intl.DateTimeFormat("nb-NO", { timeZone: "Europe/Oslo", day: "2-digit", month: "2-digit", year: "numeric" });
const osloKlokke = new Intl.DateTimeFormat("nb-NO", { timeZone: "Europe/Oslo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// «26.12.2026 kl. 09:12», norsk tid.
function norskTid(t: string): string {
  const iso = tidspunkt(t);
  if (!iso) return t;
  const d = new Date(iso);
  return `${osloDato.format(d)} kl. ${osloKlokke.format(d).replace(".", ":")}`;
}

// Message-ID-en til e-posten det svares på, slik den står i In-Reply-To og References, så svaret
// havner i samme tråd hos mottakeren. null: mangler, eller ser ikke ut som en Message-ID.
export function meldingsId(id: string | null | undefined): string | null {
  const t = (id ?? "").replace(/\s+/g, "");
  if (!t) return null;
  const m = t.startsWith("<") ? t : `<${t}>`;
  return /^<[^<>@]+@[^<>@]+>$/.test(m) && /^[\x21-\x7e]+$/.test(m) ? m : null;
}

type Original = { fra: string; mottatt: string; tekst: string | null; meldings_id: string | null };

// Svaret som e-post: det plattformadministratoren skrev, og e-posten det svares på sitert under
// (teksten, ikke html-en, og høyst MAKS_SITAT tegn). Svaradressen er innboksen.
export function lagSvar(o: { id: string; original: Original; til: string[]; kopi: string[]; emne: string; tekst: string }): EpostMelding {
  const original = (o.original.tekst ?? "").replace(/\r\n?/g, "\n").trim();
  const sitat = original.length > MAKS_SITAT ? `${original.slice(0, MAKS_SITAT)}\n[…]` : original;
  const innledning = `${norskTid(o.original.mottatt)} skrev ${o.original.fra}:`;
  const tekst = sitat
    ? `${o.tekst}\n\n${innledning}\n${sitat
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n")}\n`
    : `${o.tekst}\n`;
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a">',
    `<div>${somHtml(o.tekst)}</div>`,
    ...(sitat
      ? [
          `<p style="margin:20px 0 6px;color:#5d6785">${escHtml(innledning)}</p>`,
          `<blockquote style="margin:0;padding:0 0 0 12px;border-left:3px solid #d5dbea;color:#5d6785">${somHtml(sitat)}</blockquote>`,
        ]
      : []),
    "</div>",
  ].join("");
  const ref = meldingsId(o.original.meldings_id);
  return {
    fraNavn: "Admin Konsoll",
    til: o.til,
    kopi: o.kopi,
    svarTil: config.kontaktEpost,
    emne: o.emne,
    tekst,
    html,
    headers: ref ? { "In-Reply-To": ref, References: ref } : undefined,
    idempotensnokkel: `innboks-svar-${o.id}`,
  };
}

const Adresse = z.string().trim().max(254).email("Ugyldig e-postadresse");
const Svar = z
  .object({
    id: z.string().uuid(), // laget av appen: det samme svaret sendt igjen (nytt forsøk) sendes ikke to ganger
    til: z.array(Adresse).min(1, "Skriv hvem svaret skal til").max(20),
    kopi: z.array(Adresse).max(20).default([]),
    emne: z
      .string()
      .transform((t) => t.replace(/[\r\n]+/g, " ").trim())
      .pipe(z.string().min(1, "Skriv et emne").max(998)),
    tekst: z
      .string()
      .max(100_000, "Svaret er for langt")
      .transform((t) => t.replace(/\r\n?/g, "\n").trimEnd())
      .refine((t) => t.trim().length > 0, "Skriv svaret"),
  })
  .refine((s) => s.til.length + s.kopi.length <= 20, "Svaret kan ha høyst 20 mottakere");

// ---------------------------------------------------------------------------
// Videresending fra innboksen
// ---------------------------------------------------------------------------

export const MAKS_VIDERESENDT = 200_000; // tegn av e-posten som videresendes, under teksten

// Tegnene som oftest står med navn i html-en (de med tall regnes ut).
const TEGN: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  aring: "å", Aring: "Å", oslash: "ø", Oslash: "Ø", aelig: "æ", AElig: "Æ",
  auml: "ä", Auml: "Ä", ouml: "ö", Ouml: "Ö", uuml: "ü", Uuml: "Ü", eacute: "é", Eacute: "É", egrave: "è",
  ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  bull: "•", middot: "·", euro: "€", copy: "©", reg: "®", trade: "™", shy: "", zwnj: "", zwj: "",
};

// Html-en som ren tekst, for e-post uten tekstdel (nyhetsbrev o.l.): uten hodet, stilene, skriptene
// og kommentarene, med linjeskift for avsnitt, rader og lister, uten tagger og med tegnene (&amp; …)
// tilbake. Går gjennom html-en én gang, også når en tagg aldri lukkes (en blokk som ikke lukkes, tar
// resten).
export function htmlSomTekst(html: string): string {
  let t = "";
  let fra = 0;
  const start = /<!--|<(head|style|script|title|noscript|template)(?=[\s>/])/gi;
  for (let m = start.exec(html); m; m = start.exec(html)) {
    t += html.slice(fra, m.index);
    const slutt = m[1] ? new RegExp(`</${m[1]}\\s*>`, "gi") : /-->/g;
    slutt.lastIndex = m.index + m[0].length;
    const s = slutt.exec(html);
    fra = s ? s.index + s[0].length : html.length;
    start.lastIndex = fra;
  }
  t += html.slice(fra);
  return t
    .replace(/\s+/g, " ")
    .replace(/<br\b[^<>]*>/gi, "\n")
    .replace(/<\/(p|h[1-6]|blockquote|table)\s*>/gi, "\n\n")
    .replace(/<\/(div|tr|li|ul|ol|section|article|header|footer)\s*>/gi, "\n")
    .replace(/<li\b[^<>]*>/gi, "• ")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^<>]*>/g, "")
    .replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (hele, navn: string) => {
      if (navn[0] !== "#") return TEGN[navn] ?? hele;
      const kode = navn[1] === "x" || navn[1] === "X" ? parseInt(navn.slice(2), 16) : Number(navn.slice(1));
      return kode > 0 && kode <= 0x10ffff && (kode < 0xd800 || kode > 0xdfff) ? String.fromCodePoint(kode) : hele;
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type Videresendes = { fra: string; til: string[]; kopi: string[]; mottatt: string; emne: string; tekst: string | null; html: string | null };
export type Vedlegg = { filnavn: string; data: Uint8Array; type?: string };

// Videresendingen som e-post: det plattformadministratoren skrev (kan være tomt), så e-posten med
// avsender, dato, emne og mottakere og teksten i den (html-en som tekst når e-posten ikke har tekst,
// og høyst MAKS_VIDERESENDT tegn), og vedleggene som er valgt. Den er ny for mottakeren (ikke i en
// tråd); svaradressen er innboksen.
export function lagVideresending(o: { id: string; original: Videresendes; til: string[]; kopi: string[]; emne: string; tekst: string; vedlegg: Vedlegg[] }): EpostMelding {
  const kilde = (o.original.tekst?.trim() ? o.original.tekst : htmlSomTekst(o.original.html ?? "")).replace(/\r\n?/g, "\n").trim();
  const innhold = kilde.length > MAKS_VIDERESENDT ? `${kilde.slice(0, MAKS_VIDERESENDT)}\n[…]` : kilde;
  const hode = [
    "---------- Videresendt e-post ----------",
    `Fra: ${o.original.fra}`,
    `Dato: ${norskTid(o.original.mottatt)}`,
    `Emne: ${o.original.emne || "(uten emne)"}`,
    ...(o.original.til.length ? [`Til: ${o.original.til.join(", ")}`] : []),
    ...(o.original.kopi.length ? [`Kopi: ${o.original.kopi.join(", ")}`] : []),
  ];
  const egen = o.tekst.replace(/\r\n?/g, "\n").trimEnd().replace(/^\n+/, "");
  const tekst = `${egen ? `${egen}\n\n` : ""}${hode.join("\n")}\n${innhold ? `\n${innhold}\n` : ""}`;
  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a">',
    ...(egen ? [`<div>${somHtml(egen)}</div>`] : []),
    `<p style="margin:${egen ? "20px" : "0"} 0 12px;color:#5d6785">${hode.map(escHtml).join("<br>")}</p>`,
    ...(innhold ? [`<div>${somHtml(innhold)}</div>`] : []),
    "</div>",
  ].join("");
  return {
    fraNavn: "Admin Konsoll",
    til: o.til,
    kopi: o.kopi,
    svarTil: config.kontaktEpost,
    emne: o.emne,
    tekst,
    html,
    vedlegg: o.vedlegg.length ? o.vedlegg : undefined,
    idempotensnokkel: `innboks-videresending-${o.id}`,
  };
}

const Videresending = z
  .object({
    id: z.string().uuid(), // laget av appen, som i svaret
    til: z.array(Adresse).min(1, "Skriv hvem e-posten skal videresendes til").max(20),
    kopi: z.array(Adresse).max(20).default([]),
    emne: z
      .string()
      .transform((t) => t.replace(/[\r\n]+/g, " ").trim())
      .pipe(z.string().min(1, "Skriv et emne").max(998)),
    tekst: z
      .string()
      .max(100_000, "Teksten er for lang")
      .default("")
      .transform((t) => t.replace(/\r\n?/g, "\n").trimEnd()),
    vedlegg: z.array(z.string().uuid()).max(50, "Velg høyst 50 vedlegg").default([]),
  })
  .refine((v) => v.til.length + v.kopi.length <= 20, "E-posten kan ha høyst 20 mottakere");

// ---------------------------------------------------------------------------
// Plattformadministratoren: monteres under /api/admin (plattformadmin med totrinn, verifisering.ts)
// ---------------------------------------------------------------------------

// Flere e-poster på én gang (avkrysset i lista). Lista viser de nyeste 300, så «Velg alle» er aldri
// mer enn 300.
const Flere = z.object({
  ider: z.array(z.string().uuid()).min(1, "Velg minst én e-post").max(500, "Velg høyst 500 e-poster om gangen"),
  handling: z.enum(["lest", "ulest", "arkiver", "tilbake", "slett"]),
});

// Filnavnet i Content-Disposition: bare trygge tegn i reservenavnet, og hele navnet i filename*.
function vedleggshode(filnavn: string | null): string {
  const navn = (filnavn ?? "vedlegg").replace(/[\r\n"\\/]/g, "_").slice(0, 200) || "vedlegg";
  return `attachment; filename="${navn.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(navn)}`;
}

export function innboksAdminRuter() {
  const r = new Hono();
  const uuid = (c: Context, navn = "id") => z.string().uuid().parse(c.req.param(navn));
  const bruker = (c: Context) => c.get("bruker").id;

  // Innboksen, eller arkivet (?vis=arkiv).
  r.get("/innboks", async (c) => {
    const arkiv = c.req.query("vis") === "arkiv";
    return c.json((await somBetrodd(bruker(c), (db) => en(db, "select faktura.admin_innboks($1) as d", [arkiv])))!.d);
  });
  // Tallet i menyen.
  r.get("/innboks/uleste", async (c) =>
    c.json({ uleste: (await somBetrodd(bruker(c), (db) => en<{ n: number }>(db, "select faktura.innboks_uleste() as n")))!.n }),
  );
  // E-posten åpnes: da er den lest. Med adressen svarene sendes fra.
  r.get("/innboks/:id", async (c) => {
    const id = uuid(c);
    const d = await somBetrodd(bruker(c), async (db) => {
      await db.query("select faktura.marker_innboks($1, true)", [id]);
      return (await en<{ d: Record<string, unknown> }>(db, "select faktura.admin_innboks_epost($1) as d", [id]))!.d;
    });
    return c.json({ ...d, svar_fra: config.epostAvsender });
  });
  // Arkiver (og les), eller flytt tilbake til innboksen.
  r.put("/innboks/:id/arkivert", async (c) => {
    const id = uuid(c);
    const { arkivert } = z.object({ arkivert: z.boolean() }).parse(await c.req.json());
    await somBetrodd(bruker(c), (db) => db.query("select faktura.arkiver_innboks($1, $2)", [id, arkivert]));
    return c.json({ ok: true });
  });
  // Svar: sendes gjennom Resend først, og lagres når det er sendt. Feiler sendingen, er ingenting
  // lagret, og plattformadministratoren kan prøve igjen (med samme id).
  r.post("/innboks/:id/svar", async (c) => {
    const id = uuid(c);
    const s = Svar.parse(await c.req.json());
    const e = (await somBetrodd(bruker(c), (db) =>
      en<{ d: Original & { svar: { id: string }[] } }>(db, "select faktura.admin_innboks_epost($1) as d", [id]),
    ))!.d;
    if (e.svar.some((x) => x.id === s.id)) return c.json({ ok: true, ny: false });
    let resendId: string;
    try {
      resendId = (await epost().send(lagSvar({ id: s.id, original: e, til: s.til, kopi: s.kopi, emne: s.emne, tekst: s.tekst }))).id;
    } catch (f) {
      logg("WARNING", "Svaret fra innboksen ble ikke sendt", { innboks_id: id, feil: (f as Error).message });
      throw new ApiFeil(502, `Svaret ble ikke sendt: ${(f as Error).message}`);
    }
    await somBetrodd(bruker(c), (db) =>
      db.query("select faktura.lagre_innboks_svar($1, $2, $3, $4, $5, $6, $7)", [s.id, id, s.til, s.kopi, s.emne, s.tekst, resendId]),
    );
    logg("INFO", "Svar sendt fra innboksen", { innboks_id: id, mottakere: s.til.length + s.kopi.length });
    return c.json({ ok: true, ny: true }, 201);
  });
  // Videresend e-posten med egen tekst over og vedleggene som er valgt (de lagrede). Den samme igjen
  // (nytt forsøk fra appen) sendes ikke to ganger.
  r.post("/innboks/:id/videresend", async (c) => {
    const id = uuid(c);
    const v = Videresending.parse(await c.req.json());
    const hentet = await somBetrodd(bruker(c), async (db) => {
      const e = (await en<{ d: Videresendes & { svar: { id: string }[] } }>(db, "select faktura.admin_innboks_epost($1) as d", [id]))!.d;
      if (e.svar.some((x) => x.id === v.id)) return null;
      const vedlegg: Vedlegg[] = [];
      for (const vid of new Set(v.vedlegg)) {
        const x = (await en<{ filnavn: string | null; type: string; data: Buffer }>(db, "select filnavn, type, data from faktura.admin_innboks_vedlegg($1, $2)", [id, vid]))!;
        vedlegg.push({ filnavn: x.filnavn?.trim() || "vedlegg", type: x.type, data: x.data });
      }
      return { e, vedlegg };
    });
    if (!hentet) return c.json({ ok: true, ny: false });
    let resendId: string;
    try {
      resendId = (await epost().send(lagVideresending({ id: v.id, original: hentet.e, til: v.til, kopi: v.kopi, emne: v.emne, tekst: v.tekst, vedlegg: hentet.vedlegg }))).id;
    } catch (f) {
      logg("WARNING", "E-posten i innboksen ble ikke videresendt", { innboks_id: id, feil: (f as Error).message });
      throw new ApiFeil(502, `E-posten ble ikke videresendt: ${(f as Error).message}`);
    }
    await somBetrodd(bruker(c), (db) =>
      db.query("select faktura.lagre_innboks_videresending($1, $2, $3, $4, $5, $6, $7, $8)", [
        v.id, id, v.til, v.kopi, v.emne, v.tekst, hentet.vedlegg.map((x) => x.filnavn), resendId,
      ]),
    );
    logg("INFO", "E-post videresendt fra innboksen", { innboks_id: id, mottakere: v.til.length + v.kopi.length, vedlegg: hentet.vedlegg.length });
    return c.json({ ok: true, ny: true }, 201);
  });
  r.put("/innboks/:id/lest", async (c) => {
    const id = uuid(c);
    const { lest } = z.object({ lest: z.boolean() }).parse(await c.req.json());
    await somBetrodd(bruker(c), (db) => db.query("select faktura.marker_innboks($1, $2)", [id, lest]));
    return c.json({ ok: true });
  });
  // Hent på nytt (etter en feil, f.eks. når Resend-nøkkelen er byttet).
  r.post("/innboks/:id/hent", async (c) => {
    const id = uuid(c);
    await somBetrodd(bruker(c), (db) => db.query("select faktura.bestill_innboks_henting($1)", [id]));
    await leggIKo({ type: "innboks-hent", id });
    return c.json({ ok: true }, 202);
  });
  // Vedlegget lastes alltid ned som fil, aldri vist i appen (det kan være hva som helst).
  r.get("/innboks/:id/vedlegg/:vedlegg", async (c) => {
    const [id, vedlegg] = [uuid(c), uuid(c, "vedlegg")];
    const v = await somBetrodd(bruker(c), (db) =>
      en<{ filnavn: string | null; data: Buffer }>(db, "select filnavn, data from faktura.admin_innboks_vedlegg($1, $2)", [id, vedlegg]),
    );
    if (!v) throw new ApiFeil(404, "Fant ikke vedlegget");
    return new Response(new Uint8Array(v.data), {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": vedleggshode(v.filnavn),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, no-store",
      },
    });
  });
  r.delete("/innboks/:id", async (c) => {
    const id = uuid(c);
    await somBetrodd(bruker(c), (db) => db.query("select faktura.slett_innboks($1)", [id]));
    return c.body(null, 204);
  });
  // Flere på én gang: merk som lest eller ulest, arkiver, flytt tilbake til innboksen eller slett.
  // E-post som er borte i mellomtiden (slettet av en annen), hoppes over; «antall» er hvor mange av
  // de valgte som ble endret eller slettet.
  r.post("/innboks/flere", async (c) => {
    const { ider, handling } = Flere.parse(await c.req.json());
    const { antall } = (await somBetrodd(bruker(c), (db) =>
      en<{ antall: number }>(db, "select faktura.behandle_innboks($1, $2) as antall", [ider, handling]),
    ))!;
    logg("INFO", "Flere e-poster i innboksen er endret", { handling, valgt: ider.length, antall });
    return c.json({ antall });
  });
  return r;
}
