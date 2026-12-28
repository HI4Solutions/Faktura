-- KI-assistenter (MCP, 0144_mcp.sql og 0145_mcp_flere_organisasjoner.sql): klientene registrerer seg
-- selv, brukeren godkjenner for én eller flere organisasjoner, koden byttes én gang med riktig
-- verifikator, fornyelsestokenet byttes hver gang, og et token eller en kode som brukes igjen, kobler
-- fra tilkoblingen. Tabellene er stengt; brukeren ser og kobler fra sine egne, eier og administrator
-- ser de andres i organisasjonen og tar organisasjonen ut av dem (de virker videre i de andre).

\set QUIET on
\set ON_ERROR_STOP on

create schema test;
grant usage on schema test to public;
create function test.er(_faktisk anycompatible, _forventet anycompatible, _hva text) returns void language plpgsql as $$
begin
  if _faktisk is distinct from _forventet then
    raise exception 'FEIL %: fikk %, forventet %', _hva, _faktisk, _forventet;
  end if;
end $$;
create function test.feiler(_sql text, _kode text) returns void language plpgsql as $$
begin
  begin
    execute _sql;
  exception when others then
    if sqlstate = _kode then return; end if;
    raise exception 'Forventet % men fikk % (%) fra: %', _kode, sqlstate, sqlerrm, _sql;
  end;
  raise exception 'Forventet feil % fra: %', _kode, _sql;
end $$;
-- Utfordringen til en verifikator (PKCE, S256): base64url av SHA-256, uten =.
create function test.utfordring(_v text) returns text language sql immutable as $$
  select rtrim(translate(encode(sha256(convert_to(_v, 'UTF8')), 'base64'), '+/', '-_'), '=')
$$;
-- Kobler til én gang for brukeren (kode og bytte), og gir tilkoblingen.
create function test.koble_til(_bruker uuid, _org uuid, _nr int) returns uuid language plpgsql as $$
declare
  _id uuid;
begin
  perform set_config('app.bruker_id', _bruker::text, false);
  perform faktura.oauth_lag_kode(sha256(convert_to('mange-' || _nr, 'UTF8')), 'akk_AAAAAAAAAAAAAAAAAAAAAA', array[_org], array['faktura:les'],
    'https://app.test/api/mcp', 'https://claude.ai/api/mcp/auth_callback', test.utfordring('v'));
  perform set_config('app.bruker_id', '', false);
  select b.tilkobling_id into _id
    from faktura.oauth_bytt_kode(sha256(convert_to('mange-' || _nr, 'UTF8')), 'akk_AAAAAAAAAAAAAAAAAAAAAA',
                                 'https://claude.ai/api/mcp/auth_callback', test.utfordring('v'), null,
                                 sha256(convert_to('mange-t-' || _nr, 'UTF8')), sha256(convert_to('mange-f-' || _nr, 'UTF8'))) b;
  return _id;
end $$;
grant execute on all functions in schema test to public;

\c :api
select id as u_eier from faktura.registrer_bruker('uid-mcp-eier', 'mcp-eier@test.no', 'Eva Eier') \gset
select id as u_regn from faktura.registrer_bruker('uid-mcp-regn', 'mcp-regn@test.no', 'Rolf Regnskap') \gset
select id as u_annen from faktura.registrer_bruker('uid-mcp-annen', 'mcp-annen@test.no', 'Anne Annen') \gset
select id as u_flere from faktura.registrer_bruker('uid-mcp-flere', 'mcp-flere@test.no', 'Frida Flere') \gset
-- Kontoene er godkjent av plattformadministratoren (0043_kontogodkjenning.sql).
\c :migrator
update faktura.brukere set status = 'godkjent' where id in (:'u_eier', :'u_regn', :'u_annen', :'u_flere');
\c :api

select set_config('app.bruker_id', :'u_eier', false);
select id as org_a from faktura.opprett_organisasjon('KI AS', '315000025') \gset
select faktura.inviter_medlem(:'org_a', 'mcp-regn@test.no', 'regnskap') as lenke \gset
select set_config('app.bruker_id', :'u_regn', false);
select faktura.aksepter_invitasjon(:'lenke');
select set_config('app.bruker_id', :'u_annen', false);
select id as org_b from faktura.opprett_organisasjon('Annet AS', '315000033') \gset
-- Frida er regnskapsfører i KI AS (Evas) og administrator i Tredje AS (Annes).
select id as org_c from faktura.opprett_organisasjon('Tredje AS', '315000068') \gset
select faktura.inviter_medlem(:'org_c', 'mcp-flere@test.no', 'admin') as lenke_c \gset
select set_config('app.bruker_id', :'u_eier', false);
select faktura.inviter_medlem(:'org_a', 'mcp-flere@test.no', 'regnskap') as lenke_a \gset
select set_config('app.bruker_id', :'u_flere', false);
select faktura.aksepter_invitasjon(:'lenke_c');
select faktura.aksepter_invitasjon(:'lenke_a');
select set_config('app.bruker_id', '', false);

-- ---------------------------------------------------------------------------
-- Tilbakeadressene
-- ---------------------------------------------------------------------------
select test.er(faktura.oauth_gyldig_tilbakeadresse('https://claude.ai/api/mcp/auth_callback'), true, 'https');
select test.er(faktura.oauth_gyldig_tilbakeadresse('https://chatgpt.com/connector_platform_oauth_redirect'), true, 'https 2');
select test.er(faktura.oauth_gyldig_tilbakeadresse('http://localhost:33418/callback'), true, 'localhost');
select test.er(faktura.oauth_gyldig_tilbakeadresse('http://127.0.0.1:8080'), true, '127.0.0.1');
select test.er(faktura.oauth_gyldig_tilbakeadresse('http://[::1]/cb'), true, '::1');
select test.er(faktura.oauth_gyldig_tilbakeadresse('cursor://anysphere.cursor-mcp/oauth/callback'), true, 'eget skjema');
select test.er(faktura.oauth_gyldig_tilbakeadresse('http://example.com/cb'), false, 'http til en annen maskin');
select test.er(faktura.oauth_gyldig_tilbakeadresse('http://localhost.example.com/cb'), false, 'localhost som del av et navn');
select test.er(faktura.oauth_gyldig_tilbakeadresse('https://claude.ai/cb#x'), false, 'fragment');
select test.er(faktura.oauth_gyldig_tilbakeadresse('https://evil@claude.ai/cb'), false, 'brukernavn i adressen');
select test.er(faktura.oauth_gyldig_tilbakeadresse('javascript://alert(1)'), false, 'javascript');
select test.er(faktura.oauth_gyldig_tilbakeadresse('data:/text'), false, 'data');
select test.er(faktura.oauth_gyldig_tilbakeadresse('https:///sti'), false, 'uten vert');
select test.er(faktura.oauth_gyldig_tilbakeadresse('https://claude.ai/ cb'), false, 'mellomrom');
select test.er(faktura.oauth_gyldige_tilbakeadresser('{}'), false, 'ingen adresser');
select test.er(faktura.oauth_uten_port('http://127.0.0.1:8080/cb'), 'http://127.0.0.1/cb', 'porten til maskinen selv teller ikke');
select test.er(faktura.oauth_uten_port('http://localhost:33418'), 'http://localhost', 'localhost uten port');
select test.er(faktura.oauth_uten_port('https://claude.ai:8443/cb'), 'https://claude.ai:8443/cb', 'porten teller ellers');

-- ---------------------------------------------------------------------------
-- Registreringen
-- ---------------------------------------------------------------------------
select faktura.oauth_registrer_klient('akk_AAAAAAAAAAAAAAAAAAAAAA', ' Claude ', 'https://claude.ai',
  array['https://claude.ai/api/mcp/auth_callback'], 'none', null);
select faktura.oauth_registrer_klient('akk_BBBBBBBBBBBBBBBBBBBBBB', 'Med hemmelighet', null,
  array['https://b.example/cb', 'http://127.0.0.1:33418/callback'], 'client_secret_post', sha256('hemmelighet-b'));
select test.feiler($$select faktura.oauth_registrer_klient('akk_CCCCCCCCCCCCCCCCCCCCCC', 'X', null, array['http://evil.example/cb'], 'none', null)$$, 'FA400');
select test.feiler($$select faktura.oauth_registrer_klient('akk_CCCCCCCCCCCCCCCCCCCCCC', 'X', null, array['https://x.example/cb'], 'client_secret_post', null)$$, '23514');
select test.feiler($$select faktura.oauth_registrer_klient('akk_CCCCCCCCCCCCCCCCCCCCCC', 'X', null, array['https://x.example/cb'], 'none', sha256('x'))$$, '23514');
select test.feiler($$select faktura.oauth_registrer_klient('feil-id', 'X', null, array['https://x.example/cb'], 'none', null)$$, '23514');
select test.feiler($$select faktura.oauth_registrer_klient('akk_CCCCCCCCCCCCCCCCCCCCCC', ' ', null, array['https://x.example/cb'], 'none', null)$$, '23514');
select test.feiler($$select faktura.oauth_registrer_klient('akk_CCCCCCCCCCCCCCCCCCCCCC', 'X', 'http://x.example', array['https://x.example/cb'], 'none', null)$$, '23514');
select test.feiler($$select faktura.oauth_registrer_klient('akk_AAAAAAAAAAAAAAAAAAAAAA', 'Lik', null, array['https://x.example/cb'], 'none', null)$$, '23505');
select test.er((select navn || '|' || autentisering || '|' || tilbakeadresser[1] from faktura.oauth_klient('akk_AAAAAAAAAAAAAAAAAAAAAA')),
               'Claude|none|https://claude.ai/api/mcp/auth_callback', 'klienten slås opp');
select test.er((select count(*)::int from faktura.oauth_klient('akk_ZZZZZZZZZZZZZZZZZZZZZZ')), 0, 'ukjent klient');
select test.er(faktura.oauth_sjekk_hemmelighet('akk_BBBBBBBBBBBBBBBBBBBBBB', sha256('hemmelighet-b')), true, 'riktig hemmelighet');
select test.er(faktura.oauth_sjekk_hemmelighet('akk_BBBBBBBBBBBBBBBBBBBBBB', sha256('feil')), false, 'feil hemmelighet');
select test.er(faktura.oauth_sjekk_hemmelighet('akk_AAAAAAAAAAAAAAAAAAAAAA', sha256('x')), false, 'klient uten hemmelighet');

-- En klient som ikke er brukt etter et døgn, slettes når en ny registrerer seg.
select faktura.oauth_registrer_klient('akk_GGGGGGGGGGGGGGGGGGGGGG', 'Gammel', null, array['https://g.example/cb'], 'none', null);
\c :migrator
update faktura.oauth_klienter set opprettet = now() - interval '2 days' where id = 'akk_GGGGGGGGGGGGGGGGGGGGGG';
\c :api
select faktura.oauth_registrer_klient('akk_HHHHHHHHHHHHHHHHHHHHHH', 'Ny', null, array['https://h.example/cb'], 'none', null);
select test.er((select count(*)::int from faktura.oauth_klient('akk_GGGGGGGGGGGGGGGGGGGGGG')), 0, 'den gamle ubrukte er slettet');
select test.er((select count(*)::int from faktura.oauth_klient('akk_BBBBBBBBBBBBBBBBBBBBBB')), 1, 'de nye er der');

-- Tabellene er stengt (tilkoblingene bare navnet, for revisjonsloggen).
select test.feiler('select * from faktura.oauth_klienter', '42501');
select test.feiler('select * from faktura.oauth_koder', '42501');
select test.feiler('select * from faktura.oauth_tokener', '42501');
select test.feiler('select * from faktura.oauth_tilkoblinger', '42501');
select test.feiler('select tilganger from faktura.oauth_tilkoblinger', '42501');
select test.feiler('select * from faktura.oauth_tilkobling_organisasjoner', '42501');
select test.feiler($$insert into faktura.oauth_klienter (id, navn, tilbakeadresser, autentisering) values ('akk_DDDDDDDDDDDDDDDDDDDDDD', 'x', array['https://x.example/cb'], 'none')$$, '42501');

-- ---------------------------------------------------------------------------
-- Godkjenningen (innlogget)
-- ---------------------------------------------------------------------------
\set kl 'akk_AAAAAAAAAAAAAAAAAAAAAA'
\set cb 'https://claude.ai/api/mcp/auth_callback'
\set res 'https://app.test/api/mcp'
select test.utfordring('verifikator-1-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx') as u1 \gset

-- Uten innlogget bruker, til en annen tilbakeadresse, med ukjente tilganger eller i en organisasjon
-- brukeren ikke er med i: nei.
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA403');
select set_config('app.bruker_id', :'u_eier', false);
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), 'akk_ZZZZZZZZZZZZZZZZZZZZZZ', array[%L]::uuid[], array['faktura:les'], %L, %L, %L)$$, :'org_a', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les'], %L, 'https://evil.example/cb', %L)$$, :'kl', :'org_a', :'res', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:utkast'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les', 'admin'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les'], %L, %L, 'kort')$$, :'kl', :'org_a', :'res', :'cb'), '23514');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les'], %L, %L, %L)$$, :'kl', :'org_b', :'res', :'cb', :'u1'), 'FA403');
-- Regnskapsføreren kan lese, men ikke lage utkast.
select set_config('app.bruker_id', :'u_regn', false);
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les', 'faktura:utkast'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA403');
select faktura.oauth_lag_kode(sha256('kode-regn'), :'kl', array[:'org_a']::uuid[], array['faktura:les', 'rapporter:les'], :'res', :'cb', :'u1');
-- Til maskinen selv kan porten være en annen enn den som ble registrert, men ikke stien.
select faktura.oauth_lag_kode(sha256('kode-port'), 'akk_BBBBBBBBBBBBBBBBBBBBBB', array[:'org_a']::uuid[], array['faktura:les'], :'res', 'http://127.0.0.1:51234/callback', :'u1');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), 'akk_BBBBBBBBBBBBBBBBBBBBBB', array[%L]::uuid[], array['faktura:les'], %L, 'http://127.0.0.1:51234/annen', %L)$$, :'org_a', :'res', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), 'akk_BBBBBBBBBBBBBBBBBBBBBB', array[%L]::uuid[], array['faktura:les'], %L, 'https://b.example:8443/cb', %L)$$, :'org_a', :'res', :'u1'), 'FA400');

-- Eieren godkjenner lesing og utkast.
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-1'), :'kl', array[:'org_a']::uuid[], array['faktura:utkast', 'faktura:les', 'faktura:les'], :'res', :'cb', :'u1');

-- ---------------------------------------------------------------------------
-- Koden byttes mot tokener (uten innlogget bruker)
-- ---------------------------------------------------------------------------
select set_config('app.bruker_id', '', false);
-- Feil verifikator: ingen tokener, og koden er brukt opp.
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-regn'), :'kl', :'cb', test.utfordring('feil'), null, sha256('t-x'), sha256('f-x'))), 0, 'feil verifikator');
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-regn'), :'kl', :'cb', :'u1', null, sha256('t-x'), sha256('f-x'))), 0, 'koden er brukt opp');
-- Feil klient, tilbakeadresse eller ressurs, eller ukjent kode: ingen tokener.
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('ukjent'), :'kl', :'cb', :'u1', null, sha256('t-x'), sha256('f-x'))), 0, 'ukjent kode');
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-1'), 'akk_BBBBBBBBBBBBBBBBBBBBBB', :'cb', :'u1', null, sha256('t-x'), sha256('f-x'))), 0, 'annen klient');
-- (Det forsøket brukte opp koden; en ny godkjenning gir en ny.)
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-2'), :'kl', array[:'org_a']::uuid[], array['faktura:les', 'faktura:utkast'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-2'), :'kl', 'https://claude.ai/annen', :'u1', null, sha256('t-x'), sha256('f-x'))), 0, 'annen tilbakeadresse');
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-3'), :'kl', array[:'org_a']::uuid[], array['faktura:les', 'faktura:utkast'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-3'), :'kl', :'cb', :'u1', 'https://annen.test/api/mcp', sha256('t-x'), sha256('f-x'))), 0, 'annen ressurs');
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-4'), :'kl', array[:'org_a']::uuid[], array['faktura:les', 'faktura:utkast'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);

-- Riktig: en tilkobling med tilgangene (sortert, uten dobbel), og tokenene virker.
select tilkobling_id as t1, array_to_string(tilganger, ',') as tg1
  from faktura.oauth_bytt_kode(sha256('kode-4'), :'kl', :'cb', :'u1', :'res', sha256('tilgang-1'), sha256('fornyelse-1')) \gset
select test.er(:'tg1', 'faktura:les,faktura:utkast', 'tilgangene');
select test.er((select bruker_id::text || '|' || array_to_string(org_ider, ',') || '|' || klient_navn || '|' || ressurs from faktura.oauth_bruk_token(sha256('tilgang-1'))),
               :'u_eier' || '|' || :'org_a' || '|Claude|' || :'res', 'tilgangstokenet slås opp');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('fornyelse-1'))), 0, 'fornyelsestokenet er ikke et tilgangstoken');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('ukjent'))), 0, 'ukjent token');

-- Koden en gang til: ingen tokener, og tilkoblingen den ga, kobles fra.
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-4'), :'kl', :'cb', :'u1', :'res', sha256('t-y'), sha256('f-y'))), 0, 'koden igjen');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-1'))), 0, 'koden igjen kobler fra');

-- En ny tilkobling for resten av testene.
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-5'), :'kl', array[:'org_a']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as t2 from faktura.oauth_bytt_kode(sha256('kode-5'), :'kl', :'cb', :'u1', null, sha256('tilgang-2'), sha256('fornyelse-2')) \gset
select test.er((select array_to_string(tilganger, ',') from faktura.oauth_bruk_token(sha256('tilgang-2'))), 'faktura:les', 'bare lesing');

-- ---------------------------------------------------------------------------
-- Fornyelsen
-- ---------------------------------------------------------------------------
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-2'), 'akk_BBBBBBBBBBBBBBBBBBBBBB', sha256('t-z'), sha256('f-z'))), 0, 'annen klient fornyer ikke');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('tilgang-2'), :'kl', sha256('t-z'), sha256('f-z'))), 0, 'et tilgangstoken fornyer ikke');
select test.er((select tilkobling_id from faktura.oauth_forny(sha256('fornyelse-2'), :'kl', sha256('tilgang-3'), sha256('fornyelse-3'))), :'t2'::uuid, 'fornyet');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-3'))), 1, 'det nye tilgangstokenet virker');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-2'))), 1, 'det gamle virker til det utløper');
-- Et utløpt tilgangstoken virker ikke.
\c :migrator
update faktura.oauth_tokener set utloper = now() - interval '1 second' where hash = sha256('tilgang-2');
\c :api
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-2'))), 0, 'utløpt tilgangstoken');
-- Det byttede fornyelsestokenet igjen: tilkoblingen kobles fra.
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-2'), :'kl', sha256('t-w'), sha256('f-w'))), 0, 'brukt fornyelse igjen');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-3'))), 0, 'brukt fornyelse kobler fra');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-3'), :'kl', sha256('t-v'), sha256('f-v'))), 0, 'og den nye fornyelsen virker ikke');

-- ---------------------------------------------------------------------------
-- Listen, frakoblingen og tilbakekallingen
-- ---------------------------------------------------------------------------
-- Eieren og regnskapsføreren kobler til hver sin; regnskapsføreren ser bare sin egen, eieren begge.
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_lag_kode(sha256('kode-e'), :'kl', array[:'org_a']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', :'u_regn', false);
select faktura.oauth_lag_kode(sha256('kode-r'), :'kl', array[:'org_a']::uuid[], array['faktura:les', 'rapporter:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as te from faktura.oauth_bytt_kode(sha256('kode-e'), :'kl', :'cb', :'u1', null, sha256('tilgang-e'), sha256('fornyelse-e')) \gset
select tilkobling_id as tr from faktura.oauth_bytt_kode(sha256('kode-r'), :'kl', :'cb', :'u1', null, sha256('tilgang-r'), sha256('fornyelse-r')) \gset
select test.er((select count(*)::int from faktura.oauth_tilkoblinger_liste()), 0, 'uten innlogget bruker: ingen');

select set_config('app.bruker_id', :'u_regn', false);
select test.er((select string_agg(klient_navn || ':' || egen || ':' || array_to_string(tilganger, '+'), ',') from faktura.oauth_tilkoblinger_liste()),
               'Claude:true:faktura:les+rapporter:les', 'regnskapsføreren ser sin egen');
select test.feiler(format('select faktura.oauth_trekk(%L)', :'te'), 'FA404');
select set_config('app.bruker_id', :'u_annen', false);
select test.er((select count(*)::int from faktura.oauth_tilkoblinger_liste()), 0, 'andre ser ingen');
select test.feiler(format('select faktura.oauth_trekk(%L)', :'tr'), 'FA404');
select set_config('app.bruker_id', :'u_eier', false);
select test.er((select string_agg(bruker_navn || ':' || egen, ',' order by bruker_navn) from faktura.oauth_tilkoblinger_liste()),
               'Eva Eier:true,Rolf Regnskap:false', 'eieren ser begge (de frakoblede er borte)');
-- Navnet på assistenten kan leses for revisjonsloggen.
select test.er((select klient_navn from faktura.oauth_tilkoblinger where id = :'tr'), 'Claude', 'navnet for loggen');

-- Eieren kobler fra regnskapsførerens; den virker ikke lenger, og det er trygt å gjøre det igjen.
select faktura.oauth_trekk(:'tr');
select faktura.oauth_trekk(:'tr');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-r'))), 0, 'frakoblet');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-r'), :'kl', sha256('t-u'), sha256('f-u'))), 0, 'frakoblet fornyer ikke');
select test.er((select count(*)::int from faktura.oauth_tilkoblinger_liste()), 1, 'bare eierens igjen');

-- Klienten trekker tilbake eierens token (RFC 7009): en annen klient gjør ingenting, klienten selv
-- kobler fra.
select set_config('app.bruker_id', '', false);
select faktura.oauth_tilbakekall(sha256('fornyelse-e'), 'akk_BBBBBBBBBBBBBBBBBBBBBB');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-e'))), 1, 'annen klient trekker ikke tilbake');
select faktura.oauth_tilbakekall(sha256('ukjent'), :'kl');
select faktura.oauth_tilbakekall(sha256('fornyelse-e'), :'kl');
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-e'))), 0, 'tilbakekalt');

-- ---------------------------------------------------------------------------
-- Revisjonsloggen
-- ---------------------------------------------------------------------------
\c :migrator
select test.er((select string_agg(handling || ':' || (bruker_id = :'u_regn') || ':' || (org_id = :'org_a') || ':' || (rad_id = :'tr'), ',' order by tid, handling desc)
                  from faktura.revisjonslogg where tabell = 'oauth_tilkobling_organisasjoner' and mcp_tilkobling = :'tr'),
               'INSERT:true:true:true,UPDATE:false:true:true', 'tilkoblingen i loggen: laget av regnskapsføreren, koblet fra av eieren');
select test.er((select (endring -> 'fjernet_av' ->> 'til')::uuid from faktura.revisjonslogg
                 where tabell = 'oauth_tilkobling_organisasjoner' and mcp_tilkobling = :'tr' and handling = 'UPDATE'), :'u_eier'::uuid, 'hvem som koblet fra');
select test.er((select endring ->> 'klient_navn' || '|' || (endring -> 'tilganger')::text from faktura.revisjonslogg
                 where tabell = 'oauth_tilkobling_organisasjoner' and mcp_tilkobling = :'tr' and handling = 'INSERT'),
               'Claude|["faktura:les", "rapporter:les"]', 'assistenten og tilgangene i loggen');
select test.er((select count(*)::int from faktura.revisjonslogg where tabell = 'oauth_tilkoblinger' and mcp_tilkobling = :'tr'), 0,
               'ingen linjer uten organisasjon');
\c :api
-- En endring gjort gjennom en tilkobling står på brukeren og tilkoblingen.
select set_config('app.bruker_id', :'u_eier', false);
select set_config('app.mcp_tilkobling', :'te', false);
insert into faktura.kunder (org_id, navn) values (:'org_a', 'Kunde fra assistenten') returning id as kunde_ki \gset
select set_config('app.mcp_tilkobling', '', false);
\c :migrator
select test.er((select bruker_id::text || '|' || mcp_tilkobling::text from faktura.revisjonslogg
                 where tabell = 'kunder' and rad_id = :'kunde_ki' and handling = 'INSERT'),
               :'u_eier' || '|' || :'te', 'kunden laget gjennom assistenten');

-- ---------------------------------------------------------------------------
-- Flere organisasjoner i én tilkobling
-- ---------------------------------------------------------------------------
\c :api
select set_config('app.bruker_id', :'u_flere', false);
-- Ingen organisasjoner, for mange, eller én hun ikke er med i: nei.
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, '{}'::uuid[], array['faktura:les'], %L, %L, %L)$$, :'kl', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, null, array['faktura:les'], %L, %L, %L)$$, :'kl', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array(select gen_random_uuid() from generate_series(1, 101)), array['faktura:les'], %L, %L, %L)$$,
                          :'kl', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L, %L]::uuid[], array['faktura:les'], %L, %L, %L)$$, :'kl', :'org_a', :'org_b', :'res', :'cb', :'u1'), 'FA403');
-- Utkast: ikke i KI AS alene (regnskapsfører), men sammen med Tredje AS (administrator).
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('k0'), %L, array[%L]::uuid[], array['faktura:les', 'faktura:utkast'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA403');
select faktura.oauth_lag_kode(sha256('kode-f1'), :'kl', array[:'org_c', :'org_a', :'org_c']::uuid[], array['faktura:les', 'faktura:utkast'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as tf1 from faktura.oauth_bytt_kode(sha256('kode-f1'), :'kl', :'cb', :'u1', null, sha256('tilgang-f1'), sha256('fornyelse-f1')) \gset
-- Tokenet gjelder begge, etter navnet, og hver én gang.
select test.er((select array_to_string(org_ider, ',') from faktura.oauth_bruk_token(sha256('tilgang-f1'))), :'org_a' || ',' || :'org_c', 'begge organisasjonene');

-- Frida ser begge; Eva (eier av KI AS) og Anne (eier av Tredje AS) bare sin, og Rolf (regnskapsfører i
-- KI AS) ingen.
select set_config('app.bruker_id', :'u_flere', false);
select test.er((select string_agg(o ->> 'navn', ',' order by o ->> 'navn') from faktura.oauth_tilkoblinger_liste() l, jsonb_array_elements(l.organisasjoner) o
                 where l.id = :'tf1'), 'KI AS,Tredje AS', 'Frida ser begge');
select set_config('app.bruker_id', :'u_eier', false);
select test.er((select string_agg(o ->> 'navn', ',') from faktura.oauth_tilkoblinger_liste() l, jsonb_array_elements(l.organisasjoner) o
                 where l.id = :'tf1'), 'KI AS', 'Eva ser bare KI AS');
select set_config('app.bruker_id', :'u_annen', false);
select test.er((select string_agg(o ->> 'navn', ',') from faktura.oauth_tilkoblinger_liste() l, jsonb_array_elements(l.organisasjoner) o
                 where l.id = :'tf1'), 'Tredje AS', 'Anne ser bare Tredje AS');
select test.er((select klient_navn from faktura.oauth_tilkoblinger where id = :'tf1'), 'Claude', 'navnet for loggen i Tredje AS');
select set_config('app.bruker_id', :'u_regn', false);
select test.er((select count(*)::int from faktura.oauth_tilkoblinger_liste() where id = :'tf1'), 0, 'Rolf ser den ikke');
select test.er((select count(*)::int from faktura.oauth_tilkoblinger where id = :'tf1'), 0, 'og ikke navnet');
select test.feiler(format('select faktura.oauth_trekk(%L)', :'tf1'), 'FA404');

-- Eva tar KI AS ut: tilkoblingen virker videre i Tredje AS. Det er trygt å gjøre det igjen.
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_trekk(:'tf1');
select faktura.oauth_trekk(:'tf1');
select test.er((select count(*)::int from faktura.oauth_tilkoblinger_liste() where id = :'tf1'), 0, 'Eva ser den ikke lenger');
select test.er((select klient_navn from faktura.oauth_tilkoblinger where id = :'tf1'), 'Claude', 'men navnet står i loggen hennes');
select set_config('app.bruker_id', '', false);
select test.er((select array_to_string(org_ider, ',') from faktura.oauth_bruk_token(sha256('tilgang-f1'))), :'org_c', 'bare Tredje AS igjen');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-f1'), :'kl', sha256('tilgang-f2'), sha256('fornyelse-f2'))), 1,
               'fornyes for Tredje AS');
select set_config('app.bruker_id', :'u_flere', false);
select test.er((select string_agg(o ->> 'navn', ',') from faktura.oauth_tilkoblinger_liste() l, jsonb_array_elements(l.organisasjoner) o
                 where l.id = :'tf1'), 'Tredje AS', 'Frida ser at KI AS er tatt ut');
-- Anne tar Tredje AS ut: da er ingen igjen, og tilkoblingen er koblet fra.
select set_config('app.bruker_id', :'u_annen', false);
select faktura.oauth_trekk(:'tf1');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-f2'))), 0, 'ingen organisasjoner igjen');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-f2'), :'kl', sha256('t-f'), sha256('f-f'))), 0, 'og den fornyes ikke');

-- Frida kobler fra sin egen: alle organisasjonene på én gang.
select set_config('app.bruker_id', :'u_flere', false);
select faktura.oauth_lag_kode(sha256('kode-f3'), :'kl', array[:'org_a', :'org_c']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as tf3 from faktura.oauth_bytt_kode(sha256('kode-f3'), :'kl', :'cb', :'u1', null, sha256('tilgang-f3'), sha256('fornyelse-f3')) \gset
select set_config('app.bruker_id', :'u_flere', false);
select faktura.oauth_trekk(:'tf3');
select test.er((select string_agg((x #>> '{organisasjoner,0,navn}') || '+' || (x #>> '{organisasjoner,1,navn}') || ':'
                                  || (x #>> '{organisasjoner,0,fjernet}' is not null) || '+' || (x #>> '{organisasjoner,1,fjernet}' is not null), ','
                                  order by x ->> 'koblet_til')
                  from jsonb_array_elements(faktura.mine_opplysninger() -> 'ki_tilkoblinger') x),
               'KI AS+Tredje AS:true+true,KI AS+Tredje AS:true+true', 'organisasjonene i opplysningene');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-f3'))), 0, 'Frida koblet fra');

\c :migrator
-- Hver organisasjon har sine linjer i loggen: lagt til av Frida, tatt ut av Eva og Anne.
select test.er((select string_agg(o.navn || ':' || r.handling || ':' || b.navn, ',' order by r.handling, o.navn)
                  from faktura.revisjonslogg r join faktura.organisasjoner o on o.id = r.org_id join faktura.brukere b on b.id = r.bruker_id
                 where r.tabell = 'oauth_tilkobling_organisasjoner' and r.mcp_tilkobling = :'tf1'),
               'KI AS:INSERT:Frida Flere,Tredje AS:INSERT:Frida Flere,KI AS:UPDATE:Eva Eier,Tredje AS:UPDATE:Anne Annen', 'loggen til hver organisasjon');
select test.er((select count(*)::int from faktura.oauth_tilkobling_organisasjoner where tilkobling_id = :'tf3' and fjernet_av = :'u_flere' and fjernet_at is not null), 2,
               'Frida koblet fra begge');

-- ---------------------------------------------------------------------------
-- Innsyn og sletting av kontoen
-- ---------------------------------------------------------------------------
\c :api
select set_config('app.bruker_id', :'u_regn', false);
select faktura.oauth_lag_kode(sha256('kode-rs'), :'kl', array[:'org_a']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as trs from faktura.oauth_bytt_kode(sha256('kode-rs'), :'kl', :'cb', :'u1', null, sha256('tilgang-rs'), sha256('fornyelse-rs')) \gset
select set_config('app.bruker_id', :'u_regn', false);
select faktura.oauth_lag_kode(sha256('kode-rs2'), :'kl', array[:'org_a']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
-- Opplysningene viser begge tilkoblingene (den frakoblede også), uten tokenene.
select test.er((select string_agg((x ->> 'assistent') || ':' || (x #>> '{organisasjoner,0,navn}') || ':' || (x ->> 'koblet_fra' is not null)
                                  || ':' || (x #>> '{organisasjoner,0,fjernet}' is not null), ',' order by x ->> 'koblet_til')
                  from jsonb_array_elements(faktura.mine_opplysninger() -> 'ki_tilkoblinger') x),
               'Claude:KI AS:true:true,Claude:KI AS:false:false', 'tilkoblingene i opplysningene');
select test.er((select string_agg(k, ',' order by k) from jsonb_object_keys(faktura.mine_opplysninger() #> '{ki_tilkoblinger,0}') k),
               'assistent,koblet_fra,koblet_til,organisasjoner,sist_brukt,tilganger', 'feltene i opplysningene (ingen tokener)');
select test.er((select string_agg(k, ',' order by k) from jsonb_object_keys(faktura.mine_opplysninger() #> '{ki_tilkoblinger,0,organisasjoner,0}') k),
               'fjernet,lagt_til,navn', 'feltene for organisasjonene');
-- Kontoen slettes: tilkoblingen kobles fra, og tokenene og kodene er borte.
select faktura.slett_min_konto();
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('tilgang-rs'))), 0, 'slettet konto');
select test.er((select count(*)::int from faktura.oauth_bytt_kode(sha256('kode-rs2'), :'kl', :'cb', :'u1', null, sha256('t-rs2'), sha256('f-rs2'))), 0, 'koden er borte');
\c :migrator
select test.er((select (trukket_at is not null) and trukket_av = :'u_regn' from faktura.oauth_tilkoblinger where id = :'trs'), true, 'koblet fra av brukeren');
select test.er((select (fjernet_at is not null) and fjernet_av = :'u_regn' from faktura.oauth_tilkobling_organisasjoner where tilkobling_id = :'trs'), true,
               'og tatt ut av organisasjonen');
select test.er((select count(*)::int from faktura.oauth_tokener where tilkobling_id = :'trs'), 0, 'tokenene slettet');
select test.er((select count(*)::int from faktura.oauth_koder where bruker_id = :'u_regn'), 0, 'kodene slettet');

-- ---------------------------------------------------------------------------
-- Høyst 20 tilkoblinger per bruker
-- ---------------------------------------------------------------------------
\c :api
select test.er((select count(*)::int from generate_series(1, 20) n where test.koble_til(:'u_eier', :'org_a', n) is not null), 20, '20 tilkoblinger');
select set_config('app.bruker_id', :'u_eier', false);
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('kode-21'), %L, array[%L]::uuid[], array['faktura:les'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA409');
-- De frakoblede og utløpte teller ikke.
select faktura.oauth_trekk((select id from faktura.oauth_tilkoblinger_liste() limit 1));
select faktura.oauth_lag_kode(sha256('kode-21'), :'kl', array[:'org_a']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');

-- ---------------------------------------------------------------------------
-- Kontoen og organisasjonen
-- ---------------------------------------------------------------------------
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('mange-t-5'))), 1, 'virker før');
\c :migrator
update faktura.brukere set status = 'avvist' where id = :'u_eier';
\c :api
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('mange-t-5'))), 0, 'avvist konto');
\c :migrator
update faktura.brukere set status = 'godkjent' where id = :'u_eier';
\c :api
select set_config('app.bruker_id', :'u_flere', false);
select faktura.oauth_lag_kode(sha256('kode-f4'), :'kl', array[:'org_a', :'org_c']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select faktura.oauth_lag_kode(sha256('kode-f5'), :'kl', array[:'org_a', :'org_c']::uuid[], array['faktura:les'], :'res', :'cb', :'u1');
select set_config('app.bruker_id', '', false);
select tilkobling_id as tf4 from faktura.oauth_bytt_kode(sha256('kode-f4'), :'kl', :'cb', :'u1', null, sha256('tilgang-f4'), sha256('fornyelse-f4')) \gset
select set_config('app.bruker_id', :'u_eier', false);
select faktura.slett_organisasjon(:'org_a', 'Testen er ferdig');
select set_config('app.bruker_id', '', false);
select test.er((select array_to_string(org_ider, ',') from faktura.oauth_bruk_token(sha256('tilgang-f4'))), :'org_c', 'den andre organisasjonen virker videre');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('fornyelse-f4'), :'kl', sha256('t-f4'), sha256('f-f4'))), 1, 'og fornyes');
select tilkobling_id as tf5 from faktura.oauth_bytt_kode(sha256('kode-f5'), :'kl', :'cb', :'u1', null, sha256('tilgang-f5'), sha256('fornyelse-f5')) \gset
select test.er((select array_to_string(org_ider, ',') from faktura.oauth_bruk_token(sha256('tilgang-f5'))), :'org_c', 'koden gir bare den åpne');
\c :migrator
-- Evas tilkoblinger gjaldt bare den slettede: de virker ikke og teller ikke med i grensen på 20.
select test.er((select count(*)::int from faktura.oauth_tilkoblinger t where t.bruker_id = :'u_eier' and t.trukket_at is null) > 0, true, 'Eva har tilkoblinger');
select test.er((select count(*)::int from faktura.oauth_tilkoblinger t where t.bruker_id = :'u_eier' and faktura.oauth_aktiv(t.id)), 0, 'men ingen som virker');
select test.er((select count(*)::int from faktura.oauth_tilkoblinger t where t.bruker_id = :'u_flere' and faktura.oauth_aktiv(t.id)), 2, 'Fridas virker i Tredje AS');
\c :api
select test.er((select count(*)::int from faktura.oauth_bruk_token(sha256('mange-t-5'))), 0, 'stengt organisasjon');
select test.er((select count(*)::int from faktura.oauth_forny(sha256('mange-f-5'), :'kl', sha256('t-s'), sha256('f-s'))), 0, 'stengt organisasjon fornyer ikke');

\c :migrator
drop schema test cascade;
