import { Hono } from "hono";
import { z } from "zod";
import { alle, en, somSystem } from "./db.js";
import { feilhandterer } from "./feil.js";
import { fakturaEpost, hentFaktura, pdfFilnavn, purringEpost, sikrePdf } from "./dokument.js";
import { epost, leggIKo, publiser, settWorkerAdresse, type Oppgave } from "./tjenester.js";
import { kjorIndeksregulering } from "./indeksregulering.js";
import { kopierTilDisk, slettFraDisk, synkOrganisasjon } from "./googleDisk.js";
import { sendVarsel } from "./push.js";
import { varsleForfalte, varsleGjentakende, varsleOmHendelse } from "./varsler.js";
import { sjekkEhf } from "./peppol.js";
import { ryddVedlegg, vedleggFiler } from "./vedlegg.js";
import { oppdaterEhfKoblinger, sendSomEhf, sjekkEhfLevering } from "./ehfSending.js";
import { endreEhfMottak, hentEhfMottak, planleggEhfMottak } from "./ehfMottak.js";
import { forlatEhfFelles, nyIdSjekkEhfFelles, planleggEhfFelles, registrerEhfFelles, sjekkEhfFelles } from "./ehfFelles.js";
import { fullforBankOkt, hentInnbetalinger, lagBankAdresse, planleggBankhenting, slettBankOkter } from "./bank.js";
import { sendPaaminnelser } from "./paaminnelser.js";
import { sendBursdager } from "./bursdager.js";
import { endreTilgang, hentSkattekort, hentSkattekortSvar, lagTilgang, planleggDagligSkattekort, planleggTilgangssjekk, registrerAltinnSystem, sjekkTilgang } from "./skattekort.js";
import { lagAmelding, planleggAmeldingssjekk, sjekkAmelding } from "./ameldingInnsending.js";
import { hentFraNav, planleggNavHenting, sendInntektsmelding } from "./navSykepenger.js";
import { hentKravOgFrister, planleggKravOgFrister } from "./skatteetatenKrav.js";
import { hentTrekkpaalegg, planleggTrekkpaalegg } from "./trekkpaalegg.js";
import { planleggAarsregnskapssjekk, sendAarsregnskap, sjekkAarsregnskap, trekkTilbakeAarsregnskap } from "./aarsregnskapInnsending.js";
import { hentFraAordningen } from "./aordning.js";
import { hentMvaTilbakemelding, ryddMvaInnsendinger, sendMvaMelding } from "./mvaInnsending.js";
import { aktiverLonnsendringer } from "./lonnsendringer.js";
import { lonnHverMorgen, oppdaterLonnsutkast } from "./lonnAutomatikk.js";
import { bokforSalgForAlle } from "./salgBokforing.js";
import { avstemBankForAlle } from "./bankAvstemming.js";
import { avsluttMaanederForAlle } from "./maanedsavslutning.js";
import { planleggMaanedsrapporter, sendRapporter, valgSkjema } from "./rapportmodul.js";
import { varsleAarsoversikter } from "./lonnAarsoversikt.js";
import { varsleTrekktabeller } from "./trekktabeller.js";
import { sendEpostbekreftelse } from "./epostbekreftelse.js";
import { sendInvitasjonsepost } from "./invitasjonEpost.js";
import { slettUtloptMateriale } from "./oppbevaring.js";
import { hentInnboksEpost, slettGammelInnboks } from "./innboks.js";
import { slettGamleDmarcRapporter } from "./dmarc.js";
import { fortsettPublisering, oppdaterPubliseringsstatus, startPublisering } from "./publisering.js";

// Workeren nås bare av Cloud Scheduler, Cloud Tasks og Pub/Sub. Cloud Run sjekker
// OIDC-tokenet (roles/run.invoker) før forespørselen kommer hit.

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ severity, message, ...data }));

type SystemDb = Parameters<Parameters<typeof somSystem>[0]>[0];

// Hvem en faktura (eller purring) sendes til: kunden, med e-posten slik den står i
// kunderegisteret nå (den kan være rettet etter utstedelsen), kopimottakerne på fakturaen
// (synlig kopi) og organisasjonens faste kopiadresse (blindkopi). Uten fast kopiadresse
// går blindkopien til organisasjonens egen e-post. Ingen får e-posten to ganger.
export async function mottakere(db: SystemDb, f: any) {
  const r = await en(
    db,
    `select k.epost, o.kopi_til as fast from faktura.kunder k join faktura.organisasjoner o on o.id = k.org_id where k.id = $1`,
    [f.kunde_id],
  );
  const til = (r?.epost ?? f.kunde?.epost ?? undefined) as string | undefined;
  const sett = new Set<string>(til ? [til.toLowerCase()] : []);
  const unike = (liste: string[]) =>
    liste.filter((e) => {
      const k = e.toLowerCase();
      if (sett.has(k)) return false;
      sett.add(k);
      return true;
    });
  const kopi = unike((f.kopi_til ?? []) as string[]);
  const fast = ((r?.fast ?? []) as string[]).length ? (r!.fast as string[]) : f.selger?.epost ? [f.selger.epost as string] : [];
  return { til, kopi, blindkopi: unike(fast) };
}

// Lager PDF, lagrer den og sender fakturaen med vedleggene: som EHF når kunden kan ta imot
// det og organisasjonen har koblet til EHF-sending, ellers (eller når EHF ikke kom fram) på
// e-post. Ved EHF får kopimottakerne og organisasjonen en kopi på e-post. Trygg å kjøre
// flere ganger: PDF-en og arkivkopiene av vedleggene gjenbrukes, EHF-en sendes én gang per
// oppgave, og e-posten har idempotensnøkkel per oppgave.
export async function sendFaktura(o: { faktura_id: string; send_epost: boolean; ehf?: boolean; oppgave_id: string }) {
  await somSystem(async (db) => {
    const rad = await en(db, "select org_id from faktura.fakturaer where id = $1", [o.faktura_id]);
    if (!rad) return logg("WARNING", "Fant ikke fakturaen", o);
    const f = await hentFaktura(db, rad.org_id, o.faktura_id);
    if (f.status === "utkast") return logg("WARNING", "Fakturaen er ikke utstedt", o);

    const { sti, data } = await sikrePdf(db, f);
    const vedlegg = await vedleggFiler(db, f, true);
    let sendtTil: string | null = null;
    const m = await mottakere(db, f);
    const pdf = { filnavn: pdfFilnavn(f), data };
    const ehf = o.send_epost && o.ehf !== false ? await sendSomEhf(db, f, pdf, vedlegg, o.oppgave_id) : null;
    // Kunden har fått EHF-en (eller vi vet ikke om den kom fram): ingen e-post til kunden.
    const viaEhf = ehf !== null && ehf.status !== "feilet";
    // Kopi på e-post: kopimottakerne på fakturaen, ellers organisasjonens faste kopiadresse.
    const til = viaEhf ? (m.kopi.length ? m.kopi : m.blindkopi) : m.til ? [m.til] : [];
    if (o.send_epost && til.length && !(viaEhf && ehf.status === "sender")) {
      const e = fakturaEpost(f, viaEhf);
      const sendt = await epost().send({
        fraNavn: f.selger.navn,
        til,
        svarTil: f.selger.epost ?? undefined,
        kopi: viaEhf ? [] : m.kopi,
        blindkopi: viaEhf && m.kopi.length ? m.blindkopi : viaEhf ? [] : m.blindkopi,
        emne: e.emne,
        tekst: e.tekst,
        html: e.html,
        vedlegg: [{ ...pdf, type: "application/pdf" }, ...vedlegg],
        idempotensnokkel: `faktura-${o.oppgave_id}`,
      });
      await db.query("select faktura.logg_epost($1, $2, null, $3, $4, $5, $6)", [f.org_id, f.id, sendt.id, til[0], e.emne, viaEhf ? til.slice(1) : m.kopi]);
      if (!viaEhf) sendtTil = m.til!;
    }
    if (viaEhf) sendtTil = `EHF (org.nr. ${ehf.mottaker.split(":")[1]})`;
    await db.query("select faktura.marker_sendt($1, $2, $3)", [f.id, sti, sendtTil]);
    logg("INFO", "Faktura sendt", { faktura_id: f.id, fakturanummer: f.fakturanummer, ehf: ehf?.status ?? null, epost: Boolean(sendtTil) && !viaEhf });
  });
}

// Enkel e-post fra plattformen (verifiseringskoder, varsler til administratorer).
export async function sendEpost(o: { til: string[]; emne: string; tekst: string; fra_navn?: string; svar_til?: string; oppgave_id: string }) {
  const esc = o.tekst.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  await epost().send({
    fraNavn: o.fra_navn ?? "Admin Konsoll",
    til: o.til,
    svarTil: o.svar_til,
    emne: o.emne,
    tekst: o.tekst,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;white-space:pre-wrap">${esc}</div>`,
    idempotensnokkel: `epost-${o.oppgave_id}`,
  });
}

// Sender betalingspåminnelse eller inkassovarsel med den opprinnelige fakturaen og
// vedleggene på den.
export async function sendPurring(o: { purring_id: string; oppgave_id: string }) {
  await somSystem(async (db) => {
    const p = await en(db, "select * from faktura.purringer where id = $1", [o.purring_id]);
    if (!p) return logg("WARNING", "Fant ikke purringen", o);
    if (p.sendt_at) return;
    const f = await hentFaktura(db, p.org_id, p.faktura_id);
    const m = await mottakere(db, f);
    if (!m.til) return logg("WARNING", "Kunden mangler e-post; purringen ble ikke sendt", { purring_id: p.id });
    const { data } = await sikrePdf(db, f);
    const vedlegg = await vedleggFiler(db, f, true);
    const e = purringEpost(f, p);
    const sendt = await epost().send({
      fraNavn: f.selger.navn,
      til: [m.til],
      svarTil: f.selger.epost ?? undefined,
      kopi: m.kopi,
      blindkopi: m.blindkopi,
      emne: e.emne,
      tekst: e.tekst,
      html: e.html,
      vedlegg: [{ filnavn: pdfFilnavn(f), data, type: "application/pdf" }, ...vedlegg],
      idempotensnokkel: `purring-${p.id}`,
    });
    await db.query("select faktura.logg_epost($1, $2, $3, $4, $5, $6, $7)", [f.org_id, f.id, p.id, sendt.id, m.til, e.emne, m.kopi]);
    await db.query("select faktura.marker_purring_sendt($1, $2)", [p.id, m.til]);
    logg("INFO", "Purring sendt", { purring_id: p.id, type: p.type });
  });
}

export async function kjorOppgave(o: Oppgave & { oppgave_id: string }) {
  if (o.type === "send-faktura") return sendFaktura(o);
  if (o.type === "sjekk-ehf") return sjekkEhfLevering(o);
  if (o.type === "send-purring") return sendPurring(o);
  if (o.type === "disk-synk") return synkOrganisasjon(o.bruker_id, o.org_id, sikrePdf, pdfFilnavn);
  if (o.type === "disk-slett") return slettFraDisk(o.org_id, o.faktura_ider, pdfFilnavn);
  if (o.type === "varsel") return void (await sendVarsel(o.varsel));
  if (o.type === "bank-auth") return lagBankAdresse(o.org_id, o.kobling_id, o.app_url);
  if (o.type === "bank-okt") return fullforBankOkt(o.org_id, o.kobling_id, o.kode, o.psu);
  if (o.type === "bank-hent") {
    await hentInnbetalinger(o.org_id, { koblingId: o.kobling_id, psu: o.psu, kilde: o.kilde });
    // Bankpostene som kom, føres med en gang (bankAvstemming.ts).
    await avstemBankForAlle(1, o.org_id).catch((e) => logg("ERROR", "Avstemmingen av banken feilet", { org: o.org_id, feil: (e as Error).message }));
    return;
  }
  if (o.type === "bank-slett") return slettBankOkter(o.org_id, o.okt_ider, o.alt);
  if (o.type === "skattekort-tilgang") return lagTilgang(o.org_id);
  if (o.type === "skattekort-status") return sjekkTilgang(o.org_id);
  if (o.type === "skattekort-hent")
    return void (await hentSkattekort(o.org_id, { ansattIder: o.ansatt_ider, daglig: o.daglig, aar: o.aar, kilde: o.kilde }));
  if (o.type === "skattekort-svar") return hentSkattekortSvar(o.org_id, o.referanse, o.aar, o.forsok);
  if (o.type === "altinn-system") return void (await registrerAltinnSystem());
  if (o.type === "altinn-endring") return endreTilgang(o.org_id);
  if (o.type === "amelding-lag") return lagAmelding(o.org_id, o.amelding_id);
  if (o.type === "amelding-status") return sjekkAmelding(o.org_id, o.amelding_id, o.forsok);
  if (o.type === "nav-hent") return hentFraNav(o.org_id);
  if (o.type === "nav-inntektsmelding") return sendInntektsmelding(o.org_id, o.inntektsmelding_id);
  if (o.type === "skatteetaten-hent") return void (await hentKravOgFrister(o.org_id));
  if (o.type === "trekkpaalegg-hent") return void (await hentTrekkpaalegg(o.org_id));
  if (o.type === "aarsregnskap-send") return sendAarsregnskap(o.org_id, o.aarsregnskap_id);
  if (o.type === "aarsregnskap-status") return sjekkAarsregnskap(o.org_id, o.aarsregnskap_id);
  if (o.type === "aarsregnskap-tilbake") return trekkTilbakeAarsregnskap(o.org_id, o.aarsregnskap_id);
  if (o.type === "mva-send") return sendMvaMelding(o.org_id, o.innsending_id, o.kode);
  if (o.type === "mva-tilbakemelding") return hentMvaTilbakemelding(o.org_id, o.innsending_id, o.forsok);
  if (o.type === "aordning-hent") return void (await hentFraAordningen(o.org_id, o.bestilling, o.forsok, o.maaned));
  if (o.type === "rapport-send") return sendRapporter(o);
  if (o.type === "publisering-status") return oppdaterPubliseringsstatus();
  if (o.type === "publisering-publiser") return startPublisering(o);
  if (o.type === "publisering-fortsett") return fortsettPublisering(o);
  if (o.type === "innboks-hent") return hentInnboksEpost(o);
  if (o.type === "ehf-mottak-hent") return void (await hentEhfMottak(o.org_id));
  if (o.type === "ehf-mottak-endre") return endreEhfMottak(o.org_id);
  if (o.type === "ehf-felles-registrer") return registrerEhfFelles(o.org_id);
  if (o.type === "ehf-felles-sjekk") return sjekkEhfFelles(o.org_id);
  if (o.type === "ehf-felles-id-sjekk") return nyIdSjekkEhfFelles(o.org_id);
  if (o.type === "ehf-felles-forlat") return forlatEhfFelles(o);
  if (o.type === "epostbekreftelse") return sendEpostbekreftelse(o);
  if (o.type === "invitasjon-epost") return sendInvitasjonsepost(o);
  return sendEpost(o);
}

// Fakturaene som skal få automatisk betalingspåminnelse nå (organisasjoner som har slått det på).
// Den venter mens en innbetaling som trolig gjelder fakturaen, er reservert i banken.
export const fakturaerSomSkalPurres = () =>
  somSystem((db) =>
    alle<{ id: string }>(
      db,
      `select f.id from faktura.fakturaer f
         join faktura.organisasjoner o on o.id = f.org_id
        where o.purring_auto and o.verifisering <> 'sperret' and faktura.har_funksjon(o.id, 'faktura')
          and f.type = 'faktura' and f.status = 'utstedt'
          and f.forfallsdato + o.purring_dager <= faktura.i_dag()
          and coalesce((select k.epost from faktura.kunder k where k.id = f.kunde_id), f.kunde ->> 'epost') is not null
          and not exists (select 1 from faktura.purringer p where p.faktura_id = f.id)
          and not exists (select 1 from faktura.reserverte_innbetalinger r where r.faktura_id = f.id)`,
    ),
  );

// Daglig: planlagte utkast og gjentakende fakturaer. En feil på én stopper ikke de andre.
export async function gjenta() {
  const resultat: { id: string; ok: boolean; feil?: string }[] = [];

  // Indeksregulering først, så gjentakelser med forfall fra reguleringsdatoen får ny pris.
  try {
    await kjorIndeksregulering();
  } catch (e) {
    logg("ERROR", "Indeksregulering feilet", { feil: (e as Error).message });
  }

  const planlagte = await somSystem((db) =>
    alle<{ id: string }>(db, "select id from faktura.fakturaer where status = 'utkast' and planlagt_sending <= faktura.i_dag() order by planlagt_sending"),
  );
  for (const { id } of planlagte) {
    try {
      await somSystem((db) => db.query("select faktura.utsted($1)", [id]));
      await leggIKo({ type: "send-faktura", faktura_id: id, send_epost: true });
      resultat.push({ id, ok: true });
    } catch (e) {
      resultat.push({ id, ok: false, feil: (e as Error).message });
    }
  }

  const sendteGjentakende: string[] = [];
  const gjentakelser = await somSystem((db) =>
    alle<{ id: string }>(
      db,
      "select id from faktura.gjentakelser where aktiv and neste_dato <= faktura.i_dag() and faktura.har_funksjon(org_id, 'gjentakende') order by neste_dato",
    ),
  );
  for (const { id } of gjentakelser) {
    // Har kjøringen stått stille, tas opptil tre perioder igjen.
    for (let i = 0; i < 3; i++) {
      try {
        const fakturaId = await somSystem(async (db) => {
          const g = await en(db, "select aktiv, neste_dato <= faktura.i_dag() as forfalt from faktura.gjentakelser where id = $1", [id]);
          if (!g?.aktiv || !g.forfalt) return null;
          const fid = (await en(db, "select faktura.lag_fra_gjentakelse($1) as id", [id]))!.id as string | null;
          if (fid) await db.query("select faktura.utsted($1)", [fid]);
          return fid;
        });
        if (!fakturaId) break;
        await leggIKo({ type: "send-faktura", faktura_id: fakturaId, send_epost: true });
        resultat.push({ id: fakturaId, ok: true });
        sendteGjentakende.push(fakturaId);
      } catch (e) {
        resultat.push({ id, ok: false, feil: (e as Error).message });
        break;
      }
    }
  }

  // Automatisk betalingspåminnelse for organisasjoner som har slått det på.
  const forfalte = await fakturaerSomSkalPurres();
  for (const { id } of forfalte) {
    try {
      const p = await somSystem((db) => en(db, "select id from faktura.lag_purring($1, 'paaminnelse', true)", [id]));
      await leggIKo({ type: "send-purring", purring_id: p!.id });
      resultat.push({ id, ok: true });
    } catch (e) {
      resultat.push({ id, ok: false, feil: (e as Error).message });
    }
  }

  // Push-varsler: gjentakende fakturaer som ble sendt nå, og fakturaer som forfalt i går.
  try {
    await varsleGjentakende(sendteGjentakende);
    await varsleForfalte();
  } catch (e) {
    logg("ERROR", "Push-varsler fra daglig jobb feilet", { feil: (e as Error).message });
  }

  // EHF-koblingene: selskapets status hos Recommand, og om nøkkelen virker.
  try {
    await oppdaterEhfKoblinger();
  } catch (e) {
    logg("ERROR", "Oppdatering av EHF-koblinger feilet", { feil: (e as Error).message });
  }

  // Vedlegg som aldri ble lagret på en faktura, og filene etter slettede vedlegg.
  try {
    await ryddVedlegg();
  } catch (e) {
    logg("ERROR", "Opprydding av vedlegg feilet", { feil: (e as Error).message });
  }

  // Stengte organisasjoner der oppbevaringstiden er ute: alt slettes, også filene (oppbevaring.ts).
  try {
    await slettUtloptMateriale();
  } catch (e) {
    logg("ERROR", "Sletting etter oppbevaringstiden feilet", { feil: (e as Error).message });
  }

  // Innboksen for plattformen: e-post som kom for mer enn 12 måneder siden (innboks.ts).
  try {
    await slettGammelInnboks();
  } catch (e) {
    logg("ERROR", "Opprydding i innboksen feilet", { feil: (e as Error).message });
  }

  // DMARC-rapportene for perioder som sluttet for mer enn 12 måneder siden (dmarc.ts).
  try {
    await slettGamleDmarcRapporter();
  } catch (e) {
    logg("ERROR", "Opprydding i DMARC-rapportene feilet", { feil: (e as Error).message });
  }

  // EHF: hvilke kunder som kan motta EHF, endres sjelden, men kan endres når som helst.
  try {
    await oppdaterEhf();
  } catch (e) {
    logg("ERROR", "EHF-oppslag feilet", { feil: (e as Error).message });
  }

  // Skattekort fra Skatteetaten den 1., 10. og 20. i måneden, og tre dager før lønnsdagen når
  // lønnskjøringen ikke er godkjent: endringene siden sist (og de ansatte som mangler skattekortet
  // for året).
  try {
    await planleggDagligSkattekort();
  } catch (e) {
    logg("ERROR", "Planlegging av skattekort feilet", { feil: (e as Error).message });
  }

  // Fra desember: påminnelse til plattformadministratorene om trekktabellene som mangler.
  try {
    await varsleTrekktabeller();
  } catch (e) {
    logg("ERROR", "Påminnelse om trekktabellene feilet", { feil: (e as Error).message });
  }

  // I januar: årsoversikten for året før til de ansatte (én gang per organisasjon).
  try {
    await varsleAarsoversikter();
  } catch (e) {
    logg("ERROR", "Varsel om årsoversikten feilet", { feil: (e as Error).message });
  }

  logg(resultat.some((r) => !r.ok) ? "WARNING" : "INFO", "Gjentakelser kjørt", { antall: resultat.length, feil: resultat.filter((r) => !r.ok) });
  return resultat;
}

// EHF: hvilke kunder som kan motta EHF. Daglig: de som ikke er sjekket på 30 dager (en
// mottaker kan bli registrert eller avregistrert når som helst). Hvert minutt (nye): de som
// aldri er sjekket, som importerte kunder og kunder der oppslaget feilet da de ble lagret, så
// de er sjekket kort tid etter at de er lagt inn. Feiler oppslaget, prøves kunden igjen om
// en time. Samme org.nr. hos flere organisasjoner slås opp én gang.
const ehfFeilet = new Map<string, number>(); // kunde-id → da oppslaget sist feilet
let ehfPagar = false;
export async function oppdaterEhf(maks = 300, { nye = false } = {}) {
  if (nye && ehfPagar) return { sjekket: 0, oppdatert: 0 };
  if (nye) ehfPagar = true;
  try {
    for (const [id, tid] of ehfFeilet) if (Date.now() - tid > 3600_000) ehfFeilet.delete(id);
    const kunder = await somSystem((db) =>
      alle<{ id: string; orgnr: string }>(
        db,
        nye
          ? `select id, orgnr from faktura.kunder
              where orgnr is not null and land = 'NO' and aktiv and ehf_sjekket is null and not (id = any($2::uuid[]))
              order by opprettet limit $1`
          : `select id, orgnr from faktura.kunder
              where orgnr is not null and land = 'NO' and aktiv
                and (ehf_sjekket is null or ehf_sjekket < now() - interval '30 days')
              order by ehf_sjekket nulls first limit $1`,
        nye ? [maks, [...ehfFeilet.keys()]] : [maks],
      ),
    );
    const svar = new Map<string, Promise<boolean | null>>();
    let oppdatert = 0;
    for (let i = 0; i < kunder.length; i += 5) {
      await Promise.all(
        kunder.slice(i, i + 5).map(async (k) => {
          if (!svar.has(k.orgnr)) svar.set(k.orgnr, sjekkEhf(k.orgnr));
          const ja = await svar.get(k.orgnr)!;
          if (ja === null) return void ehfFeilet.set(k.id, Date.now());
          await somSystem((db) => db.query("update faktura.kunder set ehf = $2, ehf_sjekket = now() where id = $1", [k.id, ja]));
          oppdatert++;
        }),
      );
    }
    return { sjekket: kunder.length, oppdatert };
  } finally {
    if (nye) ehfPagar = false;
  }
}

// Hvert minutt: publiser utboksen til Pub/Sub. «skip locked» gjør at to samtidige
// kjøringer ikke tar de samme radene.
export async function publiserUtboks(maks = 500) {
  return somSystem(async (db) => {
    const rader = await alle(
      db,
      `select * from faktura.utboks where publisert_at is null and forsok < 20 order by id limit $1 for update skip locked`,
      [maks],
    );
    let ok = 0;
    for (const r of rader) {
      try {
        await publiser(r.hendelse, r.org_id, { ...r.data, hendelse: r.hendelse, org_id: r.org_id, tid: r.opprettet }, String(r.id));
        if (r.hendelse === "organisasjon.kontonr_endret") await varsleKontonr(db, r);
        if (r.hendelse === "organisasjon.kopi_endret") await varsleKopiadresse(db, r);
        if (r.hendelse === "organisasjon.rapportmottakere_endret") await varsleRapportmottakere(db, r);
        await db.query("update faktura.utboks set publisert_at = now() where id = $1", [r.id]);
        ok++;
      } catch (e) {
        await db.query("update faktura.utboks set forsok = forsok + 1, siste_feil = $2 where id = $1", [r.id, (e as Error).message]);
      }
    }
    return { behandlet: rader.length, publisert: ok };
  });
}

async function varsleEiere(db: SystemDb, orgId: string, emne: (navn: string) => string, tekst: (navn: string) => string, idempotensnokkel: string) {
  const o = await en(db, "select navn from faktura.organisasjoner where id = $1", [orgId]);
  const eiere = await alle<{ epost: string }>(
    db,
    "select b.epost from faktura.medlemmer m join faktura.brukere b on b.id = m.bruker_id where m.org_id = $1 and m.rolle = 'eier'",
    [orgId],
  );
  if (!eiere.length) return;
  const t = tekst(o?.navn ?? "");
  await epost().send({
    fraNavn: "Admin Konsoll",
    til: eiere.map((e) => e.epost),
    emne: emne(o?.navn ?? ""),
    tekst: t,
    html: `<pre style="font-family:Arial,Helvetica,sans-serif;font-size:14px">${t.replace(/</g, "&lt;")}</pre>`,
    idempotensnokkel,
  });
}

// Varsler alle eiere når kopiadressen endres: den som får kopi av alle fakturaer, vet nok
// til å lage overbevisende falske fakturaer eller «nytt kontonummer»-e-poster til kundene.
async function varsleKopiadresse(db: SystemDb, r: any) {
  const endretAv = r.data?.endret_av ? await en(db, "select epost from faktura.brukere where id = $1", [r.data.endret_av]) : null;
  const liste = (v: unknown) => (Array.isArray(v) && v.length ? v.join(", ") : "(organisasjonens e-post)");
  await varsleEiere(
    db,
    r.org_id,
    (navn) => `Kopi av fakturaene til ${navn} går til en ny adresse`,
    (navn) =>
      [
        `Adressen som får kopi av alle fakturaer fra ${navn}, ble endret ${new Date(r.opprettet).toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}.`,
        "",
        `Fra: ${liste(r.data?.fra)}`,
        `Til: ${liste(r.data?.til)}`,
        `Endret av: ${endretAv?.epost ?? "ukjent"}`,
        "",
        "Var ikke dette deg eller en du kjenner til, logg inn og endre den tilbake under Innstillinger med en gang, og bytt passord.",
      ].join("\n"),
    `kopi-${r.id}`,
  );
}

// Varsler alle eiere når rapportene (med lønn og personopplysninger) skal gå til nye mottakere.
export async function varsleRapportmottakere(db: SystemDb, r: any) {
  const endretAv = r.data?.endret_av ? await en(db, "select epost from faktura.brukere where id = $1", [r.data.endret_av]) : null;
  const liste = (v: unknown) => (Array.isArray(v) && v.length ? v.join(", ") : "(ingen)");
  await varsleEiere(
    db,
    r.org_id,
    (navn) => `Rapportene fra ${navn} sendes til en ny adresse`,
    (navn) =>
      [
        `Rapportene fra ${navn} (f.eks. lønn og timer) sendes nå også til: ${liste(r.data?.nye)}.`,
        "",
        `Alle mottakere: ${liste(r.data?.alle)}`,
        `Endret av: ${endretAv?.epost ?? "ukjent"} ${new Date(r.opprettet).toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}`,
        "",
        "Var ikke dette deg eller en du kjenner til, logg inn og fjern adressen under Rapporter → Utsending med en gang, og bytt passord.",
      ].join("\n"),
    `rapportmottakere-${r.id}`,
  );
}

// Varsler alle eiere når kontonummeret endres – det vanligste svindelforsøket.
async function varsleKontonr(db: SystemDb, r: any) {
  const endretAv = r.data?.endret_av ? await en(db, "select epost from faktura.brukere where id = $1", [r.data.endret_av]) : null;
  await varsleEiere(
    db,
    r.org_id,
    (navn) => `Kontonummeret for ${navn} er endret`,
    (navn) =>
      [
        `Kontonummeret for ${navn} ble endret ${new Date(r.opprettet).toLocaleString("nb-NO", { timeZone: "Europe/Oslo" })}.`,
        "",
        `Fra: ${r.data?.fra ?? "(ingen)"}`,
        `Til: ${r.data?.til ?? "(ingen)"}`,
        `Endret av: ${endretAv?.epost ?? "ukjent"}`,
        "",
        "Var ikke dette deg eller en du kjenner til, logg inn og endre kontonummeret tilbake med en gang, og bytt passord.",
      ].join("\n"),
    `kontonr-${r.id}`,
  );
}

export function lagWorker() {
  const app = new Hono();
  app.onError(feilhandterer);

  // Adressen til workeren selv, for oppgavene den legger i kø (tjenester.ts): fra forespørslene fra
  // Cloud Scheduler (/jobber), Cloud Tasks (/oppgaver) og Pub/Sub (/hendelser), som alle kaller den
  // på adressen i Terraform. Cloud Run tar bare imot https.
  app.use("*", async (c, next) => {
    const vert = c.req.header("host");
    if (vert && /^\/(jobber|oppgaver|hendelser)\//.test(c.req.path)) settWorkerAdresse(`https://${vert}`);
    await next();
  });

  app.get("/helse", (c) => c.json({ ok: true }));

  app.post("/oppgaver/send-faktura", async (c) => {
    const o = z.object({ faktura_id: z.string().uuid(), send_epost: z.boolean(), ehf: z.boolean().optional(), oppgave_id: z.string() }).parse(await c.req.json());
    await sendFaktura(o);
    return c.json({ ok: true });
  });

  app.post("/oppgaver/sjekk-ehf", async (c) => {
    const o = z.object({ sending_id: z.string().uuid(), oppgave_id: z.string() }).parse(await c.req.json());
    await sjekkEhfLevering(o);
    return c.json({ ok: true });
  });

  app.post("/oppgaver/disk-synk", async (c) => {
    const o = z.object({ bruker_id: z.string().uuid(), org_id: z.string().uuid() }).parse(await c.req.json());
    await synkOrganisasjon(o.bruker_id, o.org_id, sikrePdf, pdfFilnavn);
    return c.json({ ok: true });
  });

  app.post("/oppgaver/disk-slett", async (c) => {
    const o = z.object({ org_id: z.string().uuid(), faktura_ider: z.array(z.string().uuid()) }).parse(await c.req.json());
    await slettFraDisk(o.org_id, o.faktura_ider, pdfFilnavn);
    return c.json({ ok: true });
  });

  // Mottakerne må være med (bruker_ider, eposter): uten dem gikk et varsel til én ansatt (lønnsslippen,
  // vakten, beskjeden) til eierne og administratorene i organisasjonen i stedet.
  app.post("/oppgaver/varsel", async (c) => {
    const o = z
      .object({
        varsel: z.object({
          hendelse: z.string(),
          org_id: z.string().uuid().optional(),
          bruker_id: z.string().uuid().optional(),
          bruker_ider: z.array(z.string().uuid()).max(10_000).optional(),
          eposter: z.array(z.string().max(320)).max(100).optional(),
          unntatt: z.string().uuid().optional(),
          tittel: z.string(),
          tekst: z.string(),
          url: z.string(),
          tag: z.string().optional(),
        }),
      })
      .parse(await c.req.json());
    return c.json(await sendVarsel(o.varsel as any));
  });

  app.post("/oppgaver/send-purring", async (c) => {
    const o = z.object({ purring_id: z.string().uuid(), oppgave_id: z.string() }).parse(await c.req.json());
    await sendPurring(o);
    return c.json({ ok: true });
  });

  app.post("/oppgaver/epost", async (c) => {
    const o = z
      .object({ til: z.array(z.string().email()).min(1), emne: z.string(), tekst: z.string(), fra_navn: z.string().optional(), svar_til: z.string().optional(), oppgave_id: z.string() })
      .parse(await c.req.json());
    await sendEpost(o);
    return c.json({ ok: true });
  });

  // Lenken som bekrefter e-postadressen til en ny konto (koden er laget av API-et).
  app.post("/oppgaver/epostbekreftelse", async (c) => {
    const o = z.object({ bekreftelse_id: z.string().uuid(), kode: z.string().min(1).max(2000), oppgave_id: z.string() }).parse(await c.req.json());
    await sendEpostbekreftelse(o);
    return c.json({ ok: true });
  });

  // Invitasjonen på e-post (lenken er laget av API-et).
  app.post("/oppgaver/invitasjon-epost", async (c) => {
    const o = z.object({ epost_id: z.string().uuid(), token: z.string().regex(/^[0-9a-f]{64}$/), oppgave_id: z.string() }).parse(await c.req.json());
    await sendInvitasjonsepost(o);
    return c.json({ ok: true });
  });

  // Bank (Enable Banking): BankID-adresse ved fornyelse, fullføring av koblingen, henting
  // av innbetalinger og frakobling.
  const bankOppgave = z.object({ org_id: z.string().uuid(), oppgave_id: z.string() });
  app.post("/oppgaver/bank-auth", async (c) => {
    const o = bankOppgave.extend({ kobling_id: z.string().uuid(), app_url: z.string().max(300).optional() }).parse(await c.req.json());
    await lagBankAdresse(o.org_id, o.kobling_id, o.app_url);
    return c.json({ ok: true });
  });
  const psuSkjema = z.object({ ip: z.string().max(100), agent: z.string().max(500) }).optional();
  app.post("/oppgaver/bank-okt", async (c) => {
    const o = bankOppgave.extend({ kobling_id: z.string().uuid(), kode: z.string().min(1).max(4000), psu: psuSkjema }).parse(await c.req.json());
    await fullforBankOkt(o.org_id, o.kobling_id, o.kode, o.psu);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/bank-hent", async (c) => {
    const o = bankOppgave
      .extend({ kobling_id: z.string().uuid().optional(), psu: psuSkjema, kilde: z.enum(["automatisk", "manuell", "apnet", "tilkoblet"]).optional() })
      .parse(await c.req.json());
    return c.json(await hentInnbetalinger(o.org_id, { koblingId: o.kobling_id, psu: o.psu, kilde: o.kilde }));
  });
  app.post("/oppgaver/bank-slett", async (c) => {
    const o = bankOppgave.extend({ okt_ider: z.array(z.string().max(500)).max(50), alt: z.boolean().optional() }).parse(await c.req.json());
    await slettBankOkter(o.org_id, o.okt_ider, o.alt);
    return c.json({ ok: true });
  });

  // Skattekort fra Skatteetaten: tilgangen i Altinn, hentingen, svar som ventet, og systemet i
  // Altinns systemregister (plattformadministratoren).
  const skattOppgave = z.object({ org_id: z.string().uuid(), oppgave_id: z.string() });
  app.post("/oppgaver/skattekort-tilgang", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    await lagTilgang(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/skattekort-status", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    await sjekkTilgang(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/skattekort-hent", async (c) => {
    const o = skattOppgave
      .extend({
        ansatt_ider: z.array(z.string().uuid()).max(5000).optional(),
        daglig: z.boolean().optional(),
        aar: z.number().int().min(2000).max(2100).optional(),
        kilde: z.enum(["godkjent", "manuell", "automatisk", "ansatt"]).optional(),
      })
      .parse(await c.req.json());
    return c.json(await hentSkattekort(o.org_id, { ansattIder: o.ansatt_ider, daglig: o.daglig, aar: o.aar, kilde: o.kilde }));
  });
  app.post("/oppgaver/skattekort-svar", async (c) => {
    const o = skattOppgave
      .extend({ referanse: z.string().regex(/^BR\d+$/), aar: z.number().int().min(2000).max(2100), forsok: z.number().int().min(1).max(100) })
      .parse(await c.req.json());
    await hentSkattekortSvar(o.org_id, o.referanse, o.aar, o.forsok);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/altinn-system", async (c) => c.json(await registrerAltinnSystem()));
  // Flere tilgangspakker for systembrukeren i Altinn (endringsforespørselen).
  app.post("/oppgaver/altinn-endring", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    await endreTilgang(o.org_id);
    return c.json({ ok: true });
  });

  // A-meldingen: fila eller innsendingen til Skatteetaten, og tilbakemeldingen.
  app.post("/oppgaver/amelding-lag", async (c) => {
    const o = skattOppgave.extend({ amelding_id: z.string().uuid() }).parse(await c.req.json());
    await lagAmelding(o.org_id, o.amelding_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/amelding-status", async (c) => {
    const o = skattOppgave.extend({ amelding_id: z.string().uuid(), forsok: z.number().int().min(1).max(100).optional() }).parse(await c.req.json());
    await sjekkAmelding(o.org_id, o.amelding_id, o.forsok);
    return c.json({ ok: true });
  });

  // NAV: sykmeldingene og forespørslene om inntektsmelding, og inntektsmeldingen som sendes.
  app.post("/oppgaver/nav-hent", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    await hentFraNav(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/nav-inntektsmelding", async (c) => {
    const o = skattOppgave.extend({ inntektsmelding_id: z.string().uuid() }).parse(await c.req.json());
    await sendInntektsmelding(o.org_id, o.inntektsmelding_id);
    return c.json({ ok: true });
  });

  // Skatteetaten: kravene og betalingene, og fristene.
  app.post("/oppgaver/skatteetaten-hent", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    return c.json((await hentKravOgFrister(o.org_id)) ?? { ok: true });
  });
  // Skatteetaten: trekkpåleggene.
  app.post("/oppgaver/trekkpaalegg-hent", async (c) => {
    const o = skattOppgave.parse(await c.req.json());
    return c.json((await hentTrekkpaalegg(o.org_id)) ?? { ok: true });
  });

  // Årsregnskapet i Altinn: sendingen til signering, statusen og tilbaketrekkingen.
  const aarsregnskapOppgave = skattOppgave.extend({ aarsregnskap_id: z.string().uuid() });
  app.post("/oppgaver/aarsregnskap-send", async (c) => {
    const o = aarsregnskapOppgave.parse(await c.req.json());
    await sendAarsregnskap(o.org_id, o.aarsregnskap_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/aarsregnskap-status", async (c) => {
    const o = aarsregnskapOppgave.parse(await c.req.json());
    await sjekkAarsregnskap(o.org_id, o.aarsregnskap_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/aarsregnskap-tilbake", async (c) => {
    const o = aarsregnskapOppgave.parse(await c.req.json());
    await trekkTilbakeAarsregnskap(o.org_id, o.aarsregnskap_id);
    return c.json({ ok: true });
  });

  // Mva-meldingen til Skatteetaten: sendingen etter innloggingen i ID-porten, og tilbakemeldingen
  // (mvaInnsending.ts). Sendingen prøves ikke på nytt (koden kan bare brukes én gang); den tas av
  // én worker, så en ny levering av oppgaven gjør ingenting.
  const mvaOppgave = skattOppgave.extend({ innsending_id: z.string().uuid() });
  app.post("/oppgaver/mva-send", async (c) => {
    const o = mvaOppgave.extend({ kode: z.string().min(1).max(2000) }).parse(await c.req.json());
    await sendMvaMelding(o.org_id, o.innsending_id, o.kode);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/mva-tilbakemelding", async (c) => {
    const o = mvaOppgave.extend({ forsok: z.number().int().min(0).max(100) }).parse(await c.req.json());
    await hentMvaTilbakemelding(o.org_id, o.innsending_id, o.forsok);
    return c.json({ ok: true });
  });

  // Ansatte fra a-ordningen: avstemmingsrapporten bestilles og hentes (aordning.ts).
  app.post("/oppgaver/aordning-hent", async (c) => {
    const o = skattOppgave
      .extend({
        bestilling: z.string().url().max(500).optional(),
        forsok: z.number().int().min(0).max(100).optional(),
        maaned: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      })
      .parse(await c.req.json());
    return c.json((await hentFraAordningen(o.org_id, o.bestilling, o.forsok, o.maaned)) ?? { ok: true });
  });

  // Publisering til produksjon (publisering.ts): ny status fra GitHub, publiseringen og neste steg.
  // Feilene lagres på publiseringen (og vises på Drift-siden), så Cloud Tasks prøver ikke på nytt.
  app.post("/oppgaver/publisering-status", async (c) => {
    await oppdaterPubliseringsstatus();
    return c.json({ ok: true });
  });
  app.post("/oppgaver/publisering-publiser", async (c) => {
    const kjoring = z.number().int().positive().nullable();
    const o = z.object({ id: z.string().uuid(), utrulling: kjoring, infrastruktur: kjoring, oppgave_id: z.string() }).parse(await c.req.json());
    await startPublisering(o);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/publisering-fortsett", async (c) => {
    const o = z.object({ id: z.string().uuid(), forsok: z.number().int().min(0).max(1000), oppgave_id: z.string() }).parse(await c.req.json());
    await fortsettPublisering(o);
    return c.json({ ok: true });
  });

  // Innboksen for plattformen (innboks.ts): varselet, og innholdet og vedleggene fra Resend. Feil
  // som ikke går over (nøkkelen, e-posten finnes ikke), lagres på e-posten; de andre prøves igjen.
  app.post("/oppgaver/innboks-hent", async (c) => {
    const o = z.object({ id: z.string().uuid(), varsle: z.array(z.string().max(320)).max(100).optional(), oppgave_id: z.string() }).parse(await c.req.json());
    await hentInnboksEpost(o);
    return c.json({ ok: true });
  });

  // Mottak av EHF: se etter nye dokumenter hos Recommand, og mottaket slått på eller av.
  app.post("/oppgaver/ehf-mottak-hent", async (c) => {
    const o = z.object({ org_id: z.string().uuid() }).parse(await c.req.json());
    return c.json(await hentEhfMottak(o.org_id));
  });
  app.post("/oppgaver/ehf-mottak-endre", async (c) => {
    const o = z.object({ org_id: z.string().uuid() }).parse(await c.req.json());
    await endreEhfMottak(o.org_id);
    return c.json({ ok: true });
  });

  // Den felles EHF-kontoen: innmeldingen, ID-sjekken og utmeldingen av mottaket.
  app.post("/oppgaver/ehf-felles-registrer", async (c) => {
    const o = z.object({ org_id: z.string().uuid() }).parse(await c.req.json());
    await registrerEhfFelles(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/ehf-felles-sjekk", async (c) => {
    const o = z.object({ org_id: z.string().uuid() }).parse(await c.req.json());
    await sjekkEhfFelles(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/ehf-felles-id-sjekk", async (c) => {
    const o = z.object({ org_id: z.string().uuid() }).parse(await c.req.json());
    await nyIdSjekkEhfFelles(o.org_id);
    return c.json({ ok: true });
  });
  app.post("/oppgaver/ehf-felles-forlat", async (c) => {
    const o = z.object({ org_id: z.string().uuid(), selskap_id: z.string().min(1).max(200) }).parse(await c.req.json());
    await forlatEhfFelles(o);
    return c.json({ ok: true });
  });

  // Rapportmodulen: rapporter på e-post til regnskapsføreren.
  app.post("/oppgaver/rapport-send", async (c) => {
    const o = z
      .object({
        org_id: z.string().uuid(),
        rapporter: z.array(z.object({ id: z.string().max(60), valg: valgSkjema })).min(1).max(20),
        til: z.array(z.string().email()).min(1).max(10),
        melding: z.string().max(2000).nullish(),
        bruker_id: z.string().uuid().nullish(),
        automatisk: z.enum(["lonn", "maaned"]).nullish(),
        oppgave_id: z.string(),
      })
      .parse(await c.req.json());
    await sendRapporter(o);
    return c.json({ ok: true });
  });

  // Hver morgen: gjentakende fakturaer, lønns- og stillingsendringer som gjelder fra i dag, og
  // lønnen (kjøringen for måneden, utkastene og påminnelsen før lønnsdagen, lonnAutomatikk.ts).
  app.post("/jobber/gjenta", async (c) => {
    const r = await gjenta();
    await aktiverLonnsendringer().catch((e) => logg("ERROR", "Lønnsendringene ble ikke tatt i bruk", { feil: (e as Error).message }));
    await lonnHverMorgen().catch((e) => logg("ERROR", "Lønnen hver morgen feilet", { feil: (e as Error).message }));
    return c.json(r);
  });
  // Hvert minutt: utboksen og påminnelsene. Samme hjerteslag henter fra banken på de faste
  // hentetidene (planleggingen tar hver hentetid én gang per bank), sjekker nye kunder for
  // EHF (litt om gangen), ser etter innkommende EHF hvert tiende minutt for organisasjonene som tar
  // imot (ehfMottak.ts), sender bursdagsvarslene (fra kl. 08, én gang per bursdag) og sjekker
  // forespørslene om tilgang til skattekort som venter på godkjenning i Altinn, og
  // a-meldingene som venter på tilbakemelding. Krav og frister fra Skatteetaten hentes når tilgangen
  // er godkjent og hver mandag fra kl. 06 (skatteetatenKrav.ts), trekkpåleggene når tilgangen er
  // godkjent, den 1., 10. og 20. i måneden og tre dager før lønnsdagen (trekkpaalegg.ts), og
  // årsregnskapene som venter på signering i Altinn, sjekkes (aarsregnskapInnsending.ts).
  // Mva-innsendinger der innloggingen i ID-porten ikke ble fullført, avbrytes (mvaInnsending.ts).
  // Lønnsutkastene der noe er endret, regnes ut på nytt,
  // fakturaene og innbetalingene som ikke er bokført, bokføres (salgBokforing.ts), og bankpostene
  // avstemmes (bankAvstemming.ts). Fra kl. 08 den 1. går månedsavslutningen (maanedsavslutning.ts), og
  // når den er ferdig for alle, månedsrapportene til regnskapsførerne som har bedt om dem.
  app.post("/jobber/utboks", async (c) => {
    const r = await publiserUtboks();
    await sendPaaminnelser().catch((e) => logg("ERROR", "Påminnelser feilet", { feil: (e as Error).message }));
    await sendBursdager().catch((e) => logg("ERROR", "Bursdagsvarsler feilet", { feil: (e as Error).message }));
    await planleggBankhenting().catch((e) => logg("ERROR", "Planlegging av bankhenting feilet", { feil: (e as Error).message }));
    await oppdaterEhf(10, { nye: true }).catch((e) => logg("ERROR", "EHF-oppslag for nye kunder feilet", { feil: (e as Error).message }));
    await planleggEhfMottak().catch((e) => logg("ERROR", "Planlegging av EHF-mottaket feilet", { feil: (e as Error).message }));
    await planleggEhfFelles().catch((e) => logg("ERROR", "Sjekken av ID-sjekkene på den felles EHF-kontoen feilet", { feil: (e as Error).message }));
    await planleggTilgangssjekk().catch((e) => logg("ERROR", "Sjekk av tilgangene i Altinn feilet", { feil: (e as Error).message }));
    await planleggAmeldingssjekk().catch((e) => logg("ERROR", "Sjekk av a-meldingene feilet", { feil: (e as Error).message }));
    await planleggNavHenting().catch((e) => logg("ERROR", "Planlegging av hentingen fra NAV feilet", { feil: (e as Error).message }));
    await planleggKravOgFrister().catch((e) => logg("ERROR", "Planlegging av krav og frister fra Skatteetaten feilet", { feil: (e as Error).message }));
    await planleggTrekkpaalegg().catch((e) => logg("ERROR", "Planlegging av trekkpåleggene fra Skatteetaten feilet", { feil: (e as Error).message }));
    await planleggAarsregnskapssjekk().catch((e) => logg("ERROR", "Sjekk av årsregnskapene i Altinn feilet", { feil: (e as Error).message }));
    await ryddMvaInnsendinger().catch((e) => logg("ERROR", "Oppryddingen i mva-innsendingene feilet", { feil: (e as Error).message }));
    await oppdaterLonnsutkast().catch((e) => logg("ERROR", "Omregningen av lønnsutkastene feilet", { feil: (e as Error).message }));
    await bokforSalgForAlle().catch((e) => logg("ERROR", "Bokføringen av fakturaene og innbetalingene feilet", { feil: (e as Error).message }));
    await avstemBankForAlle().catch((e) => logg("ERROR", "Avstemmingen av banken feilet", { feil: (e as Error).message }));
    const m = await avsluttMaanederForAlle().catch((e) => (logg("ERROR", "Månedsavslutningene feilet", { feil: (e as Error).message }), null));
    if (m?.ferdig) await planleggMaanedsrapporter().catch((e) => logg("ERROR", "Planlegging av månedsrapporter feilet", { feil: (e as Error).message }));
    return c.json(r);
  });
  app.post("/jobber/bank", async (c) => c.json({ planlagt: await planleggBankhenting() }));

  // Google Disk: kopi av PDF når en faktura eller kreditnota er utstedt. Feil gir 500, så Pub/Sub prøver igjen.
  app.post("/hendelser/google-disk", async (c) => {
    const kropp: any = await c.req.json().catch(() => ({}));
    const hendelse = kropp?.message?.attributes?.hendelse;
    if (hendelse === "faktura.utstedt" || hendelse === "kreditnota.utstedt") {
      const data = JSON.parse(Buffer.from(kropp.message.data ?? "", "base64").toString() || "{}");
      if (data.faktura_id) await kopierTilDisk(data.faktura_id, sikrePdf, pdfFilnavn);
    }
    return c.body(null, 204);
  });

  // Push-varsler for hendelser fra utboksen (betalt, e-post som ikke kom fram).
  app.post("/hendelser/varsler", async (c) => {
    const kropp: any = await c.req.json().catch(() => ({}));
    const m = kropp?.message;
    const data = JSON.parse(Buffer.from(m?.data ?? "", "base64").toString() || "{}");
    await varsleOmHendelse(m?.attributes?.hendelse, m?.attributes?.org_id, m?.attributes?.utboks_id, data);
    return c.body(null, 204);
  });

  // Øvrige integrasjoner kvitteres foreløpig; adapterne kommer i senere faser.
  app.post("/hendelser/:integrasjon", async (c) => {
    const kropp: any = await c.req.json().catch(() => ({}));
    logg("INFO", "Hendelse mottatt", { integrasjon: c.req.param("integrasjon"), hendelse: kropp?.message?.attributes?.hendelse });
    return c.body(null, 204);
  });

  return app;
}
