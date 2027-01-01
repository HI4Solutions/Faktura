import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { updateProfile } from "firebase/auth";
import { hentAuth } from "./firebase";
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { api } from "./api";
import { Feil, Laster, Tom } from "./felles";
import {
  KontoProvider, erAdmin, erAnsatt, harFunksjon, kanLonn, kanPersonal, kanSeFakturaer, kanSeLonn, kanSePersonal, kanSeRegnskap, kanSkrive, timerOgFerie, useKonto, visFakturadelen, type Funksjon,
} from "./konto";
import { Innlogging, VenterPaaGodkjenning } from "./sider/Innlogging";
import { APP_STI } from "./appsti";
import { BekreftEpost, BekreftLenke } from "./sider/Bekreftelse";
import { forslagFraRegistrering, NyOrganisasjon } from "./sider/NyOrganisasjon";
import { SikreKontoPort } from "./sider/SikreKonto";
import { GodtaAvtaler } from "./avtaler";
import { Oversikt } from "./sider/Oversikt";
import { AnsattOversikt } from "./sider/AnsattOversikt";
import { Kunder, Produkter } from "./sider/Register";
import { Importer } from "./sider/Importer";
import { FakturaSkjema, FakturaVisning, Fakturaliste } from "./sider/Fakturaer";
import { FlereFakturaer } from "./sider/Flere";
import { Innstillinger } from "./sider/Innstillinger";
import { Verifisering } from "./sider/Verifisering";
import { Admin } from "./sider/Admin";
import { Gjentakende } from "./sider/Gjentakende";
import { SendFraPaaminnelse } from "./sider/Paaminnelser";
import { Rapporter } from "./sider/Rapporter";
import { BankTilbake, Innbetalinger } from "./sider/Bank";
import { MvaIdporten } from "./sider/RegnskapMva";
import { Ansatte } from "./sider/Ansatte";
import { Timer } from "./sider/Timer";
import { Vakter } from "./sider/Vakter";
import { Ferie } from "./sider/Ferie";
import { MittFravaerSide } from "./sider/Fravaer";
import { MinSide } from "./sider/MinSide";
import { Beskjeder, useUlesteBeskjeder } from "./sider/Beskjeder";
import { useUlesteInnboks } from "./sider/Innboks";
import { Sjekklister } from "./sider/Sjekklister";
import { Lonn } from "./sider/Lonn";
import { Regnskap } from "./sider/Regnskap";
import { Logo } from "./Logo";
import { EnkelBlankett } from "./blankett";
import { PwaBannere, usePwa, useVarselNavigering } from "./Pwa";
import { AppLaas } from "./Applaas";
import { TemaBryter } from "./TemaBryter";
import { installer } from "./pwa";
import { Assistent } from "./assistent";
import { iFakturadelen, visInnkommende } from "./fakturameny";
import { useHentInnkommendeAntall, useInnkommendeAntall } from "./innkommendeAntall";
import { Innkommende } from "./sider/Innkommende";
import { KobleTil } from "./sider/KobleTil";
import { Hovedmeny } from "./hovedmeny";
import { SkattekortGodkjent } from "./sider/Skattekort";
import { Menyark, PlattformKnapp, UlesteTall, bunnModuler, initialer, nye, snarveier, useBunnValg, useUtfoldet, type MenyIkon, type MenyPunkt, type Modul } from "./meny";
import {
  IkonAarsoppgjor, IkonAarsregnskap, IkonAnlegg, IkonAnsatte, IkonAvskrivning, IkonBalanse, IkonBank, IkonBilag, IkonBjelle, IkonBytte, IkonEkstraTimer, IkonFaktura, IkonFerie,
  IkonFravaer, IkonHoyre, IkonInnstillinger, IkonInstaller, IkonKalender, IkonKlokke, IkonKontoplan, IkonKunder, IkonLedigeVakter, IkonLoggUt, IkonLonn, IkonMineVakter, IkonMva,
  IkonOversikt, IkonPeriodisering, IkonPerson, IkonProdukter, IkonRapport, IkonRegnskap, IkonReise, IkonSjekkliste, IkonSkatteetaten, IkonSkattekort, IkonSkjold, IkonTavle,
  IkonTimebank, IkonUtgift, IkonVelg,
} from "./ikoner";

const orgType: Record<string, string> = { foretak: "Foretak", regnskapsbyraa: "Regnskapsbyrå", privatperson: "Privatperson" };

// Sidemenyen på PC har fast bredde og samme oppbygning på alle sider: modulene (Oversikt, Faktura,
// Personal, Lønn, Regnskap og Rapporter; de ansatte har sine egne) under hverandre, og sidene i en
// modul foldet ut rett under den (typene og menyen på mobil: meny.tsx). Sidene står uten ikon, med en
// strek ned fra modulen. Plattformen står ikke i menyen, men bak tannhjulet ved navnet
// (PlattformKnapp, bare for plattformadministratoren).
function MenyLenke({ x }: { x: MenyPunkt }) {
  return (
    <Link to={x.til} className={x.aktiv ? "active" : undefined} aria-current={x.aktiv ? "page" : undefined}>
      <span className="modul-navn">{x.tekst}</span>
      <UlesteTall n={x.teller ?? 0} />
    </Link>
  );
}

// En modul i menyen: en lenke når modulen har én side, ellers en knapp som folder sidene ut under
// modulen eller sammen igjen. Antall nye (beskjedene) står ved modulen.
function ModulKnapp({ m, apen, velg }: { m: Modul; apen: boolean; velg: (m: Modul) => void }) {
  const teller = nye(m);
  const innhold = (
    <>
      <m.Ikon />
      <span className="modul-navn">{m.navn}</span>
      <UlesteTall n={teller} />
    </>
  );
  if (m.punkter.length === 1)
    return (
      <Link to={m.punkter[0]!.til} className={`modul${m.aktiv ? " active" : ""}`} aria-current={m.aktiv ? "page" : undefined} title={m.navn}>
        {innhold}
      </Link>
    );
  return (
    <button
      type="button"
      className={`modul${m.aktiv ? " active" : ""}${apen ? " apen" : ""}`}
      aria-expanded={apen}
      aria-controls={apen ? `sider-${m.id}` : undefined}
      onClick={() => velg(m)}
    >
      {innhold}
      <span className="modul-pil">
        <IkonHoyre storrelse={16} />
      </span>
    </button>
  );
}

// Sidene i en modul, foldet ut under den, med en overskrift der en ny gruppe begynner (Regnskap).
function Undersider({ m }: { m: Modul }) {
  return (
    <div id={`sider-${m.id}`} className="meny-sider" role="group" aria-label={m.navn}>
      {m.punkter.map((x, i) => (
        <Fragment key={x.til}>
          {x.gruppe && x.gruppe !== m.punkter[i - 1]?.gruppe && <div className="meny-gruppenavn">{x.gruppe}</div>}
          <MenyLenke x={x} />
        </Fragment>
      ))}
    </div>
  );
}

// En side som hører til en funksjon organisasjonen ikke har (funksjonene i Administrasjon).
function Krever({ kode, navn, children }: { kode: Funksjon | Funksjon[]; navn: string; children: ReactNode }) {
  const { org } = useKonto();
  if ((Array.isArray(kode) ? kode : [kode]).some((k) => harFunksjon(org, k))) return <>{children}</>;
  return (
    <>
      <h1>{navn}</h1>
      <div className="kort">
        <Tom ikon={<IkonSkjold storrelse={22} />} tittel={`${navn} er ikke slått på`}>
          <p>Funksjonen er ikke slått på for {org?.navn}. Ta kontakt med Admin Konsoll hvis dere vil ha den.</p>
        </Tom>
      </div>
    </>
  );
}

function Invitasjon() {
  const { token } = useParams();
  const { oppdater, velgOrg } = useKonto();
  const nav = useNavigate();
  const [feil, settFeil] = useState<string | null>(null);
  useEffect(() => {
    api("POST", "/invitasjoner/aksepter", { token })
      .then(async (r) => {
        velgOrg(r.org_id);
        await oppdater();
        nav("/");
      })
      .catch((e) => settFeil(e.message));
  }, [token]);
  return feil ? <Feil melding={feil} /> : <Laster />;
}

// Brukere uten navn (registrert før navn ble påkrevd) må fylle det inn.
function OppgiNavn() {
  const { oppdater, loggUt } = useKonto();
  const [navn, settNavn] = useState("");
  const [feil, settFeil] = useState<string | null>(null);
  async function lagre(e: FormEvent) {
    e.preventDefault();
    try {
      await api("PATCH", "/meg", { navn: navn.trim() });
      const a = await hentAuth();
      if (a.currentUser) await updateProfile(a.currentUser, { displayName: navn.trim() });
      await oppdater();
    } catch (err) {
      settFeil((err as Error).message);
    }
  }
  return (
    <EnkelBlankett navn="Ny konto" tittel="Hva heter du?" tekst="Vises for andre i organisasjonen">
      <form onSubmit={lagre}>
        <p>Navnet vises for andre i organisasjonen og i revisjonsloggen.</p>
        <label className="felt">
          <span className="lbl">
            <span className="nr" aria-hidden="true">1.1</span>Fullt navn
          </span>
          <input autoComplete="name" required minLength={2} autoFocus value={navn} onChange={(e) => settNavn(e.target.value)} />
        </label>
        <Feil melding={feil} />
        <div className="knapper">
          <button className="primar">Lagre</button>
          <button type="button" className="lenke" onClick={loggUt}>
            Logg ut
          </button>
        </div>
      </form>
    </EnkelBlankett>
  );
}

// Ny faktura: skjemaet starter på nytt når adressen endres, f.eks. fra en kopi til en tom faktura.
function NyFaktura() {
  const { search } = useLocation();
  return <FakturaSkjema key={search} />;
}

function Ramme() {
  const { meg, org, velgOrg, loggUt } = useKonto();
  const [ny, settNy] = useState(false);
  // Menyarket på mobil (meny.tsx): «meny» er hele menyen, id-en til en modul bare sidene i den.
  const [ark, settArk] = useState<string | null>(null);
  const { kanInstallere } = usePwa();
  useVarselNavigering();
  const sted = useLocation();
  const nav = useNavigate();
  // Ny side: lukk menyen og start øverst (ellers lander man midt på siden etter en lang liste).
  useEffect(() => {
    settArk(null);
    window.scrollTo(0, 0);
  }, [sted.pathname]);

  // Mobil: skjul bunnmenyen mens tastaturet er oppe, så den ikke dekker feltet man skriver i.
  // Den kommer tilbake litt etter at feltet mister fokus: ellers dukker den opp under fingeren
  // idet man trykker på en knapp nederst (som «Send faktura»), og trykket går tapt.
  useEffect(() => {
    const erFelt = (e: Event) => {
      const el = e.target as HTMLElement;
      return el.matches?.("textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])");
    };
    let tid: number | undefined;
    const inn = (e: FocusEvent) => {
      if (!erFelt(e)) return;
      clearTimeout(tid);
      document.body.classList.add("skriver");
    };
    const ut = (e: FocusEvent) => {
      if (!erFelt(e)) return;
      clearTimeout(tid);
      tid = window.setTimeout(() => document.body.classList.remove("skriver"), 300);
    };
    document.addEventListener("focusin", inn);
    document.addEventListener("focusout", ut);
    return () => {
      clearTimeout(tid);
      document.removeEventListener("focusin", inn);
      document.removeEventListener("focusout", ut);
    };
  }, []);
  const orgs = meg?.organisasjoner ?? [];
  // Ansatte (rollen ansatt) ser bare timene sine. Ellers: Ansatte og Timer når det er slått på.
  const ansatt = erAnsatt(org);
  const visAnsatte = !ansatt && !!org?.personal && kanSePersonal(org);
  const visTimer = ansatt || (!!org?.personal && (kanSePersonal(org) || !!org.ansatt_id));
  const visVakter = harFunksjon(org, "vaktplan");
  // Feriebanken: eier og administrator (og en egen rolle med Personal) ser alle, den ansatte seg
  // selv (regnskap ser den ikke).
  const visFerie = visVakter && !!org?.personal && (ansatt || kanPersonal(org));
  // Beskjeder til rollene: alle i organisasjonen, når Ansatte og timer er slått på. Telleren viser
  // de nye (ikke mens man er på siden).
  const visBeskjeder = !!org?.personal;
  // Sjekklister (Sjekklister.tsx): alle i organisasjonen, når funksjonen er på; serveren avgjør
  // hvilke sjekklister hver ser (rollene) og hvem som lager dem og lukker avvikene.
  const visSjekklister = !!org?.personal && harFunksjon(org, "sjekklister");
  // Lønn: eier, administrator og regnskap (og en egen rolle med Lønn) ser lønnskjøringene, og den
  // som er ansatt, sine egne lønnsslipper (funksjonen «Lønn» bygger på ansatte og timer).
  const visLonn = harFunksjon(org, "lonn") && !!org?.personal && ((!ansatt && kanSeLonn(org)) || !!org.ansatt_id);
  // Fakturaene, kundene og produktene: modulen Faktura, for dem som ser fakturaene.
  const visFaktura = visFakturadelen(org);
  // Rapporter (felles rapportmodul): fakturarapportene med funksjonen «Rapporter», og personal- og
  // lønnsrapportene for eier, administrator og regnskap. Serveren velger rapport for rapport.
  // Regnskap (anleggsmidlene og saldoavskrivningene): eier, administrator og regnskap.
  const visRegnskap = !ansatt && harFunksjon(org, "regnskap") && kanSeRegnskap(org);
  const visRapporter =
    !ansatt &&
    ((visFaktura && harFunksjon(org, "rapporter")) || visRegnskap || (kanSePersonal(org) && harFunksjon(org, "ansatte")) || (kanSeLonn(org) && harFunksjon(org, "lonn")));
  const uleste = useUlesteBeskjeder(org?.id, visBeskjeder);
  const nyeBeskjeder = sted.pathname === "/beskjeder" ? 0 : uleste;
  // Uleste e-poster i innboksen for plattformen (Plattform → Innboks): tallet på tannhjulet.
  const nyInnboks = useUlesteInnboks(!!meg?.plattformadmin);
  // Innkommende EHF-fakturaer: merket på Fakturaer i menyen og på fanen Innkommende.
  useHentInnkommendeAntall(org && !ansatt && visFaktura && harFunksjon(org, "ehf") && kanSeFakturaer(org) ? org.id : null);
  const innkommende = useInnkommendeAntall();
  const nyeInnkommende = visInnkommende(org, innkommende) ? innkommende.nye : 0;
  // Personalmodulen (Ansatte, Vaktplan, Timer, Ferie og Beskjeder): tettere på mobil (styles.css).
  const iPersonal = /^\/(ansatte|vakter|timer|ferie|beskjeder|sjekklister|lonn|fravaer|meg)(\/|$)/.test(sted.pathname);
  // Eier og administrator har Timer og Ferie som ett punkt, «Timer og ferie» (Ferie er en fane på Timer).
  const iTimerOgFerie = sted.pathname === "/timer" || (timerOgFerie(org) && sted.pathname === "/ferie");
  // Menyen til de ansatte: det som ellers ligger i faner på sidene (vaktene, timene, lønnen), er
  // egne punkter, i grupper. Bunnmenyen på mobil har Kalender, Ekstra timer, Fravær og Min side,
  // og resten under «Mer».
  const her = new URLSearchParams(sted.search);
  // På siden, med fanen (eller uten fane i adressen, når fanen er den siden viser først).
  const paa = (sti: string, fane: string, forst = false) => sted.pathname === sti && (her.get("fane") === fane || (forst && !her.get("fane")));
  // Kalenderen og tavla: ikke for en som har sluttet (ser_planen).
  const ansattSerPlanen = ansatt && visVakter && org?.ser_planen !== false;
  // bunn: med i bunnmenyen (bunnAktiv: valgt der, der et punkt står for flere i sidemenyen).
  type AnsattPunkt = {
    til: string;
    Ikon: (p: { storrelse?: number }) => ReactNode;
    tekst: string;
    kort?: string;
    aktiv: boolean;
    teller?: number;
    bunn?: boolean;
    bunnAktiv?: boolean;
  };
  const ansattGrupper: [string, AnsattPunkt[]][] = !ansatt
    ? []
    : (
        [
          [
            "Vakter",
            visVakter
              ? [
                  ansattSerPlanen && {
                    til: "/vakter?fane=plan&visning=turnus",
                    Ikon: IkonKalender,
                    tekst: "Kalender",
                    aktiv: paa("/vakter", "plan", true) || paa("/vakter", "kalender"),
                    bunn: true,
                    bunnAktiv: sted.pathname === "/vakter",
                  },
                  { til: "/vakter?fane=mine", Ikon: IkonMineVakter, tekst: "Mine vakter", aktiv: paa("/vakter", "mine", !ansattSerPlanen) },
                  { til: "/vakter?fane=ledige", Ikon: IkonLedigeVakter, tekst: "Ledige vakter", aktiv: paa("/vakter", "ledige") },
                  org?.vaktbytte !== "av" && { til: "/vakter?fane=bytter", Ikon: IkonBytte, tekst: "Bytte vakter", aktiv: paa("/vakter", "bytter") },
                  ansattSerPlanen && { til: "/vakter?fane=tavle", Ikon: IkonTavle, tekst: "Tavle", aktiv: paa("/vakter", "tavle") },
                ]
              : [],
          ],
          [
            "Timer og fravær",
            [
              { til: "/timer", Ikon: IkonKlokke, tekst: "Timer", aktiv: paa("/timer", "mine", true) && her.get("send") !== "1" },
              {
                til: "/timer?send=1",
                Ikon: IkonEkstraTimer,
                tekst: "Send ekstra timer",
                kort: "Ekstra timer",
                aktiv: sted.pathname === "/timer" && her.get("send") === "1",
                bunn: true,
                bunnAktiv: sted.pathname === "/timer",
              },
              !!org?.timebank && { til: "/timer?fane=timebank", Ikon: IkonTimebank, tekst: "Timebank", aktiv: paa("/timer", "timebank") },
              visVakter && { til: "/fravaer?ny=1", Ikon: IkonFravaer, tekst: "Registrer fravær", kort: "Fravær", aktiv: sted.pathname === "/fravaer", bunn: true },
              visFerie && { til: "/ferie", Ikon: IkonFerie, tekst: "Ferie", aktiv: sted.pathname === "/ferie" },
            ],
          ],
          ["Sjekklister", [visSjekklister && { til: "/sjekklister", Ikon: IkonSjekkliste, tekst: "Sjekklister", aktiv: sted.pathname === "/sjekklister" }]],
          [
            "Lønn",
            visLonn
              ? [
                  { til: "/lonn?fane=mine", Ikon: IkonLonn, tekst: "Lønnsslipper", aktiv: paa("/lonn", "mine", true) },
                  { til: "/lonn?fane=reiser", Ikon: IkonReise, tekst: "Reiser", aktiv: paa("/lonn", "reiser") },
                ]
              : [],
          ],
          [
            "Meg",
            [
              { til: "/meg", Ikon: IkonPerson, tekst: "Min side", aktiv: sted.pathname === "/meg" },
              visBeskjeder && { til: "/beskjeder", Ikon: IkonBjelle, tekst: "Beskjeder", aktiv: sted.pathname === "/beskjeder", teller: nyeBeskjeder },
            ],
          ],
        ] as [string, (AnsattPunkt | false)[]][]
      )
        .map(([navn, punkter]): [string, AnsattPunkt[]] => [navn, punkter.filter((x): x is AnsattPunkt => !!x)])
        .filter(([, punkter]) => punkter.length > 0);
  // Regnskapet: fanene på Regnskap som sider, i grupper (Regnskap.tsx; uten fane i adressen er det
  // bilagene).
  const regnskapFane = sted.pathname === "/regnskap" ? (her.get("fane") ?? "bilag") : null;
  const regnskapPunkter: [string, string, MenyIkon, string][] = [
    ["bilag", "Bilag", IkonBilag, "Daglig"],
    ["utgifter", "Utgifter", IkonUtgift, "Daglig"],
    ["bank", "Bank", IkonBank, "Daglig"],
    ["mva", "Mva", IkonMva, "Skatt og avgift"],
    ["skatteetaten", "Skatteetaten", IkonSkatteetaten, "Skatt og avgift"],
    ["saldobalanse", "Saldobalanse", IkonBalanse, "Avslutning"],
    ["periodiseringer", "Periodiseringer", IkonPeriodisering, "Avslutning"],
    ["aarsoppgjor", "Årsoppgjør", IkonAarsoppgjor, "Avslutning"],
    ["aarsregnskap", "Årsregnskap", IkonAarsregnskap, "Avslutning"],
    ["anlegg", "Anleggsmidler", IkonAnlegg, "Eiendeler og kontoer"],
    ["saldo", "Saldoavskrivninger", IkonAvskrivning, "Eiendeler og kontoer"],
    ["kontoer", "Kontoer", IkonKontoplan, "Eiendeler og kontoer"],
  ];
  // Plattformadministratoren (GitHub-variabelen ADMIN_EPOSTER) har sin egen oversikt over plattformen,
  // organisasjonene, driften og innboksen (fanene i Admin.tsx), bak tannhjulet ved navnet.
  const iPlattform = sted.pathname === "/admin";

  // Sidemenyen: modulene (Oversikt øverst, så Faktura, Personal, Lønn, Regnskap og Rapporter; de
  // ansatte har sine egne grupper). En modul med én side er en vanlig lenke. Konto (Innstillinger)
  // står nederst som før.
  const punkt = (til: string, Ikon: MenyIkon, tekst: string, aktiv: boolean, teller?: number, gruppe?: string): MenyPunkt => ({ til, Ikon, tekst, aktiv, teller, gruppe });
  const modul = (id: string, navn: string, Ikon: MenyIkon, punkter: (MenyPunkt | false | null | undefined)[], aktiv = false): Modul => {
    const p = punkter.filter((x): x is MenyPunkt => !!x);
    return { id, navn, Ikon, punkter: p, aktiv: aktiv || p.some((x) => x.aktiv) };
  };
  // Ikonet til gruppene i menyen til de ansatte.
  const ansattModul: Record<string, MenyIkon> = {
    Vakter: IkonKalender,
    "Timer og fravær": IkonKlokke,
    Sjekklister: IkonSjekkliste,
    Lønn: IkonLonn,
    Meg: IkonPerson,
  };
  const forside = org?.type === "regnskapsbyraa" ? "Klienter" : "Oversikt";
  // Lønnen: fanene på Lønn som punkter (Lonn.tsx); lederen ser kjøringene først, ellers egne slipper.
  const lonnLeder = !ansatt && kanSeLonn(org);
  const moduler = [
    org && modul("oversikt", forside, IkonOversikt, [punkt("/", IkonOversikt, forside, sted.pathname === "/")]),
    ...(org && !ansatt
      ? [
          visFaktura &&
            modul("faktura", "Faktura", IkonFaktura, [
              punkt("/fakturaer", IkonFaktura, "Fakturaer", iFakturadelen(sted.pathname), nyeInnkommende),
              punkt("/kunder", IkonKunder, "Kunder", sted.pathname.startsWith("/kunder")),
              punkt("/produkter", IkonProdukter, "Produkter", sted.pathname.startsWith("/produkter")),
            ]),
          modul("personal", "Personal", IkonAnsatte, [
            visAnsatte && punkt("/ansatte", IkonAnsatte, "Ansatte", sted.pathname.startsWith("/ansatte")),
            visTimer && visVakter && punkt("/vakter", IkonKalender, "Vaktplan", sted.pathname === "/vakter"),
            visTimer && { ...punkt("/timer", IkonKlokke, timerOgFerie(org) ? "Timer og ferie" : "Timer", iTimerOgFerie), kort: "Timer" },
            visBeskjeder && punkt("/beskjeder", IkonBjelle, "Beskjeder", sted.pathname === "/beskjeder", nyeBeskjeder),
            visSjekklister && punkt("/sjekklister", IkonSjekkliste, "Sjekklister", sted.pathname === "/sjekklister"),
          ]),
          visLonn &&
            modul(
              "lonn",
              "Lønn",
              IkonLonn,
              [
                lonnLeder && punkt("/lonn?fane=kjoringer", IkonLonn, "Lønnskjøringer", paa("/lonn", "kjoringer", true)),
                lonnLeder && punkt("/lonn?fane=amelding", IkonRapport, "A-melding", paa("/lonn", "amelding")),
                // Skattekortene (koblingen til Skatteetaten og de ansattes skattekort), også siden Altinn sender tilbake til.
                lonnLeder && punkt("/lonn?fane=skattekort", IkonSkattekort, "Skattekort", paa("/lonn", "skattekort") || sted.pathname.startsWith("/skattekort")),
                // Trekkpåleggene fra Skatteetaten (utleggstrekk i lønnen).
                lonnLeder && punkt("/lonn?fane=trekkpaalegg", IkonSkatteetaten, "Trekkpålegg", paa("/lonn", "trekkpaalegg")),
                lonnLeder && kanLonn(org) && punkt("/lonn?fane=sykepenger", IkonFravaer, "Sykepenger", paa("/lonn", "sykepenger")),
                lonnLeder && punkt("/lonn?fane=aar", IkonKalender, "Årsoversikt", paa("/lonn", "aar")),
                lonnLeder && punkt("/lonn?fane=reiser", IkonReise, "Reiser", paa("/lonn", "reiser")),
                !!org.ansatt_id && punkt("/lonn?fane=mine", IkonPerson, "Mine lønnsslipper", paa("/lonn", "mine", !lonnLeder)),
                !!org.ansatt_id && !lonnLeder && punkt("/lonn?fane=reiser", IkonReise, "Mine reiser", paa("/lonn", "reiser")),
              ],
              sted.pathname === "/lonn" || sted.pathname.startsWith("/skattekort"),
            ),
          // Regnskap og Rapporter: ikke for byrået selv (klientene har sine).
          visRegnskap &&
            org.type !== "regnskapsbyraa" &&
            modul(
              "regnskap",
              "Regnskap",
              IkonRegnskap,
              regnskapPunkter.map(([fane, tekst, Ikon, gruppe]) =>
                punkt(fane === "bilag" ? "/regnskap" : `/regnskap?fane=${fane}`, Ikon, tekst, regnskapFane === fane, undefined, gruppe),
              ),
              sted.pathname === "/regnskap",
            ),
          visRapporter && org.type !== "regnskapsbyraa" && modul("rapporter", "Rapporter", IkonRapport, [punkt("/rapporter", IkonRapport, "Rapporter", sted.pathname === "/rapporter")]),
        ]
      : []),
    ...(org && ansatt
      ? ansattGrupper.map(([navn, punkter]) =>
          modul(
            `ansatt-${navn}`,
            navn,
            ansattModul[navn] ?? IkonPerson,
            punkter.map((x) => punkt(x.til, x.Ikon, x.tekst, x.aktiv, x.teller)),
          ),
        )
      : []),
  ].filter((m): m is Modul => !!m && m.punkter.length > 0);
  // Modulen med siden man er på (med flere sider).
  const aktivModul = moduler.find((m) => m.aktiv && m.punkter.length > 1)?.id ?? null;
  // Sidemenyen på PC: modulene som er foldet ut, huskes på enheten. Et trykk på en modul folder den
  // ut eller sammen, og bare den, så det man trykker på, blir stående der det er. Modulen man går
  // inn i, foldes ut; folder man den sammen, står den sånn til man går til en annen modul.
  const [utfoldet, foldUt] = useUtfoldet();
  const [sammenfoldet, settSammenfoldet] = useState<string | null>(null);
  useEffect(() => {
    settSammenfoldet(null);
    if (aktivModul) foldUt(aktivModul, true);
  }, [aktivModul, foldUt]);
  const erUtfoldet = (m: Modul) => m.punkter.length > 1 && (utfoldet.has(m.id) || (m.id === aktivModul && sammenfoldet !== m.id));
  const velgModul = (m: Modul) => {
    const ut = !erUtfoldet(m);
    foldUt(m.id, ut);
    if (m.id === aktivModul) settSammenfoldet(ut ? null : m.id);
  };
  const siderIMenyen = moduler.some((m) => m.id === aktivModul && erUtfoldet(m));
  // Siden man går til, står synlig i lista (den ruller når mange moduler er foldet ut).
  const menyliste = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const liste = menyliste.current;
    const her = liste?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!liste || !her) return;
    const [l, h] = [liste.getBoundingClientRect(), her.getBoundingClientRect()];
    if (h.top < l.top) liste.scrollTop -= l.top - h.top + 8;
    else if (h.bottom > l.bottom) liste.scrollTop += h.bottom - l.bottom + 8;
  }, [sted.pathname, sted.search]);

  // Mobil (meny.tsx): siden man sist var på i hver modul, som modulen i bunnmenyen åpner.
  const [sisteSide, settSisteSide] = useState<Record<string, string>>({});
  const herSide = moduler.find((m) => m.id === aktivModul)?.punkter.find((x) => x.aktiv)?.til;
  useEffect(() => {
    if (aktivModul && herSide) settSisteSide((s) => (s[aktivModul] === herSide ? s : { ...s, [aktivModul]: herSide }));
  }, [aktivModul, herSide]);
  const modulSide = (m: Modul) => m.punkter.find((x) => x.til === sisteSide[m.id])?.til ?? m.punkter[0]!.til;
  // Bunnmenyen: Oversikt, snarveiene og «Meny» (de ansatte har sine egne punkter). Modulene i den
  // velges i menyarket når det er flere enn det er plass til.
  const [bunnValg, settBunnValg] = useBunnValg(org?.id);
  // Ny faktura: plussen blant snarveiene (når Faktura har dem) og knappen øverst i docken på iPhone Duo.
  const nyFaktura = !ansatt && !!org && visFaktura && kanSkrive(org);
  const snarvei = ansatt ? [] : snarveier(moduler, bunnValg, nyFaktura);
  const bunnmoduler = moduler.filter((m) => m.id !== "oversikt");
  const velgBareModuler = snarvei.some((s) => s.type === "modul") && bunnmoduler.length > snarvei.length;
  // Nye beskjeder som ikke står på en snarvei, gir en prikk på «Meny». Uleste e-poster i innboksen
  // står på tannhjulet i toppfeltet.
  const vist = snarvei.reduce((n, s) => n + (s.type === "modul" ? nye(s.modul) : s.type === "side" ? (s.punkt.teller ?? 0) : 0), 0);
  const prikkPaaMeny = nyeBeskjeder + nyeInnkommende > vist;
  // Er siden ikke i bunnmenyen (en modul som ikke står der, eller Innstillinger), er «Meny» markert.
  // Plattformen er tannhjulet i toppfeltet, som da er markert.
  const iBunnmenyen =
    sted.pathname === "/" ||
    iPlattform ||
    snarvei.some((s) => (s.type === "modul" ? s.modul.aktiv : s.type === "side" ? s.punkt.aktiv : sted.pathname === "/fakturaer/ny")) ||
    ansattGrupper.some(([, punkter]) => punkter.some((x) => x.bunn && (x.bunnAktiv ?? x.aktiv)));
  // Kontoen nederst i menyarket, som i sidemenyen på PC.
  const konto: MenyPunkt[] = [
    ...(org ? [{ til: "/innstillinger", Ikon: IkonInnstillinger, tekst: "Innstillinger", aktiv: sted.pathname === "/innstillinger" }] : []),
    // Verifiseringen krever organisasjonsnummer (Enhetsregisteret).
    ...(org?.verifisering === "ny" && org.orgnr && org.direkte_medlem && erAdmin(org)
      ? [{ til: "/verifisering", Ikon: IkonSkjold, tekst: "Verifiser organisasjon", aktiv: sted.pathname === "/verifisering" }]
      : []),
  ];

  // Plattformadministratoren kommer inn også uten organisasjon (til sin egen oversikt).
  if (ny || (orgs.length === 0 && !meg?.plattformadmin)) {
    // Den første organisasjonen fylles ut fra det brukeren registrerte seg som (person eller
    // organisasjon med organisasjonsnummeret).
    const forslag = orgs.length === 0 ? forslagFraRegistrering(meg?.bruker) : undefined;
    return (
      <div className="innhold frittstaende" style={{ margin: "0 auto" }}>
        <h1>{orgs.length === 0 && !meg?.plattformadmin ? "Velkommen til Admin Konsoll" : "Ny organisasjon"}</h1>
        {orgs.length === 0 && !meg?.plattformadmin && (
          <p className="dempet">
            {/* Uten Faktura blant modulene (bare Personal) er det ikke fakturering det handler om. */}
            {forslag?.type === "foretak"
              ? "Du registrerte deg som organisasjon: organisasjonsnummeret er fylt inn, og navnet og adressen hentes fra Enhetsregisteret. Sjekk opplysningene, godta vilkårene og trykk «Opprett»."
              : forslag?.type === "privatperson"
                ? "Du registrerte deg som person: fakturaene sendes i ditt navn, uten organisasjonsnummer. Sjekk navnet, godta vilkårene og trykk «Opprett»."
                : meg?.bruker.moduler?.length && !meg.bruker.moduler.includes("faktura")
                  ? "Start med å legge inn foretaket ditt."
                  : "Start med å legge inn foretaket du skal fakturere fra, eller regnskapsbyrået ditt. Fakturerer du som privatperson, trenger du ikke organisasjonsnummer."}
          </p>
        )}
        <NyOrganisasjon
          forslag={forslag}
          avbryt={orgs.length || meg?.plattformadmin ? () => settNy(false) : undefined}
          opprettet={() => {
            // Den nye organisasjonen er valgt: lukk skjemaet og gå til oversikten for den.
            settNy(false);
            nav("/");
          }}
        />
        <p className="liten dempet">
          Fått en invitasjon? Åpne lenken i e-posten. · <button className="lenke" onClick={loggUt}>Logg ut</button>
        </p>
      </div>
    );
  }

  // Bruksvilkårene og databehandleravtalen som gjelder, må være godtatt før organisasjonen tas i
  // bruk. Eier eller administrator godtar dem her; de andre ser en melding på oversikten.
  if (org && org.avtaler_godtatt === false && org.direkte_medlem && erAdmin(org)) {
    return (
      <>
        <GodtaAvtaler org={org} />
        <p className="liten dempet" style={{ textAlign: "center" }}>
          {orgs.length > 1 && (
            <>
              <label className="avtale-bytt">
                Bytt organisasjon{" "}
                <select value={org.id} onChange={(e) => velgOrg(e.target.value)}>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.navn}
                    </option>
                  ))}
                </select>
              </label>{" "}
              ·{" "}
            </>
          )}
          <button className="lenke" onClick={loggUt}>
            Logg ut
          </button>
        </p>
      </>
    );
  }

  // Organisasjonen øverst i menyen (på PC og i menyarket på mobil): trykk for å bytte eller lage en ny.
  const orgvelger = (
    <div className="orgvelger" title={org?.navn}>
      <span className="avatar">{initialer(org?.navn ?? "?")}</span>
      <div style={{ minWidth: 0 }}>
        <div className="navn">{org?.navn ?? "Ingen organisasjon"}</div>
        <div className="type">
          {/* Med en egen rolle: navnet på rollen (f.eks. Personalansvarlig). */}
          {org ? (org.rolle === "tilpasset" && org.tilgangsrolle ? org.tilgangsrolle : ansatt ? "Ansatt" : (orgType[org.type] ?? org.type)) : "Plattformadministrator"}
          {org && !org.direkte_medlem ? " · klient" : ""}
        </div>
      </div>
      <span className="pil">
        <IkonVelg storrelse={16} />
      </span>
      <select value={org?.id ?? ""} onChange={(e) => (e.target.value === "__ny" ? settNy(true) : velgOrg(e.target.value))} aria-label="Bytt organisasjon">
        {!org && (
          <option value="" disabled>
            Ingen organisasjon
          </option>
        )}
        {orgs.map((o) => (
          <option key={o.id} value={o.id}>
            {o.navn}
            {o.direkte_medlem ? "" : " (klient)"}
          </option>
        ))}
        <option value="__ny">+ Ny organisasjon</option>
      </select>
    </div>
  );

  return (
    <div className={`ramme${siderIMenyen ? " sider-i-menyen" : ""}${snarvei.some((s) => s.type === "ny-faktura") ? " med-pluss" : ""}`}>
      {/* Mobil: logo øverst (trykk for menyen), utseende og logg ut til høyre; menyen ligger
          også i bunnmenyen («Meny»). */}
      <header className="mobiltopp">
        <button type="button" className="logo-knapp" aria-label="Åpne menyen" aria-haspopup="dialog" aria-controls="mobilmeny" aria-expanded={ark === "meny"} onClick={() => settArk("meny")}>
          <Logo storrelse={30} />
        </button>
        <div className="topp-knapper">
          {meg?.plattformadmin && <PlattformKnapp aktiv={iPlattform} nye={nyInnboks} storrelse={20} />}
          <TemaBryter />
          <button
            type="button"
            className="ikon"
            aria-label="Logg ut"
            title="Logg ut"
            onClick={() => confirm("Logge ut av Admin Konsoll?") && void loggUt()}
          >
            <IkonLoggUt storrelse={20} />
          </button>
        </div>
      </header>
      {/* Bunnmenyen på mobil står fast: Oversikt, snarveiene og «Meny» (meny.tsx). Modulen man er
          i, viser sidene sine i et ark; en annen modul åpner siden man sist var på i den. På den ytre
          skjermen på iPhone Duo står de samme fanene i docken til høyre (hovedmeny.tsx). */}
      <Hovedmeny
        forside={org ? forside : undefined}
        ansatt={ansattGrupper
          .flatMap(([, punkter]) => punkter.filter((x) => x.bunn))
          .map((x) => ({ til: x.til, Ikon: x.Ikon, navn: x.kort ?? x.tekst, aktiv: x.bunnAktiv ?? x.aktiv }))}
        snarvei={snarvei}
        modulSide={modulSide}
        ark={ark}
        visArk={settArk}
        menyAktiv={ark === "meny" || !iBunnmenyen}
        menyNye={prikkPaaMeny ? (nyeInnkommende ? `Meny (${nyeBeskjeder + nyeInnkommende} nye)` : `Meny (${nyeBeskjeder} nye beskjeder)`) : undefined}
        nyFaktura={nyFaktura}
      />
      <Menyark
        ark={ark}
        lukk={() => settArk(null)}
        visMeny={() => settArk("meny")}
        moduler={moduler}
        konto={konto}
        orgvelger={orgvelger}
        bruker={{ navn: meg?.bruker.navn, epost: meg?.bruker.epost }}
        plattform={meg?.plattformadmin ? { aktiv: iPlattform, nye: nyInnboks } : undefined}
        loggUt={() => void loggUt()}
        installer={
          kanInstallere
            ? () => {
                settArk(null);
                void installer();
              }
            : undefined
        }
        bunnvalg={
          velgBareModuler
            ? { moduler: bunnmoduler, valgte: bunnModuler(bunnmoduler, bunnValg).map((m) => m.id), velg: settBunnValg, egetValg: bunnValg !== null }
            : undefined
        }
      />
      {/* PC: sidemenyen står fast med samme bredde på alle sider, med modulene under hverandre og
          sidene i modulene som er foldet ut, under dem. */}
      <div className="sidemeny">
        <nav id="hovedmeny" className="meny" aria-label="Moduler">
          <div className="logo">
            <Logo />
          </div>
          {orgvelger}
          {/* Lista ruller, og bunnen (utseende, navn, tannhjulet for plattformen og logg ut) står
              fast. Oversikt øverst: forsiden for hver rolle (de ansatte har sin egen,
              AnsattOversikt.tsx; et regnskapsbyrå ser klientene). */}
          <div className="meny-liste meny-moduler" ref={menyliste}>
            {moduler.map((m) => (
              <Fragment key={m.id}>
                <ModulKnapp m={m} apen={erUtfoldet(m)} velg={velgModul} />
                {erUtfoldet(m) && <Undersider m={m} />}
              </Fragment>
            ))}
            {/* Konto nederst i lista, som før: Innstillinger er alltid synlig. Uten organisasjon
                (plattformadministratoren) er det bare å installere appen. */}
            {(org || kanInstallere) && <div className="meny-seksjon">Konto</div>}
            {org && (
              <NavLink to="/innstillinger" className="modul">
                <IkonInnstillinger />
                <span className="modul-navn">Innstillinger</span>
              </NavLink>
            )}
            {/* Bare eier og administrator verifiserer (Verifisering.tsx), og det krever organisasjonsnummer. */}
            {org?.verifisering === "ny" && org.orgnr && org.direkte_medlem && erAdmin(org) && (
              <NavLink to="/verifisering" className="modul">
                <IkonSkjold />
                <span className="modul-navn">Verifiser organisasjon</span>
              </NavLink>
            )}
            {kanInstallere && (
              <a href="#" className="modul" onClick={(e) => (e.preventDefault(), void installer())}>
                <IkonInstaller />
                <span className="modul-navn">Installer appen</span>
              </a>
            )}
          </div>
          <div className="meny-fot">
            <div className="meny-tema">
              <span>Utseende</span>
              <TemaBryter />
            </div>
            <div className="bunn">
              <span className="avatar rund" title={meg?.bruker.navn ?? undefined}>
                {initialer(meg?.bruker.navn ?? meg?.bruker.epost ?? "?")}
              </span>
              <div className="hvem">
                <div>{meg?.bruker.navn}</div>
                <span>{meg?.bruker.epost}</span>
              </div>
              {meg?.plattformadmin && <PlattformKnapp aktiv={iPlattform} nye={nyInnboks} />}
              <button className="ikon" onClick={loggUt} title="Logg ut" aria-label="Logg ut">
                <IkonLoggUt />
              </button>
            </div>
          </div>
        </nav>
      </div>
      <main className="innhold" data-modul={iPersonal ? "personal" : undefined}>
        {org && ansatt && (
          <Routes>
            <Route path="/timer" element={<Timer />} />
            <Route path="/vakter" element={<Krever kode="vaktplan" navn="Kalender"><Vakter /></Krever>} />
            <Route path="/fravaer" element={<Krever kode="vaktplan" navn="Fravær"><MittFravaerSide /></Krever>} />
            <Route path="/meg" element={<MinSide />} />
            <Route path="/ferie" element={<Krever kode="vaktplan" navn="Ferie"><Ferie /></Krever>} />
            <Route path="/beskjeder" element={<Krever kode="ansatte" navn="Beskjeder"><Beskjeder /></Krever>} />
            <Route path="/sjekklister" element={<Krever kode="sjekklister" navn="Sjekklister"><Sjekklister /></Krever>} />
            <Route path="/lonn" element={<Krever kode="lonn" navn="Lønn og reiser"><Lonn /></Krever>} />
            <Route path="/mva/idporten" element={<MvaIdporten />} />
            <Route path="/innstillinger" element={<Innstillinger />} />
            {meg?.plattformadmin && <Route path="/admin" element={<Admin />} />}
            <Route path="/invitasjon/:token" element={<Invitasjon />} />
            <Route path="/" element={<AnsattOversikt />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        )}
        {org && !ansatt && (
          <Routes>
            <Route path="/" element={<Oversikt />} />
            <Route path="/fakturaer" element={<Fakturaliste />} />
            <Route path="/fakturaer/ny" element={<NyFaktura />} />
            <Route path="/fakturaer/flere" element={<Krever kode="flere" navn="Flere fakturaer"><FlereFakturaer /></Krever>} />
            <Route path="/fakturaer/:id/endre" element={<FakturaSkjema />} />
            <Route path="/fakturaer/:id" element={<FakturaVisning />} />
            <Route path="/gjentakende" element={<Krever kode={["gjentakende", "paaminnelser"]} navn="Gjentakende fakturaer"><Gjentakende /></Krever>} />
            <Route path="/paaminnelser" element={<Navigate to="/gjentakende?fane=paaminnelser" replace />} />
            <Route path="/paaminnelser/:id" element={<Krever kode="paaminnelser" navn="Påminnelser"><SendFraPaaminnelse /></Krever>} />
            <Route path="/innbetalinger" element={<Krever kode="bank" navn="Innbetalinger"><Innbetalinger /></Krever>} />
            <Route path="/innkommende" element={<Krever kode="ehf" navn="Innkommende fakturaer"><Innkommende /></Krever>} />
            <Route path="/bank/tilbake" element={<Krever kode="bank" navn="Bank"><BankTilbake /></Krever>} />
            <Route path="/kunder" element={<Kunder />} />
            <Route path="/kunder/importer" element={<Krever kode="import" navn="Importer kunder"><Importer key="kunder" type="kunder" /></Krever>} />
            <Route path="/rapporter" element={<Krever kode={["rapporter", "ansatte", "lonn", "regnskap"]} navn="Rapporter"><Rapporter /></Krever>} />
            <Route path="/regnskap" element={<Krever kode="regnskap" navn="Regnskap"><Regnskap /></Krever>} />
            <Route path="/mva/idporten" element={<Krever kode="regnskap" navn="Regnskap"><MvaIdporten /></Krever>} />
            <Route path="/produkter" element={<Produkter />} />
            <Route path="/produkter/importer" element={<Krever kode="import" navn="Importer produkter"><Importer key="produkter" type="produkter" /></Krever>} />
            <Route path="/ansatte" element={<Ansatte />} />
            <Route path="/ansatte/importer" element={<Krever kode="import" navn="Importer ansatte"><Importer key="ansatte" type="ansatte" /></Krever>} />
            <Route path="/vakter" element={<Krever kode="vaktplan" navn="Vaktplan"><Vakter /></Krever>} />
            <Route path="/ferie" element={<Krever kode="vaktplan" navn="Ferie"><Ferie /></Krever>} />
            <Route path="/beskjeder" element={<Krever kode="ansatte" navn="Beskjeder"><Beskjeder /></Krever>} />
            <Route path="/sjekklister" element={<Krever kode="sjekklister" navn="Sjekklister"><Sjekklister /></Krever>} />
            <Route path="/lonn" element={<Krever kode="lonn" navn="Lønn"><Lonn /></Krever>} />
            <Route path="/skattekort/godkjent" element={<Krever kode={["lonn", "regnskap"]} navn="Tilgang i Altinn"><SkattekortGodkjent /></Krever>} />
            <Route path="/timer" element={<Timer />} />
            <Route path="/innstillinger" element={<Innstillinger />} />
            <Route path="/verifisering" element={<Verifisering />} />
            {meg?.plattformadmin && <Route path="/admin" element={<Admin />} />}
            <Route path="/invitasjon/:token" element={<Invitasjon />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        )}
        {/* Uten organisasjon: plattformen, og innstillingene for kontoen (passkeyen som plattformen
            krever, legges til der). */}
        {!org && meg?.plattformadmin && (
          <Routes>
            <Route path="/admin" element={<Admin />} />
            <Route path="/innstillinger" element={<Innstillinger />} />
            <Route path="*" element={<Navigate to="/admin" replace />} />
          </Routes>
        )}
      </main>
      {/* AI-assistenten: for de ansatte bare personaldelen (serveren avgjør hva den kan). */}
      {org && <Assistent key={org.id} />}
    </div>
  );
}

function Sider() {
  const { laster, bruker, meg, loggUt } = useKonto();
  const sted = useLocation();
  // Lenken i e-posten som bekrefter adressen, virker både innlogget og ikke.
  if (sted.pathname === "/bekreft-epost") return <BekreftLenke />;
  if (laster) return <div className="sentrert"><Laster /></div>;
  if (!bruker) return <Innlogging />;
  if (!bruker.emailVerified) return <BekreftEpost epost={bruker.email ?? ""} loggUt={loggUt} />;
  if (!meg) return <div className="sentrert"><Laster /></div>;
  if (!meg.bruker.navn || meg.bruker.navn.trim().length < 2) return <OppgiNavn />;
  // Del 3: passkey eller autentiseringsapp med en gang (SikreKonto.tsx), også for eldre kontoer
  // uten, før venteskjermen og appen.
  return (
    <SikreKontoPort>
      {/* Nye kontoer venter på godkjenning fra Admin Konsoll (en invitasjon godkjenner kontoen). */}
      {(meg.bruker.status ?? "godkjent") !== "godkjent" ? (
        <Routes>
          <Route path="/invitasjon/:token" element={<div className="innhold frittstaende"><Invitasjon /></div>} />
          <Route path="*" element={<VenterPaaGodkjenning />} />
        </Routes>
      ) : (
        <Routes>
          <Route path="/invitasjon/:token" element={<div className="innhold frittstaende"><Invitasjon /></div>} />
          {/* Samtykkesiden for KI-assistentene (MCP): utenfor rammen, som innloggingen før den. */}
          <Route path="/koble-til" element={<KobleTil />} />
          <Route path="*" element={<Ramme />} />
        </Routes>
      )}
    </SikreKontoPort>
  );
}

// Applåsen ligger ytterst, så den kan vises (og Face ID starte) før innloggingen har lastet.
function Innhold() {
  return (
    <AppLaas>
      <Sider />
    </AppLaas>
  );
}

export function App() {
  return (
    <BrowserRouter basename={APP_STI || undefined}>
      <KontoProvider>
        <Innhold />
        <PwaBannere />
      </KontoProvider>
    </BrowserRouter>
  );
}
