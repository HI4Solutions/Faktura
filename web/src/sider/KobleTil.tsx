// Samtykkesiden for KI-assistentene (MCP, docs/mcp.md): assistenten sender brukeren hit
// (/koble-til?client_id=…&redirect_uri=…&code_challenge=…). Brukeren logger inn som vanlig, krysser av
// for organisasjonene (én, flere eller alle) og tilgangene, og sendes tilbake til assistenten med koden
// (server/src/oauth.ts). Én tilkobling gjelder alle organisasjonene brukeren krysset av for. Å sende
// fakturaer er aldri forhåndsvalgt, og krever å lage utkast.
// Ingenting deles før brukeren trykker «Gi tilgang». Siden vises ikke i en ramme (X-Frame-Options
// i firebase.json, og sjekken under), så ingen kan lure brukeren til å trykke.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useLocation } from "react-router-dom";
import { api, hent } from "../api";
import { Blankett, Delband, Kvittering } from "../blankett";
import { Laster } from "../felles";
import { orgnr } from "../format";
import { useKonto } from "../konto";
import { ROLLENAVN, TILGANGSTEKST, type Tilgang } from "./KiTilkoblinger";

type OrgValg = { id: string; navn: string; orgnr: string | null; rolle: string; kan_skrive: boolean; kan_sende: boolean };
type Foresporsel =
  | { ok: false; feil: string; adresse?: string }
  | {
      ok: true;
      klient: { navn: string; nettside: string | null };
      tilbake: { vert: string; lokal: boolean };
      tilganger: Tilgang[];
      organisasjoner: OrgValg[];
      mfa: boolean;
      krever_mfa: boolean;
    };

const vertFor = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export function KobleTil() {
  const { search } = useLocation();
  const { org: valgtIAppen, loggUt } = useKonto();
  const [svar, settSvar] = useState<Foresporsel | null>(null);
  const [lastFeil, settLastFeil] = useState<string | null>(null);
  const [valgte, settValgte] = useState<string[]>([]);
  const [tilganger, settTilganger] = useState<Tilgang[]>([]);
  const [feil, settFeil] = useState<string | null>(null);
  const [opptatt, settOpptatt] = useState(false);
  const [sendt, settSendt] = useState(false);
  const iRamme = useMemo(() => {
    try {
      return window.top !== window.self;
    } catch {
      return true;
    }
  }, []);

  // Feltene fra assistenten, slik de står i adressen (serveren sjekker dem igjen ved godkjenningen).
  const felt = useMemo(() => Object.fromEntries(new URLSearchParams(search)), [search]);

  useEffect(() => {
    hent<Foresporsel>(`/ki-tilkoblinger/foresporsel?${new URLSearchParams(felt)}`)
      .then((s) => {
        settSvar(s);
        if (!s.ok) return;
        // Forvalgt: organisasjonen brukeren har valgt i appen, eller den ene.
        const forvalg = s.organisasjoner.find((o) => o.id === valgtIAppen?.id) ?? (s.organisasjoner.length === 1 ? s.organisasjoner[0] : undefined);
        settValgte(forvalg ? [forvalg.id] : []);
        // Å sende krysser brukeren av for selv.
        settTilganger(s.tilganger.filter((t) => t !== "faktura:send" && (t !== "faktura:utkast" || forvalg?.kan_skrive !== false)));
      })
      .catch((e) => settLastFeil((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [felt]);

  const alleOrg = svar?.ok ? svar.organisasjoner : [];
  const valgt = alleOrg.filter((o) => valgte.includes(o.id));
  // Utkast går an når rollen kan lage fakturaer i minst én av dem, og sendingen når den kan sende i minst
  // én; ellers ikke (eller før noen er valgt).
  const kanSkrive = valgt.filter((o) => o.kan_skrive).length;
  const kanSende = valgt.filter((o) => o.kan_sende).length;

  function velg(ider: string[]) {
    settValgte(ider);
    const nye = alleOrg.filter((o) => ider.includes(o.id));
    if (!nye.some((o) => o.kan_skrive)) settTilganger((t) => t.filter((x) => x !== "faktura:utkast" && x !== "faktura:send"));
    else if (!nye.some((o) => o.kan_sende)) settTilganger((t) => t.filter((x) => x !== "faktura:send"));
  }

  // Å sende krever å lage utkast: kryss for sende tar med utkast, og uten utkast blir sendingen borte.
  function sett(t: Tilgang, pa: boolean) {
    settTilganger((liste) =>
      pa
        ? [...new Set([...liste, t, ...(t === "faktura:send" ? (["faktura:utkast"] as const) : [])])]
        : liste.filter((x) => x !== t && !(t === "faktura:utkast" && x === "faktura:send")),
    );
  }

  async function tilbake(sti: "godkjenn" | "avvis", ev?: FormEvent) {
    ev?.preventDefault();
    settFeil(null);
    settOpptatt(true);
    try {
      const kropp = sti === "godkjenn" ? { ...felt, organisasjoner: valgte, tilganger: [...new Set<Tilgang>(["faktura:les", ...tilganger])] } : felt;
      const r = await api<{ adresse: string }>("POST", `/ki-tilkoblinger/${sti}`, kropp);
      settSendt(true);
      window.location.assign(r.adresse);
    } catch (e) {
      settFeil((e as Error).message);
      settOpptatt(false);
    }
  }

  if (iRamme)
    return (
      <Blankett kode="AK-3" navn="KI-tilkobling">
        <Delband nr="DEL 1" tittel="Kan ikke vises her" />
        <div className="bl-enkel">
          <p>Av sikkerhetshensyn kan siden for å koble til en KI-assistent ikke vises inne i en annen side. Åpne den i et eget vindu.</p>
        </div>
      </Blankett>
    );
  if (lastFeil || (svar && !svar.ok))
    return (
      <Blankett kode="AK-3" navn="KI-tilkobling">
        <Delband nr="DEL 1" tittel="Tilkoblingen virker ikke" tekst="KI-assistent" />
        <div className="bl-enkel">
          <Kvittering stempel="Avvist" rolle="alert">
            {lastFeil ?? (svar as { feil: string }).feil}
          </Kvittering>
          {svar && !svar.ok && svar.adresse && (
            <div className="knapper">
              <button type="button" className="primar" onClick={() => window.location.assign(svar.adresse!)}>
                Tilbake til assistenten
              </button>
            </div>
          )}
        </div>
      </Blankett>
    );
  if (!svar) return <div className="sentrert"><Laster /></div>;

  const { klient, tilbake: til } = svar;
  const tilbakeTekst = til.lokal ? `${til.vert} (et program på maskinen din)` : til.vert;
  const manglerMfa = svar.krever_mfa && !svar.mfa;
  const ingen = svar.organisasjoner.length === 0;

  if (sendt)
    return (
      <Blankett kode="AK-3" navn="KI-tilkobling">
        <Delband nr="DEL 2" tittel="Sender deg tilbake" tekst={klient.navn} />
        <div className="bl-enkel">
          <p>
            Du sendes nå tilbake til <strong>{tilbakeTekst}</strong>. Kommer du ikke dit, går du tilbake til {klient.navn} selv. Denne siden kan
            du lukke.
          </p>
        </div>
      </Blankett>
    );

  return (
    <Blankett
      kode="AK-3"
      navn="KI-tilkobling"
      handling={
        <button type="button" className="btn txt" onClick={() => void loggUt()}>
          Logg ut
        </button>
      }
    >
      <Delband nr="DEL 1" tittel={`Koble ${klient.navn} til Admin Konsoll`} tekst="Gi tilgang" />
      <div className="bl-skjema">
        <div className="bl-intro">
          <p className="stor2">{klient.navn} ber om tilgang</p>
          <p>
            Assistenten får lese i Admin Konsoll som deg, i organisasjonene du krysser av for, med tilgangene du velger.{" "}
            {svar.tilganger.includes("faktura:send")
              ? "Den sender ingenting til kundene dine uten at du krysser av for «Sende fakturaer», og du kan koble den fra når som helst."
              : "Den kan aldri sende noe til kundene dine, og du kan koble den fra når som helst."}
          </p>
          <p>Gi bare tilgang hvis du selv startet tilkoblingen fra {klient.navn}. Admin Konsoll har ikke sjekket assistenten.</p>
        </div>
        <form className="skjema" onSubmit={(e) => void tilbake("godkjenn", e)}>
          {ingen ? (
            <Kvittering stempel="Ingen" rolle="status" farge="blaa">
              Du er ikke med i noen organisasjon som har Faktura. Assistenten kan bare kobles til en organisasjon med Faktura.
            </Kvittering>
          ) : (
            <fieldset className="modul-valg org-valg">
              <legend>
                <span className="nr" aria-hidden="true">1.1</span>
                {svar.organisasjoner.length > 1 ? "Organisasjonene (sett kryss)" : "Organisasjonen"}
              </legend>
              {svar.organisasjoner.length > 1 && (
                <div className="velg-alle">
                  <span className="dempet">
                    {valgte.length} av {svar.organisasjoner.length} valgt
                  </span>
                  <button type="button" className="btn txt" disabled={valgte.length === svar.organisasjoner.length} onClick={() => velg(svar.organisasjoner.map((o) => o.id))}>
                    Velg alle
                  </button>
                  <button type="button" className="btn txt" disabled={!valgte.length} onClick={() => velg([])}>
                    Velg ingen
                  </button>
                </div>
              )}
              <div className={svar.organisasjoner.length > 8 ? "org-liste mange" : "org-liste"}>
                {svar.organisasjoner.map((o) => {
                  const pa = valgte.includes(o.id);
                  return (
                    <label key={o.id} className={pa ? "valgt" : undefined}>
                      <input type="checkbox" checked={pa} onChange={(e) => velg(e.target.checked ? [...valgte, o.id] : valgte.filter((x) => x !== o.id))} />
                      <span>
                        <strong>{o.navn}</strong>
                        <span className="dempet">{[o.orgnr ? orgnr(o.orgnr) : null, ROLLENAVN[o.rolle] ?? o.rolle].filter(Boolean).join(" · ")}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          <fieldset className="modul-valg">
            <legend>
              <span className="nr" aria-hidden="true">1.2</span>Tilgangene (sett kryss)
            </legend>
            {svar.tilganger.map((t) => {
              const lese = t === "faktura:les";
              const utkast = t === "faktura:utkast";
              const send = t === "faktura:send";
              const gjore = send ? "sende" : "lage";
              const kanIkke = (utkast || send) && valgt.length > 0 && !(send ? kanSende : kanSkrive);
              const pa = lese || (!kanIkke && tilganger.includes(t));
              // Ikke alle de valgte: utkastene og sendingen bare der rollen kan lage og sende fakturaer.
              const antall = send ? kanSende : kanSkrive;
              const noen = (utkast || send) && antall > 0 && antall < valgt.length;
              return (
                <label key={t} className={`${pa ? "valgt" : ""}${lese || kanIkke ? " av" : ""}${send && pa ? " advarsel" : ""}`.trim() || undefined}>
                  <input type="checkbox" checked={pa} disabled={lese || !!kanIkke} onChange={(e) => sett(t, e.target.checked)} />
                  <span>
                    <strong>{TILGANGSTEKST[t].navn}</strong>
                    <span className="dempet">
                      {kanIkke
                        ? valgt.length > 1
                          ? `Rollen din i organisasjonene du har valgt, kan ikke ${gjore} fakturaer.`
                          : `Rollen din i organisasjonen kan ikke ${gjore} fakturaer.`
                        : TILGANGSTEKST[t].tekst}
                      {lese ? " Alltid med." : ""}
                      {send && !kanIkke ? " Krever at assistenten kan lage utkast." : ""}
                      {noen ? ` Bare i organisasjonene der rollen din kan ${gjore} fakturaer.` : ""}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
          {manglerMfa && (
            <Kvittering stempel="Totrinn" rolle="alert">
              For å gi en KI-assistent tilgang må du være logget inn med passkey eller med kode fra autentiseringsappen. Logg ut og inn igjen med
              en av dem. Har du ingen, legger du den til under Innstillinger → Min konto → Innlogging, og starter tilkoblingen på nytt fra
              assistenten.
            </Kvittering>
          )}
          {feil && (
            <Kvittering stempel="Avvist" rolle="alert">
              {feil}
            </Kvittering>
          )}
          <div className="send">
            <button type="button" className="btn sec" disabled={opptatt} onClick={() => void tilbake("avvis")}>
              Avbryt
            </button>
            <button className="btn pri" disabled={opptatt || ingen || manglerMfa || !valgte.length}>
              Gi tilgang →
            </button>
          </div>
        </form>
        <div className="bl-detaljer">
          <div className="bl-info">
            <div>
              <span className="lbl">Assistent</span>
              <span className="v">{klient.navn}</span>
            </div>
            {klient.nettside && (
              <div>
                <span className="lbl">Nettside</span>
                <span className="v">
                  <a href={klient.nettside} target="_blank" rel="noopener noreferrer">
                    {vertFor(klient.nettside)}
                  </a>
                </span>
              </div>
            )}
            {svar.organisasjoner.length > 1 && (
              <div>
                <span className="lbl">Organisasjoner</span>
                <span className="v">{valgte.length ? `${valgte.length} valgt` : "Ingen valgt ennå"}</span>
              </div>
            )}
            <div>
              <span className="lbl">Sendes tilbake til</span>
              <span className="v">{tilbakeTekst}</span>
            </div>
            <div>
              <span className="lbl">Koble fra</span>
              <span className="v">Når som helst, under Innstillinger → Min konto → KI-tilkoblinger</span>
            </div>
          </div>
        </div>
      </div>
    </Blankett>
  );
}
