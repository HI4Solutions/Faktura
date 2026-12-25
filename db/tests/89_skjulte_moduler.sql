-- Skjulte moduler (0130_skjulte_moduler.sql): API-et skriver hvilke moduler som er skjult i
-- installasjonen, og funksjonene i dem er da av for alle organisasjonene, også for workeren og når en
-- funksjon bygger på en funksjon i en skjult modul. Det som er slått på, beholdes, og alt er som før
-- når modulen vises igjen. Bare API-et kan endre listen.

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
select id as u from faktura.registrer_bruker('uid-skjult-eier', 'eier-skjult@test.no') \gset
select set_config('app.bruker_id', :'u', false);
select id as org from faktura.opprett_organisasjon('Skjulte moduler AS', '315000262') \gset

-- Ingen moduler er skjult: organisasjonen har Regnskap.
select test.er((select count(*)::int from faktura.moduler where skjult), 0, 'ingen er skjult');
select test.er(faktura.har_funksjon(:'org', 'regnskap'), true, 'regnskapet er på');
select test.er('regnskap' = any (faktura.org_modulliste(:'org')), true, 'modulen Regnskap er på');

-- Medlemmene kan ikke skjule moduler selv.
select test.feiler($$update faktura.moduler set skjult = true where kode = 'regnskap'$$, '42501');

-- API-et skjuler Regnskap: funksjonen er av, også i mine_organisasjoner, men det som er slått på, står.
select faktura.sett_skjulte_moduler(array['regnskap']);
select test.er((select array_agg(kode order by kode) from faktura.moduler where skjult), array['regnskap'], 'Regnskap er skjult');
select test.er(faktura.har_funksjon(:'org', 'regnskap'), false, 'regnskapet er av');
select test.er(faktura.har_modul(:'org', 'regnskap'), false, 'modulen er av');
select test.er(faktura.org_modulliste(:'org'), array['faktura', 'personal', 'lonn'], 'de andre modulene er på');
select test.er((select 'regnskap' = any (funksjoner) from faktura.mine_organisasjoner where id = :'org'), false, 'ikke i funksjonene');
select test.er((select 'regnskap' = any (moduler) from faktura.mine_organisasjoner where id = :'org'), false, 'ikke i modulene');
select test.er(faktura.har_funksjon(:'org', 'faktura'), true, 'fakturaene er på');
select test.er(faktura.har_funksjon(:'org', 'lonn'), true, 'lønnen er på');
select test.er((select aktiv from faktura.org_funksjoner where org_id = :'org' and kode = 'regnskap'), true, 'regnskapet er fortsatt slått på');

-- Workeren (bakgrunnsjobbene) ser det samme.
\c :worker
select test.er(faktura.har_funksjon(:'org', 'regnskap'), false, 'workeren ser at regnskapet er av');
select test.er(faktura.har_funksjon(:'org', 'faktura'), true, 'og at fakturaene er på');

-- En funksjon som bygger på en funksjon i en skjult modul, er også av: Lønn bygger på ansatte og
-- timer (Personal).
\c :api
select set_config('app.bruker_id', :'u', false);
select faktura.sett_skjulte_moduler(array['personal']);
select test.er(faktura.har_funksjon(:'org', 'ansatte'), false, 'ansatte og timer er av');
select test.er(faktura.har_funksjon(:'org', 'lonn'), false, 'lønnen bygger på dem og er av');
select test.er(faktura.org_modulliste(:'org'), array['faktura', 'regnskap'], 'Regnskap vises igjen, Personal og Lønn ikke');

-- Tom liste: alt er som før.
select faktura.sett_skjulte_moduler('{}');
select test.er((select count(*)::int from faktura.moduler where skjult), 0, 'ingen er skjult igjen');
select test.er(faktura.org_modulliste(:'org'), array['faktura', 'personal', 'lonn', 'regnskap'], 'alle modulene er på igjen');
select faktura.sett_skjulte_moduler(null);
select test.er((select count(*)::int from faktura.moduler where skjult), 0, 'null er som tom liste');

\c :migrator
update faktura.moduler set skjult = false;
drop schema test cascade;
\echo '  ok'
