-- INICIO DEL ARCHIVO COMPLETO — SWP TPV — 004_realtime.sql
-- Ejecutar ENTERO en SQL Editor como postgres, después de 001, 002 y 003.
-- Conserva las 27 tablas, sus datos, las 26 políticas y las RPC anteriores.
-- Publica 12 tablas operativas en supabase_realtime. No concede accesos nuevos.
-- No crea usuarios, negocios, productos de ejemplo ni conexiones WebSocket.
-- Las suscripciones y la cola offline del navegador se añadirán en JavaScript.
-- Requiere PostgreSQL 15+ y wal_level=logical (entorno Supabase).
-- Instalación única. La repetición se detiene antes de efectuar cambios.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

do $tpv_precheck$
begin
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

-- Supabase no puede aplicar RLS a los eventos DELETE. La aplicación usa
-- active=false y operaciones de anulación/devolución, no borrados físicos.
-- Se bloquean DELETE y TRUNCATE en las tablas publicadas para conservar esa
-- estrategia incluso ante un borrado accidental desde el SQL Editor.
-- Los históricos financieros mantienen además sus protecciones de 003.
create function tpv_private.realtime_preserve_rows()
returns trigger language plpgsql set search_path = '' as $tpv_preserve_rows$
begin
  raise exception using errcode='55000',
    message='Tabla Realtime protegida: usa desactivación, anulación o devolución; no borres ni vacíes registros.';
end;
$tpv_preserve_rows$;
revoke all on function tpv_private.realtime_preserve_rows() from public,anon,authenticated;

do $tpv_realtime_setup$
declare
  v_tables constant text[] := array[
    'tpv_businesses','tpv_devices','tpv_tax_rates','tpv_categories','tpv_products',
    'tpv_zones','tpv_tables','tpv_orders','tpv_order_items',
    'tpv_cash_registers','tpv_cash_sessions','tpv_sales'
  ];
  v_table text;
  v_oid oid;
  v_publication pg_catalog.pg_publication%rowtype;
begin
  -- Validar la configuración previa antes de alterar la publicación.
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

  -- En Supabase suele existir. Si falta, crearla sin DELETE ni TRUNCATE.
  -- No se usan DROP PUBLICATION, SET TABLE ni cambios globales de opciones.
  -- Las tablas de otras aplicaciones ya publicadas permanecen intactas.
  if v_publication.oid is null then
    execute 'create publication supabase_realtime with (publish=''insert,update'')';
  end if;

  foreach v_table in array v_tables loop
    -- Solo se necesita la clave anterior: el cliente recargará el estado actual.
    -- No usar REPLICA IDENTITY FULL para enviar copias de filas anteriores.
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

-- CONTRATO PARA EL FUTURO CLIENTE JAVASCRIPT
-- 1. Iniciar sesión antes de suscribirse. Nunca usar service_role en el navegador.
-- 2. Suscribir solo tablas permitidas al rol, eventos INSERT y UPDATE,
--    con filtro business_id=eq.UUID. En tpv_businesses el filtro es id=eq.UUID.
--    El filtro reduce tráfico; las políticas RLS son la autorización real.
-- 3. Los eventos son avisos: agruparlos y recargar mediante SELECT/RPC con RLS.
--    Evitar aplicar ciegamente payload.old o mezclarlo con la cola offline.
-- 4. Al recuperar conexión: restablecer sesión y canal, recargar estado, enviar
--    la cola con las mismas operation_id de 003 y volver a recargar al terminar.
--    Recargar también al recibir SUBSCRIBED y al volver al primer plano.
--    Resolver CONFLICTO_VERSION antes de reenviar una operación modificada.
-- 5. Reconsultar periódicamente tpv_get_my_access() y al cambiar sesión/foco.
--    Una revocación puede impedir recibir el propio evento de cambio: Realtime
--    no sustituye la comprobación de permisos ni la limpieza de caché al salir.
-- 6. Cambios en products avisan de ajustes/ventas/devoluciones de stock.
--    Cambios en sales o cash_sessions avisan para recargar ventas, líneas,
--    impuestos, pagos, documentos, movimientos e informes que el rol pueda ver.
--    003 incrementa la versión de caja en cada cobro, devolución o movimiento.
-- 7. NO publicar roles, role_permissions, members, permissions,
--    schema_migrations, sync_operations o audit_events para propagar permisos.
--    Son consultas autorizadas; no se envían comandos completos por WebSocket.
-- 8. Esta migración no garantiza la entrega de mensajes a equipos desconectados.
--    La recuperación se hace con consultas y la cola idempotente, no con replay.

insert into public.tpv_schema_migrations(version,description)
values('004','Realtime para 12 tablas operativas; RLS y privilegios conservados; bloqueos de borrado físico');
commit;

-- Resultado esperado en Supabase: 004 | 27 | 27 | 26 | supabase_realtime | 12 | true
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

-- FIN DEL ARCHIVO COMPLETO — SWP TPV — 004_realtime.sql
