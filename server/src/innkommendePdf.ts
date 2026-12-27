// PDF av en innkommende EHF-faktura, når leverandøren ikke la ved en og Recommand ikke kunne lage
// en (ehfMottak.ts). Den viser det som står i EHF-fila: leverandøren, datoene, linjene, summene og
// betalingsopplysningene. EHF-fila er den gjeldende fakturaen; PDF-en sier det nederst.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { rensTekst } from "./pdf.js";
import { dato, kontonr, kr, orgnr } from "./regler.js";

export interface PdfInnkommende {
  type: "faktura" | "kreditnota";
  leverandor: string;
  leverandor_orgnr: string | null;
  fakturanummer: string | null;
  fakturadato: string | null;
  forfallsdato: string | null;
  valuta: string;
  belop: number;
  mva: number | null;
  kid: string | null;
  kontonr: string | null;
  referanse: string | null;
  bestillingsnummer: string | null;
  merknad: string | null;
  krediterer: string | null;
  linjer: { beskrivelse: string; antall: number; enhet?: string | null; pris: number; belop: number; mva_sats: number | null }[];
  mottaker: string; // organisasjonen som tok imot
}

const A4: [number, number] = [595.28, 841.89];
const MARG = 50;
const gra = rgb(0.4, 0.4, 0.4);

const tall = (n: number, valuta: string) => `${kr(n)} ${valuta === "NOK" ? "kr" : valuta}`;
const antall = (n: number) => n.toLocaleString("nb-NO", { maximumFractionDigits: 4 });

// Linjetabellen: beskrivelsen fra venstre margen, så høyrekanten til antall, pris, mva og beløp.
const BESKRIVELSE = 235;
const HOYRE = { antall: 345, pris: 425, mva: 470, belop: A4[0] - MARG };

export async function lagInnkommendePdf(f: PdfInnkommende): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const tittel = `${f.type === "kreditnota" ? "Kreditnota" : "Faktura"}${f.fakturanummer ? ` ${f.fakturanummer}` : ""} fra ${f.leverandor}`;
  doc.setTitle(tittel);
  doc.setProducer("Admin Konsoll");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fet = await doc.embedFont(StandardFonts.HelveticaBold);
  let side: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARG;

  const skriv = (t: string, x: number, o: { str?: number; f?: PDFFont; c?: ReturnType<typeof rgb>; hoyre?: boolean } = {}) => {
    const f2 = o.f ?? font;
    const str = o.str ?? 9.5;
    const ren = rensTekst(t, f2);
    side.drawText(ren, { x: o.hoyre ? x - f2.widthOfTextAtSize(ren, str) : x, y, size: str, font: f2, color: o.c ?? rgb(0, 0, 0) });
  };
  // Teksten brutt i linjer som får plass i bredden.
  const bryt = (t: string, bredde: number, f2: PDFFont, str: number) => {
    const linjer: string[] = [];
    for (const del of rensTekst(t, f2).split("\n")) {
      let linje = "";
      for (const ord of del.split(/\s+/)) {
        const ny = linje ? `${linje} ${ord}` : ord;
        if (f2.widthOfTextAtSize(ny, str) > bredde && linje) {
          linjer.push(linje);
          linje = ord;
        } else linje = ny;
      }
      linjer.push(linje);
    }
    return linjer;
  };
  const nySideVed = (plass: number) => {
    if (y - plass >= MARG + 30) return false;
    side = doc.addPage(A4);
    y = A4[1] - MARG;
    return true;
  };

  skriv(f.type === "kreditnota" ? "KREDITNOTA" : "FAKTURA", MARG, { str: 18, f: fet });
  y -= 26;
  skriv(f.leverandor, MARG, { str: 12, f: fet });
  if (f.leverandor_orgnr) skriv(`Org.nr. ${orgnr(f.leverandor_orgnr)}`, A4[0] - MARG, { hoyre: true, c: gra });
  y -= 16;
  skriv(`Til: ${f.mottaker}`, MARG, { c: gra });
  y -= 24;

  // Opplysningene i to kolonner.
  const felt: [string, string | null][] = [
    [f.type === "kreditnota" ? "Kreditnotanummer" : "Fakturanummer", f.fakturanummer],
    [f.type === "kreditnota" ? "Dato" : "Fakturadato", f.fakturadato ? dato(f.fakturadato) : null],
    ["Forfallsdato", f.forfallsdato ? dato(f.forfallsdato) : null],
    ["Krediterer faktura", f.krediterer],
    ["Deres referanse", f.referanse],
    ["Bestillingsnummer", f.bestillingsnummer],
    ["Kontonummer", f.kontonr && /^\d{11}$/.test(f.kontonr) ? kontonr(f.kontonr) : f.kontonr],
    ["KID", f.kid],
  ];
  for (const [navn, verdi] of felt.filter(([, v]) => v)) {
    skriv(navn, MARG, { c: gra });
    skriv(verdi!, MARG + 130, { f: fet });
    y -= 14;
  }
  y -= 14;

  // Linjene.
  const overskrift = () => {
    skriv("Beskrivelse", MARG, { f: fet });
    skriv("Antall", HOYRE.antall, { f: fet, hoyre: true });
    skriv("Pris", HOYRE.pris, { f: fet, hoyre: true });
    skriv("Mva", HOYRE.mva, { f: fet, hoyre: true });
    skriv("Beløp", HOYRE.belop, { f: fet, hoyre: true });
    y -= 6;
    side.drawLine({ start: { x: MARG, y }, end: { x: A4[0] - MARG, y }, thickness: 0.6, color: gra });
    y -= 13;
  };
  overskrift();
  for (const l of f.linjer) {
    const tekst = bryt(l.beskrivelse || "–", BESKRIVELSE, font, 9.5);
    if (nySideVed(tekst.length * 12)) overskrift();
    skriv(`${antall(l.antall)}${l.enhet && l.enhet !== "C62" && l.enhet !== "EA" ? ` ${l.enhet}` : ""}`, HOYRE.antall, { hoyre: true });
    skriv(tall(l.pris, f.valuta), HOYRE.pris, { hoyre: true });
    skriv(l.mva_sats == null ? "" : `${antall(l.mva_sats)} %`, HOYRE.mva, { hoyre: true });
    skriv(tall(l.belop, f.valuta), HOYRE.belop, { hoyre: true });
    for (const t of tekst) {
      skriv(t, MARG);
      y -= 12;
    }
    y -= 2;
  }
  nySideVed(70);
  side.drawLine({ start: { x: HOYRE.antall - 40, y: y + 6 }, end: { x: A4[0] - MARG, y: y + 6 }, thickness: 0.6, color: gra });
  y -= 8;
  if (f.mva != null) {
    skriv("Herav mva", HOYRE.antall - 40);
    skriv(tall(f.mva, f.valuta), A4[0] - MARG, { hoyre: true });
    y -= 16;
  }
  skriv(f.type === "kreditnota" ? "Kreditert" : "Å betale", HOYRE.antall - 40, { f: fet, str: 11 });
  skriv(tall(f.belop, f.valuta), A4[0] - MARG, { f: fet, str: 11, hoyre: true });
  y -= 28;

  if (f.merknad) {
    for (const t of bryt(f.merknad, A4[0] - 2 * MARG, font, 9.5)) {
      nySideVed(12);
      skriv(t, MARG);
      y -= 12;
    }
  }

  // Nederst på hver side.
  for (const s of doc.getPages()) {
    const t = rensTekst("Laget av Admin Konsoll fra EHF-fila leverandøren sendte. Det er EHF-fila som er fakturaen.", font);
    s.drawText(t, { x: MARG, y: MARG - 20, size: 8, font, color: gra });
  }
  return doc.save();
}
