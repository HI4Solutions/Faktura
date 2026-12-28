# KI-assistenter (MCP)

Brukerne kan koble sin egen KI-assistent til Admin Konsoll: Claude, ChatGPT, Claude Code, Cursor,
VS Code og andre som støtter MCP (Model Context Protocol). Da kan de spørre assistenten om fakturaene,
kundene, produktene, nøkkeltallene og rapportene sine, og be den lage og endre kunder, produkter og
fakturautkast. Krysser brukeren av for å sende fakturaer, gjør assistenten også resten av arbeidet:
sender fakturaer, kreditnotaer og påminnelser til kundene, setter opp gjentakende fakturaer og
registrerer betalinger. Uten den tilgangen sender assistenten ingenting, og utkastene sender brukeren
selv i appen.

I appen heter det «KI-tilkoblinger», for å skille det fra AI-assistenten som er bygget inn i appen.

Koden:

- `server/src/mcp.ts`: endepunktet `/api/mcp` og verktøyene.
- `server/src/oauth.ts`: innloggingen (OAuth), beskrivelsene under `/.well-known` og rutene for
  samtykkesiden og fanen.
- `db/migrations/0144_mcp.sql`: tabellene og funksjonene.
- `db/migrations/0145_mcp_flere_organisasjoner.sql`: organisasjonene til tilkoblingene.
- `db/migrations/0149_mcp_sending.sql`: tilgangen til å sende, og grensen for utsendingene.
- `web/src/sider/KobleTil.tsx`: samtykkesiden.
- `web/src/sider/KiTilkoblinger.tsx`: fanen.
- Testene: `server/test/mcp.test.ts`, `server/test/oauth.test.ts`, `db/tests/98_mcp.sql` og
  `db/tests/98b_mcp_sending.sql`.

## Slik kobler brukeren til

Adressen er `https://app.adminkonsoll.no/api/mcp`. I testmiljøet er den appens adresse der, med
`/api/mcp` etter. Fanen **Innstillinger → Min konto → KI-tilkoblinger** viser adressen med en
kopieringsknapp og en kort veiledning.

- **Claude** (nettet, skrivebordet og mobilen): legg til en egen kobling («custom connector») med
  adressen. I Team og Enterprise er det eieren som legger den til.
- **ChatGPT**: slå på utviklermodus, og legg til en app («connector») med adressen og OAuth.
- **Claude Code**: `claude mcp add --transport http admin-konsoll https://app.adminkonsoll.no/api/mcp`,
  og logg inn med `/mcp`.
- **Cursor, VS Code og andre**: legg til en MCP-server av typen HTTP («Streamable HTTP») med adressen.

Assistenten åpner samtykkesiden (`/koble-til`) i nettleseren. Der logger brukeren inn som vanlig,
krysser av for organisasjonene (én, flere eller alle, med «Velg alle» og «Velg ingen») og
tilgangene, og trykker «Gi tilgang». Så sendes brukeren tilbake til assistenten, og tilkoblingen
virker.

## Hva assistenten får

- Én tilkobling gjelder organisasjonene brukeren krysset av for (høyst 100). Verktøyene kjøres i én
  organisasjon om gangen: gjelder tilkoblingen flere, oppgir assistenten den med argumentet
  `organisasjon` (id-en fra `list_organisasjoner`, organisasjonsnummeret eller navnet). Gjelder den
  én, trengs ikke argumentet.
- Assistenten ser bare det brukeren selv ser. Spørringene går som brukeren i databasen, med de samme
  reglene (RLS) og tilgangene som i appen.
- Organisasjonene må ha Faktura slått på, og brukeren må kunne lese i dem.

Tilgangene brukeren krysser av for på samtykkesiden:

| Tilgang | I appen | Gir |
| --- | --- | --- |
| `faktura:les` | Lese Faktura (alltid med) | Fakturaene, kundene, produktene, nøkkeltallene og rapportene i Faktura |
| `faktura:utkast` | Lage kunder, produkter og fakturautkast | Lage og endre kunder, produkter og fakturautkast, og slette utkast, i organisasjonene der rollen kan lage fakturaer (minst én av dem) |
| `faktura:send` | Sende fakturaer | Sende fakturaer, kreditnotaer og påminnelser til kundene, lage og endre gjentakende fakturaer og registrere betalinger, i organisasjonene der rollen kan sende fakturaer (minst én av dem). Krever `faktura:utkast` |
| `rapporter:les` | Lese de andre rapportene | Rapportene i Personal, Lønn og Regnskap som brukeren har tilgang til |

Uten `faktura:send` sender assistenten ingenting til kundene, og den kan aldri endre eller slette en
faktura som er sendt (den rettes med en kreditnota). Samtykkesiden krysser aldri av for å sende på
forhånd: brukeren gjør det selv, og da kommer det å lage utkast med. Ber assistenten om
`faktura:send`, tilbys `faktura:utkast` også.

## Verktøyene

| Verktøy | Tilgang | Gjør |
| --- | --- | --- |
| `list_organisasjoner` | `faktura:les` | Organisasjonene tilkoblingen gjelder, med id, rollen, om assistenten kan lage utkast (`kan_lage_utkast`) og sende (`kan_sende`) der, neste fakturanummer, dagens dato og tilgangene |
| `sok_fakturaer` | `faktura:les` | Søk på status, forfall, kunde, tekst, datoer og type |
| `hent_faktura` | `faktura:les` | Én faktura med linjene (med id, for kreditering), betalingene, kreditnotaene og purringene |
| `sok_kunder` | `faktura:les` | Søk på navn, e-post, organisasjonsnummer og kundenummer |
| `hent_kunde` | `faktura:les` | Én kunde med utestående, forfalt, fakturert i år og de siste fakturaene |
| `sok_produkter` | `faktura:les` | Søk i produktene |
| `list_gjentakende_fakturaer` | `faktura:les` | De gjentakende fakturaene, med kunden, linjene, beløpet, neste forfall og neste utsending (krever funksjonen Gjentakende fakturaer) |
| `nokkeltall` | `faktura:les` | Utestående, forfalt, fakturert i måneden og året, utkast og innbetalt |
| `list_rapporter` | `faktura:les` | Rapportene assistenten kan kjøre |
| `kjor_rapport` | `faktura:les` (`rapporter:les` utenfor Faktura) | Én rapport fra rapportmodulen, høyst 1000 rader |
| `lag_kunde` | `faktura:utkast` | Ny kunde, eller den som finnes fra før med samme organisasjonsnummer eller navn og e-post. Med organisasjonsnummer sjekkes det med en gang om kunden kan ta imot EHF |
| `endre_kunde` | `faktura:utkast` | Endrer feltene som er med (null tømmer et felt); nytt organisasjonsnummer sjekkes for EHF på nytt |
| `lag_produkt` | `faktura:utkast` | Nytt produkt, eller det som finnes fra før med samme varenummer (eller navn); uten pris har det variabel pris |
| `endre_produkt` | `faktura:utkast` | Endrer feltene som er med |
| `lag_fakturautkast` | `faktura:utkast` | Fakturautkast med linjer, produktene og mva fra organisasjonen |
| `endre_fakturautkast` | `faktura:utkast` | Endrer et utkast; nye linjer erstatter alle, og fakturagebyret står som før om det ikke er oppgitt |
| `slett_fakturautkast` | `faktura:utkast` | Sletter et utkast |
| `send_faktura` | `faktura:send` | Utsteder et utkast og sender det, som EHF når kunden kan ta imot det, ellers på e-post. En sendt faktura sendes på nytt bare med `send_paa_nytt` |
| `krediter_faktura` | `faktura:send` | Kreditnota for hele det som står igjen, eller for antallet på linjene som er oppgitt, og sender den |
| `send_paaminnelse` | `faktura:send` | Betalingspåminnelse eller inkassovarsel på e-post for en forfalt faktura, med reglene for purringer i appen |
| `registrer_betaling` | `faktura:send` | Registrerer en innbetaling (eller tilbakebetaling) på en sendt faktura |
| `lag_gjentakende_faktura` | `faktura:send` | Gjentakende faktura (hver måned, hvert kvartal eller hvert år), som workeren lager og sender av seg selv |
| `endre_gjentakende_faktura` | `faktura:send` | Endrer, stopper eller starter en gjentakende faktura |

Alle verktøyene unntatt `list_organisasjoner` har argumentet `organisasjon`. Det står i listen over
verktøyene, og er påkrevd, når tilkoblingen gjelder flere organisasjoner. Mangler det da, eller er
organisasjonen ikke med i tilkoblingen, får assistenten en feil med organisasjonene den kan velge.

Fakturaen, kunden, rapporten og utkastet kommer med en lenke til det samme i appen. Utkastene får
notatet «Laget av KI-assistenten «…».», og revisjonsloggen viser hvilken tilkobling som laget dem.

### Sendingen

Verktøyene bruker de samme funksjonene i databasen som appen (`faktura.utsted`, `faktura.krediter`,
`faktura.lag_purring` og `faktura.registrer_betaling`), med de samme reglene og grensene, og den samme
køen til workeren, som lager PDF-en og sender fakturaen som EHF eller på e-post.

- **Rollen**: det sendes bare der rollen kan sende fakturaer (`kan_sende`); betalinger registreres der
  rollen kan bokføre.
- **Kunden må kunne få det**: en faktura sendes ikke til en kunde uten e-postadresse som heller ikke
  kan ta imot EHF, og en påminnelse krever e-postadressen. Assistenten får beskjed om å legge den inn
  med `endre_kunde`.
- **Ikke to ganger**: en faktura som er sendt, sendes på nytt bare med `send_paa_nytt`, og ikke de
  første fem minuttene uten `likevel`. En ny kreditnota for samme faktura innen fem minutter, eller
  samme beløp på samme dato innen et kvarter, krever også `likevel`. En gjentakende faktura som er lik
  en som er i gang (samme kunde, hyppighet og linjer), lages ikke på nytt. Den første utsendingen av en
  faktura eller kreditnota har id-en dens som oppgave-id, så workeren sender den bare én gang selv om
  den kommer i køen to ganger.
- **Grensen**: hver tilkobling kan sende høyst 100 ganger det siste døgnet (fakturaer, utsendinger på
  nytt, kreditnotaer, påminnelser og nye gjentakende fakturaer). Hver utsending telles i
  `faktura.mcp_utsendinger` i samme transaksjon som den gjøres, av `faktura.mcp_utsending`, som også
  sjekker at tilkoblingen har tilgangen og organisasjonen. Over grensen får assistenten beskjed om at
  resten må sendes i appen.
- **Instruksjonene** sier at det som sendes, går rett til kundene og ikke kan trekkes tilbake, og at
  assistenten skal vise brukeren kunden, beløpet og linjene og vente på ja. Verktøyene som når kundene,
  er merket slik for assistenten (`destructiveHint` og `openWorldHint`), så den kan be om bekreftelse.

## Sikkerheten

- Innloggingen følger OAuth 2.1 med PKCE (S256), slik MCP krever: dynamisk registrering (RFC 7591),
  beskrivelsene av ressursen og autorisasjonsserveren (RFC 9728 og RFC 8414), ressursen i forespørselen
  (RFC 8707) og utstederen i svaret (RFC 9207).
- I produksjon må brukeren være logget inn med totrinnsbekreftelse (passkey eller kode fra
  autentiseringsappen) for å gi tilgang.
- Samtykkesiden kan ikke vises i en ramme, så ingen kan lure brukeren til å trykke.
- Koden til assistenten virker én gang i ti minutter. Tilgangstokenet varer en time, og
  fornyelsestokenet 60 dager. Fornyelsestokenet byttes ved hver fornyelse, og brukes et gammelt
  fornyelsestoken igjen, kobles tilkoblingen fra (RFC 9700). Databasen har bare SHA-256 av tokenene og
  kodene.
- Tilbakeadressen må være registrert av assistenten: https, http til maskinen selv (localhost,
  127.0.0.1 eller [::1], med hvilken som helst port, RFC 8252) eller et eget skjema for et program
  (f.eks. `cursor://`). Samtykkesiden viser hvor brukeren sendes.
- Registreringen er begrenset til 30 i timen fra hver IP-adresse og 1000 i timen i alt. Assistenter
  som har registrert seg uten å bli brukt, slettes etter et døgn.
- En bruker kan ha 20 tilkoblinger som virker. De som bare gjaldt organisasjoner som er slettet eller
  tatt ut, teller ikke.
- Revisjonsloggen viser hvilken tilkobling (og assistent) som gjorde endringen. I loggen til hver
  organisasjon står det når den ble lagt til i en tilkobling, og når og av hvem den ble tatt ut.

Tilkoblingen slutter å virke når

- brukeren kobler den fra under **Min konto → KI-tilkoblinger** (i alle organisasjonene),
- brukeren sletter kontoen sin,
- ingen av organisasjonene er igjen.

I én av organisasjonene slutter den å virke når

- en eier eller administrator der tar organisasjonen ut av tilkoblingen. De ser alle tilkoblingene til
  organisasjonen, og av de andre organisasjonene en tilkobling gjelder, bare dem der de selv er eier
  eller administrator,
- organisasjonen slettes eller stenges, eller Faktura slås av,
- brukeren mister tilgangen til organisasjonen.

Tilkoblingen virker videre i de andre organisasjonene.

«Last ned opplysningene mine» viser tilkoblingene brukeren har hatt.

## Protokollen

- Streamable HTTP med bare POST: hvert svar er JSON, og serveren har ingen økter. GET og DELETE gir 405.
  Flere meldinger i én forespørsel (batch) går også.
- Protokollversjonene 2025-11-25, 2025-06-18, 2025-03-26 og 2024-11-05.
- Uten gyldig token svarer `/api/mcp` 401 med
  `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/api/mcp"`.
- Beskrivelsene ligger på API-et under `/.well-known/oauth-protected-resource` og
  `/.well-known/oauth-authorization-server`. Firebase Hosting sender dem dit på appens domene og på
  nettstedet (`web/firebase.json` og `scripts/publiser-hosting.sh`).
- Tokenene, registreringen og tilbakekallingen er under `/api/offentlig/oauth`.
- Feilmeldingene i OAuth og JSON-RPC er på engelsk, som standardene forventer. Svarene fra verktøyene
  er på norsk.
