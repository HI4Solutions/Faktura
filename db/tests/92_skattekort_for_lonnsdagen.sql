-- Hentingen av endringene i skattekortene (0133_skattekort_for_lonnsdagen.sql): bare workeren ser
-- og skriver dagen endringene sist ble lagt i kø (de slettes ikke), og raden følger organisasjonen
-- når den slettes.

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
select id as u from faktura.registrer_bruker('uid-skhent-eier', 'eier-skhent@test.no') \gset
select set_config('app.bruker_id', :'u', false);
select id as org from faktura.opprett_organisasjon('Skattekorthenting AS') \gset
-- Eieren verken skriver eller ser dagen.
select test.feiler(format($$insert into faktura.skattekort_henting (org_id, planlagt) values (%L, '2027-01-22')$$, :'org'), '42501');
select test.feiler($$select count(*) from faktura.skattekort_henting$$, '42501');

\c :worker
-- Workeren legger inn dagen og flytter den (som planleggingen gjør).
insert into faktura.skattekort_henting (org_id, planlagt) values (:'org', '2027-01-20');
insert into faktura.skattekort_henting (org_id, planlagt) values (:'org', '2027-01-22')
  on conflict (org_id) do update set planlagt = excluded.planlagt;
select test.er((select planlagt from faktura.skattekort_henting where org_id = :'org'), '2027-01-22'::date, 'workeren skriver dagen');
select test.feiler(format($$update faktura.skattekort_henting set planlagt = null where org_id = %L$$, :'org'), '23502');
select test.feiler(format($$delete from faktura.skattekort_henting where org_id = %L$$, :'org'), '42501');

\c :migrator
-- Organisasjonen slettes: dagen følger med.
delete from faktura.organisasjoner where id = :'org';
select test.er((select count(*)::int from faktura.skattekort_henting where org_id = :'org'), 0, 'slettet med organisasjonen');

drop schema test cascade;
