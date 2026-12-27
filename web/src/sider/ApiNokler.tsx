// Innstillinger → Faktura → Andre systemer: nøkler andre systemer bruker for å sende fakturaer
// gjennom organisasjonen (/api/v1, docs/api.md). Nøkkelen vises bare når den lages.
import { useState, type FormEvent } from "react";
import { api, hent } from "../api";
import { Feil, useData, useHandling } from "../felles";
import { dato } from "../format";
import { useKonto } from "../konto";

type Nokkel = { id: string; navn: string; starter_med: string; opprettet: string; sist_brukt: string | null };

export function ApiNokler() {
  const { org } = useKonto();
  const { data, feil, last } = useData<Nokkel[]>(() => hent(`/org/${org!.id}/api-nokler`), [org?.id]);
  const [navn, settNavn] = useState("");
  const [ny, settNy] = useState<{ navn: string; nokkel: string } | null>(null);
  const [kopiert, settKopiert] = useState(false);
  const h = useHandling();

  async function lag(ev: FormEvent) {
    ev.preventDefault();
    const r = await h.kjor(() => api("POST", `/org/${org!.id}/api-nokler`, { navn }));
    if (!r) return;
    settNy(r);
    settKopiert(false);
    settNavn("");
    last();
  }

  async function trekk(n: Nokkel) {
    if (!confirm(`Trekke tilbake nøkkelen til ${n.navn}? Systemet kan da ikke sende flere fakturaer før det får en ny nøkkel.`)) return;
    await h.kjor(async () => (await api("POST", `/org/${org!.id}/api-nokler/${n.id}/trekk`, {}), true));
    last();
  }

  return (
    <div className="kort">
      <h2 style={{ marginTop: 0 }}>Andre systemer</h2>
      <p className="dempet liten">
        Et annet system, for eksempel et fagsystem eller en nettbutikk, kan sende fakturaene sine gjennom {org!.navn}. Lag en nøkkel her, og lim
        den inn i det andre systemet. Fakturaene får neste nummer i den samme serien, og sendes, purres og følges opp som de andre fakturaene
        dine.
      </p>
      <p className="dempet liten">
        Med nøkkelen kan systemet lage, sende og kreditere fakturaer og registrere betalinger. Det kan ikke endre innstillingene, og ser ikke
        ansatte, lønn eller regnskap.
      </p>

      {ny && (
        <div className="melding ok">
          <strong>Nøkkelen til {ny.navn}.</strong> Kopier den nå. Den vises ikke igjen.
          <p style={{ margin: "8px 0" }}>
            <code className="hemmelig">{ny.nokkel}</code>
          </p>
          <div className="knapper">
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(ny.nokkel);
                  settKopiert(true);
                } catch {
                  h.settFeil("Nettleseren lot oss ikke kopiere. Merk nøkkelen og kopier den selv.");
                }
              }}
            >
              {kopiert ? "Kopiert" : "Kopier nøkkelen"}
            </button>
            <button type="button" className="lenke" onClick={() => settNy(null)}>
              Ferdig
            </button>
          </div>
        </div>
      )}

      {(data ?? []).length > 0 && (
        <table className="kompakt">
          <tbody>
            {data!.map((n) => (
              <tr key={n.id}>
                <td>
                  {n.navn}
                  <div className="dempet liten">
                    <code>{n.starter_med}…</code> · laget {dato(n.opprettet)} · {n.sist_brukt ? `sist brukt ${dato(n.sist_brukt)}` : "ikke brukt ennå"}
                  </div>
                </td>
                <td className="hoyre">
                  <button type="button" className="lenke" disabled={h.opptatt} aria-label={`Trekk tilbake nøkkelen til ${n.navn}`} onClick={() => void trekk(n)}>
                    Trekk tilbake
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <form onSubmit={lag} className="rad" style={{ marginTop: 14 }}>
        <label>
          System
          <input required maxLength={100} value={navn} onChange={(e) => settNavn(e.target.value)} placeholder="Nettbutikken" />
        </label>
        <button className="primar" disabled={h.opptatt} style={{ alignSelf: "end", justifySelf: "start", marginBottom: 14 }}>
          Lag nøkkel
        </button>
      </form>
      <Feil melding={h.feil ?? feil} />
    </div>
  );
}
