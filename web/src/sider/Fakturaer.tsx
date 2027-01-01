import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, apnePdf, hent, lastNed, type Vedlegg } from "../api";
import { dataEndret, Dialog, EpostlisteFelt, Feil, Laster, tall, tilEpostliste, ugyldigeEposter, useData, useHandling, useSmal } from "../felles";
import { erAdmin, harFunksjon, kanBokfore, kanSkrive, useKonto } from "../konto";
import { dagerMellom, dato, ehfFeil, ehfStatus, epostStatus, fakturaMerke, iDag, intervallTekst, kr, leggTilDager, leggTilMaaneder, linjebelop, orgnr, summer, summerMedMakstak } from "../format";
import { KundeSkjema, ProduktSkjema } from "./Register";
import { AvsenderKonto, useFasteValg } from "./AvsenderKonto";
import { IkonBinders, IkonKopier, IkonKroner, IkonLukk, IkonPluss } from "../ikoner";
import { maaned as maanedTekst } from "../lonn";
import { fraProdukt, gebyrLinjer, harRabatt, lesMakstak, LinjeTabell, medProdukt, NotatFelt, RabattKnapp, tallTekst, tilTallLinjer, tilUtkast, tomLinje, useLinjefeil, type LinjeUtkast } from "../linjer";
import { kundeValg, Sokefelt } from "../sokefelt";
import { VedleggFelt, VedleggListe } from "../vedlegg";
import { AiFaktura, type AiUtkast } from "../ai";
import type { PaaminnelseUtkast } from "./Paaminnelser";
import { Fakturafaner } from "../fakturameny";
import { useHentVedApning } from "./Bank";

// Binders etter kundenavnet i lista når fakturaen har vedlegg.
const HarVedlegg = ({ antall }: { antall?: number }) =>
  antall ? (
    <span className="har-vedlegg" role="img" title={`${antall} vedlegg`} aria-label={`${antall} vedlegg`}>
      <IkonBinders storrelse={14} />
    </span>
  ) : null;

// ---------------------------------------------------------------------------
// Liste
// ---------------------------------------------------------------------------

export function Fakturaliste() {
  const { org } = useKonto();
  const nav = useNavigate();
  // Filteret står i adressen (?status=utstedt), så lenker fra oversikten og varsler treffer riktig fane.
  const [sok, settSok] = useSearchParams();
  const status = sok.get("status") ?? "";
  // Fra kortene på oversikten og varslene: bare de forfalte (under Ubetalt), og fakturaene fra én
  // måned (?maaned=ÅÅÅÅ-MM). De vises som brikker under fanene; en annen fane tar dem bort.
  const forfalt = status === "utstedt" && sok.get("forfalt") === "1";
  const maaned = /^\d{4}-(0[1-9]|1[0-2])$/.test(sok.get("maaned") ?? "") ? sok.get("maaned")! : "";
  const settStatus = (s: string) => settSok(s ? { status: s } : {}, { replace: true });
  const fjern = (navn: string) =>
    settSok(
      (s) => {
        const ny = new URLSearchParams(s);
        ny.delete(navn);
        return ny;
      },
      { replace: true },
    );
  // «Ubetalt» er bare fakturaer; kreditnotaer skal ikke betales og står under «Kreditert».
  const sporring = new URLSearchParams(status === "utstedt" ? { status, type: "faktura" } : status === "kreditert" ? { status, kreditnotaer: "1" } : status ? { status } : {});
  if (forfalt) sporring.set("forfalt", "1");
  if (maaned) sporring.set("maaned", maaned);
  const filter = sporring.toString() ? `?${sporring}` : "";
  const { data, feil, laster, last } = useData(() => hent(`/org/${org!.id}/fakturaer${filter}`), [org?.id, filter], { oppdater: true });
  // Nye innbetalinger fra banken når lista åpnes (lista lastes på nytt når de er hentet).
  useHentVedApning();
  const [sendUtkast, settSendUtkast] = useState(false);
  const utkast = status === "utkast" ? (data ?? []) : [];
  // Utstedt, men ikke sendt til kunden (f.eks. da utsendingen ikke kom i kø). De som ble utstedt de
  // siste ti minuttene, er trolig på vei (ikke_sendt er usann) og står ikke med.
  const ikkeSendt = useData(() => (kanSkrive(org) ? hent<any[]>(`/org/${org!.id}/fakturaer?ikke_sendt=1`) : Promise.resolve([])), [org?.id], { oppdater: true });
  const glemt = (ikkeSendt.data ?? []).filter((f) => f.ikke_sendt);
  const [sendPaaNytt, settSendPaaNytt] = useState(false);

  return (
    <>
      <div className="topp">
        <h1>Fakturaer</h1>
        {kanSkrive(org) && (
          <div className="knapper">
            {harFunksjon(org, "flere") && (
              <Link className="knapp" to="/fakturaer/flere">
                Flere på én gang
              </Link>
            )}
            <Link className="knapp primar" to="/fakturaer/ny">
              <IkonPluss storrelse={16} /> Ny faktura
            </Link>
          </div>
        )}
      </div>
      <Fakturafaner valgt={status} velgStatus={settStatus} />
      {(forfalt || maaned) && (
        <div className="aktive-filtre">
          {forfalt && <Filterbrikke tekst="Forfalt" fjern={() => fjern("forfalt")} />}
          {maaned && <Filterbrikke tekst={`Fakturert i ${maanedTekst(maaned)}`} fjern={() => fjern("maaned")} />}
        </div>
      )}
      {glemt.length > 0 && (
        <div className="melding advarsel med-knapp" role="status">
          <span>{glemt.length === 1 ? "Én faktura er utstedt, men ikke sendt til kunden." : `${glemt.length} fakturaer er utstedt, men ikke sendt til kunden.`}</span>
          <button type="button" onClick={() => settSendPaaNytt(true)}>
            Se og send …
          </button>
        </div>
      )}
      {utkast.length > 0 && kanSkrive(org) && harFunksjon(org, "flere") && (
        <div className="knapper" style={{ marginBottom: 14 }}>
          <button type="button" onClick={() => settSendUtkast(true)}>
            Send flere utkast …
          </button>
        </div>
      )}
      <Feil melding={feil} />
      {laster && !data ? (
        <Laster />
      ) : (
        <Fakturatabell
          rader={data ?? []}
          klikk={(id) => nav(`/fakturaer/${id}`)}
          kopier={kanSkrive(org) ? (id) => nav(`/fakturaer/ny?kopi=${id}`) : undefined}
          betaling={kanBokfore(org)}
        />
      )}
      <Dialog apen={sendPaaNytt} lukk={() => settSendPaaNytt(false)} tittel="Ikke sendt">
        <SendPaaNytt
          fakturaer={glemt}
          ferdig={() => {
            settSendPaaNytt(false);
            void ikkeSendt.last();
            last();
          }}
        />
      </Dialog>
      <Dialog apen={sendUtkast} lukk={() => settSendUtkast(false)} tittel="Send utkast">
        <SendUtkast
          utkast={utkast}
          ferdig={() => {
            settSendUtkast(false);
            last();
          }}
        />
      </Dialog>
    </>
  );
}

// Et filter fra en lenke, som brikke under fanene: trykk for å ta det bort.
function Filterbrikke({ tekst, fjern }: { tekst: string; fjern: () => void }) {
  return (
    <button type="button" className="filterbrikke" onClick={fjern} aria-label={`${tekst}: fjern filteret`} title="Fjern filteret">
      {tekst} <IkonLukk storrelse={14} />
    </button>
  );
}

// Fakturaene som er utstedt, men der utsendingen aldri ble kjørt: send dem på nytt, flere om gangen
// (EHF når kunden kan ta imot det, ellers e-post). Kunder uten e-post og EHF er ikke valgt: fakturaen
// lages, men sendes ikke (legg inn e-posten på kunden først).
function SendPaaNytt({ fakturaer, ferdig }: { fakturaer: any[]; ferdig: () => void }) {
  const { org } = useKonto();
  const kan = (f: any) => Boolean(f.kunde_epost || f.kunde_ehf);
  const [valgt, settValgt] = useState<Set<string>>(() => new Set(fakturaer.filter(kan).map((f) => f.id)));
  const [resultat, settResultat] = useState<{ sendes: number; ikke_sendt: string[] } | null>(null);
  const h = useHandling();
  const valgte = fakturaer.filter((f) => valgt.has(f.id));
  const alle = valgte.length === fakturaer.length && fakturaer.length > 0;
  const n = (x: number) => `${x} ${x === 1 ? "faktura" : "fakturaer"}`;

  async function send() {
    const r = await h.kjor(() => api<{ sendes: number; ikke_sendt: string[] }>("POST", `/org/${org!.id}/fakturaer/send-flere`, { ider: valgte.map((f) => f.id) }));
    if (r) settResultat(r);
  }

  if (resultat)
    return (
      <>
        <div className="melding ok">{n(resultat.sendes)} sendes nå.</div>
        {resultat.ikke_sendt.length > 0 && (
          <div className="melding feil">{n(resultat.ikke_sendt.length)} kom ikke i kø for sending. Prøv igjen, eller åpne dem og trykk «Send på nytt».</div>
        )}
        <div className="knapper">
          <button type="button" className="primar" onClick={ferdig}>
            Ferdig
          </button>
        </div>
      </>
    );

  return (
    <div className="flervalg">
      <p className="liten dempet">Fakturaene er utstedt, men kunden har ikke fått dem (verken e-post eller EHF).</p>
      {fakturaer.length > 1 && (
        <label className="velg-alle">
          <input type="checkbox" checked={alle} onChange={() => settValgt(alle ? new Set() : new Set(fakturaer.map((f) => f.id)))} />
          Velg alle ({fakturaer.length})
        </label>
      )}
      <div className="flervalg-liste">
        {fakturaer.map((f) => (
          <label key={f.id}>
            <input
              type="checkbox"
              checked={valgt.has(f.id)}
              onChange={() =>
                settValgt((v) => {
                  const ny = new Set(v);
                  if (ny.has(f.id)) ny.delete(f.id);
                  else ny.add(f.id);
                  return ny;
                })
              }
            />
            <span>
              <span className="linje">
                <span className="navn">
                  {f.type === "kreditnota" ? "Kreditnota" : "Faktura"} {f.fakturanummer} · {f.kunde_navn}
                </span>
                <span className="belop">{kr(f.sum_inkl_mva)}</span>
              </span>
              <span className="dempet liten">
                {f.fakturadato ? `${dato(f.fakturadato)} · ` : ""}
                {f.kunde_epost ?? (f.kunde_ehf ? "EHF" : "Kunden mangler e-post: fakturaen lages, men sendes ikke (legg inn e-posten på kunden først)")}
              </span>
            </span>
          </label>
        ))}
      </div>
      <Feil melding={h.feil} />
      <div className="knapper">
        <button type="button" className="primar" disabled={!valgte.length || h.opptatt} onClick={send}>
          {h.opptatt ? "Sender …" : `Send ${n(valgte.length)}`}
        </button>
      </div>
    </div>
  );
}

// Send mange utkast samlet. Utkast uten linjer kan ikke sendes.
function SendUtkast({ utkast, ferdig }: { utkast: any[]; ferdig: () => void }) {
  const { org } = useKonto();
  const klare = utkast.filter((u) => u.antall_linjer > 0);
  const [valgt, settValgt] = useState<Set<string>>(() => new Set(klare.map((u) => u.id)));
  const [resultat, settResultat] = useState<{ fakturaer: any[]; ikke_sendt: string[]; hoppet_over: string[] } | null>(null);
  const h = useHandling();
  const valgte = klare.filter((u) => valgt.has(u.id));
  const total = valgte.reduce((s, u) => s + Number(u.sum_inkl_mva ?? 0), 0);
  const utenEpost = valgte.filter((u) => !u.kunde_epost);
  const alle = valgte.length === klare.length && klare.length > 0;
  const n = (x: number) => `${x} ${x === 1 ? "faktura" : "fakturaer"}`;

  async function send() {
    if (!confirm(`Sende ${n(valgte.length)} på til sammen ${kr(total)} kr? De får fakturanummer og kan ikke endres etterpå.`)) return;
    const r = await h.kjor(() => api("POST", `/org/${org!.id}/fakturaer/utsted-flere`, { ider: valgte.map((u) => u.id) }));
    if (r) settResultat(r);
  }

  if (resultat)
    return (
      <>
        <div className="melding ok">{n(resultat.fakturaer.length)} er utstedt og sendes på e-post nå.</div>
        {resultat.hoppet_over.length > 0 && <p className="liten dempet">{n(resultat.hoppet_over.length)} var allerede sendt og ble hoppet over.</p>}
        {resultat.ikke_sendt.length > 0 && (
          <div className="melding feil">{n(resultat.ikke_sendt.length)} kom ikke i kø for sending. Åpne dem og trykk «Send på nytt».</div>
        )}
        <div className="knapper">
          <button type="button" className="primar" onClick={ferdig}>
            Ferdig
          </button>
        </div>
      </>
    );

  return (
    <div className="flervalg">
      <label className="velg-alle">
        <input type="checkbox" checked={alle} onChange={() => settValgt(alle ? new Set() : new Set(klare.map((u) => u.id)))} />
        Velg alle ({klare.length})
      </label>
      <div className="flervalg-liste">
        {utkast.map((u) => {
          const ok = u.antall_linjer > 0;
          return (
            <label key={u.id} className={ok ? undefined : "av"}>
              <input
                type="checkbox"
                disabled={!ok}
                checked={valgt.has(u.id)}
                onChange={() =>
                  settValgt((v) => {
                    const ny = new Set(v);
                    if (ny.has(u.id)) ny.delete(u.id);
                    else ny.add(u.id);
                    return ny;
                  })
                }
              />
              <span>
                <span className="linje">
                  <span className="navn">{u.kunde_navn}</span>
                  {ok && <span className="belop">{kr(u.sum_inkl_mva)}</span>}
                </span>
                <span className="dempet liten">
                  {!ok ? "Ingen linjer – åpne utkastet og fyll det ut" : u.kunde_epost ?? "Mangler e-post: blir utstedt, men ikke sendt"}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {utenEpost.length > 0 && (
        <p className="liten dempet">
          {utenEpost.length === 1 ? "Én kunde" : `${utenEpost.length} kunder`} mangler e-post og får ikke fakturaen på e-post.
        </p>
      )}
      <Feil melding={h.feil} />
      <div className="knapper">
        <button type="button" className="primar" disabled={!valgte.length || h.opptatt} onClick={send}>
          {h.opptatt ? "Sender …" : `Send ${n(valgte.length)} (${kr(total)})`}
        </button>
      </div>
    </div>
  );
}

// Med `kopier` får hver faktura (ikke kreditnotaer) en knapp som lager en ny faktura med samme
// innhold, med ett trykk. Med `betaling` får ubetalte fakturaer en knapp ved siden av for å
// registrere en betaling rett fra lista (beløpet som gjenstår er fylt inn).
export function Fakturatabell({ rader, klikk, kopier, betaling }: { rader: any[]; klikk: (id: string) => void; kopier?: (id: string) => void; betaling?: boolean }) {
  const { org } = useKonto();
  const smal = useSmal();
  const [betaler, settBetaler] = useState<any | null>(null);
  const [kvittering, settKvittering] = useState<string | null>(null);
  useEffect(() => {
    if (!kvittering) return;
    const t = window.setTimeout(() => settKvittering(null), 6000);
    return () => window.clearTimeout(t);
  }, [kvittering]);
  const gjenstar = (f: any) => Math.max(0, Number(f.sum_inkl_mva ?? 0) - Number(f.kreditert_belop ?? 0) - Number(f.betalt_belop ?? 0));
  const kanBetales = (f: any) => Boolean(betaling) && f.type === "faktura" && f.status === "utstedt";
  const medBetal = rader.some(kanBetales);
  const knapper = Boolean(kopier) || medBetal;
  const nr = (f: any) => (f.fakturanummer ? `faktura ${f.fakturanummer}` : "utkastet");

  const kopiKnapp = (f: any) =>
    kopier && f.type === "faktura" ? (
      <button
        type="button"
        className="kopier"
        title="Kopier til ny faktura"
        aria-label={`Kopier ${nr(f)} til ny faktura`}
        onClick={(e) => {
          e.stopPropagation();
          kopier(f.id);
        }}
      >
        <IkonKopier storrelse={18} />
      </button>
    ) : null;
  const betalKnapp = (f: any) =>
    kanBetales(f) ? (
      <button
        type="button"
        className="kopier betal"
        title="Registrer betaling"
        aria-label={`Registrer betaling på ${nr(f)}`}
        onClick={(e) => {
          e.stopPropagation();
          settKvittering(null);
          settBetaler(f);
        }}
      >
        <IkonKroner storrelse={18} />
      </button>
    ) : null;
  // Tomme plasser for knappene en faktura ikke har, så beløpene står likt i lista.
  const tom = <span className="kopier" aria-hidden="true" />;

  const dialog = (
    <Dialog apen={betaler !== null} lukk={() => settBetaler(null)} tittel="Registrer betaling">
      {betaler && (
        <>
          <p className="dempet">
            Faktura {betaler.fakturanummer} til {betaler.kunde_navn}: {kr(gjenstar(betaler))} kr gjenstår
            {betaler.forfallsdato ? `, forfall ${dato(betaler.forfallsdato)}` : ""}.
          </p>
          <BelopSkjema
            key={betaler.id}
            forslag={gjenstar(betaler)}
            knapp="Registrer betaling"
            send={async (belop, d, notat) => {
              await api("POST", `/org/${org!.id}/fakturaer/${betaler.id}/betalinger`, { belop, dato: d, notat });
              settKvittering(`Betalingen på ${kr(belop)} kr er registrert på faktura ${betaler.fakturanummer}.`);
              settBetaler(null);
              dataEndret();
            }}
          />
        </>
      )}
    </Dialog>
  );
  const melding = kvittering && (
    <div className="melding ok" role="status">
      {kvittering}
    </div>
  );

  if (smal) {
    return (
      <>
        {melding}
        <div className="kort liste">
          {rader.map((f) => {
            const m = fakturaMerke(f);
            const rad = (
              <button type="button" className="liste-rad" onClick={() => klikk(f.id)}>
                <span className="linje">
                  <span className="tittel">
                    {f.kunde_navn}
                    <HarVedlegg antall={f.antall_vedlegg} />
                  </span>
                  <span className="belop">{f.sum_inkl_mva == null ? "" : kr(f.sum_inkl_mva)}</span>
                </span>
                <span className="linje">
                  <span className="under">
                    {f.fakturanummer ? `Nr. ${f.fakturanummer}` : "Utkast"}
                    {f.type === "kreditnota" ? (
                      " · kreditnota"
                    ) : f.forfallsdato ? (
                      <>
                        {" · "}
                        <span>forfall {dato(f.forfallsdato)}</span>
                      </>
                    ) : (
                      ""
                    )}
                  </span>
                  <span className={`merke ${m.klasse}`}>{m.tekst}</span>
                </span>
              </button>
            );
            // Knappene ligger ved siden av raden (ikke inni).
            return knapper ? (
              <div key={f.id} className="liste-rad-ramme faktura-rad">
                {rad}
                {medBetal && (betalKnapp(f) ?? tom)}
                {kopier && (kopiKnapp(f) ?? tom)}
              </div>
            ) : (
              <Fragment key={f.id}>{rad}</Fragment>
            );
          })}
          {rader.length === 0 && <p className="dempet" style={{ padding: "16px" }}>Ingen fakturaer her.</p>}
        </div>
        {dialog}
      </>
    );
  }
  return (
    <>
      {melding}
      <div className="kort tabell">
        <table>
          <thead>
            <tr>
              <th>Nr.</th>
              <th>Kunde</th>
              <th>Dato</th>
              <th>Forfall</th>
              <th className="hoyre">Beløp</th>
              <th>Status</th>
              {knapper && <th className="kopier-celle" aria-label="Handlinger" />}
            </tr>
          </thead>
          <tbody>
            {rader.map((f) => {
              const m = fakturaMerke(f);
              return (
                <tr key={f.id} className="klikkbar" onClick={() => klikk(f.id)}>
                  <td>{f.fakturanummer ?? "–"}</td>
                  <td>
                    {f.kunde_navn}
                    <HarVedlegg antall={f.antall_vedlegg} />
                  </td>
                  <td>{dato(f.fakturadato)}</td>
                  <td>{f.type === "faktura" ? dato(f.forfallsdato) : ""}</td>
                  <td className="tall">{f.sum_inkl_mva == null ? "" : kr(f.sum_inkl_mva)}</td>
                  <td>
                    <span className={`merke ${m.klasse}`}>{m.tekst}</span>
                  </td>
                  {knapper && (
                    <td className="kopier-celle">
                      <span className="radknapper">
                        {medBetal && (betalKnapp(f) ?? tom)}
                        {kopier && (kopiKnapp(f) ?? tom)}
                      </span>
                    </td>
                  )}
                </tr>
              );
            })}
            {rader.length === 0 && (
              <tr>
                <td colSpan={knapper ? 7 : 6} className="dempet">
                  Ingen fakturaer her.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {dialog}
    </>
  );
}

// Nummeret settes først når fakturaen sendes (ingen hull i serien om utkast slettes), men
// vises på forhånd: neste ledige nummer i serien.
function NesteNummer({ nummer }: { nummer?: number | null }) {
  if (nummer == null) return null;
  return (
    <p className="undertittel">
      Får fakturanummer <strong>{nummer}</strong> når den sendes (neste i serien).
    </p>
  );
}

// ---------------------------------------------------------------------------
// Skjema for utkast
// ---------------------------------------------------------------------------

export function FakturaSkjema() {
  const { id } = useParams();
  const { org } = useKonto();
  const nav = useNavigate();
  const sted = useLocation();
  const [sporring] = useSearchParams();
  const orgData = useData(() => hent(`/org/${org!.id}`), [org?.id]);
  const kunder = useData(() => hent(`/org/${org!.id}/kunder?aktiv=true`), [org?.id]);
  const produkter = useData(() => hent(`/org/${org!.id}/produkter?aktiv=true`), [org?.id]);
  // Uten funksjonen EHF går fakturaene på e-post.
  const ehf = useData(() => (harFunksjon(org, "ehf") ? hent(`/org/${org!.id}/ehf`) : Promise.resolve(null)), [org?.id]);
  const kopiId = id ? null : sporring.get("kopi"); // ny faktura som kopi av en tidligere
  const paaminnelseId = id || kopiId ? null : sporring.get("paaminnelse"); // ny faktura fra en påminnelse
  // Fra siden for påminnelsen («Åpne i fullt skjema»): det som ble skrevet der.
  const fraPaaminnelseSide = !id ? ((sted.state as { paaminnelseUtkast?: PaaminnelseUtkast } | null)?.paaminnelseUtkast ?? null) : null;
  const [f, settF] = useState<any>({ kunde_id: (!id && sporring.get("kunde")) || "", fakturadato: iDag(), forfallsdato: "", periode_fra: "", periode_til: "", deres_referanse: "", var_referanse: "", notat: "", kommentar: "" });
  const [linjer, settLinjer] = useState<LinjeUtkast[]>([tomLinje()]);
  const [lastet, settLastet] = useState(!id && !kopiId); // utkastet som endres, eller fakturaen som kopieres, er hentet
  const [kopiAv, settKopiAv] = useState<{ nummer: number | null; kunde: string | null; vedlegg: number } | null>(null);
  const [kundeBorte, settKundeBorte] = useState(false);
  const [lastFeil, settLastFeil] = useState<string | null>(null);
  const [rabattValgt, settRabattValgt] = useState(false);
  const visRabatt = rabattValgt || harRabatt(linjer);
  const [gjenta, settGjenta] = useState<Gjenta | null>(null); // gjør fakturaen gjentakende
  const [nesteValgt, settNesteValgt] = useState(false); // neste forfall er valgt av brukeren
  const [gebyr, settGebyr] = useState(false);
  // Makstaket for fakturaen (null: ingen). Følger kunden, og kan fjernes eller endres her.
  const [makstak, settMakstak] = useState<string | null>(null);
  const [nyKunde, settNyKunde] = useState<{ navn: string } | null>(null);
  const [nyttProdukt, settNyttProdukt] = useState<{ linje: number | "ny"; navn?: string } | null>(null); // linjen produktet skal inn på
  const [kopi, settKopi] = useState("");
  const [vedlegg, settVedlegg] = useState<Vedlegg[]>([]);
  const [lasterOpp, settLasterOpp] = useState(false); // vedlegg som lastes opp
  const [aiKunde, settAiKunde] = useState<string | null>(null); // kunden AI-en ikke fant i registeret
  const [fraPaaminnelse, settFraPaaminnelse] = useState<{ tekst: string; manglerPris: boolean } | null>(null);
  // Fra en påminnelse: produktenes faste konto og avsender slår først inn når skjemaet er fylt
  // ut fra påminnelsen, så de ikke overstyrer kontoen og avsenderen påminnelsen har.
  const [paaminnelseFylt, settPaaminnelseFylt] = useState(!paaminnelseId && !fraPaaminnelseSide);
  const aiFylt = useRef<Set<string>>(new Set()); // feltene forrige AI-utkast fylte ut
  const { opptatt, feil, settFeil, kjor } = useHandling();

  // Fyll inn eksisterende utkast, eller fakturaen som kopieres. En kopi får dagens dato og
  // samme betalingsfrist som originalen, og nytt fakturanummer når den sendes. Vedlegg og
  // gjentakelse kopieres ikke, og fakturagebyret legges på som gebyr (med dagens sats).
  useEffect(() => {
    const kilde = id ?? kopiId;
    if (!kilde) return;
    hent(`/org/${org!.id}/fakturaer/${kilde}`).then((u) => {
      const kopi = !id;
      const frist = u.fakturadato && u.forfallsdato ? dagerMellom(u.fakturadato, u.forfallsdato) : null;
      const erGebyr = (l: any) => kopi && !l.produkt_id && l.beskrivelse === "Fakturagebyr";
      settF({
        kunde_id: u.kunde_id,
        fakturadato: kopi ? iDag() : u.fakturadato ?? "",
        forfallsdato: kopi ? (frist !== null && frist >= 0 ? leggTilDager(iDag(), frist) : "") : u.forfallsdato ?? "",
        periode_fra: u.periode_fra ?? "",
        periode_til: u.periode_til ?? "",
        deres_referanse: u.deres_referanse ?? "",
        var_referanse: u.var_referanse ?? "",
        notat: u.notat ?? "",
        kommentar: u.kommentar ?? "",
        konto_id: u.konto_id ?? null,
        avsender: u.avsender ?? null,
      });
      settKopi((u.kopi_til ?? []).join(", "));
      settMakstak(u.makstak != null ? tallTekst(u.makstak) : null);
      // Fratrekket for makstaket regnes på nytt når kopien sendes.
      const ls = u.linjer.filter((l: any) => !erGebyr(l) && !l.makstak);
      settLinjer(ls.length ? ls.map(tilUtkast) : [tomLinje()]);
      if (kopi) {
        settGebyr(u.linjer.some(erGebyr));
        settKopiAv({ nummer: u.fakturanummer ?? null, kunde: u.kunde?.navn ?? u.kunde_navn ?? null, vedlegg: u.vedlegg?.length ?? 0 });
      } else settVedlegg(u.vedlegg ?? []);
      if (!kopi && u.gjenta) {
        settGjenta({
          intervall: u.gjenta.intervall,
          neste_forfall: u.gjenta.neste_forfall ?? "",
          send_dager_foer: u.gjenta.send_dager_foer == null ? "" : String(u.gjenta.send_dager_foer),
          slutt_dato: u.gjenta.slutt_dato ?? "",
        });
        settNesteValgt(Boolean(u.gjenta.neste_forfall));
      }
      settLastet(true);
    }, (e) => settLastFeil((e as Error).message));
  }, [id, kopiId, org]);

  // Kunden på fakturaen som kopieres, kan være gjort inaktiv: da må en annen velges.
  useEffect(() => {
    if (kopiAv && f.kunde_id && kunder.data && !kunder.data.some((k: any) => k.id === f.kunde_id)) {
      settKundeBorte(true);
      settF((x: any) => ({ ...x, kunde_id: "" }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kopiAv, kunder.data]);

  // Standard forfall fra innstillingene (en kopi har med seg gebyret fra originalen, og det
  // som ble skrevet på siden for påminnelsen, har med seg gebyret derfra).
  useEffect(() => {
    if (!id && orgData.data && f.fakturadato && !f.forfallsdato) {
      settF((x: any) => ({ ...x, forfallsdato: leggTilDager(x.fakturadato, orgData.data.standard_forfall_dager) }));
      if (!kopiId && !fraPaaminnelseSide) settGebyr(orgData.data.standard_gebyr > 0);
    }
  }, [orgData.data, id, kopiId, f.fakturadato, f.forfallsdato]);

  const utenMva = Boolean(orgData.data && !orgData.data.mva_registrert);
  const tallLinjer = tilTallLinjer(linjer, utenMva);
  const tak = lesMakstak(makstak);
  const sum = useMemo(() => summerMedMakstak([...tallLinjer, ...gebyrLinjer(gebyr, orgData.data)], tak.tak), [JSON.stringify(tallLinjer), gebyr, orgData.data, tak.tak]);
  const kunde = kunder.data?.find((k: any) => k.id === f.kunde_id);
  // Kundens makstak følger med når kunden velges (et utkast eller en kopi har sitt eget til kunden byttes).
  const forrigeKunde = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!lastet || !kunder.data) return;
    const forrige = forrigeKunde.current;
    forrigeKunde.current = f.kunde_id;
    if (forrige === f.kunde_id || (forrige === undefined && (id || kopiId))) return;
    const k = kunder.data.find((x: any) => x.id === f.kunde_id);
    settMakstak(k?.makstak != null ? tallTekst(k.makstak) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.kunde_id, lastet, Boolean(kunder.data)]);
  const rabatt = Math.round((summer(tallLinjer.map((l) => ({ ...l, rabatt_prosent: null, rabatt_belop: null }))).eks - summer(tallLinjer).eks) * 100) / 100;
  const sjekkLinjer = useLinjefeil(linjer, settFeil);
  // Gjentakelsen: neste forfall er ett intervall etter denne fakturaens forfall, om ikke
  // brukeren har valgt en annen dato.
  const forfall = f.forfallsdato || (f.fakturadato && orgData.data ? leggTilDager(f.fakturadato, orgData.data.standard_forfall_dager) : "");
  const nesteForfall = gjenta ? (nesteValgt && gjenta.neste_forfall ? gjenta.neste_forfall : forfall ? leggTilMaaneder(forfall, MND[gjenta.intervall]) : "") : "";
  const vekslRabatt = () => {
    if (!visRabatt) return settRabattValgt(true);
    settRabattValgt(false);
    settLinjer(linjer.map((l) => ({ ...l, rabatt: "" })));
  };
  // Produkter med fast avsender eller konto velger dem når de legges på.
  const ulikeFasteValg = useFasteValg(linjer, produkter.data, lastet && paaminnelseFylt, (v) => settF((x: any) => ({ ...x, ...v })));

  // Utkastet fra AI-en fyller skjemaet. Det som ikke ble sagt, blir stående, men felt et
  // tidligere utkast fylte ut, settes tilbake (et nytt utkast er en ny beskrivelse). Linjene
  // erstattes. Uten forfallsdato regnes standard frist fra fakturadatoen. En kunde som ikke
  // finnes i registeret, må velges eller legges til.
  function brukAi(u: AiUtkast) {
    const forrige = aiFylt.current;
    const felt: Record<string, string | null> = {
      fakturadato: u.fakturadato,
      forfallsdato: u.forfallsdato,
      periode_fra: u.periode_fra,
      periode_til: u.periode_til,
      deres_referanse: u.deres_referanse,
      kommentar: u.kommentar,
    };
    settF((x: any) => {
      const y = { ...x, kunde_id: u.kunde_id ?? (u.kunde_navn ? "" : x.kunde_id) };
      for (const [navn, verdi] of Object.entries(felt)) {
        if (verdi != null) y[navn] = verdi;
        else if (forrige.has(navn)) y[navn] = navn === "fakturadato" ? iDag() : "";
      }
      if (!u.forfallsdato && (u.fakturadato || forrige.has("fakturadato") || forrige.has("forfallsdato")) && orgData.data)
        y.forfallsdato = leggTilDager(y.fakturadato, orgData.data.standard_forfall_dager);
      return y;
    });
    aiFylt.current = new Set(Object.keys(felt).filter((k) => felt[k] != null));
    if (u.linjer.length) settLinjer(u.linjer.map((l) => tilUtkast({ ...l, rabatt_belop: null })));
    if (u.linjer.some((l) => l.rabatt_prosent)) settRabattValgt(true);
    settAiKunde(!u.kunde_id && u.kunde_navn ? u.kunde_navn : null);
    settFeil(null);
  }

  // Åpnet fra AI-assistenten med et utkast: fyll ut skjemaet (én gang per åpning).
  const fraAssistent = !id ? ((sted.state as { aiUtkast?: AiUtkast } | null)?.aiUtkast ?? null) : null;
  // Fra siden for påminnelsen: det som ble skrevet der, fylles inn (én gang per åpning).
  const paaminnelseSideBrukt = useRef<string | null>(null);
  useEffect(() => {
    const u = fraPaaminnelseSide;
    if (!u || paaminnelseSideBrukt.current === sted.key) return;
    paaminnelseSideBrukt.current = sted.key;
    settF((x: any) => ({ ...x, ...u.f, kunde_id: u.kunde_id ?? x.kunde_id, konto_id: u.konto_id ?? null, avsender: u.avsender ?? null }));
    settLinjer(u.linjer.length ? u.linjer : [tomLinje()]);
    settGebyr(u.gebyr);
    settVedlegg(u.vedlegg);
    if (harRabatt(u.linjer)) settRabattValgt(true);
    settPaaminnelseFylt(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sted.key]);
  const brukt = useRef<string | null>(null);
  useEffect(() => {
    if (fraAssistent && orgData.data && brukt.current !== sted.key) {
      brukt.current = sted.key;
      brukAi(fraAssistent);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sted.key, Boolean(orgData.data)]);

  // Åpnet fra en påminnelse: kunden, produktene, kontoen og avsenderen fylles inn (én gang).
  // Produkter uten fast pris får tom pris, som brukeren fyller inn; produkter og kunder som er
  // tatt bort, hoppes over.
  const paaminnelseBrukt = useRef<string | null>(null);
  useEffect(() => {
    if (!paaminnelseId || !kunder.data || !produkter.data || paaminnelseBrukt.current === paaminnelseId) return;
    paaminnelseBrukt.current = paaminnelseId;
    hent<{ tekst: string; kunde_id: string | null; produkter: string[]; konto_id: string | null; avsender: string | null }>(
      `/org/${org!.id}/paaminnelser/${paaminnelseId}`,
    ).then(
      (p) => {
        // Fylt ut fra siden for påminnelsen: behold det som ble skrevet der.
        if (fraPaaminnelseSide) {
          settFraPaaminnelse({ tekst: p.tekst, manglerPris: fraPaaminnelseSide.linjer.some((l) => l.produkt_id && !l.enhetspris.trim()) });
          return;
        }
        settF((x: any) => ({
          ...x,
          ...(p.kunde_id && kunder.data!.some((k: any) => k.id === p.kunde_id) ? { kunde_id: p.kunde_id } : {}),
          konto_id: p.konto_id ?? null,
          avsender: p.avsender ?? null,
        }));
        const valgte = p.produkter.map((pid) => produkter.data!.find((x: any) => x.id === pid)).filter(Boolean);
        if (valgte.length) settLinjer(valgte.map((x: any) => ({ ...tomLinje(), ...fraProdukt(x) })));
        settFraPaaminnelse({ tekst: p.tekst, manglerPris: valgte.some((x: any) => x.enhetspris == null) });
        settPaaminnelseFylt(true);
      },
      () => settPaaminnelseFylt(true),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paaminnelseId, Boolean(kunder.data), Boolean(produkter.data)]);

  // Et produkt laget fra skjemaet havner på linjen det ble laget fra, ellers på første
  // tomme linje (eller en ny linje).
  function brukNyttProdukt(p: any, hvor: number | "ny") {
    void produkter.last();
    settLinjer((ls) => medProdukt(ls, p, hvor));
  }

  async function lagre(utsted: boolean) {
    const feilAdresser = ugyldigeEposter(kopi);
    if (feilAdresser.length) return settFeil(`Ugyldig e-postadresse for kopi: ${feilAdresser.join(", ")}`);
    if (sjekkLinjer()) return;
    if (gjenta && nesteValgt && forfall && gjenta.neste_forfall <= forfall)
      return settFeil(`Neste forfall for gjentakelsen må være etter forfallsdatoen på fakturaen (${dato(forfall)}).`);
    if (gjenta?.slutt_dato && nesteForfall && gjenta.slutt_dato < nesteForfall) return settFeil("Sluttdatoen for gjentakelsen er før neste forfall.");
    if (tak.feil) return settFeil(tak.feil);
    const kropp = {
      kunde_id: f.kunde_id,
      fakturadato: f.fakturadato || null,
      forfallsdato: f.forfallsdato || null,
      periode_fra: f.periode_fra || null,
      periode_til: f.periode_til || null,
      deres_referanse: f.deres_referanse || null,
      var_referanse: f.var_referanse || null,
      notat: f.notat || null,
      kommentar: f.kommentar.trim() || null,
      konto_id: f.konto_id ?? null,
      avsender: f.avsender ?? null,
      kopi_til: tilEpostliste(kopi),
      gjenta: gjenta
        ? {
            intervall: gjenta.intervall,
            neste_forfall: nesteValgt && gjenta.neste_forfall ? gjenta.neste_forfall : null, // ellers: ett intervall etter forfall
            send_dager_foer: gjenta.send_dager_foer === "" ? null : Number(gjenta.send_dager_foer),
            slutt_dato: gjenta.slutt_dato || null,
          }
        : null,
      gebyr,
      makstak: tak.tak,
      linjer: tallLinjer,
      vedlegg: vedlegg.map((v) => v.id),
    };
    const r = await kjor(async () => {
      const u = id ? await api("PUT", `/org/${org!.id}/fakturaer/${id}`, kropp) : await api("POST", `/org/${org!.id}/fakturaer`, kropp);
      if (utsted) await api("POST", `/org/${org!.id}/fakturaer/${u.id}/utsted`, { send_epost: true });
      return u;
    });
    if (r) nav(`/fakturaer/${r.id}`, { state: utsted ? { sendt: true } : undefined });
  }

  if (lastFeil) return <Feil melding={lastFeil} />;
  if (!kunder.data || !orgData.data || !lastet) return <Laster />;
  const fastKopi: string[] = orgData.data.kopi_til?.length ? orgData.data.kopi_til : orgData.data.epost ? [orgData.data.epost] : [];

  return (
    <>
      <div className="topp">
        <h1>{id ? "Endre utkast" : "Ny faktura"}</h1>
        {!id && !kopiId && harFunksjon(org, "flere") && (
          <Link className="knapp" to="/fakturaer/flere">
            Flere på én gang
          </Link>
        )}
      </div>
      <NesteNummer nummer={orgData.data.neste_fakturanummer} />
      {kopiAv && (
        <div className="melding info">
          Kopi av {kopiAv.nummer ? `faktura ${kopiAv.nummer}` : "et utkast"}
          {kopiAv.kunde ? ` til ${kopiAv.kunde}` : ""}. Fakturadatoen er satt til i dag. Sjekk periode, referanser og linjer før du sender.
          {kopiAv.vedlegg > 0 && " Vedleggene er ikke kopiert."}
          {kundeBorte && " Kunden er ikke aktiv lenger, så velg kunde på nytt."}
        </div>
      )}
      {!orgData.data.kontonr && (
        <div className="melding info">
          Legg inn kontonummer under <Link to="/innstillinger?fane=faktura&del=kontoer">Innstillinger → Faktura → Kontonumre</Link> før du sender fakturaer.
        </div>
      )}
      {fraAssistent && <div className="melding info">Fylt ut av AI-assistenten. Se over kunde, linjer og datoer før du sender.</div>}
      {fraPaaminnelse && (
        <div className="melding info">
          Fra påminnelsen «{fraPaaminnelse.tekst}».{" "}
          {fraPaaminnelse.manglerPris ? "Fyll inn beløpet, og se over resten før du sender." : "Se over beløp og datoer før du sender."}
        </div>
      )}
      {!id && !kopiId && !paaminnelseId && orgData.data.ai_tilgjengelig && orgData.data.ai_aktiv && <AiFaktura orgId={org!.id} bruk={brukAi} />}
      <div className="kort">
        <div className="rad">
          <label className="hel">
            Kunde
            <div className="med-knapp">
              <Sokefelt
                etikett="Kunde"
                valg={kundeValg(kunder.data)}
                verdi={f.kunde_id || null}
                velg={(id) => {
                  settF({ ...f, kunde_id: id ?? "" });
                  if (id) settAiKunde(null);
                }}
                plassholder="Søk kunde"
                ny={{ tekst: "+ Ny kunde", handling: (navn) => settNyKunde({ navn }) }}
              />
              <button type="button" onClick={() => settNyKunde({ navn: "" })}>
                <IkonPluss storrelse={16} /> Ny kunde
              </button>
            </div>
          </label>
          <label>
            Fakturadato
            <input type="date" value={f.fakturadato} onChange={(e) => settF({ ...f, fakturadato: e.target.value })} />
          </label>
          <label>
            Forfallsdato
            <input type="date" value={f.forfallsdato} onChange={(e) => settF({ ...f, forfallsdato: e.target.value })} />
          </label>
        </div>
        {aiKunde && !f.kunde_id && (
          <div className="melding info ai-kunde">
            Fant ikke «{aiKunde}» i kunderegisteret. Velg kunden over, eller{" "}
            <button type="button" className="lenke" onClick={() => settNyKunde({ navn: aiKunde })}>
              legg til {aiKunde} som ny kunde
            </button>
            .
          </div>
        )}
        {kunde && ehf.data?.tilkoblet && ehf.data.sender !== false && kunde.ehf && kunde.orgnr ? (
          <div className="melding info">Sendes som EHF til {kunde.navn} (org.nr. {orgnr(kunde.orgnr)}). Kopimottakerne får en kopi på e-post.</div>
        ) : (
          kunde && !kunde.epost && <div className="melding info">Kunden har ingen e-postadresse. Fakturaen blir utstedt, men ikke sendt på e-post.</div>
        )}
        <div className="rad">
          <label>
            Periode fra
            <input type="date" value={f.periode_fra} onChange={(e) => settF({ ...f, periode_fra: e.target.value })} />
          </label>
          <label>
            Periode til
            <input type="date" value={f.periode_til} onChange={(e) => settF({ ...f, periode_til: e.target.value })} />
          </label>
          <label>
            Deres ref.
            <input value={f.deres_referanse} placeholder={kunde?.deres_referanse ?? ""} onChange={(e) => settF({ ...f, deres_referanse: e.target.value })} />
          </label>
          <label>
            Vår ref.
            <input value={f.var_referanse} onChange={(e) => settF({ ...f, var_referanse: e.target.value })} />
          </label>
        </div>
        <EpostlisteFelt
          etikett="Kopi til (valgfritt)"
          verdi={kopi}
          endre={(v) => {
            settKopi(v);
            if (feil?.startsWith("Ugyldig e-postadresse")) settFeil(null);
          }}
          plassholder="f.eks. regnskap@kunde.no"
          hjelp={
            <>
              Får fakturaen på e-post sammen med kunden, og ser hverandre som mottakere. Skill flere adresser med komma.
              {fastKopi.length > 0 && <> En skjult kopi går også til {fastKopi.join(", ")}.</>}
            </>
          }
        />
        <AvsenderKonto org={orgData.data} verdi={f} endre={(v) => settF({ ...f, ...v })} />
        {ulikeFasteValg && <div className="melding info">{ulikeFasteValg}</div>}
      </div>

      <div className="kort tabell linjer">
        <LinjeTabell
          linjer={linjer}
          endre={settLinjer}
          produkter={produkter.data ?? []}
          utenMva={utenMva}
          visRabatt={visRabatt}
          nyttProdukt={(linje, navn) => settNyttProdukt({ linje, navn })}
        />
        <div className="knapper" style={{ marginTop: 12 }}>
          <button type="button" onClick={() => settLinjer([...linjer, tomLinje()])}>
            + Linje
          </button>
          <button type="button" onClick={() => settNyttProdukt({ linje: "ny" })}>
            + Nytt produkt
          </button>
          <RabattKnapp vis={visRabatt} veksle={vekslRabatt} />
          {makstak === null && (
            <button type="button" title="Kunden skal aldri betale mer enn et avtalt beløp på én faktura" onClick={() => settMakstak("")}>
              + Makstak
            </button>
          )}
          {orgData.data.standard_gebyr > 0 && (
            <label style={{ margin: 0 }}>
              <input type="checkbox" checked={gebyr} onChange={(e) => settGebyr(e.target.checked)} />
              Fakturagebyr ({kr(orgData.data.standard_gebyr)} eks. mva)
            </label>
          )}
        </div>
        <div className="summer">
          {rabatt !== 0 && (
            <div className="rabatt">
              <span>Rabatt</span>
              <span className="tall">−{kr(rabatt)}</span>
            </div>
          )}
          {makstak !== null && (
            <>
              {sum.fratrekk !== 0 && (
                <div>
                  <span>Sum før makstak</span>
                  <span className="tall">{kr(sum.foer)}</span>
                </div>
              )}
              <div className="makstak-rad">
                <label htmlFor="makstak">
                  Makstak
                  {kunde?.makstak != null && tak.tak === kunde.makstak && <span className="liten dempet">fra kunden</span>}
                </label>
                <span className="med-knapp">
                  <input
                    id="makstak"
                    className="tall"
                    inputMode="decimal"
                    placeholder="Beløp"
                    aria-describedby="makstak-hjelp"
                    autoFocus={makstak === "" && !kunde?.makstak}
                    value={makstak}
                    onChange={(e) => {
                      settMakstak(e.target.value);
                      if (feil?.startsWith("Skriv makstaket")) settFeil(null);
                    }}
                  />
                  <button type="button" className="lenke" aria-label="Fjern makstaket på denne fakturaen" title="Fjern makstaket på denne fakturaen" onClick={() => settMakstak(null)}>
                    ✕
                  </button>
                </span>
              </div>
              {sum.fratrekk !== 0 && (
                <div className="rabatt">
                  <span>Fratrekk</span>
                  <span className="tall">−{kr(-sum.fratrekk)}</span>
                </div>
              )}
              <p id="makstak-hjelp" className="liten dempet makstak-hjelp">
                Å betale blir aldri mer enn makstaket{utenMva ? "" : " (inkl. mva)"}. Er summen høyere, får fakturaen et fratrekk.
              </p>
            </>
          )}
          {!utenMva && (
            <>
              <div>
                <span>Sum eks. mva</span>
                <span className="tall">{kr(sum.eks)}</span>
              </div>
              <div>
                <span>Mva</span>
                <span className="tall">{kr(sum.mva)}</span>
              </div>
            </>
          )}
          <div className="total">
            <span>Å betale{utenMva ? " (uten mva)" : ""}</span>
            <span className="tall">{kr(sum.inkl)}</span>
          </div>
        </div>
      </div>

      {harFunksjon(org, "gjentakende") && (
      <GjentaValg
        gjenta={gjenta}
        endre={(g, nesteEndret) => {
          settGjenta(g);
          if (nesteEndret !== undefined) settNesteValgt(nesteEndret);
          if (feil?.includes("gjentakelsen")) settFeil(null);
        }}
        nesteForfall={nesteForfall}
        forfall={forfall}
        standardDager={orgData.data.standard_dager_foer_forfall ?? 14}
      />
      )}
      <NotatFelt verdi={f.kommentar} endre={(v) => settF({ ...f, kommentar: v })} />
      <VedleggFelt orgId={org!.id} vedlegg={vedlegg} endre={settVedlegg} opptatt={settLasterOpp} />
      {gjenta && vedlegg.length > 0 && (
        <div className="melding info">Vedleggene sendes bare med denne fakturaen, ikke med de neste fakturaene i gjentakelsen.</div>
      )}
      <label>
        Internt notat (vises ikke på fakturaen)
        <textarea rows={2} value={f.notat} onChange={(e) => settF({ ...f, notat: e.target.value })} />
      </label>
      <Feil melding={feil} />
      <div className="knapper">
        <button onClick={() => lagre(false)} disabled={opptatt || lasterOpp || !f.kunde_id}>
          Lagre utkast
        </button>
        <button className="primar" onClick={() => lagre(true)} disabled={opptatt || lasterOpp || !f.kunde_id || tallLinjer.length === 0 || !orgData.data.kontonr}>
          Send faktura
        </button>
        <button className="lenke" onClick={() => nav(-1)}>
          Avbryt
        </button>
      </div>

      <Dialog apen={nyKunde !== null} lukk={() => settNyKunde(null)} tittel="Ny kunde">
        <KundeSkjema
          kunde={{ type: "firma", aktiv: true, navn: nyKunde?.navn ?? "" }}
          lagret={async (k) => {
            settNyKunde(null);
            settAiKunde(null);
            await kunder.last();
            settF((x: any) => ({ ...x, kunde_id: k.id }));
          }}
          avbryt={() => settNyKunde(null)}
        />
      </Dialog>
      <Dialog apen={nyttProdukt !== null} lukk={() => settNyttProdukt(null)} tittel="Nytt produkt">
        <ProduktSkjema
          produkt={{ enhet: "stk", mva_sats: utenMva ? 0 : 25, aktiv: true, navn: nyttProdukt?.navn ?? "" }}
          lagret={(p) => {
            if (p && nyttProdukt !== null) brukNyttProdukt(p, nyttProdukt.linje);
            settNyttProdukt(null);
          }}
          avbryt={() => settNyttProdukt(null)}
        />
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Visning og handlinger
// ---------------------------------------------------------------------------

export function FakturaVisning() {
  const { id } = useParams();
  const { org } = useKonto();
  const nav = useNavigate();
  const { data: f, feil, last } = useData(() => hent(`/org/${org!.id}/fakturaer/${id}`), [org?.id, id], { oppdater: true });
  const sted = useLocation();
  // Rett etter sending: bekreftelse med snarvei til neste faktura (vises bare én gang).
  const [nettoppSendt, settNettoppSendt] = useState(Boolean((sted.state as any)?.sendt));
  useEffect(() => {
    if ((sted.state as any)?.sendt) nav(sted.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const h = useHandling();
  const [dialog, settDialog] = useState<"betaling" | "refusjon" | "krediter" | "slett" | "send" | null>(null);

  if (feil) return <Feil melding={feil} />;
  if (!f) return <Laster />;

  const sisteEpost = f.eposter?.at(-1);
  const sisteEhf = f.ehf?.at(-1);
  const viaEhf = f.sendt_til?.startsWith("EHF");
  const m = fakturaMerke({
    ...f,
    forfalt: f.status === "utstedt" && f.forfallsdato < iDag(),
    antall_purringer: f.purringer?.length ?? 0,
    epost_status: sisteEpost?.status,
    reservert: f.reservert?.length > 0,
  });
  const forfalt = f.type === "faktura" && f.status === "utstedt" && f.forfallsdato < iDag();
  const sistePurring = f.purringer?.at(-1);
  const kanPurre = forfalt && (!sistePurring || sistePurring.ny_frist < iDag());
  const nestePurring = f.purringer?.some((p: any) => p.type === "paaminnelse") ? "inkassovarsel" : "paaminnelse";
  const aaBetale = f.sum_inkl_mva - f.kreditert_belop - f.betalt_belop;
  const linjerMedRabatt = f.linjer.some((l: any) => l.rabatt_prosent != null || l.rabatt_belop != null);
  const rolle = org;

  const handling = async (fn: () => Promise<unknown>, gaaTil?: string) => {
    const r = await h.kjor(fn);
    if (r !== undefined || gaaTil) {
      if (gaaTil) nav(gaaTil);
      else last();
    }
  };

  return (
    <>
      <div className="topp">
        <h1>
          {f.type === "kreditnota" ? "Kreditnota" : "Faktura"} {f.fakturanummer ?? "(utkast)"} <span className={`merke ${m.klasse}`}>{m.tekst}</span>
        </h1>
        {nettoppSendt && f.status !== "utkast" && (
          <div className="melding ok sendt-melding" role="status">
            <span>
              {f.type === "kreditnota" ? "Kreditnota" : "Faktura"} {f.fakturanummer} er sendt{f.kunde?.epost ? ` til ${f.kunde.epost}` : ""}.
              {f.gjentakelse_id && f.gjenta ? ` Den gjentas automatisk (${intervallTekst[f.gjenta.intervall].toLowerCase()}).` : ""}
            </span>
            {kanSkrive(rolle) && (
              <span className="knapper">
                <Link className="knapp primar" to="/fakturaer/ny">
                  <IkonPluss storrelse={16} /> Ny faktura
                </Link>
                <Link className="knapp" to={`/fakturaer/ny?kunde=${f.kunde_id}`}>
                  Ny til samme kunde
                </Link>
              </span>
            )}
          </div>
        )}
        <div className="knapper handlinger">
          <button onClick={() => h.kjor(() => apnePdf(org!.id, f.id))}>{f.status === "utkast" ? "Forhåndsvis PDF" : "PDF"}</button>
          {f.status !== "utkast" && f.selger?.orgnr && f.kunde?.orgnr && harFunksjon(org, "ehf") && (
            <button title="Last ned fakturaen som EHF (elektronisk faktura)" onClick={() => h.kjor(() => lastNed(`/org/${org!.id}/fakturaer/${f.id}/ehf`, `${f.type === "kreditnota" ? "Kreditnota" : "Faktura"}-${f.fakturanummer}.xml`))}>
              EHF
            </button>
          )}
          {f.status === "utkast" && kanSkrive(rolle) && (
            <>
              <button onClick={() => nav(`/fakturaer/${f.id}/endre`)}>Endre</button>
              <button
                className="primar"
                onClick={async () => {
                  const r = await h.kjor(() => api("POST", `/org/${org!.id}/fakturaer/${f.id}/utsted`, { send_epost: true }));
                  if (r !== undefined) {
                    settNettoppSendt(true);
                    last();
                  }
                }}
              >
                Send
              </button>
            </>
          )}
          {f.status !== "utkast" && kanSkrive(rolle) && <button onClick={() => settDialog("send")}>Send på nytt</button>}
          {kanPurre && kanSkrive(rolle) && (
            <button
              onClick={() =>
                confirm(
                  nestePurring === "inkassovarsel"
                    ? "Sende inkassovarsel? Kunden får 14 dager før kravet kan sendes til inkasso."
                    : "Sende betalingspåminnelse med 14 dagers ny frist?",
                ) && handling(() => api("POST", `/org/${org!.id}/fakturaer/${f.id}/purring`, { type: nestePurring }))
              }
            >
              {nestePurring === "inkassovarsel" ? "Send inkassovarsel" : "Send påminnelse"}
            </button>
          )}
          {f.type === "faktura" && ["utstedt", "betalt"].includes(f.status) && kanBokfore(rolle) && (
            <button onClick={() => settDialog("betaling")}>Registrer betaling</button>
          )}
          {f.type === "faktura" && f.betalt_belop - f.refusjon_belop > 0 && kanBokfore(rolle) && <button onClick={() => settDialog("refusjon")}>Refusjon</button>}
          {f.type === "faktura" && kanSkrive(rolle) && (
            <button title="Lag en ny faktura med samme kunde og linjer" onClick={() => nav(`/fakturaer/ny?kopi=${f.id}`)}>
              Kopier
            </button>
          )}
          {f.status === "utkast" && kanSkrive(rolle) && (
            <button className="fare" onClick={() => confirm("Slette utkastet?") && handling(() => api("DELETE", `/org/${org!.id}/fakturaer/${f.id}`), "/fakturaer")}>
              Slett
            </button>
          )}
          {f.type === "faktura" && ["utstedt", "betalt"].includes(f.status) && kanSkrive(rolle) && (
            <button className="fare" onClick={() => settDialog("krediter")}>
              Krediter
            </button>
          )}
          {f.status !== "utkast" && f.type === "faktura" && erAdmin(rolle) && (
            <button className="fare" onClick={() => settDialog("slett")}>
              Slett
            </button>
          )}
        </div>
      </div>
      {f.status === "utkast" && <NesteNummer nummer={f.neste_fakturanummer} />}
      <Feil melding={h.feil} />
      {sisteEhf?.status === "feilet" && (
        <div className={`melding ${viaEhf || !f.sendt_til ? "feil" : "info"}`}>
          EHF-en kom ikke fram{sisteEhf.feil_kategori ? `: ${ehfFeil[sisteEhf.feil_kategori] ?? sisteEhf.feil_kategori}` : ""}
          {sisteEhf.detaljer ? ` (${sisteEhf.detaljer})` : ""}.{" "}
          {f.sendt_til && !viaEhf
            ? `Fakturaen ble sendt på e-post til ${f.sendt_til} i stedet.`
            : "Kunden har ingen e-postadresse, så fakturaen er ikke sendt. Legg inn e-postadressen under Kunder og send på nytt."}
        </div>
      )}
      {sisteEhf?.status === "sender" && (
        <div className="melding feil">
          Vi fikk ikke svar fra Recommand, så vi vet ikke om EHF-en ble sendt. Sjekk under Documents hos Recommand før du sender på nytt.
        </div>
      )}
      {sisteEpost && ["sprett", "klage"].includes(sisteEpost.status) && (
        <div className="melding feil">
          E-posten til {sisteEpost.til}
          {sisteEpost.kopi?.length > 0 && ` (med kopi til ${sisteEpost.kopi.join(", ")})`}{" "}
          {sisteEpost.status === "sprett" ? "kom i retur" : "ble merket som søppelpost"}
          {sisteEpost.detaljer ? ` (${sisteEpost.detaljer})` : ""}. Rett e-postadressen under Kunder og send på nytt, eller kontakt kunden.
        </div>
      )}

      <div className="kort">
        <div className="rad info">
          <div>
            <div className="dempet liten">Kunde</div>
            {f.kunde?.navn ?? ""}
          </div>
          <div>
            <div className="dempet liten">Fakturadato</div>
            {dato(f.fakturadato) || "ved sending"}
          </div>
          {f.type === "faktura" && (
            <div>
              <div className="dempet liten">Forfall</div>
              {dato(f.forfallsdato) || "ved sending"}
            </div>
          )}
          {f.kid && (
            <div>
              <div className="dempet liten">KID</div>
              {f.kid}
            </div>
          )}
          {f.makstak != null && (
            <div>
              <div className="dempet liten">Makstak</div>
              {kr(f.makstak)}
            </div>
          )}
          {f.sendt_til && !viaEhf && (
            <div>
              <div className="dempet liten">Sendt til</div>
              {f.sendt_til}{" "}
              {sisteEpost && <span className={`merke ${epostStatus[sisteEpost.status]?.klasse}`}>{epostStatus[sisteEpost.status]?.tekst}</span>}
            </div>
          )}
          {viaEhf && sisteEhf && (
            <div>
              <div className="dempet liten">Sendt som EHF</div>
              org.nr. {orgnr(sisteEhf.mottaker.split(":")[1])}{" "}
              <span className={`merke ${ehfStatus[sisteEhf.status]?.klasse}`}>{ehfStatus[sisteEhf.status]?.tekst}</span>
            </div>
          )}
          {f.kopi_til?.length > 0 && (
            <div>
              <div className="dempet liten">Kopi til</div>
              {f.kopi_til.join(", ")}
            </div>
          )}
          {(f.gjentakelse_id || f.gjenta) && (
            <div>
              <div className="dempet liten">Gjentakende</div>
              {f.gjentakelse_id ? (
                <Link to="/gjentakende">{f.gjenta ? intervallTekst[f.gjenta.intervall] : "Laget fra en gjentakelse"}</Link>
              ) : (
                `${intervallTekst[f.gjenta.intervall]}, starter når fakturaen sendes`
              )}
            </div>
          )}
        </div>
        {f.kommentar && (
          <div className="faktura-kommentar">
            <div className="dempet liten">Notat på fakturaen</div>
            {f.kommentar}
          </div>
        )}
        <VedleggListe orgId={org!.id} fakturaId={f.id} vedlegg={f.vedlegg} feil={h.settFeil} />
      </div>

      <div className="kort tabell">
        <table className="stabel">
          <thead>
            <tr>
              <th>Beskrivelse</th>
              <th className="hoyre">Antall</th>
              <th className="hoyre">Pris</th>
              {linjerMedRabatt && <th className="hoyre">Rabatt</th>}
              <th className="hoyre">Mva</th>
              <th className="hoyre">Beløp eks. mva</th>
            </tr>
          </thead>
          <tbody>
            {/* Et utkast viser fratrekket for makstaket slik det blir når fakturaen sendes. */}
            {[...f.linjer, ...(f.makstak_linjer ?? []).map((l: any, i: number) => ({ ...l, id: `makstak-${i}` }))].map((l: any) => (
              <tr key={l.id} className={l.makstak ? "makstak-linje" : undefined}>
                <td className="hel tittel">{l.beskrivelse}</td>
                <td className="tall" data-label="Antall">
                  {String(l.antall).replace(".", ",")} {l.enhet !== "stk" ? l.enhet : ""}
                </td>
                <td className="tall" data-label="Pris">{kr(l.enhetspris)}</td>
                {linjerMedRabatt && (
                  <td className="tall" data-label="Rabatt">
                    {l.rabatt_prosent != null ? `${String(l.rabatt_prosent).replace(".", ",")} %` : l.rabatt_belop != null ? kr(l.rabatt_belop) : ""}
                  </td>
                )}
                <td className="tall" data-label="Mva">{l.mva_sats} %</td>
                <td className="tall" data-label="Beløp eks. mva">{kr(l.belop_eks ?? linjebelop(l))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {f.sum_inkl_mva != null && (
          <div className="summer">
            <div>
              <span>Sum eks. mva</span>
              <span className="tall">{kr(f.sum_eks_mva)}</span>
            </div>
            <div>
              <span>Mva</span>
              <span className="tall">{kr(f.mva)}</span>
            </div>
            <div className="total">
              <span>Totalt</span>
              <span className="tall">{kr(f.sum_inkl_mva)}</span>
            </div>
            {f.type === "faktura" && f.kreditert_belop > 0 && (
              <div>
                <span>Kreditert</span>
                <span className="tall">−{kr(f.kreditert_belop)}</span>
              </div>
            )}
            {f.type === "faktura" && f.betalt_belop !== 0 && (
              <div>
                <span>Betalt</span>
                <span className="tall">−{kr(f.betalt_belop)}</span>
              </div>
            )}
            {f.type === "faktura" && f.status !== "kreditert" && (
              <div className="total">
                <span>Gjenstår</span>
                <span className="tall">{kr(Math.max(0, aaBetale))}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {f.status === "utstedt" && f.reservert?.length > 0 && (
        <div className="melding ok">
          {f.reservert.map((r: any) => (
            <div key={r.id}>
              En innbetaling på {kr(r.belop)}
              {r.betaler ? ` fra ${r.betaler}` : ""} ({dato(r.dato)}) er reservert i banken og gjelder trolig denne fakturaen
              {r.grunn ? ` (${r.grunn})` : ""}.
            </div>
          ))}
          <div className="liten">Den registreres når banken har bokført den. Den automatiske påminnelsen venter så lenge.</div>
        </div>
      )}
      {forfalt && sistePurring && sistePurring.ny_frist >= iDag() && (
        <div className="melding info">
          {sistePurring.type === "inkassovarsel" ? "Inkassovarsel" : "Påminnelse"} sendt {dato(sistePurring.sendt_at ?? sistePurring.opprettet)}. Ny frist{" "}
          {dato(sistePurring.ny_frist)}.
        </div>
      )}
      {(f.betalinger?.length > 0 || f.kreditnotaer?.length > 0 || f.purringer?.length > 0 || f.ehf?.length > 0) && (
        <div className="kort">
          <h2 style={{ marginTop: 0 }}>Historikk</h2>
          <table>
            <tbody>
              {(f.ehf ?? []).map((s: any) => (
                <tr key={s.id}>
                  <td>{dato(s.opprettet)}</td>
                  <td>
                    EHF til org.nr. {orgnr(s.mottaker.split(":")[1])}{" "}
                    <span className={`merke ${ehfStatus[s.status]?.klasse}`}>{ehfStatus[s.status]?.tekst}</span>
                    {s.status === "feilet" && s.feil_kategori && <span className="dempet"> · {ehfFeil[s.feil_kategori] ?? s.feil_kategori}</span>}
                  </td>
                  <td />
                </tr>
              ))}
              {f.betalinger.map((b: any) => (
                <tr key={b.id}>
                  <td>{dato(b.betalt_dato)}</td>
                  <td>
                    {b.type === "refusjon" ? "Refusjon" : "Betaling"}
                    {b.kilde === "bank" ? " fra banken" : ""}
                    {b.notat ? ` – ${b.notat}` : ""}
                  </td>
                  <td className="tall">{kr(b.belop)}</td>
                </tr>
              ))}
              {f.purringer.map((p: any) => (
                <tr key={p.id}>
                  <td>{dato(p.sendt_at ?? p.opprettet)}</td>
                  <td>
                    {p.type === "inkassovarsel" ? "Inkassovarsel" : "Betalingspåminnelse"}
                    {p.automatisk ? " (automatisk)" : ""} – frist {dato(p.ny_frist)}
                    {!p.sendt_at && <span className="dempet"> · sendes …</span>}
                  </td>
                  <td className="tall">{p.gebyr > 0 ? `gebyr ${kr(p.gebyr)}` : ""}</td>
                </tr>
              ))}
              {f.kreditnotaer.map((k: any) => (
                <tr key={k.id} className="klikkbar" onClick={() => nav(`/fakturaer/${k.id}`)}>
                  <td>{dato(k.fakturadato)}</td>
                  <td>Kreditnota {k.fakturanummer}</td>
                  <td className="tall">{kr(k.sum_inkl_mva)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {f.kreditnota_for && (
        <p>
          <Link to={`/fakturaer/${f.kreditnota_for}`}>Gå til fakturaen som er kreditert</Link>
        </p>
      )}

      <Dialog apen={dialog === "betaling"} lukk={() => settDialog(null)} tittel="Registrer betaling">
        <BelopSkjema
          forslag={Math.max(0, aaBetale)}
          knapp="Registrer"
          send={async (belop, d, notat) => {
            await api("POST", `/org/${org!.id}/fakturaer/${f.id}/betalinger`, { belop, dato: d, notat });
            settDialog(null);
            last();
          }}
        />
      </Dialog>
      <Dialog apen={dialog === "refusjon"} lukk={() => settDialog(null)} tittel="Registrer refusjon">
        <p className="dempet">Kan refundere opptil {kr(f.betalt_belop - f.refusjon_belop)} kr.</p>
        <BelopSkjema
          forslag={f.betalt_belop - f.refusjon_belop}
          knapp="Registrer refusjon"
          send={async (belop, d, notat) => {
            await api("POST", `/org/${org!.id}/fakturaer/${f.id}/refusjoner`, { belop, dato: d, notat });
            settDialog(null);
            last();
          }}
        />
      </Dialog>
      <Dialog apen={dialog === "send"} lukk={() => settDialog(null)} tittel={`Send ${f.type === "kreditnota" ? "kreditnotaen" : "fakturaen"} på nytt`}>
        <SendPaNytt
          faktura={f}
          ferdig={() => {
            settDialog(null);
            last();
          }}
        />
      </Dialog>
      <Dialog apen={dialog === "slett"} lukk={() => settDialog(null)} tittel="Slett faktura">
        <SlettFaktura faktura={f} ferdig={() => nav("/fakturaer")} />
      </Dialog>
      <Dialog apen={dialog === "krediter"} lukk={() => settDialog(null)} tittel="Krediter faktura">
        <Kreditering
          faktura={f}
          ferdig={(kn) => {
            settDialog(null);
            nav(`/fakturaer/${kn.id}`);
          }}
        />
      </Dialog>
    </>
  );
}

// Send på nytt, til kundens e-post slik den er nå, med mulighet til å endre kopimottakerne.
function SendPaNytt({ faktura, ferdig }: { faktura: any; ferdig: () => void }) {
  const { org } = useKonto();
  const kunde = useData(() => hent(`/org/${org!.id}/kunder/${faktura.kunde_id}`), [org?.id, faktura.kunde_id]);
  const orgData = useData(() => hent(`/org/${org!.id}`), [org?.id]);
  const ehfOppsett = useData(() => (harFunksjon(org, "ehf") ? hent(`/org/${org!.id}/ehf`) : Promise.resolve({ tilkoblet: false })), [org?.id]);
  const [kopi, settKopi] = useState((faktura.kopi_til ?? []).join(", "));
  const [sendt, settSendt] = useState(false);
  const h = useHandling();

  if (!kunde.data || !orgData.data || !ehfOppsett.data) return <Laster />;
  const til = kunde.data.epost as string | null;
  const fast: string[] = orgData.data.kopi_til?.length ? orgData.data.kopi_til : orgData.data.epost ? [orgData.data.epost] : [];
  const ehfLevert = ["levert", "venter"].includes(faktura.ehf?.at(-1)?.status);
  // Kom ikke EHF-en fram (eller ble den aldri sendt), prøves EHF igjen for kunder som kan ta imot det.
  // Bare når organisasjonen sender EHF (den kan ha valgt å bare ta imot).
  const somEhf = !ehfLevert && ehfOppsett.data.tilkoblet && ehfOppsett.data.sender !== false && kunde.data.ehf && kunde.data.orgnr && faktura.selger?.orgnr;

  async function send(ev: FormEvent) {
    ev.preventDefault();
    const feil = ugyldigeEposter(kopi);
    if (feil.length) return h.settFeil(`Ugyldig e-postadresse: ${feil.join(", ")}`);
    const r = await h.kjor(() => api("POST", `/org/${org!.id}/fakturaer/${faktura.id}/send`, { kopi_til: tilEpostliste(kopi) }));
    if (r !== undefined) {
      settSendt(true);
      setTimeout(ferdig, 1200);
    }
  }

  if (!til && !somEhf)
    return (
      <p>
        {faktura.kunde?.navn ?? "Kunden"} har ingen e-postadresse. Legg den inn under <Link to="/kunder">Kunder</Link> først.
      </p>
    );
  return (
    <form onSubmit={send}>
      {somEhf ? (
        <p>
          Sendes som EHF til org.nr. <strong>{orgnr(kunde.data.orgnr)}</strong>
          {til ? <>, og på e-post til {til} hvis EHF-en ikke kommer fram</> : null}.
        </p>
      ) : (
        <p>
          {ehfLevert && "EHF-en er levert, så den sendes nå på e-post. "}
          Sendes til <strong>{til}</strong>
          {faktura.sendt_til && faktura.sendt_til !== til && !ehfLevert && <span className="dempet"> (sist sendt til {faktura.sendt_til})</span>}.
        </p>
      )}
      <EpostlisteFelt
        etikett="Kopi til (valgfritt)"
        verdi={kopi}
        endre={settKopi}
        plassholder="f.eks. regnskap@kunde.no"
        hjelp={<>Kopimottakerne får også eventuelle purringer. Skill flere adresser med komma.{fast.length > 0 && <> En skjult kopi går til {fast.join(", ")}.</>}</>}
      />
      <Feil melding={h.feil} />
      {sendt && <div className="melding ok">Sendt. {somEhf ? "EHF-en" : "E-posten"} går ut i løpet av noen sekunder.</div>}
      <div className="knapper">
        <button className="primar" disabled={h.opptatt || sendt}>
          Send
        </button>
        <button type="button" onClick={ferdig}>
          Avbryt
        </button>
      </div>
    </form>
  );
}

function SlettFaktura({ faktura, ferdig }: { faktura: any; ferdig: () => void }) {
  const { org } = useKonto();
  const [grunn, settGrunn] = useState("Testfaktura");
  const [bekreft, settBekreft] = useState("");
  const h = useHandling();
  const kreditnotaer = faktura.kreditnotaer?.length ?? 0;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        h.kjor(() => api("POST", `/org/${org!.id}/fakturaer/${faktura.id}/slett`, { grunn })).then((r) => r !== undefined && ferdig());
      }}
    >
      <p>
        Sletting er ment for <strong>testfakturaer</strong> og fakturaer som aldri skulle vært sendt. En ekte faktura som er feil, skal
        krediteres, ikke slettes (bokføringsloven).
      </p>
      <p className="dempet liten">
        Faktura {faktura.fakturanummer}
        {kreditnotaer > 0 && ` og ${kreditnotaer} kreditnota${kreditnotaer > 1 ? "er" : ""}`} slettes sammen med betalinger og purringer, og
        kopier i Google Disk legges i papirkurven. Hvis dette er de siste fakturaene, fortsetter nummerserien fra der den var før. Slettingen
        logges med grunnen.
      </p>
      <label>
        Grunn
        <input value={grunn} onChange={(e) => settGrunn(e.target.value)} maxLength={500} required minLength={3} />
      </label>
      <label>
        Skriv fakturanummeret ({faktura.fakturanummer}) for å bekrefte
        <input inputMode="numeric" value={bekreft} onChange={(e) => settBekreft(e.target.value)} />
      </label>
      <Feil melding={h.feil} />
      <button className="fare" disabled={h.opptatt || bekreft.trim() !== String(faktura.fakturanummer) || grunn.trim().length < 3}>
        Slett for godt
      </button>
    </form>
  );
}

function BelopSkjema({ forslag, knapp, send }: { forslag: number; knapp: string; send: (belop: number, dato: string, notat: string | null) => Promise<void> }) {
  const [belop, settBelop] = useState(forslag.toFixed(2).replace(".", ","));
  const [d, settD] = useState(iDag());
  const [notat, settNotat] = useState("");
  const h = useHandling();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        h.kjor(() => send(tall(belop), d, notat || null));
      }}
    >
      <div className="rad">
        <label>
          Beløp inkl. mva
          <input inputMode="decimal" value={belop} onChange={(e) => settBelop(e.target.value)} />
        </label>
        <label>
          Dato
          <input type="date" max={iDag()} value={d} onChange={(e) => settD(e.target.value)} />
        </label>
      </div>
      <label>
        Notat
        <input value={notat} onChange={(e) => settNotat(e.target.value)} />
      </label>
      <Feil melding={h.feil} />
      <button className="primar" disabled={h.opptatt}>
        {knapp}
      </button>
    </form>
  );
}

function Kreditering({ faktura, ferdig }: { faktura: any; ferdig: (kn: any) => void }) {
  const { org } = useKonto();
  const [hel, settHel] = useState(true);
  const [antall, settAntall] = useState<Record<string, string>>({});
  const h = useHandling();

  async function krediter() {
    const linjer = hel
      ? null
      : Object.entries(antall)
          .filter(([, v]) => v && tall(v) !== 0)
          .map(([linje_id, v]) => ({ linje_id, antall: tall(v) }));
    const kn = await h.kjor(() => api("POST", `/org/${org!.id}/fakturaer/${faktura.id}/krediter`, { linjer, send_epost: true }));
    if (kn) ferdig(kn);
  }

  const makstak = faktura.linjer.some((l: any) => l.makstak);
  return (
    <>
      <p>En kreditnota får eget nummer og sendes til kunden. Den kan ikke angres.</p>
      {makstak && (
        <p className="melding info">
          Fakturaen har fratrekk for makstaket på {kr(faktura.makstak)} kr. Krediterer du deler av den, regnes fratrekket på nytt for det som står igjen, så
          kreditnotaen tar bare med det kunden faktisk betaler mindre.
        </p>
      )}
      <label>
        <input type="radio" checked={hel} onChange={() => settHel(true)} /> Krediter hele fakturaen
      </label>
      <label>
        <input type="radio" checked={!hel} onChange={() => settHel(false)} /> Krediter deler av den
      </label>
      {!hel && (
        <table>
          <tbody>
            {faktura.linjer
              .filter((l: any) => l.antall > 0)
              .map((l: any) => (
                <tr key={l.id}>
                  <td>{l.beskrivelse}</td>
                  <td className="dempet liten">av {String(l.antall).replace(".", ",")}</td>
                  <td style={{ width: 100 }}>
                    <input inputMode="decimal" value={antall[l.id] ?? ""} onChange={(e) => settAntall({ ...antall, [l.id]: e.target.value })} />
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
      <Feil melding={h.feil} />
      <div className="knapper" style={{ marginTop: 12 }}>
        <button className="fare" onClick={krediter} disabled={h.opptatt}>
          Lag og send kreditnota
        </button>
      </div>
    </>
  );
}


// ---------------------------------------------------------------------------
// Gjør fakturaen gjentakende
// ---------------------------------------------------------------------------

type Gjenta = { intervall: "maaned" | "kvartal" | "aar"; neste_forfall: string; send_dager_foer: string; slutt_dato: string };
const MND: Record<Gjenta["intervall"], number> = { maaned: 1, kvartal: 3, aar: 12 };

function GjentaValg({ gjenta, endre, nesteForfall, forfall, standardDager }: {
  gjenta: Gjenta | null;
  endre: (g: Gjenta | null, nesteEndret?: boolean) => void;
  nesteForfall: string;
  forfall: string;
  standardDager: number;
}) {
  const dager = gjenta?.send_dager_foer === "" || !gjenta ? standardDager : Number(gjenta.send_dager_foer);
  return (
    <div className="kort gjenta-kort">
      <label className="gjenta-bryter">
        <input
          type="checkbox"
          checked={gjenta !== null}
          onChange={(e) => endre(e.target.checked ? { intervall: "maaned", neste_forfall: "", send_dager_foer: "", slutt_dato: "" } : null, false)}
        />
        Gjenta fakturaen automatisk
      </label>
      {gjenta && (
        <>
          <div className="rad">
            <label>
              Hvor ofte
              <select value={gjenta.intervall} onChange={(e) => endre({ ...gjenta, intervall: e.target.value as Gjenta["intervall"] })}>
                <option value="maaned">Hver måned</option>
                <option value="kvartal">Hvert kvartal</option>
                <option value="aar">Hvert år</option>
              </select>
            </label>
            <label>
              Neste forfall
              <input
                type="date"
                value={nesteForfall}
                min={forfall ? leggTilDager(forfall, 1) : undefined}
                onChange={(e) => endre({ ...gjenta, neste_forfall: e.target.value }, Boolean(e.target.value))}
              />
            </label>
            <label>
              Send dager før forfall
              <input type="number" min={0} max={60} placeholder={String(standardDager)} value={gjenta.send_dager_foer} onChange={(e) => endre({ ...gjenta, send_dager_foer: e.target.value })} />
            </label>
            <label>
              Sluttdato (valgfri)
              <input type="date" value={gjenta.slutt_dato} min={nesteForfall || undefined} onChange={(e) => endre({ ...gjenta, slutt_dato: e.target.value })} />
            </label>
          </div>
          <p className="liten dempet gjenta-forklaring">
            {nesteForfall ? `Neste faktura lages og sendes ${dato(leggTilDager(nesteForfall, -dager))} med forfall ${dato(nesteForfall)}, ` : "Neste faktura lages "}
            med de samme linjene, notatet og mottakerne. Gjentakelsen starter når denne fakturaen sendes, og du finner den under{" "}
            <Link to="/gjentakende">Gjentakende</Link>.
          </p>
        </>
      )}
    </div>
  );
}
