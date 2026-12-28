-- Kreditnotaene under Innkommende (0150_innkommende_kreditering.sql): de kobles av seg selv til
-- fakturaene de viser til, i hvilken rekkefølge de kommer, og de som kan registrere betalinger, kobler
-- og fjerner for hånd. En faktura som er kreditert, har ingenting igjen å betale.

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
-- Det som står igjen av fakturaen (eller ikke er koblet av kreditnotaen), slik brukeren ser det.
create function test.apen(_id uuid) returns numeric language sql as $$
  select case when f.type = 'faktura' then faktura.innkommende_apen(f) else faktura.innkommende_ukoblet(f) end
    from faktura.innkommende_fakturaer f where f.id = _id;
$$;
create function test.koblet(_k uuid, _f uuid) returns text language sql as $$
  select string_agg(belop || case when automatisk then ' auto' else ' hånd' end, ',')
    from faktura.innkommende_krediteringer where kreditnota_id = _k and faktura_id = _f;
$$;
grant execute on all functions in schema test to public;

\c :api
select id as u_eier from faktura.registrer_bruker('uid-kred-eier', 'kred-eier@test.no', 'Kari Nordmann', true) \gset
select id as u_fakt from faktura.registrer_bruker('uid-kred-fakt', 'kred-fakt@test.no', 'Ola Nordmann', true) \gset
select id as u_les from faktura.registrer_bruker('uid-kred-les', 'kred-les@test.no', 'Lise Leser', true) \gset
select id as u_fremmed from faktura.registrer_bruker('uid-kred-fremmed', 'kred-fremmed@test.no', 'Frida Fremmed', true) \gset
select set_config('app.bruker_id', :'u_eier', false);
select id as org from faktura.opprett_organisasjon('Kreditering AS') \gset
select set_config('app.bruker_id', :'u_fremmed', false);
select id as annen from faktura.opprett_organisasjon('Annen Kreditering AS') \gset

\c :migrator
insert into faktura.medlemmer (org_id, bruker_id, rolle) values (:'org', :'u_fakt', 'fakturerer'), (:'org', :'u_les', 'les');

\c :worker
-- Kreditnotaen etter fakturaen: kobles med en gang, så langt fakturaen rekker.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_a', 'faktura', 'Kontorrekvisita AS', '974760673', '2027-118', 1250, now() - interval '10 days') returning id as a \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k1', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-1', '2027-118', 250, now() - interval '9 days') returning id as k1 \gset
select test.er(test.koblet(:'k1', :'a'), '250.00 auto', 'kreditnotaen er koblet av seg selv');
select test.er(test.apen(:'a'), 1000.00, 'resten av fakturaen står igjen');
select test.er(test.apen(:'k1'), 0.00, 'hele kreditnotaen er koblet');
-- Resten kreditert: ingenting igjen å betale. En kreditnota til: ingenting å koble den til.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k2', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-2', '2027-118', 1000, now() - interval '8 days') returning id as k2 \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k3', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-3', '2027-118', 500, now() - interval '7 days') returning id as k3 \gset
select test.er(test.apen(:'a'), 0.00, 'fakturaen er kreditert i sin helhet');
select test.er(test.koblet(:'k3', :'a'), null::text, 'ikke mer å kreditere');
select test.er(test.apen(:'k3'), 500.00, 'kreditnotaen er ikke koblet');

-- Kreditnotaen før fakturaen (med negativt beløp og bare Peppol-adressen): kobles når fakturaen
-- kommer, med fakturanummeret uten mellomrom og med store eller små bokstaver.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, avsender, leverandor, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k4', 'kreditnota', '0192:974760673', 'Kontorrekvisita', 'K-4', 'f 200', -300, now() - interval '6 days') returning id as k4 \gset
select test.er(test.apen(:'k4'), 300.00, 'ingen faktura ennå');
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, avsender, leverandor, fakturanummer, belop, mottatt)
values (:'org', 'k_b', 'faktura', '0192:974760673', 'Kontorrekvisita AS', 'F200', 300, now() - interval '5 days') returning id as b \gset
select test.er(test.koblet(:'k4', :'b'), '300.00 auto', 'koblet når fakturaen kom');
select test.er(test.apen(:'b'), 0.00, 'fakturaen er kreditert');

-- En annen leverandør, eller en annen valuta: ikke koblet.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_c', 'faktura', 'Strøm AS', '315900034', '300', 400, now() - interval '5 days') returning id as c \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k5', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-5', '300', 400, now() - interval '4 days') returning id as k5 \gset
select test.er(test.koblet(:'k5', :'c'), null::text, 'ikke en annen leverandør');
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, valuta, belop, mottatt)
values (:'org', 'k_d', 'faktura', 'Kontorrekvisita AS', '974760673', '400', 'EUR', 100, now() - interval '4 days') returning id as d \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k6', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-6', '400', 100, now() - interval '4 days') returning id as k6 \gset
select test.er(test.koblet(:'k6', :'d'), null::text, 'ikke en annen valuta');

-- Til flere fakturaer: fordelt i rekkefølgen kreditnotaen viser til dem.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_e', 'faktura', 'Kontorrekvisita AS', '974760673', '501', 400, now() - interval '3 days') returning id as e \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_f', 'faktura', 'Kontorrekvisita AS', '974760673', '502', 400, now() - interval '3 days') returning id as f \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k7', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-7', '501, 502', 600, now() - interval '3 days') returning id as k7 \gset
select test.er(test.koblet(:'k7', :'e') || '|' || test.koblet(:'k7', :'f'), '400.00 auto|200.00 auto', 'fordelt på fakturaene');

-- Den samme fakturaen to ganger: den som ikke er betalt.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, betalt, mottatt)
values (:'org', 'k_g1', 'faktura', 'Kontorrekvisita AS', '974760673', '600', 500, current_date - 1, now() - interval '3 days') returning id as g1 \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_g2', 'faktura', 'Kontorrekvisita AS', '974760673', '600', 500, now() - interval '2 days') returning id as g2 \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k8', 'kreditnota', 'Kontorrekvisita AS', '974760673', 'K-8', '600', 500, now() - interval '2 days') returning id as k8 \gset
select test.er(coalesce(test.koblet(:'k8', :'g1'), '-') || '|' || test.koblet(:'k8', :'g2'), '-|500.00 auto', 'den som ikke er betalt');

-- Uten organisasjonsnummer og Peppol-adresse: samme navn.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, fakturanummer, belop, mottatt)
values (:'org', 'k_h', 'faktura', 'Navnet AS', 'H-1', 200, now() - interval '2 days') returning id as h \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, fakturanummer, krediterer, belop, mottatt)
values (:'org', 'k_k9', 'kreditnota', ' navnet as', 'K-9', 'H-1', 200, now() - interval '1 day') returning id as k9 \gset
select test.er(test.koblet(:'k9', :'h'), '200.00 auto', 'samme navn');

-- Fakturaer å koble til for hånd, og en i en annen organisasjon.
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_i', 'faktura', 'Kontorrekvisita AS', '974760673', 'I-1', 1000, now() - interval '1 day') returning id as i \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_j', 'faktura', 'Kontorrekvisita AS', '974760673', 'J-1', 1000, now() - interval '1 day') returning id as j \gset
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'annen', 'k_x', 'faktura', 'Kontorrekvisita AS', '974760673', 'X-1', 1000, now()) returning id as x \gset
-- Workeren kan ikke koble selv, bare gjennom triggeren.
select test.feiler(format($$insert into faktura.innkommende_krediteringer (org_id, kreditnota_id, faktura_id, belop) values (%L, %L, %L, 1)$$, :'org', :'k3', :'i'), '42501');

-- Koble for hånd: ikke den som bare leser, og ikke en fremmed.
\c :api
select set_config('app.bruker_id', :'u_les', false);
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'i'), 'FA403');
select test.feiler(format('select faktura.innkommende_fjern_kobling(%L, %L)', :'k1', :'a'), 'FA403');
select set_config('app.bruker_id', :'u_fremmed', false);
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'i'), 'FA404');
select test.er((select count(*) from faktura.innkommende_krediteringer where org_id = :'org'), 0::bigint, 'en fremmed ser ikke koblingene');

select set_config('app.bruker_id', :'u_fakt', false);
-- Så mye som går (fakturaen F har 200 igjen), og i hvilken som helst rekkefølge, med beløpet.
select test.er(faktura.innkommende_koble(:'k3', :'f'), 200.00, 'så mye som går');
select test.er(faktura.innkommende_koble(:'i', :'k3', 100), 100.00, 'fakturaen først, med beløpet');
select test.er(test.koblet(:'k3', :'f') || '|' || test.koblet(:'k3', :'i'), '200.00 hånd|100.00 hånd', 'koblet for hånd');
select test.er((select opprettet_av from faktura.innkommende_krediteringer where kreditnota_id = :'k3' and faktura_id = :'i'), :'u_fakt'::uuid, 'hvem som koblet');
select test.er(test.apen(:'k3'), 200.00, 'det som er igjen av kreditnotaen');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'i'), 'FA409');
select test.feiler(format('select faktura.innkommende_koble(%L, %L, 300)', :'k3', :'j'), 'FA400');
select test.feiler(format('select faktura.innkommende_koble(%L, %L, 0)', :'k3', :'j'), 'FA400');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'e'), 'FA409');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k1', :'i'), 'FA409');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k1', :'k2'), 'FA400');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'c'), 'FA400');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'d'), 'FA400');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', :'x'), 'FA404');
select test.feiler(format('select faktura.innkommende_koble(%L, %L)', :'k3', gen_random_uuid()), 'FA404');

-- Fjerne en kobling som er feil: fakturaen har det igjen å betale.
select faktura.innkommende_fjern_kobling(:'a', :'k1');
select test.er(test.apen(:'a'), 250.00, 'fakturaen har det igjen');
select test.er(test.apen(:'k1'), 250.00, 'kreditnotaen er ikke koblet');
select test.feiler(format('select faktura.innkommende_fjern_kobling(%L, %L)', :'k1', :'a'), 'FA404');
select test.feiler(format('select faktura.innkommende_fjern_kobling(%L, %L)', :'k1', :'k2'), 'FA404');
-- Brukerne endrer ikke koblingene eller merket selv.
select test.feiler(format($$delete from faktura.innkommende_krediteringer where kreditnota_id = %L$$, :'k2'), '42501');
select test.feiler(format($$update faktura.innkommende_fakturaer set kobling_endret = false where id = %L$$, :'k1'), '42501');
select test.feiler(format('select faktura.innkommende_koble_auto(%L)', :'k1'), '42501');

-- Revisjonsloggen viser hvem som koblet og fjernet; det som ble koblet av seg selv, har ingen bruker.
select set_config('app.bruker_id', :'u_les', false);
select test.er((select count(*) from faktura.innkommende_krediteringer where org_id = :'org'), 8::bigint, 'leseren ser koblingene');
select test.er((select string_agg(handling, ',' order by id) from faktura.revisjonslogg
                 where org_id = :'org' and tabell = 'innkommende_krediteringer' and bruker_id = :'u_fakt'), 'INSERT,INSERT,DELETE', 'loggen for hånd');
select test.er((select count(*) from faktura.revisjonslogg where org_id = :'org' and tabell = 'innkommende_krediteringer' and bruker_id is null), 7::bigint, 'loggen av seg selv');

-- En kreditnota som er koblet for hånd, kobles ikke av seg selv igjen: ikke når fakturaen kommer på
-- nytt, og ikke når det kobles på nytt.
\c :worker
insert into faktura.innkommende_fakturaer (org_id, dokument_id, type, leverandor, leverandor_orgnr, fakturanummer, belop, mottatt)
values (:'org', 'k_a2', 'faktura', 'Kontorrekvisita AS', '974760673', '2027-118', 1250, now()) returning id as a2 \gset
select test.er(test.apen(:'a2'), 1250.00, 'den nye kopien er ikke kreditert');
\c :migrator
select faktura.innkommende_koble_auto(:'k1');
select faktura.innkommende_koble_auto(:'k7');
select test.er((select count(*) from faktura.innkommende_krediteringer where org_id = :'org'), 8::bigint, 'ingenting koblet to ganger');

drop schema test cascade;
