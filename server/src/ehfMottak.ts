// Mottak av EHF (docs/ehf.md «Ta imot EHF», 0139_ehf_mottak.sql): leverandørfakturaer og
// kreditnotaer som kommer over Peppol til organisasjonens konto hos Recommand, hentes inn under
// Fakturaer → Innkommende. Organisasjonen velger under Innstillinger → Faktura → EHF om den sender
// EHF, tar imot EHF, eller begge deler (konfig.sender og konfig.mottak på koblingen).
//
// Workeren ser etter nye dokumenter hvert tiende minutt for organisasjonene som tar imot
// (planleggEhfMottak fra minuttjobben), og når noen trykker «Se etter nye». For hvert nye dokument
// hentes EHF-fila og innholdet Recommand har tolket. PDF-en lagres i fakturabøtta: den leverandøren
// la ved, ellers den Recommand lager, ellers en appen lager selv (innkommendePdf.ts), og de andre
// vedleggene ved siden av. Så lagres raden, og dokumentet merkes som lest hos Recommand, som tar det
// ut av innboksen der. En kreditnota kobles i databasen til fakturaen den krediterer, når raden
// lagres (0150_innkommende_kreditering.sql). Til slutt får brukerne som kan registrere betalinger,
// e-post og push om det som er nytt. Feiler et dokument, hoppes det over og prøves igjen neste gang
// (det er ikke merket som lest): filene og raden tåler å bli lagret to ganger, og varselet sendes
// bare én gang (varslet).
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { alle, en, somSystem, type Db } from "./db.js";
import { ehfKobling } from "./ehfSending.js";
import { fellesNokkelAvvist, tellEhfFelles, UTILGJENGELIG } from "./ehfFelles.js";
import { lagInnkommendePdf, type PdfInnkommende } from "./innkommendePdf.js";
import { sendVarsel } from "./push.js";
import {
  hentInnboks,
  hentMottatt,
  hentPdf,
  merkSomLest,
  RecommandFeil,
  settMottak,
  type InnboksDokument,
  type MottattDokument,
  type RecommandNokkel,
} from "./recommand.js";
import { dato, kr } from "./regler.js";
import { epost, lagring, leggIKo } from "./tjenester.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

// Dokumenttypene som blir innkommende fakturaer. Svar på fakturaer organisasjonen selv har sendt
// (invoiceResponse, messageLevelResponse) og ukjente typer merkes som lest og hoppes over.
const TYPER: Record<string, "faktura" | "kreditnota"> = {
  invoice: "faktura",
  selfBillingInvoice: "faktura",
  creditNote: "kreditnota",
  selfBillingCreditNote: "kreditnota",
};

// Grensene for vedleggene (en EHF-fil kan være opptil 100 MB med vedlegg).
const MAKS_VEDLEGG = 25 * 1024 * 1024;
const MAKS_VEDLEGG_TOTALT = 60 * 1024 * 1024;

const tekst = (v: unknown, maks = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, maks) : null);
const tall = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const isoDato = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
// Filnavn som trygg del av en sti i bøtta.
const trygt = (s: string) => s.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 120) || "fil";

// Organisasjonsnummeret til avsenderen: Peppol-adressen (0192:974760673), ellers fra
// leverandøropplysningene (foretaksnummeret eller mva-nummeret NO974760673MVA).
export function leverandorOrgnr(avsender: string | null, seller: any): string | null {
  const fraAdresse = /^0192:(\d{9})$/.exec(avsender ?? "")?.[1];
  if (fraAdresse) return fraAdresse;
  for (const v of [seller?.enterpriseNumber, seller?.vatNumber]) {
    const sifre = typeof v === "string" ? v.replace(/^NO/i, "").replace(/MVA$/i, "").replace(/\D/g, "") : "";
    if (/^\d{9}$/.test(sifre)) return sifre;
  }
  return null;
}

// Det appen lagrer om dokumentet, fra innholdet Recommand har tolket.
export function tolkInnkommende(d: MottattDokument) {
  const p = d.parsed ?? {};
  const type = TYPER[d.type] ?? "faktura";
  const betaling = Array.isArray(p.paymentMeans) ? (p.paymentMeans.find((m: any) => m?.iban) ?? p.paymentMeans[0]) : null;
  const linjer = (Array.isArray(p.lines) ? p.lines : []).slice(0, 1000).map((l: any) => {
    const antall = tall(l?.quantity) ?? 1;
    const pris = tall(l?.netPriceAmount) ?? 0;
    return {
      beskrivelse: [tekst(l?.name, 300), tekst(l?.description, 1000)].filter(Boolean).join(" – "),
      antall,
      enhet: tekst(l?.unitCode, 10),
      pris,
      belop: tall(l?.netAmount) ?? Math.round(antall * pris * 100) / 100,
      mva_sats: tall(l?.vat?.percentage),
    };
  });
  const merknad = [tekst(p.note, 4000), tekst(p.paymentTerms?.note, 1000)].filter(Boolean).join("\n\n") || null;
  return {
    type,
    leverandor: tekst(p.seller?.name, 300) ?? d.senderId ?? "Ukjent leverandør",
    leverandor_orgnr: leverandorOrgnr(d.senderId, p.seller),
    fakturanummer: tekst(p.invoiceNumber ?? p.creditNoteNumber, 100),
    fakturadato: isoDato(p.issueDate),
    forfallsdato: isoDato(p.dueDate),
    valuta: tekst(p.currency, 3) ?? "NOK",
    belop: tall(p.totals?.payableAmount) ?? tall(p.totals?.taxInclusiveAmount) ?? 0,
    mva: tall(p.vat?.totalVatAmount),
    kid: tekst(betaling?.reference, 50),
    kontonr: tekst(betaling?.iban, 50)?.replace(/[\s.]/g, "") ?? null,
    bic: tekst(betaling?.financialInstitutionBranch, 20),
    referanse: tekst(p.buyerReference, 200),
    bestillingsnummer: tekst(p.purchaseOrderReference, 200),
    merknad,
    krediterer: Array.isArray(p.invoiceReferences) ? (p.invoiceReferences.map((r: any) => tekst(r?.id, 100)).filter(Boolean).join(", ") || null) : null,
    linjer,
  };
}

type Vedlegg = { navn: string; type: string; storrelse: number; sti: string };

async function lagreFil(sti: string, data: Uint8Array, type: string) {
  try {
    await lagring.lagre(config.fakturaBucket!, sti, data, type);
  } catch (e) {
    if ((e as { code?: number }).code !== 412) throw e; // lagret en tidligere gang
  }
}

// Lagrer EHF-fila, PDF-en og vedleggene. Gir stiene og hvor PDF-en kom fra.
async function lagreFiler(orgId: string, orgNavn: string, d: MottattDokument, nokkel: RecommandNokkel, rad: ReturnType<typeof tolkInnkommende>) {
  const base = `${orgId}/${(d.createdAt ?? new Date().toISOString()).slice(0, 4)}/innkommende-${trygt(d.id)}`;
  let xml_sti: string | null = null;
  if (d.xml) {
    xml_sti = `${base}.xml`;
    await lagreFil(xml_sti, new TextEncoder().encode(d.xml), "application/xml");
  }
  const vedlegg: Vedlegg[] = [];
  let pdf: Uint8Array | null = null;
  let pdf_kilde: "vedlagt" | "recommand" | "laget" = "vedlagt";
  let totalt = 0;
  const vedlagte = Array.isArray(d.parsed?.attachments) ? d.parsed.attachments : [];
  for (const [i, v] of vedlagte.entries()) {
    if (typeof v?.embeddedDocument !== "string" || !v.embeddedDocument) continue;
    const data = new Uint8Array(Buffer.from(v.embeddedDocument, "base64"));
    const type = tekst(v.mimeCode, 100) ?? "application/octet-stream";
    const navn = tekst(v.filename, 200) ?? `vedlegg-${i + 1}`;
    if (!pdf && (type === "application/pdf" || /\.pdf$/i.test(navn)) && Buffer.from(data.subarray(0, 5)).toString("latin1") === "%PDF-") {
      pdf = data; // den første PDF-en er fakturaen
      continue;
    }
    if (data.length > MAKS_VEDLEGG || totalt + data.length > MAKS_VEDLEGG_TOTALT) {
      vedlegg.push({ navn, type, storrelse: data.length, sti: "" });
      continue;
    }
    totalt += data.length;
    const sti = `${base}-vedlegg-${i + 1}-${trygt(navn)}`;
    await lagreFil(sti, data, type);
    vedlegg.push({ navn, type, storrelse: data.length, sti });
  }
  if (!pdf) {
    pdf_kilde = "recommand";
    pdf = await hentPdf(nokkel, d.teamId, d.id);
  }
  if (!pdf) {
    pdf_kilde = "laget";
    pdf = await lagInnkommendePdf({ ...rad, mottaker: orgNavn } as PdfInnkommende);
  }
  const pdf_sti = `${base}.pdf`;
  await lagreFil(pdf_sti, pdf, "application/pdf");
  return { xml_sti, pdf_sti, pdf_kilde, vedlegg };
}

// Hent det som er nytt i organisasjonens innboks hos Recommand.
export async function hentEhfMottak(orgId: string): Promise<{ hentet: number; hoppet_over: number }> {
  const k = await somSystem(async (db) => {
    const kobling = await ehfKobling(db, orgId);
    const rad = await en(db, "select konfig ->> 'mottak_fra' as fra from faktura.integrasjoner where org_id = $1 and type = 'peppol'", [orgId]);
    const org = await en(db, "select navn from faktura.organisasjoner where id = $1", [orgId]);
    return kobling ? { ...kobling, fra: rad?.fra ? Date.parse(rad.fra) : 0, orgNavn: (org?.navn as string) ?? "" } : null;
  });
  if (!k?.mottak || !config.fakturaBucket) return { hentet: 0, hoppet_over: 0 };

  let dokumenter: InnboksDokument[];
  try {
    dokumenter = await hentInnboks(k.nokkel, k.selskapId);
  } catch (e) {
    const f = e instanceof RecommandFeil ? e : new RecommandFeil((e as Error).message, 500);
    if (k.felles && (f.status === 401 || f.status === 403)) {
      // Den felles kontoen: gjelder alle, og vises under Plattform → EHF.
      await fellesNokkelAvvist(f, { org_id: orgId });
      return { hentet: 0, hoppet_over: 0 };
    }
    const melding =
      f.status === 403
        ? "Recommand-nøkkelen har ikke lov til å lese dokumentene (exchange.documents.read). Lag en ny nøkkel med full tilgang og legg den inn under Innstillinger → Faktura → EHF."
        : f.status === 401
          ? "Recommand godtok ikke nøkkelen. Legg inn en ny under Innstillinger → Faktura → EHF."
          : f.message;
    await somSystem((db) =>
      db.query("insert into faktura.ehf_mottak (org_id, siste_feil) values ($1, $2) on conflict (org_id) do update set siste_feil = excluded.siste_feil", [orgId, melding]),
    );
    if (f.status === 401 || f.status === 403) {
      logg("WARNING", "Kunne ikke hente EHF fra Recommand", { org_id: orgId, status: f.status });
      return { hentet: 0, hoppet_over: 0 };
    }
    throw e; // prøv igjen
  }

  // På den felles kontoen er hver organisasjon et eget selskap. Innboksen er filtrert på selskapet,
  // men et dokument til et annet selskap tas aldri inn (og merkes ikke som lest, så det står for det).
  if (k.felles) {
    const andre = dokumenter.filter((d) => d.companyId !== k.selskapId);
    if (andre.length) logg("ERROR", "Innboksen på den felles EHF-kontoen ga dokumenter til et annet selskap; de er hoppet over", { org_id: orgId, antall: andre.length });
    dokumenter = dokumenter.filter((d) => d.companyId === k.selskapId);
  }

  let hentet = 0;
  let hoppetOver = 0;
  let feil: string | null = null;
  for (const d of dokumenter) {
    const type = TYPER[d.type];
    if (!type) {
      logg("INFO", "Dokumenttypen tas ikke inn som innkommende faktura", { org_id: orgId, dokument_id: d.id, type: d.type });
      await merkSomLest(k.nokkel, d.id).catch((e) => logg("WARNING", "Kunne ikke merke dokumentet som lest", { dokument_id: d.id, feil: (e as Error).message }));
      hoppetOver++;
      continue;
    }
    try {
      if (await hentEtDokument(orgId, k, d)) {
        hentet++;
        if (k.felles) await tellEhfFelles(orgId, d.id, "inn");
      }
    } catch (e) {
      feil ??= `Kunne ikke hente dokumentet ${d.id}: ${(e as Error).message}`;
      logg("ERROR", "Kunne ikke hente innkommende EHF", { org_id: orgId, dokument_id: d.id, feil: (e as Error).message });
      continue;
    }
    // Tar dokumentet ut av innboksen hos Recommand. Går det ikke, kommer det igjen neste gang,
    // og da er det bare å merke det.
    await merkSomLest(k.nokkel, d.id).catch((e) => logg("WARNING", "Kunne ikke merke dokumentet som lest", { dokument_id: d.id, feil: (e as Error).message }));
  }
  await somSystem((db) =>
    db.query(
      `insert into faktura.ehf_mottak (org_id, hentet, siste_feil) values ($1, now(), $2)
       on conflict (org_id) do update set hentet = excluded.hentet, siste_feil = excluded.siste_feil`,
      [orgId, feil],
    ),
  );
  await varsleInnkommende(orgId);
  return { hentet, hoppet_over: hoppetOver };
}

// Henter og lagrer ett dokument. Usann: det var lagret fra før.
async function hentEtDokument(
  orgId: string,
  k: { nokkel: RecommandNokkel; fra: number; orgNavn: string; felles: boolean; selskapId: string },
  d: InnboksDokument,
): Promise<boolean> {
  const finnes = await somSystem((db) => en(db, "select id from faktura.innkommende_fakturaer where org_id = $1 and dokument_id = $2", [orgId, d.id]));
  if (finnes) return false;
  const full = await hentMottatt(k.nokkel, d.id);
  if (k.felles && full.companyId && full.companyId !== k.selskapId) throw new Error("Dokumentet hører til et annet selskap på den felles kontoen");
  const rad = tolkInnkommende({ ...d, ...full, type: d.type });
  const filer = await lagreFiler(orgId, k.orgNavn, { ...d, ...full }, k.nokkel, rad);
  const mottatt = d.createdAt ?? new Date().toISOString();
  // Det som lå i innboksen før mottak ble slått på, kommer inn uten varsel.
  const varslet = Date.parse(mottatt) < k.fra;
  await somSystem((db) =>
    db.query(
      `insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, avsender, leverandor, leverandor_orgnr, fakturanummer, fakturadato,
         forfallsdato, valuta, belop, mva, kid, kontonr, bic, referanse, bestillingsnummer, merknad, krediterer, linjer, vedlegg, xml_sti, pdf_sti,
         pdf_kilde, mottatt, varslet)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
       on conflict (org_id, dokument_id) do nothing`,
      [
        orgId,
        d.id,
        rad.type,
        tekst(d.senderId, 200),
        rad.leverandor,
        rad.leverandor_orgnr,
        rad.fakturanummer,
        rad.fakturadato,
        rad.forfallsdato,
        rad.valuta,
        rad.belop,
        rad.mva,
        rad.kid,
        rad.kontonr,
        rad.bic,
        rad.referanse,
        rad.bestillingsnummer,
        rad.merknad,
        rad.krediterer,
        JSON.stringify(rad.linjer),
        JSON.stringify(filer.vedlegg),
        filer.xml_sti,
        filer.pdf_sti,
        filer.pdf_kilde,
        mottatt,
        varslet,
      ],
    ),
  );
  logg("INFO", "Innkommende EHF hentet", { org_id: orgId, dokument_id: d.id, type: rad.type, pdf: filer.pdf_kilde });
  return true;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Linja om én faktura i e-posten og push-varselet. kreditert: det som er kreditert av fakturaen;
// koblet_til: fakturaene kreditnotaen krediterer (0150_innkommende_kreditering.sql).
export function omtale(f: {
  type: string;
  leverandor: string;
  fakturanummer: string | null;
  belop: number | string;
  valuta: string;
  forfallsdato: string | null;
  kreditert?: number | string | null;
  koblet_til?: string[] | null;
}) {
  const valuta = f.valuta === "NOK" ? "kr" : f.valuta;
  const hva = f.type === "kreditnota" ? "Kreditnota" : "Faktura";
  let tillegg = "";
  if (f.type === "kreditnota") {
    if (f.koblet_til?.length) tillegg = `, krediterer faktura ${f.koblet_til.join(", ")}`;
    else if (f.koblet_til) tillegg = ", ikke koblet til en faktura";
  } else {
    const kreditert = Number(f.kreditert ?? 0);
    if (kreditert > 0 && kreditert >= Number(f.belop)) tillegg = ", kreditert i sin helhet";
    else tillegg = `${f.forfallsdato ? `, forfall ${dato(f.forfallsdato)}` : ""}${kreditert > 0 ? `, kreditert ${kr(kreditert)} ${valuta}` : ""}`;
  }
  return `${hva}${f.fakturanummer ? ` ${f.fakturanummer}` : ""} fra ${f.leverandor}: ${kr(Number(f.belop))} ${valuta}${tillegg}`;
}

// E-post og push om de nye fakturaene som ikke er varslet. Én e-post per bruker for alt som kom i
// samme henting; idempotensnøkkelen gjør at en ny kjøring ikke sender den igjen.
export async function varsleInnkommende(orgId: string) {
  await somSystem(async (db: Db) => {
    const nye = await alle<any>(
      db,
      `select i.id, i.type, i.leverandor, i.fakturanummer, i.belop, i.valuta, i.forfallsdato,
              (select sum(k.belop) from faktura.innkommende_krediteringer k where k.faktura_id = i.id) as kreditert,
              case when i.type = 'kreditnota' then array(
                select coalesce(f.fakturanummer, 'uten nummer') from faktura.innkommende_krediteringer k
                  join faktura.innkommende_fakturaer f on f.id = k.faktura_id
                 where k.kreditnota_id = i.id order by k.opprettet, f.fakturanummer) end as koblet_til
         from faktura.innkommende_fakturaer i
        where i.org_id = $1 and not i.varslet order by i.mottatt, i.id limit 50`,
      [orgId],
    );
    if (!nye.length) return;
    const org = await en(db, "select navn from faktura.organisasjoner where id = $1", [orgId]);
    const mottakere = await alle<{ bruker_id: string; epost: string; navn: string | null }>(db, "select * from faktura.innkommende_mottakere($1)", [orgId]);
    const nokkel = createHash("sha256")
      .update(nye.map((f) => f.id).join(","))
      .digest("hex")
      .slice(0, 32);
    const lenke = `${config.appUrl}/innkommende?org=${orgId}`;
    const emne = nye.length === 1 ? `Ny EHF-${nye[0].type === "kreditnota" ? "kreditnota" : "faktura"} fra ${nye[0].leverandor}` : `${nye.length} nye EHF-fakturaer til ${org?.navn ?? "organisasjonen"}`;
    const linjer = nye.map(omtale);
    for (const m of mottakere) {
      const hei = m.navn ? `Hei ${m.navn.split(" ")[0]},` : "Hei,";
      const innledning = `${nye.length === 1 ? "Det har kommet en ny EHF-faktura" : `Det har kommet ${nye.length} nye EHF-fakturaer`} til ${org?.navn ?? "organisasjonen"}:`;
      const t = [hei, "", innledning, "", ...linjer.map((l) => `- ${l}`), "", `Se ${nye.length === 1 ? "den" : "dem"} under Fakturaer → Innkommende:`, lenke, "", "Hilsen", "Admin Konsoll"].join("\n");
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:560px">
<p style="margin:0 0 16px">${esc(hei)}</p>
<p style="margin:0 0 12px">${esc(innledning)}</p>
<ul style="margin:0 0 22px;padding-left:20px">${linjer.map((l) => `<li style="margin:0 0 6px">${esc(l)}</li>`).join("")}</ul>
<p style="margin:0 0 26px"><a href="${esc(lenke)}" style="display:inline-block;background:#2f56d8;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px">Se innkommende fakturaer</a></p>
<p style="margin:0 0 22px;font-size:13px;color:#555">Du får denne e-posten fordi du har tilgang til fakturaene til ${esc(org?.navn ?? "organisasjonen")} i Admin Konsoll.</p>
<p style="margin:0">Hilsen<br>Admin Konsoll</p>
</div>`;
      await epost().send({ fraNavn: "Admin Konsoll", til: [m.epost], emne, tekst: t, html, idempotensnokkel: `innkommende-${nokkel}-${m.bruker_id}` });
    }
    await sendVarsel({
      hendelse: "innkommende",
      org_id: orgId,
      bruker_ider: mottakere.map((m) => m.bruker_id),
      tittel: emne,
      tekst: linjer.slice(0, 3).join("\n") + (linjer.length > 3 ? `\n… og ${linjer.length - 3} til` : ""),
      url: "/innkommende",
      tag: `innkommende-${orgId}`,
    }).catch((e) => logg("WARNING", "Push om innkommende fakturaer feilet", { org_id: orgId, feil: (e as Error).message }));
    await db.query("update faktura.innkommende_fakturaer set varslet = true where id = any($1::uuid[])", [nye.map((f) => f.id)]);
  });
}

// Minuttjobben: organisasjonene som tar imot EHF og ikke er sjekket de siste ti minuttene.
export async function planleggEhfMottak(naa = new Date()): Promise<number> {
  if (!config.fakturaBucket) return 0;
  const orgs = await somSystem((db) => alle<{ org_id: string }>(db, "select faktura.planlegg_ehf_mottak($1) as org_id", [naa.toISOString()]));
  for (const o of orgs) await leggIKo({ type: "ehf-mottak-hent", org_id: o.org_id });
  return orgs.length;
}

// Mottak slått på eller av i appen: meld selskapet inn i (eller ut av) Peppol-katalogen hos
// Recommand, og lagre det Recommand svarer. Feil som kan gå over, kastes, så oppgaven prøves igjen.
export async function endreEhfMottak(orgId: string) {
  const k = await somSystem((db) => ehfKobling(db, orgId));
  if (!k) return;
  const sett = (felt: Record<string, unknown>) =>
    somSystem((db) => db.query("update faktura.integrasjoner set konfig = konfig || $2::jsonb where org_id = $1 and type = 'peppol'", [orgId, JSON.stringify(felt)]));
  try {
    const s = await settMottak(k.nokkel, k.selskapId, k.mottak);
    await sett({ tar_imot: s.isSmpRecipient ?? k.mottak, verifisert: s.isVerified, mottak_status: "aktiv", mottak_feil: null });
    logg("INFO", k.mottak ? "Mottak av EHF slått på hos Recommand" : "Mottak av EHF slått av hos Recommand", { org_id: orgId, verifisert: s.isVerified });
    if (k.mottak) await leggIKo({ type: "ehf-mottak-hent", org_id: orgId });
  } catch (e) {
    const f = e instanceof RecommandFeil ? e : new RecommandFeil((e as Error).message, 500);
    if (f.status === 0 || f.status >= 500) throw e;
    // Den felles kontoen: plattformens nøkkel, så feilen er vår, ikke organisasjonens.
    if (k.felles && (f.status === 401 || f.status === 403)) await fellesNokkelAvvist(f, { org_id: orgId });
    const melding =
      k.felles && (f.status === 401 || f.status === 403)
        ? UTILGJENGELIG
        : f.status === 403
          ? "Recommand-nøkkelen har ikke lov til å endre selskapet (exchange.companies.write). Lag en nøkkel med full tilgang, eller slå på mottak i Recommand selv."
          : f.status === 401
            ? "Recommand godtok ikke nøkkelen. Legg inn en ny."
            : `Recommand: ${f.message}`;
    await sett({ mottak_status: "feil", mottak_feil: melding });
    logg("WARNING", "Kunne ikke endre mottaket hos Recommand", { org_id: orgId, status: f.status, feil: f.message });
  }
}
