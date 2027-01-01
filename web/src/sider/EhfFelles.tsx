// Den felles EHF-kontoen (Plattform → Drift): nøkkelen til MedInnova AS' konto hos Recommand, hvor
// mange EHF som er med i abonnementet og prisen over det, organisasjonene som bruker kontoen, og
// bruken per måned (server/src/ehfRuter.ts, ehfFellesAdminRuter; 0151_ehf_felles.sql; docs/ehf.md).
// Hemmeligheten sendes til serveren én gang, sjekkes hos Recommand, lagres kryptert og vises aldri igjen.
import { useState, type FormEvent } from "react";
import { api, hent } from "../api";
import { Feil, Laster, useData, useHandling } from "../felles";
import { dato, kr, orgnr } from "../format";
import { HemmeligFelt } from "../hemmelig";

type Data = {
  nokkel: { nokkel_id: string; lagt_inn: string; lagt_inn_av: string | null } | null;
  kvote: number;
  pris_over_kvote: number;
  siste_feil: string | null;
  siste_feil_tid: string | null;
  organisasjoner: { org_id: string; navn: string; orgnr: string | null; status: Status; feil: string | null; sender: boolean; mottak: boolean; valgt: string | null }[];
  bruk: { maaned: string; org_id: string; navn: string; ut: number; inn: number; over_kvote: number; belop: number }[];
};
type Status = "registrerer" | "id_sjekk" | "klar" | "feil";

const statusMerke: Record<Status, [string, string]> = {
  registrerer: ["merke-info", "Meldes inn"],
  id_sjekk: ["merke-advarsel", "Venter på ID-sjekken"],
  klar: ["merke-ok", "Klar"],
  feil: ["merke-fare", "Feil"],
};
const maanedNavn = (m: string) => {
  const [aar, mnd] = m.split("-").map(Number);
  const t = new Intl.DateTimeFormat("nb-NO", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(aar, mnd - 1, 1)));
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export function EhfFelles({ apne }: { apne: (id: string) => void }) {
  const { data, feil, last } = useData(() => hent<Data>("/admin/ehf-felles"), []);
  const [bytter, settBytter] = useState(false);
  const h = useHandling();

  if (feil) return <Feil melding={feil} />;
  if (!data) return <Laster />;

  // Bruken per måned, med summen for måneden.
  const maaneder = [...new Set(data.bruk.map((b) => b.maaned))];

  return (
    <section className="kort ehf-felles-admin">
      <h2>Den felles EHF-kontoen</h2>
      <p className="dempet liten">
        MedInnova AS' konto hos Recommand. Organisasjonene som velger den under Innstillinger → EHF, blir hvert sitt selskap på kontoen med sitt eget org.nr., og
        én som kan signere for organisasjonen, tar ID-sjekken hos Recommand én gang. Til den er godkjent, går fakturaene deres på e-post.
      </p>

      {data.siste_feil && (
        <div className="melding feil">
          Recommand godtok ikke nøkkelen{data.siste_feil_tid ? ` (${dato(data.siste_feil_tid)})` : ""}: {data.siste_feil}. Organisasjonene på kontoen kan ikke sende eller
          ta imot EHF før det er rettet. Legg inn en ny nøkkel nedenfor.
        </div>
      )}

      {!data.nokkel || bytter ? (
        <NokkelSkjema
          avbryt={data.nokkel ? () => settBytter(false) : undefined}
          lagret={() => {
            settBytter(false);
            last();
          }}
        />
      ) : (
        <div className="ehf-felles-nokkel">
          <p>
            <span className="merke merke-ok">Nøkkelen er lagt inn</span>{" "}
            <span className="dempet liten">
              {dato(data.nokkel.lagt_inn)}
              {data.nokkel.lagt_inn_av ? ` av ${data.nokkel.lagt_inn_av}` : ""}
            </span>
          </p>
          <Feil melding={h.feil} />
          <div className="knapper">
            <button type="button" onClick={() => (settBytter(true), h.settFeil(null))}>
              Bytt nøkkel
            </button>
            <button
              type="button"
              className="fare"
              disabled={h.opptatt}
              onClick={async () => {
                const tekst = data.organisasjoner.length
                  ? `Fjerne nøkkelen? ${data.organisasjoner.length === 1 ? "Organisasjonen" : `De ${data.organisasjoner.length} organisasjonene`} på den felles kontoen kan da ikke sende eller ta imot EHF før en ny nøkkel er lagt inn. Fakturaene går på e-post i mellomtiden.`
                  : "Fjerne nøkkelen? Organisasjonene kan da ikke velge den felles kontoen.";
                if (!confirm(tekst)) return;
                if (await h.kjor(() => api("DELETE", "/admin/ehf-felles/nokkel"))) last();
              }}
            >
              Fjern nøkkelen
            </button>
          </div>
        </div>
      )}

      <PrisSkjema kvote={data.kvote} pris={data.pris_over_kvote} lagret={last} />

      <h3>Organisasjonene på kontoen</h3>
      {data.organisasjoner.length === 0 ? (
        <p className="dempet liten">Ingen organisasjoner bruker den felles kontoen ennå.</p>
      ) : (
        <ul className="admin-rader">
          {data.organisasjoner.map((o) => {
            const [klasse, tekst] = statusMerke[o.status] ?? statusMerke.registrerer;
            return (
              <li key={o.org_id}>
                <span>
                  <button type="button" className="lenke" onClick={() => apne(o.org_id)}>
                    {o.navn}
                  </button>{" "}
                  <span className="dempet liten">
                    · org.nr. {orgnr(o.orgnr)} · {[o.sender && "sender", o.mottak && "tar imot"].filter(Boolean).join(" og ")}
                    {o.valgt ? ` · siden ${dato(o.valgt)}` : ""}
                  </span>
                  {o.status === "feil" && o.feil && <span className="liten fare-tekst"> · {o.feil}</span>}
                </span>
                <span className="merker">
                  <span className={`merke ${klasse}`}>{tekst}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <h3>Bruken per måned</h3>
      <p className="dempet liten">
        EHF sendt og mottatt på den felles kontoen. {data.kvote} i måneden er med i abonnementet; resten koster {kr(data.pris_over_kvote)} kr per EHF.
      </p>
      {maaneder.length === 0 ? (
        <p className="dempet liten">Ingen EHF er sendt eller mottatt på den felles kontoen de siste seks månedene.</p>
      ) : (
        maaneder.map((m) => {
          const rader = data.bruk.filter((b) => b.maaned === m);
          const sum = rader.reduce((s, b) => s + Number(b.belop), 0);
          return (
            <div key={m} className="ehf-felles-maaned">
              <p className="liten">
                <strong>{maanedNavn(m)}</strong>
                <span className="dempet">
                  {" "}
                  · {rader.reduce((s, b) => s + b.ut, 0)} sendt, {rader.reduce((s, b) => s + b.inn, 0)} mottatt
                  {sum > 0 ? ` · ${kr(sum)} kr over kvoten` : ""}
                </span>
              </p>
              <ul className="admin-rader">
                {rader.map((b) => (
                  <li key={b.org_id}>
                    <span>
                      <button type="button" className="lenke" onClick={() => apne(b.org_id)}>
                        {b.navn}
                      </button>{" "}
                      <span className="dempet liten">
                        · {b.ut} sendt, {b.inn} mottatt
                      </span>
                    </span>
                    <span className="merker">
                      {b.over_kvote > 0 ? (
                        <span className="liten">
                          {b.over_kvote} over · <strong>{kr(Number(b.belop))} kr</strong>
                        </span>
                      ) : (
                        <span className="dempet liten">
                          {b.ut + b.inn} av {data.kvote}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })
      )}
    </section>
  );
}

function NokkelSkjema({ avbryt, lagret }: { avbryt?: () => void; lagret: () => void }) {
  const [skjema, settSkjema] = useState({ nokkel_id: "", hemmelighet: "" });
  const [kvittering, settKvittering] = useState<{ selskaper: number; meldes_inn: number } | null>(null);
  const h = useHandling();
  async function lagre(e: FormEvent) {
    e.preventDefault();
    const r = await h.kjor(() => api<{ ok: true; selskaper: number; meldes_inn: number }>("PUT", "/admin/ehf-felles/nokkel", skjema));
    if (r) {
      settKvittering(r);
      settSkjema({ nokkel_id: "", hemmelighet: "" });
      lagret();
    }
  }
  return (
    <form onSubmit={lagre} className="ehf-skjema">
      <p className="liten">
        Logg inn hos Recommand med kontoen til MedInnova AS, og lag en API-nøkkel med <strong>Basic auth</strong> og full tilgang under API keys (nøkkelen må kunne lage
        og endre selskaper). Lim inn nøkkel-ID og hemmelighet her.
      </p>
      <label>
        Nøkkel-ID
        <HemmeligFelt required verdi={skjema.nokkel_id} endre={(v) => settSkjema({ ...skjema, nokkel_id: v })} />
      </label>
      <label>
        Hemmelighet
        <HemmeligFelt required verdi={skjema.hemmelighet} endre={(v) => settSkjema({ ...skjema, hemmelighet: v })} />
        <span className="felt-hjelp">Lagres kryptert og vises ikke igjen. Nøkkelen sjekkes hos Recommand før den lagres.</span>
      </label>
      {kvittering && (
        <div className="melding ok" role="status">
          Nøkkelen er lagret. Recommand-kontoen har {kvittering.selskaper === 1 ? "ett selskap" : `${kvittering.selskaper} selskaper`}.
          {kvittering.meldes_inn > 0 &&
            ` ${kvittering.meldes_inn === 1 ? "Organisasjonen" : `De ${kvittering.meldes_inn} organisasjonene`} som fikk feil fordi den forrige nøkkelen ikke virket, meldes inn på nytt.`}
        </div>
      )}
      <Feil melding={h.feil} />
      <div className="knapper">
        <button className="primar" disabled={h.opptatt}>
          {h.opptatt ? "Sjekker nøkkelen …" : "Lagre nøkkelen"}
        </button>
        {avbryt && (
          <button type="button" className="lenke" onClick={avbryt}>
            Avbryt
          </button>
        )}
      </div>
    </form>
  );
}

function PrisSkjema({ kvote, pris, lagret }: { kvote: number; pris: number; lagret: () => void }) {
  const [skjema, settSkjema] = useState({ kvote: String(kvote), pris: String(pris).replace(".", ",") });
  const [ok, settOk] = useState(false);
  const h = useHandling();
  const tall = (v: string) => Number(v.replace(/\s/g, "").replace(",", "."));
  const endret = tall(skjema.kvote) !== kvote || tall(skjema.pris) !== pris;
  async function lagre(e: FormEvent) {
    e.preventDefault();
    settOk(false);
    const k = tall(skjema.kvote);
    const p = tall(skjema.pris);
    if (!Number.isInteger(k) || k < 0 || !Number.isFinite(p) || p < 0) return h.settFeil("Skriv inn et helt antall EHF og en pris i kroner.");
    if (await h.kjor(() => api("PUT", "/admin/ehf-felles/pris", { kvote: k, pris_over_kvote: p }))) {
      settOk(true);
      lagret();
    }
  }
  return (
    <form onSubmit={lagre} className="ehf-felles-pris">
      <label>
        Med i abonnementet
        <span className="felt-med-enhet">
          <input inputMode="numeric" required value={skjema.kvote} onChange={(e) => (settSkjema({ ...skjema, kvote: e.target.value }), settOk(false))} />
          <span>EHF i måneden</span>
        </span>
      </label>
      <label>
        Pris over det
        <span className="felt-med-enhet">
          <input inputMode="decimal" required value={skjema.pris} onChange={(e) => (settSkjema({ ...skjema, pris: e.target.value }), settOk(false))} />
          <span>kr per EHF</span>
        </span>
      </label>
      <div className="knapper">
        <button disabled={h.opptatt || !endret}>{h.opptatt ? "Lagrer …" : "Lagre"}</button>
        {ok && (
          <span className="ok-tekst liten" role="status">
            Lagret
          </span>
        )}
      </div>
      <p className="felt-hjelp">Kvoten gjelder hver organisasjon, og EHF som er sendt og mottatt, telles sammen.</p>
      <Feil melding={h.feil} />
    </form>
  );
}
