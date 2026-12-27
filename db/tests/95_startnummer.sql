-- Startnummeret (0138_startnummer.sql): kan settes til første faktura er utstedt, bare av eier og
-- administrator, og serien går ikke under det når fakturaer slettes. Uten startnummer er alt som før.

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
-- Lager og utsteder en faktura på 100 kroner, og gir ID-en.
create function test.faktura(_org uuid, _kunde uuid) returns uuid language plpgsql as $$
declare id_ uuid;
begin
  insert into faktura.fakturaer (org_id, kunde_id, fakturadato, forfallsdato) values (_org, _kunde, '2027-01-05', '2027-01-19') returning id into id_;
  insert into faktura.faktura_linjer (org_id, faktura_id, rekke, beskrivelse, antall, enhetspris, mva_sats) values (_org, id_, 1, 'Vare', 1, 100, 25);
  perform faktura.utsted(id_);
  return id_;
end $$;
grant execute on all functions in schema test to public;

\c :api
select id as u_eier from faktura.registrer_bruker('uid-start-eier', 'start-eier@test.no', 'Siri Start') \gset
select id as u_fakt from faktura.registrer_bruker('uid-start-fakt', 'start-fakt@test.no', 'Finn Faktura') \gset
select set_config('app.bruker_id', :'u_eier', false);
select id as org from faktura.opprett_organisasjon('Start AS', '315000009') \gset
update faktura.organisasjoner set kontonr = '86011117947', mva_registrert = true, bruk_kid = true where id = :'org';
insert into faktura.kunder (org_id, navn) values (:'org', 'Kunden') returning id as kunde \gset

\c :migrator
insert into faktura.medlemmer (org_id, bruker_id, rolle) values (:'org', :'u_fakt', 'fakturerer');
create view test.serie as select org_id, neste_fakturanummer || '|' || startnummer as s from faktura.nummerserier;
grant select on test.serie to public;

\c :api
-- Grensene og tilgangen.
select set_config('app.bruker_id', :'u_fakt', false);
select test.feiler(format($$select faktura.sett_startnummer(%L, 1000026)$$, :'org'), 'FA403');
select set_config('app.bruker_id', :'u_eier', false);
select test.feiler(format($$select faktura.sett_startnummer(%L, %s)$$, :'org', n), 'FA400') from unnest(array['0', '-5', '9000001', 'null']) n;
select test.er((select s from test.serie where org_id = :'org'), '1|1', 'uendret etter avslagene');

-- Kan endres til første faktura er utstedt.
select faktura.sett_startnummer(:'org', 9000000);
select faktura.sett_startnummer(:'org', 1000026);
select test.er((select s from test.serie where org_id = :'org'), '1000026|1000026', 'startnummeret er satt');
select test.faktura(:'org', :'kunde') as f1 \gset
select test.er((select fakturanummer || '|' || kid from faktura.fakturaer where id = :'f1'), '1000026|' || faktura.kid((select kundenummer from faktura.kunder where id = :'kunde'), 1000026), 'den første fakturaen');
select test.er((select substr(kid, 7, 7) from faktura.fakturaer where id = :'f1'), '1000026', 'hele nummeret er med i KID-en');
select test.feiler(format($$select faktura.sett_startnummer(%L, 5)$$, :'org'), 'FA409');

-- Slettes den eneste fakturaen, fortsetter serien fra startnummeret, og det kan settes på nytt.
select faktura.slett_faktura(:'org', :'f1', 'Prøve');
select test.er((select s from test.serie where org_id = :'org'), '1000026|1000026', 'ikke tilbake til 1');
select test.faktura(:'org', :'kunde') as f1 \gset
select test.faktura(:'org', :'kunde') as f2 \gset
select test.faktura(:'org', :'kunde') as f3 \gset
select test.er((select fakturanummer from faktura.fakturaer where id = :'f3'), 1000028::bigint, 'videre i serien');
select faktura.slett_faktura(:'org', :'f2', 'Midt i serien');
select test.er((select s from test.serie where org_id = :'org'), '1000029|1000026', 'et hull midt i serien flytter ikke noe');
select faktura.slett_faktura(:'org', :'f3', 'Den siste');
select test.er((select s from test.serie where org_id = :'org'), '1000027|1000026', 'fra det høyeste som er igjen');
select faktura.slett_faktura(:'org', :'f1', 'Den siste som er igjen');
select faktura.sett_startnummer(:'org', 500);
select test.er((select s from test.serie where org_id = :'org'), '500|500', 'kan settes på nytt når ingen er igjen');

-- Uten startnummer: som før.
select id as org2 from faktura.opprett_organisasjon('Uten Start AS', '315000017') \gset
update faktura.organisasjoner set kontonr = '86011117947', mva_registrert = true where id = :'org2';
insert into faktura.kunder (org_id, navn) values (:'org2', 'Kunden') returning id as kunde2 \gset
select test.faktura(:'org2', :'kunde2') as a1 \gset
select test.faktura(:'org2', :'kunde2') as a2 \gset
select test.er((select string_agg(fakturanummer::text, ',' order by fakturanummer) from faktura.fakturaer where org_id = :'org2'), '1,2', 'fra 1');
select faktura.slett_faktura(:'org2', :'a2', 'Den siste');
select test.er((select s from test.serie where org_id = :'org2'), '2|1', 'neste er 2');
select faktura.slett_faktura(:'org2', :'a1', 'Den eneste');
select test.er((select s from test.serie where org_id = :'org2'), '1|1', 'tilbake til 1');

\c :migrator
drop schema test cascade;
\echo '  ok'
