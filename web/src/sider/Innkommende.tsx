// Fakturaer → Innkommende: EHF-fakturaene og kreditnotaene leverandørene har sendt over Peppol
// (server/src/ehfMottak.ts og innkommendeRuter.ts). Organisasjonen slår på mottak under
// Innstillinger → Faktura → EHF. En faktura er ny til noen har åpnet den; da lyser merket på fanen
// og på Fakturaer i menyen. Ubetalte fakturaer har et merke til noen merker dem som betalt.
//
// Kreditnotaene kobles av seg selv til fakturaene de krediterer (0150_innkommende_kreditering.sql):
// en faktura som er kreditert i sin helhet, er kreditert og ikke ubetalt, og en som er kreditert
// delvis, har resten igjen å betale. De som kan registrere betalinger, kobler og fjerner koblinger
// for hånd når det ikke traff.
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
  // Fakturaen: det kreditnotaene krediterer av den. Kreditnotaen: det den krediterer av fakturaene.
  kreditert: number;
};
// En kobling: den andre (kreditnotaen eller fakturaen), og beløpet som krediteres.
type Kobling = {
  id: string;
  type: "faktura" | "kreditnota";
  fakturanummer: string | null;
  fakturadato: string | null;
  dokument_belop: number;
  belop: number;
  automatisk: boolean;
  av: string | null;
};
// Det som kan kobles for hånd, med det som er ledig (igjen av fakturaen, eller ikke koblet av kreditnotaen).
type Kandidat = {
  id: string;
  type: "faktura" | "kreditnota";
  fakturanummer: string | null;
  fakturadato: string | null;
  belop: number;
  betalt: string | null;
  ledig: number;
  viser_til: boolean;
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
  krediteringer: Kobling[];
  kandidater: Kandidat[];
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

const sum = (n: number, valuta: string) => `${kr(n)} ${valuta === "NOK" ? "kr" : valuta}`;
const rund = (n: number) => Math.round(n * 100) / 100;
type Belop = { type: string; belop: number; kreditert: number; betalt: string | null };

// Kreditert i sin helhet: kreditnotaene dekker hele fakturaen, så det er ingenting å betale.
export const helKreditert = (f: Belop) => f.type === "faktura" && f.kreditert > 0 && f.kreditert >= f.belop;
// Ubetalt: en faktura som ikke er betalt og ikke er kreditert i sin helhet (som tellingen i API-et).
export const erUbetalt = (f: Belop) => f.type === "faktura" && !f.betalt && !helKreditert(f);
// Det som står igjen å betale når kreditnotaene er trukket fra.
export const aBetale = (f: Belop) => (f.kreditert > 0 ? Math.max(0, rund(f.belop - f.kreditert)) : f.belop);
// Det som er ledig: igjen å kreditere av fakturaen, eller ikke koblet av kreditnotaen.
const ledig = (f: Belop) => Math.max(0, rund(f.type === "faktura" ? f.belop - f.kreditert : Math.abs(f.belop) - f.kreditert));

// Merket for betalingen: kreditnota, betalt, kreditert, forfalt eller ubetalt.
export function betalingsmerke(f: Belop & { forfallsdato: string | null }) {
  if (f.type === "kreditnota") return { tekst: "Kreditnota", klasse: "merke-noytral" };
  if (f.betalt) return { tekst: "Betalt", klasse: "merke-ok" };
  if (helKreditert(f)) return { tekst: "Kreditert", klasse: "merke-noytral" };
  if (f.forfallsdato && f.forfallsdato < iDag()) return { tekst: "Forfalt", klasse: "merke-fare" };
  return { tekst: "Ubetalt", klasse: "merke-advarsel" };
}

// Merket for krediteringen ved siden av: delvis kreditert (eller kreditert, når fakturaen også er
// betalt), og kreditnotaen som ikke er koblet til en faktura.
export function kreditmerke(f: Belop) {
  if (f.type === "kreditnota") return f.kreditert > 0 ? null : { tekst: "Ikke koblet", klasse: "merke-noytral" };
  if (!(f.kreditert > 0) || (helKreditert(f) && !f.betalt)) return null;
  return { tekst: helKreditert(f) ? "Kreditert" : "Delvis kreditert", klasse: "merke-noytral" };
}

function Merker({ f }: { f: Rad }) {
  const m = betalingsmerke(f);
  const k = kreditmerke(f);
  return (
    <span className="innkommende-merker">
      {f.ny && <span className="merke merke-info merke-lyser">Ny</span>}
      <span className={`merke ${m.klasse}`}>{m.tekst}</span>
      {k && <span className={`merke ${k.klasse}`}>{k.tekst}</span>}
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
    filter === "ubetalte" ? erUbetalt(f) : filter === "betalte" ? !!f.betalt : filter === "kreditnotaer" ? f.type === "kreditnota" : true,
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
        {valgt && <Detaljer key={valgt} id={valgt} kanBetale={liste.data.kan_betale} endret={() => void liste.last()} apne={apneRad} />}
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

function Detaljer({ id, kanBetale, endret, apne: apneAnnen }: { id: string; kanBetale: boolean; endret: () => void; apne: (id: string) => void }) {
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
  const km = kreditmerke(f);
  const hel = helKreditert(f);
  const rest = aBetale(f);
  // Etter at en kobling er laget eller fjernet: fakturaen, lista og merkene i menyen på nytt.
  const koblingEndret = () => {
    void d.last();
    endret();
    innkommendeEndret();
  };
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
        <p className="innkommende-merker innkommende-merker-detalj">
          <span className={`merke ${m.klasse}`}>{m.tekst}</span>
          {km && <span className={`merke ${km.klasse}`}>{km.tekst}</span>}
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
              {f.kreditert > 0 && (
                <>
                  <div>
                    <dt>Fakturabeløp</dt>
                    <dd>{sum(f.belop, f.valuta)}</dd>
                  </div>
                  <div>
                    <dt>Kreditert</dt>
                    <dd>− {sum(Math.min(f.kreditert, f.belop), f.valuta)}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>Å betale</dt>
                <dd>
                  {hel ? (
                    <strong>Ingenting, kreditert i sin helhet</strong>
                  ) : (
                    <>
                      <strong>{sum(rest, f.valuta)}</strong> <Kopier verdi={rest.toFixed(2).replace(".", ",")} navn="beløpet" />
                    </>
                  )}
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
              ) : hel ? null : (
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
        <Feil melding={h.feil} />
        <Kreditering key={`${f.kreditert}-${f.krediteringer.length}`} f={f} kanBetale={kanBetale} apne={apneAnnen} endret={koblingEndret} />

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

// Koblingene mellom kreditnotaen og fakturaene: hva som er kreditert, av hvem, og (for dem som kan
// registrere betalinger) koble til en annen eller fjerne en kobling som er feil.
function Kreditering({ f, kanBetale, apne, endret }: { f: Detalj; kanBetale: boolean; apne: (id: string) => void; endret: () => void }) {
  const { org } = useKonto();
  const sti = `/org/${org!.id}/innkommende/${f.id}`;
  const h = useHandling();
  const kreditnota = f.type === "kreditnota";
  const igjen = ledig(f);
  const maksFor = (k: Kandidat | undefined) => (k ? rund(Math.min(k.ledig, igjen)) : 0);
  // Skjemaet er åpent for en kreditnota som ikke er koblet; ellers bak en knapp.
  const [apent, settApent] = useState(kreditnota && f.kreditert === 0);
  const [med, settMed] = useState(f.kandidater[0]?.id ?? "");
  const valgt = f.kandidater.find((k) => k.id === med) ?? f.kandidater[0];
  const maks = maksFor(valgt);
  const [tekst, settTekst] = useState(maks ? maks.toFixed(2).replace(".", ",") : "");
  const velg = (id: string) => {
    settMed(id);
    settTekst(maksFor(f.kandidater.find((k) => k.id === id)).toFixed(2).replace(".", ","));
  };
  const tall = Number(tekst.replace(/[\s\u00a0]/g, "").replace(",", "."));
  const kanKobles = kanBetale && f.kandidater.length > 0;
  if (!kreditnota && f.krediteringer.length === 0 && !kanKobles) return null;

  const navn = (k: { type: string; fakturanummer: string | null }) => `${k.type === "kreditnota" ? "Kreditnota" : "Faktura"} ${k.fakturanummer ?? "uten nummer"}`;
  const koble = async () => {
    const ok = await h.kjor(async () => {
      await api("POST", `${sti}/kobling`, { med: valgt!.id, belop: tall });
      return true;
    });
    if (ok) endret();
  };
  const fjern = async (k: Kobling) => {
    if (!confirm(`Fjerne koblingen til ${navn(k).toLowerCase()}? ${kreditnota ? "Fakturaen" : "Denne fakturaen"} får beløpet igjen å betale.`)) return;
    const ok = await h.kjor(async () => {
      await api("DELETE", `${sti}/kobling/${k.id}`);
      return true;
    });
    if (ok) endret();
  };

  const liste = f.krediteringer.length > 0 && (
    <ul className="innkommende-koblinger">
      {f.krediteringer.map((k) => (
        <li key={k.id}>
          <button type="button" className="lenke" onClick={() => apne(k.id)}>
            {navn(k)}
          </button>
          {k.fakturadato ? ` fra ${dato(k.fakturadato)}` : ""}: <strong>{sum(k.belop, f.valuta)}</strong>
          <span className="dempet liten"> · {k.automatisk ? "koblet av seg selv" : `koblet av ${k.av ?? "en bruker"}`}</span>
          {kanBetale && (
            <>
              {" "}
              <button type="button" className="lenke liten" disabled={h.opptatt} onClick={() => void fjern(k)}>
                Fjern
              </button>
            </>
          )}
        </li>
      ))}
    </ul>
  );

  return (
    <div className={kreditnota ? "innkommende-betaling innkommende-kreditering" : "innkommende-kreditering"}>
      {kreditnota ? (
        <>
          <h3>Kreditering</h3>
          <dl className="innkommende-felt">
            <div>
              <dt>Kreditert</dt>
              <dd>
                <strong>{sum(Math.abs(f.belop), f.valuta)}</strong>
              </dd>
            </div>
            <div>
              <dt>Krediterer</dt>
              <dd>
                {liste || (
                  <>
                    Ikke koblet til en faktura.
                    {kanBetale && f.kandidater.length === 0 && <span className="dempet"> Ingen fakturaer fra {f.leverandor} har noe igjen å kreditere.</span>}
                  </>
                )}
              </dd>
            </div>
            {f.kreditert > 0 && igjen > 0 && (
              <div>
                <dt>Ikke koblet</dt>
                <dd>{sum(igjen, f.valuta)}</dd>
              </div>
            )}
          </dl>
        </>
      ) : (
        liste && (
          <>
            <h3>Kreditnotaer</h3>
            {liste}
          </>
        )
      )}
      {kanKobles &&
        (apent ? (
          <div className="innkommende-koble">
            <label>
              {kreditnota ? "Faktura" : "Kreditnota"}
              <select value={valgt?.id ?? ""} onChange={(e) => velg(e.target.value)}>
                {f.kandidater.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.fakturanummer ?? "Uten nummer"}
                    {k.fakturadato ? ` (${dato(k.fakturadato)})` : ""} – {sum(k.ledig, f.valuta)} {k.type === "faktura" ? "igjen" : "ikke koblet"}
                    {k.betalt ? ", betalt" : ""}
                    {k.viser_til ? (kreditnota ? " · kreditnotaen viser til denne" : " · viser til denne fakturaen") : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Beløp
              <input inputMode="decimal" value={tekst} onChange={(e) => settTekst(e.target.value)} aria-describedby={`maks-${f.id}`} />
            </label>
            <button type="button" className="primar" disabled={h.opptatt || !(tall > 0) || tall > maks} onClick={() => void koble()}>
              Koble
            </button>
            <p className="dempet liten" id={`maks-${f.id}`}>
              Høyst {sum(maks, f.valuta)}.
            </p>
          </div>
        ) : (
          <button type="button" className="lenke" onClick={() => settApent(true)}>
            {kreditnota ? "Koble til en faktura" : "Koble til en kreditnota"}
          </button>
        ))}
      <Feil melding={h.feil} />
    </div>
  );
}
