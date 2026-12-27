// Tellingen av innkommende EHF-fakturaer (sider/Innkommende.tsx): merket på fanen Innkommende og
// på Fakturaer i menyen. Hentes hvert annet minutt, når appen kommer fram igjen og når noe er endret.
import { useEffect, useSyncExternalStore } from "react";
import { hent } from "./api";

export type Antall = { alle: number; nye: number; ubetalte: number; forfalte: number; mottak: boolean };

const TOM: Antall = { alle: 0, nye: 0, ubetalte: 0, forfalte: 0, mottak: false };
let antall: Antall = TOM;
const lyttere = new Set<() => void>();
const settAntall = (a: Antall) => {
  if ((Object.keys(TOM) as (keyof Antall)[]).every((k) => a[k] === antall[k])) return;
  antall = a;
  lyttere.forEach((f) => f());
};
const ENDRET = "hi4:innkommende-endret";
export const innkommendeEndret = () => window.dispatchEvent(new Event(ENDRET));

export const useInnkommendeAntall = () =>
  useSyncExternalStore(
    (f) => (lyttere.add(f), () => void lyttere.delete(f)),
    () => antall,
  );

// Kalles én gang (App.tsx) for organisasjonen som er valgt; null når den ikke skal hentes.
export function useHentInnkommendeAntall(orgId: string | null) {
  useEffect(() => {
    settAntall(TOM);
    if (!orgId) return;
    let nr = 0; // svar på en eldre henting gjelder ikke
    const sjekk = () => {
      if (document.visibilityState !== "visible") return;
      const mitt = ++nr;
      hent<Antall>(`/org/${orgId}/innkommende/antall`)
        .then((a) => mitt === nr && settAntall(a))
        .catch(() => {});
    };
    sjekk();
    const tid = window.setInterval(sjekk, 120_000);
    document.addEventListener("visibilitychange", sjekk);
    window.addEventListener(ENDRET, sjekk);
    return () => {
      nr++;
      clearInterval(tid);
      document.removeEventListener("visibilitychange", sjekk);
      window.removeEventListener(ENDRET, sjekk);
    };
  }, [orgId]);
}
