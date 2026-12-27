# KI-assistenter (MCP)

Brukerne kan koble sin egen KI-assistent til Admin Konsoll: Claude, ChatGPT, Claude Code, Cursor,
VS Code og andre som støtter MCP (Model Context Protocol). Da kan de spørre assistenten om fakturaene,
kundene, produktene, nøkkeltallene og rapportene sine, og be den lage kunder og fakturautkast.
Assistenten sender aldri noe. Utkastene ser brukeren over og sender selv i appen.

I appen heter det «KI-tilkoblinger», for å skille det fra AI-assistenten som er bygget inn i appen.

Koden:

- `server/src/mcp.ts`: endepunktet `/api/mcp` og verktøyene.
- `server/src/oauth.ts`: innloggingen (OAuth), beskrivelsene under `/.well-known` og rutene for
  samtykkesiden og fanen.
- `db/migrations/0144_mcp.sql`: tabellene og funksjonene.
- `web/src/sider/KobleTil.tsx`: samtykkesiden.
- `web/src/sider/KiTilkoblinger.tsx`: fanen.
- Testene: `server/test/mcp.test.ts`, `server/test/oauth.test.ts` og `db/tests/98_mcp.sql`.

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
velger organisasjonen og tilgangene, og trykker «Gi tilgang». Så sendes brukeren tilbake til
assistenten, og tilkoblingen virker.

## Hva assistenten får

- Hver tilkobling gjelder én organisasjon. Den som vil bruke flere organisasjoner, kobler til én gang
  for hver.
- Assistenten ser bare det brukeren selv ser. Spørringene går som brukeren i databasen, med de samme
  reglene (RLS) og tilgangene som i appen.
- Organisasjonen må ha Faktura slått på, og brukeren må kunne lese i den.

Tilgangene brukeren krysser av for på samtykkesiden:

| Tilgang | I appen | Gir |
| --- | --- | --- |
| `faktura:les` | Lese Faktura (alltid med) | Fakturaene, kundene, produktene, nøkkeltallene og rapportene i Faktura |
| `faktura:utkast` | Lage kunder og fakturautkast | Nye kunder og fakturautkast. Krever at rollen kan skrive |
| `rapporter:les` | Lese de andre rapportene | Rapportene i Personal, Lønn og Regnskap som brukeren har tilgang til |

Ingen tilgang lar assistenten sende, utstede, kreditere, slette eller endre noe som finnes.

## Verktøyene

| Verktøy | Tilgang | Gjør |
| --- | --- | --- |
| `hent_organisasjon` | `faktura:les` | Organisasjonen, rollen, neste fakturanummer, dagens dato og tilgangene |
| `sok_fakturaer` | `faktura:les` | Søk på status, forfall, kunde, tekst, datoer og type |
| `hent_faktura` | `faktura:les` | Én faktura med linjene, betalingene, kreditnotaene og purringene |
| `sok_kunder` | `faktura:les` | Søk på navn, e-post, organisasjonsnummer og kundenummer |
| `hent_kunde` | `faktura:les` | Én kunde med utestående, forfalt, fakturert i år og de siste fakturaene |
| `sok_produkter` | `faktura:les` | Søk i produktene |
| `nokkeltall` | `faktura:les` | Utestående, forfalt, fakturert i måneden og året, utkast og innbetalt |
| `list_rapporter` | `faktura:les` | Rapportene assistenten kan kjøre |
| `kjor_rapport` | `faktura:les` (`rapporter:les` utenfor Faktura) | Én rapport fra rapportmodulen, høyst 1000 rader |
| `lag_kunde` | `faktura:utkast` | Ny kunde, eller den som finnes fra før med samme organisasjonsnummer eller navn og e-post |
| `lag_fakturautkast` | `faktura:utkast` | Fakturautkast med linjer, produktene og mva fra organisasjonen |

Fakturaen, kunden, rapporten og utkastet kommer med en lenke til det samme i appen. Utkastene får
notatet «Laget av KI-assistenten «…».», og revisjonsloggen viser hvilken tilkobling som laget dem.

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
- En bruker kan ha 20 tilkoblinger som virker i hver organisasjon.
- Revisjonsloggen viser hvilken tilkobling (og assistent) som gjorde endringen.

Tilkoblingen slutter å virke når

- brukeren kobler den fra under **Min konto → KI-tilkoblinger**,
- en eier eller administrator i organisasjonen kobler den fra (de ser alle tilkoblingene der),
- brukeren sletter kontoen sin,
- organisasjonen slettes eller stenges, eller Faktura slås av,
- brukeren mister tilgangen til organisasjonen.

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
