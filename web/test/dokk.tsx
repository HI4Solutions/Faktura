// Testsiden for docken på iPhone Duo (dokk.test.mjs): hovedmenyen fra appen (hovedmeny.tsx) med
// eksempeldata, i en ramme som i App.tsx: toppfeltet, innholdet, bannerne, AI-knappen og menyarket.
// Siden er index.html med denne fila i stedet for main.tsx, så skriptet i <head> er det samme.
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/styles.css";
import { Hovedmeny } from "../src/hovedmeny";
import { IkonFaktura, IkonKunder, IkonRapport } from "../src/ikoner";
import type { MenyIkon, Snarvei } from "../src/meny";

// ?mange: så mange faner at lista i docken ruller, og den man er på (Fakturaer), står nesten nederst.
const mange = new URLSearchParams(location.search).has("mange");
const side = (til: string, tekst: string, Ikon: MenyIkon, aktiv = false, teller?: number): Snarvei => ({
  type: "side",
  punkt: { til, tekst, Ikon, aktiv, teller },
});
const snarvei: Snarvei[] = mange
  ? [...Array.from({ length: 11 }, (_, i) => side(`/side-${i + 1}`, `Side ${i + 1}`, IkonRapport)), side("/fakturaer", "Fakturaer", IkonFaktura, true)]
  : [side("/fakturaer", "Fakturaer", IkonFaktura, true, 2), { type: "ny-faktura" }, side("/kunder", "Kunder", IkonKunder)];

function Testside() {
  const [ark, settArk] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ark && !dialog.current?.open) dialog.current?.showModal();
  }, [ark]);
  return (
    <>
      <div className="ramme">
        <header className="mobiltopp">
          <button type="button" className="logo-knapp">
            Admin Konsoll
          </button>
          <div className="topp-knapper">
            <button type="button" className="ikon" aria-label="Logg ut">
              ×
            </button>
          </div>
        </header>
        <Hovedmeny
          forside="Oversikt"
          ansatt={[]}
          snarvei={snarvei}
          modulSide={(m) => m.punkter[0]!.til}
          ark={ark}
          visArk={settArk}
          menyAktiv={ark === "meny"}
          menyNye="Meny (3 nye beskjeder)"
        />
        <main className="innhold">
          <h1>Fakturaer</h1>
          {Array.from({ length: 40 }, (_, i) => (
            <p key={i}>Linje {i + 1}</p>
          ))}
        </main>
      </div>
      <div className="bannere">
        <div className="banner">Ny versjon av appen</div>
      </div>
      <button type="button" className="assistent-knapp" aria-label="AI-assistent">
        AI
      </button>
      <dialog ref={dialog} id="mobilmeny" className="menyark" onClose={() => settArk(null)}>
        <p>Menyen</p>
      </dialog>
    </>
  );
}

createRoot(document.getElementById("app")!).render(
  <MemoryRouter initialEntries={["/fakturaer"]}>
    <Testside />
  </MemoryRouter>,
);
