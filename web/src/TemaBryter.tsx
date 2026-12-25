// Knappen for utseendet i toppfeltet (og nederst i sidemenyen på PC): hvert trykk bytter mellom
// systemets, lyst og mørkt utseende (rekkefølgen i nesteTema, tema.ts). Ikonet viser valget. Alle
// tre valgene står også under Innstillinger → App.
import { nesteTema, settTema, useSystemMorkt, useTema, type Tema } from "./tema";
import { IkonMaane, IkonSkjerm, IkonSol } from "./ikoner";

const VALG: Record<Tema, { navn: string; til: string; Ikon: typeof IkonSol }> = {
  system: { navn: "System", til: "å følge systemet", Ikon: IkonSkjerm },
  lys: { navn: "Lys", til: "lyst", Ikon: IkonSol },
  mork: { navn: "Mørk", til: "mørkt", Ikon: IkonMaane },
};

export function TemaBryter() {
  const tema = useTema();
  const neste = nesteTema(tema, useSystemMorkt());
  const { navn, Ikon } = VALG[tema];
  const tekst = `Utseende: ${navn}. Trykk for ${VALG[neste].til}.`;
  return (
    <button type="button" className="ikon temaknapp" aria-label={tekst} title={tekst} onClick={() => settTema(neste)}>
      <Ikon storrelse={18} />
      <span className="temaknapp-navn" aria-hidden="true">
        {navn}
      </span>
    </button>
  );
}
