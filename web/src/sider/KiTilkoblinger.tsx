// Innstillinger → Min konto → KI-tilkoblinger: adressen KI-assistentene kobles til (MCP, docs/mcp.md),
// og tilkoblingene som virker: brukerens egne, og som eier eller administrator også de andre i
// organisasjonen. Brukeren godkjenner hver tilkobling på samtykkesiden (KobleTil.tsx).
import { useState } from "react";
import { api, hent } from "../api";
import { Feil, useData, useHandling } from "../felles";
import { dato } from "../format";

export type Tilgang = "faktura:les" | "faktura:utkast" | "rapporter:les";

// Tilgangene slik brukeren ser dem (samtykkesiden og listen under).
export const TILGANGSTEKST: Record<Tilgang, { navn: string; kort: string; tekst: string }> = {
  "faktura:les": {
    navn: "Lese Faktura",
    kort: "lese",
    tekst: "Fakturaene, kundene, produktene, nøkkeltallene og rapportene i Faktura.",
  },
  "faktura:utkast": {
    navn: "Lage kunder og fakturautkast",
    kort: "lage utkast",
    tekst: "Assistenten sender, endrer og sletter aldri noe. Utkastene ser du over og sender selv i appen.",
  },
  "rapporter:les": {
    navn: "Lese de andre rapportene",
    kort: "andre rapporter",
    tekst: "Rapportene i Personal, Lønn og Regnskap som du har tilgang til.",
  },
};

export const ROLLENAVN: Record<string, string> = {
  eier: "Eier",
  admin: "Administrator",
  fakturerer: "Fakturerer",
  regnskap: "Regnskap",
  les: "Les",
  ansatt: "Ansatt",
  tilpasset: "Egen rolle",
};

type Tilkobling = {
  id: string;
  org_id: string;
  org_navn: string;
  bruker_navn: string | null;
  bruker_epost: string;
  egen: boolean;
  klient_navn: string;
  tilganger: Tilgang[];
  opprettet: string;
  sist_brukt: string | null;
};

// Adressen assistentene kobles til: API-et på samme domene som appen.
export const mcpAdresse = () => `${window.location.origin}/api/mcp`;

export function KiTilkoblinger() {
  const { data, feil, last } = useData<Tilkobling[]>(() => hent("/ki-tilkoblinger/tilkoblinger"), []);
  const h = useHandling();
  const [kopiert, settKopiert] = useState(false);
  const adresse = mcpAdresse();
  const egne = (data ?? []).filter((t) => t.egen);
  const andre = (data ?? []).filter((t) => !t.egen);

  async function kopier() {
    try {
      await navigator.clipboard.writeText(adresse);
      settKopiert(true);
    } catch {
      h.settFeil("Nettleseren lot oss ikke kopiere. Merk adressen og kopier den selv.");
    }
  }

  async function trekk(t: Tilkobling) {
    const hvem = t.egen ? "" : ` (${t.bruker_navn ?? t.bruker_epost})`;
    if (!confirm(`Koble fra ${t.klient_navn}${hvem} for ${t.org_navn}? Assistenten mister tilgangen med en gang.`)) return;
    await h.kjor(async () => (await api("POST", `/ki-tilkoblinger/tilkoblinger/${t.id}/trekk`, {}), true));
    last();
  }

  const rader = (liste: Tilkobling[]) => (
    <table className="kompakt">
      <tbody>
        {liste.map((t) => (
          <tr key={t.id}>
            <td>
              <strong>{t.klient_navn}</strong> · {t.org_navn}
              {!t.egen && <span className="dempet"> · {t.bruker_navn ?? t.bruker_epost}</span>}
              <div className="dempet liten">
                {t.tilganger.map((x) => TILGANGSTEKST[x]?.kort ?? x).join(", ")} · koblet til {dato(t.opprettet)} ·{" "}
                {t.sist_brukt ? `sist brukt ${dato(t.sist_brukt)}` : "ikke brukt ennå"}
              </div>
            </td>
            <td className="hoyre">
              <button
                type="button"
                className="lenke"
                disabled={h.opptatt}
                aria-label={`Koble fra ${t.klient_navn} for ${t.org_navn}`}
                onClick={() => void trekk(t)}
              >
                Koble fra
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <div className="kort">
      <h2 style={{ marginTop: 0 }}>KI-tilkoblinger</h2>
      <p className="dempet liten">
        Koble Claude, ChatGPT eller en annen KI-assistent til Admin Konsoll, så kan du spørre den om fakturaene, kundene og rapportene dine,
        og be den lage fakturautkast. Assistenten sender aldri noe: utkastene ser du over og sender selv her i appen. Hver tilkobling gjelder
        én organisasjon, og assistenten ser bare det du selv har tilgang til.
      </p>

      <h3>Slik kobler du til</h3>
      <p className="dempet liten">
        Legg til Admin Konsoll som kobling (MCP-server) i assistenten, med denne adressen. Assistenten sender deg hit for å logge inn og velge
        organisasjonen og tilgangene.
      </p>
      <div className="kopier-felt">
        <code>{adresse}</code>
        <button type="button" onClick={() => void kopier()}>
          {kopiert ? "Kopiert" : "Kopier adressen"}
        </button>
      </div>
      <ul className="dempet liten ki-veiledning">
        <li>
          <strong>Claude</strong> (nettet og appene): legg til en egen kobling («custom connector») med adressen.
        </li>
        <li>
          <strong>ChatGPT</strong>: slå på utviklermodus, og legg til en app («connector») med adressen.
        </li>
        <li>
          <strong>Claude Code</strong>: <code>claude mcp add --transport http admin-konsoll {adresse}</code>
        </li>
        <li>
          <strong>Cursor og VS Code</strong>: legg til en MCP-server av typen HTTP med adressen.
        </li>
      </ul>

      <h3>Koblet til</h3>
      {data && !egne.length && <p className="dempet liten">Du har ikke koblet til noen KI-assistent ennå.</p>}
      {egne.length > 0 && rader(egne)}
      {andre.length > 0 && (
        <>
          <h3>De andre i organisasjonen</h3>
          <p className="dempet liten">Som eier eller administrator ser du tilkoblingene til de andre, og kan koble dem fra.</p>
          {rader(andre)}
        </>
      )}
      <Feil melding={h.feil ?? feil} />
    </div>
  );
}
