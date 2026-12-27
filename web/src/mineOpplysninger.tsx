// Brukeren laster ned opplysningene om kontoen sin som en JSON-fil (GET /api/meg/opplysninger,
// 0135_mine_opplysninger.sql): innsyn og dataportabilitet for det vi er behandlingsansvarlig for.
// Under Innstillinger → Min konto → Opplysningene mine, og på siden for en konto som venter på
// godkjenning (sider/Innlogging.tsx).
import { lastNed } from "./api";
import { nettsted } from "./blankett";
import { Feil, useHandling } from "./felles";
import { iDag } from "./format";

export const lastNedOpplysningene = () => lastNed("/meg/opplysninger", `admin-konsoll-opplysningene-mine-${iDag()}.json`);

// Kortet under Innstillinger → Min konto → Opplysningene mine.
export function MineOpplysninger() {
  const h = useHandling();
  return (
    <div className="kort">
      <h2 style={{ marginTop: 0 }}>Opplysningene mine</h2>
      <p className="dempet">
        Last ned det Admin Konsoll har lagret om kontoen din, som en fil (JSON) du kan lese eller ta med deg: e-postadressen og
        navnet, organisasjonene og rollene dine, avtalene du har godtatt, passkeys, enhetene med varsler, koblingen til
        Google Disk og KI-assistentene du har koblet til.
      </p>
      <p className="dempet">
        Det organisasjonene har registrert om deg, for eksempel ansattkortet, timene og lønnen, hører til dem. Be organisasjonen
        om innsyn i det. Les mer i{" "}
        <a href={`${nettsted().url}/personvern.html`} target="_blank" rel="noopener">
          personvernerklæringen
        </a>
        .
      </p>
      <Feil melding={h.feil} />
      <div className="knapper">
        <button type="button" disabled={h.opptatt} onClick={() => h.kjor(lastNedOpplysningene)}>
          Last ned opplysningene mine
        </button>
      </div>
    </div>
  );
}
