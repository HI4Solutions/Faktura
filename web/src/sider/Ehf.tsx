// EHF: organisasjonen bruker den felles kontoen (MedInnova AS' konto hos Recommand, standardvalget),
// eller kobler til sin egen konto hos Recommand med en API-nøkkel (Basic auth). På den felles kontoen
// melder workeren organisasjonen inn, og en som kan signere for den, tar ID-sjekken hos Recommand
// (server/src/ehfFelles.ts). En egen hemmelighet sendes til serveren én gang, lagres kryptert og
// vises aldri igjen. Organisasjonen velger om den sender EHF, tar imot EHF (fakturaene kommer under
// Fakturaer → Innkommende), eller begge deler. Mottaket meldes inn hos Recommand av workeren
// (server/src/ehfMottak.ts).
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, hent } from "../api";
import { nettsted } from "../blankett";
import { Feil, useData, useHandling } from "../felles";
import { dato, kr, orgnr } from "../format";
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
  // felles: den felles kontoen; egen: organisasjonens egen konto hos Recommand.
  konto?: "felles" | "egen" | null;
  felles_status?: "registrerer" | "id_sjekk" | "klar" | "feil" | null;
  felles_feil?: string | null;
  id_sjekk_url?: string | null;
  felles_tilgjengelig?: boolean;
  // Bruken denne måneden på den felles kontoen (sendt og mottatt), med kvoten og prisen over den.
  bruk?: { maaned: string; ut: number; inn: number; kvote: number; pris_over_kvote: number } | null;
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
  // Valgene før den felles kontoen slås på.
  const [valg, settValg] = useState({ sender: true, mottak: true });
  const [kopiert, settKopiert] = useState(false);
  const h = useHandling();
  const felles = data?.tilkoblet && data.konto === "felles";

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
  // Den felles kontoen: mens workeren melder organisasjonen inn (hvert tredje sekund, høyst to
  // minutter), og mens ID-sjekken venter (hvert 15. sekund, høyst en halvtime; serveren ser etter hos
  // Recommand høyst én gang i minuttet).
  const fellesVenter = felles && (data.felles_status === "registrerer" || data.felles_status === "id_sjekk") ? data.felles_status : null;
  useEffect(() => {
    if (!fellesVenter) return;
    let ganger = 0;
    const t = window.setInterval(
      () => {
        if (++ganger > (fellesVenter === "registrerer" ? 40 : 120)) return clearInterval(t);
        if (document.visibilityState === "visible") void last();
      },
      fellesVenter === "registrerer" ? 3000 : 15000,
    );
    return () => clearInterval(t);
  }, [fellesVenter, last]);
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

  // Den felles kontoen: slå den på, eller prøv igjen etter en feil.
  async function brukFelles(v: { sender?: boolean; mottak?: boolean } = {}) {
    if (data?.tilkoblet && data.konto === "egen" && !confirm("Bytte til den felles kontoen? Nøkkelen til den egne Recommand-kontoen slettes her, men ikke hos Recommand."))
      return;
    const r = await h.kjor(() => api<Status>("POST", `/org/${org!.id}/ehf/felles`, v));
    if (r) {
      settSkjema(null);
      void last();
    }
  }

  async function nyLenke() {
    const r = await h.kjor(() => api<Status>("POST", `/org/${org!.id}/ehf/felles/id-sjekk`));
    if (r) void last();
  }

  async function kopierLenke(lenke: string) {
    await navigator.clipboard?.writeText(lenke).catch(() => undefined);
    settKopiert(true);
    window.setTimeout(() => settKopiert(false), 2500);
  }

  async function kobleFra() {
    const tekst = felles
      ? "Slutte å bruke EHF? Fakturaene sendes da på e-post, og organisasjonen meldes ut som mottaker av EHF på den felles kontoen. Fakturaene som har kommet, blir liggende under Innkommende."
      : data?.mottak
        ? "Dere tar imot EHF gjennom Recommand. Kobler du fra nå, står selskapet fortsatt som mottaker der, og nye fakturaer blir liggende hos Recommand. Slå av «Ta imot» først hvis dere ikke vil ta imot EHF lenger.\n\nKoble fra likevel? Nøkkelen slettes her, men ikke hos Recommand."
        : "Koble fra EHF? Fakturaene sendes da på e-post. Nøkkelen slettes her, men ikke hos Recommand.";
    if (!confirm(tekst)) return;
    const r = await h.kjor(async () => (await api("DELETE", `/org/${org!.id}/ehf`), true));
    if (r) {
      void last();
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
    if (endring.mottak === true && !confirm(MOTTAK_PAA)) return;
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
  const kanEndre = !h.opptatt && Boolean(meg?.mfa);
  const kreverMfa = !meg?.mfa && <div className="melding info">Du må være logget inn med passkey eller kode fra autentiseringsappen for å endre EHF.</div>;

  // Send og ta imot (begge kontoene).
  const sendOgTaImot = (
    <fieldset className="ehf-valg">
      <legend>Dette bruker dere EHF til</legend>
      <label className="avkryss">
        <input type="checkbox" checked={data.sender !== false} disabled={!kanEndre} onChange={(e) => void velg({ sender: e.target.checked })} />
        <span>
          <strong>Send fakturaer som EHF</strong>
          <span className="felt-hjelp">
            Til kunder som kan ta imot EHF. De andre kundene får e-post som før, og purringer går alltid på e-post. Kopimottakerne og dere selv får en kopi på e-post.
          </span>
        </span>
      </label>
      {data.sender !== false && data.siste_feil && !felles && (
        <div className="melding feil">Siste feil fra Recommand: {data.siste_feil}. Fakturaene gikk på e-post i stedet. Legg inn en ny nøkkel hvis nøkkelen er slettet.</div>
      )}
      <label className="avkryss">
        <input type="checkbox" checked={data.mottak === true} disabled={!kanEndre} onChange={(e) => void velg({ mottak: e.target.checked })} />
        <span>
          <strong>Ta imot EHF-fakturaer</strong>
          <span className="felt-hjelp">
            Leverandørene sender til org.nr. {orgnr(data.orgnr)}. Fakturaene kommer under Fakturaer → Innkommende som PDF, og de som har tilgang til fakturaene, får
            e-post når det kommer en ny.
          </span>
        </span>
      </label>
      {!data.mottak && data.tar_imot && data.mottak_status !== "venter" && (
        <p className="liten dempet">Selskapet står som mottaker av EHF hos Recommand, men fakturaene hentes ikke hit. Slå på «Ta imot» for å få dem under Innkommende.</p>
      )}
      {data.mottak && data.mottak_status === "venter" && (
        <div className="melding info" role="status">
          <span className="spinner" /> Melder selskapet inn som mottaker hos Recommand …
        </div>
      )}
      {data.mottak && data.mottak_status === "aktiv" && (!felles || data.felles_status === "klar") && (
        <p className="liten">
          <span className="merke merke-ok">Tar imot</span> Selskapet står som mottaker av EHF hos Recommand. <Link to="/innkommende">Se innkommende fakturaer</Link>
        </p>
      )}
      {data.mottak_status === "feil" && (
        <div className="melding feil">
          {data.mottak ? "Kunne ikke melde selskapet inn som mottaker" : "Kunne ikke melde selskapet ut som mottaker"}: {data.mottak_feil}{" "}
          <button type="button" className="lenke" disabled={!kanEndre} onClick={() => void provIgjen()}>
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
  );

  // Nøkkelen til en egen konto hos Recommand.
  const nokkelSkjema = skjema && (
    <form onSubmit={koble} className="ehf-skjema">
      <p className="liten">
        Lag en API-nøkkel med <strong>Basic auth</strong> under API keys hos Recommand, og lim inn nøkkel-ID og hemmelighet her. Selskapet med organisasjonens org.nr. må
        være lagt inn hos Recommand med identifikatoren 0192. Steg for steg: se {veiledning}.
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
  );

  // Ikke koblet til: den felles kontoen er standardvalget, en egen konto er et alternativ.
  if (!data.tilkoblet)
    return (
      <div className="kort">
        <h2 style={{ marginTop: 0 }}>EHF (elektronisk faktura)</h2>
        {data.felles_tilgjengelig ? (
          <>
            <p className="dempet liten">
              Send fakturaer som EHF rett inn i kundenes regnskapssystem, og ta imot EHF-fakturaer fra leverandørene under Fakturaer → Innkommende. Admin Konsoll
              sender og tar imot for dere gjennom vår konto hos Recommand (Peppol-aksesspunkt), så dere trenger ingen egen avtale.
            </p>
            {!skjema && (
              <div className="ehf-felles">
                <fieldset className="ehf-valg">
                  <legend>Dette vil dere bruke EHF til</legend>
                  <label className="avkryss">
                    <input type="checkbox" checked={valg.sender} onChange={(e) => settValg({ ...valg, sender: e.target.checked })} />
                    <span>
                      <strong>Send fakturaer som EHF</strong>
                      <span className="felt-hjelp">Til kunder som kan ta imot EHF. De andre får e-post som før.</span>
                    </span>
                  </label>
                  <label className="avkryss">
                    <input type="checkbox" checked={valg.mottak} onChange={(e) => settValg({ ...valg, mottak: e.target.checked })} />
                    <span>
                      <strong>Ta imot EHF-fakturaer</strong>
                      <span className="felt-hjelp">
                        Et org.nr. kan bare ha én mottaker av EHF: tar dere imot EHF et annet sted i dag (for eksempel i regnskapssystemet), kommer fakturaene hit i
                        stedet.
                      </span>
                    </span>
                  </label>
                </fieldset>
                <p className="liten">
                  Peppol-reglene krever at én som kan signere for organisasjonen (daglig leder, styreleder eller prokurist etter Enhetsregisteret), tar en ID-sjekk
                  hos Recommand én gang. Dere får lenken her når organisasjonen er meldt inn, og den kan sendes videre.
                </p>
                {kreverMfa}
                <Feil melding={h.feil} />
                <div className="knapper">
                  <button type="button" className="primar" disabled={!kanEndre || (!valg.sender && !valg.mottak)} onClick={() => void brukFelles(valg)}>
                    {h.opptatt ? "Slår på …" : "Slå på EHF"}
                  </button>
                  <button type="button" className="lenke" onClick={() => (settSkjema({ nokkel_id: "", hemmelighet: "" }), h.settFeil(null))}>
                    Vi har vår egen konto hos Recommand
                  </button>
                </div>
              </div>
            )}
            {nokkelSkjema}
          </>
        ) : (
          <>
            <p className="dempet liten">
              Send fakturaer som EHF, ta imot EHF-fakturaer fra leverandørene, eller begge deler, gjennom organisasjonens egen konto hos Recommand. Slik lager dere
              kontoen og nøkkelen hos Recommand: se {veiledning}.
            </p>
            <p>EHF er ikke koblet til. Fakturaene sendes på e-post, og dere tar ikke imot EHF her.</p>
            {nokkelSkjema ?? (
              <>
                <Feil melding={h.feil} />
                <div className="knapper">
                  <button type="button" className="primar" onClick={() => settSkjema({ nokkel_id: "", hemmelighet: "" })}>
                    Koble til Recommand
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    );

  // Den felles kontoen.
  if (felles) {
    const b = data.bruk;
    const brukt = b ? b.ut + b.inn : 0;
    return (
      <div className="kort">
        <h2 style={{ marginTop: 0 }}>EHF (elektronisk faktura)</h2>
        <div className="ehf-kobling">
          <p>
            {data.felles_status === "klar" ? (
              <span className="merke merke-ok">Klar</span>
            ) : data.felles_status === "feil" ? (
              <span className="merke merke-fare">Feil</span>
            ) : (
              <span className="merke merke-advarsel">{data.felles_status === "id_sjekk" ? "Venter på ID-sjekken" : "Meldes inn"}</span>
            )}{" "}
            <strong>{data.selskap ?? org!.navn}</strong> (org.nr. {orgnr(data.orgnr)}) · den felles kontoen hos Recommand
          </p>

          {data.felles_status === "registrerer" && (
            <div className="melding info" role="status">
              <span className="spinner" /> Melder organisasjonen inn hos Recommand …
            </div>
          )}
          {data.felles_status === "id_sjekk" && (
            <div className="ehf-idsjekk">
              <p>
                <strong>Siste steg: ID-sjekken hos Recommand.</strong> Én som kan signere for organisasjonen (daglig leder, styreleder eller prokurist etter
                Enhetsregisteret), viser legitimasjon én gang. Det tar noen minutter. Er det ikke deg, sender du lenken til den som kan.
              </p>
              {data.id_sjekk_url ? (
                <div className="knapper">
                  <a className="knapp primar" href={data.id_sjekk_url} target="_blank" rel="noopener noreferrer">
                    Start ID-sjekken
                  </a>
                  <button type="button" onClick={() => void kopierLenke(data.id_sjekk_url!)}>
                    {kopiert ? "Kopiert" : "Kopier lenken"}
                  </button>
                  <button type="button" className="lenke" disabled={!kanEndre} onClick={() => void nyLenke()}>
                    Lag en ny lenke
                  </button>
                </div>
              ) : (
                <div className="melding info" role="status">
                  <span className="spinner" /> Lager lenken …
                </div>
              )}
              <p className="liten dempet" role="status">
                Vi ser etter av oss selv, og her står det «Klar» når Recommand har godkjent den. Til da går fakturaene på e-post.
              </p>
            </div>
          )}
          {data.felles_status === "feil" && (
            <div className="melding feil">
              {data.felles_feil ?? "Noe gikk galt hos Recommand."}{" "}
              <button type="button" className="lenke" disabled={!kanEndre} onClick={() => void brukFelles()}>
                Prøv igjen
              </button>
            </div>
          )}
          {data.felles_status === "klar" && (
            <p className="liten">Recommand har godkjent ID-sjekken. Fakturaene sendes og tas imot gjennom den felles kontoen.</p>
          )}

          {sendOgTaImot}

          {b && (
            <p className="liten ehf-bruk">
              Denne måneden: <strong>{b.ut}</strong> sendt og <strong>{b.inn}</strong> mottatt.{" "}
              {brukt <= b.kvote ? (
                <>
                  {brukt} av de {b.kvote} EHF-ene som er med i abonnementet, er brukt.
                </>
              ) : (
                <>
                  {b.kvote} er med i abonnementet; de {brukt - b.kvote} over
                  {b.pris_over_kvote > 0 ? ` koster ${kr(b.pris_over_kvote)} kr stykket, ${kr((brukt - b.kvote) * b.pris_over_kvote)} kr til sammen.` : " er gratis."}
                </>
              )}
            </p>
          )}
          {kreverMfa}
        </div>
        {nokkelSkjema ?? (
          <>
            <Feil melding={h.feil} />
            <div className="knapper">
              <button type="button" className="fare" onClick={kobleFra} disabled={h.opptatt}>
                Slutt å bruke EHF
              </button>
              <button type="button" className="lenke" onClick={() => (settSkjema({ nokkel_id: "", hemmelighet: "" }), h.settFeil(null))}>
                Bruk en egen konto hos Recommand
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // En egen konto hos Recommand.
  return (
    <div className="kort">
      <h2 style={{ marginTop: 0 }}>EHF (elektronisk faktura)</h2>
      <p className="dempet liten">
        Send fakturaer som EHF, ta imot EHF-fakturaer fra leverandørene, eller begge deler, gjennom organisasjonens egen konto hos Recommand. Fakturaene dere sender,
        kommer rett inn i kundens regnskapssystem; de dere tar imot, kommer under Fakturaer → Innkommende som PDF. Slik lager dere kontoen og nøkkelen hos Recommand:
        se {veiledning}.
      </p>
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
            Selskapet er ikke verifisert hos Recommand ennå. Fullfør verifiseringen der (se {veiledning}). Til den er gjort, kan Recommand stoppe sendingen og mottaket.
          </div>
        )}
        {sendOgTaImot}
        {kreverMfa}
      </div>
      {nokkelSkjema ?? (
        <>
          <Feil melding={h.feil} />
          <div className="knapper">
            <button type="button" onClick={() => settSkjema({ nokkel_id: "", hemmelighet: "" })}>
              Bytt nøkkel
            </button>
            {data.felles_tilgjengelig && (
              <button type="button" disabled={!kanEndre} onClick={() => void brukFelles()}>
                Bytt til den felles kontoen
              </button>
            )}
            <button type="button" className="fare" onClick={kobleFra} disabled={h.opptatt}>
              Koble fra
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const MOTTAK_PAA =
  "Ta imot EHF-fakturaer gjennom Recommand?\n\nSelskapet meldes inn som mottaker i Peppol. Et org.nr. kan bare ha én mottaker der: tar dere imot EHF et annet sted i dag (for eksempel i regnskapssystemet), kommer fakturaene hit i stedet.";
