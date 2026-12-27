// Fakturaer, gjentakende fakturaer, innbetalinger og innkommende fakturaer er én side med ett
// punkt i menyen («Fakturaer»): fanene øverst (Alle, Utkast, Ubetalt, Betalt, Kreditert,
// Gjentakende, Innbetalinger og Innkommende) bytter mellom dem. Gjentakende og Innbetalinger har de
// samme adressene som før (/gjentakende og /innbetalinger), så lenker og varsler virker som før.
// Innkommende (EHF fra leverandørene) har et merke som lyser når det har kommet nye.
import { useNavigate } from "react-router-dom";
import { harFunksjon, kanSeFakturaer, useKonto, type MinOrg } from "./konto";
import { UlesteTall } from "./meny";
import { useInnkommendeAntall } from "./innkommendeAntall";

const STIER = ["/fakturaer", "/gjentakende", "/innbetalinger", "/paaminnelser", "/innkommende"];
// Siden hører til fakturadelen (menypunktet «Fakturaer» er valgt).
export const iFakturadelen = (sti: string) => STIER.some((s) => sti === s || sti.startsWith(`${s}/`));

const STATUSER: [string, string][] = [
  ["", "Alle"],
  ["utkast", "Utkast"],
  ["utstedt", "Ubetalt"],
  ["betalt", "Betalt"],
  ["kreditert", "Kreditert"],
];

// valgt: statusen i fakturalisten («» er alle), eller «gjentakende» eller «innbetalinger».
// velgStatus: i fakturalisten byttes statusen uten å laste siden på nytt.
// Innkommende vises når organisasjonen tar imot EHF, eller når det har kommet noen.
export function visInnkommende(org: MinOrg | null | undefined, a: { alle: number; mottak: boolean }) {
  return harFunksjon(org, "ehf") && kanSeFakturaer(org) && (a.mottak || a.alle > 0);
}

// valgt: statusen i fakturalisten («» er alle), eller «gjentakende», «innbetalinger» eller «innkommende».
// velgStatus: i fakturalisten byttes statusen uten å laste siden på nytt.
export function Fakturafaner({ valgt, velgStatus }: { valgt: string; velgStatus?: (status: string) => void }) {
  const { org } = useKonto();
  const nav = useNavigate();
  const innkommende = useInnkommendeAntall();
  const faner = [...STATUSER];
  if (harFunksjon(org, "gjentakende") || harFunksjon(org, "paaminnelser")) faner.push(["gjentakende", "Gjentakende"]);
  if (harFunksjon(org, "bank")) faner.push(["innbetalinger", "Innbetalinger"]);
  if (valgt === "innkommende" || visInnkommende(org, innkommende)) faner.push(["innkommende", "Innkommende"]);
  const velg = (v: string) => {
    if (v === "gjentakende" || v === "innbetalinger" || v === "innkommende") nav(`/${v}`);
    else if (velgStatus) velgStatus(v);
    else nav(v ? `/fakturaer?status=${v}` : "/fakturaer");
  };
  return (
    <div className="faner fakturafaner" role="tablist" aria-label="Fakturaer">
      {faner.map(([v, t]) => (
        <button key={v} type="button" role="tab" aria-selected={valgt === v} className={valgt === v ? "valgt" : ""} onClick={() => velg(v)}>
          {t}
          {v === "innkommende" && <UlesteTall n={innkommende.nye} />}
        </button>
      ))}
    </div>
  );
}
