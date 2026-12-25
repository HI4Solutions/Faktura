// Publisering til produksjon fra Plattform → Drift (docs/miljoer.md, «Publisere til produksjon»).
//
// En sammenslått pull request rulles ut til testflaten av seg selv (Utrulling, deploy.yml), og jobben
// for produksjon venter på godkjenning i miljøet «produksjon» i GitHub. Her publiseres det som er på
// testflaten, med ett trykk: workeren godkjenner jobben med en GitHub-nøkkel fra kontoen som
// godkjenner produksjon. Venter Terraform også (Infrastruktur, infra.yml), publiseres den først, og
// appen når den er ferdig. Eldre kjøringer som venter på produksjon, avvises; ellers står den nye i
// kø bak dem (GitHub ruller ut én om gangen per miljø).
//
// Nøkkelen («fine-grained», bare dette repoet) sjekkes hos GitHub og krypteres av API-et, som ikke
// kan lese den igjen. Workeren dekrypterer den, henter statusen og godkjenner (0131_publisering.sql).
// Repoet er offentlig, så det som skrives til GitHub (kommentarene på godkjenningene), har ingen navn.
import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { config } from "./config.js";
import { en, somBetrodd, somSystem } from "./db.js";
import { ApiFeil } from "./feil.js";
import { dekrypter, krypter } from "./kryptering.js";
import { leggIKo } from "./tjenester.js";

const API = "https://api.github.com";
const UTRULLING = "deploy.yml";
const INFRASTRUKTUR = "infra.yml";
const PRODUKSJON = "produksjon"; // miljøet i GitHub
const VENT = 15; // sekunder før workeren ser etter igjen om GitHub er klar
const FRIST = 25 * 60_000; // så lenge en publisering venter på GitHub (start_publisering slipper en ny etter 30 minutter)

const logg = (severity: string, message: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ severity, message, ...data }));
const repo = () => `/repos/${config.githubRepo}`;

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export class GithubFeil extends Error {
  constructor(
    public status: number,
    melding: string,
  ) {
    super(melding);
  }
}

// Svarene huskes med ETag: en uendret status teller ikke mot GitHubs grense (5000 i timen).
const lager = new Map<string, { etag: string; data: unknown }>();

async function github<T = unknown>(nokkel: string, sti: string, valg: { metode?: string; kropp?: unknown } = {}): Promise<{ data: T; utloper: string | null }> {
  const metode = valg.metode ?? "GET";
  const huskes = metode === "GET" ? `${createHash("sha256").update(nokkel).digest("hex").slice(0, 16)} ${sti}` : undefined;
  const lagret = huskes ? lager.get(huskes) : undefined;
  let r: Response;
  try {
    r = await fetch(`${API}${sti}`, {
      method: metode,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${nokkel}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "Admin-Konsoll",
        ...(lagret ? { "if-none-match": lagret.etag } : {}),
        ...(valg.kropp !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: valg.kropp !== undefined ? JSON.stringify(valg.kropp) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new GithubFeil(502, `Fikk ikke kontakt med GitHub (${(e as Error).message}).`);
  }
  const utloper = lesUtlop(r.headers.get("github-authentication-token-expiration"));
  const husk = (etag: string, data: unknown) => {
    // Sist brukt bakerst; det som ikke er brukt på lengst, går ut.
    lager.delete(huskes!);
    lager.set(huskes!, { etag, data });
    if (lager.size > 100) lager.delete(lager.keys().next().value!);
  };
  if (r.status === 304 && lagret) {
    husk(lagret.etag, lagret.data);
    return { data: lagret.data as T, utloper };
  }
  if (r.ok) {
    const data = (r.status === 204 ? null : await r.json()) as T;
    const etag = r.headers.get("etag");
    if (huskes && etag) husk(etag, data);
    return { data, utloper };
  }
  const melding = ((await r.json().catch(() => null)) as { message?: string } | null)?.message;
  if (r.status === 401) throw new GithubFeil(401, "GitHub godtar ikke nøkkelen. Den kan være utløpt eller slettet. Lag en ny og legg den inn.");
  if (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0")
    throw new GithubFeil(429, "GitHub har nådd grensen for forespørsler med nøkkelen. Prøv igjen om litt.");
  throw new GithubFeil(r.status, `GitHub svarte ${r.status}${melding ? `: ${melding}` : ""}.`);
}

// GitHub sender utløpet for nøkkelen i hvert svar, f.eks. «2027-12-25 21:00:00 UTC» eller med
// tidssone («2027-12-25 13:00:00 -0800»).
export function lesUtlop(v: string | null | undefined): string | null {
  const m = v?.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  const sone = !m[3] || m[3] === "UTC" || m[3] === "Z" ? "Z" : m[3].replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const t = Date.parse(`${m[1]}T${m[2]}${sone}`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// Tittelen på en endring: pull requesten for en sammenslåing («Merge pull request #12 from …», med
// tittelen i neste avsnitt) og for «Tittel (#12)» (squash), ellers første linje.
export function tittelFra(melding: string): { tittel: string; pr: number | null } {
  const linjer = melding.split("\n").map((l) => l.trim());
  const forste = linjer[0] ?? "";
  const merge = forste.match(/^Merge pull request #(\d+) from \S+/);
  if (merge) return { tittel: kort(linjer.slice(1).find(Boolean) ?? forste), pr: Number(merge[1]) };
  const squash = forste.match(/^(.*\S)\s+\(#(\d+)\)$/);
  if (squash) return { tittel: kort(squash[1]!), pr: Number(squash[2]) };
  return { tittel: kort(forste), pr: null };
}
const kort = (t: string) => (t.length > 160 ? `${t.slice(0, 157)}…` : t);

// ---------------------------------------------------------------------------
// Statusen: hva som er i produksjon og på testflaten, og hva som kan publiseres
// ---------------------------------------------------------------------------

type Kjoring = {
  id: number;
  run_number: number;
  head_branch: string | null;
  head_sha: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  head_commit?: { message?: string; timestamp?: string } | null;
};
type Jobb = {
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  completed_at: string | null;
  steps?: { name: string; status: string; conclusion: string | null }[];
};
type Venting = {
  environment?: { id: number; name?: string };
  current_user_can_approve?: boolean;
  reviewers?: { reviewer?: { login?: string; slug?: string; name?: string } | null }[];
};

export type Versjon = { kjoring: number; nr: number; sha: string; tittel: string; pr: number | null; gren: string; tid: string; url: string };
export type Steg = { navn: string; status: "ferdig" | "kjorer" | "venter" | "feilet" | "hoppet_over" };
// venter: på godkjenning; i_ko: bak en annen kjøring som venter; publiserer: godkjent og i gang.
export type Kandidat = Versjon & { status: "venter" | "i_ko" | "publiserer"; steg: Steg[] };
export type Arbeidsflyt = "Utrulling" | "Infrastruktur";
export type Feilet = Versjon & { arbeidsflyt: Arbeidsflyt; hvor: "testene" | "testflaten" | "produksjon"; steg: string | null };
export type Publiseringsstatus = {
  produksjon: Versjon | null; // det som kjører i produksjon
  testflaten: Versjon | null; // det som sist ble rullet ut til testflaten
  paa_vei: Versjon | null; // nyere fra main, på vei til testflaten
  klar: Kandidat | null; // appen som kan publiseres (fra main, på testflaten)
  infrastruktur: Kandidat | null; // Terraform som venter på produksjon (fra main)
  avvises: (Versjon & { arbeidsflyt: Arbeidsflyt })[]; // eldre som venter på produksjon
  nytt: { sha: string; tittel: string; pr: number | null }[]; // fra produksjon til det som publiseres
  nytt_flere: boolean; // flere enn de som står i nytt
  feil: Feilet[];
  kan_godkjenne: boolean | null; // nøkkelens konto kan godkjenne produksjon (null: ingenting venter)
  godkjennere: string[]; // de som kan godkjenne, ifølge GitHub
};

async function kjoringer(nokkel: string, arbeidsflyt: string, antall: number, filter = "") {
  return (await github<{ workflow_runs: Kjoring[] }>(nokkel, `${repo()}/actions/workflows/${arbeidsflyt}/runs?per_page=${antall}${filter}`)).data.workflow_runs;
}
async function jobber(nokkel: string, kjoring: number) {
  return (await github<{ jobs: Jobb[] }>(nokkel, `${repo()}/actions/runs/${kjoring}/jobs?per_page=100`)).data.jobs;
}
async function venting(nokkel: string, kjoring: number): Promise<Venting | undefined> {
  return (await github<Venting[]>(nokkel, `${repo()}/actions/runs/${kjoring}/pending_deployments`)).data.find((v) => v.environment?.name === PRODUKSJON);
}

// Jobben for testflaten eller produksjon: «til-test / rull-ut» og «til-produksjon / rull-ut» i
// Utrulling, «test / terraform» og «produksjon / terraform» i Infrastruktur.
const jobbFor = (j: Jobb[], arbeidsflyt: string, miljo: "test" | "produksjon") =>
  j.find((x) => (arbeidsflyt === UTRULLING ? x.name.startsWith(`til-${miljo}`) : x.name.startsWith(`${miljo} /`)));

function versjon(k: Kjoring, tid?: string | null): Versjon {
  return {
    kjoring: k.id,
    nr: k.run_number,
    sha: k.head_sha,
    ...tittelFra(k.head_commit?.message ?? ""),
    gren: k.head_branch ?? "",
    tid: tid ?? k.head_commit?.timestamp ?? k.created_at,
    url: k.html_url,
  };
}

// Stegene som betyr noe (ikke GitHubs eget oppsett og opprydding).
const OPPSETT = /^(Set up job|Complete job|Initialize containers|Stop containers|Run |Post )/;
function steg(j: Jobb | undefined): Steg[] {
  return (j?.steps ?? [])
    .filter((s) => !OPPSETT.test(s.name))
    .map((s) => ({
      navn: s.name,
      status:
        s.status !== "completed" ? (s.status === "in_progress" ? "kjorer" : "venter") : s.conclusion === "success" ? "ferdig" : s.conclusion === "skipped" ? "hoppet_over" : "feilet",
    }));
}
const kandidatStatus = (j: Jobb): Kandidat["status"] => (j.status === "waiting" ? "venter" : j.status === "pending" ? "i_ko" : "publiserer");
const feiletSteg = (j: Jobb | undefined) => j?.steps?.find((s) => s.conclusion === "failure")?.name ?? null;
const navnPaaGodkjennere = (v: Venting) => (v.reviewers ?? []).map((r) => r.reviewer?.login ?? r.reviewer?.slug ?? r.reviewer?.name).filter((n): n is string => Boolean(n));

export async function hentStatus(nokkel: string): Promise<Publiseringsstatus> {
  // De nyeste, og de som venter på godkjenning (også eldre, som holder køen for produksjon).
  const [utrullinger, infra, utrullingerVenter, infraVenter] = await Promise.all([
    kjoringer(nokkel, UTRULLING, 30),
    kjoringer(nokkel, INFRASTRUKTUR, 15),
    kjoringer(nokkel, UTRULLING, 10, "&status=waiting"),
    kjoringer(nokkel, INFRASTRUKTUR, 10, "&status=waiting"),
  ]);
  const flett = (a: Kjoring[], b: Kjoring[]) => [...a, ...b.filter((k) => !a.some((x) => x.id === k.id))].sort((x, y) => y.run_number - x.run_number);

  // Produksjon: den nyeste utrullingen som ble ferdig (jobben for produksjon er den siste).
  const iProd = utrullinger.find((k) => k.status === "completed" && k.conclusion === "success") ?? (await kjoringer(nokkel, UTRULLING, 1, "&status=success"))[0];
  const nyere = utrullinger.filter((k) => !iProd || k.run_number > iProd.run_number).slice(0, 12);
  const [prodJobber, ...nyereJobber] = await Promise.all([iProd ? jobber(nokkel, iProd.id) : Promise.resolve([]), ...nyere.map((k) => jobber(nokkel, k.id))]);

  let testflaten: Versjon | null = null;
  let paaVei: Versjon | null = null;
  let klar: Kandidat | null = null;
  const avvises: Publiseringsstatus["avvises"] = [];
  const feil: Feilet[] = [];
  // Nyeste først.
  for (const [n, k] of nyere.entries()) {
    const j = nyereJobber[n]!;
    const tester = j.find((x) => x.name === "test");
    const tilTest = jobbFor(j, UTRULLING, "test");
    const tilProd = jobbFor(j, UTRULLING, "produksjon");
    if (tilTest?.conclusion === "success" && !testflaten) testflaten = versjon(k, tilTest.completed_at);
    if (k.status !== "completed") {
      const testflatenOk = tilTest?.conclusion === "success" || tilTest?.conclusion === "skipped";
      if (tilProd && tilProd.status !== "completed" && testflatenOk) {
        if (k.head_branch === "main" && !klar) klar = { ...versjon(k, tilTest?.completed_at), status: kandidatStatus(tilProd), steg: steg(tilProd) };
        else if (k.status === "waiting") avvises.push({ ...versjon(k), arbeidsflyt: "Utrulling" });
      } else if (k.head_branch === "main" && !testflaten && !paaVei && tilTest?.status !== "completed") paaVei = versjon(k);
    } else if (k.conclusion === "failure" && feil.length < 3) {
      // Testene og testflaten: bare når ingen nyere er kommet dit. Produksjon: alle her er nyere enn
      // den som er i produksjon. En avvist eller utløpt godkjenning (ingen steg) er ingen feil.
      const hvor =
        tester?.conclusion === "failure" ? "testene" : tilTest?.conclusion === "failure" ? "testflaten" : tilProd?.conclusion === "failure" && steg(tilProd).length ? "produksjon" : null;
      const jobb = hvor === "testene" ? tester : hvor === "testflaten" ? tilTest : tilProd;
      if (hvor === "produksjon" || (hvor && !testflaten)) feil.push({ ...versjon(k, jobb?.completed_at), url: jobb?.html_url ?? k.html_url, arbeidsflyt: "Utrulling", hvor, steg: feiletSteg(jobb) });
    }
  }
  const iProdTilTest = jobbFor(prodJobber, UTRULLING, "test");
  const iProdTilProd = jobbFor(prodJobber, UTRULLING, "produksjon");
  if (!testflaten && iProd && iProdTilTest?.conclusion === "success") testflaten = versjon(iProd, iProdTilTest.completed_at);
  // Uten en jobb for produksjon som ble ferdig (miljøet er ikke satt opp), er ingenting publisert.
  const produksjon = iProd && iProdTilProd?.conclusion === "success" ? versjon(iProd, iProdTilProd.completed_at) : null;

  // Terraform: den nyeste fra main som venter på produksjon, og de andre som venter (også planene
  // for pull requestene, som kjører med nøklene for produksjon og derfor aldri godkjennes herfra).
  let infrastruktur: Kandidat | null = null;
  const infraIkkeFerdig = infra.filter((k) => k.status !== "completed").slice(0, 6);
  const infraJobber = await Promise.all(infraIkkeFerdig.map((k) => jobber(nokkel, k.id)));
  for (const [n, k] of infraIkkeFerdig.entries()) {
    const tilTest = jobbFor(infraJobber[n]!, INFRASTRUKTUR, "test");
    const tilProd = jobbFor(infraJobber[n]!, INFRASTRUKTUR, "produksjon");
    const testflatenOk = !tilTest || tilTest.conclusion === "success" || tilTest.conclusion === "skipped";
    if (!tilProd || tilProd.status === "completed" || !testflatenOk) continue;
    if (k.head_branch === "main" && k.event !== "pull_request" && !infrastruktur) infrastruktur = { ...versjon(k, tilTest?.completed_at), status: kandidatStatus(tilProd), steg: steg(tilProd) };
    else if (k.status === "waiting") avvises.push({ ...versjon(k), arbeidsflyt: "Infrastruktur" });
  }
  // Ventende kjøringer utenfor det som er sett over (eldre), avvises også.
  const alle = [...flett(utrullinger, utrullingerVenter).map((k) => [k, "Utrulling"] as const), ...flett(infra, infraVenter).map((k) => [k, "Infrastruktur"] as const)];
  for (const [k, arbeidsflyt] of alle)
    if (k.status === "waiting" && k.id !== klar?.kjoring && k.id !== infrastruktur?.kjoring && !avvises.some((a) => a.kjoring === k.id)) avvises.push({ ...versjon(k), arbeidsflyt });
  // Terraform som feilet sist (når ingen nyere venter).
  const sisteInfra = infra.find((k) => k.status === "completed" && k.conclusion !== "cancelled" && k.head_branch === "main" && k.event !== "pull_request");
  if (sisteInfra?.conclusion === "failure" && !infrastruktur) {
    const j = await jobber(nokkel, sisteInfra.id);
    const tilTest = jobbFor(j, INFRASTRUKTUR, "test");
    const tilProd = jobbFor(j, INFRASTRUKTUR, "produksjon");
    const hvor = tilTest?.conclusion === "failure" ? "testflaten" : tilProd?.conclusion === "failure" && steg(tilProd).length ? "produksjon" : null;
    const jobb = hvor === "testflaten" ? tilTest : tilProd;
    if (hvor) feil.push({ ...versjon(sisteInfra, jobb?.completed_at), url: jobb?.html_url ?? sisteInfra.html_url, arbeidsflyt: "Infrastruktur", hvor, steg: feiletSteg(jobb) });
  }

  // Endringene som kommer i produksjon: hovedlinjen (første forelder) fra det som publiseres og
  // tilbake til produksjon, altså pull requestene som er slått sammen og det som er lagt rett på main.
  const nytt: Publiseringsstatus["nytt"] = [];
  let nyttFlere = false;
  if (klar && produksjon && klar.sha !== produksjon.sha) {
    type Commit = { sha: string; commit: { message: string }; parents: { sha: string }[] };
    const liste = (await github<Commit[]>(nokkel, `${repo()}/commits?sha=${klar.sha}&per_page=100`)).data;
    const etter = new Map(liste.map((c) => [c.sha, c]));
    let sha: string | undefined = klar.sha;
    while (sha && sha !== produksjon.sha) {
      const c = etter.get(sha);
      if (!c || nytt.length >= 50) {
        nyttFlere = true;
        break;
      }
      nytt.push({ sha, ...tittelFra(c.commit.message) });
      sha = c.parents[0]?.sha;
    }
  }

  // Om nøkkelens konto kan godkjenne (det vet GitHub bare for en kjøring som venter).
  let kanGodkjenne: boolean | null = null;
  let godkjennere: string[] = [];
  const venter = [klar?.status === "venter" ? klar.kjoring : null, infrastruktur?.status === "venter" ? infrastruktur.kjoring : null, ...avvises.map((a) => a.kjoring)].find(
    (x): x is number => x != null,
  );
  if (venter) {
    const v = await venting(nokkel, venter);
    if (v) {
      kanGodkjenne = v.current_user_can_approve ?? null;
      godkjennere = navnPaaGodkjennere(v);
    }
  }

  // Sammenslåinger med bare «Merge pull request #12 from …» i meldingen: tittelen på pull requesten.
  const utenTittel = [produksjon, testflaten, paaVei, klar, infrastruktur, ...avvises, ...feil, ...nytt].filter(
    (x): x is NonNullable<typeof x> => x != null && x.pr != null && /^Merge pull request #\d+ from \S+$/.test(x.tittel),
  );
  const prNr = [...new Set(utenTittel.map((x) => x.pr!))].slice(0, 10);
  const titler = new Map(
    await Promise.all(
      prNr.map(async (nr) => [nr, await github<{ title?: string }>(nokkel, `${repo()}/pulls/${nr}`).then((s) => s.data.title ?? null, () => null)] as const),
    ),
  );
  for (const x of utenTittel) {
    const t = titler.get(x.pr!);
    if (t) x.tittel = kort(t);
  }

  return { produksjon, testflaten, paa_vei: paaVei, klar, infrastruktur, avvises, nytt, nytt_flere: nyttFlere, feil, kan_godkjenne: kanGodkjenne, godkjennere };
}

// ---------------------------------------------------------------------------
// Publiseringen (workeren)
// ---------------------------------------------------------------------------

type Del = { kjoring: number; nr: number; sha: string; tittel: string; godkjent: boolean };
type Handling = {
  id: string;
  status: "startet" | "pagar" | "godkjent" | "feilet";
  startet: string;
  bruker_id: string | null;
  navn: string | null;
  utrulling: Del | null;
  infrastruktur: Del | null;
  melding: string | null;
  ferdig: string | null;
  sist?: string; // sist workeren så etter (vakten i oppdaterPubliseringsstatus)
  forsok?: number;
};

const forWorker = async () =>
  (await somSystem((db) => en<{ nokkel_kryptert: Buffer | null; handling: Handling | null }>(db, "select * from faktura.publisering_for_worker()")))!;
const lesNokkel = async (kryptert: Buffer | null) => {
  if (!kryptert) throw new Error("GitHub-nøkkelen er fjernet. Legg den inn igjen under Plattform → Drift.");
  return dekrypter(kryptert);
};
const endre = (id: string, endring: Partial<Handling>) => somSystem((db) => db.query("select faktura.endre_publisering($1, $2)", [id, JSON.stringify(endring)]));
const lagreStatus = (status: Publiseringsstatus | null, feil: string | null) =>
  somSystem((db) => db.query("select faktura.lagre_publiseringsstatus($1, $2)", [status ? JSON.stringify(status) : null, feil]));
const ikkeGodkjenner = (navn: string[]) =>
  `GitHub-nøkkelen tilhører en konto som ikke kan godkjenne produksjon${navn.length ? ` (det kan ${navn.join(", ")})` : ""}. Lag nøkkelen på den kontoen og legg den inn på nytt.`;

async function feilet(id: string, e: unknown) {
  const melding = e instanceof Error ? e.message : String(e);
  logg("WARNING", "Publiseringen til produksjon ble ikke fullført", { feil: melding });
  await endre(id, { status: "feilet", melding, ferdig: new Date().toISOString() });
}

// Ny status fra GitHub (når Drift-siden er åpen). Har en publisering ikke sett etter på to minutter
// (neste steg kom ikke i kø), fortsetter den herfra.
export async function oppdaterPubliseringsstatus() {
  const { nokkel_kryptert, handling: h } = await forWorker();
  if (!nokkel_kryptert) return;
  try {
    await lagreStatus(await hentStatus(await dekrypter(nokkel_kryptert)), null);
  } catch (e) {
    await lagreStatus(null, (e as Error).message);
  }
  if (h?.status === "pagar" && Date.now() - Date.parse(h.sist ?? h.startet) > 2 * 60_000) {
    logg("WARNING", "Publiseringen til produksjon fortsetter etter et opphold");
    await fortsettPublisering({ id: h.id, forsok: h.forsok ?? 0 });
  }
}

// Godkjenner eller avviser jobben for produksjon i kjøringen. false: den venter ikke på godkjenning.
async function avgjor(nokkel: string, kjoring: number, state: "approved" | "rejected"): Promise<boolean> {
  const v = await venting(nokkel, kjoring);
  if (!v?.environment) return false;
  if (v.current_user_can_approve === false) throw new Error(ikkeGodkjenner(navnPaaGodkjennere(v)));
  const comment = state === "approved" ? "Publisert fra Admin Konsoll (Plattform → Drift)." : "Avvist fra Admin Konsoll: en nyere versjon publiseres.";
  try {
    await github(nokkel, `${repo()}/actions/runs/${kjoring}/pending_deployments`, { metode: "POST", kropp: { environment_ids: [v.environment.id], state, comment } });
  } catch (e) {
    if (e instanceof GithubFeil && e.status === 403)
      throw new Error("GitHub-nøkkelen mangler tilgangen «Deployments: Read and write» til repoet. Lag en ny med lenken under Plattform → Drift.");
    // Avgjort i mellomtiden (i GitHub, eller av den samme oppgaven levert to ganger): jobben viser hvordan.
    if (e instanceof GithubFeil && (e.status === 404 || e.status === 422)) return false;
    throw e;
  }
  return true;
}

// Godkjenner jobben for produksjon. true: godkjent nå, eller før (den kjører eller er ferdig).
// false: den venter ikke på godkjenning ennå (står i kø bak en annen).
async function godkjenn(nokkel: string, arbeidsflyt: string, del: Del): Promise<boolean> {
  if (await avgjor(nokkel, del.kjoring, "approved")) return true;
  const j = jobbFor(await jobber(nokkel, del.kjoring), arbeidsflyt, "produksjon");
  if (!j || j.status === "pending" || j.status === "waiting" || j.status === "queued" || j.status === "requested") return false;
  if (j.status !== "completed" || j.conclusion === "success") return true;
  throw new Error(
    `${arbeidsflyt === UTRULLING ? "Utrullingen" : "Infrastrukturen"} (#${del.nr}) er avbrutt eller avvist i GitHub. Se over og trykk Publiser på nytt.`,
  );
}

// Det som avvises når det publiseres: eldre kjøringer som venter på produksjon i den samme
// arbeidsflyten (de holder køen). En plan for en pull request (Terraform) avvises bare når
// infrastrukturen publiseres, og røres ellers ikke.
export const avvisesVed = (s: Publiseringsstatus) => s.avvises.filter((a) => (a.arbeidsflyt === "Utrulling" ? s.klar : s.infrastruktur) != null);

// Publiseringen starter: det som venter, må være det som ble vist, og de eldre avvises.
export async function startPublisering(o: { id: string; utrulling: number | null; infrastruktur: number | null }) {
  const { nokkel_kryptert, handling } = await forWorker();
  // Erstattet av en ny, eller allerede i gang (Cloud Tasks kan levere en oppgave to ganger).
  if (handling?.id !== o.id || handling.status !== "startet") return;
  try {
    const nokkel = await lesNokkel(nokkel_kryptert);
    const s = await hentStatus(nokkel);
    await lagreStatus(s, null);
    if ((s.klar?.kjoring ?? null) !== o.utrulling || (s.infrastruktur?.kjoring ?? null) !== o.infrastruktur)
      throw new Error(
        "Det som venter på produksjon, er endret siden siden ble lastet: testflaten har fått en nyere versjon, eller noe er godkjent eller avvist i GitHub. Se over og trykk på nytt.",
      );
    if (s.kan_godkjenne === false) throw new Error(ikkeGodkjenner(s.godkjennere));
    for (const a of avvisesVed(s)) await avgjor(nokkel, a.kjoring, "rejected");
    const del = (k: Kandidat | null): Del | null => k && { kjoring: k.kjoring, nr: k.nr, sha: k.sha, tittel: k.tittel, godkjent: false };
    await endre(o.id, { status: "pagar", utrulling: del(s.klar), infrastruktur: del(s.infrastruktur), sist: new Date().toISOString(), forsok: 0 });
    logg("INFO", "Publisering til produksjon", { utrulling: s.klar?.nr, infrastruktur: s.infrastruktur?.nr, avvist: avvisesVed(s).map((a) => a.nr) });
  } catch (e) {
    return feilet(o.id, e);
  }
  await fortsettPublisering({ id: o.id, forsok: 0 });
}

// Neste steg: godkjenner det GitHub er klar for, først infrastrukturen og så appen når den er
// ferdig, og ser etter igjen om litt til alt er godkjent.
export async function fortsettPublisering(o: { id: string; forsok: number }) {
  const { nokkel_kryptert, handling: h } = await forWorker();
  if (h?.id !== o.id || h.status !== "pagar") return;
  try {
    const nokkel = await lesNokkel(nokkel_kryptert);
    let venter: string | null = null;
    if (h.infrastruktur && !h.infrastruktur.godkjent) {
      if (await godkjenn(nokkel, INFRASTRUKTUR, h.infrastruktur)) h.infrastruktur.godkjent = true;
      else venter = "Venter på at infrastrukturen (Terraform) skal be om godkjenning i GitHub …";
    }
    if (h.utrulling && !h.utrulling.godkjent && !venter) {
      // Appen etter infrastrukturen, så Terraform er ferdig før de nye bildene og migreringene.
      const infra = h.infrastruktur ? jobbFor(await jobber(nokkel, h.infrastruktur.kjoring), INFRASTRUKTUR, "produksjon") : undefined;
      if (infra && infra.status !== "completed") venter = "Infrastrukturen (Terraform) publiseres. Appen publiseres når den er ferdig …";
      else if (infra && infra.conclusion !== "success") throw new Error("Infrastrukturen (Terraform) feilet i produksjon, så appen er ikke publisert. Se kjøringen i GitHub.");
      else if (await godkjenn(nokkel, UTRULLING, h.utrulling)) h.utrulling.godkjent = true;
      else venter = "Venter på at utrullingen skal be om godkjenning i GitHub …";
    }
    if (!venter) {
      await endre(o.id, { status: "godkjent", utrulling: h.utrulling, infrastruktur: h.infrastruktur, melding: null, ferdig: new Date().toISOString() });
      await hentStatus(nokkel)
        .then((s) => lagreStatus(s, null))
        .catch(() => {});
      return;
    }
    if (Date.now() - Date.parse(h.startet) > FRIST || o.forsok >= 200)
      throw new Error("GitHub ble ikke klar i tide. Se kjøringene under Actions i GitHub, og trykk Publiser på nytt.");
    await endre(o.id, { utrulling: h.utrulling, infrastruktur: h.infrastruktur, melding: venter, sist: new Date().toISOString(), forsok: o.forsok + 1 });
  } catch (e) {
    return feilet(o.id, e);
  }
  await leggIKo({ type: "publisering-fortsett", id: o.id, forsok: o.forsok + 1 }, VENT);
}

// ---------------------------------------------------------------------------
// Plattformadministratoren (under /api/admin, med totrinn)
// ---------------------------------------------------------------------------

// Sjekker en ny nøkkel hos GitHub før den lagres, og gir kontoen og utløpet. Om den kan godkjenne
// (Deployments: Read and write), viser seg først når den godkjenner: et offentlig repo kan alle
// nøkler lese.
export async function sjekkNokkel(nokkel: string): Promise<{ bruker: string | null; utloper: string | null }> {
  const sjekk = async (sti: string, mangler: string) => {
    try {
      return await github(nokkel, sti);
    } catch (e) {
      if (e instanceof GithubFeil && e.status === 401) throw new ApiFeil(400, e.message);
      if (e instanceof GithubFeil && (e.status === 403 || e.status === 404)) throw new ApiFeil(400, mangler);
      throw new ApiFeil(502, (e as Error).message);
    }
  };
  const r = await sjekk(repo(), `Nøkkelen har ikke tilgang til repoet ${config.githubRepo}. Velg det under «Repository access» når du lager nøkkelen.`);
  await sjekk(`${repo()}/actions/workflows/${UTRULLING}/runs?per_page=1`, "Nøkkelen mangler tilgangen «Actions: Read-only».");
  await sjekk(`${repo()}/commits?per_page=1`, "Nøkkelen mangler tilgangen «Contents: Read-only».");
  await sjekk(`${repo()}/deployments?per_page=1`, "Nøkkelen mangler tilgangen «Deployments: Read and write».");
  const bruker = await github<{ login?: string }>(nokkel, "/user").then(
    (s) => s.data.login ?? null,
    () => null,
  );
  return { bruker, utloper: r.utloper };
}

// Lenken som lager nøkkelen på GitHub med navnet, utløpet (ett år) og tilgangene fylt ut. Repoet
// velges under «Repository access».
export const nokkelLenke = () =>
  `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
    name: "Admin Konsoll publisering",
    description: `Publiserer til produksjon fra Admin Konsoll (Plattform → Drift). Bare repoet ${config.githubRepo}.`,
    target_name: config.githubRepo.split("/")[0]!,
    expires_in: "366",
    actions: "read",
    contents: "read",
    deployments: "write",
  })}`;

export function publiseringAdminRuter() {
  const r = new Hono();

  // Statusen (aldri nøkkelen). Workeren henter ny fra GitHub høyst hvert 10. sekund mens siden er åpen.
  r.get("/publisering", async (c) => {
    const id = c.get("bruker").id;
    const oppdateres = (await somBetrodd(id, (db) => en<{ ok: boolean }>(db, "select faktura.bestill_publiseringsstatus(10) as ok")))!.ok;
    if (oppdateres) await leggIKo({ type: "publisering-status" });
    const d = (await somBetrodd(id, (db) => en<{ d: Record<string, unknown> }>(db, "select faktura.admin_publisering() as d")))!.d;
    return c.json({ ...d, repo: config.githubRepo, lenke: nokkelLenke(), oppdateres });
  });

  r.put("/publisering/nokkel", async (c) => {
    const { nokkel } = z.object({ nokkel: z.string().trim().min(1).max(500) }).parse(await c.req.json());
    if (!/^github_pat_\w{20,}$/.test(nokkel))
      throw new ApiFeil(400, "Bruk en «fine-grained» nøkkel fra GitHub (den begynner med github_pat_). En klassisk nøkkel gir tilgang til mye mer enn det som trengs.");
    const sjekk = await sjekkNokkel(nokkel);
    const kryptert = await krypter(nokkel);
    await somBetrodd(c.get("bruker").id, (db) => db.query("select faktura.sett_publisering_nokkel($1, $2, $3)", [kryptert, sjekk.bruker, sjekk.utloper]));
    return c.json({ ok: true, github_bruker: sjekk.bruker, utloper: sjekk.utloper });
  });

  r.delete("/publisering/nokkel", async (c) => {
    await somBetrodd(c.get("bruker").id, (db) => db.query("select faktura.fjern_publisering_nokkel()"));
    return c.json({ ok: true });
  });

  // Publiserer kjøringene som ble vist (utrulling og infrastruktur: kjøringene i GitHub).
  r.post("/publisering", async (c) => {
    const b = z
      .object({ utrulling: z.number().int().positive().nullable(), infrastruktur: z.number().int().positive().nullable() })
      .parse(await c.req.json());
    const id = randomUUID();
    const ok = (await somBetrodd(c.get("bruker").id, (db) => en<{ ok: boolean }>(db, "select faktura.start_publisering($1, $2, $3) as ok", [id, b.utrulling, b.infrastruktur])))!.ok;
    if (!ok) throw new ApiFeil(409, "En publisering pågår allerede.");
    await leggIKo({ type: "publisering-publiser", id, utrulling: b.utrulling, infrastruktur: b.infrastruktur });
    return c.json({ ok: true, id });
  });

  return r;
}
