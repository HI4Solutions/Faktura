// Innstillinger → Min konto → KI-tilkoblinger: adressen KI-assistentene kobles til (MCP, docs/mcp.md),
// og tilkoblingene som virker, med organisasjonene: brukerens egne, og som eier eller administrator også
// de andres til organisasjonene sine. Brukeren godkjenner hver tilkobling, for én eller flere
// organisasjoner, på samtykkesiden (KobleTil.tsx).
import { useState } from "react";
import { api, hent } from "../api";
import { Feil, useData, useHandling } from "../felles";
import { dato } from "../format";

export type Tilgang = "faktura:les" | "faktura:utkast" | "faktura:send" | "rapporter:les";

// Tilgangene slik brukeren ser dem (samtykkesiden og listen under).
export const TILGANGSTEKST: Record<Tilgang, { navn: string; kort: string; tekst: string }> = {
  "faktura:les": {
    navn: "Lese Faktura",
    kort: "lese",
    tekst: "Fakturaene, kundene, produktene, nøkkeltallene og rapportene i Faktura.",
  },
  "faktura:utkast": {
    navn: "Lage kunder, produkter og fakturautkast",
    kort: "lage utkast",
    tekst: "Lage og endre kunder, produkter og fakturautkast, og slette utkast. Med bare denne sender assistenten ingenting: utkastene ser du over og sender selv i appen.",
  },
  "faktura:send": {
    navn: "Sende fakturaer",
    kort: "sende",
    tekst:
      "Sende fakturaer, kreditnotaer og påminnelser rett til kundene dine, lage gjentakende fakturaer og registrere betalinger. Det som er sendt, kan ikke trekkes tilbake. Assistenten blir bedt om å spørre deg først, og kan sende høyst 100 ganger i døgnet.",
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
  // Alle for brukerens egne; for de andres bare dem der brukeren er eier eller administrator.
  organisasjoner: { id: string; navn: string }[];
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

// «KI AS», «KI AS og Annet AS» eller «KI AS, Annet AS og Tredje AS».
const oppramset = (navn: string[]) => (navn.length > 1 ? `${navn.slice(0, -1).join(", ")} og ${navn[navn.length - 1]}` : (navn[0] ?? ""));
// I listen: de tre første, og hvor mange til.
const kortListe = (navn: string[]) => (navn.length > 3 ? `${navn.slice(0, 3).join(", ")} og ${navn.length - 3} til` : oppramset(navn));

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
    const navn = t.organisasjoner.map((o) => o.navn);
    // Brukerens egen kobles fra helt. I en annens tas organisasjonene her ut; den virker videre i de
    // andre organisasjonene den gjelder.
    const sporsmal = t.egen
      ? `Koble fra ${t.klient_navn} for ${navn.length > 2 ? `alle de ${navn.length} organisasjonene` : navn.length === 2 ? "begge organisasjonene" : navn[0]}? Assistenten mister tilgangen med en gang.`
      : `Koble fra ${t.klient_navn} (${t.bruker_navn ?? t.bruker_epost}) for ${oppramset(navn)}? Assistenten mister tilgangen der med en gang.`;
    if (!confirm(sporsmal)) return;
    await h.kjor(async () => (await api("POST", `/ki-tilkoblinger/tilkoblinger/${t.id}/trekk`, {}), true));
    last();
  }

  const rader = (liste: Tilkobling[]) => (
    <table className="kompakt">
      <tbody>
        {liste.map((t) => (
          <tr key={t.id}>
            <td>
              <strong>{t.klient_navn}</strong> ·{" "}
              <span title={t.organisasjoner.length > 3 ? oppramset(t.organisasjoner.map((o) => o.navn)) : undefined}>
                {kortListe(t.organisasjoner.map((o) => o.navn))}
              </span>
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
                aria-label={`Koble fra ${t.klient_navn} for ${oppramset(t.organisasjoner.map((o) => o.navn))}`}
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
        og be den lage kunder, produkter og fakturautkast. Krysser du av for å sende fakturaer, kan den også sende fakturaer, kreditnotaer og
        påminnelser, sette opp gjentakende fakturaer og registrere betalinger; ellers sender den ingenting, og utkastene sender du selv her i
        appen. Tilkoblingen gjelder organisasjonene du krysser av for (én, flere eller alle), og assistenten ser bare det du selv har tilgang til.
      </p>

      <h3>Slik kobler du til</h3>
      <p className="dempet liten">
        Legg til Admin Konsoll som kobling (MCP-server) i assistenten, med denne adressen. Assistenten sender deg hit for å logge inn og krysse
        av for organisasjonene og tilgangene.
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
          <h3>De andre i organisasjonene dine</h3>
          <p className="dempet liten">
            Som eier eller administrator ser du tilkoblingene de andre har til organisasjonene dine, og kan koble dem fra der. Gjelder en
            tilkobling også andre organisasjoner, virker den videre i dem.
          </p>
          {rader(andre)}
        </>
      )}
      <Feil melding={h.feil ?? feil} />
    </div>
  );
}
