-- 0146_invitasjon_godkjenner.sql
-- Invitasjonen er godkjenningen. Inviterer en eier eller administrator noen til organisasjonen (under
-- Innstillinger → Brukere, eller en ansatt fra ansattkortet), godkjenner organisasjonen kontoen, og
-- plattformadministratorene har ingenting med den å gjøre (0043_kontogodkjenning.sql). Før fikk de
-- likevel e-post om at en ny konto ventet på godkjenning, og kontoen sto i lista deres, når den
-- inviterte laget kontoen sin og bekreftet e-postadressen før invitasjonen var tatt imot. Lenken i
-- invitasjonen ble ofte borte underveis (lenken som bekrefter adressen, åpner appen på nytt), og da
-- ventet den inviterte på plattformadministratoren.
--
-- Nå: så lenge en invitasjon til e-postadressen venter (ikke tatt imot og ikke utløpt), meldes kontoen
-- ikke til plattformadministratorene (meld_konto), og den står ikke blant kontoene som venter på
-- godkjenning (admin_kontoer_venter). Den inviterte ser invitasjonene til den bekreftede adressen sin
-- (mine_invitasjoner) og tar imot én uten lenken (aksepter_min_invitasjon). Utløper invitasjonen uten
-- at den er tatt imot, er kontoen som andre nye kontoer: den meldes og venter på
-- plattformadministratoren.
--
-- Å ta imot en invitasjon man alt har tatt imot (lenken to ganger, eller i to faner: en med lenken og
-- en fra lenken som bekreftet adressen), gir organisasjonen tilbake i stedet for en feil, så lenge man
-- fortsatt er med i den.

-- En invitasjon til adressen venter. Bare for funksjonene under.
create function faktura.har_ventende_invitasjon(_epost text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from faktura.invitasjoner i
                  where i.epost = lower(btrim(_epost)) and i.akseptert_at is null and i.utloper > now());
$$;
revoke all on function faktura.har_ventende_invitasjon(text) from public;

-- Som i 0044, men ikke mens en invitasjon venter: organisasjonen godkjenner kontoen. Meldingen er ikke
-- brukt opp; utløper invitasjonen, meldes kontoen neste gang.
create or replace function faktura.meld_konto() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.brukere b set varslet_at = now()
   where b.id = faktura.bruker_id() and b.status = 'venter' and b.varslet_at is null and length(btrim(coalesce(b.navn, ''))) >= 2
     and exists (select 1 from faktura.bruker_moduler m where m.bruker_id = b.id)
     and not faktura.har_ventende_invitasjon(b.epost);
  return found;
end $$;

-- Som i 0126, uten kontoene som er invitert av en organisasjon (de godkjennes av invitasjonen).
create or replace function faktura.admin_kontoer_venter()
returns table (id uuid, epost text, navn text, opprettet timestamptz, varslet_at timestamptz, moduler text[],
               epost_bekreftet boolean, bekreftelse jsonb, registrert_som text, oppgitt_orgnr text, oppgitt_orgnavn text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return query
  select b.id, b.epost, b.navn, b.opprettet, b.varslet_at, faktura.bruker_modulliste(b.id),
         coalesce(b.epost_bekreftet, false),
         (select jsonb_build_object('opprettet', e.opprettet, 'status', e.status, 'detaljer', e.detaljer,
                                    'av_admin', e.sendt_av is not null, 'antall', count(*) over ())
            from faktura.epostbekreftelser e
           where e.bruker_id = b.id
           order by e.opprettet desc
           limit 1),
         b.registrert_som, b.oppgitt_orgnr, b.oppgitt_orgnavn
    from faktura.brukere b
   where b.status = 'venter'
     and not faktura.har_ventende_invitasjon(b.epost)
   order by b.opprettet;
end $$;

-- Å ta imot en invitasjon (som i 0111): medlem med rollen fra invitasjonen, koblet til den ansatte
-- for en ansatt, og en konto som venter, er godkjent. Bare for funksjonene under, som har sjekket
-- invitasjonen og e-postadressen.
create function faktura.ta_imot_invitasjon(_inv faktura.invitasjoner, _bruker faktura.brukere) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  if _bruker.status = 'avvist' then
    raise exception 'Kontoen er ikke godkjent' using errcode = 'FA403';
  end if;
  insert into faktura.medlemmer (org_id, bruker_id, rolle, tilgangsrolle_id) values (_inv.org_id, _bruker.id, _inv.rolle, _inv.tilgangsrolle_id)
  on conflict (org_id, bruker_id) do nothing;
  if _inv.ansatt_id is not null then
    if exists (select 1 from faktura.ansatte where org_id = _inv.org_id and bruker_id = _bruker.id and id <> _inv.ansatt_id) then
      raise exception 'Du er alt koblet til en annen ansatt i organisasjonen' using errcode = 'FA409';
    end if;
    update faktura.ansatte set bruker_id = _bruker.id
     where org_id = _inv.org_id and id = _inv.ansatt_id and (bruker_id is null or bruker_id = _bruker.id);
  end if;
  update faktura.invitasjoner set akseptert_av = _bruker.id, akseptert_at = now() where id = _inv.id;
  if _bruker.status = 'venter' then
    update faktura.brukere set status = 'godkjent', behandlet_at = now() where id = _bruker.id;
  end if;
  return _inv.org_id;
end $$;
revoke all on function faktura.ta_imot_invitasjon(faktura.invitasjoner, faktura.brukere) from public;

-- Invitasjonen er tatt imot av den samme, som fortsatt er med i organisasjonen: ingenting å gjøre.
-- Er man tatt ut av organisasjonen etterpå, gjelder ikke invitasjonen lenger.
create function faktura.tatt_imot_alt(_inv faktura.invitasjoner, _bruker faktura.brukere) returns boolean
language sql stable security definer set search_path = '' as $$
  select _inv.akseptert_av = _bruker.id
     and exists (select 1 from faktura.medlemmer m where m.org_id = _inv.org_id and m.bruker_id = _bruker.id);
$$;
revoke all on function faktura.tatt_imot_alt(faktura.invitasjoner, faktura.brukere) from public;

-- Som i 0111 (lenken i invitasjonen), med det felles over.
create or replace function faktura.aksepter_invitasjon(_token text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  inv faktura.invitasjoner;
  bruker faktura.brukere;
begin
  select * into bruker from faktura.brukere where id = faktura.bruker_id();
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;

  select * into inv from faktura.invitasjoner
   where token_hash = sha256(convert_to(_token, 'UTF8')) for update;
  if found and faktura.tatt_imot_alt(inv, bruker) then return inv.org_id; end if;
  if not found or inv.akseptert_at is not null or inv.utloper < now() then
    raise exception 'Invitasjonen er ugyldig eller utløpt' using errcode = 'FA404';
  end if;
  if inv.epost <> bruker.epost then
    raise exception 'Invitasjonen gjelder en annen e-postadresse' using errcode = 'FA403';
  end if;
  return faktura.ta_imot_invitasjon(inv, bruker);
end $$;

-- Invitasjonene til den innloggedes adresse som venter (ikke tatt imot, ikke utløpt), den nyeste fra
-- hver organisasjon den ikke er med i fra før. Bare med en bekreftet adresse: ellers kunne hvem som
-- helst lage en konto med en annens adresse og se hvem som har invitert den.
create function faktura.mine_invitasjoner() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _b faktura.brukere;
begin
  select * into _b from faktura.brukere where id = faktura.bruker_id();
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;
  if not coalesce(_b.epost_bekreftet, false) then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'org', x.org, 'rolle', x.rolle, 'tilgangsrolle', x.tilgangsrolle,
                                        'invitert_av', x.invitert_av, 'utloper', x.utloper) order by x.opprettet desc)
      from (select distinct on (i.org_id) i.id, o.navn as org, i.rolle, t.navn as tilgangsrolle,
                   coalesce(nullif(btrim(a.navn), ''), a.epost) as invitert_av, i.utloper, i.opprettet
              from faktura.invitasjoner i
              join faktura.organisasjoner o on o.id = i.org_id
              left join faktura.tilgangsroller t on t.org_id = i.org_id and t.id = i.tilgangsrolle_id
              left join faktura.brukere a on a.id = i.invitert_av
             where i.epost = _b.epost and i.akseptert_at is null and i.utloper > now()
               and not exists (select 1 from faktura.medlemmer m where m.org_id = i.org_id and m.bruker_id = _b.id)
             order by i.org_id, i.opprettet desc) x
  ), '[]'::jsonb);
end $$;

-- Tar imot en av invitasjonene over (_id fra mine_invitasjoner), uten lenken. Den bekreftede adressen
-- er beviset, slik lenken er det: begge krever at invitasjonen gjelder adressen. En invitasjon til en
-- annen adresse finnes ikke for den innloggede.
create function faktura.aksepter_min_invitasjon(_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  _inv faktura.invitasjoner;
  _b faktura.brukere;
begin
  select * into _b from faktura.brukere where id = faktura.bruker_id();
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;
  if not coalesce(_b.epost_bekreftet, false) then
    raise exception 'Bekreft e-postadressen din først' using errcode = 'FA403';
  end if;
  select * into _inv from faktura.invitasjoner where id = _id for update;
  if found and faktura.tatt_imot_alt(_inv, _b) then return _inv.org_id; end if;
  if not found or _inv.epost <> _b.epost or _inv.akseptert_at is not null or _inv.utloper < now() then
    raise exception 'Invitasjonen er ugyldig eller utløpt' using errcode = 'FA404';
  end if;
  return faktura.ta_imot_invitasjon(_inv, _b);
end $$;

revoke all on function faktura.mine_invitasjoner(), faktura.aksepter_min_invitasjon(uuid) from public;
grant execute on function faktura.mine_invitasjoner(), faktura.aksepter_min_invitasjon(uuid) to faktura_app;
