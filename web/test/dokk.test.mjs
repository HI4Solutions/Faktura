// Docken for iPhone Duo i Chromium (Playwright): skriptet i index.html, CSS-en og hovedmenyen
// (hovedmeny.tsx) på testsiden dokk.tsx. Den ytre skjermen er 466 × 678 med kolonnen til høyre:
// det trygge området slutter 84 px fra høyre (CDP Emulation.setSafeAreaInsetsOverride), og appen
// er åpnet fra hjemskjermen (navigator.standalone). Kjør: npm test (første gang også
// npx playwright install chromium).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const WEB = new URL("..", import.meta.url);
let server;
let nettleser;
let adresse;

// /dokk.html: index.html med testsiden i stedet for appen (main.tsx).
const testside = () => ({
  name: "dokk-testside",
  configureServer(s) {
    s.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith("/dokk.html")) return next();
      try {
        const kilde = await readFile(new URL("index.html", WEB), "utf8");
        const html = kilde.replace('src="/src/main.tsx"', 'src="/test/dokk.tsx"');
        if (html === kilde) throw new Error("Fant ikke /src/main.tsx i index.html");
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(await s.transformIndexHtml(req.url, html));
      } catch (e) {
        next(e);
      }
    });
  },
});

before(async () => {
  server = await createServer({
    root: fileURLToPath(WEB),
    logLevel: "error",
    plugins: [testside()],
    server: { host: "127.0.0.1", port: 0, hmr: false },
    optimizeDeps: { entries: ["index.html", "test/dokk.tsx"] },
  });
  await server.listen();
  adresse = server.resolvedUrls.local[0];
  nettleser = await chromium.launch();
});

after(async () => {
  await nettleser?.close();
  await server?.close();
});

const YTRE = { bredde: 466, hoyde: 678, innfelt: { right: 84, bottom: 20 } };

// Et vindu med størrelsen, det trygge området og om appen er åpnet fra hjemskjermen.
async function apne({ bredde, hoyde, innfelt = {}, installert = true, sok = "" }) {
  const kontekst = await nettleser.newContext({ viewport: { width: bredde, height: hoyde }, isMobile: true, hasTouch: true });
  if (installert) {
    await kontekst.addInitScript(() => Object.defineProperty(Navigator.prototype, "standalone", { get: () => true, configurable: true }));
  }
  const side = await kontekst.newPage();
  const cdp = await kontekst.newCDPSession(side);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: innfelt });
  await side.goto(`${adresse}dokk.html${sok}`);
  await side.locator(".side-dock li").first().waitFor({ state: "attached" });
  return { side, lukk: () => kontekst.close() };
}

const harDokk = (side) => side.evaluate(() => document.documentElement.hasAttribute("data-dock"));
const boks = async (lokator) => {
  const b = await lokator.boundingBox();
  return b && { x: Math.round(b.x), y: Math.round(b.y), bredde: Math.round(b.width), hoyde: Math.round(b.height), hoyre: Math.round(b.x + b.width) };
};
const stil = (lokator, egenskap) => lokator.evaluate((el, e) => getComputedStyle(el).getPropertyValue(e), egenskap);
// En farge fra CSS-variablene, slik nettleseren regner den ut (rgb).
const farge = (side, variabel) =>
  side.evaluate((v) => {
    const el = document.createElement("div");
    el.style.background = `var(${v})`;
    document.body.append(el);
    const f = getComputedStyle(el).backgroundColor;
    el.remove();
    return f;
  }, variabel);

test("skriptet står rett etter viewport-taggen i <head>", async () => {
  const kilde = await readFile(new URL("index.html", WEB), "utf8");
  const hode = kilde.slice(0, kilde.indexOf("</head>"));
  const viewport = hode.indexOf('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />');
  assert.ok(viewport >= 0, "viewport med viewport-fit=cover");
  const etter = hode.slice(viewport).replace(/^<meta[^>]*>\s*(<!--[\s\S]*?-->\s*)?/, "");
  assert.match(etter, /^<script>\(function\(\)\{var w=window[\s\S]*?data-dock[\s\S]*?addEventListener\("resize",u\)\}\)\(\)<\/script>/);
});

test("den ytre skjermen, åpnet fra hjemskjermen: docken i kolonnen til høyre", async () => {
  const { side, lukk } = await apne(YTRE);
  try {
    assert.equal(await harDokk(side), true);
    const dokk = side.locator(".side-dock");
    assert.equal(await dokk.isVisible(), true);
    assert.equal(await side.locator(".bunnmeny").isVisible(), false);
    // Kolonnen: 84 px helt til høyre i hele høyden, i fargen bak statuslinjen.
    assert.deepEqual(await boks(dokk), { x: 382, y: 0, bredde: 84, hoyde: 678, hoyre: 466 });
    assert.equal(await stil(dokk, "background-color"), await farge(side, "--meny-bg"));
    // Siden og det som står fast, holder seg til venstre for docken.
    assert.equal(await stil(side.locator("body"), "padding-right"), "84px");
    for (const [hva, hoyre] of [
      [".mobiltopp", 382],
      [".mobiltopp .topp-knapper", 368],
      ["main.innhold", 382],
      [".bannere", 382],
      [".assistent-knapp", 368],
    ]) {
      const b = await boks(side.locator(hva));
      assert.ok(b && b.hoyre <= hoyre, `${hva} slutter ${b?.hoyre}, ikke over ${hoyre}`);
    }
    // Bare ikonene, 48 × 48, med navnet som skjult tekst og title.
    const faner = dokk.locator(".dock-item");
    assert.deepEqual(
      await faner.evaluateAll((alle) => alle.map((a) => [a.title, a.querySelector(".sr-only")?.textContent])),
      [
        ["Oversikt", "Oversikt"],
        ["Fakturaer", "Fakturaer"],
        ["Ny faktura", "Ny faktura"],
        ["Kunder", "Kunder"],
        ["Meny", "Meny (3 nye beskjeder)"],
      ],
    );
    for (const b of await Promise.all((await faner.all()).map(boks))) assert.deepEqual([b.bredde, b.hoyde], [48, 48]);
    // Fanen man er på: markert for skjermlesere og fylt med aksentfargen.
    const aktiv = dokk.getByRole("link", { name: "Fakturaer" });
    assert.equal(await aktiv.getAttribute("aria-current"), "page");
    assert.equal(await dokk.locator(".dock-item.aktiv").count(), 1);
    assert.equal(await stil(aktiv, "background-color"), await farge(side, "--aksent"));
    // «Meny» åpner menyarket, og det står også til venstre for docken.
    await dokk.getByRole("button", { name: "Meny (3 nye beskjeder)" }).click();
    const ark = side.locator("dialog#mobilmeny");
    await ark.waitFor({ state: "visible" });
    const a = await boks(ark);
    assert.ok(a.x >= 0 && a.hoyre <= 382, `arket ${a.x}–${a.hoyre}`);
  } finally {
    await lukk();
  }
});

// Ellers står bunnmenyen som før.
for (const [navn, vindu] of [
  ["den ytre skjermen i Safari (ikke åpnet fra hjemskjermen)", { bredde: 382, hoyde: 618, innfelt: { bottom: 20 }, installert: false }],
  ["den ytre skjermen liggende", { bredde: 678, hoyde: 466, innfelt: { right: 84, bottom: 20 } }],
  ["den indre skjermen", { bredde: 669, hoyde: 902, innfelt: { top: 24, bottom: 20 } }],
  ["iPhone 17 Pro", { bredde: 402, hoyde: 812, innfelt: { top: 62, bottom: 34 } }],
  ["to vinduer side om side", { bredde: 385, hoyde: 609, innfelt: { bottom: 20 } }],
]) {
  test(`${navn}: bunnmenyen, ikke docken`, async () => {
    const { side, lukk } = await apne(vindu);
    try {
      assert.equal(await harDokk(side), false);
      assert.equal(await side.locator(".side-dock").isVisible(), false);
      assert.equal(await side.locator(".bunnmeny").isVisible(), true);
      assert.equal(await stil(side.locator("body"), "padding-right"), "0px");
    } finally {
      await lukk();
    }
  });
}

test("snus telefonen, byttes det med en gang (resize)", async () => {
  const { side, lukk } = await apne(YTRE);
  try {
    await side.setViewportSize({ width: 678, height: 466 });
    await side.waitForFunction(() => !document.documentElement.hasAttribute("data-dock"));
    assert.equal(await side.locator(".bunnmeny").isVisible(), true);
    assert.equal(await side.locator(".side-dock").isVisible(), false);
    await side.setViewportSize({ width: 466, height: 678 });
    await side.waitForFunction(() => document.documentElement.hasAttribute("data-dock"));
    assert.equal(await side.locator(".side-dock").isVisible(), true);
    assert.equal(await side.locator(".bunnmeny").isVisible(), false);
  } finally {
    await lukk();
  }
});

test("mange faner: lista i docken ruller fram den man er på, og siden står stille", async () => {
  const { side, lukk } = await apne({ ...YTRE, sok: "?mange" });
  try {
    const liste = side.locator(".side-dock ul");
    const [rullet, plass, hoyde] = await liste.evaluate((l) => [l.scrollTop, l.clientHeight, l.scrollHeight]);
    assert.ok(hoyde > plass, "lista er lengre enn plassen");
    assert.ok(rullet > 0, "lista er rullet");
    const l = await boks(liste);
    const f = await boks(side.locator(".side-dock .dock-item.aktiv"));
    assert.ok(f.y >= l.y && f.y + f.hoyde <= l.y + l.hoyde, `fanen ${f.y}–${f.y + f.hoyde} er inne i lista ${l.y}–${l.y + l.hoyde}`);
    assert.equal(await side.evaluate(() => window.scrollY), 0);
  } finally {
    await lukk();
  }
});

test("docken skrives ikke ut", async () => {
  const { side, lukk } = await apne(YTRE);
  try {
    await side.emulateMedia({ media: "print" });
    assert.equal(await side.locator(".side-dock").isVisible(), false);
  } finally {
    await lukk();
  }
});
