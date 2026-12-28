-- Invitasjonen på e-post (0148_invitasjon_epost.sql): eieren eller administratoren sender
-- invitasjonen, workeren får det som trengs for å sende den (og bare med lenken som gjelder),
-- statusen fra Resend følger e-posten, og lista viser invitasjonene som ikke er tatt imot. Å sende på
-- nytt gir en ny lenke, en invitasjon kan trekkes tilbake, og grensene for hvor ofte holder. Bare
-- eier og administrator. Den inviterte ser e-postene i innsynet sitt.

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
-- Eva er eier av Invitasjon AS, og Frank er fakturerer der.
select id as eva from faktura.registrer_bruker('uid-invep-eva', 'eva-invep@test.no', 'Eva Eier') \gset
select set_config('app.bruker_id', :'eva', false);
select id as org from faktura.opprett_organisasjon('Invitasjon AS', '316000096') \gset
select faktura.inviter_medlem(:'org', 'frank-invep@test.no', 'fakturerer') as tf \gset
select id as frank from faktura.registrer_bruker('uid-invep-frank', 'frank-invep@test.no', 'Frank Fakturerer', true) \gset
select set_config('app.bruker_id', :'frank', false);
select faktura.aksepter_invitasjon(:'tf');
-- Fakturereren kan ikke invitere, se invitasjonene, sende på nytt eller trekke tilbake.
select test.feiler(format('select * from faktura.inviter_paa_epost(%L, %L, %L)', :'org', 'x-invep@test.no', 'les'), 'FA403');
select test.feiler(format('select faktura.org_invitasjoner(%L)', :'org'), 'FA403');
select test.feiler(format('select * from faktura.send_invitasjon_igjen(%L, %L)', :'org', gen_random_uuid()), 'FA403');
select test.feiler(format('select faktura.trekk_invitasjon(%L, %L)', :'org', gen_random_uuid()), 'FA403');
-- Heller ikke de som er for workeren.
select test.feiler(format('select * from faktura.invitasjonsepost_til_sending(%L, %L)', gen_random_uuid(), 'x'), '42501');
select test.feiler(format('select faktura.invitasjonsepost_sendt(%L, %L)', gen_random_uuid(), 'x'), 'FA403');

-- Eva inviterer Kari på e-post: invitasjonen, lenken og e-posten som venter på workeren.
select set_config('app.bruker_id', :'eva', false);
select invitasjon_id as ki, token as kt, epost_id as ke
  from faktura.inviter_paa_epost(:'org', ' Kari.Invep@Test.no ', 'regnskap') \gset
select test.er(length(:'kt'), 64, 'lenken');
select faktura.org_invitasjoner(:'org') as l \gset
select test.er(jsonb_array_length(:'l'::jsonb), 1, 'bare invitasjonen som ikke er tatt imot');
select test.er((:'l'::jsonb)->0->>'id', :'ki', 'invitasjonen');
select test.er((:'l'::jsonb)->0->>'epost', 'kari.invep@test.no', 'adressen');
select test.er((:'l'::jsonb)->0->>'rolle', 'regnskap', 'rollen');
select test.er((:'l'::jsonb)->0->>'invitert_av', 'Eva Eier', 'invitert av');
select test.er((:'l'::jsonb)->0->>'utlopt', 'false', 'ikke utløpt');
select test.er((:'l'::jsonb)->0->'siste_epost'->>'status', 'venter', 'e-posten venter på workeren');
select test.er((:'l'::jsonb)->0->'siste_epost'->>'antall', '1', 'én e-post');
select test.er(position(:'kt' in :'l'), 0, 'lenken er ikke med i lista');
-- Ikke to e-poster i samme minutt, og den feilede sendingen endrer ikke lenken.
select test.feiler(format('select * from faktura.send_invitasjon_igjen(%L, %L)', :'org', :'ki'), 'FA429');
-- Er adressen alt med i organisasjonen, sendes ingenting, og ingen invitasjon blir laget.
select test.feiler(format('select * from faktura.inviter_paa_epost(%L, %L, %L)', :'org', 'FRANK-invep@test.no', 'les'), 'FA409');
-- En rolle organisasjonen ikke har, som før.
select test.feiler(format('select * from faktura.inviter_paa_epost(%L, %L, %L)', :'org', 'y-invep@test.no', 'eier'), '23514');

\c :migrator
select test.er((select token_hash from faktura.invitasjoner where id = :'ki'), sha256(convert_to(:'kt', 'UTF8')), 'lenken er den samme');
select test.er((select count(*) from faktura.invitasjoner where epost = 'frank-invep@test.no' and akseptert_at is null), 0::bigint,
  'ingen ny invitasjon til et medlem');
select test.er((select count(*) from faktura.invitasjonseposter e join faktura.invitasjoner i on i.id = e.invitasjon_id where i.org_id = :'org'),
  1::bigint, 'én e-post i alt');
select test.er((select sendt_av from faktura.invitasjonseposter where id = :'ke'), :'eva'::uuid, 'sendt av Eva');

-- Workeren: adressen, organisasjonen, rollen og hvem som inviterte, og at lenken gjelder.
\c :worker
select til as w_til, status as w_status, gjeldende as w_gjeldende, org as w_org, rolle as w_rolle,
       invitert_av as w_av, invitert_av_epost as w_av_epost, utloper > now() + interval '6 days' as w_utloper
  from faktura.invitasjonsepost_til_sending(:'ke', :'kt') \gset
select test.er(:'w_til', 'kari.invep@test.no', 'til');
select test.er(:'w_status', 'venter', 'venter');
select test.er(:'w_gjeldende'::boolean, true, 'lenken gjelder');
select test.er(:'w_org', 'Invitasjon AS', 'organisasjonen');
select test.er(:'w_rolle', 'regnskap', 'rollen');
select test.er(:'w_av', 'Eva Eier', 'invitert av');
select test.er(:'w_av_epost', 'eva-invep@test.no', 'adressen til den som inviterte');
select test.er(:'w_utloper'::boolean, true, 'gjelder i sju dager');
select test.er((select gjeldende from faktura.invitasjonsepost_til_sending(:'ke', 'en-annen-lenke')), false, 'en annen lenke gjelder ikke');
select test.er((select count(*) from faktura.invitasjonsepost_til_sending(gen_random_uuid(), :'kt')), 0::bigint, 'en ukjent e-post');
-- Feilet først, så sendt: statusen og id-en hos Resend.
select faktura.invitasjonsepost_sendt(:'ke', null, 'Resend: nede');
select test.er((select status from faktura.invitasjonsepost_til_sending(:'ke', :'kt')), 'feilet', 'feilet');
\c :migrator
select test.er((select detaljer from faktura.invitasjonseposter where id = :'ke'), 'Resend: nede', 'med feilen');
\c :worker
select faktura.invitasjonsepost_sendt(:'ke', 're_invep_1');
-- Et nytt forsøk som feiler, gjør ikke en sendt e-post feilet.
select faktura.invitasjonsepost_sendt(:'ke', null, 'for sent');
\c :migrator
select test.er((select status from faktura.invitasjonseposter where id = :'ke'), 'sendt', 'sendt, og fortsatt sendt');
select test.er((select detaljer from faktura.invitasjonseposter where id = :'ke'), null, 'uten feilen');
select test.er((select ekstern_id from faktura.invitasjonseposter where id = :'ke'), 're_invep_1', 'id-en hos Resend');

-- Statusen fra Resend (webhooken): levert, og «forsinket» overstyrer ikke «levert».
\c :api
select test.er(faktura.oppdater_epoststatus('re_invep_1', 'levert'), true, 'hendelsen gjelder invitasjonse-posten');
select test.er(faktura.oppdater_epoststatus('re_invep_1', 'forsinket'), true, 'forsinket etter levert');
select set_config('app.bruker_id', :'eva', false);
select test.er(faktura.org_invitasjoner(:'org')->0->'siste_epost'->>'status', 'levert', 'levert i lista');
select test.er(faktura.oppdater_epoststatus('re_ukjent_invep', 'levert'), false, 'en ukjent e-post');

-- Send på nytt etter et minutt: ny lenke (den forrige slutter å virke) og en ny e-post.
\c :migrator
update faktura.invitasjonseposter set opprettet = opprettet - interval '2 minutes' where id = :'ke';
update faktura.invitasjoner set utloper = now() - interval '1 hour' where id = :'ki';
\c :api
select set_config('app.bruker_id', :'eva', false);
-- Utløpt: fortsatt i lista, og kan sendes på nytt.
select test.er(faktura.org_invitasjoner(:'org')->0->>'utlopt', 'true', 'utløpt');
select token as nt, epost_id as ne from faktura.send_invitasjon_igjen(:'org', :'ki') \gset
select test.er(:'nt' <> :'kt', true, 'en ny lenke');
select faktura.org_invitasjoner(:'org') as l \gset
select test.er(jsonb_array_length(:'l'::jsonb), 1, 'fortsatt én invitasjon');
select test.er((:'l'::jsonb)->0->>'utlopt', 'false', 'gjelder igjen');
select test.er((:'l'::jsonb)->0->'siste_epost'->>'status', 'venter', 'den nye e-posten');
select test.er((:'l'::jsonb)->0->'siste_epost'->>'antall', '2', 'to e-poster');
\c :worker
select test.er((select gjeldende from faktura.invitasjonsepost_til_sending(:'ke', :'kt')), false, 'den forrige e-posten sendes ikke');
select test.er((select gjeldende from faktura.invitasjonsepost_til_sending(:'ne', :'nt')), true, 'den nye');
-- Feiler den nye, kan den sendes igjen med en gang.
select faktura.invitasjonsepost_sendt(:'ne', null, 'Resend: nede');
\c :api
select set_config('app.bruker_id', :'eva', false);
select token as nt2, epost_id as ne2 from faktura.send_invitasjon_igjen(:'org', :'ki') \gset
-- Høyst fem i døgnet per invitasjon.
\c :migrator
update faktura.invitasjonseposter set opprettet = now() - interval '2 hours' where invitasjon_id = :'ki';
insert into faktura.invitasjonseposter (invitasjon_id, til, status, opprettet)
select :'ki', 'kari.invep@test.no', 'sendt', now() - interval '3 hours' from generate_series(1, 2);
\c :api
select set_config('app.bruker_id', :'eva', false);
select test.feiler(format('select * from faktura.send_invitasjon_igjen(%L, %L)', :'org', :'ki'), 'FA429');
\c :migrator
update faktura.invitasjonseposter set opprettet = now() - interval '2 days' where invitasjon_id = :'ki';
\c :api
select set_config('app.bruker_id', :'eva', false);
select token as nt3, epost_id as ne3 from faktura.send_invitasjon_igjen(:'org', :'ki') \gset

-- Kari tar imot med den nyeste lenken; de forrige virker ikke. Tatt imot: ute av lista, og e-posten
-- som ikke er sendt ennå, sendes ikke.
select id as kari from faktura.registrer_bruker('uid-invep-kari', 'kari.invep@test.no', 'Kari Nordmann', true) \gset
select set_config('app.bruker_id', :'kari', false);
select test.feiler(format('select faktura.aksepter_invitasjon(%L)', :'kt'), 'FA404');
select test.feiler(format('select faktura.aksepter_invitasjon(%L)', :'nt2'), 'FA404');
select test.er(faktura.aksepter_invitasjon(:'nt3'), :'org'::uuid, 'tatt imot med den nyeste lenken');
-- Innsynet hennes: invitasjonen med e-postene (adressen og statusen), uten lenkene.
select faktura.mine_opplysninger() as d \gset
select test.er((select count(*) from jsonb_array_elements(:'d'::jsonb -> 'invitasjoner') x
                 where x ->> 'organisasjon' = 'Invitasjon AS' and jsonb_array_length(x -> 'eposter') = 6), 1::bigint,
               'invitasjonen med de seks e-postene');
select test.er((select x #>> '{eposter,0,til}' from jsonb_array_elements(:'d'::jsonb -> 'invitasjoner') x
                 where x ->> 'organisasjon' = 'Invitasjon AS'), 'kari.invep@test.no', 'adressen');
select test.er(position(:'kt' in :'d') + position(:'nt' in :'d') + position(:'nt3' in :'d'), 0, 'ingen lenker');
select set_config('app.bruker_id', :'eva', false);
select test.er(faktura.org_invitasjoner(:'org'), '[]'::jsonb, 'tatt imot: ute av lista');
select test.feiler(format('select * from faktura.send_invitasjon_igjen(%L, %L)', :'org', :'ki'), 'FA404');
select test.feiler(format('select faktura.trekk_invitasjon(%L, %L)', :'org', :'ki'), 'FA404');
\c :worker
select test.er((select gjeldende from faktura.invitasjonsepost_til_sending(:'ne3', :'nt3')), false, 'tatt imot: sendes ikke');

-- Trekk tilbake: lenken virker ikke, og e-postene slettes med invitasjonen.
\c :api
select set_config('app.bruker_id', :'eva', false);
select invitasjon_id as oi, token as ot, epost_id as oe from faktura.inviter_paa_epost(:'org', 'ola-invep@test.no', 'les') \gset
-- En invitasjon som bare er en lenke (som før), står også i lista, uten e-post.
select faktura.inviter_medlem(:'org', 'per-invep@test.no', 'fakturerer') as pt \gset
select faktura.org_invitasjoner(:'org') as l \gset
select test.er((select string_agg((x ->> 'epost') || ':' || coalesce(x -> 'siste_epost' ->> 'status', '-'), ',' order by x ->> 'epost')
                  from jsonb_array_elements(:'l'::jsonb) x), 'ola-invep@test.no:venter,per-invep@test.no:-', 'lista');
select faktura.trekk_invitasjon(:'org', :'oi');
select test.er((select string_agg(x ->> 'epost', ',') from jsonb_array_elements(faktura.org_invitasjoner(:'org')) x),
               'per-invep@test.no', 'trukket tilbake');
select test.feiler(format('select faktura.trekk_invitasjon(%L, %L)', :'org', :'oi'), 'FA404');
\c :migrator
select test.er((select count(*) from faktura.invitasjonseposter where id = :'oe'), 0::bigint, 'e-posten er slettet');
\c :api
select id as ola from faktura.registrer_bruker('uid-invep-ola', 'ola-invep@test.no', 'Ola Nordmann', true) \gset
select set_config('app.bruker_id', :'ola', false);
select test.feiler(format('select faktura.aksepter_invitasjon(%L)', :'ot'), 'FA404');
-- Lenken alene kan sendes på e-post senere.
select set_config('app.bruker_id', :'eva', false);
select (select id from faktura.invitasjoner where token_hash = sha256(convert_to(:'pt', 'UTF8'))) as pi \gset
select token as pt2 from faktura.send_invitasjon_igjen(:'org', :'pi') \gset
select test.er(faktura.org_invitasjoner(:'org')->0->'siste_epost'->>'status', 'venter', 'lenken sendt på e-post');

-- En administrator i en annen organisasjon når ikke invitasjonene her.
select id as anna from faktura.registrer_bruker('uid-invep-anna', 'anna-invep@test.no', 'Anna Annen') \gset
select set_config('app.bruker_id', :'anna', false);
select id as org2 from faktura.opprett_organisasjon('Annen Invitasjon AS', '316000118') \gset
select test.feiler(format('select faktura.org_invitasjoner(%L)', :'org'), 'FA403');
select test.feiler(format('select * from faktura.send_invitasjon_igjen(%L, %L)', :'org2', :'pi'), 'FA404');
select test.feiler(format('select faktura.trekk_invitasjon(%L, %L)', :'org2', :'pi'), 'FA404');
select test.er(faktura.org_invitasjoner(:'org2'), '[]'::jsonb, 'ingen i den andre');

-- Høyst 100 e-poster i døgnet per organisasjon.
\c :migrator
insert into faktura.invitasjonseposter (invitasjon_id, til, status, opprettet)
select :'pi', 'per-invep@test.no', 'sendt', now() - interval '3 hours' from generate_series(1, 100);
\c :api
select set_config('app.bruker_id', :'eva', false);
select test.feiler(format('select * from faktura.inviter_paa_epost(%L, %L, %L)', :'org', 'siri-invep@test.no', 'les'), 'FA429');
\c :migrator
select test.er((select count(*) from faktura.invitasjoner where epost = 'siri-invep@test.no'), 0::bigint, 'ingen invitasjon over grensen');
delete from faktura.invitasjonseposter where invitasjon_id = :'pi' and opprettet < now() - interval '2 hours';

\c :migrator
drop schema test cascade;
\echo '  ok'
