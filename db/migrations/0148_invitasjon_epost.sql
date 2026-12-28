-- 0148_invitasjon_epost.sql
-- Invitasjonen sendes på e-post. Før laget eieren eller administratoren en lenke under Innstillinger →
-- Brukere og sendte den selv. Nå sender Admin Konsoll invitasjonen til adressen, med en knapp som
-- tar den imot (server/src/invitasjonEpost.ts). Lenken kan fortsatt lages alene og sendes på annen
-- måte.
--
-- E-postene spores som de andre (levert, sprett, klage). Eieren og administratoren ser
-- invitasjonene som ikke er tatt imot (de som er utløpt den siste måneden også), med hvordan det
-- gikk med den siste e-posten, og kan sende en invitasjon på nytt eller trekke den tilbake. Bare
-- hashen av lenken lagres, så å sende på nytt gir en ny lenke: den forrige slutter å virke, og
-- invitasjonen gjelder sju nye dager. Grensene: én e-post i minuttet og fem i døgnet per invitasjon,
-- og 100 i døgnet per organisasjon. Er adressen alt med i organisasjonen, sendes ingenting.
-- Ansatte inviteres som før fra ansattkortet (Personal → Ansatte) og er ikke med her.

create table faktura.invitasjonseposter (
  id uuid primary key default gen_random_uuid(),
  invitasjon_id uuid not null references faktura.invitasjoner(id) on delete cascade,
  til text not null,
  -- Eieren eller administratoren som sendte den.
  sendt_av uuid references faktura.brukere(id) on delete set null,
  ekstern_id text unique,                 -- id hos Resend
  status text not null default 'venter'
    check (status in ('venter', 'sendt', 'levert', 'forsinket', 'sprett', 'klage', 'feilet')),
  detaljer text,
  siste_hendelse_at timestamptz,
  opprettet timestamptz not null default now()
);
create index invitasjonseposter_invitasjon_idx on faktura.invitasjonseposter (invitasjon_id, opprettet desc);
-- Ingen leser tabellen direkte; funksjonene under gjør det.
alter table faktura.invitasjonseposter enable row level security;

-- En ny e-post for invitasjonen, innenfor grensene. Bare for funksjonene under, som har sjekket
-- tilgangen og invitasjonen. E-poster som feilet, teller ikke i minuttet.
create function faktura.ny_invitasjonsepost(_inv faktura.invitasjoner) returns faktura.invitasjonseposter
language plpgsql security definer set search_path = '' as $$
declare
  _e faktura.invitasjonseposter;
begin
  if exists (select 1 from faktura.medlemmer m join faktura.brukere b on b.id = m.bruker_id
              where m.org_id = _inv.org_id and b.epost = _inv.epost) then
    raise exception '% er alt med i organisasjonen', _inv.epost using errcode = 'FA409';
  end if;
  if exists (select 1 from faktura.invitasjonseposter x
              where x.invitasjon_id = _inv.id and x.status <> 'feilet' and x.opprettet > now() - interval '1 minute') then
    raise exception 'Invitasjonen ble sendt for under ett minutt siden. Vent litt før du sender den på nytt.' using errcode = 'FA429';
  end if;
  if (select count(*) from faktura.invitasjonseposter x
       where x.invitasjon_id = _inv.id and x.opprettet > now() - interval '1 day') >= 5 then
    raise exception 'Invitasjonen er sendt fem ganger det siste døgnet. Prøv igjen i morgen, eller send lenken på en annen måte.'
      using errcode = 'FA429';
  end if;
  if (select count(*) from faktura.invitasjonseposter x join faktura.invitasjoner i on i.id = x.invitasjon_id
       where i.org_id = _inv.org_id and x.opprettet > now() - interval '1 day') >= 100 then
    raise exception 'Organisasjonen har sendt 100 invitasjoner på e-post det siste døgnet. Prøv igjen senere.' using errcode = 'FA429';
  end if;
  insert into faktura.invitasjonseposter (invitasjon_id, til, sendt_av)
  values (_inv.id, _inv.epost, faktura.bruker_id())
  returning * into _e;
  return _e;
end $$;
revoke all on function faktura.ny_invitasjonsepost(faktura.invitasjoner) from public;

-- Inviter og send på e-post («Send invitasjon» under Brukere): invitasjonen som før (inviter_medlem,
-- som sjekker tilgangen og rollen), og e-posten workeren sender. Lenken (token) går bare videre til
-- workeren og tilbake til den som inviterte; den lagres ikke.
create function faktura.inviter_paa_epost(_org uuid, _epost text, _rolle text, _tilgangsrolle uuid default null)
returns table (invitasjon_id uuid, token text, epost_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  _token text;
  _inv faktura.invitasjoner;
  _e faktura.invitasjonseposter;
begin
  _token := faktura.inviter_medlem(_org, _epost, _rolle, _tilgangsrolle);
  select * into _inv from faktura.invitasjoner i where i.token_hash = sha256(convert_to(_token, 'UTF8'));
  _e := faktura.ny_invitasjonsepost(_inv);
  return query select _inv.id, _token, _e.id;
end $$;

-- Send invitasjonen på nytt, med en ny lenke som gjelder sju nye dager (den forrige slutter å virke).
-- Også en invitasjon som er utløpt, eller som bare var en lenke.
create function faktura.send_invitasjon_igjen(_org uuid, _id uuid)
returns table (token text, epost_id uuid, til text)
language plpgsql security definer set search_path = '' as $$
declare
  _token text := encode(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()), 'hex');
  _inv faktura.invitasjoner;
  _e faktura.invitasjonseposter;
begin
  perform faktura.krev(_org, 'admin');
  update faktura.invitasjoner i
     set token_hash = sha256(convert_to(_token, 'UTF8')), utloper = now() + interval '7 days'
   where i.id = _id and i.org_id = _org and i.akseptert_at is null and i.ansatt_id is null
  returning * into _inv;
  if not found then raise exception 'Fant ikke invitasjonen' using errcode = 'FA404'; end if;
  _e := faktura.ny_invitasjonsepost(_inv);
  return query select _token, _e.id, _inv.epost;
end $$;

-- Trekk tilbake en invitasjon som ikke er tatt imot: lenken slutter å virke, og e-postene til den
-- slettes med den.
create function faktura.trekk_invitasjon(_org uuid, _id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform faktura.krev(_org, 'admin');
  delete from faktura.invitasjoner i
   where i.id = _id and i.org_id = _org and i.akseptert_at is null and i.ansatt_id is null;
  if not found then raise exception 'Fant ikke invitasjonen' using errcode = 'FA404'; end if;
end $$;

-- Invitasjonene som ikke er tatt imot (også de som er utløpt den siste måneden), den nyeste først,
-- med den siste e-posten og hvor mange som er sendt.
create function faktura.org_invitasjoner(_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform faktura.krev(_org, 'admin');
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', i.id, 'epost', i.epost, 'rolle', i.rolle, 'tilgangsrolle_id', i.tilgangsrolle_id, 'tilgangsrolle', t.navn,
             'invitert_av', coalesce(nullif(btrim(a.navn), ''), a.epost), 'opprettet', i.opprettet, 'utloper', i.utloper,
             'utlopt', i.utloper <= now(),
             'siste_epost', case when e.id is null then null else jsonb_build_object(
               'status', e.status, 'sendt', e.opprettet, 'siste_hendelse', e.siste_hendelse_at, 'detaljer', e.detaljer,
               'antall', (select count(*) from faktura.invitasjonseposter x where x.invitasjon_id = i.id)) end)
           order by i.opprettet desc, i.id)
      from (select * from faktura.invitasjoner v
             where v.org_id = _org and v.akseptert_at is null and v.ansatt_id is null and v.utloper > now() - interval '30 days'
             order by v.opprettet desc
             limit 200) i
      left join faktura.tilgangsroller t on t.org_id = i.org_id and t.id = i.tilgangsrolle_id
      left join faktura.brukere a on a.id = i.invitert_av
      left join lateral (select x.* from faktura.invitasjonseposter x
                          where x.invitasjon_id = i.id
                          order by x.opprettet desc, x.id
                          limit 1) e on true
  ), '[]'::jsonb);
end $$;

-- Workeren: det som trengs for å sende e-posten. gjeldende: lenken i oppgaven er den invitasjonen
-- har nå, og invitasjonen venter (ikke tatt imot, ikke utløpt). Er den sendt på nytt i mellomtiden,
-- har den nye e-posten den nye lenken, og den gamle sendes ikke.
create function faktura.invitasjonsepost_til_sending(_id uuid, _token text)
returns table (til text, status text, gjeldende boolean, org text, rolle text, tilgangsrolle text,
               invitert_av text, invitert_av_epost text, utloper timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return query
  select e.til, e.status,
         i.token_hash = sha256(convert_to(coalesce(_token, ''), 'UTF8')) and i.akseptert_at is null and i.utloper > now(),
         o.navn, i.rolle, t.navn, a.navn, a.epost, i.utloper
    from faktura.invitasjonseposter e
    join faktura.invitasjoner i on i.id = e.invitasjon_id
    join faktura.organisasjoner o on o.id = i.org_id
    left join faktura.tilgangsroller t on t.org_id = i.org_id and t.id = i.tilgangsrolle_id
    left join faktura.brukere a on a.id = i.invitert_av
   where e.id = _id;
end $$;

-- Hvordan det gikk: sendt (med id-en hos Resend) eller feilet (med feilen, fra workeren, eller fra
-- API-et når e-posten ikke kom i kø). Et nytt forsøk som feiler, gjør ikke en sendt e-post feilet.
create function faktura.invitasjonsepost_sendt(_id uuid, _ekstern_id text, _feil text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if _feil is null then
    update faktura.invitasjonseposter
       set status = case when status in ('venter', 'feilet') then 'sendt' else status end,
           ekstern_id = coalesce(ekstern_id, _ekstern_id),
           detaljer = case when status in ('venter', 'feilet') then null else detaljer end,
           siste_hendelse_at = now()
     where id = _id;
  else
    update faktura.invitasjonseposter
       set status = 'feilet', detaljer = left(_feil, 500), siste_hendelse_at = now()
     where id = _id and status in ('venter', 'feilet');
  end if;
end $$;

-- Som i 0105, og hendelsene for invitasjonse-postene. Retur og klage vinner alltid; «forsinket»
-- overstyrer ikke «levert».
create or replace function faktura.oppdater_epoststatus(_ekstern_id text, _status text, _detaljer text default null)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  e faktura.eposter;
  l faktura.epostbekreftelser;
  v faktura.invitasjonseposter;
begin
  select * into e from faktura.eposter where ekstern_id = _ekstern_id for update;
  if not found then
    select * into l from faktura.epostbekreftelser where ekstern_id = _ekstern_id for update;
    if found then
      if l.status in ('sprett', 'klage') or (_status = 'forsinket' and l.status = 'levert') then return true; end if;
      update faktura.epostbekreftelser
         set status = _status, detaljer = coalesce(_detaljer, detaljer), siste_hendelse_at = now()
       where id = l.id;
      return true;
    end if;
    select * into v from faktura.invitasjonseposter where ekstern_id = _ekstern_id for update;
    if not found then return false; end if;
    if v.status in ('sprett', 'klage') or (_status = 'forsinket' and v.status = 'levert') then return true; end if;
    update faktura.invitasjonseposter
       set status = _status, detaljer = coalesce(_detaljer, detaljer), siste_hendelse_at = now()
     where id = v.id;
    return true;
  end if;
  if e.status in ('sprett', 'klage') then return true; end if;
  if _status = 'forsinket' and e.status = 'levert' then return true; end if;
  update faktura.eposter
     set status = _status, detaljer = coalesce(_detaljer, detaljer), siste_hendelse_at = now()
   where id = e.id;
  if _status in ('sprett', 'klage') then
    insert into faktura.utboks (org_id, hendelse, aggregat_id, data)
    values (e.org_id, case _status when 'sprett' then 'epost.sprett' else 'epost.klage' end, coalesce(e.faktura_id, e.id),
            jsonb_build_object('faktura_id', e.faktura_id, 'til', e.til, 'detaljer', _detaljer));
  end if;
  return true;
end $$;

-- Innsyn (som i 0145): invitasjonene til adressen har med e-postene som er sendt (adressen,
-- statusen og når). Lenkene er ikke med.
create or replace function faktura.mine_opplysninger() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _b faktura.brukere;
begin
  select * into _b from faktura.brukere where id = faktura.bruker_id() and status <> 'slettet';
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;
  return jsonb_build_object(
    'om', 'Opplysningene Admin Konsoll (MedInnova AS) har lagret om kontoen din. Det organisasjonene har '
          || 'registrert om deg, for eksempel ansattkortet, timene og lønnen, hører til dem: be organisasjonen om '
          || 'innsyn i det. Henvendelser du har sendt til post@adminkonsoll.no, får du ved å skrive dit. Passordet '
          || 'ligger bare som hash i innloggingstjenesten og er ikke med.',
    'laget', now(),
    'konto', jsonb_build_object(
      'epost', _b.epost, 'navn', _b.navn, 'opprettet', _b.opprettet, 'oppdatert', _b.oppdatert,
      'status', _b.status, 'behandlet', _b.behandlet_at, 'avvist_grunn', _b.avvist_grunn,
      'epost_bekreftet', _b.epost_bekreftet, 'epost_bekreftet_at', _b.epost_bekreftet_at,
      'registrert_som', _b.registrert_som, 'oppgitt_orgnr', _b.oppgitt_orgnr, 'oppgitt_orgnavn', _b.oppgitt_orgnavn),
    'moduler', coalesce((select jsonb_agg(m.modul order by m.modul) from faktura.bruker_moduler m where m.bruker_id = _b.id), '[]'::jsonb),
    'organisasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('navn', o.navn, 'orgnr', o.orgnr, 'rolle', m.rolle, 'medlem_fra', m.opprettet) order by o.navn)
        from faktura.medlemmer m join faktura.organisasjoner o on o.id = m.org_id
       where m.bruker_id = _b.id), '[]'::jsonb),
    'avtaler_godtatt', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'bruksvilkar', g.vilkar_versjon,
                                          'databehandleravtale', g.databehandleravtale_versjon, 'godtatt', g.godtatt_at)
                       order by g.godtatt_at)
        from faktura.avtalegodkjenninger g join faktura.organisasjoner o on o.id = g.org_id
       where g.godtatt_av = _b.id), '[]'::jsonb),
    'passkeys', coalesce((
      select jsonb_agg(jsonb_build_object('navn', p.navn, 'enhetstype', p.enhetstype, 'sikkerhetskopiert', p.sikkerhetskopiert,
                                          'domene', p.rp_id, 'opprettet', p.opprettet, 'sist_brukt', p.sist_brukt)
                       order by p.opprettet)
        from faktura.passkeys p where p.bruker_id = _b.id), '[]'::jsonb),
    'push_varsler', jsonb_build_object(
      'enheter', coalesce((
        select jsonb_agg(jsonb_build_object('enhet', a.enhet, 'opprettet', a.opprettet, 'sist_sendt', a.sist_sendt) order by a.opprettet)
          from faktura.push_abonnementer a where a.bruker_id = _b.id), '[]'::jsonb),
      'valg', (select v.valg from faktura.push_valg v where v.bruker_id = _b.id)),
    -- Google-kontoene, og organisasjonene som kopieres til hver av dem (mappenavnene, ikke id-ene).
    'google_disk', coalesce((
      select jsonb_agg(jsonb_build_object(
               'google_epost', k.google_epost, 'status', k.status, 'opprettet', k.opprettet, 'oppdatert', k.oppdatert,
               'organisasjoner', coalesce((
                 select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'kopierer', d.aktiv,
                                                     'mappe', coalesce(d.valgt_mappe_navn, 'Admin Konsoll'),
                                                     'rett_i_mappen', d.valgt_mappe is not null, 'sist_kopiert', d.sist_kopiert)
                                  order by o.navn)
                   from faktura.disk_organisasjoner d join faktura.organisasjoner o on o.id = d.org_id
                  where d.kobling_id = k.id), '[]'::jsonb))
             order by k.opprettet)
        from faktura.disk_koblinger k where k.bruker_id = _b.id), '[]'::jsonb),
    'invitasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'rolle', i.rolle, 'sendt', i.opprettet,
                                          'utloper', i.utloper, 'tatt_imot', i.akseptert_at,
                                          'eposter', coalesce((
                                            select jsonb_agg(jsonb_build_object('til', e.til, 'status', e.status, 'sendt', e.opprettet,
                                                                                'siste_hendelse', e.siste_hendelse_at)
                                                             order by e.opprettet)
                                              from faktura.invitasjonseposter e where e.invitasjon_id = i.id), '[]'::jsonb))
                       order by i.opprettet)
        from faktura.invitasjoner i join faktura.organisasjoner o on o.id = i.org_id
       where i.akseptert_av = _b.id or (i.akseptert_at is null and lower(i.epost) = lower(_b.epost))), '[]'::jsonb),
    'epostbekreftelser', coalesce((
      select jsonb_agg(jsonb_build_object('til', e.til, 'status', e.status, 'sendt', e.opprettet, 'siste_hendelse', e.siste_hendelse_at)
                       order by e.opprettet)
        from faktura.epostbekreftelser e where e.bruker_id = _b.id), '[]'::jsonb),
    'beskjeder_lest', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'lest', l.lest) order by o.navn)
        from faktura.beskjed_lest l join faktura.organisasjoner o on o.id = l.org_id
       where l.bruker_id = _b.id), '[]'::jsonb),
    'ansattkort', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'orgnr', o.orgnr) order by o.navn)
        from faktura.ansatte a join faktura.organisasjoner o on o.id = a.org_id
       where a.bruker_id = _b.id), '[]'::jsonb),
    -- KI-assistentene brukeren har koblet til (MCP), også de som er koblet fra, med organisasjonene
    -- (når de ble lagt til og tatt ut). Tokenene er ikke med.
    'ki_tilkoblinger', coalesce((
      select jsonb_agg(jsonb_build_object(
               'assistent', t.klient_navn, 'tilganger', to_jsonb(t.tilganger),
               'organisasjoner', coalesce((
                 select jsonb_agg(jsonb_build_object('navn', o.navn, 'lagt_til', l.opprettet, 'fjernet', l.fjernet_at)
                                  order by o.navn, o.id)
                   from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
                  where l.tilkobling_id = t.id), '[]'::jsonb),
               'koblet_til', t.opprettet, 'sist_brukt', t.sist_brukt, 'koblet_fra', t.trukket_at)
             order by t.opprettet)
        from faktura.oauth_tilkoblinger t
       where t.bruker_id = _b.id), '[]'::jsonb)
  );
end $$;

revoke all on function
  faktura.inviter_paa_epost(uuid, text, text, uuid), faktura.send_invitasjon_igjen(uuid, uuid), faktura.trekk_invitasjon(uuid, uuid),
  faktura.org_invitasjoner(uuid), faktura.invitasjonsepost_til_sending(uuid, text), faktura.invitasjonsepost_sendt(uuid, text, text)
from public;
grant execute on function
  faktura.inviter_paa_epost(uuid, text, text, uuid), faktura.send_invitasjon_igjen(uuid, uuid), faktura.trekk_invitasjon(uuid, uuid),
  faktura.org_invitasjoner(uuid), faktura.invitasjonsepost_sendt(uuid, text, text)
to faktura_app;
grant execute on function faktura.invitasjonsepost_til_sending(uuid, text) to faktura_system;
