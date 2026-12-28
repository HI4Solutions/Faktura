// Invitasjonen på e-post (0148_invitasjon_epost.sql). Eieren eller administratoren inviterer under
// Innstillinger → Brukere og trykker «Send invitasjon». API-et lager invitasjonen og legger e-posten
// i køen, og workeren sender den fra Admin Konsoll gjennom Resend, med en knapp som tar den imot.
// Lenken (tokenet) lagres ikke: den går i oppgaven til workeren, og tilbake til den som inviterte,
// som også kan sende den selv. Statusen fra Resend følger e-posten (oppdater_epoststatus), og lista
// under Brukere viser den. Å sende på nytt gir en ny lenke; den forrige e-posten sendes ikke hvis
// den ikke er sendt ennå.
import { config } from "./config.js";
import { en, somBetrodd, somSystem } from "./db.js";
import { ApiFeil } from "./feil.js";
import { epost, leggIKo } from "./tjenester.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
// Én linje, uten kontrolltegn, og ikke for lang.
const linje = (s: string | null | undefined, maks: number) =>
  (s ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maks)
    .trim();

const ROLLER: Record<string, string> = { admin: "Administrator", fakturerer: "Fakturerer", regnskap: "Regnskap", les: "Les", ansatt: "Ansatt" };

// Navnet til den som inviterte, bare når det ser ut som et navn (det skriver brukeren selv): ellers
// adressen hens. Slik kommer ingen lenker eller annen tekst med i e-posten derfra.
const navnLikt = /^\p{L}[\p{L}\p{M} '’.-]{0,79}$/u;

const datoFormat = new Intl.DateTimeFormat("nb-NO", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Oslo" });

export type Invitasjonsinnhold = {
  org: string;
  rolle: string;
  tilgangsrolle: string | null;
  invitertAv: string | null;
  invitertAvEpost: string | null;
  til: string;
  lenke: string;
  utloper: Date | string;
};

export function invitasjonsEpost(i: Invitasjonsinnhold) {
  const org = linje(i.org, 120) || "organisasjonen";
  const navn = linje(i.invitertAv, 80);
  const hvem = navn && navnLikt.test(navn) ? navn : linje(i.invitertAvEpost, 120) || null;
  const rolle = i.rolle === "tilpasset" ? linje(i.tilgangsrolle, 60) || "en egen rolle" : (ROLLER[i.rolle] ?? i.rolle);
  const utloper = datoFormat.format(new Date(i.utloper));
  const emne = `Du er invitert til ${org} i Admin Konsoll`;
  const innledning = `${hvem ? `${hvem} har invitert deg` : "Du er invitert"} til ${org} i Admin Konsoll, med rollen ${rolle}.`;
  const slik = `Ta imot invitasjonen med knappen under. Har du ikke konto i Admin Konsoll, lager du en med denne e-postadressen (${i.til}).`;
  const ellers = `Invitasjonen gjelder til ${utloper}. Kjenner du ikke til den, kan du se bort fra denne e-posten.`;
  // Svar går til den som inviterte (svarTil i sendInvitasjonsepost).
  const svar = hvem && linje(i.invitertAvEpost, 320) ? `Spørsmål om invitasjonen kan du stille ${hvem} ved å svare på denne e-posten.` : null;
  const tekst = [
    "Hei,",
    "",
    innledning,
    "",
    slik.replace("med knappen under", "med lenken under"),
    "",
    i.lenke,
    "",
    ellers,
    ...(svar ? ["", svar] : []),
    "",
    "Hilsen",
    "Admin Konsoll",
  ].join("\n");
  const l = esc(i.lenke);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">
<p style="margin:0 0 16px">Hei,</p>
<p style="margin:0 0 16px">${esc(innledning)}</p>
<p style="margin:0 0 22px">${esc(slik)}</p>
<p style="margin:0 0 26px"><a href="${l}" style="display:inline-block;background:#2f56d8;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px">Ta imot invitasjonen</a></p>
<p style="margin:0 0 6px;font-size:13px;color:#555">Virker ikke knappen? Kopier lenken inn i nettleseren:</p>
<p style="margin:0 0 22px;font-size:13px;word-break:break-all"><a href="${l}" style="color:#2f56d8">${l}</a></p>
<p style="margin:0 0 22px;font-size:13px;color:#555">${esc(ellers)}</p>
${svar ? `<p style="margin:0 0 22px;font-size:13px;color:#555">${esc(svar)}</p>\n` : ""}<p style="margin:0">Hilsen<br>Admin Konsoll</p>
</div>`;
  // Avsendernavnet: organisasjonen, uten tegn som deler opp adressefeltet.
  const fraNavn = `${org.replace(/[",;:<>@\\]/g, " ").replace(/\s+/g, " ").trim()} via Admin Konsoll`;
  return { emne, tekst, html, fraNavn };
}

export const invitasjonslenke = (token: string) => `${config.appUrl}/invitasjon/${token}`;

// API-et: legger e-posten i køen etter at invitasjonen er lagret. Går det ikke, merkes e-posten som
// feilet (den kan sendes på nytt fra lista), og den som inviterte får beskjed.
export async function leggInvitasjonIKo(brukerId: string, epostId: string, token: string) {
  try {
    await leggIKo({ type: "invitasjon-epost", epost_id: epostId, token });
  } catch (e) {
    const feil = (e as Error).message || "Ukjent feil";
    logg("ERROR", "Kunne ikke legge invitasjonen i køen", { epost_id: epostId, feil });
    await somBetrodd(brukerId, (db) => db.query("select faktura.invitasjonsepost_sendt($1, null, $2)", [epostId, `Kom ikke i kø: ${feil}`])).catch(
      () => undefined,
    );
    throw new ApiFeil(502, "Invitasjonen er laget, men e-posten kom ikke av gårde. Prøv «Send på nytt» om litt.");
  }
}

type TilSending = {
  til: string;
  status: string;
  gjeldende: boolean;
  org: string;
  rolle: string;
  tilgangsrolle: string | null;
  invitert_av: string | null;
  invitert_av_epost: string | null;
  utloper: Date;
};

// Workeren: sender e-posten. Trygg å kjøre flere ganger: en e-post som er sendt, sendes ikke igjen,
// og e-posten har idempotensnøkkel. Er invitasjonen tatt imot, utløpt eller sendt på nytt (med en ny
// lenke) siden, sendes ikke denne. Feiler sendingen, merkes den som feilet, og Cloud Tasks prøver igjen.
export async function sendInvitasjonsepost(o: { epost_id: string; token: string; oppgave_id: string }) {
  const r = await somSystem((db) => en<TilSending>(db, "select * from faktura.invitasjonsepost_til_sending($1, $2)", [o.epost_id, o.token]));
  if (!r) return logg("WARNING", "Fant ikke invitasjonen som skulle sendes (trukket tilbake?)", { epost_id: o.epost_id });
  if (r.status !== "venter" && r.status !== "feilet") return;
  if (!r.gjeldende) {
    await somSystem((db) =>
      db.query("select faktura.invitasjonsepost_sendt($1, null, $2)", [o.epost_id, "Ikke sendt: invitasjonen er tatt imot, utløpt eller sendt på nytt"]),
    );
    return logg("INFO", "Invitasjonen ble ikke sendt: den er tatt imot, utløpt eller sendt på nytt", { epost_id: o.epost_id });
  }
  const e = invitasjonsEpost({
    org: r.org,
    rolle: r.rolle,
    tilgangsrolle: r.tilgangsrolle,
    invitertAv: r.invitert_av,
    invitertAvEpost: r.invitert_av_epost,
    til: r.til,
    lenke: invitasjonslenke(o.token),
    utloper: r.utloper,
  });
  let id: string;
  try {
    ({ id } = await epost().send({
      fraNavn: e.fraNavn,
      til: [r.til],
      svarTil: r.invitert_av_epost ?? undefined,
      emne: e.emne,
      tekst: e.tekst,
      html: e.html,
      idempotensnokkel: `invitasjon-${o.epost_id}`,
    }));
  } catch (err) {
    await somSystem((db) => db.query("select faktura.invitasjonsepost_sendt($1, null, $2)", [o.epost_id, (err as Error).message || "Ukjent feil"])).catch(
      () => undefined,
    );
    throw err;
  }
  await somSystem((db) => db.query("select faktura.invitasjonsepost_sendt($1, $2)", [o.epost_id, id]));
  logg("INFO", "Invitasjonen er sendt på e-post", { epost_id: o.epost_id });
}
