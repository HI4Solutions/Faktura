import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  createUserWithEmailAndPassword,
  getMultiFactorResolver,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type MultiFactorResolver,
} from "firebase/auth";
import { hentAuth } from "../firebase";
import { fullforRegistrering } from "../epostbekreftelse";
import { Feil, Laster } from "../felles";
import { Blankett, Delband, EnkelBlankett, Kvittering } from "../blankett";
import { useKonto } from "../konto";
import { api, hent } from "../api";
import { ModulValg, iLista, modulnavn, opplisting, useModuler } from "../moduler";
import { lastNedOpplysningene } from "../mineOpplysninger";
import { KONTO_SLETTET, SlettKontoDialog } from "../slettKonto";
import { forberedPasskey, loggInnMedPasskey, passkeyFeil, stotterPasskey, venterAllerede } from "../passkey";
import { appAdresse } from "../appsti";
import { OrgnrFelt, oppslagFeil, PERSON_MODULER, RegistreringValg, registreringTekst, useEnhetsoppslag, type RegistrertSom } from "../registrering";

const feiltekst: Record<string, string> = {
  "auth/invalid-credential": "Feil e-post eller passord.",
  "auth/invalid-login-credentials": "Feil e-post eller passord.",
  "auth/user-disabled": "Kontoen er stengt.",
  "auth/email-already-in-use": "Det finnes allerede en konto med denne e-postadressen.",
  "auth/weak-password": "Passordet må ha minst 8 tegn.",
  "auth/password-does-not-meet-requirements": "Passordet oppfyller ikke kravene.",
  "auth/invalid-email": "Ugyldig e-postadresse.",
  "auth/too-many-requests": "For mange forsøk. Vent litt og prøv igjen.",
  "auth/invalid-verification-code": "Feil kode. Prøv igjen.",
};

const tekst = (e: unknown) => feiltekst[(e as { code?: string }).code ?? ""] ?? (e as Error).message;

export function Innlogging() {
  // «Opprett konto» på nettstedet lenker hit med ?konto=ny.
  const [modus, settModus] = useState<"inn" | "ny" | "glemt">(() =>
    new URLSearchParams(window.location.search).get("konto") === "ny" ? "ny" : "inn",
  );
  const [navn, settNavn] = useState("");
  const [epost, settEpost] = useState("");
  const [passord, settPassord] = useState("");
  const [kode, settKode] = useState("");
  const [resolver, settResolver] = useState<MultiFactorResolver | null>(null);
  const [feil, settFeil] = useState<string | null>(null);
  // Etter at kontoen er slettet (slettKonto.tsx) kommer brukeren hit, med en bekreftelse én gang.
  const [info, settInfo] = useState<string | null>(() => {
    try {
      if (sessionStorage.getItem(KONTO_SLETTET)) {
        sessionStorage.removeItem(KONTO_SLETTET);
        return "Kontoen din er slettet.";
      }
    } catch {
      /* uten lagring ingen melding */
    }
    return null;
  });
  const [opptatt, settOpptatt] = useState(false);
  // Fra lenken i en invitasjon (/invitasjon/<token>): organisasjonen godkjenner kontoen, så den nye
  // brukeren velger ikke person eller organisasjon og ikke moduler (0146_invitasjon_godkjenner.sql).
  // Invitasjonen tas imot når adressen er bekreftet: her, eller på venteskjermen.
  const invitert = useLocation().pathname.startsWith("/invitasjon/");
  // Modulene den nye brukeren trenger (Faktura, Personal, ...); de kommer med i forespørselen.
  const moduler = useModuler(modus === "ny" && !invitert);
  const [valgte, settValgte] = useState<string[]>([]);
  // Person (uten organisasjonsnummer, bare Faktura) eller organisasjon (med nummeret, som slås opp
  // i Enhetsregisteret). Navnet er alltid brukerens eget.
  const [som, settSom] = useState<RegistrertSom | null>(null);
  const [orgnr, settOrgnr] = useState("");
  const oppslag = useEnhetsoppslag(orgnr, modus === "ny" && som === "organisasjon");

  // Passkey: utfordringen hentes på forhånd (og fornyes før den går ut), så trykket åpner
  // passkey-vinduet med en gang. Knappen kan trykkes igjen mens appen venter (kom det ikke
  // opp noe vindu, starter et nytt trykk en ny forespørsel); feil vises bare fra det siste.
  const passkeyMulig = !resolver && modus === "inn" && stotterPasskey();
  const [venterPasskey, settVenterPasskey] = useState(false);
  const [lenge, settLenge] = useState(false); // ingenting har skjedd på en stund
  const forsok = useRef(0);
  useEffect(() => {
    if (!passkeyMulig) return;
    const forbered = () => document.visibilityState === "visible" && void forberedPasskey().catch(() => undefined);
    forbered();
    const t = setInterval(forbered, 60_000);
    document.addEventListener("visibilitychange", forbered);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", forbered);
    };
  }, [passkeyMulig]);

  async function passkey() {
    const nr = ++forsok.current;
    settFeil(null);
    settVenterPasskey(true);
    settLenge(false);
    const t = window.setTimeout(() => forsok.current === nr && settLenge(true), 6000);
    try {
      await loggInnMedPasskey();
    } catch (e) {
      console.error("Passkey-innlogging feilet", e);
      if (forsok.current === nr && !venterAllerede(e)) settFeil(passkeyFeil(e));
    } finally {
      clearTimeout(t);
      if (forsok.current === nr) {
        settVenterPasskey(false);
        settLenge(false);
      }
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    settFeil(null);
    settInfo(null);
    settOpptatt(true);
    const auth = await hentAuth();
    try {
      if (resolver) {
        const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID) ?? resolver.hints[0];
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, kode.replace(/\s/g, "")));
      } else if (modus === "inn") {
        await signInWithEmailAndPassword(auth, epost, passord);
      } else if (modus === "ny") {
        if (!invitert && !som) throw new Error("Velg om du registrerer deg som person eller organisasjon.");
        const nrFeil = !invitert && som === "organisasjon" ? oppslagFeil(oppslag) : null;
        if (nrFeil) throw new Error(nrFeil);
        if (navn.trim().length < 2) throw new Error("Skriv inn fullt navn.");
        if (passord.length < 8) throw Object.assign(new Error(), { code: "auth/weak-password" });
        if (!invitert && som === "organisasjon" && moduler?.length && !valgte.length) throw new Error("Velg hva du trenger (minst én modul).");
        const { user } = await createUserWithEmailAndPassword(auth, epost, passord);
        // Navnet, modulene og valget (med organisasjonsnummeret) lagres med en gang (forespørselen
        // går når e-postadressen er bekreftet; feiler det, spør venteskjermen etter dem i stedet),
        // og lenken som bekrefter adressen sendes fra Admin Konsoll. Skjermen som kommer nå
        // (BekreftEpost), viser hvordan det gikk. Den som er invitert, lagrer bare navnet.
        if (invitert) fullforRegistrering(user, navn.trim(), []);
        else
          fullforRegistrering(user, navn.trim(), som === "person" ? PERSON_MODULER : valgte, {
            registrert_som: som!,
            orgnr: som === "organisasjon" ? oppslag.nr : null,
          });
      } else {
        await sendPasswordResetEmail(auth, epost, { url: appAdresse() });
        settInfo("Hvis adressen har en konto, har vi sendt en lenke for å lage nytt passord.");
      }
    } catch (err) {
      if ((err as { code?: string }).code === "auth/multi-factor-auth-required") {
        settResolver(getMultiFactorResolver(auth, err as MultiFactorError));
      } else {
        settFeil(tekst(err));
      }
    } finally {
      settOpptatt(false);
    }
  }

  // Skjermen er en blankett som nettstedet (blankett.tsx): innledningen og opplysningene til
  // venstre, feltene til høyre. Totrinnskoden er del 2 av innloggingen.
  const bytt = (m: typeof modus) => {
    settModus(m);
    settFeil(null);
    settInfo(null);
  };
  const del = resolver ? 2 : 1;
  let felt = 0;
  const nr = () => `${del}.${++felt}`;
  const tekster = resolver
    ? { tittel: "Bekreft innloggingen", band: "Totrinnsinnlogging", stor: "Én kode til.", intro: "Skriv inn koden fra autentiseringsappen din." }
    : modus === "ny"
      ? invitert
        ? {
            tittel: "Opprett konto",
            band: "Invitert av en organisasjon",
            stor: "Du er invitert.",
            intro:
              "Opprett kontoen med e-postadressen invitasjonen ble sendt til, og bekreft adressen. Så tar du imot invitasjonen og kommer rett inn: organisasjonen har godkjent deg.",
          }
        : {
            tittel: "Opprett konto",
            band: "Godkjennes før første innlogging",
            stor: "Kom i gang.",
            intro: "Registrer deg som person eller organisasjon, og bekreft e-postadressen. Vi godkjenner nye kontoer før første innlogging.",
          }
      : modus === "glemt"
        ? { tittel: "Glemt passord", band: "Lenke på e-post", stor: "Nytt passord.", intro: "Skriv inn e-postadressen din, så sender vi en lenke for å lage nytt passord." }
        : invitert
          ? {
              tittel: "Logg inn",
              band: "Invitert av en organisasjon",
              stor: "Du er invitert.",
              intro: "Logg inn for å ta imot invitasjonen. Har du ikke konto, trykker du «Opprett konto» og bruker e-postadressen invitasjonen ble sendt til.",
            }
          : { tittel: "Logg inn", band: "Passord eller passkey", stor: "Velkommen tilbake.", intro: "Logg inn for å fortsette i Admin Konsoll." };
  const knapp = resolver ? "Bekreft" : modus === "ny" ? "Opprett konto" : modus === "glemt" ? "Send lenke" : "Logg inn";

  return (
    <Blankett
      kode="AK-2"
      navn="Innlogging"
      handling={
        resolver ? undefined : modus === "inn" ? (
          <button type="button" className="btn pri" onClick={() => bytt("ny")}>
            Opprett konto
          </button>
        ) : (
          <button type="button" className="btn pri" onClick={() => bytt("inn")}>
            Logg inn
          </button>
        )
      }
    >
      <Delband nr={`DEL ${del}`} tittel={tekster.tittel} tekst={tekster.band} />
      <div className="bl-skjema">
        <div className="bl-intro">
          <p className="stor2">{tekster.stor}</p>
          <p>{tekster.intro}</p>
        </div>
        <form className="skjema" onSubmit={send}>
          {resolver ? (
            <label className="felt hel">
              <span className="lbl">
                <span className="nr" aria-hidden="true">{nr()}</span>Kode
              </span>
              <input inputMode="numeric" autoComplete="one-time-code" autoFocus value={kode} onChange={(e) => settKode(e.target.value)} />
            </label>
          ) : (
            <>
              {modus === "ny" && !invitert && (
                <RegistreringValg
                  som={som}
                  endre={(s) => {
                    settSom(s);
                    settFeil(null);
                  }}
                  tittel={
                    <>
                      <span className="nr" aria-hidden="true">{nr()}</span>Registrer deg som
                    </>
                  }
                />
              )}
              {modus === "ny" && !invitert && som === "organisasjon" && (
                <OrgnrFelt
                  orgnr={orgnr}
                  endre={(v) => {
                    settOrgnr(v);
                    settFeil(null);
                  }}
                  oppslag={oppslag}
                  nr={nr()}
                />
              )}
              {modus === "ny" && (
                <label className="felt">
                  <span className="lbl">
                    <span className="nr" aria-hidden="true">{nr()}</span>Fullt navn{som === "organisasjon" && <span className="hint"> (ditt eget)</span>}
                  </span>
                  <input autoComplete="name" required minLength={2} value={navn} onChange={(e) => settNavn(e.target.value)} />
                </label>
              )}
              <label className={modus === "ny" ? "felt hoyre" : "felt hel"}>
                <span className="lbl">
                  <span className="nr" aria-hidden="true">{nr()}</span>E-post
                </span>
                <input type="email" autoComplete="email" required value={epost} onChange={(e) => settEpost(e.target.value)} />
              </label>
              {modus !== "glemt" && (
                <label className="felt hel">
                  <span className="lbl">
                    <span className="nr" aria-hidden="true">{nr()}</span>Passord{modus === "ny" && <span className="hint"> (minst 8 tegn)</span>}
                  </span>
                  <input
                    type="password"
                    autoComplete={modus === "ny" ? "new-password" : "current-password"}
                    required
                    minLength={modus === "ny" ? 8 : undefined}
                    value={passord}
                    onChange={(e) => settPassord(e.target.value)}
                  />
                </label>
              )}
              {modus === "ny" && !invitert && som === "organisasjon" && !!moduler?.length && (
                <ModulValg
                  moduler={moduler}
                  valgt={valgte}
                  endre={settValgte}
                  tittel={
                    <>
                      <span className="nr" aria-hidden="true">{nr()}</span>Hva trenger du? (sett kryss)
                    </>
                  }
                />
              )}
            </>
          )}
          {feil && (
            <Kvittering stempel="Avvist" rolle="alert">
              {feil}
            </Kvittering>
          )}
          {info && (
            <Kvittering stempel={modus === "glemt" ? "Sendt" : "Slettet"} farge="gronn" rolle="status">
              {info}
            </Kvittering>
          )}
          <div className="send">
            <p className="liten">
              {resolver ? (
                "Koden står i autentiseringsappen og byttes hvert 30. sekund."
              ) : modus === "inn" ? (
                <button type="button" className="lenke" onClick={() => bytt("glemt")}>
                  Glemt passordet?
                </button>
              ) : (
                <button type="button" className="lenke" onClick={() => bytt("inn")}>
                  {modus === "ny" ? "Har du konto? Logg inn" : "Husker du det? Logg inn"}
                </button>
              )}
            </p>
            <button className="btn pri" disabled={opptatt}>
              {knapp} →
            </button>
          </div>
          {passkeyMulig && (
            <div className="bl-eller">
              <span className="lbl">Eller</span>
              <button type="button" className="btn sec" data-passkey onClick={passkey} disabled={opptatt}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="9" cy="8" r="4" />
                  <path d="M2.5 20a6.5 6.5 0 0 1 10.6-5" />
                  <circle cx="18" cy="15" r="2.5" />
                  <path d="M18 17.5V22M18 20h2" />
                </svg>
                {venterPasskey ? "Venter på passkey …" : "Logg inn med passkey"}
              </button>
              {lenge && (
                <p className="liten" role="status">
                  Kom det ikke opp noe vindu? Trykk på knappen igjen, eller logg inn med passord.
                </p>
              )}
            </div>
          )}
        </form>
        <div className="bl-detaljer">
          <div className="bl-info">
            {modus === "ny" && !resolver ? (
              <>
                <div>
                  <span className="lbl">Steg 1</span>
                  <span className="v">Fyll ut og send skjemaet</span>
                </div>
                <div>
                  <span className="lbl">Steg 2</span>
                  <span className="v">Bekreft e-postadressen</span>
                </div>
                <div>
                  <span className="lbl">Steg 3</span>
                  <span className="v">Legg til passkey eller autentiseringsapp</span>
                </div>
                <div>
                  <span className="lbl">Steg 4</span>
                  <span className="v">{invitert ? "Ta imot invitasjonen" : "Vi godkjenner kontoen"}</span>
                </div>
              </>
            ) : (
              <>
                <div>
                  <span className="lbl">Gjelder</span>
                  <span className="bl-kryss">
                    {["Faktura", "Personal", "Lønn", "Regnskap"].map((m) => (
                      <span key={m}>
                        <i className="x" aria-hidden="true" />
                        {m}
                      </span>
                    ))}
                  </span>
                </div>
                <div>
                  <span className="lbl">Sikkerhet</span>
                  <span className="v">Passkey og totrinnsinnlogging. Data lagret i EU.</span>
                </div>
              </>
            )}
            <div>
              <span className="lbl">Spørsmål</span>
              <span className="v">
                <a href="mailto:post@adminkonsoll.no">post@adminkonsoll.no</a>
              </span>
            </div>
          </div>
        </div>
      </div>
    </Blankett>
  );
}

// En invitasjon til adressen som venter (GET /invitasjoner, 0146_invitasjon_godkjenner.sql).
type MinInvitasjon = { id: string; org: string; rolle: string; tilgangsrolle: string | null; invitert_av: string; utloper: string };
const ROLLER: Record<string, string> = { eier: "Eier", admin: "Administrator", fakturerer: "Fakturerer", regnskap: "Regnskap", les: "Les", ansatt: "Ansatt" };
const rolletekst = (i: MinInvitasjon) => (i.rolle === "tilpasset" ? (i.tilgangsrolle ?? "Egen rolle") : (ROLLER[i.rolle] ?? i.rolle));
const gyldigTil = (iso: string) => new Intl.DateTimeFormat("nb-NO", { timeZone: "Europe/Oslo", day: "numeric", month: "long" }).format(new Date(iso));

// En ny konto som venter på godkjenning fra Admin Konsoll (eller er avvist). Har brukeren ikke valgt
// moduler ennå (f.eks. når kontoen ble laget på en annen enhet), velges de her, sammen med om
// brukeren registrerer seg som person eller organisasjon, og først da går forespørselen. Valget og
// modulene kan endres til kontoen er godkjent. Er brukeren invitert av en organisasjon, står
// invitasjonen her i stedet: invitasjonen er godkjenningen, så brukeren tar imot og kommer inn.
export function VenterPaaGodkjenning() {
  const { meg, oppdater, loggUt, velgOrg } = useKonto();
  const nav = useNavigate();
  const [melding, settMelding] = useState<string | null>(null);
  const [feil, settFeil] = useState<string | null>(null);
  const [opptatt, settOpptatt] = useState(false);
  const avvist = meg?.bruker.status === "avvist";
  const moduler = useModuler(!avvist);
  const mine = meg?.bruker.moduler ?? [];
  const [endrer, settEndrer] = useState(false);
  const [valgte, settValgte] = useState<string[]>(mine);
  const [som, settSom] = useState<RegistrertSom | null>(meg?.bruker.registrert_som ?? null);
  const [orgnr, settOrgnr] = useState(meg?.bruker.oppgitt_orgnr ?? "");
  const [slett, settSlett] = useState(false);
  // Invitasjonene til adressen (ingen for en avvist konto). Svarer ikke API-et, vises skjermen uten.
  const [invitasjoner, settInvitasjoner] = useState<MinInvitasjon[] | null>(avvist ? [] : null);
  async function hentInvitasjoner() {
    if (avvist) return [];
    const l = await hent<MinInvitasjon[]>("/invitasjoner").catch(() => null);
    settInvitasjoner((f) => l ?? f ?? []);
    return l ?? [];
  }
  useEffect(() => {
    void hentInvitasjoner();
  }, []);
  const invitert = !!invitasjoner?.length;
  const velger = !avvist && !invitert && !!moduler?.length && (!mine.length || endrer);
  const oppslag = useEnhetsoppslag(orgnr, velger && som === "organisasjon");
  // Skjemaet starter med det som er lagret.
  const tilbakestill = () => {
    settValgte(mine);
    settSom(meg?.bruker.registrert_som ?? null);
    settOrgnr(meg?.bruker.oppgitt_orgnr ?? "");
    settFeil(null);
  };
  async function sjekk() {
    settOpptatt(true);
    settMelding(null);
    try {
      const [, l] = await Promise.all([oppdater(), hentInvitasjoner()]);
      if (!l.length) settMelding("Kontoen venter fortsatt på godkjenning.");
    } catch (e) {
      settMelding((e as Error).message);
    } finally {
      settOpptatt(false);
    }
  }
  // Ta imot invitasjonen: kontoen er godkjent, og brukeren er inne i organisasjonen.
  async function taImot(id: string) {
    settOpptatt(true);
    settMelding(null);
    try {
      const r = await api<{ org_id: string }>("POST", "/invitasjoner/aksepter", { id });
      velgOrg(r.org_id);
      await oppdater();
      nav("/");
    } catch (e) {
      settMelding((e as Error).message);
      void hentInvitasjoner();
    } finally {
      settOpptatt(false);
    }
  }
  // Opplysningene om kontoen som fil (mineOpplysninger.tsx).
  async function lastNedMine() {
    settOpptatt(true);
    settMelding(null);
    try {
      await lastNedOpplysningene();
    } catch (e) {
      settMelding((e as Error).message);
    } finally {
      settOpptatt(false);
    }
  }
  async function lagre(e: FormEvent) {
    e.preventDefault();
    settFeil(null);
    settMelding(null);
    if (!som) return settFeil("Velg om du registrerer deg som person eller organisasjon.");
    const nrFeil = som === "organisasjon" ? oppslagFeil(oppslag) : null;
    if (nrFeil) return settFeil(nrFeil);
    // Bare modulene som kan velges her (et valg fra før kan ha en modul som er skjult nå).
    const nye = som === "person" ? PERSON_MODULER : iLista(moduler, valgte);
    if (!nye.length) return settFeil("Velg minst én modul.");
    settOpptatt(true);
    try {
      await api("PATCH", "/meg", { moduler: nye, registrert_som: som, orgnr: som === "organisasjon" ? oppslag.nr : null });
      await oppdater();
      if (endrer) settMelding("Endringen er lagret.");
      settEndrer(false);
    } catch (e) {
      settFeil((e as Error).message);
    } finally {
      settOpptatt(false);
    }
  }
  const fornavn = meg?.bruker.navn?.split(" ")[0];
  const registrert = meg ? registreringTekst(meg.bruker) : null;
  const baOm = mine.length ? opplisting(modulnavn(moduler, mine)) : null;
  // Skjermen avhenger av invitasjonene, og uten valgte moduler av modulene; vent på dem.
  if (!avvist && (invitasjoner === null || (!invitert && !mine.length && moduler === null)))
    return (
      <div className="sentrert">
        <Laster />
      </div>
    );
  return (
    <EnkelBlankett
      navn="Ny konto"
      nr="DEL 4"
      tittel={
        avvist ? "Kontoen er ikke godkjent" : invitert ? "Du er invitert" : velger && !mine.length ? "Fullfør registreringen" : "Kontoen venter på godkjenning"
      }
      tekst={avvist ? undefined : invitert ? "Godkjennes av organisasjonen" : "Godkjennes av Admin Konsoll"}
    >
      {avvist ? (
        <>
          <p>Kontoen din i Admin Konsoll ({meg?.bruker.epost}) ble ikke godkjent.</p>
          {meg?.bruker.avvist_grunn && <p className="dempet">Begrunnelse: {meg.bruker.avvist_grunn}</p>}
          <p className="dempet">Ta kontakt med Admin Konsoll hvis du mener dette er feil.</p>
        </>
      ) : invitert ? (
        <>
          <p>
            Takk, {fornavn}! E-postadressen er bekreftet, og {invitasjoner!.length === 1 ? <strong>{invitasjoner![0]!.org}</strong> : "disse organisasjonene"}{" "}
            har invitert deg. Tar du imot, kommer du inn med en gang: organisasjonen godkjenner kontoen, så du trenger ikke vente på Admin Konsoll.
          </p>
          <ul className="invitasjoner">
            {invitasjoner!.map((i) => (
              <li key={i.id}>
                <span className="org">
                  <strong>{i.org}</strong>
                  <span>
                    Rolle: {rolletekst(i)} · invitert av {i.invitert_av} · gjelder til {gyldigTil(i.utloper)}
                  </span>
                </span>
                <button type="button" disabled={opptatt} onClick={() => taImot(i.id)}>
                  Ta imot
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : velger ? (
        <form onSubmit={lagre}>
          {!mine.length && (
            <>
              <p>
                Takk, {fornavn}! E-postadressen er bekreftet. Velg om du registrerer deg som person eller organisasjon, så sendes kontoen til Admin Konsoll for
                godkjenning.
              </p>
              <p className="dempet">
                Er du invitert av en organisasjon, trenger du ikke dette. Ser du ikke invitasjonen her, gjelder den en annen e-postadresse enn{" "}
                {meg?.bruker.epost}: be den som inviterte deg, om å sende en ny.
              </p>
            </>
          )}
          <RegistreringValg
            som={som}
            endre={(s) => {
              settSom(s);
              settFeil(null);
            }}
            tittel="Registrer deg som"
          />
          {som === "organisasjon" && (
            <OrgnrFelt
              orgnr={orgnr}
              endre={(v) => {
                settOrgnr(v);
                settFeil(null);
              }}
              oppslag={oppslag}
              klasse="felt"
            />
          )}
          {som === "organisasjon" && (
            <ModulValg moduler={moduler} valgt={valgte} endre={settValgte} tittel={mine.length ? "Endre hva du trenger" : "Hva trenger du?"} />
          )}
          <Feil melding={feil} />
          <div className="knapper">
            <button className="primar" disabled={opptatt}>
              {mine.length ? "Lagre" : "Send til godkjenning"}
            </button>
            {endrer && (
              <button
                type="button"
                onClick={() => {
                  settEndrer(false);
                  tilbakestill();
                }}
              >
                Avbryt
              </button>
            )}
            <button type="button" className="lenke" onClick={loggUt}>
              Logg ut
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>
            Takk, {fornavn}! E-postadressen er bekreftet, og kontoen din er sendt til Admin Konsoll for godkjenning. Du får e-post til{" "}
            <strong>{meg?.bruker.epost}</strong> når den er godkjent.
          </p>
          {(registrert || baOm) && (
            <p className="valgte-moduler">
              {registrert ? (
                <>
                  Du har registrert deg som <strong>{registrert}</strong>
                  {baOm && (
                    <>
                      , og bedt om <strong>{baOm}</strong>
                    </>
                  )}
                  .
                </>
              ) : (
                <>
                  Du har bedt om <strong>{baOm}</strong>.
                </>
              )}{" "}
              {!!moduler?.length && (
                <button
                  type="button"
                  className="lenke"
                  onClick={() => {
                    tilbakestill();
                    settEndrer(true);
                    settMelding(null);
                  }}
                >
                  Endre
                </button>
              )}
            </p>
          )}
          {/* Organisasjonen legges inn når kontoen godkjennes (0129_organisasjon_ved_godkjenning.sql). */}
          {meg?.bruker.registrert_som === "organisasjon" && meg.bruker.oppgitt_orgnr && (
            <p className="dempet">Organisasjonen legges inn for deg når kontoen er godkjent, så du slipper å skrive inn organisasjonsnummeret på nytt.</p>
          )}
          <p className="dempet">
            Er du invitert av en organisasjon, kommer invitasjonen hit når du trykker «Sjekk på nytt» (den må være sendt til {meg?.bruker.epost}). Da kommer du
            inn med en gang.
          </p>
        </>
      )}
      {melding && <div className="melding info">{melding}</div>}
      {!velger && (
        <div className="knapper">
          {!avvist && !invitert && (
            <button className="primar" disabled={opptatt} onClick={sjekk}>
              Sjekk på nytt
            </button>
          )}
          <button className="lenke" onClick={loggUt}>
            Logg ut
          </button>
          <button className="lenke" disabled={opptatt} onClick={lastNedMine}>
            Last ned opplysningene mine
          </button>
          <button className="lenke" onClick={() => settSlett(true)}>
            Slett kontoen
          </button>
        </div>
      )}
      <SlettKontoDialog apen={slett} lukk={() => settSlett(false)} />
    </EnkelBlankett>
  );
}
