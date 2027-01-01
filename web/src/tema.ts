// Lyst, mørkt eller systemets utseende. Valget gjelder denne enheten (lagres lokalt).
// index.html setter data-tema før siden tegnes; her følges endringer i valget og i systemet.
import { useSyncExternalStore } from "react";

export type Tema = "system" | "lys" | "mork";

const NOKKEL = "faktura.tema";
const ENDRET = "faktura-tema";
const systemet = () => window.matchMedia("(prefers-color-scheme: dark)");

export function lesTema(): Tema {
  try {
    const t = localStorage.getItem(NOKKEL);
    return t === "lys" || t === "mork" ? t : "system";
  } catch {
    return "system";
  }
}

export function brukTema(t: Tema = lesTema()) {
  const mork = t === "mork" || (t === "system" && systemet().matches);
  document.documentElement.setAttribute("data-tema", mork ? "mork" : "lys");
  // «only»: nettleseren skal ikke farge om siden selv (mørk modus i Samsung Internet og «Mørke
  // nettsteder» i Chrome på Android), for appen har sitt eget mørke utseende.
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", mork ? "only dark" : "only light");
  oppdaterTemafarge();
}

// Fargen nettleseren bruker rundt siden (statuslinjen i Safari og på Android, også i installert
// app): som toppen av siden, papir i lyst utseende og i blanketten (blankett.tsx), ellers den
// mørke toppen (--meny-bg i mørkt utseende), så statuslinjen og toppen har samme farge.
// Låseskjermen (Applaas.tsx) er nattblå i begge utseendene.
export function oppdaterTemafarge() {
  const rot = document.documentElement;
  const farge = rot.classList.contains("laast")
    ? "#0d1530"
    : rot.classList.contains("blankett-side") || rot.getAttribute("data-tema") !== "mork"
      ? "#fcfcfd"
      : "#070b18";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", farge);
}

export function settTema(t: Tema) {
  try {
    if (t === "system") localStorage.removeItem(NOKKEL);
    else localStorage.setItem(NOKKEL, t);
  } catch {
    /* privat modus: gjelder til appen lukkes */
  }
  brukTema(t);
  window.dispatchEvent(new Event(ENDRET));
}

// Valget, oppdatert når det endres her (bryteren i toppfeltet og i innstillingene) eller i
// en annen fane.
function lytt(f: () => void) {
  window.addEventListener(ENDRET, f);
  window.addEventListener("storage", f);
  return () => {
    window.removeEventListener(ENDRET, f);
    window.removeEventListener("storage", f);
  };
}
export const useTema = () => useSyncExternalStore(lytt, lesTema);

// Om systemet viser mørkt akkurat nå, oppdatert når det bytter.
export const useSystemMorkt = () =>
  useSyncExternalStore(
    (f) => {
      const m = systemet();
      m.addEventListener("change", f);
      return () => m.removeEventListener("change", f);
    },
    () => systemet().matches,
  );

// Neste valg for knappen (TemaBryter.tsx): først det motsatte av det systemet viser, så det samme,
// så systemet igjen. Da endrer de to første trykkene alltid utseendet.
export function nesteTema(t: Tema, systemMorkt: boolean): Tema {
  const motsatt: Tema = systemMorkt ? "lys" : "mork";
  if (t === "system") return motsatt;
  if (t === motsatt) return systemMorkt ? "mork" : "lys";
  return "system";
}

// Følg systemet når det bytter (f.eks. mørkt om kvelden) så lenge valget er «System».
export function startTema() {
  brukTema();
  systemet().addEventListener("change", () => lesTema() === "system" && brukTema());
  window.addEventListener("storage", (e) => e.key === NOKKEL && brukTema());
}
