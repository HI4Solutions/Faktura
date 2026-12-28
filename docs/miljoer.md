# Test og produksjon

Admin Konsoll kjører i to installasjoner, hver i sitt prosjekt i Google Cloud:

| | Produksjon | Testflaten |
|---|---|---|
| Prosjekt | `hi4-faktura-prod` | `hi4-faktura-test` |
| Adresse | app.adminkonsoll.no (appen) og adminkonsoll.no (nettstedet, med appen under /app) | app.test.adminkonsoll.no (appen) og test.adminkonsoll.no (nettstedet, med appen under /app) |
| Data | Ekte bedrifter, brukere og fakturaer | Testbedrifter fra Tenor og oppdiktede personer |
| Skatteetaten, Altinn og NAV | Produksjon når det er satt opp (`SKATTEETATEN_MILJO`) | Alltid testmiljøene (Maskinporten-test og TT02) |
| Variablene i GitHub | Repoet | Miljøet «test» (går foran repoet) |
| Terraform-verdiene | `infra/terraform/miljo/produksjon.tfvars` | `infra/terraform/miljo/test.tfvars` |
| Varsler på e-post | Driftsvarslene til `ALERT_EMAIL` (ellers `ADMIN_EPOSTER`), og e-postene til plattformadministratorene | Ingen (under) |

Testflaten har merket «Testflate» øverst på alle sider og «Test ·» foran navnet i fanen
(`web/src/main.tsx`), så den ikke forveksles med produksjon.

Testflaten sender ingen varsler på e-post (`epostvarsler = false` i `miljo/test.tfvars`): ingen
driftsvarsler fra Cloud Monitoring (API-et svarer ikke, dead-letter-køen og feil i loggen), og ingen
e-post til plattformadministratorene om nye kontoer, verifisering, slettede organisasjoner eller
trekktabellene. Den har de samme adressene som produksjon (variablene i repoet), og det som skjer der,
oftest feil fra testmiljøene til Skatteetaten, Altinn og NAV, skal ikke komme i innboksen til
produksjon. Feilene står i loggen i prosjektet `hi4-faktura-test` (Cloud Logging). Skal testflaten
varsle likevel, sett `epostvarsler = true` i `test.tfvars` og en egen `ALERT_EMAIL` i miljøet «test»
i GitHub.

## Slik rulles det ut

En pull request som slås sammen (eller en push til main), går gjennom testene, så til testflaten og
så til produksjon (Utrulling, `deploy.yml` og `rull-ut.yml`; Infrastruktur, `infra.yml` og
`terraform.yml`). Produksjon venter på testflaten, og feiler den, rulles ikke produksjon ut. Har
miljøet «produksjon» i GitHub «Required reviewers», venter produksjon også på godkjenning. Den gir
du i appen, med knappen «Publiser til produksjon» under Plattform → Drift (under), eller i GitHub:
Actions → kjøringen → «Review deployments». Er testflaten ikke satt opp (miljøet «test» har ikke
`MILJO=test`), rulles produksjon ut alene, som før.

Produksjonens variabler ligger i repoet, og utrullingen ser etter `GCP_PROJECT_ID` der.
Variablene i et miljø i GitHub går foran dem i repoet. Testflaten må derfor ha sine egne verdier
for prosjektet, innloggingen og tilstandsbøtta; mangler de, eller er de like produksjonens, stopper
utrullingen før noe skjer (`miljoer.yml`). Det som ellers skiller miljøene, står i
`infra/terraform/miljo/`: domenet, databasestørrelsen, hvor lenge PDF-ene oppbevares, modulene som
ikke er klare ennå (under), og at testflaten alltid bruker testmiljøene til Skatteetaten, Altinn og
NAV, uansett hva `SKATTEETATEN_MILJO` er satt til.

## Publisere til produksjon

Til daglig: slå sammen pull requesten i GitHub. Den går til testflaten av seg selv. Test på
app.test.adminkonsoll.no, og trykk så Plattform → Drift → «Publiser til produksjon». Da kommer det
som er på testflaten, i produksjon. Kortet (`web/src/sider/Publisering.tsx`, serveren i
`server/src/publisering.ts`) viser:

- Hva som er i produksjon og på testflaten (pull requesten, commiten og utrullingen), og
  endringene som kommer med: pull requestene og det som er lagt rett på main siden produksjon.
- Fremdriften mens det publiseres (stegene i utrullingen), og det som har feilet i testene, på
  testflaten eller i produksjon, med lenke til kjøringen.

Knappen godkjenner jobben for produksjon i GitHub (miljøet «produksjon»), slik «Review deployments»
gjør. Venter Terraform også (Infrastruktur fra main), godkjennes den først, og appen når den er
ferdig, så de nye bildene og migreringene får infrastrukturen de trenger. Feiler Terraform, publiseres
ikke appen. GitHub ruller ut én om gangen: eldre kjøringer som venter på godkjenning, holder igjen den
nye, så de avvises (en plan for en pull request som endrer Terraform, bare når infrastrukturen
publiseres). Er noe annet kommet til siden siden ble lastet (en nyere versjon på testflaten, eller
noe er godkjent i GitHub), stopper publiseringen før noe er godkjent eller avvist, og du trykker på
nytt.

**Nøkkelen (én gang, og så hvert år).** Appen trenger en GitHub-nøkkel fra kontoen som står under
«Required reviewers» (punkt 8 under). Lenken i kortet lager den med navnet, utløpet (ett år) og
tilgangene fylt ut: Actions: Read-only, Contents: Read-only og Deployments: Read and write. Under
«Repository access» velger du «Only select repositories» og Faktura. Bare «fine-grained» nøkler
godtas (de begynner med `github_pat_`). Nøkkelen sjekkes hos GitHub, krypteres med den samme
KMS-nøkkelen som tokenene til integrasjonene (`integrasjonstokens`), og kan ikke leses ut igjen: API-et
kan bare kryptere, og det er workeren som dekrypterer den og snakker med GitHub. Kortet varsler to uker
før den utløper; lag en ny med lenken og trykk «Bytt nøkkel».

Hver installasjon har sin egen database, så nøkkelen legges inn i den appen du publiserer fra.
Knappen virker i begge, siden det er GitHub som ruller ut. Bruk testflaten: der tester du, og der
publiserer du fra. Repoet er offentlig, så kommentarene på godkjenningene i GitHub har ingen navn;
hvem som publiserte, står i appen.

## Moduler som ikke er klare

En modul som ikke er lansert for kundene i en installasjon, står i `kommer_snart` i
`infra/terraform/miljo/<miljø>.tfvars`. I produksjon er det nå Regnskap (`kommer_snart =
["regnskap"]`); testflaten har alle modulene. Terraform gir lista til API-et som `KOMMER_SNART`, og da
er modulen skjult:

- Den står ikke blant modulene når kontoen lages, og den kan ikke velges der eller gis når kontoen
  godkjennes, heller ikke av plattformadministratoren (API-et sier nei også utenom skjemaene).
- Plattformadministratoren ser den ikke der kontoer godkjennes og funksjonene gis (Plattform →
  Organisasjoner).
- Funksjonene i modulen er av for alle organisasjonene (`faktura.har_funksjon`, migrering 0130):
  menyene, sidene, rapportene og API-et for dem er borte, og bakgrunnsjobbene (for Regnskap
  månedsavslutningen, bokføringen av salget, bankavstemmingen og kravene fra Skatteetaten) hopper
  over dem. API-et skriver lista til databasen (`faktura.moduler.skjult`) hver gang det starter.
- Nettstedet nevner den ikke (se `landingsside/README.md`), heller ikke på testflaten.

Dataene og valgene (`org_funksjoner`) blir liggende, så organisasjoner som hadde modulen, får den
tilbake som før når den lanseres. Når modulen er klar: fjern den fra lista, kjør Infrastruktur fra
main (og godkjenn produksjon), legg modulen inn igjen på nettstedet, og kjør Utrulling (Actions →
Utrulling → Run workflow).

## Sette opp testflaten (din del)

1. **Prosjektet.** I [Cloud Shell](https://shell.cloud.google.com), innlogget som kontoen som eier
   produksjonsprosjektet:

   ```sh
   git clone https://github.com/HI4Solutions/Faktura && cd Faktura
   gcloud billing accounts list
   MILJO=test PROJECT_ID=hi4-faktura-test BILLING_ACCOUNT=XXXXXX-XXXXXX-XXXXXX bash scripts/bootstrap-gcp.sh
   ```

   Er repoet klonet fra før: `cd Faktura && git pull` i stedet for den første linjen.
2. **Miljøet «test» i GitHub.** Settings → Environments → New environment → `test`. Legg inn
   verdiene skriptet skriver ut, som Environment variables (ikke hemmeligheter). Legg også inn
   disse, med de samme verdiene som i repoet i dag (Settings → Secrets and variables → Actions →
   Variables), så testflaten beholder testklienten i Maskinporten når produksjon får sin egen:
   - `MASKINPORTEN_KLIENT_ID` og `MASKINPORTEN_NOKKEL_ID`;
   - `AMELDING_INNSENDING`, og `NAV_SYKEPENGER`, `KRAV_OG_FRISTER` og `AARSREGNSKAP_INNSENDING` om de
     er satt (trekkpålegg er alltid på i testmiljøet, `test.tfvars`; se
     [trekkpaalegg.md](trekkpaalegg.md));
   - `IDPORTEN_KLIENT_ID` og `IDPORTEN_NOKKEL_ID` (ID-porten-klienten i testmiljøet, mva-meldingen fra
     appen; se [mva-innsending.md](mva-innsending.md)). Innsendingen er på i testmiljøet
     (`test.tfvars`) og av i produksjon til `MVA_INNSENDING` settes der.
3. **Infrastrukturen.** Actions → Infrastruktur → Run workflow, fra grenen `main` (standardgrenen
   i repoet er en annen, og fra den lager Infrastruktur bare en plan). Første gang tar det rundt et
   kvarter, mest for databasen. DNS-oppføringene står i loggen for testjobben (`dns_for_domener`);
   første gang er lista tom, og de kommer med i neste kjøring.
4. **DNS.** Appen ligger på `app.test.adminkonsoll.no` og nettstedet på `test.adminkonsoll.no`
   ([domene.md](domene.md), «Nettstedet og appen»). Legg inn oppføringene hos domeneleverandøren
   (sjekk mot `dns_for_domener`): `app.test`, CNAME, `hi4-faktura-test-app.web.app` (appen), og
   `test`, CNAME, `hi4-faktura-test.web.app` (nettstedet). Sertifikatene kommer av seg selv når
   oppføringene er på plass, etter noen minutter til en time. Til da virker appen på
   https://hi4-faktura-test-app.web.app og nettstedet på https://hi4-faktura-test.web.app.
5. **Hemmelighetene.** Når Infrastruktur er ferdig (den legger inn en plassholder først), kopier
   dem fra produksjon i Cloud Shell, uten at verdiene vises:

   ```sh
   for s in resend-api-key maskinporten-nokkel; do
     gcloud secrets versions access latest --secret="$s" --project=hi4-faktura-prod \
       | gcloud secrets versions add "$s" --data-file=- --project=hi4-faktura-test
   done
   ```

   `maskinporten-nokkel` er nøkkelen til testklienten, som produksjon bruker i dag. Google Disk er
   ikke satt opp på testflaten. Nøkkelen til ID-porten-klienten (`idporten-nokkel`) lages med
   `bash scripts/idporten.sh nokkel` ([mva-innsending.md](mva-innsending.md)).
6. **Utrullingen.** Actions → Utrulling → Run workflow. Den ruller ut til testflaten og så til
   produksjon.
7. **I appen på app.test.adminkonsoll.no.** Registrer deg (adressene i `ADMIN_EPOSTER` blir
   plattformadministratorer), trykk Plattform → Drift → «Oppdater i Altinn», og koble testbedriften
   til på nytt (godkjenn i Altinn TT02).
8. **Godkjenning før produksjon.** Settings → Environments → `produksjon` (finnes etter den første
   utrullingen) → Required reviewers → deg selv. Fra da av venter produksjon på at du godkjenner.
   Legg så inn GitHub-nøkkelen under Plattform → Drift på testflaten, og publiser derfra
   («Publisere til produksjon» over).

### Testbedriften

Testbedriften på testflaten er **EKSTRA NESTE TIGER AS** (org.nr. 313 516 504), et aksjeselskap fra
Tenor. Daglig leder og styreleder er samme syntetiske testperson, med fødselsnummer **18838398177**.
Logg inn med TestID i ID-porten (TT02) som den personen for å godkjenne tilgangen i Altinn og
signere (årsregnskapet). Bedriften er brukt til skattekortene, a-meldingen, krav og frister og
årsregnskapet. Testpersonene og -bedriftene er syntetiske og kan stå her.

## Før Skatteetaten, Altinn og NAV går i produksjon

TT02-testene gjøres på testflaten. Produksjon får sin egen klient i Maskinporten, og den prøves
før appen tar den i bruk (punktet «Produksjon» i [skattekort.md](skattekort.md),
[amelding.md](amelding.md) og [nav.md](nav.md)). Før punkt 5 merker produksjonen ingenting. Alle
tilgangene, og hva som er gitt i test og produksjon, står i [tilganger.md](tilganger.md).

1. **Tilgangene.** Logg inn i Samarbeidsportalen for produksjon
   (<https://sjolvbetjening.samarbeid.digdir.no>); ber den om det, signerer du de samme
   bruksvilkårene som i test ([skattekort.md](skattekort.md), punkt 1). «Tilganger» viser scopene
   Medinnova har fått i produksjon. De som mangler, er ikke gitt ennå.
2. **Klienten.** Klienter → Opprett klient → Maskinporten, visningsnavn «Admin Konsoll», med scopene
   fra «Tilganger». Noter klient-ID-en.
3. **Nøkkelen.** I Cloud Shell (`cd Faktura && git pull`):

   ```sh
   bash scripts/maskinporten.sh nokkel
   ```

   Den private nøkkelen går rett i hemmeligheten `maskinporten-nokkel-ny` i `hi4-faktura-prod` og
   vises aldri. Lim den offentlige nøkkelen (JWK-en som skrives ut, med nøkkel-ID-en
   `medinnova-prod-1`) inn under nøklene på klienten.
4. **Sjekken.**

   ```sh
   KLIENT_ID=<klient-ID-en> bash scripts/maskinporten.sh sjekk
   ```

   Skriptet ber Maskinporten om et token for hvert scope appen bruker, og viser ✓, eller ✗ med
   feilen. `invalid_scope` betyr at scopet ikke er lagt på klienten eller ikke er gitt ennå. Feiler
   alle likt med `invalid_grant`, stemmer ikke klient-ID-en, nøkkelen eller nøkkel-ID-en.
   `MILJO=test` sjekker testklienten på samme måte.
5. **Slå på produksjon**, når sjekken viser det som trengs, i denne rekkefølgen:
   - Slett testbedriftene fra Tenor i produksjon (organisasjonsnummer som begynner på 2 eller 3):
     Plattform → Organisasjoner → bedriften → «Slett organisasjonen».
   - Ta nøkkelen i bruk, i Cloud Shell:

     ```sh
     gcloud secrets versions access latest --secret=maskinporten-nokkel-ny --project=hi4-faktura-prod \
       | gcloud secrets versions add maskinporten-nokkel --data-file=- --project=hi4-faktura-prod
     gcloud secrets delete maskinporten-nokkel-ny --project=hi4-faktura-prod
     ```

   - Sjekk at miljøet «test» har sine egne `MASKINPORTEN_KLIENT_ID` og `MASKINPORTEN_NOKKEL_ID`
     (testklienten, punkt 2 under «Sette opp testflaten»). Mangler de, tar testflaten verdiene fra
     repoet, altså produksjonsklienten, og da virker ikke testmiljøene der.
   - Variablene i repoet: `MASKINPORTEN_KLIENT_ID` (klient-ID-en), `MASKINPORTEN_NOKKEL_ID`
     (`medinnova-prod-1`) og `SKATTEETATEN_MILJO` = `prod`. Testflaten er ikke berørt, siden den
     har sine egne (og `test.tfvars` holder den på testmiljøene).
   - Kjør Infrastruktur fra main, og godkjenn produksjon. Trykk så Plattform → Drift → «Registrer
     systemet i Altinn» på app.adminkonsoll.no.
   - Gi NAV beskjed første gang sykepenger brukes i produksjon ([nav.md](nav.md), punkt 6).
   - Mva-meldingen fra appen: en egen ID-porten-integrasjon i produksjon, med nøkkelen
     (`MILJO=prod bash scripts/idporten.sh nokkel`), `IDPORTEN_KLIENT_ID` og `IDPORTEN_NOKKEL_ID` i
     miljøet `produksjon`, og `MVA_INNSENDING` = `true` når den skal på
     ([mva-innsending.md](mva-innsending.md)).

## Flytte prosjektene til medinnova.no

Prosjektene kan flyttes fra kontoen de ble laget i, til organisasjonen medinnova.no når som helst.
Alt i prosjektet følger med, og prosjekt-ID-ene og variablene i GitHub er de samme etterpå. For
hvert prosjekt:

1. IAM & Admin → IAM: gi nadeem@medinnova.no rollen Owner, innlogget med kontoen som eier prosjektet.
2. Innlogget som nadeem@medinnova.no: IAM & Admin → Settings, velg prosjektet, trykk «Migrate» og
   velg organisasjonen. Det krever rollen Project Creator i organisasjonen, og prosjektet kan ikke
   flyttes ut av organisasjonen igjen.
3. Skal Medinnova AS betale: Billing → Account management → «Change billing account». Bruk aldri
   «Disable billing», for da stopper alt.
4. Kjør Infrastruktur. Stopper en regel i organisasjonen noe, for eksempel «Domain restricted
   sharing», som hindrer at API-et er åpent for alle, gir du prosjektet et unntak under
   IAM & Admin → Organization policies.
