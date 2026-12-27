// Innboksen for plattformen (Plattform → Innboks): e-posten til domenet (post@adminkonsoll.no),
// som Resend tar imot og serveren lagrer (server/src/innboks.ts). Teksten vises som den er. Html-en
// vises i en sandkasse uten skript, skjemaer og tilgang til appen, og uten bilder fra nettet (de
// kan vise avsenderen at e-posten er åpnet) til plattformadministratoren ber om dem. Vedleggene
// lastes ned som filer og vises aldri i appen.
//
// Hver e-post i lista har knapper for å arkivere (eller flytte tilbake fra arkivet) og slette. Med
// avkrysningen foran hver e-post (og «Velg alle») velges flere, som merkes som lest eller ulest,
// arkiveres, flyttes tilbake eller slettes på én gang; med Shift velges alle mellom to. I e-posten
// svarer eller videresender plattformadministratoren rett fra appen. Svaret sendes fra Admin Konsoll
// med e-posten sitert under; videresendingen med egen tekst (valgfri) over e-posten og vedleggene
// som er krysset av. Begge står på e-posten etterpå.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { api, hent, lastNed } from "../api";
import { Dialog, Feil, Laster, Tom, useData, useHandling } from "../felles";
import { dato, iDag, leggTilDager } from "../format";
import { IkonArkiv, IkonBinders, IkonEpost, IkonInnboks, IkonSlett, IkonSvar, IkonVideresend } from "../ikoner";

type Rad = {
  id: string;
  mottatt: string;
  fra: string;
  til: string[];
  emne: string;
  utdrag: string;
  lest: boolean;
  arkivert: boolean;
  besvart: boolean;
  videresendt: boolean;
  vedlegg: number;
  hentet: boolean;
  hentefeil: string | null;
};
// Det som kan gjøres med flere på én gang (POST /admin/innboks/flere).
type Handling = "lest" | "ulest" | "arkiver" | "tilbake" | "slett";
const GJORT: Record<Handling, string> = {
  lest: "merket som lest",
  ulest: "merket som ulest",
  arkiver: "arkivert",
  tilbake: "flyttet til innboksen",
  slett: "slettet",
};
const eposter = (n: number) => (n === 1 ? "1 e-post" : `${n} e-poster`);
// «totalt» og «uleste» gjelder lista (innboksen eller arkivet); «antall» har tallene for fanene.
type Liste = { totalt: number; uleste: number; antall: { innboks: number; uleste: number; arkiv: number }; eposter: Rad[] };
// Svarene og videresendingene som er sendt fra e-posten (vedlegg: navnene på dem som ble med).
type Svar = {
  id: string;
  type: "svar" | "videresending";
  sendt: string;
  sendt_av: string | null;
  til: string[];
  kopi: string[];
  emne: string;
  tekst: string;
  vedlegg: string[];
};
type Vedlegg = { id: string; filnavn: string | null; type: string; storrelse: number; innebygd: boolean; lagret: boolean };
type Epost = {
  id: string;
  mottatt: string;
  fra: string;
  til: string[];
  kopi: string[];
  svar_til: string[];
  emne: string;
  tekst: string | null;
  html: string | null;
  hentet: string | null;
  hentefeil: string | null;
  lest: string | null;
  lest_av: string | null;
  arkivert: string | null;
  vedlegg: Vedlegg[];
  svar: Svar[];
  svar_fra: string; // adressen svarene og videresendingene sendes fra
};

// Sier fra til tallet i menyen (useUlesteInnboks) at en e-post er lest, ulest eller slettet.
const ENDRET = "hi4:innboks-endret";
const innboksEndret = () => window.dispatchEvent(new Event(ENDRET));

// Uleste e-poster i innboksen, for menyen og fanen. Hentes når siden vises og hvert andre minutt.
export function useUlesteInnboks(aktiv: boolean) {
  const [uleste, settUleste] = useState(0);
  useEffect(() => {
    settUleste(0);
    if (!aktiv) return;
    let nr = 0; // svar på en eldre henting gjelder ikke
    const sjekk = () => {
      if (document.visibilityState !== "visible") return;
      const mitt = ++nr;
      hent<{ uleste: number }>("/admin/innboks/uleste")
        .then((s) => mitt === nr && settUleste(s.uleste))
        .catch(() => {});
    };
    sjekk();
    const tid = window.setInterval(sjekk, 120_000);
    document.addEventListener("visibilitychange", sjekk);
    window.addEventListener(ENDRET, sjekk);
    return () => {
      nr++;
      clearInterval(tid);
      document.removeEventListener("visibilitychange", sjekk);
      window.removeEventListener(ENDRET, sjekk);
    };
  }, [aktiv]);
  return uleste;
}

const osloDato = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }); // «2026-12-26»
const klokka = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Oslo" }); // «09:12»
// Tidspunktene fra databasen har mikrosekunder, som ikke alle nettlesere leser.
const somDato = (iso: string) => new Date(iso.replace(/(\.\d{3})\d+/, "$1"));
// «i dag kl. 09:12», «i går kl. 16:40» eller «12.10.2026 kl. 08:12».
function tidspunkt(iso: string) {
  const t = somDato(iso);
  const d = osloDato.format(t);
  const idag = iDag();
  return `${d === idag ? "i dag" : d === leggTilDager(idag, -1) ? "i går" : dato(d)} kl. ${klokka.format(t)}`;
}
// I lista: klokkeslettet i dag, «i går», ellers datoen.
function kortTid(iso: string) {
  const t = somDato(iso);
  const d = osloDato.format(t);
  const idag = iDag();
  return d === idag ? klokka.format(t) : d === leggTilDager(idag, -1) ? "i går" : dato(d);
}
const storrelse = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} kB` : `${(b / 1024 / 1024).toLocaleString("nb-NO", { maximumFractionDigits: 1 })} MB`;

// «Kari Kunde <kari@example.com>» → «Kari Kunde»; uten navn: adressen (som avsendernavn på serveren).
export function avsendernavn(fra: string) {
  const m = fra.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return (m ? m[1].trim() || m[2].trim() : fra.trim()) || "ukjent avsender";
}

// Adressen i «Kari Kunde <kari@example.com>».
export function adresse(fra: string) {
  const m = fra.match(/<([^>]+)>/);
  return (m ? m[1] : fra).trim();
}
// Svaret går til svaradressen (Reply-To) når e-posten har en, ellers til avsenderen.
export function svarAdresser(e: { fra: string; svar_til: string[] }) {
  return (e.svar_til.length ? e.svar_til : [e.fra]).map(adresse).filter((a) => a.includes("@"));
}
// «Re: …», men ikke en «Re:» til foran et svar («Re:», «SV:», «AW:»).
export function svarEmne(emne: string) {
  const t = emne.trim();
  return /^(re|sv|aw)\s*:/i.test(t) ? t : `Re: ${t}`.trim();
}
// «Fwd: …», men ikke en til foran en videresending («Fwd:», «Fw:», «VS:», «WG:», «TR:»).
export function videresendEmne(emne: string) {
  const t = emne.trim();
  return /^(fwd?|vs|wg|tr)\s*:/i.test(t) ? t : `Fwd: ${t}`.trim();
}
// «a@x.no, b@y.no» (komma, semikolon eller mellomrom mellom) → adressene.
const adresser = (t: string) => t.split(/[,;\s]+/).filter(Boolean);

// Html-en fra avsenderen, klar for en iframe med sandbox: uten skript, rammer, skjemaer og lenker til
// noe annet enn nettsider, e-post og telefon. Dokumentet får sin egen CSP: bare stilene og bildene i
// selve e-posten (data:), og bilder fra nettet bare når «bilder» er sann. Lenkene åpnes i en ny fane,
// uten henvisning tilbake.
export function tryggHtml(html: string, bilder: boolean): { dokument: string; eksterneBilder: number } {
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script, noscript, template, iframe, frame, frameset, object, embed, applet, form, base, link, meta").forEach((e) => e.remove());
  for (const e of Array.from(d.querySelectorAll("*")))
    for (const a of Array.from(e.attributes)) if (/^on/i.test(a.name) || /^(formaction|action|srcdoc|ping)$/i.test(a.name)) e.removeAttribute(a.name);
  let eksterneBilder = 0;
  for (const img of Array.from(d.querySelectorAll("img, source"))) {
    const kilde = (img.getAttribute("src") ?? "").trim();
    if (img.hasAttribute("srcset")) img.removeAttribute("srcset");
    if (!kilde || kilde.startsWith("data:")) continue;
    eksterneBilder++;
    if (!bilder || !kilde.startsWith("https:")) img.removeAttribute("src");
  }
  for (const a of Array.from(d.querySelectorAll("a, area"))) {
    const href = (a.getAttribute("href") ?? "").trim();
    if (href && !/^(https?:|mailto:|tel:|#)/i.test(href)) a.removeAttribute("href");
    // Lenker til et sted i e-posten blir i rammen; de andre åpnes i en ny fane.
    if (href.startsWith("#")) a.removeAttribute("target");
    else {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    }
  }
  const csp = `default-src 'none'; img-src data:${bilder ? " https:" : ""}; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'`;
  const meta = (attr: Record<string, string>) => {
    const m = d.createElement("meta");
    for (const [k, v] of Object.entries(attr)) m.setAttribute(k, v);
    return m;
  };
  const stil = d.createElement("style");
  stil.textContent =
    "html{background:#fff;color:#1a1a1a}body{margin:16px;font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}";
  // Først i <head>, før noe i e-posten kan laste noe.
  d.head.prepend(meta({ charset: "utf-8" }), meta({ "http-equiv": "Content-Security-Policy", content: csp }), meta({ name: "referrer", content: "no-referrer" }), stil);
  return { dokument: `<!doctype html>${d.documentElement.outerHTML}`, eksterneBilder };
}

export function Innboks() {
  const [sok, settSok] = useSearchParams();
  const arkiv = sok.get("vis") === "arkiv";
  const liste = useData(() => hent<Liste>(arkiv ? "/admin/innboks?vis=arkiv" : "/admin/innboks"), [arkiv]);
  const h = useHandling();
  const valgt = sok.get("epost");
  // De avkryssede i lista, den siste som ble krysset av eller på (for Shift), og hva som ble gjort.
  const [kryss, settKryss] = useState<Set<string>>(() => new Set());
  const [anker, settAnker] = useState<string | null>(null);
  const [kvittering, settKvittering] = useState<string | null>(null);
  useEffect(() => {
    settKryss(new Set());
    settAnker(null);
    settKvittering(null);
  }, [arkiv]);
  const apne = (id: string | null) => {
    const neste = new URLSearchParams(sok);
    if (id) neste.set("epost", id);
    else neste.delete("epost");
    settSok(neste, { replace: true });
  };
  const visArkiv = (ja: boolean) => {
    const neste = new URLSearchParams(sok);
    if (ja) neste.set("vis", "arkiv");
    else neste.delete("vis");
    neste.delete("epost");
    settSok(neste, { replace: true });
  };
  // Knappene ved siden av hver e-post i lista.
  const arkiver = (e: Rad, arkivert: boolean) =>
    h.kjor(async () => {
      settKvittering(null);
      await api("PUT", `/admin/innboks/${e.id}/arkivert`, { arkivert });
      innboksEndret();
      await liste.last();
    });
  const slett = (e: Rad) => {
    if (!confirm(`Slette e-posten fra ${avsendernavn(e.fra)}${e.emne ? ` («${e.emne}»)` : ""} for godt?`)) return;
    void h.kjor(async () => {
      settKvittering(null);
      await api("DELETE", `/admin/innboks/${e.id}`);
      innboksEndret();
      await liste.last();
    });
  };

  if (liste.feil) return <Feil melding={liste.feil} />;
  if (!liste.data) return <Laster />;
  const { eposter: rader, totalt, uleste, antall } = liste.data;
  const rad = rader.find((e) => e.id === valgt);
  // De avkryssede som står i lista nå (en e-post som er slettet eller flyttet, er ikke valgt lenger).
  const valgte = rader.filter((e) => kryss.has(e.id));
  const alleValgt = rader.length > 0 && valgte.length === rader.length;
  // Kryss av eller på; med Shift også alle mellom denne og den forrige.
  const velg = (id: string, pa: boolean, utvid: boolean) => {
    const ider = rader.map((e) => e.id);
    const [fra, til] = [utvid && anker ? ider.indexOf(anker) : -1, ider.indexOf(id)];
    const omrade = fra >= 0 && til >= 0 ? ider.slice(Math.min(fra, til), Math.max(fra, til) + 1) : [id];
    settKryss((v) => {
      const ny = new Set(v);
      for (const x of omrade) {
        if (pa) ny.add(x);
        else ny.delete(x);
      }
      return ny;
    });
    settAnker(id);
    settKvittering(null);
  };
  const velgAlle = () => {
    settKryss(alleValgt ? new Set() : new Set(rader.map((e) => e.id)));
    settAnker(null);
    settKvittering(null);
  };
  // Knappene over lista, for de avkryssede.
  const behandle = (handling: Handling) => {
    const ider = valgte.map((e) => e.id);
    if (!ider.length) return;
    if (handling === "slett") {
      const en = valgte.length === 1 ? valgte[0] : null;
      const sporsmal = en ? `Slette e-posten fra ${avsendernavn(en.fra)}${en.emne ? ` («${en.emne}»)` : ""} for godt?` : `Slette ${eposter(ider.length)} for godt?`;
      if (!confirm(sporsmal)) return;
    }
    void h.kjor(async () => {
      settKvittering(null);
      const { antall: n } = await api<{ antall: number }>("POST", "/admin/innboks/flere", { ider, handling });
      settKryss(new Set());
      settAnker(null);
      settKvittering(n ? `${eposter(n)} er ${GJORT[handling]}.` : "De valgte e-postene finnes ikke lenger.");
      innboksEndret();
      await liste.last();
    });
  };

  return (
    <>
      <p className="dempet innboks-intro">
        E-post til post@adminkonsoll.no kommer hit fra Resend. Plattformadministratorene får varsel når det kommer ny e-post, og den slettes
        etter 12 måneder, også i arkivet.
      </p>
      <div className="faner innboks-faner" role="tablist" aria-label="Vis">
        <button type="button" role="tab" aria-selected={!arkiv} className={arkiv ? "" : "valgt"} onClick={() => visArkiv(false)}>
          Innboks{antall.uleste ? ` (${antall.uleste})` : ""}
        </button>
        <button type="button" role="tab" aria-selected={arkiv} className={arkiv ? "valgt" : ""} onClick={() => visArkiv(true)}>
          Arkiv
        </button>
      </div>
      {totalt > 0 && (
        <p className="dempet liten innboks-tall">
          {totalt === 1 ? "1 e-post" : `${totalt} e-poster`}
          {uleste ? `, ${uleste} ulest${uleste === 1 ? "" : "e"}` : ""}
          {arkiv ? " i arkivet." : "."}
        </p>
      )}
      <Feil melding={h.feil} />
      {kvittering && (
        <div className="melding ok" role="status">
          {kvittering}
        </div>
      )}
      {rader.length === 0 ? (
        <div className="kort">
          {arkiv ? (
            <Tom ikon={<IkonArkiv />} tittel="Ingen arkivert e-post">
              <span>Arkiver e-post med knappen ved siden av den i innboksen, eller inne i e-posten.</span>
            </Tom>
          ) : (
            <Tom ikon={<IkonEpost />} tittel={antall.arkiv ? "Innboksen er tom" : "Ingen e-post ennå"}>
              <span>E-post til post@adminkonsoll.no kommer hit.{antall.arkiv ? " Arkivert e-post ligger under Arkiv." : ""}</span>
            </Tom>
          )}
        </div>
      ) : (
        <div className="kort liste innboks-liste">
          <div className="innboks-verktoy" role="toolbar" aria-label="De avkryssede e-postene">
            <label className="innboks-velg">
              <input
                type="checkbox"
                aria-label={`Velg alle (${rader.length})`}
                checked={alleValgt}
                ref={(el) => {
                  if (el) el.indeterminate = valgte.length > 0 && !alleValgt;
                }}
                onChange={velgAlle}
              />
              {valgte.length === 0 && <span>Velg alle</span>}
            </label>
            {valgte.length > 0 && (
              <>
                <span className="innboks-valgt" aria-live="polite">
                  {valgte.length} valgt
                </span>
                <span className="innboks-handlinger">
                  <button type="button" disabled={h.opptatt || valgte.every((e) => e.lest)} onClick={() => behandle("lest")}>
                    Merk som lest
                  </button>
                  <button type="button" disabled={h.opptatt || valgte.every((e) => !e.lest)} onClick={() => behandle("ulest")}>
                    Merk som ulest
                  </button>
                  {arkiv ? (
                    <button type="button" disabled={h.opptatt} onClick={() => behandle("tilbake")}>
                      <IkonInnboks storrelse={16} /> Flytt til innboksen
                    </button>
                  ) : (
                    <button type="button" disabled={h.opptatt} onClick={() => behandle("arkiver")}>
                      <IkonArkiv storrelse={16} /> Arkiver
                    </button>
                  )}
                  <button type="button" className="fare" disabled={h.opptatt} onClick={() => behandle("slett")}>
                    <IkonSlett storrelse={16} /> Slett
                  </button>
                </span>
              </>
            )}
          </div>
          {rader.map((e) => {
            const om = `${avsendernavn(e.fra)}, ${e.emne || "uten emne"}`;
            const avkrysset = kryss.has(e.id);
            return (
              <div key={e.id} className={`liste-rad-ramme innboks-rad${avkrysset ? " valgt" : ""}`}>
                {/* Shift-klikk skal ikke markere teksten mellom de to e-postene. */}
                <label className="innboks-velg" onMouseDown={(ev) => ev.shiftKey && ev.preventDefault()}>
                  <input
                    type="checkbox"
                    aria-label={`Velg: ${om}`}
                    checked={avkrysset}
                    onChange={(ev) => velg(e.id, ev.currentTarget.checked, (ev.nativeEvent as MouseEvent).shiftKey === true)}
                  />
                </label>
                <button type="button" className={`liste-rad${e.lest ? "" : " ulest"}`} onClick={() => apne(e.id)}>
                  <span className="linje">
                    <span className="tittel">
                      {!e.lest && <span className="innboks-prikk" role="img" aria-label="Ulest" />}
                      {avsendernavn(e.fra)}
                    </span>
                    <span className="innboks-tid">{kortTid(e.mottatt)}</span>
                  </span>
                  <span className="linje">
                    <span className="innboks-emne">{e.emne || "(uten emne)"}</span>
                    <span className="innboks-merker">
                      {e.besvart && (
                        <span className="innboks-besvart" role="img" aria-label="Besvart" title="Besvart">
                          <IkonSvar storrelse={15} />
                        </span>
                      )}
                      {e.videresendt && (
                        <span className="innboks-besvart" role="img" aria-label="Videresendt" title="Videresendt">
                          <IkonVideresend storrelse={15} />
                        </span>
                      )}
                      {e.vedlegg > 0 && (
                        <span className="innboks-binders" role="img" aria-label={e.vedlegg === 1 ? "1 vedlegg" : `${e.vedlegg} vedlegg`}>
                          <IkonBinders storrelse={15} />
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="under">{e.hentefeil ? "Innholdet kunne ikke hentes fra Resend" : !e.hentet ? "Henter innholdet …" : e.utdrag || "\u00a0"}</span>
                </button>
                <span className="innboks-radknapper">
                  {arkiv ? (
                    <button type="button" className="ikon" disabled={h.opptatt} title="Flytt til innboksen" aria-label={`Flytt til innboksen: ${om}`} onClick={() => arkiver(e, false)}>
                      <IkonInnboks />
                    </button>
                  ) : (
                    <button type="button" className="ikon" disabled={h.opptatt} title="Arkiver" aria-label={`Arkiver: ${om}`} onClick={() => arkiver(e, true)}>
                      <IkonArkiv />
                    </button>
                  )}
                  <button type="button" className="ikon fare" disabled={h.opptatt} title="Slett" aria-label={`Slett: ${om}`} onClick={() => slett(e)}>
                    <IkonSlett />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      <Dialog
        apen={!!valgt}
        lukk={() => {
          apne(null);
          liste.last();
        }}
        tittel={rad?.emne || "E-post"}
        bred
      >
        {valgt && (
          <EpostVisning
            key={valgt}
            id={valgt}
            endret={() => {
              innboksEndret();
              liste.last();
            }}
            lukk={() => apne(null)}
          />
        )}
      </Dialog>
    </>
  );
}

function EpostVisning({ id, endret, lukk }: { id: string; endret: () => void; lukk: () => void }) {
  const { data: e, feil, last } = useData(() => hent<Epost>(`/admin/innboks/${id}`), [id]);
  const h = useHandling();
  const [visning, settVisning] = useState<"tekst" | "html">("tekst");
  const [bilder, settBilder] = useState(false);
  const [sletter, settSletter] = useState(false);
  // Skjemaet som er åpent (svar eller videresend), og det som sist ble sendt (kvitteringen).
  const [skjema, settSkjema] = useState<"svar" | "videresend" | null>(null);
  const [sendt, settSendt] = useState<"svar" | "videresend" | null>(null);
  const [forsok, settForsok] = useState(0);

  // Åpnet er lest: lista og tallet i menyen oppdateres.
  const lastet = !!e;
  useEffect(() => {
    if (lastet) endret();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastet]);
  // Teksten først når den finnes; ellers html-en.
  useEffect(() => {
    if (e) settVisning(e.tekst ? "tekst" : "html");
  }, [e?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Mens workeren henter innholdet fra Resend: se etter igjen en stund.
  const venter = !!e && !e.hentet && !e.hentefeil;
  useEffect(() => {
    if (!venter || forsok >= 15) return;
    const t = window.setTimeout(() => {
      settForsok((n) => n + 1);
      last();
    }, 4000);
    return () => clearTimeout(t);
  }, [venter, forsok, last]);

  const html = useMemo(() => (e?.html ? tryggHtml(e.html, bilder) : null), [e?.html, bilder]);

  if (feil) return <Feil melding={feil} />;
  if (!e) return <Laster />;
  const vedlegg = e.vedlegg.filter((v) => !v.innebygd);
  const hentIgjen = () =>
    h.kjor(async () => {
      await api("POST", `/admin/innboks/${e.id}/hent`);
      settForsok(0);
      await last();
      endret();
    });
  // Svaret eller videresendingen er sendt: skjemaet lukkes, og kvitteringen og historikken vises.
  const ferdig = async () => {
    settSendt(skjema);
    settSkjema(null);
    await last();
    endret();
  };

  return (
    <div className="innboks-epost">
      <dl className="innboks-hode">
        <dt>Fra</dt>
        <dd>{e.fra}</dd>
        <dt>Til</dt>
        <dd>{e.til.join(", ") || "–"}</dd>
        {e.kopi.length > 0 && (
          <>
            <dt>Kopi</dt>
            <dd>{e.kopi.join(", ")}</dd>
          </>
        )}
        {e.svar_til.length > 0 && (
          <>
            <dt>Svar til</dt>
            <dd>{e.svar_til.join(", ")}</dd>
          </>
        )}
        <dt>Mottatt</dt>
        <dd>{tidspunkt(e.mottatt)}</dd>
      </dl>

      {e.hentefeil && (
        <div className="melding feil">
          <span>Innholdet kunne ikke hentes fra Resend. {e.hentefeil}</span>
          <button type="button" className="lenke" disabled={h.opptatt} onClick={hentIgjen}>
            Hent på nytt
          </button>
        </div>
      )}
      {venter && (
        <div className="melding info">
          <span>{forsok >= 15 ? "Innholdet er ikke hentet fra Resend ennå." : "Henter innholdet fra Resend …"}</span>
          {forsok >= 15 && (
            <button type="button" className="lenke" disabled={h.opptatt} onClick={hentIgjen}>
              Hent på nytt
            </button>
          )}
        </div>
      )}
      <Feil melding={h.feil} />

      {e.tekst && html && (
        <div className="faner innboks-visning" role="tablist">
          <button type="button" role="tab" aria-selected={visning === "tekst"} className={visning === "tekst" ? "valgt" : ""} onClick={() => settVisning("tekst")}>
            Tekst
          </button>
          <button type="button" role="tab" aria-selected={visning === "html"} className={visning === "html" ? "valgt" : ""} onClick={() => settVisning("html")}>
            Som avsenderen laget den
          </button>
        </div>
      )}
      {visning === "html" && html ? (
        <>
          {html.eksterneBilder > 0 && !bilder && (
            <div className="melding info">
              <span>Bilder fra nettet vises ikke: avsenderen kan se når de lastes inn.</span>
              <button type="button" className="lenke" onClick={() => settBilder(true)}>
                Vis bildene
              </button>
            </div>
          )}
          <iframe
            className="innboks-html"
            title="E-posten"
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            srcDoc={html.dokument}
          />
        </>
      ) : e.tekst ? (
        <pre className="innboks-tekst">{e.tekst}</pre>
      ) : (
        e.hentet && <p className="dempet">E-posten er tom.</p>
      )}

      {vedlegg.length > 0 && (
        <ul className="liste-enkel innboks-vedlegg" aria-label="Vedlegg">
          {vedlegg.map((v) => (
            <li key={v.id}>
              <span className="tittel">
                <IkonBinders storrelse={15} />
                <span className="innboks-filnavn">{v.filnavn ?? "vedlegg"}</span>
                <span className="dempet innboks-str">{storrelse(v.storrelse)}</span>
              </span>
              {v.lagret ? (
                <button type="button" className="lenke" disabled={h.opptatt} onClick={() => h.kjor(() => lastNed(`/admin/innboks/${e.id}/vedlegg/${v.id}`, v.filnavn ?? "vedlegg"))}>
                  Last ned
                </button>
              ) : (
                <span className="dempet">For stort til å lagres her</span>
              )}
            </li>
          ))}
        </ul>
      )}

      {e.svar.length > 0 && (
        <section className="innboks-svarene" aria-label="Svar og videresendinger som er sendt">
          {e.svar.map((s) => (
            <div key={s.id} className="innboks-svar">
              <p className="dempet liten">
                {s.type === "videresending" ? <IkonVideresend storrelse={14} /> : <IkonSvar storrelse={14} />}
                {s.type === "videresending" ? "Videresendt" : "Svar sendt"} {tidspunkt(s.sendt)}
                {s.sendt_av ? ` av ${s.sendt_av}` : ""} til {[...s.til, ...s.kopi].join(", ")}
              </p>
              {s.tekst && <pre className="innboks-tekst">{s.tekst}</pre>}
              {s.vedlegg.length > 0 && (
                <p className="dempet liten">
                  <IkonBinders storrelse={14} /> {s.vedlegg.join(", ")}
                </p>
              )}
            </div>
          ))}
        </section>
      )}
      {sendt && !skjema && (
        <div className="melding ok" role="status">
          {sendt === "videresend" ? "E-posten er videresendt." : "Svaret er sendt."}
        </div>
      )}

      {skjema === "videresend" ? (
        <VideresendSkjema e={e} avbryt={() => settSkjema(null)} sendt={ferdig} />
      ) : skjema === "svar" ? (
        <SvarSkjema e={e} avbryt={() => settSkjema(null)} sendt={ferdig} />
      ) : (
      <div className="knapper innboks-knapper">
        {sletter ? (
          <>
            <span>Slette e-posten for godt?</span>
            <button
              type="button"
              className="fare"
              disabled={h.opptatt}
              onClick={() =>
                h.kjor(async () => {
                  await api("DELETE", `/admin/innboks/${e.id}`);
                  endret();
                  lukk();
                })
              }
            >
              Slett
            </button>
            <button type="button" disabled={h.opptatt} onClick={() => settSletter(false)}>
              Avbryt
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="primar"
              disabled={h.opptatt}
              onClick={() => {
                settSendt(null);
                settSkjema("svar");
              }}
            >
              Svar
            </button>
            <button
              type="button"
              disabled={h.opptatt}
              onClick={() => {
                settSendt(null);
                settSkjema("videresend");
              }}
            >
              Videresend
            </button>
            <button
              type="button"
              disabled={h.opptatt}
              onClick={() =>
                h.kjor(async () => {
                  await api("PUT", `/admin/innboks/${e.id}/arkivert`, { arkivert: !e.arkivert });
                  endret();
                  lukk();
                })
              }
            >
              {e.arkivert ? "Flytt til innboksen" : "Arkiver"}
            </button>
            <button
              type="button"
              disabled={h.opptatt}
              onClick={() =>
                h.kjor(async () => {
                  await api("PUT", `/admin/innboks/${e.id}/lest`, { lest: false });
                  endret();
                  lukk();
                })
              }
            >
              Merk som ulest
            </button>
            <button type="button" className="fare" disabled={h.opptatt} onClick={() => settSletter(true)}>
              Slett
            </button>
          </>
        )}
      </div>
      )}
    </div>
  );
}

// Svaret: til svaradressen eller avsenderen, «Re: …», og e-posten sitert under (det gjør serveren).
// Id-en lages når skjemaet åpnes: sendes svaret igjen etter en feil på nettet, sendes det ikke to ganger.
function SvarSkjema({ e, sendt, avbryt }: { e: Epost; sendt: () => void | Promise<void>; avbryt: () => void }) {
  const h = useHandling();
  const [id] = useState(() => crypto.randomUUID());
  const [til, settTil] = useState(() => svarAdresser(e).join(", "));
  const [kopi, settKopi] = useState("");
  const [emne, settEmne] = useState(() => svarEmne(e.emne));
  const [tekst, settTekst] = useState("");
  const send = (ev: FormEvent) => {
    ev.preventDefault();
    void h.kjor(async () => {
      await api("POST", `/admin/innboks/${e.id}/svar`, { id, til: adresser(til), kopi: adresser(kopi), emne, tekst });
      await sendt();
    });
  };
  return (
    <form className="innboks-svarskjema" onSubmit={send}>
      <h3>Svar</h3>
      <label>
        Til
        <input value={til} onChange={(v) => settTil(v.target.value)} required autoComplete="off" spellCheck={false} />
      </label>
      <label>
        Kopi (valgfritt)
        <input value={kopi} onChange={(v) => settKopi(v.target.value)} autoComplete="off" spellCheck={false} placeholder="Flere adresser med komma mellom" />
      </label>
      <label>
        Emne
        <input value={emne} onChange={(v) => settEmne(v.target.value)} required maxLength={998} />
      </label>
      <label>
        Svaret
        <textarea value={tekst} onChange={(v) => settTekst(v.target.value)} rows={8} required autoFocus />
        <span className="felt-hjelp">
          Sendes fra Admin Konsoll ({e.svar_fra}), med e-posten du svarer på sitert under. Svar på svaret kommer hit til innboksen.
        </span>
      </label>
      <Feil melding={h.feil} />
      <div className="knapper">
        <button type="submit" className="primar" disabled={h.opptatt}>
          {h.opptatt ? "Sender …" : "Send svar"}
        </button>
        <button type="button" disabled={h.opptatt} onClick={avbryt}>
          Avbryt
        </button>
      </div>
    </form>
  );
}

// Videresendingen: til en ny mottaker, «Fwd: …», med egen tekst over (valgfritt) og e-posten under (det
// gjør serveren), og vedleggene som er lagret, krysset av fra start. Id-en lages når skjemaet åpnes,
// som i svaret.
function VideresendSkjema({ e, sendt, avbryt }: { e: Epost; sendt: () => void | Promise<void>; avbryt: () => void }) {
  const h = useHandling();
  const [id] = useState(() => crypto.randomUUID());
  const [til, settTil] = useState("");
  const [kopi, settKopi] = useState("");
  const [emne, settEmne] = useState(() => videresendEmne(e.emne));
  const [tekst, settTekst] = useState("");
  const lagret = e.vedlegg.filter((v) => !v.innebygd && v.lagret);
  const ikkeLagret = e.vedlegg.filter((v) => !v.innebygd && !v.lagret).length;
  const [valgte, settValgte] = useState<Set<string>>(() => new Set(lagret.map((v) => v.id)));
  const velg = (vid: string, ja: boolean) =>
    settValgte((f) => {
      const n = new Set(f);
      if (ja) n.add(vid);
      else n.delete(vid);
      return n;
    });
  const send = (ev: FormEvent) => {
    ev.preventDefault();
    void h.kjor(async () => {
      await api("POST", `/admin/innboks/${e.id}/videresend`, {
        id,
        til: adresser(til),
        kopi: adresser(kopi),
        emne,
        tekst,
        vedlegg: lagret.filter((v) => valgte.has(v.id)).map((v) => v.id),
      });
      await sendt();
    });
  };
  return (
    <form className="innboks-svarskjema" onSubmit={send}>
      <h3>Videresend</h3>
      <label>
        Til
        <input value={til} onChange={(v) => settTil(v.target.value)} required autoComplete="off" spellCheck={false} autoFocus placeholder="Flere adresser med komma mellom" />
      </label>
      <label>
        Kopi (valgfritt)
        <input value={kopi} onChange={(v) => settKopi(v.target.value)} autoComplete="off" spellCheck={false} placeholder="Flere adresser med komma mellom" />
      </label>
      <label>
        Emne
        <input value={emne} onChange={(v) => settEmne(v.target.value)} required maxLength={998} />
      </label>
      <label>
        Din tekst (valgfritt)
        <textarea value={tekst} onChange={(v) => settTekst(v.target.value)} rows={6} maxLength={100000} />
        <span className="felt-hjelp">
          Sendes fra Admin Konsoll ({e.svar_fra}), med teksten din øverst og e-posten under (avsender, dato, emne og innhold). Svar kommer hit til innboksen.
        </span>
      </label>
      {lagret.length > 0 && (
        <fieldset className="innboks-velg-vedlegg">
          <legend>Vedlegg som sendes med</legend>
          {lagret.map((v) => (
            <label key={v.id} className="avkryss">
              <input type="checkbox" checked={valgte.has(v.id)} onChange={(ev) => velg(v.id, ev.currentTarget.checked)} />
              <span className="innboks-filnavn">{v.filnavn ?? "vedlegg"}</span>
              <span className="dempet innboks-str">{storrelse(v.storrelse)}</span>
            </label>
          ))}
        </fieldset>
      )}
      {ikkeLagret > 0 && (
        <p className="felt-hjelp">
          {ikkeLagret === 1 ? "Ett vedlegg" : `${ikkeLagret} vedlegg`} var for stort til å lagres her og kan ikke sendes med.
        </p>
      )}
      <Feil melding={h.feil} />
      <div className="knapper">
        <button type="submit" className="primar" disabled={h.opptatt}>
          {h.opptatt ? "Sender …" : "Videresend"}
        </button>
        <button type="button" disabled={h.opptatt} onClick={avbryt}>
          Avbryt
        </button>
      </div>
    </form>
  );
}
