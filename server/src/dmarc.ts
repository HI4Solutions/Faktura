// DMARC-rapportene (0147_dmarc_rapporter.sql, docs/domene.md «DMARC-rapportene»). Mottakerne (Gmail,
// Outlook og andre) sender en rapport om dagen til adressen i rua (post@adminkonsoll.no), og den kommer
// inn i innboksen for plattformen (innboks.ts). Workeren kjenner den igjen på emnet («Report Domain: …
// Submitter: …», RFC 7489), leser vedlegget (XML, ofte pakket i zip eller gzip) og lagrer rapporten.
// En rapport der alt besto, arkiveres uten varsel. Består noe ikke, blir e-posten liggende i
// innboksen, og plattformadministratorene får et eget varsel. Kan rapporten ikke leses, er den en
// vanlig e-post med det vanlige varselet. Plattform → Drift → E-post viser resultatet: summene fra
// databasen (admin_dmarc) med forslaget om å stramme inn regelen (dmarcOversikt).
//
// Vedlegget kommer utenfra og kan være laget for å skade: zip-fila og gzip pakkes ut med en grense
// for størrelsen (zip-bomber), XML-en leses av en egen, enkel leser som ikke godtar DOCTYPE eller
// ENTITY (XXE og «billion laughs»), med grenser for dybden og antallet elementer, og rapporten må
// gjelde et av domenene appen sender fra.
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { config } from "./config.js";
import { en, somSystem } from "./db.js";
import { sendVarsel } from "./push.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

export const MAKS_XML = 5 * 1024 * 1024; // byte, utpakket
export const MAKS_RADER = 5000; // som i databasen
const MAKS_ELEMENTER = 200_000;
const MAKS_DYBDE = 32;
const MAKS_ZIP_FILER = 20; // filene i zip-fila som ses på
const MAKS_LISTE = 20; // DKIM- og SPF-resultatene og grunnene per rad

// Feil i rapporten: meldingen kan vises (den sier ingenting om annet enn rapporten).
export class DmarcFeil extends Error {}

// Emnet i en DMARC-rapport (RFC 7489, 7.2.1.1): «Report Domain: <domene> Submitter: <rapportør> Report-ID: <id>».
export const erDmarcEmne = (emne: string | null | undefined) => /\breport\s+domain:\s*\S+\s.*\bsubmitter:\s*\S/i.test(emne ?? "");

// ---------------------------------------------------------------------------
// Utpakkingen: gzip, zip eller XML som den er
// ---------------------------------------------------------------------------

function utpakket(fn: () => Buffer): Buffer {
  try {
    return fn();
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new DmarcFeil("Rapporten er for stor utpakket");
    throw new DmarcFeil("Rapporten kunne ikke pakkes ut");
  }
}

export function pakkUt(data: Buffer): Buffer {
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) return utpakket(() => gunzipSync(data, { maxOutputLength: MAKS_XML }));
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) return fraZip(data);
  if (data.length > MAKS_XML) throw new DmarcFeil("Rapporten er for stor");
  return data;
}

// Den første XML-fila i zip-fila. Størrelsene står i den sentrale katalogen (de lokale hodene kan
// ha 0 der, med en «data descriptor» etter dataene), og alt sjekkes mot lengden på fila.
function fraZip(z: Buffer): Buffer {
  const odelagt = () => new DmarcFeil("Zip-fila er ødelagt");
  // Slutten av den sentrale katalogen: de siste 22 bytene, eller lenger frem med en kommentar.
  let eocd = -1;
  for (let i = z.length - 22; i >= Math.max(0, z.length - 22 - 0xffff); i--)
    if (z.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw odelagt();
  const antall = z.readUInt16LE(eocd + 10);
  const katalogStr = z.readUInt32LE(eocd + 12);
  const katalogFra = z.readUInt32LE(eocd + 16);
  if (antall === 0xffff || katalogStr === 0xffffffff || katalogFra === 0xffffffff) throw new DmarcFeil("Zip64 leses ikke");
  if (katalogFra + katalogStr > eocd) throw odelagt();
  let p = katalogFra;
  for (let n = 0; n < Math.min(antall, MAKS_ZIP_FILER); n++) {
    if (p + 46 > eocd || z.readUInt32LE(p) !== 0x02014b50) throw odelagt();
    const flagg = z.readUInt16LE(p + 8);
    const metode = z.readUInt16LE(p + 10);
    const crc = z.readUInt32LE(p + 16);
    const pakket = z.readUInt32LE(p + 20);
    const storrelse = z.readUInt32LE(p + 24);
    const navnLengde = z.readUInt16LE(p + 28);
    const lokal = z.readUInt32LE(p + 42);
    if (p + 46 + navnLengde > eocd) throw odelagt();
    const navn = z.toString("latin1", p + 46, p + 46 + navnLengde);
    p += 46 + navnLengde + z.readUInt16LE(p + 30) + z.readUInt16LE(p + 32);
    if (!/\.xml$/i.test(navn)) continue;
    if (flagg & 1) throw new DmarcFeil("Zip-fila er kryptert");
    if (pakket === 0xffffffff || storrelse === 0xffffffff || lokal === 0xffffffff) throw new DmarcFeil("Zip64 leses ikke");
    if (storrelse > MAKS_XML) throw new DmarcFeil("Rapporten er for stor utpakket");
    if (lokal + 30 > z.length || z.readUInt32LE(lokal) !== 0x04034b50) throw odelagt();
    const start = lokal + 30 + z.readUInt16LE(lokal + 26) + z.readUInt16LE(lokal + 28);
    if (start + pakket > z.length) throw odelagt();
    const inn = z.subarray(start, start + pakket);
    let ut: Buffer;
    if (metode === 0) ut = Buffer.from(inn);
    else if (metode === 8) ut = utpakket(() => inflateRawSync(inn, { maxOutputLength: MAKS_XML }));
    else throw new DmarcFeil("Zip-fila er pakket på en måte som ikke leses");
    if (ut.length !== storrelse || crc32(ut) !== crc) throw odelagt();
    return ut;
  }
  throw new DmarcFeil("Fant ingen rapport (XML) i zip-fila");
}

// ---------------------------------------------------------------------------
// XML-leseren: elementene og teksten, ingenting annet
// ---------------------------------------------------------------------------

export type Element = { navn: string; barn: Element[]; tekst: string };

const ENTITETER: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
// De fem navngitte og tallene; alt annet står som det står (ingen DTD, så ingen andre finnes).
function dekod(t: string): string {
  if (!t.includes("&")) return t;
  return t.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (hele, e: string) => {
    if (e[0] !== "#") return ENTITETER[e] ?? hele;
    const kode = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return kode > 0 && kode <= 0x10ffff && (kode < 0xd800 || kode > 0xdfff) ? String.fromCodePoint(kode) : hele;
  });
}

// Navnet uten prefikset for navnerommet (DMARC-rapporter kan ha et), med små bokstaver.
function elementnavn(r: string): string {
  const navn = r.slice(r.indexOf(":") + 1).toLowerCase();
  if (!/^[a-z_][\w.-]*$/.test(navn)) throw new DmarcFeil("XML-en er ugyldig");
  return navn;
}

export function lesXml(xml: string): Element {
  const s = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const ugyldig = () => new DmarcFeil("XML-en er ugyldig");
  const stabel: Element[] = [];
  let rot: Element | null = null;
  let antall = 0;
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    const slutt = lt < 0 ? s.length : lt;
    if (slutt > i) {
      const t = s.slice(i, slutt);
      if (stabel.length) stabel[stabel.length - 1]!.tekst += dekod(t);
      else if (t.trim()) throw ugyldig();
    }
    if (lt < 0) break;
    if (s.startsWith("<?", lt)) {
      const e = s.indexOf("?>", lt + 2);
      if (e < 0) throw ugyldig();
      i = e + 2;
      continue;
    }
    if (s.startsWith("<!--", lt)) {
      const e = s.indexOf("-->", lt + 4);
      if (e < 0) throw ugyldig();
      i = e + 3;
      continue;
    }
    if (s.startsWith("<![CDATA[", lt)) {
      const e = s.indexOf("]]>", lt + 9);
      if (e < 0 || !stabel.length) throw ugyldig();
      stabel[stabel.length - 1]!.tekst += s.slice(lt + 9, e);
      i = e + 3;
      continue;
    }
    // DOCTYPE og ENTITY (og alt annet med <!) leses ikke: da kan ingen entitet peke på en fil eller
    // vokse seg stor.
    if (s.startsWith("<!", lt)) throw new DmarcFeil("XML med DOCTYPE eller ENTITY leses ikke");
    // Taggen går til > utenfor anførselstegn.
    let j = lt + 1;
    let q = 0;
    for (; j < s.length; j++) {
      const c = s.charCodeAt(j);
      if (q) {
        if (c === q) q = 0;
      } else if (c === 0x22 || c === 0x27) q = c;
      else if (c === 0x3e) break;
    }
    if (j >= s.length) throw ugyldig();
    const tagg = s.slice(lt + 1, j);
    i = j + 1;
    if (tagg.startsWith("/")) {
      if (stabel.pop()?.navn !== elementnavn(tagg.slice(1).trim())) throw ugyldig();
      continue;
    }
    const m = /^[^\s/]+/.exec(tagg);
    if (!m) throw ugyldig();
    if (++antall > MAKS_ELEMENTER) throw new DmarcFeil("Rapporten har for mange elementer");
    const el: Element = { navn: elementnavn(m[0]), barn: [], tekst: "" };
    if (stabel.length) stabel[stabel.length - 1]!.barn.push(el);
    else if (rot) throw ugyldig(); // bare ett rotelement
    else rot = el;
    if (!tagg.endsWith("/")) {
      if (stabel.length >= MAKS_DYBDE) throw new DmarcFeil("XML-en er for dyp");
      stabel.push(el);
    }
  }
  if (!rot || stabel.length) throw ugyldig();
  return rot;
}

// ---------------------------------------------------------------------------
// Rapporten
// ---------------------------------------------------------------------------

export type Rad = {
  ip: string;
  antall: number;
  disposisjon: string;
  dkim: "pass" | "fail";
  spf: "pass" | "fail";
  header_from: string;
  envelope_from: string;
  dkim_resultater: { domene: string; selektor: string; resultat: string }[];
  spf_resultater: { domene: string; resultat: string }[];
  grunner: { type: string; kommentar: string }[];
};
export type DmarcRapport = {
  rapportor: string;
  rapportor_epost: string | null;
  rapport_id: string;
  domene: string;
  fra: number; // sekunder siden 1970 (UTC), som i rapporten
  til: number;
  regel: Record<string, string | number>;
  rader: Rad[];
};

const forste = (e: Element | undefined, navn: string) => e?.barn.find((b) => b.navn === navn);
const alleBarn = (e: Element | undefined, navn: string) => e?.barn.filter((b) => b.navn === navn) ?? [];
// Teksten i elementet på stien, uten NUL-tegn (Postgres tar dem ikke) og ikke lenger enn grensen.
// Et tegn utenfor BMP (en emoji) deles ikke i to: en halv gir ugyldig JSON for Postgres.
function tekst(e: Element | undefined, sti: string[], maks = 255): string {
  let x = e;
  for (const n of sti) x = forste(x, n);
  const t = (x?.tekst ?? "").replace(/\u0000/g, "").trim();
  if (t.length <= maks) return t;
  const kort = t.slice(0, maks);
  return /[\ud800-\udbff]$/.test(kort) ? kort.slice(0, -1) : kort;
}
function heltall(t: string, hva: string, maks: number): number {
  if (!/^\d{1,15}$/.test(t) || Number(t) > maks) throw new DmarcFeil(`Rapporten har ikke ${hva}`);
  return Number(t);
}
const resultat = (t: string): "pass" | "fail" => (t.toLowerCase() === "pass" ? "pass" : "fail");

// Domenet i rapporten er et av våre: det samme, et underdomene, eller domenet over (en rapport for
// adminkonsoll.no gjelder også e-post fra et underdomene). Aldri bare et toppdomene.
export const erVaartDomene = (d: string, domener: string[]) => d.includes(".") && domener.some((s) => s === d || s.endsWith(`.${d}`) || d.endsWith(`.${s}`));

// Domenene appen sender fra (avsenderen, reserveadressen og kontaktadressen).
export const vaareDomener = () => [
  ...new Set(
    [config.epostAvsender, config.epostAvsenderReserve, config.kontaktEpost]
      .map((a) => /@([^\s>]+)/.exec(a ?? "")?.[1]?.toLowerCase())
      .filter((d): d is string => !!d),
  ),
];

export function lesRapport(data: Buffer, domener: string[]): DmarcRapport {
  const rot = lesXml(pakkUt(data).toString("utf8"));
  if (rot.navn !== "feedback") throw new DmarcFeil("Vedlegget er ikke en DMARC-rapport");
  const meta = forste(rot, "report_metadata");
  const publisert = forste(rot, "policy_published");
  const rapportor = tekst(meta, ["org_name"]);
  const rapportId = tekst(meta, ["report_id"]);
  const domene = tekst(publisert, ["domain"]).toLowerCase();
  if (!rapportor || !rapportId || !domene) throw new DmarcFeil("Rapporten mangler rapportøren, id-en eller domenet");
  if (!erVaartDomene(domene, domener)) throw new DmarcFeil(`Rapporten gjelder et annet domene (${domene})`);
  const fra = heltall(tekst(meta, ["date_range", "begin"]), "perioden", 1e11);
  const til = heltall(tekst(meta, ["date_range", "end"]), "perioden", 1e11);
  if (til < fra) throw new DmarcFeil("Rapporten har ikke perioden");

  const regel: Record<string, string | number> = {};
  for (const k of ["p", "sp", "np", "adkim", "aspf", "fo"]) {
    const v = tekst(publisert, [k], 20).toLowerCase();
    if (v) regel[k] = v;
  }
  const pct = tekst(publisert, ["pct"], 20);
  if (/^\d{1,3}$/.test(pct) && Number(pct) <= 100) regel.pct = Number(pct);

  const poster = alleBarn(rot, "record");
  if (poster.length > MAKS_RADER) throw new DmarcFeil("Rapporten har for mange rader");
  const rader = poster.map((r): Rad => {
    const row = forste(r, "row");
    const vurdert = forste(row, "policy_evaluated");
    const auth = forste(r, "auth_results");
    return {
      ip: tekst(row, ["source_ip"], 64),
      antall: heltall(tekst(row, ["count"]), "antallet", 1e12),
      disposisjon: tekst(vurdert, ["disposition"], 20).toLowerCase(),
      dkim: resultat(tekst(vurdert, ["dkim"], 20)),
      spf: resultat(tekst(vurdert, ["spf"], 20)),
      header_from: tekst(r, ["identifiers", "header_from"]).toLowerCase(),
      envelope_from: tekst(r, ["identifiers", "envelope_from"]).toLowerCase(),
      dkim_resultater: alleBarn(auth, "dkim")
        .slice(0, MAKS_LISTE)
        .map((d) => ({ domene: tekst(d, ["domain"]).toLowerCase(), selektor: tekst(d, ["selector"]), resultat: tekst(d, ["result"], 20).toLowerCase() })),
      spf_resultater: alleBarn(auth, "spf")
        .slice(0, MAKS_LISTE)
        .map((d) => ({ domene: tekst(d, ["domain"]).toLowerCase(), resultat: tekst(d, ["result"], 20).toLowerCase() })),
      grunner: alleBarn(vurdert, "reason")
        .slice(0, MAKS_LISTE)
        .map((g) => ({ type: tekst(g, ["type"], 40).toLowerCase(), kommentar: tekst(g, ["comment"]) })),
    };
  });
  return { rapportor, rapportor_epost: tekst(meta, ["email"]) || null, rapport_id: rapportId, domene, fra, til, regel, rader };
}

export type Fil = { filnavn: string | null; type: string; innhold: Buffer };

// Den første rapporten blant vedleggene. Vedleggene kommer utenfra, så alle feil fanges her.
export function finnRapport(filer: Fil[], domener: string[]): { rapport: DmarcRapport } | { feil: string } {
  let feil: string | null = null;
  for (const f of filer) {
    try {
      return { rapport: lesRapport(f.innhold, domener) };
    } catch (e) {
      feil ??= e instanceof DmarcFeil ? e.message : "Rapporten kunne ikke leses";
    }
  }
  return { feil: feil ?? "E-posten har ingen rapport som vedlegg" };
}

const datoUtc = (sekunder: number) => new Date(sekunder * 1000).toISOString().slice(0, 10).split("-").reverse().join(".");

// Workeren (innboks.ts), når e-posten med rapporten er hentet. false: rapporten kunne ikke leses (da
// er det en vanlig e-post). Varselet går bare første gang rapporten lagres, og bare når noe ikke
// besto; varsle er plattformadministratorene fra webhooken.
export async function lesDmarcEpost(epostId: string, filer: Fil[], varsle?: string[]): Promise<boolean> {
  const funnet = finnRapport(filer, vaareDomener());
  if ("feil" in funnet) {
    logg("WARNING", "DMARC-rapporten kunne ikke leses", { innboks_id: epostId, feil: funnet.feil });
    return false;
  }
  const r = funnet.rapport;
  let lagret: { id: string; ny: boolean; antall: number; bestatt: number; arkivert: boolean } | null | undefined;
  try {
    lagret = (
      await somSystem((db) =>
        en<{ r: typeof lagret }>(db, "select faktura.lagre_dmarc_rapport($1, $2::jsonb) as r", [epostId, JSON.stringify(r)]),
      )
    )?.r;
  } catch (e) {
    // Data databasen ikke tar (klasse 22 og 23): det samme skjer neste gang, så e-posten er en vanlig
    // e-post. Alt annet (forbindelsen o.l.) prøves igjen av køen.
    if (!/^2[23]/.test((e as { code?: string }).code ?? "")) throw e;
    logg("WARNING", "DMARC-rapporten kunne ikke lagres", { innboks_id: epostId, feil: (e as Error).message });
    return false;
  }
  if (!lagret) return true; // e-posten er slettet i mellomtiden
  logg("INFO", "DMARC-rapporten er lest", { innboks_id: epostId, rapportor: r.rapportor, antall: lagret.antall, bestatt: lagret.bestatt, ny: lagret.ny });
  if (lagret.ny && lagret.bestatt < lagret.antall && varsle?.length)
    await sendVarsel({
      hendelse: "dmarc",
      eposter: varsle,
      tittel: "DMARC: noe besto ikke",
      tekst: `${lagret.antall - lagret.bestatt} av ${lagret.antall} e-poster fra ${r.domene} besto ikke DMARC hos ${r.rapportor} (${datoUtc(r.til)}).`,
      url: "/admin?fane=drift",
      tag: `dmarc-${lagret.id}`,
    }).catch((f) => logg("WARNING", "Varselet om DMARC-rapporten ble ikke sendt", { innboks_id: epostId, feil: (f as Error).message }));
  return true;
}

// Den daglige jobben (worker.ts): rapportene for perioder som sluttet for mer enn 12 måneder siden.
export async function slettGamleDmarcRapporter(): Promise<number> {
  const n = (await somSystem((db) => en<{ n: number }>(db, "select faktura.slett_gamle_dmarc_rapporter() as n")))!.n;
  if (n) logg("INFO", "Gamle DMARC-rapporter er slettet", { antall: n });
  return n;
}

// ---------------------------------------------------------------------------
// Plattform → Drift → E-post
// ---------------------------------------------------------------------------

type Kilde = { ip: string; antall: number; bestatt: number; dkim: number; spf: number; rapportorer: string[]; avsendere: string[]; siste: string };
// Summene fra databasen (admin_dmarc i 0147_dmarc_rapporter.sql).
export type DmarcSummer = {
  dager: number;
  rapporter: number;
  antall: number;
  bestatt: number;
  rapportorer: string[];
  siste_feil: string | null;
  domener: { domene: string; regel: Record<string, string | number>; rapporter: number; antall: number; bestatt: number; fra: string; til: string; dager_med_rapporter: number }[];
  kilder: Kilde[];
  siste: { id: string; epost_id: string | null; rapportor: string; rapportor_epost: string | null; rapport_id: string; domene: string; fra: string; til: string; antall: number; bestatt: number }[];
};

// Så mange døgn med rapporter der alt besto, før Drift foreslår å stramme inn regelen (p=none).
export const DAGER_FOR_STRENGERE = 14;

// Summene for Drift, med forslaget om å stramme inn regelen (p=none → quarantine) for et domene der
// alt har bestått i rapportene for minst DAGER_FOR_STRENGERE døgn.
export function dmarcOversikt(s: DmarcSummer) {
  return {
    ...s,
    domener: s.domener.map((d) => ({
      ...d,
      kan_strammes: d.regel?.p === "none" && d.antall > 0 && d.bestatt === d.antall && d.dager_med_rapporter >= DAGER_FOR_STRENGERE,
    })),
  };
}
