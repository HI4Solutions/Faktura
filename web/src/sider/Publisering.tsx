// Publisering til produksjon (Plattform → Drift). En pull request som slås sammen, går til
// testflaten av seg selv; her publiseres det som er på testflaten, til produksjon med ett trykk.
// Serveren henter statusen fra GitHub og godkjenner utrullingen (server/src/publisering.ts,
// docs/miljoer.md «Publisere til produksjon»).
import { useEffect, useState } from "react";
import { api, hent } from "../api";
import { Feil, Laster, useData, useHandling } from "../felles";
import { dato } from "../format";

type Versjon = { kjoring: number; nr: number; sha: string; tittel: string; pr: number | null; gren: string; tid: string; url: string };
type Steg = { navn: string; status: "ferdig" | "kjorer" | "venter" | "feilet" | "hoppet_over" };
type Kandidat = Versjon & { status: "venter" | "i_ko" | "publiserer"; steg: Steg[] };
type Arbeidsflyt = "Utrulling" | "Infrastruktur";
type Status = {
  produksjon: Versjon | null;
  testflaten: Versjon | null;
  paa_vei: Versjon | null;
  klar: Kandidat | null;
  infrastruktur: Kandidat | null;
  avvises: (Versjon & { arbeidsflyt: Arbeidsflyt })[];
  nytt: { sha: string; tittel: string; pr: number | null }[];
  nytt_flere: boolean;
  feil: (Versjon & { arbeidsflyt: Arbeidsflyt; hvor: "testene" | "testflaten" | "produksjon"; steg: string | null })[];
  kan_godkjenne: boolean | null;
  godkjennere: string[];
};
type Del = { kjoring: number; nr?: number; sha?: string; tittel?: string; godkjent?: boolean };
type Handling = {
  id: string;
  status: "startet" | "pagar" | "godkjent" | "feilet";
  startet: string;
  navn: string | null;
  utrulling: Del | null;
  infrastruktur: Del | null;
  melding: string | null;
  ferdig: string | null;
};
type Data = {
  nokkel: { github_bruker: string | null; utloper: string | null; lagt_inn: string; lagt_inn_av: string | null } | null;
  status: Status | null;
  status_tid: string | null;
  status_feil: string | null;
  handling: Handling | null;
  repo: string;
  lenke: string;
  oppdateres: boolean;
};

const tidspunkt = (iso: string | null | undefined) =>
  iso ? new Intl.DateTimeFormat("nb-NO", { timeZone: "Europe/Oslo", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) : "–";
function siden(iso: string | null | undefined) {
  if (!iso) return "aldri";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "nå nettopp";
  if (s < 3600) return `for ${Math.round(s / 60)} min siden`;
  return tidspunkt(iso);
}
const dagerTil = (iso: string) => Math.floor((Date.parse(iso) - Date.now()) / 86_400_000);
// Det som avvises når det publiseres (som avvisesVed i server/src/publisering.ts).
const avvisesVed = (s: Status) => s.avvises.filter((a) => (a.arbeidsflyt === "Utrulling" ? s.klar : s.infrastruktur) != null);

export function Publisering() {
  const { data, feil, settData } = useData(() => hent<Data>("/admin/publisering"), []);
  const [tikk, settTikk] = useState(0);
  const [hentFeil, settHentFeil] = useState<string | null>(null);
  const [bytter, settBytter] = useState(false);
  const [bekreft, settBekreft] = useState(false);
  const h = useHandling();

  const s = data?.status ?? null;
  const p = data?.handling ?? null;
  // En som ikke kom i gang (2 minutter) eller ikke ble ferdig (30 minutter), stopper ikke en ny
  // (som start_publisering i databasen).
  const alder = p ? Date.now() - Date.parse(p.startet) : 0;
  const stoppet = (p?.status === "startet" && alder > 2 * 60_000) || (p?.status === "pagar" && alder > 30 * 60_000);
  const starter = (p?.status === "startet" || p?.status === "pagar") && !stoppet;
  const rullerUt = s?.klar?.status === "publiserer" || s?.infrastruktur?.status === "publiserer";

  // Ny status: oftere mens det publiseres, eller mens workeren henter en ny fra GitHub.
  useEffect(() => {
    if (!data?.nokkel) return;
    const ms = data.oppdateres ? 3000 : starter || rullerUt ? 5000 : 30_000;
    const t = window.setTimeout(async () => {
      if (document.hidden) return settTikk((x) => x + 1);
      try {
        settData(await hent<Data>("/admin/publisering"));
        settHentFeil(null);
      } catch (e) {
        settHentFeil((e as Error).message);
        settTikk((x) => x + 1);
      }
    }, ms);
    return () => window.clearTimeout(t);
  }, [data, starter, rullerUt, tikk, settData]);

  if (feil) return <Feil melding={feil} />;
  if (!data) return <Laster />;
  const lastPaaNytt = async () => settData(await hent<Data>("/admin/publisering"));
  const repo = data.repo;
  const gh = `https://github.com/${repo}`;

  if (!data.nokkel || bytter)
    return (
      <section className="kort publisering">
        <h2>Publisering til produksjon</h2>
        <Oppsett
          data={data}
          avbryt={data.nokkel ? () => settBytter(false) : undefined}
          lagret={async () => {
            settBytter(false);
            await lastPaaNytt();
          }}
        />
      </section>
    );

  const kanPubliseres = !!s && [s.klar, s.infrastruktur].some((k) => k && k.status !== "publiserer");
  const avvises = s ? avvisesVed(s) : [];
  const navn = s?.klar ? s.klar.tittel : s?.infrastruktur?.tittel;
  const publiser = async () => {
    settBekreft(false);
    const ok = await h.kjor(() => api("POST", "/admin/publisering", { utrulling: s?.klar?.kjoring ?? null, infrastruktur: s?.infrastruktur?.kjoring ?? null }));
    if (ok) await lastPaaNytt();
  };
  const publisertHerfra = p?.status === "godkjent" && !rullerUt && (!p.utrulling || p.utrulling.sha === s?.produksjon?.sha);
  const utloper = data.nokkel.utloper;

  return (
    <section className="kort publisering">
      <h2>Publisering til produksjon</h2>
      <p className="dempet liten">
        En pull request som slås sammen, går til testflaten av seg selv. Når du har testet, publiserer du den til produksjon herfra.
      </p>

      {!s ? (
        data.status_feil ? (
          <p className="fare-tekst">{data.status_feil}</p>
        ) : (
          <div className="laster" role="status">
            <span className="spinner" /> Henter statusen fra GitHub …
          </div>
        )
      ) : (
        <>
          <div className="publisering-versjoner">
            <VersjonBoks overskrift="I produksjon" v={s.produksjon} gh={gh} />
            <VersjonBoks overskrift="På testflaten" v={s.testflaten} gh={gh} />
          </div>

          <div aria-live="polite">
            {starter && (
              <p className="publisering-linje">
                <span className="spinner" /> {p?.melding ?? (p?.status === "startet" ? "Starter publiseringen …" : "Publiserer …")}
              </p>
            )}
            {p?.status === "feilet" && <p className="fare-tekst publisering-linje">{p.melding}</p>}
            {stoppet && <p className="advarsel-tekst publisering-linje">Publiseringen {tidspunkt(p?.startet)} ble ikke fullført. Se over og trykk Publiser på nytt.</p>}
            {rullerUt && !starter && <p className="publisering-linje">Godkjent. Utrullingen til produksjon pågår:</p>}
            {s.infrastruktur?.status === "publiserer" && <Stegliste overskrift={`Infrastrukturen (Terraform #${s.infrastruktur.nr})`} steg={s.infrastruktur.steg} />}
            {s.klar?.status === "publiserer" && <Stegliste overskrift={`Appen (utrulling #${s.klar.nr})`} steg={s.klar.steg} />}
            {publisertHerfra && (
              <p className="ok-tekst publisering-linje">
                Publisert til produksjon {tidspunkt(p.ferdig)}
                {p.navn ? ` av ${p.navn}` : ""}.
              </p>
            )}
          </div>

          {s.feil.map((f) => (
            <p key={`${f.arbeidsflyt}${f.kjoring}`} className="fare-tekst publisering-linje">
              {f.arbeidsflyt} #{f.nr} («{f.tittel}») feilet {f.hvor === "testene" ? "i testene" : f.hvor === "testflaten" ? "på testflaten" : "i produksjon"}
              {f.steg ? `, i steget «${f.steg}»` : ""}.{" "}
              <a href={f.url} target="_blank" rel="noreferrer">
                Se kjøringen
              </a>
            </p>
          ))}

          {kanPubliseres && !starter ? (
            <div className="publisering-klar">
              <p>
                <strong>Klar til publisering:</strong> {navn}
              </p>
              {s.nytt.length > 0 && (
                <>
                  <p className="liten dempet">Dette kommer i produksjon ({s.nytt.length + (s.nytt_flere ? "+" : "")} endringer):</p>
                  <ul className="publisering-nytt">
                    {s.nytt.slice(0, 8).map((n) => (
                      <li key={n.sha}>
                        {n.pr ? (
                          <a href={`${gh}/pull/${n.pr}`} target="_blank" rel="noreferrer">
                            #{n.pr}
                          </a>
                        ) : (
                          <a href={`${gh}/commit/${n.sha}`} target="_blank" rel="noreferrer" className="publisering-sha">
                            {n.sha.slice(0, 7)}
                          </a>
                        )}{" "}
                        {n.tittel}
                      </li>
                    ))}
                    {(s.nytt.length > 8 || s.nytt_flere) && (
                      <li className="dempet">
                        og {s.nytt_flere ? "flere" : s.nytt.length - 8} til (
                        <a href={`${gh}/compare/${s.produksjon?.sha ?? ""}...${s.klar?.sha ?? ""}`} target="_blank" rel="noreferrer">
                          se alle i GitHub
                        </a>
                        )
                      </li>
                    )}
                  </ul>
                </>
              )}
              <ul className="publisering-merknader liten">
                {s.infrastruktur && s.infrastruktur.status !== "publiserer" && (
                  <li>
                    Infrastrukturen (Terraform #{s.infrastruktur.nr}, «{s.infrastruktur.tittel}») publiseres først{s.klar ? ", og appen når den er ferdig" : ""}.
                  </li>
                )}
                {avvises.length > 0 && (
                  <li>
                    Eldre kjøringer som venter på godkjenning, avvises, ellers holder de igjen den nye:{" "}
                    {avvises.map((a, i) => (
                      <span key={a.kjoring}>
                        {i > 0 && ", "}
                        <a href={a.url} target="_blank" rel="noreferrer">
                          {a.arbeidsflyt} #{a.nr}
                        </a>
                        {a.gren !== "main" ? ` (fra grenen ${a.gren})` : ""}
                      </span>
                    ))}
                    .
                  </li>
                )}
                {s.paa_vei && (
                  <li>
                    En nyere versjon er på vei til testflaten (#{s.paa_vei.nr}, «{s.paa_vei.tittel}»). Vil du ha den med, venter du til den er der.
                  </li>
                )}
              </ul>
              {s.kan_godkjenne === false && (
                <p className="advarsel-tekst">
                  Nøkkelen tilhører en GitHub-konto som ikke kan godkjenne produksjon
                  {s.godkjennere.length ? ` (det kan ${s.godkjennere.join(", ")})` : ""}. Lag nøkkelen på den kontoen og bytt den under.
                </p>
              )}
              {bekreft ? (
                <div className="knapper">
                  <span>Publisere «{navn}» til produksjon?</span>
                  <button type="button" className="primar" disabled={h.opptatt} onClick={publiser}>
                    Ja, publiser
                  </button>
                  <button type="button" disabled={h.opptatt} onClick={() => settBekreft(false)}>
                    Avbryt
                  </button>
                </div>
              ) : (
                <div className="knapper">
                  <button type="button" className="primar" disabled={h.opptatt || s.kan_godkjenne === false} onClick={() => settBekreft(true)}>
                    Publiser til produksjon
                  </button>
                </div>
              )}
            </div>
          ) : (
            !starter &&
            !rullerUt && (
              <p className="publisering-linje">
                {s.produksjon && s.testflaten && s.produksjon.sha === s.testflaten.sha ? (
                  <span className="ok-tekst">Produksjon har det samme som testflaten.</span>
                ) : (
                  "Ingenting venter på produksjon."
                )}
                {s.paa_vei && ` En nyere versjon (#${s.paa_vei.nr}, «${s.paa_vei.tittel}») er på vei til testflaten, og kan publiseres når den er der.`}
              </p>
            )
          )}

        </>
      )}

      <Feil melding={h.feil} />
      <div className="publisering-bunn liten dempet">
        <span>
          Statusen fra GitHub: {data.oppdateres ? "oppdateres …" : siden(data.status_tid)}
          {s && data.status_feil && <span className="fare-tekst"> Siste henting feilet: {data.status_feil}</span>}
          {hentFeil && <span className="fare-tekst"> {hentFeil}</span>}
        </span>
        <span className="knapper">
          <span className={utloper && dagerTil(utloper) < 14 ? "advarsel-tekst" : undefined}>
            Nøkkelen: {data.nokkel.github_bruker ?? "GitHub"}
            {utloper ? (dagerTil(utloper) < 0 ? `, utløpt ${dato(utloper)}` : `, utløper ${dato(utloper)}`) : ", utløper ikke"}
          </span>
          <button type="button" className="lenke" onClick={() => settBytter(true)}>
            Bytt nøkkel
          </button>
          <button
            type="button"
            className="lenke"
            disabled={h.opptatt}
            onClick={async () => {
              if (!window.confirm("Fjerne GitHub-nøkkelen? Da kan du ikke publisere herfra før du legger inn en ny.")) return;
              if (await h.kjor(() => api("DELETE", "/admin/publisering/nokkel"))) await lastPaaNytt();
            }}
          >
            Fjern
          </button>
        </span>
      </div>
    </section>
  );
}

function VersjonBoks({ overskrift, v, gh }: { overskrift: string; v: Versjon | null; gh: string }) {
  return (
    <div className="publisering-versjon">
      <h3>{overskrift}</h3>
      {!v ? (
        <span className="dempet">Ukjent</span>
      ) : (
        <>
          <div className="publisering-tittel">{v.tittel}</div>
          <div className="liten dempet">
            {v.pr ? (
              <a href={`${gh}/pull/${v.pr}`} target="_blank" rel="noreferrer">
                PR #{v.pr}
              </a>
            ) : null}
            {v.pr ? " · " : ""}
            <a href={`${gh}/commit/${v.sha}`} target="_blank" rel="noreferrer" className="publisering-sha">
              {v.sha.slice(0, 7)}
            </a>
            {v.gren && v.gren !== "main" ? ` · grenen ${v.gren}` : ""} · {tidspunkt(v.tid)} ·{" "}
            <a href={v.url} target="_blank" rel="noreferrer">
              utrulling #{v.nr}
            </a>
          </div>
        </>
      )}
    </div>
  );
}

const STEGIKON: Record<Steg["status"], string> = { ferdig: "✓", kjorer: "", venter: "○", feilet: "✕", hoppet_over: "–" };
function Stegliste({ overskrift, steg }: { overskrift: string; steg: Steg[] }) {
  return (
    <div className="publisering-stegboks">
      <div className="liten dempet">{overskrift}</div>
      {steg.length === 0 ? (
        <p className="liten dempet">Starter …</p>
      ) : (
        <ol className="publisering-steg">
          {steg.map((x) => (
            <li key={x.navn} className={x.status === "feilet" ? "fare-tekst" : x.status === "ferdig" ? undefined : x.status === "kjorer" ? undefined : "dempet"}>
              <span className={`publisering-ikon${x.status === "ferdig" ? " ok-tekst" : ""}`} aria-hidden>
                {x.status === "kjorer" ? <span className="spinner" /> : STEGIKON[x.status]}
              </span>
              <span>
                {x.navn}
                <span className="sr-only">
                  {" "}
                  ({x.status === "ferdig" ? "ferdig" : x.status === "kjorer" ? "pågår" : x.status === "feilet" ? "feilet" : x.status === "hoppet_over" ? "hoppet over" : "venter"})
                </span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Oppsett({ data, avbryt, lagret }: { data: Data; avbryt?: () => void; lagret: () => Promise<void> }) {
  const [nokkel, settNokkel] = useState("");
  const h = useHandling();
  const repoNavn = data.repo.split("/")[1] ?? data.repo;
  return (
    <div className="publisering-oppsett">
      <p>
        Herfra publiserer du det som er på testflaten, til produksjon med ett trykk. Appen trenger da en nøkkel fra GitHub-kontoen din (den som godkjenner
        produksjon). Nøkkelen gir bare tilgang til repoet {data.repo}: å se utrullingene og godkjenne dem.
      </p>
      <ol>
        <li>
          <a href={data.lenke} target="_blank" rel="noreferrer">
            Lag nøkkelen i GitHub
          </a>
          . Navnet, utløpet (ett år) og tilgangene er fylt ut.
        </li>
        <li>
          Under «Repository access» velger du «Only select repositories» og {repoNavn}.
        </li>
        <li>Trykk «Generate token», kopier nøkkelen og lim den inn her.</li>
      </ol>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (await h.kjor(() => api("PUT", "/admin/publisering/nokkel", { nokkel: nokkel.trim() }))) {
            settNokkel("");
            await lagret();
          }
        }}
      >
        <label>
          GitHub-nøkkel
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="github_pat_…"
            value={nokkel}
            onChange={(e) => settNokkel(e.target.value)}
          />
          <span className="felt-hjelp">Den sjekkes hos GitHub og lagres kryptert. Den kan ikke leses ut igjen, heller ikke her.</span>
        </label>
        <div className="knapper">
          <button type="submit" className="primar" disabled={h.opptatt || !nokkel.trim()}>
            {h.opptatt ? "Sjekker nøkkelen …" : "Lagre nøkkelen"}
          </button>
          {avbryt && (
            <button type="button" onClick={avbryt} disabled={h.opptatt}>
              Avbryt
            </button>
          )}
        </div>
      </form>
      <Feil melding={h.feil} />
    </div>
  );
}
