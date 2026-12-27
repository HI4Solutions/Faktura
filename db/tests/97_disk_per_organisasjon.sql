-- Google Disk per organisasjon (0141_disk_per_organisasjon.sql): flere Google-kontoer per bruker,
-- hver organisasjon på sin egen konto, bare egne kontoer og organisasjoner, og ingen
-- Google-tilgang for API-et.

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
select id as u_k from faktura.registrer_bruker('uid-disk-kari', 'disk-kari@test.no', 'Kari Disk') \gset
select id as u_p from faktura.registrer_bruker('uid-disk-per', 'disk-per@test.no', 'Per Disk') \gset
select set_config('app.bruker_id', :'u_k', false);
select id as org_a from faktura.opprett_organisasjon('Disk A AS', '315000025') \gset
select id as org_b from faktura.opprett_organisasjon('Disk B AS', '315000033') \gset
select set_config('app.bruker_id', :'u_p', false);
select id as org_p from faktura.opprett_organisasjon('Per Disk AS', '315000041') \gset

-- Kari kobler to Google-kontoer: privat og jobb.
select set_config('app.bruker_id', :'u_k', false);
insert into faktura.disk_koblinger (bruker_id, google_epost, hemmelighet_kryptert)
values (faktura.bruker_id(), 'kari@gmail.test', '\x01') returning id as k1 \gset
insert into faktura.disk_koblinger (bruker_id, google_epost, hemmelighet_kryptert)
values (faktura.bruker_id(), 'kari@jobb.test', '\x02') returning id as k2 \gset
select test.er((select count(*) from faktura.disk_koblinger), 2::bigint, 'begge kontoene');
-- Samme konto to ganger (også med store bokstaver) går ikke.
select test.feiler(format($q$insert into faktura.disk_koblinger (bruker_id, google_epost, hemmelighet_kryptert)
                           values (%L, 'Kari@Gmail.test', '\x03')$q$, :'u_k'), '23505');
-- API-et får ikke lese Google-tilgangen.
select test.feiler('select hemmelighet_kryptert from faktura.disk_koblinger', '42501');

-- Hver organisasjon på sin konto, med egen mappe.
insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id, valgt_mappe, valgt_mappe_navn)
values (faktura.bruker_id(), :'org_a', :'k1', 'mappe-a', 'Regnskap A');
insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id) values (faktura.bruker_id(), :'org_b', :'k2');
select test.er((select string_agg(o.navn || ':' || k.google_epost || ':' || coalesce(d.valgt_mappe_navn, 'standard'), ',' order by o.navn)
                  from faktura.disk_organisasjoner d join faktura.disk_koblinger k on k.id = d.kobling_id
                  join faktura.organisasjoner o on o.id = d.org_id),
               'Disk A AS:kari@gmail.test:Regnskap A,Disk B AS:kari@jobb.test:standard', 'organisasjonene på hver sin konto');
-- Bytt konto og mappe, og feilen på organisasjonen.
update faktura.disk_organisasjoner set kobling_id = :'k2', valgt_mappe = null, valgt_mappe_navn = null, feil = 'Finner ikke mappen'
 where org_id = :'org_a';
select test.er((select kobling_id from faktura.disk_organisasjoner where org_id = :'org_a'), :'k2'::uuid, 'byttet konto');
-- En organisasjon hun ikke har tilgang til, kan ikke velges.
select test.feiler(format('insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id) values (%L, %L, %L)', :'u_k', :'org_p', :'k1'), '42501');

-- Per ser ikke Karis kontoer, og kan ikke bruke dem for sin organisasjon.
select set_config('app.bruker_id', :'u_p', false);
select test.er((select count(*) from faktura.disk_koblinger), 0::bigint, 'Per ser ingen kontoer');
select test.er((select count(*) from faktura.disk_organisasjoner), 0::bigint, 'Per ser ingen organisasjoner');
select test.feiler(format('insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id) values (%L, %L, %L)', :'u_p', :'org_p', :'k1'), '23503');
select test.feiler(format('insert into faktura.disk_koblinger (bruker_id, google_epost, hemmelighet_kryptert) values (%L, %L, %L)',
                          :'u_k', 'falsk@test.no', '\x04'), '42501');

-- Kobler Kari fra jobbkontoen, forsvinner organisasjonene på den, ikke de andre.
select set_config('app.bruker_id', :'u_k', false);
update faktura.disk_organisasjoner set kobling_id = :'k1' where org_id = :'org_b';
delete from faktura.disk_koblinger where id = :'k2';
select test.er((select string_agg(o.navn, ',' order by o.navn) from faktura.disk_organisasjoner d join faktura.organisasjoner o on o.id = d.org_id),
               'Disk B AS', 'organisasjonen på kontoen hun koblet fra, er borte');

-- Workeren leser tilgangen.
\c :worker
select test.er((select hemmelighet_kryptert from faktura.disk_koblinger where id = :'k1'), '\x01'::bytea, 'workeren leser tilgangen');

\c :migrator
drop schema test cascade;
