-- SWP TPV — 005_users_roles.sql. Ejecutar ENTERO como postgres tras 004.
-- No crea cuentas Auth, no cambia asignaciones ni añade permisos al personal.
-- Cambios de acceso restringidos a administradores; protección de acceso propio.
begin;
set local lock_timeout='10s';
set local statement_timeout='120s';
do $precheck$
begin
  if current_user<>'postgres' then raise exception 'Ejecuta este archivo como postgres.';end if;
  if to_regclass('public.tpv_schema_migrations') is null then raise exception 'Primero ejecuta 001 a 004.';end if;
  if not exists(select 1 from public.tpv_schema_migrations where version='004') then raise exception 'Falta la migración 004.';end if;
  if exists(select 1 from public.tpv_schema_migrations where version='005') then raise exception '005 ya está aplicada. No la repitas.';end if;
end;$precheck$;

create function tpv_private.require_access_admin(p_business uuid)
returns uuid language plpgsql set search_path='' as $fn$
declare v_role uuid;
begin
  if auth.uid() is null then raise exception using errcode='42501',message='Inicia sesión con un administrador.';end if;
  select r.id into v_role from public.tpv_members m
    join public.tpv_roles r on r.business_id=m.business_id and r.id=m.role_id
    join public.tpv_businesses b on b.id=m.business_id
    where m.business_id=p_business and m.user_id=auth.uid() and m.active and r.active and b.active
      and not exists(select 1 from unnest(array['business.read','users.read','settings.manage','users.manage','roles.manage']) as needed(code)
        where not exists(select 1 from public.tpv_role_permissions rp where rp.business_id=p_business and rp.role_id=r.id and rp.permission_code=needed.code));
  if v_role is null then raise exception using errcode='42501',message='Solo un administrador activo puede gestionar usuarios y roles.';end if;
  return v_role;
end;$fn$;
revoke all on function tpv_private.require_access_admin(uuid) from public,anon,authenticated;

create or replace function tpv_private.ensure_admin(p_business uuid)
returns void language plpgsql set search_path='' as $fn$
begin
  if not exists(select 1 from public.tpv_members m join public.tpv_roles r on r.business_id=m.business_id and r.id=m.role_id
    where m.business_id=p_business and m.active and r.active
      and not exists(select 1 from unnest(array['business.read','users.read','settings.manage','users.manage','roles.manage']) as needed(code)
        where not exists(select 1 from public.tpv_role_permissions rp where rp.business_id=m.business_id and rp.role_id=m.role_id and rp.permission_code=needed.code))) then
    raise exception using errcode='22023',message='Debe quedar un administrador activo con lectura del negocio/usuarios y gestión de ajustes, usuarios y roles.';
  end if;
end;$fn$;
revoke all on function tpv_private.ensure_admin(uuid) from public,anon,authenticated;

-- Se aplica también a llamadas directas al RPC existente. No sustituye sus
-- versiones, transacciones, auditoría ni recibos idempotentes. Se ejecuta tras
-- la búsqueda del recibo: reintentar una operación confirmada no la repite.
create function tpv_private.guard_access_changes()
returns trigger language plpgsql set search_path='' as $fn$
declare v_business uuid;v_actor_role uuid;v_target uuid;v_role public.tpv_roles%rowtype;
begin
  -- SQL Editor y tareas de administración de Auth no se autentican como personal.
  -- No se conceden escrituras directas a anon/authenticated ni se altera RLS.
  if auth.uid() is null then
    if tg_op='DELETE' then return old;else return new;end if;
  end if;
  if tg_op='UPDATE' and new.business_id is distinct from old.business_id then
    raise exception using errcode='22023',message='No se puede trasladar un acceso a otro negocio.';
  end if;
  if tg_op='DELETE' then v_business:=old.business_id;else v_business:=new.business_id;end if;
  v_actor_role:=tpv_private.require_access_admin(v_business);
  if tg_table_name='tpv_members' then
    if tg_op='UPDATE' and new.user_id is distinct from old.user_id then raise exception using errcode='22023',message='El UID de un miembro no se modifica.';end if;
    if tg_op='DELETE' then
      if old.user_id=auth.uid() then raise exception using errcode='22023',message='No puedes eliminar tu propio acceso.';end if;
    elsif new.user_id=auth.uid() then
      if tg_op='INSERT' then
        -- ON CONFLICT de member.assign pasa primero por INSERT: comparar con el
        -- miembro existente, sin tratar una actualización legítima como un alta.
        if exists(select 1 from public.tpv_members m where m.business_id=v_business and m.user_id=auth.uid()
          and (m.role_id is distinct from new.role_id or m.active is distinct from new.active)) then
          raise exception using errcode='22023',message='Otro administrador debe cambiar tu rol o desactivar tu acceso.';
        end if;
      elsif new.role_id is distinct from old.role_id or not new.active then
        raise exception using errcode='22023',message='Otro administrador debe cambiar tu rol o desactivar tu acceso.';
      end if;
    end if;
  elsif tg_table_name='tpv_roles' then
    if tg_op<>'INSERT' then
      if old.is_system and old.code='admin' then raise exception using errcode='22023',message='El rol Administrador del sistema está protegido. Crea otro rol para personalizar.';end if;
      if tg_op='UPDATE' and old.is_system and new.code is distinct from old.code then raise exception using errcode='22023',message='El código de un rol del sistema no se cambia.';end if;
      if old.id=v_actor_role and (tg_op='DELETE' or not new.active) then raise exception using errcode='22023',message='No puedes desactivar tu propio rol.';end if;
    elsif new.is_system then raise exception using errcode='22023',message='Los roles nuevos no se marcan como roles del sistema.';end if;
  else
    if tg_op='DELETE' then v_target:=old.role_id;else v_target:=new.role_id;end if;
    if tg_op='UPDATE' and new.role_id is distinct from old.role_id then raise exception using errcode='22023',message='No se trasladan permisos entre roles mediante UPDATE.';end if;
    select * into v_role from public.tpv_roles where business_id=v_business and id=v_target;
    if v_role.is_system and v_role.code='admin' then raise exception using errcode='22023',message='Los permisos del Administrador del sistema están protegidos.';end if;
    if v_target=v_actor_role then raise exception using errcode='22023',message='Otro administrador debe cambiar los permisos de tu propio rol.';end if;
  end if;
  if tg_op='DELETE' then return old;else return new;end if;
end;$fn$;
revoke all on function tpv_private.guard_access_changes() from public,anon,authenticated;
create trigger tpv_access_guard before insert or update or delete on public.tpv_members for each row execute function tpv_private.guard_access_changes();
create trigger tpv_access_guard before insert or update or delete on public.tpv_roles for each row execute function tpv_private.guard_access_changes();
create trigger tpv_access_guard before insert or update or delete on public.tpv_role_permissions for each row execute function tpv_private.guard_access_changes();

create function public.tpv_get_access_admin_state(p_business_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $fn$
declare v_role uuid;
begin
  v_role:=tpv_private.require_access_admin(p_business_id);
  return jsonb_build_object('api_version',1,'business_id',p_business_id,'actor_id',auth.uid(),'actor_role_id',v_role);
end;$fn$;
revoke all on function public.tpv_get_access_admin_state(uuid) from public,anon,authenticated;
grant execute on function public.tpv_get_access_admin_state(uuid) to authenticated;

-- Vincular contra la versión de rol revisada evita asignar permisos que otro
-- administrador haya cambiado mientras estaba abierto el formulario.
create or replace function tpv_private.manage_access(p_business uuid,p_command text,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_member public.tpv_members%rowtype; v_id uuid; v_new jsonb; v_old jsonb; v_permissions jsonb; v_role_version bigint;
begin
  if p_command='member.assign' then
    perform tpv_private.check_keys(p_payload,array['user_id','role_id','display_name','active','expected_version','role_version']);
    v_id := (p_payload->>'user_id')::uuid;
    select * into v_member from public.tpv_members where business_id=p_business and user_id=v_id;
    v_old := case when found then to_jsonb(v_member) else null end;
    if v_old is not null then perform tpv_private.check_version(v_member.version,p_payload->>'expected_version');
    elsif p_payload ? 'expected_version' then raise exception 'El miembro no existe.'; end if;
    -- El usuario debe existir previamente en Supabase Auth. Nunca se crean contraseñas aquí.
    select version into v_role_version from public.tpv_roles where business_id=p_business and id=(p_payload->>'role_id')::uuid and active;
    if not found then
      raise exception 'Rol inexistente, de otro negocio o inactivo.';
    end if;
    perform tpv_private.check_version(v_role_version,p_payload->>'role_version');
    insert into public.tpv_members(business_id,user_id,role_id,display_name,active)
    values(p_business,v_id,(p_payload->>'role_id')::uuid,p_payload->>'display_name',coalesce((p_payload->>'active')::boolean,true))
    on conflict(business_id,user_id) do update set role_id=excluded.role_id,display_name=excluded.display_name,active=excluded.active
    returning to_jsonb(tpv_members) into v_new;
  elsif p_command='role.permissions' then
    perform tpv_private.check_keys(p_payload,array['role_id','expected_version','permissions']);
    v_id := (p_payload->>'role_id')::uuid; v_permissions := p_payload->'permissions';
    select to_jsonb(r) into v_old from public.tpv_roles r where business_id=p_business and id=v_id;
    if v_old is null then raise exception 'Rol no encontrado.'; end if;
    perform tpv_private.check_version((v_old->>'version')::bigint,p_payload->>'expected_version');
    if v_permissions is null or jsonb_typeof(v_permissions)<>'array' then raise exception 'permissions debe ser una lista.'; end if;
    if exists(select 1 from jsonb_array_elements(v_permissions) x where jsonb_typeof(x)<>'string') then raise exception 'Cada permiso debe ser texto.'; end if;
    if (select count(*)<>count(distinct value) from jsonb_array_elements_text(v_permissions)) then raise exception 'Hay permisos repetidos.'; end if;
    if exists(select 1 from jsonb_array_elements_text(v_permissions) x(code) where not exists(select 1 from public.tpv_permissions p where p.code=x.code)) then
      raise exception 'Hay permisos desconocidos.';
    end if;
    v_old := v_old || jsonb_build_object('permissions',(select coalesce(jsonb_agg(permission_code order by permission_code),'[]'::jsonb) from public.tpv_role_permissions where business_id=p_business and role_id=v_id));
    delete from public.tpv_role_permissions where business_id=p_business and role_id=v_id;
    insert into public.tpv_role_permissions(business_id,role_id,permission_code)
      select p_business,v_id,value from jsonb_array_elements_text(v_permissions);
    update public.tpv_roles set name=name where business_id=p_business and id=v_id returning to_jsonb(tpv_roles) into v_new;
    v_new := v_new || jsonb_build_object('permissions',v_permissions);
  else raise exception 'Comando de acceso desconocido.'; end if;
  perform tpv_private.ensure_admin(p_business);
  return jsonb_build_object('id',v_id,'before',v_old,'after',v_new);
end;
$fn$;

revoke all on function tpv_private.manage_access(uuid,text,jsonb) from public,anon,authenticated;

-- Verificar acceso administrativo funcional sin modificar los datos existentes.
do $verify$
declare v_business uuid;
begin
  for v_business in select b.id from public.tpv_businesses b where b.active
    and exists(select 1 from public.tpv_members m where m.business_id=b.id)
  loop perform tpv_private.ensure_admin(v_business);end loop;
end;$verify$;
insert into public.tpv_schema_migrations(version,description)
values('005','Administración de usuarios/roles y protección del acceso propio.');
commit;
select version,description from public.tpv_schema_migrations where version='005';
