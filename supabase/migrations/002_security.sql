-- INICIO DEL ARCHIVO COMPLETO — SWP TPV — 002_security.sql
-- Requisito: 001_schema.sql aplicado. Ejecutar ENTERO en SQL Editor como postgres.
-- Define 30 permisos, plantillas de 3 roles y 26 políticas de lectura.
-- NO crea cuentas, negocios ni ventas. seed.sql inicializará SWP y sus roles.
-- NO permite escrituras directas desde el navegador, tampoco al administrador.
-- 003_operations.sql añadirá las funciones de escritura con autorización,
-- validación, transacciones y auditoría. La aplicación aún no está terminada.
-- El esquema tpv_private NO se debe añadir a los esquemas expuestos de la API.
-- Conserva las 27 tablas y sus datos; añade políticas y ajusta privilegios.
-- No contiene DROP, DELETE ni TRUNCATE como instrucciones de modificación.
-- Instalación única: una segunda ejecución se detiene sin cambiar los datos.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

do $tpv_precheck$
begin
  if current_user <> 'postgres' then
    raise exception 'Ejecuta este archivo con el rol postgres del SQL Editor.';
  end if;
  if to_regclass('public.tpv_schema_migrations') is null then
    raise exception 'Primero debes ejecutar completo el archivo 001_schema.sql.';
  end if;
  if not exists (select 1 from public.tpv_schema_migrations where version = '001') then
    raise exception 'No consta aplicada la migración 001.';
  end if;
  if exists (select 1 from public.tpv_schema_migrations where version = '002') then
    raise exception 'La migración 002 ya está aplicada. No hace falta repetirla.';
  end if;
  -- Una política permisiva anterior podría ampliar el acceso con OR.
  -- Si alguien añadió políticas manuales, parar para revisarlas, sin borrarlas.
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and left(tablename, 4) = 'tpv_'
  ) then
    raise exception 'Hay políticas previas en tablas TPV. Revisa antes de continuar; no se ha borrado ninguna.';
  end if;
end;
$tpv_precheck$;

-- Esquema de funciones auxiliares. Sin tablas, claves ni contraseñas.
-- USAGE permite evaluar las políticas; no lo publica en la API de Supabase.
create schema tpv_private authorization postgres;
revoke all on schema tpv_private from public, anon, authenticated;
grant usage on schema tpv_private to authenticated;

-- Catálogo de capacidades de la aplicación. Ampliable por migraciones.
insert into public.tpv_permissions(code, description) values
  ('business.read',       'Consultar identidad y configuración del negocio'),
  ('settings.manage',     'Cambiar configuración, identidad, logo e impuestos'),
  ('catalog.read',        'Consultar categorías, productos, precios y disponibilidad'),
  ('catalog.manage',      'Crear y modificar categorías, productos y precios'),
  ('layout.read',         'Consultar zonas, mesas y barra'),
  ('layout.manage',       'Configurar zonas, mesas y barra'),
  ('orders.read',         'Consultar comandas y sus líneas'),
  ('orders.write',        'Abrir y modificar comandas, notas y solicitud de cuenta'),
  ('orders.discount',     'Autorizar y aplicar descuentos'),
  ('orders.cancel',       'Autorizar anulaciones de comandas y líneas'),
  ('preparation.read',    'Consultar comandas de cocina y barra'),
  ('preparation.update',  'Actualizar estados de preparación y servicio'),
  ('sales.read',          'Consultar ventas, líneas, impuestos y pagos'),
  ('payments.collect',    'Registrar cobros y dividir cuentas'),
  ('payments.refund',     'Autorizar y registrar devoluciones'),
  ('documents.read',     'Consultar documentos y descargar sus PDF'),
  ('documents.issue',    'Emitir documentos mediante funciones protegidas'),
  ('cash.read',           'Consultar cajas, jornadas y movimientos'),
  ('cash.operate',        'Abrir y cerrar jornadas y registrar entradas y salidas'),
  ('cash.manage',         'Configurar cajas y sus opciones'),
  ('inventory.read',      'Consultar movimientos e histórico de existencias'),
  ('inventory.manage',    'Registrar entradas, mermas y ajustes de existencias'),
  ('reports.read',        'Acceder al módulo de informes generales'),
  ('users.read',          'Consultar miembros y roles del negocio'),
  ('users.manage',        'Gestionar accesos y asignaciones de miembros'),
  ('roles.manage',        'Gestionar roles y sus permisos'),
  ('devices.read',        'Consultar equipos registrados'),
  ('devices.manage',      'Registrar, renombrar y desactivar equipos'),
  ('audit.read',          'Consultar auditoría y comandos sincronizados del negocio'),
  ('sync.read_own',       'Consultar el resultado de los propios comandos sincronizados');

-- Funciones con SECURITY DEFINER para evitar recursión de las políticas de
-- miembros/roles. Son propiedad de postgres y usan nombres cualificados.
-- La identidad SIEMPRE procede de auth.uid(), nunca de un parámetro del cliente.
-- No se confía en user_metadata ni en un rol enviado desde JavaScript.

create function tpv_private.member_businesses()
returns setof uuid
language sql stable security definer set search_path = ''
as $tpv_member_businesses$
  select m.business_id
  from public.tpv_members m
  join public.tpv_roles r on r.business_id = m.business_id and r.id = m.role_id
  join public.tpv_businesses b on b.id = m.business_id
  where m.user_id = (select auth.uid()) and m.active and r.active and b.active;
$tpv_member_businesses$;
revoke all on function tpv_private.member_businesses() from public, anon, authenticated;
grant execute on function tpv_private.member_businesses() to authenticated;

create function tpv_private.allowed_businesses(p_permission text)
returns setof uuid
language sql stable security definer set search_path = ''
as $tpv_allowed_businesses$
  select m.business_id
  from public.tpv_members m
  join public.tpv_roles r on r.business_id = m.business_id and r.id = m.role_id
  join public.tpv_businesses b on b.id = m.business_id
  join public.tpv_role_permissions rp on rp.business_id = r.business_id and rp.role_id = r.id
  where m.user_id = (select auth.uid()) and m.active and r.active and b.active
    and rp.permission_code = p_permission;
$tpv_allowed_businesses$;
revoke all on function tpv_private.allowed_businesses(text) from public, anon, authenticated;
grant execute on function tpv_private.allowed_businesses(text) to authenticated;

create function tpv_private.current_role_id(p_business_id uuid)
returns uuid
language sql stable security definer set search_path = ''
as $tpv_current_role$
  select m.role_id
  from public.tpv_members m
  join public.tpv_roles r on r.business_id = m.business_id and r.id = m.role_id
  join public.tpv_businesses b on b.id = m.business_id
  where m.business_id = p_business_id and m.user_id = (select auth.uid())
    and m.active and r.active and b.active;
$tpv_current_role$;
revoke all on function tpv_private.current_role_id(uuid) from public, anon, authenticated;
grant execute on function tpv_private.current_role_id(uuid) to authenticated;

-- Para las futuras RPC de 003. Sin parámetro de usuario ni excepciones por rol.
create function tpv_private.has_permission(p_business_id uuid, p_permission text)
returns boolean
language sql stable security invoker set search_path = ''
as $tpv_has_permission$
  select exists (
    select 1 from tpv_private.allowed_businesses(p_permission) as a(business_id)
    where a.business_id = p_business_id
  );
$tpv_has_permission$;
revoke all on function tpv_private.has_permission(uuid, text) from public, anon, authenticated;
grant execute on function tpv_private.has_permission(uuid, text) to authenticated;

-- Plantillas iniciales. Solo postgres podrá ejecutarlas durante seed.sql.
-- Los roles se crean por negocio, sin cuentas ni contraseñas predeterminadas.
-- Si un rol ya existe, NO se restablecen sus permisos: se respetan sus cambios.
create function tpv_private.initialize_roles(p_business_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $tpv_initialize_roles$
declare
  v_role_id uuid;
  v_template record;
begin
  if not exists (select 1 from public.tpv_businesses where id = p_business_id and active) then
    raise exception 'El negocio no existe o está inactivo.';
  end if;
  for v_template in
    select * from (values
      ('admin', 'Administrador', null::text[]),
      ('cashier', 'Cajero', array[
        'business.read','catalog.read','layout.read','orders.read','orders.write',
        'preparation.read','preparation.update','sales.read','payments.collect',
        'documents.read','documents.issue','cash.read','cash.operate','sync.read_own'
      ]::text[]),
      ('waiter', 'Camarero', array[
        'business.read','catalog.read','layout.read','orders.read','orders.write',
        'preparation.read','preparation.update','sync.read_own'
      ]::text[])
    ) as templates(code, name, permissions)
  loop
    v_role_id := null;
    insert into public.tpv_roles(business_id, code, name, is_system)
    values (p_business_id, v_template.code, v_template.name, true)
    on conflict (business_id, code) do nothing returning id into v_role_id;

    if v_role_id is not null then
      insert into public.tpv_role_permissions(business_id, role_id, permission_code)
      select p_business_id, v_role_id, p.code from public.tpv_permissions p
      where v_template.permissions is null or p.code = any(v_template.permissions);
    end if;
  end loop;
end;
$tpv_initialize_roles$;
revoke all on function tpv_private.initialize_roles(uuid) from public, anon, authenticated;

-- Reinforce RLS y retire permisos de cliente antes de dar acceso SELECT.
-- Solo tablas exactas del TPV. Nunca se conceden TRUNCATE, REFERENCES o TRIGGER.
do $tpv_grants$
declare
  v_table text;
begin
  foreach v_table in array array[
    'tpv_schema_migrations','tpv_businesses','tpv_roles','tpv_permissions',
    'tpv_role_permissions','tpv_members','tpv_devices','tpv_tax_rates',
    'tpv_categories','tpv_products','tpv_zones','tpv_tables','tpv_orders',
    'tpv_order_items','tpv_preparation_events','tpv_cash_registers',
    'tpv_cash_sessions','tpv_sales','tpv_sale_items','tpv_sale_taxes',
    'tpv_payments','tpv_cash_movements','tpv_inventory_movements',
    'tpv_document_series','tpv_documents','tpv_sync_operations','tpv_audit_events'
  ] loop
    execute format('alter table public.%I enable row level security', v_table);
    execute format('revoke all on table public.%I from public, anon, authenticated', v_table);
    if v_table <> 'tpv_schema_migrations' then
      execute format('grant select on table public.%I to authenticated', v_table);
    end if;
  end loop;
end;
$tpv_grants$;

-- 26 políticas SELECT. Sin políticas ni privilegios de escritura directa.
-- 1. Configuración y catálogo necesarios para operar.
create policy tpv_read on public.tpv_businesses for select to authenticated
  using (id in (select tpv_private.allowed_businesses('business.read')));

create policy tpv_read on public.tpv_tax_rates for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('catalog.read')));

create policy tpv_read on public.tpv_categories for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('catalog.read')));

create policy tpv_read on public.tpv_products for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('catalog.read')));

create policy tpv_read on public.tpv_zones for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('layout.read')));

create policy tpv_read on public.tpv_tables for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('layout.read')));

-- 2. Identidad propia, administración de miembros y roles.
create policy tpv_read on public.tpv_members for select to authenticated
  using (
    (user_id = (select auth.uid()) and business_id in (select tpv_private.member_businesses()))
    or business_id in (select tpv_private.allowed_businesses('users.read'))
  );

create policy tpv_read on public.tpv_roles for select to authenticated
  using (
    id = tpv_private.current_role_id(business_id)
    or business_id in (select tpv_private.allowed_businesses('users.read'))
    or business_id in (select tpv_private.allowed_businesses('roles.manage'))
  );

create policy tpv_read on public.tpv_role_permissions for select to authenticated
  using (
    role_id = tpv_private.current_role_id(business_id)
    or business_id in (select tpv_private.allowed_businesses('roles.manage'))
  );

-- El catálogo global de nombres de permisos no contiene datos de negocios.
-- Solo lo pueden leer miembros activos de al menos un negocio activo.
create policy tpv_read on public.tpv_permissions for select to authenticated
  using ((select exists (select 1 from tpv_private.member_businesses())));

create policy tpv_read on public.tpv_devices for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('devices.read')));

-- 3. Comandas compartidas y preparación.
create policy tpv_read on public.tpv_orders for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('orders.read')));

create policy tpv_read on public.tpv_order_items for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('orders.read')));

create policy tpv_read on public.tpv_preparation_events for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('preparation.read')));

-- 4. Ventas y caja. El camarero no tiene estos permisos por defecto.
create policy tpv_read on public.tpv_sales for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('sales.read')));

create policy tpv_read on public.tpv_sale_items for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('sales.read')));

create policy tpv_read on public.tpv_sale_taxes for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('sales.read')));

create policy tpv_read on public.tpv_payments for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('sales.read')));

create policy tpv_read on public.tpv_cash_registers for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('cash.read')));

create policy tpv_read on public.tpv_cash_sessions for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('cash.read')));

create policy tpv_read on public.tpv_cash_movements for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('cash.read')));

create policy tpv_read on public.tpv_inventory_movements for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('inventory.read')));

create policy tpv_read on public.tpv_document_series for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('documents.read')));

create policy tpv_read on public.tpv_documents for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('documents.read')));

-- 5. Sincronización: cada persona ve sus comandos; auditoría permite ver todos.
create policy tpv_read on public.tpv_sync_operations for select to authenticated
  using (
    (actor_id = (select auth.uid()) and business_id in (select tpv_private.allowed_businesses('sync.read_own')))
    or business_id in (select tpv_private.allowed_businesses('audit.read'))
  );

create policy tpv_read on public.tpv_audit_events for select to authenticated
  using (business_id in (select tpv_private.allowed_businesses('audit.read')));

-- Única RPC pública de esta migración: devuelve solo el acceso del usuario actual.
-- No acepta un user_id que pudiera usarse para consultar a otra persona.
create function public.tpv_get_my_access()
returns jsonb
language sql stable security definer set search_path = ''
as $tpv_my_access$
  select jsonb_build_object(
    'user_id', (select auth.uid()),
    'businesses', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id,
        'display_name', b.display_name,
        'currency', b.currency,
        'timezone', b.timezone,
        'role', jsonb_build_object('id', r.id, 'code', r.code, 'name', r.name),
        'permissions', coalesce((
          select jsonb_agg(rp.permission_code order by rp.permission_code)
          from public.tpv_role_permissions rp
          where rp.business_id = m.business_id and rp.role_id = m.role_id
        ), '[]'::jsonb)
      ) order by b.display_name, b.id)
      from public.tpv_members m
      join public.tpv_roles r on r.business_id = m.business_id and r.id = m.role_id
      join public.tpv_businesses b on b.id = m.business_id
      where m.user_id = (select auth.uid()) and m.active and r.active and b.active
    ), '[]'::jsonb)
  );
$tpv_my_access$;
revoke all on function public.tpv_get_my_access() from public, anon, authenticated;
grant execute on function public.tpv_get_my_access() to authenticated;

comment on schema tpv_private is
  'Funciones internas TPV. Mantener fuera de los esquemas expuestos de Supabase Data API.';
comment on function tpv_private.initialize_roles(uuid) is
  'Inicializador reservado a postgres para seed.sql. Crea solo roles que falten; no restaura permisos modificados.';
comment on function public.tpv_get_my_access() is
  'Identidad y permisos efectivos del usuario autenticado; no acepta identidad externa.';

-- Comprobaciones antes de confirmar: un fallo revierte toda esta migración.
do $tpv_verify$
begin
  if (select count(*) from pg_catalog.pg_policies
      where schemaname = 'public' and left(tablename, 4) = 'tpv_') <> 26 then
    raise exception 'La verificación de políticas no coincide con las 26 esperadas.';
  end if;
  if exists (
    select 1 from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and left(c.relname, 4) = 'tpv_'
      and (not c.relrowsecurity
        or has_table_privilege('anon', c.oid, 'SELECT')
        or has_table_privilege('anon', c.oid, 'INSERT')
        or has_table_privilege('authenticated', c.oid, 'INSERT')
        or has_table_privilege('authenticated', c.oid, 'UPDATE')
        or has_table_privilege('authenticated', c.oid, 'DELETE')
        or has_table_privilege('authenticated', c.oid, 'TRUNCATE'))
  ) then
    raise exception 'Fallo en comprobación de RLS o privilegios TPV.';
  end if;
end;
$tpv_verify$;

insert into public.tpv_schema_migrations(version, description)
values ('002', 'RLS por negocio y capacidad; 30 permisos, 26 políticas SELECT y plantillas de roles');

commit;

-- Resultado esperado: 002 | 27 | 27 | 26 | 30
select
  (select version from public.tpv_schema_migrations where version = '002') as migracion,
  count(*) as tablas_tpv,
  count(*) filter (where c.relrowsecurity) as tablas_con_rls,
  (select count(*) from pg_catalog.pg_policies
    where schemaname = 'public' and left(tablename, 4) = 'tpv_') as politicas_lectura,
  (select count(*) from public.tpv_permissions) as permisos
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and left(c.relname, 4) = 'tpv_';

-- FIN DEL ARCHIVO COMPLETO — SWP TPV — 002_security.sql
