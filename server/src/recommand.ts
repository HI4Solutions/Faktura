// Recommand (Peppol-aksesspunkt): organisasjonen bruker sin egen konto og API-nøkkel, eller den
// felles kontoen (ehfFelles.ts), der hver organisasjon er et eget selskap (Basic auth: nøkkel-ID og
// hemmelighet). Se https://docs.recommand.eu og kildekoden i github.com/brbxai/recommand-peppol
// (api/send-document.ts, api/companies, api/documents).
// Mottak (ehfMottak.ts): innboksen (dokumentene som ikke er merket som lest), dokumentet med
// EHF-fila og det tolkede innholdet, PDF-en, og «merk som lest», som tar det ut av innboksen.
import { config } from "./config.js";
import { DOKUMENTTYPE, PROFIL_ID } from "./ehf.js";

export type RecommandNokkel = { nokkelId: string; hemmelighet: string };

export let recommandFetch: typeof fetch = (...a) => fetch(...a);
export function settRecommandFetch(f: typeof fetch) {
  recommandFetch = f;
}

// Feil fra Recommand. status 0: fikk ikke svar (nett, tidsavbrudd), så utfallet er ukjent.
export class RecommandFeil extends Error {
  constructor(
    melding: string,
    readonly status: number,
    readonly kategori: string | null = null,
  ) {
    super(melding);
  }
}

// Feilmeldingene er { success: false, errors: { felt: [melding] } } eller en tekst.
function melding(data: any, status: number): string {
  const e = data?.errors ?? data?.error ?? data?.message;
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const deler = Object.values(e).flat().filter((x) => typeof x === "string") as string[];
    if (deler.length) return deler.join(" ");
  }
  return `Recommand svarte ${status}`;
}

const autorisasjon = (n: RecommandNokkel) => `Basic ${Buffer.from(`${n.nokkelId}:${n.hemmelighet}`).toString("base64")}`;

async function kall(n: RecommandNokkel, metode: "GET" | "POST" | "PUT", sti: string, kropp?: unknown): Promise<any> {
  let r: Response;
  try {
    r = await recommandFetch(`${config.recommandUrl}/api/v1${sti}`, {
      method: metode,
      headers: {
        authorization: autorisasjon(n),
        accept: "application/json",
        ...(kropp === undefined ? {} : { "content-type": "application/json" }),
      },
      body: kropp === undefined ? undefined : JSON.stringify(kropp),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new RecommandFeil(`Fikk ikke svar fra Recommand: ${(e as Error).message}`, 0);
  }
  const data: any = await r.json().catch(() => null);
  if (!r.ok || data?.success === false) {
    throw new RecommandFeil(melding(data, r.status), r.status || 500, data?.deliveryFailure?.category ?? null);
  }
  return data;
}

export type RecommandSelskap = {
  id: string;
  name: string;
  enterpriseNumber: string;
  enterpriseNumberScheme: string | null;
  country: string;
  isVerified: boolean;
  isSmpRecipient: boolean;
};

// Selskapet med dette organisasjonsnummeret på kontoen nøkkelen hører til.
export async function finnSelskap(n: RecommandNokkel, orgnr: string): Promise<RecommandSelskap | null> {
  const data = await kall(n, "GET", `/companies?enterpriseNumber=${encodeURIComponent(orgnr)}`);
  const selskaper: RecommandSelskap[] = data?.companies ?? [];
  const treff = selskaper.filter(
    (s) => s.enterpriseNumber?.replace(/\s/g, "") === orgnr && (s.enterpriseNumberScheme == null || s.enterpriseNumberScheme === "0192"),
  );
  return treff.find((s) => s.isVerified) ?? treff[0] ?? null;
}

export type Leveringsstatus = "pending" | "delivered" | "failed" | null;
export type Levering = { channel: string; address: string; status: string; failure?: { category: string; message: string | null } | null };
export type SendtDokument = { id: string; sentOverPeppol: boolean; deliveryStatus: Leveringsstatus; deliveries: Levering[] };

// Sender en ferdig EHF-fil (UBL) over Peppol. Ingen e-post fra Recommand: appen sender
// e-posten selv når EHF ikke kommer fram.
export async function sendEhf(n: RecommandNokkel, selskapId: string, mottaker: string, xml: string, kreditnota: boolean): Promise<SendtDokument> {
  return kall(n, "POST", `/${encodeURIComponent(selskapId)}/send`, {
    recipient: mottaker,
    documentType: "xml",
    document: xml,
    doctypeId: kreditnota ? DOKUMENTTYPE.kreditnota : DOKUMENTTYPE.faktura,
    processId: PROFIL_ID,
  });
}

// Status for et sendt dokument.
export async function hentDokument(n: RecommandNokkel, dokumentId: string): Promise<SendtDokument> {
  const data = await kall(n, "GET", `/documents/${encodeURIComponent(dokumentId)}`);
  return data?.document ?? data;
}

// Hvorfor en Peppol-levering feilet, fra svaret.
export function peppolFeil(d: SendtDokument): { kategori: string | null; melding: string | null } {
  const l = d.deliveries?.find((x) => x.channel === "peppol" && x.status === "failed");
  return { kategori: l?.failure?.category ?? null, melding: l?.failure?.message ?? null };
}

// --- Mottak -----------------------------------------------------------------------

// Et innkommende dokument i innboksen (uten innholdet). type: invoice, creditNote,
// selfBillingInvoice, selfBillingCreditNote, messageLevelResponse, invoiceResponse, unknown …
export type InnboksDokument = {
  id: string;
  teamId: string;
  companyId: string;
  direction: "incoming" | "outgoing";
  senderId: string;
  receiverId: string;
  type: string;
  readAt: string | null;
  createdAt: string;
};
// Med EHF-fila og innholdet Recommand har tolket (parsed: fakturaen, eller null for typer det
// ikke kan tolke).
export type MottattDokument = InnboksDokument & { xml: string | null; parsed: any };

// Dokumentene som ikke er merket som lest. Ikke delt i sider: alt som ikke er merket kommer.
export async function hentInnboks(n: RecommandNokkel, selskapId: string): Promise<InnboksDokument[]> {
  const data = await kall(n, "GET", `/inbox?companyId=${encodeURIComponent(selskapId)}`);
  return (data?.documents ?? []).filter((d: InnboksDokument) => d.direction === "incoming");
}

export async function hentMottatt(n: RecommandNokkel, dokumentId: string): Promise<MottattDokument> {
  const data = await kall(n, "GET", `/documents/${encodeURIComponent(dokumentId)}`);
  return data?.document ?? data;
}

// Tar dokumentet ut av innboksen. Å merke det igjen gjør ingenting.
export async function merkSomLest(n: RecommandNokkel, dokumentId: string): Promise<void> {
  await kall(n, "POST", `/documents/${encodeURIComponent(dokumentId)}/mark-as-read`, { read: true });
}

// PDF-en til dokumentet: den avsenderen la ved, eller en Recommand har laget. null når det ikke
// finnes en (422), når avsenderen la ved flere (Recommand gir dem som zip), eller når Recommand
// ikke klarte å lage den (500); da lager appen sin egen. Uten svar, eller med en feil som kan gå
// over, kastes RecommandFeil, så hentingen prøves igjen senere.
export async function hentPdf(n: RecommandNokkel, teamId: string, dokumentId: string): Promise<Uint8Array | null> {
  let r: Response;
  try {
    r = await recommandFetch(`${config.recommandUrl}/api/v1/${encodeURIComponent(teamId)}/documents/${encodeURIComponent(dokumentId)}/downloadPdf`, {
      headers: { authorization: autorisasjon(n), accept: "application/pdf" },
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new RecommandFeil(`Fikk ikke svar fra Recommand: ${(e as Error).message}`, 0);
  }
  if (r.ok) {
    const data = new Uint8Array(await r.arrayBuffer());
    const erPdf = (r.headers.get("content-type") ?? "").includes("pdf") && Buffer.from(data.subarray(0, 5)).toString("latin1") === "%PDF-";
    return erPdf ? data : null;
  }
  if ([404, 422, 500].includes(r.status)) return null;
  const data: any = await r.json().catch(() => null);
  throw new RecommandFeil(melding(data, r.status), r.status);
}

// Slår mottak over Peppol på eller av for selskapet (isSmpRecipient): på betyr at selskapet står
// i Peppol-katalogen som mottaker hos Recommand. Krever at nøkkelen kan endre selskapet
// (exchange.companies.write). Recommand melder det inn først når selskapet er verifisert.
export async function settMottak(n: RecommandNokkel, selskapId: string, paa: boolean): Promise<RecommandSelskap> {
  const data = await kall(n, "PUT", `/companies/${encodeURIComponent(selskapId)}`, { isSmpRecipient: paa });
  return data?.company ?? data;
}

// --- Den felles kontoen (ehfFelles.ts) ---------------------------------------------------

// Selskapene på kontoen nøkkelen hører til (sjekker nøkkelen når den legges inn).
export async function listSelskaper(n: RecommandNokkel): Promise<RecommandSelskap[]> {
  const data = await kall(n, "GET", "/companies");
  return data?.companies ?? [];
}

export async function hentSelskap(n: RecommandNokkel, selskapId: string): Promise<RecommandSelskap> {
  const data = await kall(n, "GET", `/companies/${encodeURIComponent(selskapId)}`);
  return data?.company ?? data;
}

export type NyttSelskap = {
  name: string;
  address: string;
  postalCode: string;
  city: string;
  country: string;
  enterpriseNumberScheme: "0192";
  enterpriseNumber: string;
  vatNumber: string | null;
  email: string | null;
  phone: string | null;
  // Tar imot EHF: Recommand melder selskapet inn i Peppol-katalogen når ID-sjekken er godkjent.
  isSmpRecipient: boolean;
};

// Lager selskapet på kontoen. Svaret har lenken til ID-sjekken: en som kan signere for selskapet
// (etter Enhetsregisteret) viser legitimasjon der, og først da kan selskapet sende og ta imot.
export async function lagSelskap(n: RecommandNokkel, s: NyttSelskap): Promise<{ selskap: RecommandSelskap; idSjekk: string | null }> {
  const data = await kall(n, "POST", "/companies", s);
  return { selskap: data?.company, idSjekk: data?.verificationUrl ?? null };
}

// En ny lenke til ID-sjekken (den forrige kan være brukt eller gått ut).
export async function nyIdSjekk(n: RecommandNokkel, selskapId: string): Promise<string | null> {
  const data = await kall(n, "POST", `/companies/${encodeURIComponent(selskapId)}/verify`);
  return data?.verificationUrl ?? null;
}
