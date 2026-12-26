// Hovedmenyen på mobil: bunnmenyen nederst og, på den ytre skjermen på iPhone Duo, docken i
// kolonnen til høyre, under klokken. Begge lages av de samme dataene (Oversikt, snarveiene eller de
// ansattes punkter, og «Meny»), og CSS velger hvilken som vises: docken når skriptet i index.html
// har satt data-dock på <html> (styles.css, «iPhone Duo»). Øverst i docken står, som i andre apper
// der, en knapp tilbake til forrige side og «Ny faktura». Snarveiene og arkene: meny.tsx.
import { useEffect, useLayoutEffect, useRef } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { IkonMeny, IkonOversikt, IkonPluss, IkonVenstre } from "./ikoner";
import { UlesteTall, nye, type MenyIkon, type Modul, type Snarvei } from "./meny";

// Et punkt de ansatte har i menyen (de har sine egne i stedet for snarveiene).
export type AnsattFane = { til: string; Ikon: MenyIkon; navn: string; aktiv: boolean };

type Props = {
  // Forsiden (Oversikt, eller Klienter for et regnskapsbyrå); uten organisasjon er den ikke med.
  forside?: string;
  ansatt: AnsattFane[];
  snarvei: Snarvei[];
  // Siden en modul åpner: der man sist var i den.
  modulSide: (m: Modul) => string;
  // Arket som er åpent (menyarket, «meny», eller sidene i modulen man er i), og å åpne et.
  ark: string | null;
  visArk: (ark: string) => void;
  // «Meny» er markert når menyarket er åpent, eller siden ikke står i menyen.
  menyAktiv: boolean;
  // Nye beskjeder eller e-poster som ikke står på en snarvei: navnet på «Meny» med tallet, og en prikk.
  menyNye?: string;
  // Brukeren kan lage fakturaer: «Ny faktura» øverst i docken (i bunnmenyen er plussen en snarvei).
  nyFaktura: boolean;
};

// En snarvei til en side eller en modul som fane: navnet, ikonet, tallet på de nye og om den er aktiv.
const somFane = (s: Exclude<Snarvei, { type: "ny-faktura" }>) =>
  s.type === "side" ? { id: s.punkt.til, ...s.punkt, navn: s.punkt.kort ?? s.punkt.tekst, teller: s.punkt.teller ?? 0 } : { ...s.modul, teller: nye(s.modul) };

// Fanene i docken: bare ikonet (navnet er skjult tekst og title), og den man er på, er fylt med
// aksentfargen.
const dokk = ({ isActive }: { isActive: boolean }) => (isActive ? "dock-item aktiv" : "dock-item");

// Finnes det en side å gå tilbake til i appen? React Router teller sidene i historikken (idx i
// history.state, 0 for den første); uten den (MemoryRouter i testene) har den første siden nøkkelen
// «default». Kommer man tilbake fra en annen side (banken, ID-porten), begynner tellingen på nytt.
function kanGaaTilbake(nokkel: string) {
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === "number" ? idx > 0 : nokkel !== "default";
}

// Er lista i docken for lang for skjermen, rulles fanen man er på, fram i den. Bare lista rulles:
// med scrollIntoView ville siden også flyttet seg.
function visAktiv(liste: HTMLElement | null) {
  if (!liste || !document.documentElement.hasAttribute("data-dock")) return;
  const fane = liste.querySelector<HTMLElement>(".dock-item.aktiv");
  if (!fane || liste.scrollHeight <= liste.clientHeight) return;
  const l = liste.getBoundingClientRect();
  const f = fane.getBoundingClientRect();
  // Innenfor rammen og luften inni lista (6 px, styles.css).
  const topp = l.top + liste.clientTop + 6;
  const bunn = topp + liste.clientHeight - 12;
  if (f.top < topp) liste.scrollTop -= topp - f.top;
  else if (f.bottom > bunn) liste.scrollTop += f.bottom - bunn;
}

export function Hovedmeny({ forside, ansatt, snarvei, modulSide, ark, visArk, menyAktiv, menyNye, nyFaktura }: Props) {
  const liste = useRef<HTMLUListElement>(null);
  const nav = useNavigate();
  const tilbake = kanGaaTilbake(useLocation().key);
  // Etter hver endring (ny side, arket, snarveiene), og når vinduet endres og docken kommer fram.
  useLayoutEffect(() => visAktiv(liste.current));
  useEffect(() => {
    const vis = () => visAktiv(liste.current);
    window.addEventListener("resize", vis);
    return () => window.removeEventListener("resize", vis);
  }, []);

  return (
    <>
      <nav className="bunnmeny" aria-label="Hovedmeny">
        {forside !== undefined && (
          <NavLink to="/" end>
            <IkonOversikt storrelse={22} />
            <span>{forside}</span>
          </NavLink>
        )}
        {ansatt.map((x) => (
          <Link key={x.til} to={x.til} className={x.aktiv ? "active" : undefined} aria-current={x.aktiv ? "page" : undefined}>
            <x.Ikon storrelse={22} />
            <span>{x.navn}</span>
          </Link>
        ))}
        {snarvei.map((s) => {
          if (s.type === "ny-faktura")
            return (
              <NavLink key="ny-faktura" to="/fakturaer/ny" className="ny" aria-label="Ny faktura">
                <span className="pluss">
                  <IkonPluss storrelse={24} />
                </span>
              </NavLink>
            );
          const x = somFane(s);
          const innhold = (
            <>
              <span className="bunn-ikon">
                <x.Ikon storrelse={22} />
                <UlesteTall n={x.teller} />
              </span>
              <span>{x.navn}</span>
            </>
          );
          if (s.type === "modul" && s.modul.aktiv && s.modul.punkter.length > 1)
            return (
              <button
                key={x.id}
                type="button"
                className="active"
                aria-current="true"
                aria-haspopup="dialog"
                aria-expanded={ark === s.modul.id}
                aria-controls="mobilmeny"
                onClick={() => visArk(s.modul.id)}
              >
                {innhold}
              </button>
            );
          return (
            <Link key={x.id} to={s.type === "modul" ? modulSide(s.modul) : s.punkt.til} className={x.aktiv ? "active" : undefined} aria-current={x.aktiv ? "page" : undefined}>
              {innhold}
            </Link>
          );
        })}
        <button
          type="button"
          className={menyAktiv ? "aktiv" : undefined}
          aria-haspopup="dialog"
          aria-expanded={ark === "meny"}
          aria-controls="mobilmeny"
          aria-label={menyNye}
          onClick={() => visArk("meny")}
        >
          <span className="bunn-ikon">
            <IkonMeny storrelse={22} />
            {menyNye !== undefined && <span className="ulest-prikk" />}
          </span>
          <span>Meny</span>
        </button>
      </nav>
      {/* Docken: de samme fanene loddrett, bare ikonene. Den vises bare med data-dock (styles.css). */}
      <nav className="side-dock" aria-label="Hovedmeny">
        {/* Øverst: tilbake og «Ny faktura». Plassen til tilbake-knappen står også når det ikke er noen
            side å gå tilbake til, så knappene og fanene ikke flytter seg under fingeren. */}
        <div className="dock-topp">
          {tilbake ? (
            <button type="button" className="dock-knapp" title="Tilbake" onClick={() => nav(-1)}>
              <span className="sr-only">Tilbake</span>
              <IkonVenstre storrelse={24} />
            </button>
          ) : (
            <span className="dock-plass" />
          )}
          {nyFaktura && (
            <NavLink to="/fakturaer/ny" className="dock-knapp ny" title="Ny faktura">
              <span className="sr-only">Ny faktura</span>
              <IkonPluss storrelse={24} />
            </NavLink>
          )}
        </div>
        <ul ref={liste}>
          {forside !== undefined && (
            <li>
              <NavLink to="/" end className={dokk} title={forside}>
                <span className="sr-only">{forside}</span>
                <IkonOversikt storrelse={24} />
              </NavLink>
            </li>
          )}
          {ansatt.map((x) => (
            <li key={x.til}>
              <Link to={x.til} className={dokk({ isActive: x.aktiv })} aria-current={x.aktiv ? "page" : undefined} title={x.navn}>
                <span className="sr-only">{x.navn}</span>
                <x.Ikon storrelse={24} />
              </Link>
            </li>
          ))}
          {snarvei.map((s) => {
            // Plussen står øverst i docken, ikke blant fanene.
            if (s.type === "ny-faktura") return null;
            const x = somFane(s);
            const innhold = (
              <>
                <span className="sr-only">{x.navn}</span>
                <span className="bunn-ikon">
                  <x.Ikon storrelse={24} />
                  <UlesteTall n={x.teller} />
                </span>
              </>
            );
            return (
              <li key={x.id}>
                {s.type === "modul" && s.modul.aktiv && s.modul.punkter.length > 1 ? (
                  <button
                    type="button"
                    className={dokk({ isActive: true })}
                    aria-current="true"
                    aria-haspopup="dialog"
                    aria-expanded={ark === s.modul.id}
                    aria-controls="mobilmeny"
                    title={x.navn}
                    onClick={() => visArk(s.modul.id)}
                  >
                    {innhold}
                  </button>
                ) : (
                  <Link
                    to={s.type === "modul" ? modulSide(s.modul) : s.punkt.til}
                    className={dokk({ isActive: x.aktiv })}
                    aria-current={x.aktiv ? "page" : undefined}
                    title={x.navn}
                  >
                    {innhold}
                  </Link>
                )}
              </li>
            );
          })}
          <li>
            <button
              type="button"
              className={dokk({ isActive: menyAktiv })}
              aria-haspopup="dialog"
              aria-expanded={ark === "meny"}
              aria-controls="mobilmeny"
              title="Meny"
              onClick={() => visArk("meny")}
            >
              <span className="sr-only">{menyNye ?? "Meny"}</span>
              <span className="bunn-ikon">
                <IkonMeny storrelse={24} />
                {menyNye !== undefined && <span className="ulest-prikk" />}
              </span>
            </button>
          </li>
        </ul>
      </nav>
    </>
  );
}
