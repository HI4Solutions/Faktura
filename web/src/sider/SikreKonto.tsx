// Del 3 av registreringen: «Sikre kontoen» med passkey (anbefalt) eller autentiseringsapp, rett
// etter at e-postadressen er bekreftet. Å sende fakturaer, endre kontonummer, banken og plattformen
// krever innlogging med en av dem (krevMfa i auth.ts). Passkeyen gjelder med en gang (passkey.ts),
// så ingen trenger å logge ut og inn igjen. Steget kommer for alle som ikke har passkey her eller
// autentiseringsapp, også eldre kontoer og de inviterte, til de har lagt til en av dem eller valgt
// «Gjør det senere» (huskes på enheten). Det samme ligger under Innstillinger → Min konto.
import { useEffect, useState, type ReactNode } from "react";
import { multiFactor } from "firebase/auth";
import { hentAuth } from "../firebase";
import { hent } from "../api";
import { useKonto } from "../konto";
import { EnkelBlankett } from "../blankett";
import { Feil, Laster } from "../felles";
import { erAvbrutt, foreslattNavn, leggTilPasskey, passkeyFeil, stotterPasskey } from "../passkey";
import { Totrinn } from "./Totrinn";

const SENERE = (id: string) => `faktura.sikring.senere.${id}`;
// «Gjør det senere» er valgt på denne enheten.
function utsatt(id: string): boolean {
  try {
    return localStorage.getItem(SENERE(id)) !== null;
  } catch {
    return false;
  }
}
function utsett(id: string) {
  try {
    localStorage.setItem(SENERE(id), new Date().toISOString());
  } catch {
    /* ikke kritisk: steget kommer igjen neste gang */
  }
}

// En passkey virker på domenet den er laget på og på underdomenene (rp_id i WebAuthn).
export const virkerHer = (rpId: string | null | undefined, vert = window.location.hostname) => !rpId || vert === rpId || vert.endsWith(`.${rpId}`);

// Viser steget når kontoen trenger det, ellers innholdet. Innloggingen er allerede totrinn, kontoen
// er avvist eller brukeren har valgt «Gjør det senere» her: rett til innholdet. Ellers sjekkes
// autentiseringsappen (Identity Platform) og passkeyene som virker her. Steget blir stående til
// brukeren går videre, så kvitteringen vises.
export function SikreKontoPort({ children }: { children: ReactNode }) {
  const { meg } = useKonto();
  const id = meg?.bruker.id ?? "";
  const [status, settStatus] = useState<"sjekker" | "trenger" | "ferdig">(() =>
    !meg || meg.mfa || meg.bruker.status === "avvist" || utsatt(id) ? "ferdig" : "sjekker",
  );
  useEffect(() => {
    if (status !== "sjekker") return;
    let avbrutt = false;
    (async () => {
      const a = await hentAuth();
      if (a.currentUser && multiFactor(a.currentUser).enrolledFactors.length > 0) return true;
      return (await hent<{ rp_id?: string | null }[]>("/passkeys")).some((p) => virkerHer(p.rp_id));
    })()
      .then((har) => {
        if (!avbrutt) settStatus(har ? "ferdig" : "trenger");
      })
      // Svarer ikke API-et, slipper brukeren inn (det samme ligger under Min konto).
      .catch(() => {
        if (!avbrutt) settStatus("ferdig");
      });
    return () => {
      avbrutt = true;
    };
  }, [status]);
  if (status === "sjekker")
    return (
      <div className="sentrert">
        <Laster />
      </div>
    );
  if (status === "trenger")
    return (
      <SikreKonto
        ferdig={() => settStatus("ferdig")}
        senere={() => {
          utsett(id);
          settStatus("ferdig");
        }}
      />
    );
  return <>{children}</>;
}

function SikreKonto({ ferdig, senere }: { ferdig: () => void; senere: () => void }) {
  const { meg, loggUt } = useKonto();
  const [app, settApp] = useState(false);
  const [lagt, settLagt] = useState<"passkey" | "app" | null>(null);
  const [venter, settVenter] = useState(false);
  const [feil, settFeil] = useState<string | null>(null);
  const kanPasskey = stotterPasskey();
  // En ny konto (venter på godkjenning) kommer rett fra e-postbekreftelsen.
  const ny = (meg?.bruker.status ?? "godkjent") !== "godkjent";
  const fornavn = meg?.bruker.navn?.split(" ")[0];

  // Kall den rett fra trykket (passkey-vinduet må åpnes av trykket, se passkey.ts).
  async function passkey() {
    settFeil(null);
    settVenter(true);
    try {
      await leggTilPasskey(foreslattNavn());
      settLagt("passkey");
    } catch (e) {
      console.error("Passkey-registrering feilet", e);
      if (!erAvbrutt(e)) settFeil(passkeyFeil(e));
    } finally {
      settVenter(false);
    }
  }

  return (
    <EnkelBlankett navn="Ny konto" nr="DEL 3" tittel="Sikre kontoen" tekst="Passkey eller autentiseringsapp">
      {lagt ? (
        <>
          <div className="melding ok" role="status">
            {lagt === "passkey"
              ? "Passkeyen er lagt til, og du er logget inn med den. Neste gang logger du inn med den, uten passord."
              : "Autentiseringsappen er slått på. Neste gang du logger inn, ber vi om en kode fra appen."}
          </div>
          {/* Regnes ikke innloggingen som totrinn ennå (autentiseringsappen), må brukeren logge inn
              med koden én gang før fakturaene kan sendes. */}
          {!meg?.mfa && lagt === "app" && (
            <p>For å sende fakturaer må du logge inn én gang med koden fra appen. Det kan du gjøre nå eller senere.</p>
          )}
          <div className="knapper">
            <button className="primar" onClick={ferdig} autoFocus>
              Fortsett
            </button>
            {!meg?.mfa && lagt === "app" && (
              <button type="button" onClick={loggUt}>
                Logg inn med koden nå
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p>
            {ny ? `Takk${fornavn ? `, ${fornavn}` : ""}! E-postadressen er bekreftet. ` : ""}
            Sikre kontoen nå, så er det gjort. For å sende fakturaer, endre kontonummer og bruke banken må du være logget inn med passkey eller med kode fra
            en autentiseringsapp.
          </p>
          <ul className="sikring-valg">
            {kanPasskey && (
              <li>
                <span className="tekst">
                  <strong>
                    Passkey <span className="merke">Anbefalt</span>
                  </strong>
                  <span>Logg inn med fingeravtrykk, ansiktet eller PIN-koden på enheten, uten passord. Den gjelder med en gang.</span>
                </span>
                <button type="button" className="primar" data-passkey onClick={passkey} disabled={venter}>
                  {venter ? "Venter på bekreftelse …" : "Legg til passkey"}
                </button>
              </li>
            )}
            <li>
              <span className="tekst">
                <strong>Autentiseringsapp</strong>
                <span>Google Authenticator, Microsoft Authenticator eller 1Password viser en ny kode hvert 30. sekund.</span>
              </span>
              {!app ? (
                <button type="button" onClick={() => settApp(true)}>
                  Bruk autentiseringsapp
                </button>
              ) : (
                <div className="app">
                  <Totrinn kort ferdig={() => settLagt("app")} />
                </div>
              )}
            </li>
          </ul>
          <Feil melding={feil} />
          <p className="liten dempet">
            <button type="button" className="lenke" onClick={senere}>
              Gjør det senere
            </button>{" "}
            · Du finner det under Innstillinger → Min konto.
          </p>
        </>
      )}
    </EnkelBlankett>
  );
}
