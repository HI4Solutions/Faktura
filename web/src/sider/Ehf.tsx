// EHF: organisasjonen kobler til sin egen konto hos Recommand med en API-nøkkel (Basic auth).
// Hemmeligheten sendes til serveren én gang, lagres kryptert og vises aldri igjen. Organisasjonen
// velger om den sender EHF, tar imot EHF (fakturaene kommer under Fakturaer → Innkommende), eller
// begge deler. Mottaket meldes inn hos Recommand av workeren (server/src/ehfMottak.ts).
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, hent } from "../api";
import { nettsted } from "../blankett";
import { Feil, useData, useHandling } from "../felles";
import { dato, orgnr } from "../format";
import { useKonto } from "../konto";
import { HemmeligFelt, HemmeligTekst } from "../hemmelig";
import { innkommendeEndret } from "../innkommendeAntall";

// Veiledningen (PDF) for kontoen, selskapet og nøkkelen hos Recommand. Den ligger på nettstedet
// (landingsside/veiledninger/, laget med scripts/veiledning-recommand/lag.mjs).
export function recommandVeiledning(): string {
  return `${nettsted().url}/veiledninger/recommand-ehf.pdf`;
}

type Status = {
  tilkoblet: boolean;
  selskap?: string | null;
  orgnr?: string | null;
  nokkel_id?: string | null;
  oppdatert?: string;
  verifisert?: boolean | null;
  siste_feil?: string | null;
  sender?: boolean;
  mottak?: boolean;
  mottak_status?: "venter" | "aktiv" | "feil" | null;
  mottak_feil?: string | null;
  tar_imot?: boolean | null;
};

export function EhfSending() {
  const { org, meg } = useKonto();
  const { data, settData, last } = useData(() => hent<Status>(`/org/${org!.id}/ehf`), [org?.id]);
  const [skjema, settSkjema] = useState<{ nokkel_id: string; hemmelighet: string } | null>(null);
  const h = useHandling();

  // Mens mottaket meldes inn hos Recommand: hent statusen igjen til det er gjort (høyst to minutter).
  const venter = data?.tilkoblet && data.mottak_status === "venter";
  useEffect(() => {
    if (!venter) return;
    let ganger = 0;
    const t = window.setInterval(() => {
      if (++ganger > 30) return clearInterval(t);
      void last();
    }, 4000);
    return () => clearInterval(t);
  }, [venter, last]);
  // Når mottaket er slått på eller av, er fanen Innkommende med eller ikke.
  useEffect(() => {
    if (data?.mottak_status) innkommendeEndret();
  }, [data?.mottak, data?.mottak_status]);

  async function koble(e: FormEvent) {
    e.preventDefault();
    const r = await h.kjor(() => api<Status>("PUT", `/org/${org!.id}/ehf`, skjema));
    if (r) {
      settData(r);
      settSkjema(null);
    }
  }

  async function kobleFra() {
    const tekst = data?.mottak
      ? "Dere tar imot EHF gjennom Recommand. Kobler du fra nå, står selskapet fortsatt som mottaker der, og nye fakturaer blir liggende hos Recommand. Slå av «Ta imot» først hvis dere ikke vil ta imot EHF lenger.\n\nKoble fra likevel? Nøkkelen slettes her, men ikke hos Recommand."
      : "Koble fra EHF? Fakturaene sendes da på e-post. Nøkkelen slettes her, men ikke hos Recommand.";
    if (!confirm(tekst)) return;
    const r = await h.kjor(async () => (await api("DELETE", `/org/${org!.id}/ehf`), true));
    if (r) {
      settData({ tilkoblet: false });
      innkommendeEndret();
    }
  }

  // Send og ta imot: minst ett av dem.
  async function velg(endring: { sender?: boolean; mottak?: boolean }) {
    if (!data) return;
    const sender = endring.sender ?? data.sender !== false;
    const mottak = endring.mottak ?? data.mottak === true;
    if (!sender && !mottak) {
      h.settFeil("Velg å sende, ta imot eller begge deler. Vil dere ikke bruke EHF, kobler dere fra Recommand nedenfor.");
      return;
    }
    if (endring.mottak === true && !confirm(
      "Ta imot EHF-fakturaer gjennom Recommand?\n\nSelskapet meldes inn som mottaker i Peppol. Et org.nr. kan bare ha én mottaker der: tar dere imot EHF et annet sted i dag (for eksempel i regnskapssystemet), kommer fakturaene hit i stedet.",
    ))
      return;
    if (endring.mottak === false && !confirm("Slå av mottak av EHF? Selskapet meldes ut som mottaker hos Recommand, så leverandørene må sende fakturaene på en annen måte. Fakturaene som har kommet, blir liggende under Innkommende."))
      return;
    const r = await h.kjor(() => api<Status>("PATCH", `/org/${org!.id}/ehf`, endring));
    if (r) settData(r);
  }

  async function provIgjen() {
    const r = await h.kjor(() => api<Status>("POST", `/org/${org!.id}/ehf/mottak`));
    if (r) settData(r);
  }

  if (!data) return null;
  const veiledning = (
    <a href={recommandVeiledning()} target="_blank" rel="noopener">
      veiledningen (PDF)
    </a>
  );
  return (
    <div className="kort">
      <h2 style={{ marginTop: 0 }}>EHF (elektronisk faktura)</h2>
      <p className="dempet liten">
        Send fakturaer som EHF, ta imot EHF-fakturaer fra leverandørene, eller begge deler, gjennom organisasjonens egen konto hos Recommand. Fakturaene dere sender,
        kommer rett inn i kundens regnskapssystem; de dere tar imot, kommer under Fakturaer → Innkommende som PDF. Slik lager dere kontoen og nøkkelen hos
        Recommand: se {veiledning}.
      </p>

      {data.tilkoblet ? (
        <div className="ehf-kobling">
          <p>
            <span className="merke merke-ok">Tilkoblet</span> <strong>{data.selskap}</strong> (org.nr. {orgnr(data.orgnr)}) hos Recommand
            <span className="dempet liten">
              {" "}
              · nøkkel <HemmeligTekst verdi={data.nokkel_id ?? ""} /> · {dato(data.oppdatert)}
            </span>
          </p>
          {data.verifisert === false && (
            <div className="melding info">
              Selskapet er ikke verifisert hos Recommand ennå. Fullfør verifiseringen der (se {veiledning}). Til den er gjort, kan Recommand stoppe sendingen og
              mottaket.
            </div>
          )}

          <fieldset className="ehf-valg">
            <legend>Dette bruker dere EHF til</legend>
            <label className="avkryss">
              <input type="checkbox" checked={data.sender !== false} disabled={h.opptatt || !meg?.mfa} onChange={(e) => void velg({ sender: e.target.checked })} />
              <span>
                <strong>Send fakturaer som EHF</strong>
                <span className="felt-hjelp">
                  Til kunder som kan ta imot EHF. De andre kundene får e-post som før, og purringer går alltid på e-post. Kopimottakerne og dere selv får en kopi på
                  e-post.
                </span>
              </span>
            </label>
            {data.sender !== false && data.siste_feil && (
              <div className="melding feil">
                Siste feil fra Recommand: {data.siste_feil}. Fakturaene gikk på e-post i stedet. Legg inn en ny nøkkel hvis nøkkelen er slettet.
              </div>
            )}
            <label className="avkryss">
              <input type="checkbox" checked={data.mottak === true} disabled={h.opptatt || !meg?.mfa} onChange={(e) => void velg({ mottak: e.target.checked })} />
              <span>
                <strong>Ta imot EHF-fakturaer</strong>
                <span className="felt-hjelp">
                  Leverandørene sender til org.nr. {orgnr(data.orgnr)}. Fakturaene kommer under Fakturaer → Innkommende som PDF, og de som har tilgang til fakturaene,
                  får e-post når det kommer en ny.
                </span>
              </span>
            </label>
            {!data.mottak && data.tar_imot && data.mottak_status !== "venter" && (
              <p className="liten dempet">
                Selskapet står som mottaker av EHF hos Recommand, men fakturaene hentes ikke hit. Slå på «Ta imot» for å få dem under Innkommende.
              </p>
            )}
            {data.mottak && data.mottak_status === "venter" && (
              <div className="melding info" role="status">
                <span className="spinner" /> Melder selskapet inn som mottaker hos Recommand …
              </div>
            )}
            {data.mottak && data.mottak_status === "aktiv" && (
              <p className="liten">
                <span className="merke merke-ok">Tar imot</span> Selskapet står som mottaker av EHF hos Recommand. <Link to="/innkommende">Se innkommende fakturaer</Link>
              </p>
            )}
            {data.mottak_status === "feil" && (
              <div className="melding feil">
                {data.mottak ? "Kunne ikke melde selskapet inn som mottaker" : "Kunne ikke melde selskapet ut som mottaker"}: {data.mottak_feil}{" "}
                <button type="button" className="lenke" disabled={h.opptatt || !meg?.mfa} onClick={() => void provIgjen()}>
                  Prøv igjen
                </button>
              </div>
            )}
            {!data.mottak && data.mottak_status === "venter" && (
              <div className="melding info" role="status">
                <span className="spinner" /> Melder selskapet ut som mottaker hos Recommand …
              </div>
            )}
          </fieldset>
          {!meg?.mfa && <div className="melding info">Du må være logget inn med passkey eller kode fra autentiseringsappen for å endre EHF.</div>}
        </div>
      ) : (
        <p>EHF er ikke koblet til. Fakturaene sendes på e-post, og dere tar ikke imot EHF her.</p>
      )}

      {skjema ? (
        <form onSubmit={koble} className="ehf-skjema">
          <p className="liten">
            Lag en API-nøkkel med <strong>Basic auth</strong> under API keys hos Recommand, og lim inn nøkkel-ID og hemmelighet her. Selskapet med organisasjonens org.nr.
            må være lagt inn hos Recommand med identifikatoren 0192. Steg for steg: se {veiledning}.
          </p>
          <label>
            Nøkkel-ID
            <HemmeligFelt required verdi={skjema.nokkel_id} endre={(v) => settSkjema({ ...skjema, nokkel_id: v })} />
          </label>
          <label>
            Hemmelighet
            <HemmeligFelt required verdi={skjema.hemmelighet} endre={(v) => settSkjema({ ...skjema, hemmelighet: v })} />
            <span className="felt-hjelp">Lagres kryptert og vises ikke igjen. Nøkkelen sjekkes mot Recommand før den lagres.</span>
          </label>
          {!meg?.mfa && <div className="melding info">Du må være logget inn med passkey eller kode fra autentiseringsappen for å koble til.</div>}
          <Feil melding={h.feil} />
          <div className="knapper">
            <button className="primar" disabled={h.opptatt}>
              {h.opptatt ? "Sjekker nøkkelen …" : "Koble til"}
            </button>
            <button type="button" className="lenke" onClick={() => (settSkjema(null), h.settFeil(null))}>
              Avbryt
            </button>
          </div>
        </form>
      ) : (
        <>
          <Feil melding={h.feil} />
          <div className="knapper">
            <button type="button" className={data.tilkoblet ? undefined : "primar"} onClick={() => settSkjema({ nokkel_id: "", hemmelighet: "" })}>
              {data.tilkoblet ? "Bytt nøkkel" : "Koble til Recommand"}
            </button>
            {data.tilkoblet && (
              <button type="button" className="fare" onClick={kobleFra} disabled={h.opptatt}>
                Koble fra
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
