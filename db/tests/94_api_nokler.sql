-- Nøkler for andre systemer (0137_api_nokler.sql): bare eier og administrator lager dem, hashen kan
-- ikke leses, og nøkkelen kommer bare til faktureringen i sin egen organisasjon. Den virker ikke når
-- den er trukket tilbake eller organisasjonen er stengt.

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
grant execute on all functions in schema test to public;

\c :api
select id as u_eier from faktura.registrer_bruker('uid-nokkel-eier', 'nokkel-eier@test.no', 'Nora Nøkkel') \gset
select id as u_fakt from faktura.registrer_bruker('uid-nokkel-fakt', 'nokkel-fakt@test.no', 'Finn Faktura') \gset
select id as u_annen from faktura.registrer_bruker('uid-nokkel-annen', 'nokkel-annen@test.no', 'Anne Annen') \gset

select set_config('app.bruker_id', :'u_annen', false);
select id as org_b from faktura.opprett_organisasjon('Annet Foretak AS', '315000017') \gset
insert into faktura.kunder (org_id, navn) values (:'org_b', 'Kunde i B') returning id as kunde_b \gset

select set_config('app.bruker_id', :'u_eier', false);
select id as org_a from faktura.opprett_organisasjon('Nøkkel AS', '315000009') \gset
update faktura.organisasjoner set kontonr = '86011117947', mva_registrert = true where id = :'org_a';
insert into faktura.kunder (org_id, navn, epost) values (:'org_a', 'Kunde i A', 'a@kunde.test') returning id as kunde_a \gset
insert into faktura.ansatte (org_id, fornavn, etternavn, ansatt_fra) values (:'org_a', 'Ansa', 'Ansatt', '2026-01-01');
insert into faktura.beskjeder (org_id, tekst) values (:'org_a', 'Husk møtet');
select faktura.inviter_medlem(:'org_a', 'nokkel-fakt@test.no', 'fakturerer') as lenke \gset
select set_config('app.bruker_id', :'u_fakt', false);
select faktura.aksepter_invitasjon(:'lenke');

-- ---------------------------------------------------------------------------
-- Lage nøkler: bare eier og administrator
-- ---------------------------------------------------------------------------
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'MedSide', 'ak_abcd', sha256('x'))$$, :'org_a'), 'FA403');
select set_config('app.bruker_id', :'u_annen', false);
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'MedSide', 'ak_abcd', sha256('x'))$$, :'org_a'), 'FA403');

select set_config('app.bruker_id', :'u_eier', false);
select faktura.lag_api_nokkel(:'org_a', '  MedSide  ', 'ak_abcd', sha256('hemmelig-nokkel-a')) as n1 \gset
select test.feiler(format($$select faktura.lag_api_nokkel(%L, ' ', 'ak_abcd', sha256('y'))$$, :'org_a'), '23514');
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'Kort', 'ak_abcd', '\x00'::bytea)$$, :'org_a'), '23514');
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'Lik', 'ak_abcd', sha256('hemmelig-nokkel-a'))$$, :'org_a'), '23505');
select test.er((select count(*)::int from faktura.ansatte) + (select count(*)::int from faktura.beskjeder), 2, 'eieren ser den ansatte og beskjeden');
select test.er((select navn || '|' || starter_med || '|' || (sist_brukt is null) || '|' || (opprettet_av = :'u_eier')
                  from faktura.api_nokler where id = :'n1'), 'MedSide|ak_abcd|true|true', 'nøkkelen i listen');

-- Hashen kan ikke leses av noen, og tabellen kan ikke endres direkte.
select test.feiler('select nokkel_hash from faktura.api_nokler', '42501');
select test.feiler('select * from faktura.api_nokler', '42501');
select test.feiler(format($$insert into faktura.api_nokler (org_id, navn, starter_med, nokkel_hash) values (%L, 'x', 'ak_abcd', sha256('z'))$$, :'org_a'), '42501');
select test.feiler(format($$update faktura.api_nokler set trukket_at = null where id = %L$$, :'n1'), '42501');
select test.feiler(format($$delete from faktura.api_nokler where id = %L$$, :'n1'), '42501');
-- Den som fakturerer, og andre organisasjoner, ser dem ikke.
select set_config('app.bruker_id', :'u_fakt', false);
select test.er((select count(*)::int from faktura.api_nokler), 0, 'fakturereren ser ikke nøklene');
select set_config('app.bruker_id', :'u_annen', false);
select test.er((select count(*)::int from faktura.api_nokler), 0, 'andre ser ikke nøklene');
select test.feiler(format($$select faktura.trekk_api_nokkel(%L, %L)$$, :'org_a', :'n1'), 'FA403');
select test.feiler(format($$select faktura.trekk_api_nokkel(%L, %L)$$, :'org_b', :'n1'), 'FA404');

-- ---------------------------------------------------------------------------
-- Bruke nøkkelen
-- ---------------------------------------------------------------------------
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.bruk_api_nokkel(sha256('feil'))), 0, 'ukjent nøkkel');
select test.er((select nokkel_id || '|' || org_id || '|' || navn || '|' || har_faktura from faktura.bruk_api_nokkel(sha256('hemmelig-nokkel-a'))),
               :'n1' || '|' || :'org_a' || '|MedSide|true', 'nøkkelen slås opp');

-- Uten nøkkelen i transaksjonen, og med en ukjent: ingenting.
select test.er((select count(*)::int from faktura.organisasjoner) + (select count(*)::int from faktura.kunder), 0, 'uten nøkkel og bruker');
select set_config('app.api_nokkel', gen_random_uuid()::text, false);
select test.er((select count(*)::int from faktura.organisasjoner) + (select count(*)::int from faktura.kunder), 0, 'ukjent nøkkel-ID');

select set_config('app.api_nokkel', :'n1', false);
select test.er((select string_agg(h || ':' || faktura.kan(:'org_a', h), ' ' order by nr)
                  from unnest(array['les', 'skriv', 'utsted', 'bokfor', 'medlem', 'admin', 'eier', 'personal', 'personal_les', 'regnskap', 'plan', 'noe']) with ordinality x(h, nr)),
               'les:true skriv:true utsted:true bokfor:true medlem:false admin:false eier:false personal:false personal_les:false regnskap:false plan:false noe:false',
               'bare faktureringen');
select test.er((select bool_or(faktura.kan(:'org_b', h)) from unnest(array['les', 'skriv', 'utsted', 'bokfor', 'medlem', 'admin']) h), false, 'ikke andre organisasjoner');
select test.er(faktura.kan(null, 'les'), false, 'uten organisasjon');
select test.er(faktura.kan(:'org_a', null), false, 'uten handling');
select test.er((select string_agg(navn, ',') from faktura.organisasjoner), 'Nøkkel AS', 'ser bare sin egen organisasjon');
select test.er((select string_agg(navn, ',') from faktura.kunder), 'Kunde i A', 'ser bare kundene der');

-- Innstillingene, nøklene, brukerne og personalet er stengt.
update faktura.organisasjoner set kontonr = '86011117947', navn = 'Kapret AS' where id = :'org_a';
select test.er((select navn from faktura.organisasjoner), 'Nøkkel AS', 'kan ikke endre organisasjonen');
select test.feiler(format($$insert into faktura.kontoer (org_id, navn, kontonr) values (%L, 'Min egen', '12345678903')$$, :'org_a'), '42501');
select test.er((select count(*)::int from faktura.api_nokler), 0, 'ser ikke nøklene');
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'Ny', 'ak_abcd', sha256('ny'))$$, :'org_a'), 'FA403');
select test.feiler(format($$select faktura.trekk_api_nokkel(%L, %L)$$, :'org_a', :'n1'), 'FA403');
select test.feiler(format($$select faktura.inviter_medlem(%L, 'inn@test.no', 'admin')$$, :'org_a'), 'FA403');
select test.feiler(format($$select faktura.sett_startnummer(%L, 5)$$, :'org_a'), 'FA403');
select test.er((select count(*)::int from faktura.ansatte) + (select count(*)::int from faktura.beskjeder), 0, 'ser ikke de ansatte og beskjedene');
select test.feiler(format($$insert into faktura.kunder (org_id, navn) values (%L, 'Inn i B')$$, :'org_b'), '42501');
-- En nøkkel sammen med en bruker gir ikke brukerens tilgang.
select set_config('app.bruker_id', :'u_eier', false);
select test.er(faktura.kan(:'org_a', 'admin'), false, 'nøkkelen går foran brukeren');
select set_config('app.bruker_id', '', false);

-- ---------------------------------------------------------------------------
-- Fakturere med nøkkelen
-- ---------------------------------------------------------------------------
insert into faktura.kunder (org_id, navn, epost, ekstern_id) values (:'org_a', 'Legekontoret AS', 'post@legekontor.test', 'kunde-1') returning id as k1 \gset
select test.feiler(format($$insert into faktura.kunder (org_id, navn, ekstern_id) values (%L, 'Samme', 'kunde-1')$$, :'org_a'), '23505');
select test.feiler(format($$insert into faktura.kunder (org_id, navn, ekstern_id) values (%L, 'Tom', '')$$, :'org_a'), '23514');
insert into faktura.fakturaer (org_id, kunde_id, ekstern_id) values (:'org_a', :'k1', 'faktura-1') returning id as f1 \gset
insert into faktura.faktura_linjer (org_id, faktura_id, beskrivelse, antall, enhetspris, mva_sats) values (:'org_a', :'f1', 'Abonnement', 1, 1000, 25);
select test.er((select status || '|' || fakturanummer || '|' || (utstedt_av is null) || '|' || ekstern_id from faktura.utsted(:'f1')), 'utstedt|1|true|faktura-1', 'utstedt med nøkkelen');
select test.feiler(format($$insert into faktura.fakturaer (org_id, kunde_id, ekstern_id) values (%L, %L, 'faktura-1')$$, :'org_a', :'k1'), '23505');
-- ID-en kan ikke byttes på en faktura.
select test.feiler(format($$update faktura.fakturaer set ekstern_id = 'annen' where id = %L$$, :'f1'), '42501');

-- Betaling og refusjon: samme referanse to ganger er samme.
select test.er((select betalt_belop from faktura.registrer_betaling(:'f1', 1000, faktura.i_dag(), null, 'api', 'bet-1')), 1000.00, 'betaling');
select test.er((select betalt_belop from faktura.registrer_betaling(:'f1', 1000, faktura.i_dag(), null, 'api', 'bet-1')), 1000.00, 'samme betaling igjen');
select test.er((select refusjon_belop from faktura.registrer_refusjon(:'f1', 100, faktura.i_dag(), 'Feil', 'api', 'ref-1')), 100.00, 'refusjon');
select test.er((select refusjon_belop from faktura.registrer_refusjon(:'f1', 100, faktura.i_dag(), 'Feil', 'api', 'ref-1')), 100.00, 'samme refusjon igjen');
select test.er((select string_agg(type || ':' || belop || ':' || kilde || ':' || ekstern_ref || ':' || (registrert_av is null), ' ' order by type) from faktura.betalinger where faktura_id = :'f1'),
               'betaling:1000.00:api:bet-1:true refusjon:-100.00:api:ref-1:true', 'betalingene');

-- Kreditnota med ID-en fra det andre systemet.
select test.er((select type || '|' || fakturanummer || '|' || sum_inkl_mva || '|' || ekstern_id from faktura.krediter_ekstern(:'f1', 'kreditnota-1')), 'kreditnota|2|-1250.00|kreditnota-1', 'kreditnota');
select test.er((select status from faktura.fakturaer where id = :'f1'), 'kreditert', 'fakturaen er kreditert');
select test.feiler(format($$select faktura.krediter_ekstern(%L, 'kreditnota-2')$$, :'f1'), 'FA409');

-- ---------------------------------------------------------------------------
-- Revisjonsloggen: nøkkelen står der, aldri hashen
-- ---------------------------------------------------------------------------
\c :migrator
select test.er((select count(*)::int from faktura.revisjonslogg where org_id = :'org_a' and tabell = 'fakturaer' and api_nokkel = :'n1' and bruker_id is null) > 0, true, 'fakturaene er logget på nøkkelen');
select test.er((select count(*)::int from faktura.revisjonslogg where org_id = :'org_a' and tabell = 'api_nokler' and handling = 'INSERT' and bruker_id = :'u_eier' and api_nokkel is null), 1, 'hvem som laget nøkkelen');
select test.er((select count(*)::int from faktura.revisjonslogg where tabell = 'api_nokler' and (endring ? 'nokkel_hash' or endring::text like '%' || encode(sha256('hemmelig-nokkel-a'), 'hex') || '%')), 0, 'hashen er ikke i loggen');
select test.er((select sist_brukt is not null from faktura.api_nokler where id = :'n1'), true, 'sist brukt er satt');
select test.er((select count(*)::int from faktura.revisjonslogg where tabell = 'api_nokler' and handling = 'UPDATE'), 0, 'bruken av nøkkelen logges ikke');

-- ---------------------------------------------------------------------------
-- Trukket tilbake, uten Faktura, og stengt organisasjon
-- ---------------------------------------------------------------------------
\c :api
select set_config('app.bruker_id', :'u_eier', false);
select faktura.lag_api_nokkel(:'org_a', 'Nummer to', 'ak_efgh', sha256('hemmelig-nokkel-b')) as n2 \gset
select faktura.trekk_api_nokkel(:'org_a', :'n1');
select faktura.trekk_api_nokkel(:'org_a', :'n1');  -- igjen: ingen feil
select test.er((select (trukket_at is not null) || '|' || (trukket_av = :'u_eier') from faktura.api_nokler where id = :'n1'), 'true|true', 'trukket tilbake');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.bruk_api_nokkel(sha256('hemmelig-nokkel-a'))), 0, 'trukket nøkkel slås ikke opp');
select set_config('app.api_nokkel', :'n1', false);
select test.er(faktura.kan(:'org_a', 'les'), false, 'trukket nøkkel har ingen tilgang');
select test.er((select count(*)::int from faktura.organisasjoner) + (select count(*)::int from faktura.kunder) + (select count(*)::int from faktura.fakturaer), 0, 'trukket nøkkel ser ingenting');
select set_config('app.api_nokkel', '', false);

-- Høyst ti i bruk.
select set_config('app.bruker_id', :'u_eier', false);
select count(faktura.lag_api_nokkel(:'org_a', 'Nr. ' || i, 'ak_nr' || i, sha256(convert_to('nr' || i, 'UTF8')))) from generate_series(3, 11) i;
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'En for mye', 'ak_mye1', sha256('mye'))$$, :'org_a'), 'FA409');
select set_config('app.bruker_id', '', false);

-- Faktura slått av for organisasjonen.
\c :migrator
update faktura.org_funksjoner set aktiv = false where org_id = :'org_a' and kode = 'faktura';
\c :api
select test.er((select har_faktura from faktura.bruk_api_nokkel(sha256('hemmelig-nokkel-b'))), false, 'Faktura er slått av');
select set_config('app.bruker_id', :'u_eier', false);
select test.feiler(format($$select faktura.lag_api_nokkel(%L, 'Uten Faktura', 'ak_uten', sha256('uten'))$$, :'org_a'), 'FA403');
\c :migrator
update faktura.org_funksjoner set aktiv = true where org_id = :'org_a' and kode = 'faktura';

-- Stenges organisasjonen, virker ingen av nøklene.
\c :api
select set_config('app.bruker_id', :'u_eier', false);
select faktura.slett_organisasjon(:'org_a', 'Testen er ferdig');
select set_config('app.bruker_id', '', false);
select test.er((select count(*)::int from faktura.bruk_api_nokkel(sha256('hemmelig-nokkel-b'))), 0, 'stengt organisasjon: nøkkelen slås ikke opp');
select set_config('app.api_nokkel', :'n2', false);
select test.er(faktura.kan(:'org_a', 'les'), false, 'stengt organisasjon: ingen tilgang');

\c :migrator
drop schema test cascade;
