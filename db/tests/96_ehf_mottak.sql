-- Mottak av EHF (0139_ehf_mottak.sql): workeren planlegger hentingen for dem som tar imot og lagrer de
-- innkommende fakturaene; brukerne leser dem, åpner dem (ikke nye lenger) og markerer dem som betalt.
-- Bare medlemmene som kan registrere betalinger, får e-post.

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
select id as u_eier from faktura.registrer_bruker('uid-mottak-eier', 'mottak-eier@test.no', 'Eva Eier', true) \gset
select id as u_fakt from faktura.registrer_bruker('uid-mottak-fakt', 'mottak-fakt@test.no', 'Frode Fakturerer', true) \gset
select id as u_les from faktura.registrer_bruker('uid-mottak-les', 'mottak-les@test.no', 'Lise Leser', true) \gset
select id as u_ansatt from faktura.registrer_bruker('uid-mottak-ansatt', 'mottak-ansatt@test.no', 'Anne Ansatt', true) \gset
select id as u_ubekreftet from faktura.registrer_bruker('uid-mottak-ubekr', 'mottak-ubekreftet@test.no', 'Ulf Ubekreftet', false) \gset
select id as u_fremmed from faktura.registrer_bruker('uid-mottak-fremmed', 'mottak-fremmed@test.no', 'Frida Fremmed', true) \gset
select set_config('app.bruker_id', :'u_eier', false);
select id as org from faktura.opprett_organisasjon('Mottak AS', '916000006') \gset
select set_config('app.bruker_id', :'u_fremmed', false);
select id as annen from faktura.opprett_organisasjon('Annen AS', '916000014') \gset

\c :migrator
insert into faktura.medlemmer (org_id, bruker_id, rolle) values
  (:'org', :'u_fakt', 'fakturerer'), (:'org', :'u_les', 'les'), (:'org', :'u_ansatt', 'ansatt'), (:'org', :'u_ubekreftet', 'admin');

-- Koblingen til Recommand uten mottak: ingenting å hente.
\c :api
select set_config('app.bruker_id', :'u_eier', false);
insert into faktura.integrasjoner (org_id, type, status, konfig) values (:'org', 'peppol', 'aktiv', '{"leverandor": "recommand", "mottak": false}');
select test.er(faktura.tar_imot_ehf(:'org'), false, 'uten mottak');
select test.feiler(format('select faktura.bestill_ehf_mottak(%L)', :'org'), 'FA409');
\c :worker
select test.er((select count(*) from faktura.planlegg_ehf_mottak(now()) o where o = :'org'), 0::bigint, 'ikke planlagt uten mottak');

-- Med mottak: planlagt én gang, så ikke før ti minutter har gått.
\c :api
select set_config('app.bruker_id', :'u_eier', false);
update faktura.integrasjoner set konfig = konfig || '{"mottak": true}' where org_id = :'org' and type = 'peppol';
select test.er(faktura.tar_imot_ehf(:'org'), true, 'med mottak');
\c :worker
select test.er((select count(*) from faktura.planlegg_ehf_mottak(now() - interval '1 hour') o where o = :'org'), 1::bigint, 'planlagt');
select test.er((select count(*) from faktura.planlegg_ehf_mottak(now() - interval '55 minutes') o where o = :'org'), 0::bigint, 'ikke igjen før ti minutter');
select test.er((select count(*) from faktura.planlegg_ehf_mottak(now() - interval '50 minutes') o where o = :'org'), 1::bigint, 'etter ti minutter');

-- «Se etter nye» i appen: høyst én gang i minuttet, og bare for medlemmene.
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.er(faktura.bestill_ehf_mottak(:'org'), true, 'bestilt');
select test.er(faktura.bestill_ehf_mottak(:'org'), false, 'ikke igjen med en gang');
select test.er(faktura.ehf_mottak_status(:'org') ? 'forsokt', true, 'statusen for hentingen');
select set_config('app.bruker_id', :'u_fremmed', false);
select test.feiler(format('select faktura.bestill_ehf_mottak(%L)', :'org'), 'FA403');
select test.er(faktura.ehf_mottak_status(:'org'), null::jsonb, 'en fremmed ser ikke statusen');
-- API-et kommer ikke til planleggingen, tabellen for den eller mottakerne.
select test.feiler($$select * from faktura.ehf_mottak$$, '42501');
select test.feiler($$select faktura.planlegg_ehf_mottak(now())$$, '42501');
select test.feiler(format('select faktura.innkommende_mottakere(%L)', :'org'), '42501');
select test.feiler(format($$insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, mottatt) values (%L, 'doc_x', 'faktura', 'X', now())$$, :'org'), '42501');

-- Workeren lagrer fakturaene; den samme igjen blir ikke en ny rad.
\c :worker
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, fakturadato, forfallsdato, belop, mva, kid, kontonr, mottatt)
values (:'org', 'doc_1', 'faktura', 'Kontorrekvisita AS', '974760673', '2027-118', '2027-01-04', '2027-01-18', 1250, 250, '0012345678903', '86011117947', now())
returning id as f1 \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, mottatt, krediterer, belop)
values (:'org', 'doc_2', 'kreditnota', 'Kontorrekvisita AS', now(), '2027-118', 250) returning id as k1 \gset
with x as (insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, mottatt)
  values (:'org', 'doc_1', 'faktura', 'Igjen', now()) on conflict (org_id, dokument_id) do nothing returning id)
select test.er((select count(*) from x), 0::bigint, 'ikke to ganger');
select test.feiler(format($$insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, mottatt) values (%L, ' ', 'faktura', 'X', now())$$, :'org'), '23514');
-- Workeren kan bare endre filene og varslingen, ikke flytte fakturaen til en annen organisasjon.
select test.feiler(format($$update faktura.innkommende_fakturaer set org_id = %L where id = %L$$, :'annen', :'f1'), '42501');
update faktura.innkommende_fakturaer set varslet = true where id = :'f1';

-- Mottakerne av e-posten: eieren og faktureren, ikke den som bare leser, den ansatte eller en ubekreftet adresse.
select test.er((select string_agg(epost, ',') from faktura.innkommende_mottakere(:'org')), 'mottak-eier@test.no,mottak-fakt@test.no', 'mottakerne');

-- Brukerne: alle unntatt de ansatte ser dem, og bare i sin egen organisasjon.
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.er((select count(*) from faktura.innkommende_fakturaer where org_id = :'org'), 2::bigint, 'leseren ser dem');
select set_config('app.bruker_id', :'u_ansatt', false);
select test.er((select count(*) from faktura.innkommende_fakturaer where org_id = :'org'), 0::bigint, 'den ansatte ser dem ikke');
select test.feiler(format('select faktura.innkommende_sett(%L)', :'f1'), 'FA404');
select set_config('app.bruker_id', :'u_fremmed', false);
select test.er((select count(*) from faktura.innkommende_fakturaer where org_id = :'org'), 0::bigint, 'en fremmed ser dem ikke');
select test.feiler(format('select faktura.innkommende_betalt(%L, current_date)', :'f1'), 'FA404');
select test.feiler(format($$update faktura.innkommende_fakturaer set betalt = current_date where id = %L$$, :'f1'), '42501');

-- Åpnet: ikke ny lenger, og den som åpnet først, står.
select set_config('app.bruker_id', :'u_les', false);
select faktura.innkommende_sett(:'f1');
select set_config('app.bruker_id', :'u_eier', false);
select faktura.innkommende_sett(:'f1');
select test.er((select sett_av from faktura.innkommende_fakturaer where id = :'f1'), :'u_les'::uuid, 'åpnet først av leseren');
select test.feiler(format('select faktura.innkommende_sett(%L)', gen_random_uuid()), 'FA404');

-- Betalt: bare de som kan registrere betalinger, ikke fram i tid, og ikke kreditnotaer.
select set_config('app.bruker_id', :'u_les', false);
select test.feiler(format('select faktura.innkommende_betalt(%L, current_date)', :'f1'), 'FA403');
select set_config('app.bruker_id', :'u_fakt', false);
select test.feiler(format($$select faktura.innkommende_betalt(%L, current_date + 2)$$, :'f1'), 'FA400');
select test.feiler(format('select faktura.innkommende_betalt(%L, current_date)', :'k1'), 'FA400');
select faktura.innkommende_betalt(:'f1', current_date - 3);
select test.er((select betalt || '|' || betalt_av from faktura.innkommende_fakturaer where id = :'f1'), (current_date - 3) || '|' || :'u_fakt', 'betalt');
select faktura.innkommende_betalt(:'f1', null);
select test.er((select coalesce(betalt::text, '-') || '|' || coalesce(betalt_av::text, '-') from faktura.innkommende_fakturaer where id = :'f1'), '-|-', 'ikke betalt likevel');
-- Markert som betalt uten å være åpnet: ikke ny lenger.
select test.er((select sett from faktura.innkommende_fakturaer where id = :'k1'), null::timestamptz, 'kreditnotaen er ny');

-- Slås funksjonen EHF av, hentes det ikke lenger (men fakturaene står).
\c :migrator
insert into faktura.org_funksjoner (org_id, kode, aktiv) values (:'org', 'ehf', false)
  on conflict (org_id, kode) do update set aktiv = false;
\c :worker
select test.er(faktura.tar_imot_ehf(:'org'), false, 'uten funksjonen');
select test.er((select count(*) from faktura.planlegg_ehf_mottak(now() + interval '1 hour') o where o = :'org'), 0::bigint, 'ikke planlagt uten funksjonen');
select test.er((select count(*) from faktura.innkommende_fakturaer where org_id = :'org'), 2::bigint, 'fakturaene står');

\c :migrator
drop schema test cascade;
