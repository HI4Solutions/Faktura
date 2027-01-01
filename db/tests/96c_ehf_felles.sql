-- Felles EHF-konto (0151_ehf_felles.sql): nøkkelen lagres kryptert og kan bare leses av workeren.
-- Plattformadministratoren (betrodd) ser resten og setter kvoten og prisen. Et org.nr. kan bare
-- brukes av én organisasjon på kontoen. Bruken telles én gang per dokument, og medlemmene ser
-- organisasjonens bruk denne måneden.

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
select id as u_eier from faktura.registrer_bruker('uid-felles-eier', 'felles-eier@test.no', 'Eva Eier', true) \gset
select id as u_les from faktura.registrer_bruker('uid-felles-les', 'felles-les@test.no', 'Lise Leser', true) \gset
select id as u_fremmed from faktura.registrer_bruker('uid-felles-fremmed', 'felles-fremmed@test.no', 'Frida Fremmed', true) \gset
select id as u_admin from faktura.registrer_bruker('uid-felles-admin', 'felles-admin@test.no', 'Per Plattform', true) \gset
select set_config('app.bruker_id', :'u_eier', false);
select id as org from faktura.opprett_organisasjon('Felles AS', '916000006') \gset
select set_config('app.bruker_id', :'u_fremmed', false);
select id as annen from faktura.opprett_organisasjon('Annen AS', '916000006') \gset

\c :migrator
insert into faktura.medlemmer (org_id, bruker_id, rolle) values (:'org', :'u_les', 'les');

-- Uten nøkkel: kontoen kan ikke velges. Tabellene er stengt for API-et og workeren.
\c :api
select set_config('app.bruker_id', :'u_eier', false);
select test.er(faktura.ehf_felles_tilgjengelig(), false, 'ikke tilgjengelig uten nøkkel');
select test.feiler('select * from faktura.ehf_felles', '42501');
select test.feiler('select * from faktura.ehf_felles_bruk', '42501');
select test.feiler('select faktura.admin_ehf_felles()', 'FA403');
select test.feiler($$select faktura.sett_ehf_felles_nokkel('nokkel-1', '\x0102'::bytea)$$, 'FA403');
select test.feiler('select faktura.sett_ehf_felles_pris(10, 1)', 'FA403');
select test.feiler('select * from faktura.ehf_felles_for_worker()', '42501');
select test.feiler($$select faktura.registrer_ehf_felles_bruk(gen_random_uuid(), 'x', 'ut')$$, '42501');
\c :worker
select test.feiler('select * from faktura.ehf_felles', '42501');
select test.feiler('select * from faktura.ehf_felles_bruk', '42501');

-- Plattformadministratoren legger inn nøkkelen.
\c :api
select set_config('app.bruker_id', :'u_admin', false);
select set_config('app.betrodd', 'on', false);
select test.feiler($$select faktura.sett_ehf_felles_nokkel('', '\x0102'::bytea)$$, 'FA400');
select test.feiler($$select faktura.sett_ehf_felles_nokkel('nokkel-1', null)$$, 'FA400');
select faktura.sett_ehf_felles_nokkel('nokkel-1', '\x0102'::bytea);
select test.er(faktura.admin_ehf_felles() -> 'nokkel' ->> 'nokkel_id', 'nokkel-1', 'nøkkel-ID-en vises');
select test.er(faktura.admin_ehf_felles() -> 'nokkel' ->> 'lagt_inn_av', 'Per Plattform', 'hvem som la den inn');
select test.er(faktura.admin_ehf_felles() ? 'nokkel_kryptert', false, 'aldri hemmeligheten');
select test.er((faktura.admin_ehf_felles() ->> 'kvote')::int, 50, 'kvoten er 50');
select test.er((faktura.admin_ehf_felles() ->> 'pris_over_kvote')::numeric, 3.00, 'prisen er 3 kr');
select test.feiler('select faktura.sett_ehf_felles_pris(-1, 3)', 'FA400');
select test.feiler('select faktura.sett_ehf_felles_pris(50, -0.5)', 'FA400');
select test.feiler('select faktura.sett_ehf_felles_pris(null, 3)', 'FA400');
select faktura.sett_ehf_felles_pris(40, 2.5);
select test.er((faktura.admin_ehf_felles() ->> 'kvote')::int, 40, 'ny kvote');
select test.er((faktura.admin_ehf_felles() ->> 'pris_over_kvote')::numeric, 2.50, 'ny pris');
select set_config('app.betrodd', '', false);

\c :api
select set_config('app.bruker_id', :'u_eier', false);
select test.er(faktura.ehf_felles_tilgjengelig(), true, 'tilgjengelig med nøkkel');

-- Workeren leser nøkkelen og melder feil med den.
\c :worker
select test.er((select nokkel_id from faktura.ehf_felles_for_worker()), 'nokkel-1', 'workeren leser nøkkel-ID-en');
select test.er((select nokkel_kryptert from faktura.ehf_felles_for_worker()), '\x0102'::bytea, 'workeren leser hemmeligheten');
select faktura.ehf_felles_feil('Recommand godtok ikke nøkkelen');
\c :api
select set_config('app.bruker_id', :'u_admin', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.admin_ehf_felles() ->> 'siste_feil', 'Recommand godtok ikke nøkkelen', 'feilen vises');
select set_config('app.betrodd', '', false);
\c :worker
select faktura.ehf_felles_feil(null);

-- Organisasjonen velger den felles kontoen. Et org.nr. kan bare brukes av én organisasjon der.
\c :api
select set_config('app.bruker_id', :'u_eier', false);
insert into faktura.integrasjoner (org_id, type, status, konfig) values (:'org', 'peppol', 'aktiv',
  jsonb_build_object('leverandor', 'recommand', 'konto', 'felles', 'orgnr', '916000006', 'sender', true, 'mottak', true,
                     'felles_status', 'id_sjekk', 'felles_fra', now(), 'selskap_id', 'selskap-1'));
select set_config('app.bruker_id', :'u_fremmed', false);
select test.feiler(format($$insert into faktura.integrasjoner (org_id, type, status, konfig) values (%L, 'peppol', 'aktiv',
  '{"leverandor": "recommand", "konto": "felles", "orgnr": "916000006"}')$$, :'annen'), '23505');
-- Med egen konto går det fint.
insert into faktura.integrasjoner (org_id, type, status, konfig) values (:'annen', 'peppol', 'aktiv',
  '{"leverandor": "recommand", "konto": "egen", "orgnr": "916000006", "selskap_id": "selskap-1"}');
-- Og et selskap hos Recommand hører til én organisasjon på den felles kontoen.
select test.feiler(format($$update faktura.integrasjoner set konfig = '{"konto": "felles", "orgnr": "916000014", "selskap_id": "selskap-1"}'
  where org_id = %L and type = 'peppol'$$, :'annen'), '23505');

-- Venter på ID-sjekken: planlagt én gang, så ikke før ti minutter har gått.
\c :worker
select test.er((select count(*) from faktura.planlegg_ehf_felles(now() - interval '1 hour') o where o = :'org'), 1::bigint, 'planlagt');
select test.er((select count(*) from faktura.planlegg_ehf_felles(now() - interval '55 minutes') o where o = :'org'), 0::bigint, 'ikke igjen før ti minutter');
with p as (select o from faktura.planlegg_ehf_felles(now() - interval '49 minutes') o)
select test.er((select count(*) from p where o = :'org'), 1::bigint, 'igjen etter ti minutter'),
       test.er((select count(*) from p where o = :'annen'), 0::bigint, 'ikke den med egen konto');

-- «Se etter nå» fra appen: høyst én gang i minuttet, og ikke for andre organisasjoner.
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.er(faktura.bestill_ehf_felles_sjekk(:'org'), true, 'bestilt');
select test.er(faktura.bestill_ehf_felles_sjekk(:'org'), false, 'ikke to ganger i minuttet');
select test.feiler(format('select faktura.bestill_ehf_felles_sjekk(%L)', :'annen'), 'FA403');

-- Godkjent: ikke planlagt lenger.
\c :migrator
update faktura.integrasjoner set konfig = konfig || '{"felles_status": "klar"}' where org_id = :'org' and type = 'peppol';
\c :worker
select test.er((select count(*) from faktura.planlegg_ehf_felles(now() + interval '1 day') o where o = :'org'), 0::bigint, 'ikke når den er klar');

-- Har den ventet i over en uke, sjekkes den én gang i døgnet.
\c :migrator
update faktura.integrasjoner
   set konfig = konfig || jsonb_build_object('felles_status', 'id_sjekk', 'felles_fra', now() - interval '8 days', 'felles_sjekket', now() - interval '2 hours')
 where org_id = :'org' and type = 'peppol';
\c :worker
select test.er((select count(*) from faktura.planlegg_ehf_felles(now()) o where o = :'org'), 0::bigint, 'ikke hvert tiende minutt etter en uke');
select test.er((select count(*) from faktura.planlegg_ehf_felles(now() + interval '23 hours') o where o = :'org'), 1::bigint, 'én gang i døgnet');

-- Bruken: hvert dokument telles én gang, i begge retninger.
\c :worker
select faktura.registrer_ehf_felles_bruk(:'org', 'dok-ut-1', 'ut');
select faktura.registrer_ehf_felles_bruk(:'org', 'dok-ut-1', 'ut');
select faktura.registrer_ehf_felles_bruk(:'org', 'dok-ut-2', 'ut');
select faktura.registrer_ehf_felles_bruk(:'org', 'dok-inn-1', 'inn');
select test.feiler($$select faktura.registrer_ehf_felles_bruk(gen_random_uuid(), 'dok-x', 'sidelengs')$$, '23514');
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.er((faktura.ehf_bruk_maaned(:'org') ->> 'ut')::int, 2, 'to sendt');
select test.er((faktura.ehf_bruk_maaned(:'org') ->> 'inn')::int, 1, 'én mottatt');
select test.er((faktura.ehf_bruk_maaned(:'org') ->> 'kvote')::int, 40, 'kvoten følger med');
select test.er(faktura.ehf_bruk_maaned(:'org') ->> 'maaned', to_char(now() at time zone 'Europe/Oslo', 'YYYY-MM'), 'denne måneden');
select set_config('app.bruker_id', :'u_fremmed', false);
select test.feiler(format('select faktura.ehf_bruk_maaned(%L)', :'org'), 'FA403');

-- Forrige måned telles ikke med denne måneden, men vises for plattformadministratoren.
\c :migrator
insert into faktura.ehf_felles_bruk (dokument_id, org_id, retning, tid)
  select 'gammel-' || n, :'org', 'ut', date_trunc('month', now() at time zone 'Europe/Oslo') at time zone 'Europe/Oslo' - interval '1 day'
    from generate_series(1, 45) n;
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.er((faktura.ehf_bruk_maaned(:'org') ->> 'ut')::int, 2, 'forrige måned telles ikke');
select set_config('app.bruker_id', :'u_admin', false);
select set_config('app.betrodd', 'on', false);
select test.er(jsonb_array_length(faktura.admin_ehf_felles() -> 'organisasjoner'), 1, 'én organisasjon på kontoen');
select test.er(faktura.admin_ehf_felles() -> 'organisasjoner' -> 0 ->> 'navn', 'Felles AS', 'navnet');
select test.er(faktura.admin_ehf_felles() -> 'organisasjoner' -> 0 ->> 'status', 'id_sjekk', 'statusen');
select test.er(jsonb_array_length(faktura.admin_ehf_felles() -> 'bruk'), 2, 'to måneder');
select test.er((faktura.admin_ehf_felles() -> 'bruk' -> 0 ->> 'ut')::int, 2, 'denne måneden først');
select test.er((faktura.admin_ehf_felles() -> 'bruk' -> 0 ->> 'over_kvote')::int, 0, 'ingen over kvoten');
select test.er((faktura.admin_ehf_felles() -> 'bruk' -> 1 ->> 'ut')::int, 45, 'forrige måned');
select test.er((faktura.admin_ehf_felles() -> 'bruk' -> 1 ->> 'over_kvote')::int, 5, 'fem over kvoten');
select test.er((faktura.admin_ehf_felles() -> 'bruk' -> 1 ->> 'belop')::numeric, 12.50, 'fem ganger 2,50 kr');
select test.er(jsonb_array_length(faktura.admin_ehf_felles(1) -> 'bruk'), 1, 'bare denne måneden');

-- Ny nøkkel: organisasjonene som fikk feil fordi Recommand ikke godtok den forrige, meldes inn på
-- nytt. De med en annen feil står.
\c :migrator
update faktura.integrasjoner set konfig = konfig || '{"felles_status": "feil", "felles_feil": "ikke tilgjengelig", "felles_feil_nokkel": true}'
 where org_id = :'org' and type = 'peppol';
update faktura.integrasjoner set konfig = konfig || '{"konto": "felles", "orgnr": "927300001", "selskap_id": "c_annen", "felles_status": "feil", "felles_feil": "Recommand: ugyldig"}'
 where org_id = :'annen' and type = 'peppol';
\c :api
select set_config('app.bruker_id', :'u_admin', false);
select set_config('app.betrodd', 'on', false);
select test.er((select array_agg(o) from faktura.sett_ehf_felles_nokkel('nokkel-2', '\x0304'::bytea) o), array[:'org'::uuid], 'bare den med feil nøkkel');
\c :migrator
select test.er((select konfig ->> 'felles_status' from faktura.integrasjoner where org_id = :'org' and type = 'peppol'), 'registrerer', 'meldes inn på nytt');
select test.er((select konfig ->> 'felles_feil' from faktura.integrasjoner where org_id = :'org' and type = 'peppol'), null, 'feilen er borte');
select test.er((select konfig ->> 'felles_status' from faktura.integrasjoner where org_id = :'annen' and type = 'peppol'), 'feil', 'den andre feilen står');
\c :api
select set_config('app.bruker_id', :'u_admin', false);
select set_config('app.betrodd', 'on', false);
select test.er((select count(*) from faktura.sett_ehf_felles_nokkel('nokkel-3', '\x0506'::bytea)), 0::bigint, 'ingen igjen');

-- Uten nøkkel igjen: ikke tilgjengelig, og workeren får ingen nøkkel.
select faktura.fjern_ehf_felles_nokkel();
select test.er(faktura.admin_ehf_felles() -> 'nokkel', 'null'::jsonb, 'nøkkelen er fjernet');
select set_config('app.betrodd', '', false);
select test.er(faktura.ehf_felles_tilgjengelig(), false, 'ikke tilgjengelig uten nøkkel igjen');
\c :worker
select test.er((select nokkel_kryptert from faktura.ehf_felles_for_worker()), null::bytea, 'ingen nøkkel for workeren');

-- Rydd opp, så servertestene starter med standardkvoten og uten organisasjoner på kontoen.
\c :migrator
delete from faktura.ehf_felles_bruk where org_id in (:'org', :'annen');
delete from faktura.integrasjoner where org_id in (:'org', :'annen');
update faktura.ehf_felles set kvote = 50, pris_over_kvote = 3;
drop schema test cascade;
