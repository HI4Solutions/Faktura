// Den felles EHF-kontoen: MedInnova AS' konto hos Recommand (0151_ehf_felles.sql, docs/ehf.md).
// Organisasjonene som velger den, slipper å lage en egen konto. Hver organisasjon blir et eget
// selskap på kontoen med sitt eget org.nr., og en som kan signere for organisasjonen (daglig leder,
// styreleder, prokurist eller en annen med signatur etter Enhetsregisteret) tar ID-sjekken hos
// Recommand én gang, som Peppol-reglene krever. Deretter sender og tar workeren imot EHF for
// organisasjonen med plattformens nøkkel, akkurat som med en egen konto (ehfSending.ts, ehfMottak.ts).
//
// Statusen står i koblingen (faktura.integrasjoner, konfig.felles_status): registrerer (workeren
// melder organisasjonen inn), id_sjekk (lenken er klar, og vi venter på ID-sjekken), klar eller feil
// (konfig.felles_feil). Bare workeren kan lese nøkkelen, så alt som snakker med Recommand, skjer her.
import { alle, en, somSystem, type Db } from "./db.js";
import { dekrypter } from "./kryptering.js";
import { finnSelskap, hentSelskap, lagSelskap, nyIdSjekk, RecommandFeil, settMottak, type RecommandNokkel, type RecommandSelskap } from "./recommand.js";
import { leggIKo } from "./tjenester.js";

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));

// Plattformens nøkkel til den felles kontoen. null: ikke lagt inn (Plattform → EHF).
export async function fellesNokkel(db: Db): Promise<RecommandNokkel | null> {
  const r = await en<{ nokkel_id: string | null; nokkel_kryptert: Buffer | null }>(db, "select * from faktura.ehf_felles_for_worker()");
  if (!r?.nokkel_id || !r.nokkel_kryptert) return null;
  return { nokkelId: r.nokkel_id, hemmelighet: await dekrypter(r.nokkel_kryptert) };
}

// Bare koblinger som fortsatt bruker den felles kontoen, endres: har organisasjonen byttet til en
// egen konto eller koblet fra i mellomtiden, står det.
// En ny status tar bort merket for at plattformens nøkkel ble avvist (konfig.felles_feil_nokkel):
// bare de med merket meldes inn på nytt når nøkkelen byttes (sett_ehf_felles_nokkel).
const sett = (orgId: string, felt: Record<string, unknown>) =>
  somSystem((db) =>
    db.query("update faktura.integrasjoner set konfig = konfig || $2::jsonb where org_id = $1 and type = 'peppol' and konfig ->> 'konto' = 'felles'", [
      orgId,
      JSON.stringify("felles_status" in felt ? { felles_feil_nokkel: null, ...felt } : felt),
    ]),
  );

type Kobling = { konfig: any; nokkel: RecommandNokkel | null };
const hentKobling = (orgId: string) =>
  somSystem(async (db): Promise<Kobling | null> => {
    const k = await en(db, "select konfig from faktura.integrasjoner where org_id = $1 and type = 'peppol' and status = 'aktiv' and konfig ->> 'konto' = 'felles'", [orgId]);
    return k ? { konfig: k.konfig, nokkel: await fellesNokkel(db) } : null;
  });

export const UTILGJENGELIG = "Den felles EHF-kontoen er ikke tilgjengelig akkurat nå. Vi er varslet og ser på det.";

// Recommand godtok ikke plattformens nøkkel (401/403): det gjelder alle organisasjonene på den
// felles kontoen, så feilen lagres på kontoen (Plattform → EHF) og logges som ERROR (driftsvarsel).
export async function fellesNokkelAvvist(f: RecommandFeil, data: Record<string, unknown>) {
  await somSystem((db) => db.query("select faktura.ehf_felles_feil($1)", [`Recommand godtok ikke nøkkelen (${f.status}): ${f.message}`]));
  logg("ERROR", "Recommand godtok ikke nøkkelen til den felles EHF-kontoen", { ...data, status: f.status });
}

// Feil fra Recommand: de som kan gå over (ikke svar, 5xx), kastes, så oppgaven prøves igjen. Godtar
// ikke Recommand plattformens nøkkel, gjelder det alle, og plattformadministratoren ser det under
// Plattform → EHF. Ellers vises meldingen fra Recommand under Innstillinger → EHF.
async function feilet(orgId: string, e: unknown, hva: string) {
  const f = e instanceof RecommandFeil ? e : new RecommandFeil((e as Error).message, 500);
  if (f.status === 0 || f.status >= 500) throw e;
  if (f.status === 401 || f.status === 403) {
    await fellesNokkelAvvist(f, { org_id: orgId, hva });
    await sett(orgId, { felles_status: "feil", felles_feil: UTILGJENGELIG, felles_feil_nokkel: true });
    return;
  }
  logg("WARNING", `Den felles EHF-kontoen: ${hva} gikk ikke`, { org_id: orgId, status: f.status, feil: f.message });
  await sett(orgId, { felles_status: "feil", felles_feil: `Recommand: ${f.message}` });
}

// Organisasjonen slik Recommand trenger den. MVA-nummeret er org.nr. med NO foran og MVA bak.
async function selskapFor(orgId: string, mottak: boolean) {
  const o = (await somSystem((db) =>
    en(db, "select navn, orgnr, mva_registrert, adresse, postnr, poststed, land, epost, telefon from faktura.organisasjoner where id = $1", [orgId]),
  ))!;
  return {
    name: o.navn,
    address: o.adresse ?? "",
    postalCode: o.postnr ?? "",
    city: o.poststed ?? "",
    country: String(o.land || "NO").toUpperCase(),
    enterpriseNumberScheme: "0192" as const,
    enterpriseNumber: o.orgnr,
    vatNumber: o.mva_registrert ? `NO${o.orgnr}MVA` : null,
    email: o.epost ?? null,
    phone: o.telefon ?? null,
    isSmpRecipient: mottak,
  };
}

// Meld organisasjonen inn på den felles kontoen: finn selskapet med org.nr.-et der eller lag det, og
// hent lenken til ID-sjekken. Kjøres oppgaven på nytt (eller organisasjonen kommer tilbake), brukes
// selskapet som finnes.
export async function registrerEhfFelles(orgId: string) {
  const k = await hentKobling(orgId);
  if (!k) return;
  if (!k.nokkel) return void (await sett(orgId, { felles_status: "feil", felles_feil: "Den felles EHF-kontoen er ikke satt opp ennå." }));
  const orgnr: string = k.konfig.orgnr;
  const mottak = k.konfig.mottak === true;
  let selskap: RecommandSelskap;
  let idSjekk: string | null = null;
  try {
    const finnes = await finnSelskap(k.nokkel, orgnr);
    if (finnes) {
      selskap = finnes.isSmpRecipient === mottak ? finnes : await settMottak(k.nokkel, finnes.id, mottak);
      if (!selskap.isVerified) idSjekk = await nyIdSjekk(k.nokkel, selskap.id);
    } else {
      ({ selskap, idSjekk } = await lagSelskap(k.nokkel, await selskapFor(orgId, mottak)));
      logg("INFO", "Organisasjonen er meldt inn på den felles EHF-kontoen", { org_id: orgId, selskap_id: selskap.id });
    }
  } catch (e) {
    return feilet(orgId, e, "innmeldingen");
  }
  await sett(orgId, {
    selskap_id: selskap.id,
    selskap_navn: selskap.name,
    verifisert: selskap.isVerified,
    tar_imot: selskap.isSmpRecipient,
    felles_status: selskap.isVerified ? "klar" : "id_sjekk",
    id_sjekk_url: selskap.isVerified ? null : idSjekk,
    felles_feil: null,
    felles_sjekket: null,
    mottak_status: "aktiv",
    mottak_feil: null,
  });
  // Er mottak slått på eller av mens organisasjonen ble meldt inn, meldes det inn eller ut nå.
  const naa = await hentKobling(orgId);
  if (naa && (naa.konfig.mottak === true) !== mottak) {
    await sett(orgId, { mottak_status: "venter" });
    await leggIKo({ type: "ehf-mottak-endre", org_id: orgId });
  } else if (selskap.isVerified && mottak) await leggIKo({ type: "ehf-mottak-hent", org_id: orgId });
}

// Er ID-sjekken godkjent? Workeren ser etter hvert tiende minutt mens den venter (planleggEhfFelles),
// og hvert minutt mens Innstillinger → EHF er åpen.
export async function sjekkEhfFelles(orgId: string) {
  const k = await hentKobling(orgId);
  if (!k?.nokkel || !k.konfig.selskap_id) return;
  let s: RecommandSelskap;
  try {
    s = await hentSelskap(k.nokkel, k.konfig.selskap_id);
  } catch (e) {
    if (e instanceof RecommandFeil && e.status === 404) {
      logg("WARNING", "Selskapet finnes ikke lenger på den felles EHF-kontoen", { org_id: orgId, selskap_id: k.konfig.selskap_id });
      return void (await sett(orgId, { felles_status: "feil", felles_feil: "Selskapet finnes ikke lenger hos Recommand. Meld organisasjonen inn på nytt." }));
    }
    return feilet(orgId, e, "sjekken av ID-sjekken");
  }
  const klar = s.isVerified && k.konfig.felles_status !== "klar";
  await sett(orgId, {
    selskap_navn: s.name,
    verifisert: s.isVerified,
    tar_imot: s.isSmpRecipient,
    ...(s.isVerified ? { felles_status: "klar", id_sjekk_url: null, felles_feil: null } : {}),
  });
  if (klar) {
    logg("INFO", "ID-sjekken er godkjent: EHF er klart på den felles kontoen", { org_id: orgId });
    if (k.konfig.mottak === true) await leggIKo({ type: "ehf-mottak-hent", org_id: orgId });
  }
}

// En ny lenke til ID-sjekken, når den forrige er brukt eller har gått ut.
export async function nyIdSjekkEhfFelles(orgId: string) {
  const k = await hentKobling(orgId);
  if (!k?.konfig.selskap_id) return registrerEhfFelles(orgId);
  if (!k.nokkel) return void (await sett(orgId, { felles_status: "feil", felles_feil: "Den felles EHF-kontoen er ikke satt opp ennå." }));
  try {
    const s = await hentSelskap(k.nokkel, k.konfig.selskap_id);
    if (s.isVerified) return void (await sett(orgId, { verifisert: true, felles_status: "klar", id_sjekk_url: null, felles_feil: null }));
    const lenke = await nyIdSjekk(k.nokkel, s.id);
    await sett(orgId, { felles_status: "id_sjekk", id_sjekk_url: lenke, felles_feil: null });
  } catch (e) {
    return feilet(orgId, e, "den nye lenken til ID-sjekken");
  }
}

// Organisasjonen har gått over til en egen konto eller koblet fra: selskapet meldes ut av mottaket
// på den felles kontoen, så EHF til org.nr.-et ikke kommer dit. Selskapet og historikken står, så det
// kan brukes igjen hvis organisasjonen kommer tilbake.
export async function forlatEhfFelles(o: { org_id: string; selskap_id: string }) {
  const d = await somSystem(async (db) => ({
    // Kommet tilbake i mellomtiden: da står mottaket slik organisasjonen har valgt.
    igjen: await en(db, "select 1 from faktura.integrasjoner where type = 'peppol' and konfig ->> 'konto' = 'felles' and konfig ->> 'selskap_id' = $1", [o.selskap_id]),
    nokkel: await fellesNokkel(db),
  }));
  if (d.igjen || !d.nokkel) return;
  try {
    await settMottak(d.nokkel, o.selskap_id, false);
    logg("INFO", "Meldt ut av mottaket på den felles EHF-kontoen", { org_id: o.org_id, selskap_id: o.selskap_id });
  } catch (e) {
    const f = e instanceof RecommandFeil ? e : new RecommandFeil((e as Error).message, 500);
    if (f.status === 0 || f.status >= 500) throw e;
    if (f.status !== 404) logg("WARNING", "Kunne ikke melde selskapet ut av mottaket på den felles EHF-kontoen", { org_id: o.org_id, status: f.status, feil: f.message });
  }
}

// Minuttjobben: organisasjonene som venter på ID-sjekken.
export async function planleggEhfFelles(naa = new Date()): Promise<number> {
  const orgs = await somSystem((db) => alle<{ org_id: string }>(db, "select faktura.planlegg_ehf_felles($1) as org_id", [naa.toISOString()]));
  for (const o of orgs) await leggIKo({ type: "ehf-felles-sjekk", org_id: o.org_id });
  return orgs.length;
}

// En EHF sendt eller tatt imot gjennom den felles kontoen (telles mot kvoten). Feiler tellingen,
// logges det: fakturaen er sendt eller tatt imot uansett.
export async function tellEhfFelles(orgId: string, dokumentId: string, retning: "ut" | "inn") {
  await somSystem((db) => db.query("select faktura.registrer_ehf_felles_bruk($1, $2, $3)", [orgId, dokumentId, retning])).catch((e) =>
    logg("ERROR", "Kunne ikke telle EHF på den felles kontoen", { org_id: orgId, dokument_id: dokumentId, retning, feil: (e as Error).message }),
  );
}
