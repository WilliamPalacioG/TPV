begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

do $tpv_precheck$begin
  if current_user <> 'postgres' then raise exception 'Selecciona el rol postgres en SQL Editor.'; end if;
  if current_setting('server_version_num')::integer < 150000 then
    raise exception 'Esta migración requiere PostgreSQL 15 o posterior.';
  end if;
  if to_regclass('public.tpv_schema_migrations') is null then raise exception 'Primero debes ejecutar 001, 002 y 003.'; end if;
  if not exists(select 1 from public.tpv_schema_migrations where version='003') then
    raise exception 'Primero debes completar la migración 003.';
  end if;
  if exists(select 1 from public.tpv_schema_migrations where version='004') then
    raise exception 'La migración 004 ya está aplicada; no la repitas.';
  end if;
  if current_setting('wal_level') <> 'logical' then
    raise exception 'El proyecto no tiene wal_level=logical. Revisa la configuración del proyecto Supabase antes de continuar.';
  end if;
end;
$tpv_precheck$;

create function tpv_private.realtime_preserve_rows()
returns trigger language plpgsql set search_path = '' as $tpv_preserve_rows$begin
  raise exception using errcode='55000',
    message='Tabla Realtime protegida: usa desactivación, anulación o devolución; no borres ni vacíes registros.';
end;
$tpv_preserve_rows$;
revoke all on function tpv_private.realtime_preserve_rows() from public,anon,authenticated;

do $tpv_realtime_setup$declare
  v_tables constant text[] := array[
    'tpv_businesses','tpv_devices','tpv_tax_rates','tpv_categories','tpv_products',
    'tpv_zones','tpv_tables','tpv_orders','tpv_order_items',
    'tpv_cash_registers','tpv_cash_sessions','tpv_sales'
  ];
  v_table text;
  v_oid oid;
  v_publication pg_catalog.pg_publication%rowtype;
begin
  
  select * into v_publication from pg_catalog.pg_publication where pubname='supabase_realtime';
  if found then
    if v_publication.puballtables or exists(
      select 1 from pg_catalog.pg_publication_namespace where pnpubid=v_publication.oid
    ) then
      raise exception 'supabase_realtime publica tablas o esquemas completos. Revisa su configuración; no se ha sustituido ni eliminado la publicación.';
    end if;
    if not v_publication.pubinsert or not v_publication.pubupdate then
      raise exception 'La publicación existente debe admitir INSERT y UPDATE. No se han cambiado sus opciones.';
    end if;
    if exists(
      select 1 from pg_catalog.pg_publication_tables
      where pubname='supabase_realtime' and schemaname='public'
        and left(tablename,4)='tpv_' and not(tablename=any(v_tables))
    ) then
      raise exception 'Hay otras tablas TPV publicadas manualmente. Revisa antes de continuar; este archivo no elimina suscripciones previas.';
    end if;
    if exists(
      select 1 from pg_catalog.pg_publication_rel pr
      join pg_catalog.pg_class c on c.oid=pr.prrelid
      join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where pr.prpubid=v_publication.oid and n.nspname='public' and c.relname=any(v_tables)
        and (pr.prqual is not null or pr.prattrs is not null)
    ) then
      raise exception 'Hay filtros o listas de columnas previos en tablas TPV de la publicación. Revisa esa configuración antes de continuar.';
    end if;
  end if;

  foreach v_table in array v_tables loop
    v_oid := to_regclass(format('public.%I',v_table));
    if v_oid is null then raise exception 'Falta la tabla requerida public.%.',v_table; end if;
    if not exists(select 1 from pg_catalog.pg_class where oid=v_oid and relkind='r' and relpersistence='p' and relrowsecurity) then
      raise exception 'La tabla % debe ser persistente y tener RLS activado.',v_table;
    end if;
    if not exists(select 1 from pg_catalog.pg_index where indrelid=v_oid and indisprimary) then
      raise exception 'La tabla % necesita una clave primaria para Realtime.',v_table;
    end if;
    if not has_table_privilege('authenticated',v_oid,'SELECT')
      or has_table_privilege('anon',v_oid,'SELECT')
      or has_table_privilege('authenticated',v_oid,'INSERT')
      or has_table_privilege('authenticated',v_oid,'UPDATE')
      or has_table_privilege('authenticated',v_oid,'DELETE')
      or has_table_privilege('authenticated',v_oid,'TRUNCATE') then
      raise exception 'Los permisos de % no coinciden con la seguridad de 002. Revísalos antes de continuar.',v_table;
    end if;
    if not exists(select 1 from pg_catalog.pg_policy where polrelid=v_oid and polcmd='r') then
      raise exception 'La tabla % no tiene política de lectura.',v_table;
    end if;
  end loop;

  if v_publication.oid is null then
    execute 'create publication supabase_realtime with (publish=''insert,update'')';
  end if;

  foreach v_table in array v_tables loop

    execute format('alter table public.%I replica identity default',v_table);
    execute format('create trigger tpv_realtime_no_delete before delete on public.%I for each row execute function tpv_private.realtime_preserve_rows()',v_table);
    execute format('create trigger tpv_realtime_no_truncate before truncate on public.%I for each statement execute function tpv_private.realtime_preserve_rows()',v_table);
    if not exists(select 1 from pg_catalog.pg_publication_tables
      where pubname='supabase_realtime' and schemaname='public' and tablename=v_table) then
      execute format('alter publication supabase_realtime add table public.%I',v_table);
    end if;
  end loop;

  if (select count(*) from pg_catalog.pg_publication_tables
    where pubname='supabase_realtime' and schemaname='public' and left(tablename,4)='tpv_') <> cardinality(v_tables) then
    raise exception 'La comprobación de tablas Realtime no coincide con las 12 previstas.';
  end if;
end;
$tpv_realtime_setup$;

comment on function tpv_private.realtime_preserve_rows() is
  'Conserva las filas publicadas. Evita DELETE/TRUNCATE y mantiene la estrategia de desactivación/anulación del TPV.';

insert into public.tpv_schema_migrations(version,description)
values('004','Realtime para 12 tablas operativas; RLS y privilegios conservados; bloqueos de borrado físico');
commit;

select
  (select version from public.tpv_schema_migrations where version='004') as migracion,
  count(*) as tablas_tpv,
  count(*) filter(where c.relrowsecurity) as tablas_con_rls,
  (select count(*) from pg_catalog.pg_policies
    where schemaname='public' and left(tablename,4)='tpv_') as politicas_lectura,
  'supabase_realtime'::text as publicacion,
  (select count(*) from pg_catalog.pg_publication_tables
    where pubname='supabase_realtime' and schemaname='public' and left(tablename,4)='tpv_') as tablas_realtime,
  current_setting('wal_level')='logical' as wal_logico
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind='r' and left(c.relname,4)='tpv_';

