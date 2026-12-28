# Domenet: adminkonsoll.no

Admin Konsoll (tidligere HI4 Faktura) ligger på `adminkonsoll.no`. Det gamle domenet
`faktura.hi4.no` er fjernet fra løsningen og kan brukes til noe annet.

Nettstedet (landingssiden og de juridiske sidene i `landingsside/`) ligger på `adminkonsoll.no`, med
appen under `adminkonsoll.no/app`, og appen har sitt eget domene, `app.adminkonsoll.no`. Flyttingen
skjedde i to steg, se [Nettstedet og appen](#nettstedet-og-appen).

## Slik henger det sammen

Domenene står i Terraform (`infra/terraform/variables.tf`):

| Variabel | Hva | I Cloud Run | Nå |
|---|---|---|---|
| `app_domain` | Hoveddomenet. Lenkene i e-post og varsler peker hit, og Altinn-forespørslene (som lages i bakgrunnen) sender brukeren hit. | `APP_URL` | `app.adminkonsoll.no` (steg 1: `adminkonsoll.no`) |
| `app_domains` | Andre domener den samme appen svarer på fullt ut (brukes under en flytting). | `ANDRE_APP_URLER` | – (steg 1: `app.adminkonsoll.no`) |
| `nettsted_domene` | Nettstedet (`landingsside/`), med appen under `/app` ved siden av (steg 2). Passkeys hører til dette domenet når appen ligger på et underdomene av det. | `NETTSTED_URL` | `adminkonsoll.no` |
| `gamle_domener` | Domener appen er flyttet fra. De virker fortsatt, men appen viser «Admin Konsoll har ny adresse». | `GAMLE_APP_URLER` | – |
| `domene_omdirigeringer` | Domener som bare sender videre (301, samme sti). | – | `www.adminkonsoll.no` → `adminkonsoll.no` |

Firebase Hosting har to sider i prosjektet: standardsiden (`hi4-faktura-prod`) med nettstedet og
appens egen side (`hi4-faktura-prod-app`). `nettsted_domene` ligger på standardsiden og appens domener
på appens side (`infra/terraform/auth_hosting.tf`); et domene flyttes aldri mellom sidene. Alle
domenene, også nettstedets (der appen ligger under `/app`), er autoriserte domener i Identity Platform
og godkjente henvisere for nøkkelen til Google Picker. Output `dns_for_domener` i loggen fra Infrastruktur-jobben viser DNS-oppføringene Firebase
vil ha, `domenestatus` om domenet peker riktig (`HOST_ACTIVE`), er bekreftet (`OWNERSHIP_ACTIVE`) og
har sertifikat (`CERT_ACTIVE`), og `hosting_sider` hvilken side hvert domene ligger på.

## DNS for adminkonsoll.no

| Navn | Type | Verdi |
|---|---|---|
| `@` | A | `199.36.158.100` |
| `@` | TXT | `hosting-site=hi4-faktura-prod` |
| `www` | CNAME | `hi4-faktura-prod.web.app` |
| `app` | CNAME | `hi4-faktura-prod-app.web.app` (sjekk mot `dns_for_domener`) |
| `@` | MX | `10 receive-euw1.forge.rmta.net` (mottaket i Resend) |

Leverandørens egne A-oppføringer (standardsiden) er slått av. MX-oppføringen peker til mottaket i
Resend, så e-post til domenet kommer inn i appen under Plattform → Innboks (se under). Den skal
ikke være `0 .`.

### E-post fra domenet (SPF, DKIM og DMARC)

E-posten fra appen sendes fra `post@adminkonsoll.no` gjennom Resend. Oppføringene Resend viser
under Domains → `adminkonsoll.no` (DKIM-nøkkelen `resend._domainkey`, og MX og SPF for
underdomenet til returadressen, `rsend`) skal stå; det er dem som gjør domenet verifisert. I
tillegg skal domenet ha en DMARC-oppføring, så mottakerne (Gmail, Outlook og andre) vet hvordan
e-post fra domenet skal kontrolleres. Gmail og Yahoo krever den av avsendere som sender mye, og
Outlook og Hotmail viser «We can't verify this email came from the sender» og legger e-posten i
søppelposten når den mangler:

| Navn | Type | Verdi |
|---|---|---|
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:post@adminkonsoll.no; adkim=r; aspf=r` |

E-post fra Resend består kontrollen: DKIM-signaturen gjelder `adminkonsoll.no`, og returadressen
(Return-Path) er på `rsend.adminkonsoll.no`, som regnes som samme domene med `aspf=r`. Med `p=none`
stoppes ingenting ennå; mottakerne sender bare daglige rapporter (XML) til adressen i `rua`, som må
kunne ta imot e-post. Plattform → Drift → E-post viser om DKIM-nøkkelen, DMARC-oppføringen og MX
står i DNS for avsenderadressen og reserveadressen (`server/src/epostDns.ts`), hvilken oppføring
som mangler, og hvilke DMARC-oppføringer som står der når det er mer enn én. I Cloud Shell:
`dig +short TXT _dmarc.adminkonsoll.no` og `dig +short MX adminkonsoll.no`.

**Status 01.11.2026:** DMARC-oppføringen mangler. Hodene i en e-post fra `post@adminkonsoll.no`
til Gmail viser `dkim=pass` (adminkonsoll.no, nøkkelen `resend`) og `spf=pass`
(rsend.adminkonsoll.no), men ikke noe DMARC-resultat. Outlook og Hotmail legger derfor e-posten i
søppelposten med «We can't verify this email came from the sender». Legg inn oppføringen over hos
domeneleverandøren; Drift viser ✓ når den er på plass. Den som har fått e-post i søppelposten, kan
trykke «Ikke søppelpost», så lærer Outlook avsenderen.

**Status 08.12.2026:** `_dmarc.adminkonsoll.no` har to DMARC-oppføringer, den over og
`v=DMARC1; p=none;`. Med to er det det samme som ingen (RFC 7489, 6.6.3): en e-post fra
`post@adminkonsoll.no` til Gmail 06.12 har fortsatt bare `dkim=pass` og `spf=pass`, uten
DMARC-resultat. Slett `v=DMARC1; p=none;` hos one.com og behold den med `rua`; da viser Gmail
`dmarc=pass`, og Drift viser ✓ i stedet for «2 oppføringer». I tillegg har `adminkonsoll.no`
MX-oppføringen `0 .` («null MX», RFC 7505): domenet tar ikke imot e-post. Svar til
`post@adminkonsoll.no` og DMARC-rapportene til adressen i `rua` kommer da ikke fram, og en avsender
som ikke kan få svar, ser mindre til å stole på. Slå på e-post for domenet hos one.com (for eksempel
en videresending av `post@adminkonsoll.no` til en innboks som leses), så MX-oppføringen peker til
e-posttjenesten. Drift viser MX-oppføringen for avsenderdomenet ved siden av DKIM og DMARC.

**Status 26.12.2026:** `_dmarc.adminkonsoll.no` har bare oppføringen over, og MX-oppføringen er
`10 receive-euw1.forge.rmta.net`: Resend tar imot e-posten til domenet. En test-e-post til
`post@adminkonsoll.no` kom fram til innboksen i Resend. Med webhooken for `email.received` (under)
kommer den rett inn i appen.

E-postene sendes som hele HTML-dokumenter (språk, tegnsett og emnet som tittel,
`heltDokument` i `server/src/tjenester.ts`), med en ren tekstdel ved siden av; et løst
HTML-utdrag gir dårligere poeng i søppelpostfiltrene.

Når rapportene i et par uker viser at all e-post fra domenet består (Drift foreslår det, se
«DMARC-rapportene» under), skjerpes regelen til `p=quarantine` (e-post som ikke består, havner i
søppelposten) og senere `p=reject` (den avvises).
Det gjelder også e-post som sendes fra en vanlig e-postkonto på domenet: den må ha SPF og DKIM hos
e-postleverandøren, ellers havner den i søppelposten når regelen skjerpes. Reserveadressen
`faktura@hi4.no` hører til domenet `hi4.no` og berøres ikke.

### E-post til domenet (Plattform → Innboks)

E-post til `post@adminkonsoll.no` (og andre adresser på domenet) tas imot av Resend (MX-oppføringen
over) og kommer inn i appen under Plattform → Innboks, som bare plattformadministratorene ser. Det
gjelder også henvendelsene fra kontaktskjemaet (de sendes til `post@adminkonsoll.no`, med
avsenderen som svaradresse) og DMARC-rapportene (adressen i `rua`). Slik går det:

1. Resend sender hendelsen `email.received` til webhooken `https://adminkonsoll.no/api/offentlig/resend`
   (den samme som for e-postsporingen, under). API-et kontrollerer signaturen og lagrer avsenderen,
   mottakerne og emnet (`motta_innboks_epost`); kommer samme hendelse igjen, lagres den ikke to
   ganger.
2. Workeren (oppgaven `innboks-hent`) varsler plattformadministratorene med push, én gang per
   e-post, og henter så innholdet og vedleggene fra Resend (Receiving API). Varselet slås av og på
   under varslene i Min konto («E-post til plattformens innboks»). Svarer ikke Resend, prøver køen
   igjen. En DMARC-rapport varsles ikke slik; den leses først (se «DMARC-rapportene» under).
3. I appen vises teksten som den er, og html-en i en sandkasse uten skript, skjemaer og tilgang
   til appen. Bilder fra nettet vises først når plattformadministratoren ber om det (de kan vise
   avsenderen at e-posten er åpnet). Vedleggene lastes bare ned som filer.
4. Ved siden av hver e-post i lista er det knapper for å arkivere og slette (slett spør først).
   Arkivert e-post er lest og ligger under fanen Arkiv, der knappen flytter den tilbake til
   innboksen; tallet i menyen teller bare uleste e-poster i innboksen. Foran hver e-post er det en
   avkrysning, og over lista «Velg alle» (med Shift velges alle mellom to). For de avkryssede er det
   knapper for å merke dem som lest eller ulest, arkivere dem (i arkivet: flytte dem tilbake til
   innboksen) og slette dem, alle på én gang (`behandle_innboks`). E-post som en annen
   plattformadministrator har slettet i mellomtiden, hoppes over, og appen sier hvor mange som ble
   endret.
5. «Svar» i e-posten åpner et skjema med mottakeren (svaradressen når e-posten har en, ellers
   avsenderen), kopi, emnet («Re: …») og svaret. Svaret sendes gjennom Resend fra Admin Konsoll
   (`EPOST_AVSENDER`, vanligvis `post@adminkonsoll.no`) med `post@adminkonsoll.no` som svaradresse,
   så svar på svaret kommer hit igjen. E-posten det svares på, siteres under, og hodene
   `In-Reply-To` og `References` legger svaret i samme tråd hos mottakeren. Svaret lagres på
   e-posten og vises under den, og lista viser hvilke e-poster som er besvart. Hvert svar har en id
   fra appen (også idempotensnøkkelen hos Resend), så et nytt forsøk etter en feil på nettet sender
   det ikke to ganger. Feiler sendingen, lagres ingenting, og feilen vises i skjemaet.
6. «Videresend» i e-posten åpner et skjema med mottakeren, kopi, emnet («Fwd: …»), din egen tekst
   (valgfri) og vedleggene som er lagret, krysset av fra start (de som var for store til å lagres,
   kan ikke sendes med). Videresendingen sendes gjennom Resend fra Admin Konsoll som svaret, med
   `post@adminkonsoll.no` som svaradresse: teksten din øverst, så e-posten med avsender, dato, emne
   og mottakere og innholdet (teksten, eller html-en gjort om til tekst når e-posten ikke har tekst),
   og vedleggene som er valgt. Den er ny for mottakeren (ikke i en tråd). Videresendingen lagres på
   e-posten sammen med svarene, med navnene på vedleggene som ble med, og lista viser hvilke e-poster
   som er videresendt. Som svaret sendes den én gang per id, og feiler sendingen, lagres ingenting.

Det som må være på plass i Resend:

- **Webhooken:** legg til hendelsen `email.received` på webhooken over (Webhooks → webhooken →
  Events). Signeringsnøkkelen er den samme (`resend-webhook-secret`).
- **API-nøkkelen:** `resend-api-key` må ha full tilgang (Full access). En nøkkel som bare kan sende
  (Sending access), kan ikke lese e-posten som kommer inn; da viser innboksen e-posten med avsender
  og emne og meldingen «Resend-nøkkelen kan bare sende e-post …». Lag en ny nøkkel med full tilgang i
  Resend, legg den inn i Secret Manager fra Cloud Shell
  (`read -s N && printf %s "$N" | gcloud secrets versions add resend-api-key --data-file=-`), rull ut
  workeren på nytt (den leser nøkkelen når den starter), og trykk «Hent på nytt» på e-posten.

Appen svarer og videresender aldri av seg selv; et svar eller en videresending sendes bare når en
plattformadministrator ber om det, så det kan ikke oppstå en løkke av e-post fram og tilbake.
Vedlegg på inntil 10 MB lagres (inntil 25 MB per e-post); større vedlegg står i lista med navn og
størrelse og kan hentes i Resend. E-posten, vedleggene, svarene og videresendingene slettes etter
12 måneder, også i arkivet (den daglige jobben,
`slett_gammel_innboks`), og plattformadministratoren kan slette en e-post før det. Tabellene
`innboks`, `innboks_vedlegg` og `innboks_svar` (`0132_innboks.sql`, `0140_innboks_arkiv_svar.sql`,
`0142_innboks_flere.sql`, `0143_innboks_videresend.sql`) kan ikke leses av API-et direkte, bare
gjennom funksjonene, og de for plattformadministratorene krever en betrodd forespørsel
(`er_betrodd`).

### DMARC-rapportene (Plattform → Drift → E-post)

Mottakerne sender en DMARC-rapport om dagen til adressen i `rua` (`post@adminkonsoll.no`), med emnet
«Report Domain: adminkonsoll.no Submitter: google.com Report-ID: …» og rapporten som vedlegg (XML,
ofte pakket i zip eller gzip). Rapportene kommer inn i innboksen som annen e-post, men workeren leser
dem når e-posten er hentet (`server/src/dmarc.ts`):

- **Alt besto:** rapporten lagres, og e-posten arkiveres og regnes som lest, uten varsel.
- **Noe besto ikke:** rapporten lagres, e-posten blir liggende i innboksen, og
  plattformadministratorene får et eget varsel («DMARC: noe besto ikke», med hvor mange e-poster
  som ikke besto, og hos hvilken mottaker). Varselet slås av og på under varslene i Min konto
  («DMARC-rapporter der noe ikke besto»).
- **Kan ikke leses** (et ødelagt vedlegg, et annet domene, eller ikke en rapport): e-posten er en
  vanlig e-post i innboksen, med det vanlige varselet. Workeren logger hvorfor (som en advarsel, ikke
  en feil, så det går ikke ut et driftsvarsel).
- Sender mottakeren den samme rapporten igjen (samme rapportør og id), lagres den ikke på nytt, og
  e-posten arkiveres uten varsel.

En e-post har bestått når DKIM eller SPF besto for domenet (`dkim` eller `spf` er `pass` under
`policy_evaluated` i rapporten), slik DMARC regner det.

Under Plattform → Drift → E-post vises rapportene for de siste 7, 30 eller 90 dagene eller de siste
12 månedene: hvor mange e-poster som besto, hos hvilke mottakere, avsenderne (IP-adressene) der noe
ikke besto, med DKIM- og SPF-resultatene, alle avsenderne og de siste rapportene med lenke til
e-posten. Summene regnes ut i databasen (`admin_dmarc`), så de stemmer også for et helt år. Når alt
fra et domene har bestått med `p=none` i rapportene for minst 14 døgn, foreslår Drift å skjerpe
regelen til `p=quarantine` (og `sp=none` til `sp=quarantine`). En avsender der noe ikke besto, er
enten noen som utgir seg for å sende fra domenet (det er det regelen stopper), en tjeneste dere bruker
som mangler DKIM eller SPF for domenet (rett den før regelen skjerpes), eller e-post som er
videresendt.

Vedlegget kommer utenfra og leses med forsiktighet: zip og gzip pakkes ut med en grense på 5 MB (mot
zip-bomber), XML med DOCTYPE eller ENTITY leses ikke (XXE), og det er grenser for dybden, antallet
elementer og 5000 rader per rapport. Rapporten må gjelde et av domenene appen sender fra
(`EPOST_AVSENDER`, `EPOST_AVSENDER_RESERVE` og `KONTAKT_EPOST`, med underdomener). Rapportene lagres
i `dmarc_rapporter` (`0147_dmarc_rapporter.sql`), som API-et bare leser gjennom `admin_dmarc` (en
betrodd forespørsel), og slettes 12 måneder etter perioden de gjelder (den daglige jobben,
`slett_gamle_dmarc_rapporter`), også når e-posten er slettet før.

## Tilbakeadressene hos tjenestene

Tilbakeadressene følger domenet brukeren er på i appen. Appen svarer på både `adminkonsoll.no` og
`app.adminkonsoll.no`, i steg 1 som appen alene og i steg 2 under `/app` ved siden av nettstedet, så
begge må stå der det står en liste. Stien er den samme på begge (nettstedet åpner appen for adresser
det ikke har selv, så `/bank/tilbake` blir `/app/bank/tilbake`). På testflaten gjelder det samme for
`test.adminkonsoll.no` og `app.test.adminkonsoll.no`.

- **Google OAuth-klienten** (Google Disk, `GOOGLE_OAUTH_CLIENT_ID`), i Google Cloud Console under
  APIs & Services → Credentials: `https://adminkonsoll.no` og `https://app.adminkonsoll.no` under
  «Authorized JavaScript origins» (mappevalget), og `https://adminkonsoll.no/api/offentlig/google/callback`
  og `https://app.adminkonsoll.no/api/offentlig/google/callback` under «Authorized redirect URIs».
  Samtykkeskjermen (Google Auth Platform) må være publisert, «In production»: står den i
  «Testing», kommer bare testbrukerne inn, og alle andre får «Access blocked: adminkonsoll.no has
  not completed the Google verification process» (Error 403: access_denied) når de kobler til
  Google Disk. Appen ber bare om `openid`, `email` og `drive.file`, som Google ikke regner som
  sensitive, så publiseringen krever ingen gjennomgang hos Google. I Testing utløper tilgangen dessuten
  etter sju dager, så de som alt har koblet til, må koble til på nytt etter publiseringen. Under
  Branding: appnavnet «Admin Konsoll», e-post for brukerstøtte, hjemmesiden `https://adminkonsoll.no`,
  personvernerklæringen `https://adminkonsoll.no/personvern.html`, bruksvilkårene
  `https://adminkonsoll.no/vilkar.html`, og `adminkonsoll.no` under «Authorized domains». Appen
  har ingen innlogging med Google; dette gjelder bare Google Disk.
- **Enable Banking** (hver organisasjon har sin egen applikasjon): «Allowed redirect URL»
  `https://adminkonsoll.no/bank/tilbake` og `https://app.adminkonsoll.no/bank/tilbake`. Mangler den,
  sier appen fra med adressen når banken kobles til eller tilgangen fornyes.
- **Altinn** (systemregisteret, når skattekortene er satt opp): trykk «Oppdater i Altinn» under
  Plattform → Drift, så systemet har tilbakeadressen på domenet.
- **Resend:** webhooken for e-postsporingen peker til `https://adminkonsoll.no/api/offentlig/resend`
  (hendelsene `email.delivered`, `email.delivery_delayed`, `email.bounced` og `email.complained`, og
  `email.received` for innboksen, over),
  og signeringsnøkkelen dens ligger i Secret Manager som `resend-webhook-secret`. Den kan stå på
  `adminkonsoll.no` også etter steg 2 (under): nettstedet sender `/api/...` videre til API-et. API-et leser den
  når det starter, så etter en ny nøkkel må det rulles ut på nytt (Utrulling → Run workflow).
  E-posten sendes fra `post@adminkonsoll.no` (`epost_avsender`), og domenet må være verifisert i
  samme Resend-konto som API-nøkkelen hører til. Sier Resend at det ikke er det, sendes e-posten fra
  reserveadressen `faktura@hi4.no` i stedet (`EPOST_AVSENDER_RESERVE`), og loggen får en advarsel.

## Nettstedet og appen

Nettstedet i `landingsside/` (landingssiden, personvernerklæringen, bruksvilkårene,
databehandleravtalen, underleverandørene og informasjonskapslene) ligger på `adminkonsoll.no`,
med appen under `adminkonsoll.no/app` ved siden av, og appen har også sitt eget domene,
`app.adminkonsoll.no`. Rull ut publiserer begge (`scripts/publiser-hosting.sh`):

| | Standardsiden (`<prosjekt>`) | Appens side (`<prosjekt>-app`) |
|---|---|---|
| Steg 1: appen på begge domenene | Appen, med de juridiske sidene ved siden av (`/vilkar.html` osv.). Nettstedet ligger i forhåndsvisningskanalen «nettsted»; adressen står i loggen fra Rull ut. | Appen |
| Steg 2: nettstedet på `adminkonsoll.no` | Nettstedet, med appen under `/app` | Appen |

I steg 2 åpner «Logg inn» og «Opprett konto» appen under `/app` på samme domene som nettstedet. Den som
har lagt nettstedet på Hjem-skjermen, logger dermed inn og bruker appen inne i snarveien (et annet
domene åpner iPhone som en ny side oppå snarveien), og er man logget inn, går snarveien rett til
appen ([landingsside/README.md](../landingsside/README.md), «Hjem-skjermen»). Alt nettstedet ikke har
selv, åpner appen der: gamle bokmerker, lenker i e-post fra før flyttingen og tilbakeadressene fra
banken, Google og Altinn (`/bank/tilbake` blir `/app/bank/tilbake`, `web/src/appsti.ts`). API-kallene
(`/api/...`) svarer på begge domenene. Forhåndsvisningen av nettstedet i steg 1 har ikke appen; der
sender API-et GET-forespørsler nettstedet ikke har, til appens hoveddomene med samme sti og spørring
(301). `www.adminkonsoll.no` sender fortsatt til `adminkonsoll.no`.

Passkeys hører til `adminkonsoll.no` også når appen ligger på `app.adminkonsoll.no`
(`passkeyDomene` i `server/src/passkey.ts`), så de virker på begge domenene. Innloggingen i
nettleseren gjelder ett domene om gangen: på `app.adminkonsoll.no` logger brukeren inn for seg, og
installerer appen, varslene og applåsen der for seg. På `adminkonsoll.no` beholder brukeren alt etter
steg 2, for appen under `/app` er på samme domene: innloggingen, service workeren (`sw.js`, med
`/app/index.html` som skall) og varslene, og snarveien fra steg 1 åpner forsiden, eller appen når man
er logget inn.

**Steg 1** (`app_domains = ["app.adminkonsoll.no"]` i `infra/terraform/miljo/produksjon.tfvars`):

1. Infrastruktur lager appens side og domenet `app.adminkonsoll.no` på den, og setter `NETTSTED_URL`.
2. Legg inn DNS-oppføringen for `app` fra `dns_for_domener` hos domeneleverandøren, og vent til
   `domenestatus` viser `HOST_ACTIVE` og `CERT_ACTIVE` for `app.adminkonsoll.no`.
3. Legg til `app.adminkonsoll.no`-adressene hos tjenestene (over).
4. Rull ut: appen publiseres på begge sidene, og nettstedet til forhåndsvisning. Se over nettstedet
   der, og prøv appen på `https://app.adminkonsoll.no`.

**Steg 2**, når steg 1 virker: sett `app_domain = "app.adminkonsoll.no"` og `app_domains = []` i
`produksjon.tfvars`, og kjør Infrastruktur og Rull ut. Nå får standardsiden nettstedet med appen under
`/app`, lenkene i e-post og varsler peker til `app.adminkonsoll.no`, og den som åpner
`adminkonsoll.no/<noe>`, får appen der (`/app/<noe>`). Trykk «Oppdater i Altinn» under Plattform →
Drift, så Altinn har tilbakeadressene på begge domenene. Adressene på `adminkonsoll.no` hos Google og
bankene skal stå: appen under `/app` bruker dem.

Produksjon og testflaten har tatt begge stegene (`miljo/produksjon.tfvars` og `miljo/test.tfvars`).
I produksjon ligger nettstedet på `adminkonsoll.no`, med appen under `adminkonsoll.no/app`, og appen på
`app.adminkonsoll.no`; på testflaten er det `test.adminkonsoll.no` og `app.test.adminkonsoll.no`.
Nettstedet på testflaten har `X-Robots-Tag: noindex`, så det ikke havner i søkemotorene.

Etter steg 2 i produksjon (din del, når Infrastruktur og Rull ut har gått gjennom):

- Trykk «Oppdater i Altinn» under Plattform → Drift på `app.adminkonsoll.no`.
- Sjekk at adressene for `app.adminkonsoll.no` står hos Google og i bankappen til hver organisasjon
  ([Tilbakeadressene hos tjenestene](#tilbakeadressene-hos-tjenestene)); de skulle vært lagt inn i
  steg 1.
- Lenkene i e-post og varsler går nå til `app.adminkonsoll.no`, der brukerne logger inn for seg. På
  `adminkonsoll.no` beholder de innloggingen, for appen ligger under `/app` der.

## Et nytt domene senere

Appen kan svare på flere domener samtidig, så en flytting kan skje uten at noen mister tilgangen:

1. Legg det nye domenet i `app_domains`, legg inn DNS-oppføringene og tilbakeadressene, og vent til
   sertifikatet er klart.
2. Gjør det nye til `app_domain`, og flytt det gamle til `gamle_domener` (meldingen om ny adresse).
3. Fjern det gamle, eller la det sende videre med `domene_omdirigeringer`.

Innloggingen i nettleseren gjelder ett domene om gangen. Det brukeren gjør der, følger adressen
brukeren er på (`server/src/appadresse.ts`): passkeys, BankID-en for banken og Google Disk sender
brukeren tilbake dit brukeren startet. En passkey virker bare på domenet den er laget på; den husker
domenet sitt (`passkeys.rp_id`), og appen viser hvor den virker. På et nytt domene må brukeren logge
inn på nytt, legge til passkey, installere appen på nytt og slå på varsler og applås igjen.

Interne navn (prosjektet `hi4-faktura-prod`, tjenestene `faktura-api` og `faktura-worker`,
bøttene og databasen) beholdes; de vises ikke for brukerne.
