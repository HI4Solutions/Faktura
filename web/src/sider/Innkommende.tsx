// Fakturaer → Innkommende: EHF-fakturaene og kreditnotaene leverandørene har sendt over Peppol
// (server/src/ehfMottak.ts og innkommendeRuter.ts). Organisasjonen slår på mottak under
// Innstillinger → Faktura → EHF. En faktura er ny til noen har åpnet den; da lyser merket på fanen
// og på Fakturaer i menyen. Ubetalte fakturaer har et merke til noen merker dem som betalt.
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, hent } from "../api";
import { Dialog, Feil, Laster, Tom, useData, useHandling, useSmal } from "../felles";
import { dato, iDag, kontonummer, kr, orgnr } from "../format";
import { erAdmin, useKonto } from "../konto";
import { Fakturafaner } from "../fakturameny";
import { IkonFaktura } from "../ikoner";
import { innkommendeEndret } from "../innkommendeAntall";

type Rad = {
  id: string;
  type: "faktura" | "kreditnota";
  leverandor: string;
  leverandor_orgnr: string | null;
  fakturanummer: string | null;
  fakturadato: string | null;
  forfallsdato: string | null;
  valuta: string;
  belop: number;
  kid: string | null;
  kontonr: string | null;
  mottatt: string;
  ny: boolean;
  betalt: string | null;
  har_pdf: boolean;
  vedlegg: number;
};
type Liste = {
  nye: number;
  ubetalte: number;
  forfalte: number;
  fakturaer: Rad[];
  mottak: { tilkoblet: boolean; paa: boolean; hentet?: string | null; forsokt?: string | null; feil?: string | null };
  kan_betale: boolean;
};
type Detalj = Omit<Rad, "vedlegg"> & {
  avsender: string | null;
  mva: number | null;
  bic: string | null;
  referanse: string | null;
  bestillingsnummer: string | null;
  merknad: string | null;
  krediterer: string | null;
  linjer: { beskrivelse: string; antall: number; enhet: string | null; pris: number; belop: number; mva_sats: number | null }[];
  vedlegg: { n: number; navn: string; type: string; storrelse: number; lagret: boolean }[];
  pdf_kilde: "vedlagt" | "recommand" | "laget" | null;
  har_xml: boolean;
  betalt_av_navn: string | null;
};

// --- Hjelpere ---------------------------------------------------------------------------------

const belop = (f: { belop: number; valuta: string }) => `${kr(f.belop)}${f.valuta === "NOK" ? "" : ` ${f.valuta}`}`;
const kontoTekst = (k: string | null) => (k && /^\d{11}$/.test(k) ? kontonummer(k) : (k ?? ""));
const klokka = new Intl.DateTimeFormat("nb-NO", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Oslo" });
const osloDato = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" });
// Tidspunktene fra databasen har mikrosekunder, som ikke alle nettlesere leser.
const somDato = (iso: string) => new Date(iso.replace(/(\.\d{3})\d+/, "$1"));
function naar(iso: string) {
  const t = somDato(iso);
  const d = osloDato.format(t);
  return d === iDag() ? `i dag kl. ${klokka.format(t)}` : `${dato(d)} kl. ${klokka.format(t)}`;
}

// Merket for betalingen: kreditnota, betalt, forfalt eller ubetalt.
export function betalingsmerke(f: { type: string; betalt: string | null; forfallsdato: string | null }) {
  if (f.type === "kreditnota") return { tekst: "Kreditnota", klasse: "merke-noytral" };
  if (f.betalt) return { tekst: "Betalt", klasse: "merke-ok" };
  if (f.forfallsdato && f.forfallsdato < iDag()) return { tekst: "Forfalt", klasse: "merke-fare" };
  return { tekst: "Ubetalt", klasse: "merke-advarsel" };
}

function Merker({ f }: { f: Rad }) {
  const m = betalingsmerke(f);
  return (
    <span className="innkommende-merker">
      {f.ny && <span className="merke merke-info merke-lyser">Ny</span>}
      <span className={`merke ${m.klasse}`}>{m.tekst}</span>
    </span>
  );
}

function Kopier({ verdi, navn }: { verdi: string; navn: string }) {
  const [kopiert, settKopiert] = useState(false);
  return (
    <button
      type="button"
      className="lenke liten"
      aria-label={`Kopier ${navn}`}
      onClick={async () => {
        await navigator.clipboard?.writeText(verdi).catch(() => undefined);
        settKopiert(true);
        window.setTimeout(() => settKopiert(false), 1500);
      }}
    >
      {kopiert ? "Kopiert" : "Kopier"}
    </button>
  );
}

// Åpner en fil med en signert lenke: PDF-en i en ny fane, resten lastes ned.
async function apne(sti: string, vis: boolean) {
  const vindu = vis ? window.open("", "_blank") : null;
  try {
    const { url } = await hent<{ url: string }>(sti);
    if (vindu) vindu.location.href = url;
    else {
      const a = document.createElement("a");
      a.href = url;
      a.rel = "noopener";
      a.click();
    }
  } catch (e) {
    vindu?.close();
    throw e;
  }
}

// --- Siden ------------------------------------------------------------------------------------

const FILTRE: [string, string][] = [
  ["", "Alle"],
  ["ubetalte", "Ubetalte"],
  ["betalte", "Betalte"],
  ["kreditnotaer", "Kreditnotaer"],
];

export function Innkommende() {
  const { org } = useKonto();
  const [sok, settSok] = useSearchParams();
  const liste = useData(() => hent<Liste>(`/org/${org!.id}/innkommende`), [org?.id], { oppdater: true });
  const h = useHandling();
  const [bestilt, settBestilt] = useState<string | null>(null);
  const smal = useSmal();
  const valgt = sok.get("id");
  const filter = sok.get("vis") ?? "";
  const sett = (k: string, v: string | null) => {
    const neste = new URLSearchParams(sok);
    if (v) neste.set(k, v);
    else neste.delete(k);
    settSok(neste, { replace: true });
  };
  // Etter «Se etter nye»: hent lista igjen om litt, når workeren har sett etter.
  useEffect(() => {
    if (!bestilt) return;
    const t = window.setTimeout(() => {
      void liste.last();
      innkommendeEndret();
    }, 15_000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bestilt]);

  const topp = (
    <>
      <div className="topp">
        <h1>Fakturaer</h1>
        {liste.data?.mottak.paa && (
          <div className="knapper">
            <button
              type="button"
              disabled={h.opptatt}
              onClick={async () => {
                const r = await h.kjor(() => api<{ bestilt: boolean }>("POST", `/org/${org!.id}/innkommende/hent`));
                if (r) settBestilt(r.bestilt ? "Ser etter nye EHF-fakturaer nå. Lista oppdateres om litt." : "Det ble nettopp sett etter nye. Prøv igjen om et minutt.");
              }}
            >
              Se etter nye
            </button>
          </div>
        )}
      </div>
      <Fakturafaner valgt="innkommende" />
    </>
  );
  if (liste.feil)
    return (
      <>
        {topp}
        <Feil melding={liste.feil} />
      </>
    );
  if (!liste.data)
    return (
      <>
        {topp}
        <Laster />
      </>
    );
  const { fakturaer, mottak, nye, ubetalte } = liste.data;
  const rader = fakturaer.filter((f) =>
    filter === "ubetalte" ? f.type === "faktura" && !f.betalt : filter === "betalte" ? !!f.betalt : filter === "kreditnotaer" ? f.type === "kreditnota" : true,
  );
  const apneRad = (id: string) => sett("id", id);

  return (
    <>
      {topp}
      <Mottaksstatus mottak={mottak} admin={erAdmin(org)} />
      {bestilt && (
        <div className="melding info" role="status">
          {bestilt}
        </div>
      )}
      <Feil melding={h.feil} />
      {fakturaer.length === 0 ? (
        mottak.paa && (
          <div className="kort">
            <Tom ikon={<IkonFaktura />} tittel="Ingen EHF-fakturaer ennå">
              <span>Når leverandørene sender EHF til organisasjonen, kommer fakturaene hit, og dere får e-post om dem.</span>
            </Tom>
          </div>
        )
      ) : (
        <>
          <p className="dempet liten innkommende-tall">
            {fakturaer.length === 1 ? "1 faktura" : `${fakturaer.length} fakturaer`}
            {nye > 0 && `, ${nye} ny${nye === 1 ? "" : "e"}`}
            {ubetalte > 0 && `, ${ubetalte} ubetalt${ubetalte === 1 ? "" : "e"}`}.
          </p>
          <div className="faner innkommende-filtre" role="tablist" aria-label="Vis">
            {FILTRE.map(([v, t]) => (
              <button key={v} type="button" role="tab" aria-selected={filter === v} className={filter === v ? "valgt" : ""} onClick={() => sett("vis", v || null)}>
                {t}
              </button>
            ))}
          </div>
          {smal ? (
            <div className="kort liste">
              {rader.map((f) => (
                <button key={f.id} type="button" className={`liste-rad${f.ny ? " ulest" : ""}`} onClick={() => apneRad(f.id)}>
                  <span className="linje">
                    <span className="tittel">{f.leverandor}</span>
                    <span className="belop">{belop(f)}</span>
                  </span>
                  <span className="linje">
                    <span className="under">
                      {f.fakturanummer ? `Nr. ${f.fakturanummer}` : "Uten nummer"}
                      {f.type === "faktura" && f.forfallsdato ? ` · forfall ${dato(f.forfallsdato)}` : ""}
                    </span>
                    <Merker f={f} />
                  </span>
                </button>
              ))}
              {rader.length === 0 && <p className="dempet" style={{ padding: "16px" }}>Ingen fakturaer her.</p>}
            </div>
          ) : (
            <div className="kort tabell">
              <table>
                <thead>
                  <tr>
                    <th>Leverandør</th>
                    <th>Nr.</th>
                    <th>Dato</th>
                    <th>Forfall</th>
                    <th className="hoyre">Beløp</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rader.map((f) => (
                    <tr key={f.id} className={`klikkbar${f.ny ? " ulest" : ""}`} onClick={() => apneRad(f.id)}>
                      <td>{f.leverandor}</td>
                      <td>{f.fakturanummer ?? "–"}</td>
                      <td>{dato(f.fakturadato ?? f.mottatt)}</td>
                      <td>{f.type === "faktura" ? dato(f.forfallsdato) : ""}</td>
                      <td className="tall">{belop(f)}</td>
                      <td>
                        <Merker f={f} />
                      </td>
                    </tr>
                  ))}
                  {rader.length === 0 && (
                    <tr>
                      <td colSpan={6} className="dempet">
                        Ingen fakturaer her.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <Dialog apen={!!valgt} lukk={() => sett("id", null)} tittel={fakturaer.find((f) => f.id === valgt)?.leverandor ?? "Faktura"} bred>
        {valgt && <Detaljer key={valgt} id={valgt} kanBetale={liste.data.kan_betale} endret={() => void liste.last()} />}
      </Dialog>
    </>
  );
}

function Mottaksstatus({ mottak, admin }: { mottak: Liste["mottak"]; admin: boolean }) {
  const innstillinger = admin ? (
    <Link to="/innstillinger?fane=faktura&del=ehf">Innstillinger → Faktura → EHF</Link>
  ) : (
    "Innstillinger → Faktura → EHF (eier eller administrator)"
  );
  if (!mottak.tilkoblet)
    return (
      <div className="kort">
        <Tom ikon={<IkonFaktura />} tittel="Ta imot EHF-fakturaer her">
          <span>
            Koble organisasjonen til Recommand og slå på «Ta imot» under {innstillinger}. Da kommer EHF-fakturaene fra leverandørene hit som PDF, og
            dere får e-post når det kommer en ny.
          </span>
        </Tom>
      </div>
    );
  if (!mottak.paa)
    return (
      <div className="melding info">
        Mottak av EHF er ikke slått på, så nye EHF-fakturaer kommer ikke hit. Slå det på under {innstillinger}.
      </div>
    );
  return (
    <>
      <p className="dempet liten">
        EHF-fakturaene fra leverandørene kommer hit. Det ses etter nye hvert tiende minutt{mottak.hentet ? `, sist ${naar(mottak.hentet)}` : ""}.
      </p>
      {mottak.feil && <div className="melding feil">Siste henting: {mottak.feil}</div>}
    </>
  );
}

function Detaljer({ id, kanBetale, endret }: { id: string; kanBetale: boolean; endret: () => void }) {
  const { org } = useKonto();
  const sti = `/org/${org!.id}/innkommende/${id}`;
  const d = useData(() => hent<Detalj>(sti), [sti]);
  const pdf = useData(() => (d.data?.har_pdf ? hent<{ url: string }>(`${sti}/pdf`) : Promise.resolve(null)), [sti, d.data?.har_pdf]);
  const h = useHandling();
  const [betaltDato, settBetaltDato] = useState(iDag());
  const smal = useSmal();

  // Åpnet: ikke ny lenger.
  useEffect(() => {
    if (!d.data?.ny) return;
    void api("POST", `${sti}/sett`)
      .then(() => {
        endret();
        innkommendeEndret();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.data?.ny, sti]);

  if (d.feil) return <Feil melding={d.feil} />;
  if (!d.data) return <Laster />;
  const f = d.data;
  const betal = async (dato: string | null) => {
    const r = await h.kjor(() => api<{ betalt: string | null }>("POST", `${sti}/betalt`, { dato }));
    if (r) {
      d.settData({ ...f, betalt: r.betalt, betalt_av_navn: r.betalt ? "deg" : null });
      endret();
      innkommendeEndret();
    }
  };
  const m = betalingsmerke(f);
  const felt: [string, string | null][] = [
    ["Leverandør", `${f.leverandor}${f.leverandor_orgnr ? ` (org.nr. ${orgnr(f.leverandor_orgnr)})` : ""}`],
    [f.type === "kreditnota" ? "Kreditnota" : "Fakturanummer", f.fakturanummer],
    ["Fakturadato", f.fakturadato ? dato(f.fakturadato) : null],
    ["Krediterer faktura", f.krediterer],
    ["Deres referanse", f.referanse],
    ["Bestillingsnummer", f.bestillingsnummer],
    ["Mottatt", naar(f.mottatt)],
  ];

  return (
    <div className="innkommende-detalj">
      <div className="innkommende-info">
        <p>
          <span className={`merke ${m.klasse}`}>{m.tekst}</span>
          {f.betalt && (
            <span className="dempet liten">
              {" "}
              {dato(f.betalt)}
              {f.betalt_av_navn ? ` av ${f.betalt_av_navn}` : ""}
            </span>
          )}
        </p>
        <dl className="innkommende-felt">
          {felt
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>

        {f.type === "faktura" && (
          <div className="innkommende-betaling">
            <h3>Betaling</h3>
            <dl className="innkommende-felt">
              <div>
                <dt>Å betale</dt>
                <dd>
                  <strong>
                    {belop(f)} {f.valuta === "NOK" ? "kr" : ""}
                  </strong>{" "}
                  <Kopier verdi={f.belop.toFixed(2).replace(".", ",")} navn="beløpet" />
                </dd>
              </div>
              {f.forfallsdato && (
                <div>
                  <dt>Forfall</dt>
                  <dd>{dato(f.forfallsdato)}</dd>
                </div>
              )}
              {f.kontonr && (
                <div>
                  <dt>{/^\d{11}$/.test(f.kontonr) ? "Kontonummer" : "Konto (IBAN)"}</dt>
                  <dd>
                    {kontoTekst(f.kontonr)} <Kopier verdi={f.kontonr} navn="kontonummeret" />
                  </dd>
                </div>
              )}
              {f.bic && !/^\d{11}$/.test(f.kontonr ?? "") && (
                <div>
                  <dt>BIC</dt>
                  <dd>{f.bic}</dd>
                </div>
              )}
              {f.kid && (
                <div>
                  <dt>KID</dt>
                  <dd>
                    {f.kid} <Kopier verdi={f.kid} navn="KID" />
                  </dd>
                </div>
              )}
            </dl>
            {kanBetale &&
              (f.betalt ? (
                <button type="button" className="lenke" disabled={h.opptatt} onClick={() => betal(null)}>
                  Ikke betalt likevel
                </button>
              ) : (
                <div className="innkommende-betal">
                  <label>
                    Betalt
                    <input type="date" value={betaltDato} max={iDag()} onChange={(e) => settBetaltDato(e.target.value)} />
                  </label>
                  <button type="button" className="primar" disabled={h.opptatt || !betaltDato} onClick={() => betal(betaltDato)}>
                    Merk som betalt
                  </button>
                </div>
              ))}
          </div>
        )}
        {f.type === "kreditnota" && (
          <p>
            Kreditert: <strong>{belop(f)}</strong>
            {f.valuta === "NOK" ? " kr" : ""}
          </p>
        )}
        <Feil melding={h.feil} />

        {f.linjer.length > 0 && (
          <details className="innkommende-linjer">
            <summary>{f.linjer.length === 1 ? "1 linje" : `${f.linjer.length} linjer`}</summary>
            <table>
              <tbody>
                {f.linjer.map((l, i) => (
                  <tr key={i}>
                    <td>{l.beskrivelse || "–"}</td>
                    <td className="tall">{l.antall.toLocaleString("nb-NO")}</td>
                    <td className="tall">{kr(l.belop)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
        {f.merknad && <p className="innkommende-merknad">{f.merknad}</p>}

        <div className="knapper">
          {f.har_pdf && (
            <button type="button" onClick={() => void h.kjor(() => apne(`${sti}/pdf`, true))}>
              Åpne PDF
            </button>
          )}
          {f.har_xml && (
            <button type="button" className="lenke" onClick={() => void h.kjor(() => apne(`${sti}/xml`, false))}>
              Last ned EHF-fila
            </button>
          )}
        </div>
        {f.vedlegg.length > 0 && (
          <div className="innkommende-vedlegg">
            <h3>Vedlegg</h3>
            <ul>
              {f.vedlegg.map((v) => (
                <li key={v.n}>
                  {v.lagret ? (
                    <button type="button" className="lenke" onClick={() => void h.kjor(() => apne(`${sti}/vedlegg/${v.n}`, false))}>
                      {v.navn}
                    </button>
                  ) : (
                    <span className="dempet">{v.navn} (for stort til å lagres)</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {f.pdf_kilde === "laget" && (
          <p className="dempet liten">Leverandøren la ikke ved en PDF, så Admin Konsoll har laget den fra EHF-fila. Det er EHF-fila som er fakturaen.</p>
        )}
      </div>
      {f.har_pdf && !smal && (
        <div className="innkommende-pdf">
          {pdf.data ? <iframe src={pdf.data.url} title={`PDF: ${f.leverandor}`} /> : pdf.feil ? <Feil melding={pdf.feil} /> : <Laster />}
        </div>
      )}
    </div>
  );
}
