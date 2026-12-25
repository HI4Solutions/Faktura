// Publisering til produksjon fra Plattform → Drift (publisering.ts): plattformadministratoren legger
// inn en GitHub-nøkkel (den sjekkes hos GitHub og vises aldri igjen), ser hva som er i produksjon og
// på testflaten, og publiserer med ett trykk. Eldre kjøringer som venter, avvises, infrastrukturen
// (Terraform) godkjennes først og appen når den er ferdig. GitHub er byttet ut med en etterligning.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lagApi } from "../src/api.js";
import { config } from "../src/config.js";
import { settKryptering } from "../src/kryptering.js";
import { somSystem } from "../src/db.js";
import { lesUtlop, oppdaterPubliseringsstatus, tittelFra } from "../src/publisering.js";
import { settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";
import { kjorOppgave } from "../src/worker.js";

const NOKKEL = `github_pat_${"A".repeat(40)}`;
const RULL_UT = ["Set up job", "Riktig miljø", "Run actions/checkout@v4", "Bygg og last opp bildene", "Databasemigreringer", "Rull ut worker og API", "Røyktest", "Firebase Hosting", "Complete job"];
const TERRAFORM = ["Set up job", "Riktig miljø", "Bryterne", "Plan", "Apply", "Complete job"];

type Jobb = { name: string; status: string; conclusion: string | null; completed_at: string | null; html_url: string; steps: { name: string; status: string; conclusion: string | null }[] };
type Kjoring = {
  id: number;
  run_number: number;
  arbeidsflyt: "deploy.yml" | "infra.yml";
  head_branch: string;
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  head_commit: { message: string; timestamp: string };
  jobs: Jobb[];
};

// Ferdig jobb; feiler: steget som feilet (de etter hoppes over).
const ferdig = (name: string, steg: string[] = [], feiler?: string): Jobb => {
  const i = feiler ? steg.indexOf(feiler) : -1;
  return {
    name,
    status: "completed",
    conclusion: feiler ? "failure" : "success",
    completed_at: "2026-12-20T10:00:00Z",
    html_url: `https://github.com/HI4Solutions/Faktura/jobb/${encodeURIComponent(name)}`,
    steps: steg.map((s, n) => ({ name: s, status: "completed", conclusion: i < 0 || n < i ? "success" : n === i ? "failure" : "skipped" })),
  };
};
const venter = (name: string, status: "waiting" | "pending"): Jobb => ({ name, status, conclusion: null, completed_at: null, html_url: "https://github.com/x", steps: [] });

function kjoring(arbeidsflyt: Kjoring["arbeidsflyt"], nr: number, sha: string, melding: string, status: string, conclusion: string | null, jobs: Jobb[], gren = "main", event = "push"): Kjoring {
  return {
    id: (arbeidsflyt === "deploy.yml" ? 1000 : 2000) + nr,
    run_number: nr,
    arbeidsflyt,
    head_branch: gren,
    head_sha: sha,
    event,
    status,
    conclusion,
    created_at: `2026-12-${10 + nr}T10:00:00Z`,
    updated_at: `2026-12-${10 + nr}T11:00:00Z`,
    html_url: `https://github.com/HI4Solutions/Faktura/actions/runs/${nr}`,
    head_commit: { message: melding, timestamp: `2026-12-${10 + nr}T09:00:00Z` },
    jobs,
  };
}

// Etterligningen av GitHub: kjøringene i Utrulling og Infrastruktur, med jobbene, og det som er
// godkjent og avvist. En godkjent jobb blir ferdig med en gang; den som stod i kø bak, venter da på
// godkjenning.
function lagGithub() {
  const t = "til-test / rull-ut";
  const p = "til-produksjon / rull-ut";
  const kjoringer: Kjoring[] = [
    kjoring("deploy.yml", 10, "a0", "Forrige versjon", "completed", "success", [ferdig("test"), ferdig(t, RULL_UT), ferdig(p, RULL_UT)]),
    kjoring("deploy.yml", 11, "a1", "Rett skrivefeil", "waiting", null, [ferdig("test"), ferdig(t, RULL_UT), venter(p, "waiting")]),
    kjoring("deploy.yml", 12, "b1", "Arbeid på knappen", "completed", "cancelled", [ferdig("test"), ferdig(t, RULL_UT), { ...venter(p, "pending"), status: "completed", conclusion: "cancelled" }], "pr-gren", "workflow_dispatch"),
    kjoring("deploy.yml", 13, "a2", "Merge pull request #3 from HI4Solutions/pr-gren\n\nNy knapp", "pending", null, [ferdig("test"), ferdig(t, RULL_UT), venter(p, "pending")]),
    kjoring("deploy.yml", 14, "a3", "Enda nyere", "in_progress", null, [{ ...venter("test", "pending"), status: "in_progress" }]),
    kjoring("infra.yml", 5, "a0", "Forrige versjon", "completed", "success", [ferdig("test / terraform", TERRAFORM), ferdig("produksjon / terraform", TERRAFORM)]),
    kjoring("infra.yml", 6, "b1", "Plan for pull requesten", "waiting", null, [ferdig("test / terraform", TERRAFORM), venter("produksjon / terraform", "waiting")], "pr-gren", "pull_request"),
    kjoring("infra.yml", 7, "a2", "Merge pull request #3 from HI4Solutions/pr-gren\n\nNy knapp", "pending", null, [ferdig("test / terraform", TERRAFORM), venter("produksjon / terraform", "pending")]),
  ];
  const commits = [
    // Uten tittel i meldingen: den hentes fra pull requesten.
    { sha: "a2", commit: { message: "Merge pull request #3 from HI4Solutions/pr-gren" }, parents: [{ sha: "a1" }, { sha: "b1" }] },
    { sha: "b1", commit: { message: "Arbeid på knappen" }, parents: [{ sha: "a1" }] },
    { sha: "a1", commit: { message: "Rett skrivefeil" }, parents: [{ sha: "a0" }] },
    { sha: "a0", commit: { message: "Forrige versjon" }, parents: [{ sha: "z9" }] },
  ];
  const prodJobb = (k: Kjoring) => k.jobs.find((j) => j.name.startsWith(k.arbeidsflyt === "deploy.yml" ? "til-produksjon" : "produksjon /"));
  const svar = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "github-authentication-token-expiration": "2027-12-25 21:00:00 UTC" } });

  const g = {
    kjoringer,
    avgjorelser: [] as string[],
    kommentarer: [] as string[],
    kanGodkjenne: true,
    infraFeiler: false,
    kanSkrive: true,
    infraTreg: false, // Terraform blir ikke ferdig med en gang
    alleredeGodkjent: false, // appen godkjennes i GitHub i det samme (svaret er 422)
    fetch: vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.origin !== "https://api.github.com") throw new Error(`Uventet forespørsel: ${url}`);
      if ((init?.headers as Record<string, string>)?.authorization !== `Bearer ${NOKKEL}`) return svar(401, { message: "Bad credentials" });
      const sti = u.pathname.replace("/repos/HI4Solutions/Faktura", "/R");
      const metode = init?.method ?? "GET";
      if (sti === "/user") return svar(200, { login: "testkonto" });
      if (sti === "/R") return svar(200, { full_name: "HI4Solutions/Faktura" });
      if (sti === "/R/deployments") return svar(200, []);
      if (sti === "/R/pulls/3") return svar(200, { number: 3, title: "Publiseringsknappen" });
      if (sti === "/R/commits") return svar(200, u.searchParams.get("sha") === "a2" ? commits : commits.slice(-1));
      const runs = sti.match(/^\/R\/actions\/workflows\/(deploy\.yml|infra\.yml)\/runs$/);
      if (runs) {
        const filter = u.searchParams.get("status");
        const liste = kjoringer
          .filter((k) => k.arbeidsflyt === runs[1] && (!filter || (filter === "success" ? k.conclusion === "success" : k.status === filter)))
          .sort((a, b) => b.run_number - a.run_number)
          .slice(0, Number(u.searchParams.get("per_page") ?? 30))
          .map(({ jobs: _j, arbeidsflyt: _a, ...k }) => k);
        return svar(200, { workflow_runs: liste });
      }
      const m = sti.match(/^\/R\/actions\/runs\/(\d+)\/(jobs|pending_deployments)$/);
      const k = m && kjoringer.find((x) => x.id === Number(m[1]));
      if (!m || !k) return svar(404, { message: "Not Found" });
      if (m[2] === "jobs") return svar(200, { jobs: k.jobs });
      const pj = prodJobb(k)!;
      if (metode === "GET")
        return svar(200, pj.status === "waiting" ? [{ environment: { id: 77, name: "produksjon" }, current_user_can_approve: g.kanGodkjenne, reviewers: [{ type: "User", reviewer: { login: "HI4Solutions" } }] }] : []);
      if (!g.kanSkrive) return svar(403, { message: "Resource not accessible by personal access token" });
      if (pj.status !== "waiting") return svar(422, { message: "No pending deployments" });
      const kropp = JSON.parse(init!.body as string) as { environment_ids: number[]; state: string; comment: string };
      if (g.alleredeGodkjent && k.arbeidsflyt === "deploy.yml" && kropp.state === "approved") {
        Object.assign(pj, { status: "in_progress", steps: [] });
        Object.assign(k, { status: "in_progress" });
        return svar(422, { message: "No pending deployments" });
      }
      expect(kropp.environment_ids).toEqual([77]);
      g.avgjorelser.push(`${k.arbeidsflyt} #${k.run_number} ${kropp.state}`);
      g.kommentarer.push(kropp.comment);
      if (kropp.state === "rejected") {
        Object.assign(pj, { status: "completed", conclusion: "failure", steps: [] });
        Object.assign(k, { status: "completed", conclusion: "failure" });
      } else if (k.arbeidsflyt === "infra.yml" && g.infraTreg) {
        Object.assign(pj, { status: "in_progress", steps: [] });
        Object.assign(k, { status: "in_progress" });
      } else {
        const feiler = k.arbeidsflyt === "infra.yml" && g.infraFeiler;
        Object.assign(pj, ferdig(pj.name, k.arbeidsflyt === "infra.yml" ? TERRAFORM : RULL_UT, feiler ? "Apply" : undefined));
        Object.assign(k, { status: "completed", conclusion: feiler ? "failure" : "success" });
      }
      for (const a of kjoringer) {
        const ap = prodJobb(a);
        if (a.arbeidsflyt === k.arbeidsflyt && ap?.status === "pending") Object.assign(ap, { status: "waiting" }) && Object.assign(a, { status: "waiting" });
      }
      return svar(200, []);
    }),
  };
  return g;
}

describe("tekstene fra GitHub", () => {
  it("utløpet for nøkkelen", () => {
    expect(lesUtlop("2027-12-25 21:00:00 UTC")).toBe("2027-12-25T21:00:00.000Z");
    expect(lesUtlop("2027-12-25 13:00:00 -0800")).toBe("2027-12-25T21:00:00.000Z");
    expect(lesUtlop("2027-12-25 22:00:00 +01:00")).toBe("2027-12-25T21:00:00.000Z");
    expect(lesUtlop(null)).toBeNull();
    expect(lesUtlop("i morgen")).toBeNull();
  });

  it("tittelen på endringene", () => {
    expect(tittelFra("Merge pull request #12 from HI4Solutions/gren\n\nSkjul Regnskap i produksjon\n\nMer tekst")).toEqual({ tittel: "Skjul Regnskap i produksjon", pr: 12 });
    expect(tittelFra("Merge pull request #12 from HI4Solutions/gren")).toEqual({ tittel: "Merge pull request #12 from HI4Solutions/gren", pr: 12 });
    expect(tittelFra("Ny knapp (#13)\n\nDetaljer")).toEqual({ tittel: "Ny knapp", pr: 13 });
    expect(tittelFra("Rett skrivefeil\n\nCo-Authored-By: noen")).toEqual({ tittel: "Rett skrivefeil", pr: null });
  });
});

describe.skipIf(!process.env.DATABASE_URL)("publisering til produksjon", () => {
  const app = lagApi();
  const admin = "Bearer test:uid-pub-admin:pub-admin@server.test:mfa";
  const vanlig = "Bearer test:uid-pub-vanlig:pub-vanlig@server.test:mfa";
  let gh: ReturnType<typeof lagGithub>;

  const kall = async (m: string, sti: string, hvem: string, k?: unknown) => {
    const r = await app.request(sti, {
      method: m,
      headers: { authorization: hvem, "content-type": "application/json" },
      body: k === undefined ? undefined : JSON.stringify(k),
    });
    return { status: r.status, data: (await r.json().catch(() => null)) as any };
  };
  // Nøkkelen legges inn på nytt: da hentes statusen fra GitHub ved neste visning.
  const leggInnNokkel = async () => expect((await kall("PUT", "/api/admin/publisering/nokkel", admin, { nokkel: NOKKEL })).status).toBe(200);
  const vis = async () => (await kall("GET", "/api/admin/publisering", admin)).data;

  beforeAll(() => {
    if (!config.adminEposter.includes("pub-admin@server.test")) config.adminEposter.push("pub-admin@server.test");
    settKryptering(
      async (t) => Buffer.from(`kryptert:${t}`),
      async (b) => b.toString().replace(/^kryptert:/, ""),
    );
    settLokalOppgavekjorer(kjorOppgave);
  });
  beforeEach(() => {
    gh = lagGithub();
    vi.stubGlobal("fetch", gh.fetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("plattformadministratoren legger inn nøkkelen; den sjekkes hos GitHub og vises aldri igjen", async () => {
    await kall("DELETE", "/api/admin/publisering/nokkel", admin);
    expect((await kall("GET", "/api/admin/publisering", vanlig)).status).toBe(403);
    const tom = await vis();
    expect(tom).toMatchObject({ nokkel: null, status: null, repo: "HI4Solutions/Faktura", oppdateres: false });
    // Lenken lager nøkkelen med tilgangene fylt ut.
    const lenke = new URL(tom.lenke);
    expect(lenke.origin + lenke.pathname).toBe("https://github.com/settings/personal-access-tokens/new");
    expect(Object.fromEntries(lenke.searchParams)).toMatchObject({ target_name: "HI4Solutions", expires_in: "366", actions: "read", contents: "read", deployments: "write" });

    // En klassisk nøkkel, en GitHub ikke godtar, og en som ikke er plattformadministrator.
    expect((await kall("PUT", "/api/admin/publisering/nokkel", admin, { nokkel: `ghp_${"x".repeat(36)}` })).data.error).toContain("«fine-grained»");
    expect((await kall("PUT", "/api/admin/publisering/nokkel", admin, { nokkel: `github_pat_${"B".repeat(40)}` })).data.error).toContain("GitHub godtar ikke nøkkelen");
    expect((await kall("PUT", "/api/admin/publisering/nokkel", vanlig, { nokkel: NOKKEL })).status).toBe(403);
    expect((await kall("POST", "/api/admin/publisering", admin, { utrulling: 1013, infrastruktur: null })).data.error).toBe("Legg inn GitHub-nøkkelen først");

    const lagret = await kall("PUT", "/api/admin/publisering/nokkel", admin, { nokkel: NOKKEL });
    expect(lagret.data).toEqual({ ok: true, github_bruker: "testkonto", utloper: "2027-12-25T21:00:00.000Z" });
    const d = await vis();
    expect(d.nokkel.github_bruker).toBe("testkonto");
    expect(Date.parse(d.nokkel.utloper)).toBe(Date.parse("2027-12-25T21:00:00Z"));
    expect(JSON.stringify(d)).not.toContain(NOKKEL);
    // Statusen hentes av workeren (her med en gang, i stedet for via Cloud Tasks).
    expect(d.oppdateres).toBe(true);
    expect(d.status.produksjon.sha).toBe("a0");
    // Ikke igjen med en gang.
    expect((await vis()).oppdateres).toBe(false);
  });

  it("viser hva som er i produksjon og på testflaten, hva som kan publiseres, og hva som avvises", async () => {
    await leggInnNokkel();
    const s = (await vis()).status;
    expect(s.produksjon).toMatchObject({ nr: 10, sha: "a0", gren: "main", tittel: "Forrige versjon" });
    expect(s.testflaten).toMatchObject({ nr: 13, sha: "a2", tittel: "Ny knapp", pr: 3, tid: "2026-12-20T10:00:00Z" });
    expect(s.klar).toMatchObject({ nr: 13, kjoring: 1013, status: "i_ko", steg: [] });
    expect(s.infrastruktur).toMatchObject({ nr: 7, kjoring: 2007, status: "i_ko" });
    expect(s.paa_vei).toMatchObject({ nr: 14, sha: "a3" });
    // Den eldre utrullingen og planen for pull requesten (som ellers holder køen).
    expect(s.avvises.map((a: any) => `${a.arbeidsflyt} #${a.nr} ${a.gren}`)).toEqual(["Utrulling #11 main", "Infrastruktur #6 pr-gren"]);
    // Hovedlinjen: pull requesten og det som ble lagt rett på main, ikke det som var på grenen.
    expect(s.nytt).toEqual([
      { sha: "a2", tittel: "Publiseringsknappen", pr: 3 },
      { sha: "a1", tittel: "Rett skrivefeil", pr: null },
    ]);
    expect(s.nytt_flere).toBe(false);
    expect(s).toMatchObject({ kan_godkjenne: true, godkjennere: ["HI4Solutions"], feil: [] });
  });

  it("publiserer: de eldre avvises, infrastrukturen godkjennes først og appen når den er ferdig", async () => {
    await leggInnNokkel();
    const s = (await vis()).status;
    expect((await kall("POST", "/api/admin/publisering", vanlig, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring })).status).toBe(403);
    const r = await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
    expect(r.status).toBe(200);
    expect(gh.avgjorelser).toEqual(["deploy.yml #11 rejected", "infra.yml #6 rejected", "infra.yml #7 approved", "deploy.yml #13 approved"]);
    // Repoet er offentlig: ingen navn i kommentarene.
    expect([...new Set(gh.kommentarer)]).toEqual(["Avvist fra Admin Konsoll: en nyere versjon publiseres.", "Publisert fra Admin Konsoll (Plattform → Drift)."]);

    const d = await vis();
    expect(d.handling).toMatchObject({
      status: "godkjent",
      bruker_id: expect.any(String),
      utrulling: { kjoring: 1013, nr: 13, sha: "a2", tittel: "Ny knapp", godkjent: true },
      infrastruktur: { kjoring: 2007, nr: 7, godkjent: true },
      melding: null,
    });
    // Statusen etterpå: produksjon har det som var på testflaten.
    expect(d.status).toMatchObject({ produksjon: { nr: 13, sha: "a2" }, klar: null, infrastruktur: null, avvises: [] });
  });

  it("bare appen: planen for pull requesten (Terraform) røres ikke", async () => {
    const i7 = gh.kjoringer.find((k) => k.arbeidsflyt === "infra.yml" && k.run_number === 7)!;
    Object.assign(i7, { status: "completed", conclusion: "success" });
    Object.assign(i7.jobs[1]!, ferdig("produksjon / terraform", TERRAFORM));
    await leggInnNokkel();
    const s = (await vis()).status;
    expect(s.infrastruktur).toBeNull();
    expect(s.avvises.map((a: any) => `${a.arbeidsflyt} #${a.nr}`)).toEqual(["Utrulling #11", "Infrastruktur #6"]);
    await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: null });
    expect(gh.avgjorelser).toEqual(["deploy.yml #11 rejected", "deploy.yml #13 approved"]);
    expect((await vis()).handling).toMatchObject({ status: "godkjent", infrastruktur: null });
  });

  it("noe annet venter enn det som ble vist: ingenting avvises eller godkjennes", async () => {
    await leggInnNokkel();
    await vis();
    expect((await kall("POST", "/api/admin/publisering", admin, { utrulling: 1011, infrastruktur: 2007 })).status).toBe(200);
    const d = await vis();
    expect(d.handling.status).toBe("feilet");
    expect(d.handling.melding).toContain("er endret siden siden ble lastet");
    expect(gh.avgjorelser).toEqual([]);
    expect((await kall("POST", "/api/admin/publisering", admin, { utrulling: null, infrastruktur: null })).data.error).toBe("Ingenting å publisere");
  });

  it("nøkkelen tilhører en konto som ikke kan godkjenne produksjon: ingenting avvises", async () => {
    await leggInnNokkel();
    gh.kanGodkjenne = false;
    const s = (await vis()).status;
    expect(s.kan_godkjenne).toBe(false);
    await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
    const d = await vis();
    expect(d.handling).toMatchObject({ status: "feilet" });
    expect(d.handling.melding).toContain("ikke kan godkjenne produksjon (det kan HI4Solutions)");
    expect(gh.avgjorelser).toEqual([]);
  });

  it("nøkkelen mangler skrivetilgangen til Deployments", async () => {
    await leggInnNokkel();
    gh.kanSkrive = false;
    const s = (await vis()).status;
    await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
    expect((await vis()).handling.melding).toContain("mangler tilgangen «Deployments: Read and write»");
  });

  it("infrastrukturen feiler i produksjon: appen publiseres ikke, men kan publiseres alene etterpå", async () => {
    await leggInnNokkel();
    gh.infraFeiler = true;
    const s = (await vis()).status;
    await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
    const d = await vis();
    expect(d.handling.status).toBe("feilet");
    expect(d.handling.melding).toContain("Infrastrukturen (Terraform) feilet i produksjon");
    expect(gh.avgjorelser).toEqual(["deploy.yml #11 rejected", "infra.yml #6 rejected", "infra.yml #7 approved"]);

    await oppdaterPubliseringsstatus();
    const etter = (await vis()).status;
    expect(etter.infrastruktur).toBeNull();
    expect(etter.klar).toMatchObject({ nr: 13, status: "venter" });
    expect(etter.feil).toMatchObject([{ arbeidsflyt: "Infrastruktur", hvor: "produksjon", nr: 7, steg: "Apply" }]);
    await kall("POST", "/api/admin/publisering", admin, { utrulling: etter.klar.kjoring, infrastruktur: null });
    expect(gh.avgjorelser.at(-1)).toBe("deploy.yml #13 approved");
    expect((await vis()).handling.status).toBe("godkjent");
  });

  it("appen godkjennes i GitHub i det samme: ingen feil", async () => {
    await leggInnNokkel();
    gh.alleredeGodkjent = true;
    const s = (await vis()).status;
    await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
    expect((await vis()).handling).toMatchObject({ status: "godkjent", utrulling: { godkjent: true }, melding: null });
  });

  it("neste steg kom ikke i kø: statusoppdateringen fortsetter publiseringen etter to minutter", async () => {
    await leggInnNokkel();
    gh.infraTreg = true;
    // Oppgavene for neste steg blir borte (Cloud Tasks svarte ikke).
    const borte: Oppgave[] = [];
    settLokalOppgavekjorer(async (o) => (o.type === "publisering-fortsett" ? void borte.push(o) : kjorOppgave(o)));
    try {
      const s = (await vis()).status;
      await kall("POST", "/api/admin/publisering", admin, { utrulling: s.klar.kjoring, infrastruktur: s.infrastruktur.kjoring });
      const d = await vis();
      expect(d.handling).toMatchObject({ status: "pagar", infrastruktur: { godkjent: true }, utrulling: { godkjent: false }, forsok: 1 });
      expect(d.handling.melding).toContain("Appen publiseres når den er ferdig");
      expect(borte).toHaveLength(1);

      // Terraform blir ferdig, men ingen ser etter: ikke før det har gått to minutter.
      const i7 = gh.kjoringer.find((k) => k.arbeidsflyt === "infra.yml" && k.run_number === 7)!;
      Object.assign(i7.jobs[1]!, ferdig("produksjon / terraform", TERRAFORM));
      Object.assign(i7, { status: "completed", conclusion: "success" });
      await oppdaterPubliseringsstatus();
      expect(gh.avgjorelser.at(-1)).toBe("infra.yml #7 approved");
      await somSystem((db) => db.query("select faktura.endre_publisering($1, $2)", [d.handling.id, JSON.stringify({ sist: new Date(Date.now() - 3 * 60_000).toISOString() })]));
      await oppdaterPubliseringsstatus();
      expect(gh.avgjorelser.at(-1)).toBe("deploy.yml #13 approved");
      expect((await vis()).handling).toMatchObject({ status: "godkjent", utrulling: { godkjent: true } });
    } finally {
      settLokalOppgavekjorer(kjorOppgave);
    }
  });

  it("viser fremdriften mens appen publiseres, og det som feilet", async () => {
    await leggInnNokkel();
    const u13 = gh.kjoringer.find((k) => k.run_number === 13 && k.arbeidsflyt === "deploy.yml")!;
    Object.assign(u13, { status: "in_progress" });
    Object.assign(u13.jobs[2]!, {
      status: "in_progress",
      steps: RULL_UT.map((navn, n) => ({ name: navn, status: n < 3 ? "completed" : n === 3 ? "in_progress" : "queued", conclusion: n < 3 ? "success" : null })),
    });
    gh.kjoringer.push(kjoring("deploy.yml", 15, "a4", "Ødelagt test", "completed", "failure", [ferdig("test", ["Set up job", "Database- og servertester"], "Database- og servertester")]));
    const s = (await vis()).status;
    expect(s.klar).toMatchObject({ nr: 13, status: "publiserer" });
    expect(s.klar.steg).toEqual([
      { navn: "Riktig miljø", status: "ferdig" },
      { navn: "Bygg og last opp bildene", status: "kjorer" },
      { navn: "Databasemigreringer", status: "venter" },
      { navn: "Rull ut worker og API", status: "venter" },
      { navn: "Røyktest", status: "venter" },
      { navn: "Firebase Hosting", status: "venter" },
    ]);
    expect(s.feil).toMatchObject([{ arbeidsflyt: "Utrulling", hvor: "testene", nr: 15, steg: "Database- og servertester" }]);
  });

  it("nøkkelen fjernes, og statusen med den", async () => {
    await leggInnNokkel();
    await vis();
    expect((await kall("DELETE", "/api/admin/publisering/nokkel", vanlig)).status).toBe(403);
    expect((await kall("DELETE", "/api/admin/publisering/nokkel", admin)).status).toBe(200);
    expect(await vis()).toMatchObject({ nokkel: null, status: null, oppdateres: false });
  });
});
