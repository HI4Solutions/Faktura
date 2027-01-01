// Kontogodkjenning (0043_kontogodkjenning.sql): en ny konto kommer ikke inn før
// plattformadministratoren har godkjent den. Når e-postadressen er bekreftet, navnet skrevet
// inn og modulene valgt (0044_moduler.sql), får administratorene e-post om forespørselen, med
// det brukeren registrerte seg som (person eller organisasjon, 0126_registrering.sql); de
// godkjenner (med modulene brukeren ba om, eller andre) eller avviser under Administrasjon →
// Venter, og brukeren får e-post om utfallet. Godkjennes en konto som er registrert som
// organisasjon, lages organisasjonen for brukeren med det nummeret, verifisert med en gang
// (0128_en_godkjenning.sql og 0129_organisasjon_ved_godkjenning.sql), så brukeren slipper å
// legge inn nummeret på nytt; administratoren kan velge det bort. Til da slipper API-et bare
// gjennom /meg (status, navn, moduler og lenken som bekrefter e-postadressen,
// epostbekreftelse.ts) og invitasjoner (en invitasjon fra en organisasjon godkjenner kontoen).
// Invitasjonen er godkjenningen (0146_invitasjon_godkjenner.sql): så lenge en invitasjon til
// adressen venter, får plattformadministratorene ingen e-post om kontoen, og den står ikke blant
// dem som venter. Den inviterte ser invitasjonene sine (GET /api/invitasjoner) og tar imot én,
// med lenken eller uten.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { adminVarselEposter, config } from "./config.js";
import { alle, en, hentPool, somBetrodd, somBruker, somSystem, type Db } from "./db.js";
import { ApiFeil } from "./feil.js";
import { adminBekreftEpost, adminSendBekreftelse } from "./epostbekreftelse.js";
import { orgnr as visOrgnr } from "./regler.js";
import { leggIKo } from "./tjenester.js";
import { slaOppEnhet } from "./verifisering.js";

// Modulene (Faktura, Personal, Lønn, Regnskap og de som kommer), for registreringen: åpent, og
// husket fem minutter. Med modulen hver bygger på (Lønn på Personal) og kjernen (funksjonen modulen
// slås av og på med). Modulene som ikke er lansert i denne installasjonen (config.skjulteModuler),
// er ikke med: de er skjult for alle, også for plattformadministratoren.
export type Modul = { kode: string; navn: string; beskrivelse: string; krever: string | null; kjerne: string };
export const erSkjult = (modul: string) => config.skjulteModuler.includes(modul);
let modulMinne: { tid: number; liste: Promise<Modul[]> } | undefined;
export async function hentModuler(): Promise<Modul[]> {
  if (!modulMinne || Date.now() - modulMinne.tid > 5 * 60_000) {
    const liste = somSystem((db) => alle<Modul>(db, "select kode, navn, beskrivelse, krever, kjerne from faktura.moduler order by rekkefolge"));
    modulMinne = { tid: Date.now(), liste };
    liste.catch(() => (modulMinne = undefined));
  }
  return (await modulMinne.liste).filter((m) => !erSkjult(m.kode));
}
export const modulKoder = z.array(z.string().regex(/^[a-z_]{2,30}$/, "Ukjent modul")).min(1, "Velg minst én modul").max(20);
// «Faktura og Bemanning»
export const opplisting = (navn: string[]) => (navn.length < 2 ? (navn[0] ?? "") : `${navn.slice(0, -1).join(", ")} og ${navn.at(-1)}`);

// En skjult modul finnes ikke for brukerne: den kan ikke velges ved registreringen eller gis når
// kontoen godkjennes.
export function avvisSkjulte(koder: string[]) {
  if (koder.some(erSkjult)) throw new ApiFeil(400, "Ukjent modul");
}

// Når API-et starter (main.ts): hvilke moduler som er skjult, til databasen
// (0130_skjulte_moduler.sql), så funksjonene i dem er av også for workeren og databasefunksjonene.
// Prøver på nytt noen ganger om databasen ikke svarer ennå; til det lykkes, gjelder det som sist ble
// skrevet.
export async function skrivSkjulteModuler(forsok = 5, pause = 2000): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await (await hentPool()).query("select faktura.sett_skjulte_moduler($1)", [config.skjulteModuler]);
      modulMinne = undefined;
      return;
    } catch (e) {
      if (i >= forsok) throw e;
      await new Promise((r) => setTimeout(r, pause * i));
    }
  }
}

// Navnene på modulene til en bruker, i modulenes rekkefølge, uten de skjulte (RLS: egne, eller
// betrodd).
const modulnavn = async (db: Db, bruker: string) =>
  (
    await alle<{ navn: string }>(
      db,
      `select m.navn from faktura.bruker_moduler b join faktura.moduler m on m.kode = b.modul
        where b.bruker_id = $1 and m.kode <> all ($2::text[]) order by m.rekkefolge`,
      [bruker, config.skjulteModuler],
    )
  ).map((m) => m.navn);

// Det en konto som venter, får bruke.
const APNE: [string, string][] = [
  ["GET", "/api/meg"],
  ["PATCH", "/api/meg"],
  ["POST", "/api/meg/bekreftelse"],
  // Invitasjonene til adressen, og å ta imot en: invitasjonen godkjenner kontoen.
  ["GET", "/api/invitasjoner"],
  ["POST", "/api/invitasjoner/aksepter"],
  // Også en konto som venter eller er avvist, kan slettes, og opplysningene om den lastes ned.
  ["DELETE", "/api/meg"],
  ["GET", "/api/meg/opplysninger"],
  // Passkeyen legges til rett etter registreringen (del 3, SikreKonto.tsx), før kontoen er godkjent.
  ["GET", "/api/passkeys"],
  ["POST", "/api/passkeys/registrering/start"],
  ["POST", "/api/passkeys/registrering/fullfor"],
];

export const krevGodkjentKonto: MiddlewareHandler = async (c, next) => {
  const b = c.get("bruker");
  if (c.req.path.startsWith("/api/offentlig/") || b.status === "godkjent" || APNE.some(([m, sti]) => m === c.req.method && sti === c.req.path)) return next();
  throw new ApiFeil(403, b.status === "avvist" ? "Kontoen er ikke godkjent" : "Kontoen venter på godkjenning fra Admin Konsoll");
};

// Det kontoen er registrert som (0126_registrering.sql), til plattformadministratorene: person, eller
// organisasjon med navnet i Enhetsregisteret og organisasjonsnummeret. null: ikke valgt (eldre
// kontoer og de inviterte).
export type Registrering = { registrert_som: "person" | "organisasjon" | null; oppgitt_orgnr: string | null; oppgitt_orgnavn: string | null };
export function registreringTekst(r: Registrering): string | null {
  if (r.registrert_som === "person") return "Registrert som person (uten organisasjonsnummer)";
  if (r.registrert_som !== "organisasjon" || !r.oppgitt_orgnr) return null;
  return r.oppgitt_orgnavn
    ? `Registrert som organisasjon: ${r.oppgitt_orgnavn}, org.nr. ${visOrgnr(r.oppgitt_orgnr)}`
    : `Registrert som organisasjon: org.nr. ${visOrgnr(r.oppgitt_orgnr)} (navnet kunne ikke slås opp i Enhetsregisteret)`;
}

// Når kontoen venter, e-postadressen er bekreftet, navnet skrevet inn og modulene valgt: e-post
// til plattformadministratorene (én gang), med det kontoen er registrert som og modulene brukeren
// ber om. Ikke mens en invitasjon til adressen venter (meld_konto): organisasjonen godkjenner den.
export async function meldNyKonto(c: Context) {
  const b = c.get("bruker");
  if (b.status !== "venter" || !b.epostBekreftet || !adminVarselEposter().length) return;
  const ny = await somBruker(b.id, async (db) => {
    if (!(await en<{ ny: boolean }>(db, "select faktura.meld_konto() as ny"))!.ny) return null;
    const meg = (await en<{ navn: string; epost: string } & Registrering>(
      db,
      "select navn, epost, registrert_som, oppgitt_orgnr, oppgitt_orgnavn from faktura.brukere where id = faktura.bruker_id()",
    ))!;
    return { ...meg, moduler: await modulnavn(db, b.id) };
  });
  if (!ny) return;
  const registrering = registreringTekst(ny);
  await leggIKo({
    type: "epost",
    til: adminVarselEposter(),
    emne: `Ny konto venter på godkjenning: ${ny.navn}${ny.registrert_som === "organisasjon" && ny.oppgitt_orgnavn ? ` (${ny.oppgitt_orgnavn})` : ""}`,
    tekst: [
      `${ny.navn} (${ny.epost}) har laget en konto i Admin Konsoll og bekreftet e-postadressen.`,
      ``,
      ...(registrering ? [registrering] : []),
      `Moduler: ${opplisting(ny.moduler)}`,
      ``,
      `Kontoen kommer ikke inn før den er godkjent. Godkjenn eller avvis den på ${config.appUrl}/admin`,
      ...(ny.registrert_som === "organisasjon" && ny.oppgitt_orgnr
        ? [``, `Godkjenner du kontoen, legges organisasjonen inn for brukeren, ferdig verifisert (det kan du velge bort).`]
        : []),
    ].join("\n"),
  }).catch((e) => console.warn("Kunne ikke varsle administratorer om ny konto", e));
}

// Organisasjonen som lages når kontoen godkjennes (0129_organisasjon_ved_godkjenning.sql): den
// (ny: laget nå), eller grunnen til at ingen ble laget.
type GodkjentOrg = {
  org_id: string | null;
  navn: string | null;
  orgnr: string | null;
  verifisering: string | null;
  ny: boolean;
  grunn: "ikke_godkjent" | "finnes" | "uten_navn" | null;
};

// Til plattformadministratoren, når organisasjonen ikke ble lagt inn, eller ble lagt inn uten
// adressen (Enhetsregisteret svarte ikke).
export function orgMerknad(org: GodkjentOrg | null, orgnr: string, o: { inaktiv: boolean; utenAdresse: boolean }): string | null {
  if (o.inaktiv) return "Organisasjonen ble ikke lagt inn: foretaket er konkurs, under avvikling eller slettet i Enhetsregisteret.";
  if (org?.org_id) return o.utenAdresse ? "Enhetsregisteret svarte ikke, så adressen mangler. Brukeren legger den inn under Innstillinger → Organisasjon." : null;
  if (org?.grunn === "finnes")
    return `${org.navn ?? "Organisasjonen"} (org.nr. ${visOrgnr(orgnr)}) er alt verifisert i Admin Konsoll og ble ikke lagt inn på nytt. Brukeren må inviteres av den organisasjonen.`;
  return "Organisasjonen ble ikke lagt inn, for navnet ble ikke funnet i Enhetsregisteret. Brukeren legger den inn selv, og den er verifisert når den blir laget.";
}

// Et løfte, men ikke lenger enn ms millisekunder.
function innen<T>(lofte: Promise<T>, ms: number): Promise<T> {
  let tid: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    lofte,
    new Promise<never>((_, nei) => {
      tid = setTimeout(() => nei(new Error("Svarte ikke i tide")), ms);
    }),
  ]).finally(() => clearTimeout(tid));
}

// --- Administrasjon (montert under /api/admin, som krever plattformadmin) -------------------

export function kontoAdminRuter() {
  const r = new Hono();
  const id = (c: Context) => z.string().uuid().parse(c.req.param("id"));

  // Kontoene som venter på godkjenning.
  r.get("/kontoer", async (c) => c.json(await somBetrodd(c.get("bruker").id, (db) => alle(db, "select * from faktura.admin_kontoer_venter()"))));

  // Godkjenn eller avvis en konto, eventuelt med andre moduler enn brukeren ba om. En konto som er
  // registrert som organisasjon, godkjennes med organisasjonen (verifiser_org, standard): den lages
  // for brukeren med nummeret, navnet og adressen fra Enhetsregisteret, verifisert
  // (0129_organisasjon_ved_godkjenning.sql), så brukeren slipper å legge den inn selv. Brukeren
  // får e-post om utfallet.
  r.post("/brukere/:id/godkjenning", async (c) => {
    const k = z
      .object({ godkjent: z.boolean(), grunn: z.string().trim().max(500).optional(), moduler: modulKoder.optional(), verifiser_org: z.boolean().optional() })
      .parse(await c.req.json().catch(() => ({})));
    if (k.moduler) avvisSkjulte(k.moduler);
    const medOrg = k.godkjent && (k.verifiser_org ?? true);
    // Enhetsregisteret før transaksjonen (et nettverkskall skal ikke holde den åpen), og bare noen
    // sekunder: svarer det ikke, lages organisasjonen med navnet fra registreringen.
    const venter = medOrg
      ? await somBetrodd(c.get("bruker").id, (db) =>
          en<Registrering>(db, "select registrert_som, oppgitt_orgnr, oppgitt_orgnavn from faktura.admin_kontoer_venter() where id = $1", [id(c)]),
        )
      : null;
    const enhet =
      venter?.registrert_som === "organisasjon" && venter.oppgitt_orgnr ? await innen(slaOppEnhet(venter.oppgitt_orgnr), 8000).catch(() => null) : null;
    // Et foretak som er konkurs, under avvikling eller slettet, godkjennes ikke med kontoen, slik den
    // vanlige verifiseringen heller ikke godtar det (verifisering.ts).
    const inaktiv = !!enhet && (enhet.konkurs || enhet.slettet || enhet.under_avvikling);
    const b = (await somBetrodd(c.get("bruker").id, async (db) => {
      const b = (await en<{
        id: string;
        epost: string;
        navn: string | null;
        status: string;
        avvist_grunn: string | null;
        godkjent_orgnr: string | null;
        oppgitt_orgnavn: string | null;
      }>(db, "select id, epost, navn, status, avvist_grunn, godkjent_orgnr, oppgitt_orgnavn from faktura.behandle_konto($1, $2, $3, $4, $5)", [
        id(c),
        k.godkjent,
        k.grunn ?? null,
        k.moduler ?? null,
        (k.verifiser_org ?? true) && !inaktiv,
      ]))!;
      // Organisasjonen kontoen er godkjent med, lages for brukeren.
      const org = b.godkjent_orgnr
        ? ((await en<GodkjentOrg>(db, "select * from faktura.opprett_godkjent_organisasjon($1, $2)", [b.id, enhet ? JSON.stringify(enhet) : null])) ?? null)
        : null;
      return { ...b, org, moduler: await modulnavn(db, b.id) };
    }))!;
    const laget = b.org?.org_id ? { id: b.org.org_id, navn: b.org.navn!, orgnr: b.org.orgnr! } : null;
    const orgnr = b.godkjent_orgnr ?? (inaktiv ? venter?.oppgitt_orgnr : null);
    const merknad = orgnr ? orgMerknad(b.org, orgnr, { inaktiv, utenAdresse: !!b.org?.ny && !enhet }) : null;
    // Til brukeren: organisasjonen er lagt inn, finnes alt (en invitasjon trengs), eller legges inn
    // i appen (skjemaet er fylt ut), og er da verifisert.
    const orgAvsnitt = !b.godkjent_orgnr
      ? []
      : laget
        ? [
            ``,
            `${laget.navn} (org.nr. ${visOrgnr(laget.orgnr)}) er lagt inn for deg og er verifisert. Første gang du logger inn, godtar du bruksvilkårene og databehandleravtalen på vegne av organisasjonen, og så er den klar til bruk.`,
          ]
        : b.org?.grunn === "finnes"
          ? [``, `Organisasjonsnummeret ${visOrgnr(b.godkjent_orgnr)} er alt i bruk i Admin Konsoll. Be den som administrerer organisasjonen der, om en invitasjon.`]
          : [
              ``,
              `${b.oppgitt_orgnavn ?? "Organisasjonen"} (org.nr. ${visOrgnr(b.godkjent_orgnr)}) er godkjent samtidig. Når du har lagt den inn i appen, er den klar til bruk; du trenger ikke verifisere den.`,
            ];
    const hei = b.navn ? `Hei ${b.navn.split(" ")[0]},` : "Hei,";
    await leggIKo({
      type: "epost",
      til: [b.epost],
      ...(k.godkjent
        ? {
            emne: "Kontoen din i Admin Konsoll er godkjent",
            tekst: [
              hei,
              ``,
              `Kontoen din i Admin Konsoll er godkjent${b.moduler.length ? ` med ${opplisting(b.moduler)}` : ""}, og du kan logge inn nå:`,
              config.appUrl,
              ...orgAvsnitt,
            ].join("\n"),
          }
        : {
            emne: "Kontoen din i Admin Konsoll er ikke godkjent",
            tekst: [hei, ``, `Kontoen din i Admin Konsoll ble ikke godkjent.${b.avvist_grunn ? ` Begrunnelse: ${b.avvist_grunn}` : ""}`, ``, `Ta kontakt med Admin Konsoll hvis du mener dette er feil.`].join(
              "\n",
            ),
          }),
    }).catch((e) => console.warn("Kunne ikke sende e-post om kontoen", e));
    return c.json({
      id: b.id,
      status: b.status,
      avvist_grunn: b.avvist_grunn,
      moduler: b.moduler,
      godkjent_orgnr: b.godkjent_orgnr,
      organisasjon: laget,
      organisasjon_merknad: merknad,
    });
  });

  // En ny lenke som bekrefter e-postadressen, eller bekreft den for brukeren (når administratoren
  // vet at adressen er riktig, f.eks. etter å ha snakket med brukeren).
  r.post("/brukere/:id/epostbekreftelse", async (c) => c.json(await adminSendBekreftelse(c, id(c))));
  r.post("/brukere/:id/bekreft-epost", async (c) => c.json(await adminBekreftEpost(c, id(c))));

  return r;
}
