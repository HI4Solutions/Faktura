-- Organisasjonen ved godkjenningen (0129_organisasjon_ved_godkjenning.sql): når kontoen er godkjent
-- med organisasjonsnummeret, lager API-et organisasjonen for brukeren, med brukeren som eier,
-- verifisert, og med funksjonene i brukerens moduler (ikke administratorens). Bare i et betrodd
-- kall, ikke når nummeret alt er verifisert hos en annen, og ikke uten navn. Godkjennes kontoen på
-- nytt, er det den samme organisasjonen.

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
-- Oppslag forbi radsikkerheten (plattformadministratoren er ikke medlem av organisasjonene).
create function test.org(_id uuid) returns faktura.organisasjoner language sql security definer as $$
  select * from faktura.organisasjoner where id = _id $$;
create function test.antall(_orgnr text) returns int language sql security definer as $$
  select count(*)::int from faktura.organisasjoner where orgnr = _orgnr $$;
create function test.medlemmer(_org uuid) returns text language sql security definer as $$
  select string_agg(m.bruker_id::text || ':' || m.rolle, ',') from faktura.medlemmer m where m.org_id = _org $$;
create function test.nummerserier(_org uuid) returns int language sql security definer as $$
  select count(*)::int from faktura.nummerserier where org_id = _org $$;
grant execute on all functions in schema test to public;

\c :api
-- Plattformadministratoren har ingen moduler (alt), den nye brukeren bare Faktura.
select id as admin from faktura.registrer_bruker('uid-ovg-admin', 'admin-ovg@test.no', 'Ada Admin') \gset
select id as a from faktura.registrer_bruker('uid-ovg-a', 'a-ovg@test.no', 'Anne Ny') \gset
select set_config('app.bruker_id', :'a', false);
select faktura.velg_moduler(array['faktura']);
select faktura.velg_registrering('organisasjon', '316300006', 'Godkjent Med Org AS');

-- Før godkjenningen, og uten et betrodd kall: ingenting.
select set_config('app.bruker_id', :'admin', false);
select test.feiler($$select faktura.opprett_godkjent_organisasjon('$$ || :'a' || $$')$$, 'FA403');
select set_config('app.betrodd', 'on', false);
select test.er((select grunn from faktura.opprett_godkjent_organisasjon(:'a')), 'ikke_godkjent', 'venter fortsatt');
select faktura.behandle_konto(:'a', true);

-- Med oppslaget i Enhetsregisteret: navnet, adressen og mva fra det.
select org_id as o_org_id, ny as o_ny, coalesce(grunn, '-') as o_grunn, verifisering as o_verifisering
  from faktura.opprett_godkjent_organisasjon(:'a',
  '{"orgnr": "316300006", "navn": "Godkjent Med Org AS", "adresse": "Storgata 1", "postnr": "0155", "poststed": "OSLO",
    "mva_registrert": true, "foretaksregisteret": true, "konkurs": false}'::jsonb) \gset
select test.er(:'o_ny'::boolean, true, 'laget nå');
select test.er(:'o_grunn', '-', 'uten grunn');
select test.er(:'o_verifisering', 'verifisert', 'verifisert i svaret');
select test.er((select o.navn || '|' || o.orgnr || '|' || o.type || '|' || o.adresse || '|' || o.postnr || '|' || o.poststed || '|' || o.mva_registrert
                       || '|' || o.foretaksregisteret || '|' || o.verifisering || '|' || o.verifisert_metode || '|' || coalesce(o.maks_fakturaer_mnd::text, '-')
                       || '|' || (o.opprettet_av = :'a')
                  from test.org(:'o_org_id') o),
               'Godkjent Med Org AS|316300006|foretak|Storgata 1|0155|OSLO|true|true|verifisert|kontogodkjenning|-|true', 'organisasjonen');
select test.er(test.medlemmer(:'o_org_id'), :'a' || ':eier', 'bare brukeren, som eier');
select test.er(test.nummerserier(:'o_org_id'), 1, 'nummerserien');
-- Funksjonene i brukerens moduler (Faktura), ikke administratorens (alle).
select test.er(faktura.har_funksjon(:'o_org_id', 'bank'), true, 'Faktura-funksjon');
select test.er(faktura.har_funksjon(:'o_org_id', 'ansatte'), false, 'ikke Personal');

-- På nytt: den samme, ingen ny.
select test.er((select org_id || '|' || ny from faktura.opprett_godkjent_organisasjon(:'a')), :'o_org_id' || '|false', 'den samme');
select test.er(test.antall('316300006'), 1, 'bare én');
select set_config('app.betrodd', '', false);

-- Brukeren ser den, uten vilkårene godtatt, og kan godta dem selv.
select set_config('app.bruker_id', :'a', false);
select test.er((select verifisering || '|' || rolle || '|' || avtaler_godtatt from faktura.mine_organisasjoner where id = :'o_org_id'),
               'verifisert|eier|false', 'i mine organisasjoner');
select faktura.godta_avtaler(:'o_org_id', (select versjon from faktura.avtaler where type = 'vilkar'),
                             (select versjon from faktura.avtaler where type = 'databehandleravtale'));
select test.er((select avtaler_godtatt from faktura.mine_organisasjoner where id = :'o_org_id'), true, 'vilkårene godtatt');
-- Brukeren kan ikke kalle funksjonen selv.
select test.feiler($$select faktura.opprett_godkjent_organisasjon(faktura.bruker_id())$$, 'FA403');
-- Lager brukeren en organisasjon selv, får den fortsatt brukerens moduler.
select id as egen from faktura.opprett_organisasjon('Egen AS', '316300014') \gset
select test.er(faktura.har_funksjon(:'egen', 'ansatte'), false, 'egen: ikke Personal');

-- Uten oppslaget (registeret svarte ikke), eller med et annet nummer: navnet fra registreringen,
-- uten adresse og mva.
select id as b from faktura.registrer_bruker('uid-ovg-b', 'b-ovg@test.no', 'Bjørn Ny') \gset
select set_config('app.bruker_id', :'b', false);
select faktura.velg_registrering('organisasjon', '316300022', 'Fra Registreringen AS');
select set_config('app.bruker_id', :'admin', false);
select set_config('app.betrodd', 'on', false);
select faktura.behandle_konto(:'b', true);
select org_id as ob from faktura.opprett_godkjent_organisasjon(:'b', '{"orgnr": "316300030", "navn": "Feil Nummer AS", "adresse": "X"}'::jsonb) \gset
select test.er((select o.navn || '|' || coalesce(o.adresse, '-') || '|' || coalesce(o.postnr, '-') || '|' || o.mva_registrert || '|' || o.verifisering
                  from test.org(:'ob') o),
               'Fra Registreringen AS|-|-|false|verifisert', 'navnet fra registreringen');

-- Et postnummer som ikke er fire sifre, tas ikke med (heller ikke poststedet).
select id as c from faktura.registrer_bruker('uid-ovg-c', 'c-ovg@test.no', 'Cato Ny') \gset
select set_config('app.bruker_id', :'c', false);
select faktura.velg_registrering('organisasjon', '316300049', 'Rart Postnr AS');
select set_config('app.bruker_id', :'admin', false);
select faktura.behandle_konto(:'c', true);
select org_id as oc from faktura.opprett_godkjent_organisasjon(:'c',
  '{"orgnr": "316300049", "navn": "Rart Postnr AS", "adresse": "Vei 3", "postnr": "12", "poststed": "STED"}'::jsonb) \gset
select test.er((select o.adresse || '|' || coalesce(o.postnr, '-') || '|' || coalesce(o.poststed, '-') from test.org(:'oc') o),
               'Vei 3|-|-', 'uten postnummer');

-- Nummeret er alt verifisert hos en annen: ingen ny, og navnet på den som har det.
select id as d from faktura.registrer_bruker('uid-ovg-d', 'd-ovg@test.no', 'Dag Ny') \gset
select set_config('app.bruker_id', :'d', false);
select faktura.velg_registrering('organisasjon', '316300006', 'Godkjent Med Org AS');
select set_config('app.bruker_id', :'admin', false);
select faktura.behandle_konto(:'d', true);
select test.er((select coalesce(org_id::text, '-') || '|' || navn || '|' || grunn from faktura.opprett_godkjent_organisasjon(:'d')),
               '-|Godkjent Med Org AS|finnes', 'finnes alt');
select test.er(test.antall('316300006'), 1, 'fortsatt bare én');

-- Uten navn (verken registeret eller registreringen): ingen.
select id as e from faktura.registrer_bruker('uid-ovg-e', 'e-ovg@test.no', 'Eva Ny') \gset
select set_config('app.bruker_id', :'e', false);
select faktura.velg_registrering('organisasjon', '316300057');
select set_config('app.bruker_id', :'admin', false);
select faktura.behandle_konto(:'e', true);
select test.er((select grunn from faktura.opprett_godkjent_organisasjon(:'e')), 'uten_navn', 'uten navn');
select test.er(test.antall('316300057'), 0, 'ingen');

-- Godkjent uten organisasjonen (administratoren tok bort haken): ingen.
select id as f from faktura.registrer_bruker('uid-ovg-f', 'f-ovg@test.no', 'Frode Ny') \gset
select set_config('app.bruker_id', :'f', false);
select faktura.velg_registrering('organisasjon', '316300065', 'Uten Haken AS');
select set_config('app.bruker_id', :'admin', false);
select faktura.behandle_konto(:'f', true, null, null, false);
select test.er((select grunn from faktura.opprett_godkjent_organisasjon(:'f')), 'ikke_godkjent', 'uten haken');
select set_config('app.betrodd', '', false);

\c :migrator
drop schema test cascade;
\echo '  ok'
