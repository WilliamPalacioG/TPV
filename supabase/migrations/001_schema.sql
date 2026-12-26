-- SWP TPV | 001_schema.sql | PostgreSQL / Supabase
-- Primera instalación. Ejecutar ENTERO en SQL Editor con el rol postgres.
-- Este archivo crea la estructura; no crea usuarios, productos ni ventas.
-- 002_security.sql añadirá permisos y políticas. 003_operations.sql añadirá
-- cobros atómicos, numeración, stock, auditoría y sincronización idempotente.
-- No es todavía un sistema listo para emitir documentos fiscales reales.
-- Importes: céntimos enteros. Cantidades: numeric(12,3). Fechas: timestamptz.
-- Los UUID pueden generarse en el dispositivo para trabajar sin conexión.
-- No contiene DROP, TRUNCATE ni borrados. No ejecutar dos veces.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

-- Registro propio del proyecto: NO sustituye el historial de Supabase CLI.
create table public.tpv_schema_migrations (
  version text primary key,
  description text not null,
  applied_at timestamptz not null default now()
);

create table public.tpv_businesses (
  id uuid primary key default gen_random_uuid(),
  display_name text not null default 'SWP' check (length(btrim(display_name)) > 0),
  legal_name text,
  tax_id text,
  address jsonb not null default '{}'::jsonb check (jsonb_typeof(address) = 'object'),
  country_code text not null default 'ES' check (country_code ~ '^[A-Z]{2}$'),
  currency text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  timezone text not null default 'Europe/Madrid',
  locale text not null default 'es-ES',
  logo_path text,
  theme text not null default 'system' check (theme in ('light', 'dark', 'system')),
  default_document_type text not null default 'simplified'
    check (default_document_type in ('simplified', 'invoice')),
  prices_include_tax boolean not null default true,
  allow_negative_stock boolean not null default false,
  enabled_payment_methods text[] not null default array['cash','card','bizum']::text[]
    check (cardinality(enabled_payment_methods) > 0 and
      enabled_payment_methods <@ array['cash','card','bizum']::text[]),
  features jsonb not null default '{}'::jsonb check (jsonb_typeof(features) = 'object'),
  ticket_footer text not null default 'Gracias por su visita',
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Roles ampliables: los códigos iniciales se insertarán en seed.sql.
create table public.tpv_roles (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  code text not null check (code ~ '^[a-z][a-z0-9_]*$'),
  name text not null check (length(btrim(name)) > 0),
  is_system boolean not null default false,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, code)
);

create table public.tpv_permissions (
  code text primary key,
  description text not null
);

create table public.tpv_role_permissions (
  business_id uuid not null,
  role_id uuid not null,
  permission_code text not null references public.tpv_permissions(code),
  primary key (business_id, role_id, permission_code),
  foreign key (business_id, role_id) references public.tpv_roles(business_id, id)
);

-- La contraseña pertenece a Supabase Auth; nunca se guarda en estas tablas.
create table public.tpv_members (
  business_id uuid not null references public.tpv_businesses(id),
  user_id uuid not null references auth.users(id),
  role_id uuid not null,
  display_name text not null check (length(btrim(display_name)) > 0),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, user_id),
  foreign key (business_id, role_id) references public.tpv_roles(business_id, id)
);
create index tpv_members_user_idx on public.tpv_members(user_id);
create index tpv_members_role_idx on public.tpv_members(business_id, role_id);

create table public.tpv_devices (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  name text not null check (length(btrim(name)) > 0),
  active boolean not null default true,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  unique (business_id, id)
);

create table public.tpv_tax_rates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  name text not null,
  rate numeric(7,4) not null check (rate between 0 and 100),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id)
);

create table public.tpv_categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  name text not null check (length(btrim(name)) > 0),
  sort_order integer not null default 0,
  color text not null default '#0f766e' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, name)
);

-- Una variante vendible (caña/doble/botella) es otro producto con parent_product_id.
-- El precio unitario sigue prices_include_tax; las ventas guardan su propia copia.
create table public.tpv_products (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  category_id uuid not null,
  tax_rate_id uuid not null,
  parent_product_id uuid,
  sku text,
  barcode text,
  name text not null check (length(btrim(name)) > 0),
  description text not null default '',
  unit_price_cents bigint not null check (unit_price_cents between 0 and 999999999999),
  unit text not null default 'ud',
  preparation_station text not null default 'bar'
    check (preparation_station in ('bar', 'kitchen', 'none')),
  track_stock boolean not null default false,
  stock_quantity numeric(12,3) not null default 0,
  minimum_stock numeric(12,3) not null default 0 check (minimum_stock >= 0),
  image_path text,
  sort_order integer not null default 0,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, sku),
  check (parent_product_id is distinct from id),
  foreign key (business_id, category_id) references public.tpv_categories(business_id, id),
  foreign key (business_id, tax_rate_id) references public.tpv_tax_rates(business_id, id),
  foreign key (business_id, parent_product_id) references public.tpv_products(business_id, id)
);
create index tpv_products_category_idx on public.tpv_products(business_id, category_id);
create index tpv_products_tax_idx on public.tpv_products(business_id, tax_rate_id);
create index tpv_products_parent_idx on public.tpv_products(business_id, parent_product_id);

create table public.tpv_zones (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  name text not null check (length(btrim(name)) > 0),
  sort_order integer not null default 0,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, name)
);

-- Ocupación/cuenta pedida se derivan de la comanda abierta para evitar dos estados.
create table public.tpv_tables (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  zone_id uuid not null,
  name text not null check (length(btrim(name)) > 0),
  kind text not null default 'table' check (kind in ('table', 'bar')),
  seats integer not null default 2 check (seats >= 0),
  sort_order integer not null default 0,
  active boolean not null default true,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, zone_id, name),
  foreign key (business_id, zone_id) references public.tpv_zones(business_id, id)
);

create table public.tpv_orders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  table_id uuid,
  device_id uuid,
  opened_by uuid not null,
  label text,
  guests integer not null default 1 check (guests > 0),
  status text not null default 'open'
    check (status in ('open', 'bill_requested', 'closed', 'cancelled')),
  notes text not null default '',
  discount_kind text not null default 'none' check (discount_kind in ('none','percent','fixed')),
  discount_value numeric(14,4) not null default 0,
  discount_reason text,
  discount_authorized_by uuid,
  closed_at timestamptz,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  check ((discount_kind = 'none' and discount_value = 0) or
    (discount_kind = 'percent' and discount_value between 0 and 100) or
    (discount_kind = 'fixed' and discount_value >= 0 and discount_value = trunc(discount_value))),
  check (discount_value = 0 or
    (discount_authorized_by is not null and discount_reason is not null
      and length(btrim(discount_reason)) > 0)),
  check ((status in ('closed','cancelled')) = (closed_at is not null)),
  check (closed_at is null or closed_at >= created_at),
  foreign key (business_id, table_id) references public.tpv_tables(business_id, id),
  foreign key (business_id, device_id) references public.tpv_devices(business_id, id),
  foreign key (business_id, opened_by) references public.tpv_members(business_id, user_id),
  foreign key (business_id, discount_authorized_by) references public.tpv_members(business_id, user_id)
);
create unique index tpv_orders_one_active_table_idx on public.tpv_orders(business_id, table_id)
  where table_id is not null and status in ('open','bill_requested');
create index tpv_orders_status_idx on public.tpv_orders(business_id, status, created_at);

create table public.tpv_order_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  order_id uuid not null,
  product_id uuid not null,
  product_name text not null,
  quantity numeric(12,3) not null check (quantity > 0),
  unit_price_cents bigint not null check (unit_price_cents between 0 and 999999999999),
  tax_rate numeric(7,4) not null check (tax_rate between 0 and 100),
  prices_include_tax boolean not null,
  notes text not null default '',
  station text not null check (station in ('bar','kitchen','none')),
  preparation_status text not null default 'pending'
    check (preparation_status in ('pending','preparing','ready','served','cancelled')),
  sent_at timestamptz,
  cancellation_reason text,
  cancelled_by uuid,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, order_id, id),
  check (preparation_status <> 'cancelled' or
    (cancelled_by is not null and cancellation_reason is not null and length(btrim(cancellation_reason)) > 0)),
  foreign key (business_id, order_id) references public.tpv_orders(business_id, id),
  foreign key (business_id, product_id) references public.tpv_products(business_id, id),
  foreign key (business_id, cancelled_by) references public.tpv_members(business_id, user_id)
);
create index tpv_order_items_order_idx on public.tpv_order_items(business_id, order_id);
create index tpv_order_items_station_idx on public.tpv_order_items(business_id, station, preparation_status)
  where sent_at is not null;

create table public.tpv_preparation_events (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  order_item_id uuid not null,
  actor_id uuid not null,
  previous_status text,
  new_status text not null check (new_status in ('pending','preparing','ready','served','cancelled')),
  created_at timestamptz not null default now(),
  foreign key (business_id, order_item_id) references public.tpv_order_items(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id)
);
create index tpv_preparation_events_item_idx on public.tpv_preparation_events(business_id, order_item_id);

create table public.tpv_cash_registers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  name text not null check (length(btrim(name)) > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, name)
);

-- Jornada explícita: un cierre puede producirse después de medianoche.
create table public.tpv_cash_sessions (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  register_id uuid not null,
  business_date date not null,
  opened_by uuid not null,
  opened_at timestamptz not null default now(),
  opening_cash_cents bigint not null default 0 check (opening_cash_cents >= 0),
  closed_by uuid,
  closed_at timestamptz,
  expected_cash_cents bigint,
  counted_cash_cents bigint check (counted_cash_cents >= 0),
  cash_difference_cents bigint generated always as (counted_cash_cents - expected_cash_cents) stored,
  expected_card_cents bigint,
  counted_card_cents bigint check (counted_card_cents >= 0),
  expected_bizum_cents bigint,
  counted_bizum_cents bigint check (counted_bizum_cents >= 0),
  closing_notes text not null default '',
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  check ((closed_at is null and closed_by is null and counted_cash_cents is null
      and expected_cash_cents is null and expected_card_cents is null
      and counted_card_cents is null and expected_bizum_cents is null and counted_bizum_cents is null)
    or (closed_at is not null and closed_by is not null and counted_cash_cents is not null
      and expected_cash_cents is not null and expected_card_cents is not null
      and counted_card_cents is not null and expected_bizum_cents is not null and counted_bizum_cents is not null)),
  check (closed_at is null or closed_at >= opened_at),
  foreign key (business_id, register_id) references public.tpv_cash_registers(business_id, id),
  foreign key (business_id, opened_by) references public.tpv_members(business_id, user_id),
  foreign key (business_id, closed_by) references public.tpv_members(business_id, user_id)
);
create unique index tpv_cash_sessions_one_open_idx on public.tpv_cash_sessions(business_id, register_id)
  where closed_at is null;
create index tpv_cash_sessions_date_idx on public.tpv_cash_sessions(business_id, business_date);

-- Una comanda admite varias ventas para dividir la cuenta.
-- kind=refund registra una devolución positiva y enlaza su venta original.
create table public.tpv_sales (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  order_id uuid,
  cash_session_id uuid not null,
  actor_id uuid not null,
  kind text not null default 'sale' check (kind in ('sale','refund')),
  original_sale_id uuid,
  reason text,
  currency text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  net_cents bigint not null check (net_cents >= 0),
  tax_cents bigint not null check (tax_cents >= 0),
  total_cents bigint not null check (total_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  customer_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(customer_snapshot) = 'object'),
  created_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, order_id, id),
  check (total_cents = net_cents + tax_cents),
  check (original_sale_id is distinct from id),
  check ((kind = 'sale' and original_sale_id is null) or
    (kind = 'refund' and original_sale_id is not null and reason is not null and length(btrim(reason)) > 0)),
  foreign key (business_id, order_id) references public.tpv_orders(business_id, id),
  foreign key (business_id, cash_session_id) references public.tpv_cash_sessions(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id),
  foreign key (business_id, original_sale_id) references public.tpv_sales(business_id, id)
);
create index tpv_sales_date_idx on public.tpv_sales(business_id, created_at);
create index tpv_sales_session_idx on public.tpv_sales(business_id, cash_session_id);
create index tpv_sales_original_idx on public.tpv_sales(business_id, original_sale_id);

-- Copias históricas: cambiar el catálogo no cambia una venta anterior.
-- order_id en la FK impide facturar una línea de otra comanda.
create table public.tpv_sale_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  sale_id uuid not null,
  order_id uuid,
  order_item_id uuid,
  product_id uuid not null,
  original_sale_item_id uuid,
  product_name text not null,
  quantity numeric(12,3) not null check (quantity > 0),
  unit_price_cents bigint not null check (unit_price_cents between 0 and 999999999999),
  prices_include_tax boolean not null,
  tax_rate numeric(7,4) not null check (tax_rate between 0 and 100),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  net_cents bigint not null check (net_cents >= 0),
  tax_cents bigint not null check (tax_cents >= 0),
  total_cents bigint not null check (total_cents >= 0),
  notes text not null default '',
  created_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, id, product_id),
  check (total_cents = net_cents + tax_cents),
  check ((order_id is null) = (order_item_id is null)),
  check (original_sale_item_id is distinct from id),
  foreign key (business_id, sale_id) references public.tpv_sales(business_id, id),
  foreign key (business_id, order_id, sale_id) references public.tpv_sales(business_id, order_id, id),
  foreign key (business_id, order_id, order_item_id) references public.tpv_order_items(business_id, order_id, id),
  foreign key (business_id, product_id) references public.tpv_products(business_id, id),
  foreign key (business_id, original_sale_item_id) references public.tpv_sale_items(business_id, id)
);
create index tpv_sale_items_sale_idx on public.tpv_sale_items(business_id, sale_id);
create index tpv_sale_items_order_item_idx on public.tpv_sale_items(business_id, order_id, order_item_id);
create index tpv_sale_items_original_idx on public.tpv_sale_items(business_id, original_sale_item_id);

create table public.tpv_sale_taxes (
  business_id uuid not null,
  sale_id uuid not null,
  tax_rate numeric(7,4) not null check (tax_rate between 0 and 100),
  net_cents bigint not null check (net_cents >= 0),
  tax_cents bigint not null check (tax_cents >= 0),
  primary key (business_id, sale_id, tax_rate),
  foreign key (business_id, sale_id) references public.tpv_sales(business_id, id)
);

-- El importe aplicado no incluye propina ni cambio. El sentido lo indica kind.
create table public.tpv_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  sale_id uuid not null,
  actor_id uuid not null,
  method text not null check (method in ('cash','card','bizum')),
  kind text not null default 'collection' check (kind in ('collection','refund')),
  amount_cents bigint not null check (amount_cents > 0),
  tip_cents bigint not null default 0 check (tip_cents >= 0),
  tendered_cents bigint,
  change_cents bigint not null default 0 check (change_cents >= 0),
  external_reference text,
  created_at timestamptz not null default now(),
  unique (business_id, id),
  check ((method = 'cash' and kind = 'collection' and tendered_cents is not null
      and tendered_cents >= amount_cents + tip_cents
      and change_cents = tendered_cents - amount_cents - tip_cents)
    or ((method <> 'cash' or kind = 'refund') and tendered_cents is null and change_cents = 0)),
  check (kind <> 'refund' or tip_cents = 0),
  foreign key (business_id, sale_id) references public.tpv_sales(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id)
);
create index tpv_payments_sale_idx on public.tpv_payments(business_id, sale_id);

-- Solo movimientos ajenos a ventas. Ventas/devoluciones se obtienen de payments.
create table public.tpv_cash_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  cash_session_id uuid not null,
  actor_id uuid not null,
  kind text not null check (kind in ('in','out')),
  amount_cents bigint not null check (amount_cents > 0),
  reason text not null check (length(btrim(reason)) > 0),
  created_at timestamptz not null default now(),
  foreign key (business_id, cash_session_id) references public.tpv_cash_sessions(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id)
);
create index tpv_cash_movements_session_idx on public.tpv_cash_movements(business_id, cash_session_id);

create table public.tpv_inventory_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  product_id uuid not null,
  sale_item_id uuid,
  actor_id uuid not null,
  kind text not null check (kind in ('opening','purchase','sale','return','waste','adjustment')),
  quantity_delta numeric(12,3) not null check (quantity_delta <> 0),
  reason text not null check (length(btrim(reason)) > 0),
  created_at timestamptz not null default now(),
  check ((kind in ('sale','waste') and quantity_delta < 0)
    or (kind in ('opening','purchase','return') and quantity_delta > 0) or kind = 'adjustment'),
  check ((kind in ('sale','return')) = (sale_item_id is not null)),
  unique (business_id, sale_item_id),
  foreign key (business_id, product_id) references public.tpv_products(business_id, id),
  foreign key (business_id, sale_item_id, product_id) references public.tpv_sale_items(business_id, id, product_id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id)
);
create index tpv_inventory_product_idx on public.tpv_inventory_movements(business_id, product_id, created_at);

-- El contador se incrementará con bloqueo dentro de la transacción de emisión.
-- Nunca usar MAX(number)+1 en el navegador.
create table public.tpv_document_series (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  code text not null check (length(btrim(code)) > 0),
  document_type text not null check (document_type in ('simplified','invoice','rectifying')),
  fiscal_year integer not null check (fiscal_year between 2000 and 9999),
  next_number bigint not null default 1 check (next_number > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, code, fiscal_year),
  unique (business_id, id, document_type)
);

create table public.tpv_documents (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  sale_id uuid not null,
  series_id uuid not null,
  number bigint not null check (number > 0),
  document_type text not null check (document_type in ('simplified','invoice','rectifying')),
  original_document_id uuid,
  issuer_snapshot jsonb not null check (jsonb_typeof(issuer_snapshot) = 'object'),
  customer_snapshot jsonb not null default '{}'::jsonb check (jsonb_typeof(customer_snapshot) = 'object'),
  content_snapshot jsonb not null check (jsonb_typeof(content_snapshot) = 'object'),
  template_version text not null default '1',
  pdf_path text,
  issued_at timestamptz not null default now(),
  unique (business_id, id), unique (business_id, sale_id), unique (business_id, series_id, number),
  check (original_document_id is distinct from id),
  check ((document_type = 'rectifying') = (original_document_id is not null)),
  foreign key (business_id, sale_id) references public.tpv_sales(business_id, id),
  foreign key (business_id, series_id, document_type) references public.tpv_document_series(business_id, id, document_type),
  foreign key (business_id, original_document_id) references public.tpv_documents(business_id, id)
);
create index tpv_documents_issued_idx on public.tpv_documents(business_id, issued_at);
create index tpv_documents_original_idx on public.tpv_documents(business_id, original_document_id);

-- Registro de comandos aceptados en servidor, no cola pública de escritura.
-- 003 insertará clave+resultado dentro de la misma transacción del comando.
create table public.tpv_sync_operations (
  id uuid primary key,
  business_id uuid not null references public.tpv_businesses(id),
  device_id uuid not null,
  actor_id uuid not null,
  operation_type text not null,
  entity_id uuid,
  expected_version bigint check (expected_version > 0),
  request_payload jsonb not null check (jsonb_typeof(request_payload) = 'object'),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  client_created_at timestamptz not null,
  applied_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id, device_id) references public.tpv_devices(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id)
);
create index tpv_sync_operations_business_idx on public.tpv_sync_operations(business_id, applied_at);

create table public.tpv_audit_events (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.tpv_businesses(id),
  actor_id uuid,
  device_id uuid,
  operation_id uuid,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  before_data jsonb,
  after_data jsonb,
  reason text,
  created_at timestamptz not null default now(),
  foreign key (business_id, operation_id) references public.tpv_sync_operations(business_id, id),
  foreign key (business_id, actor_id) references public.tpv_members(business_id, user_id),
  foreign key (business_id, device_id) references public.tpv_devices(business_id, id)
);
create index tpv_audit_events_date_idx on public.tpv_audit_events(business_id, created_at);
create index tpv_audit_events_entity_idx on public.tpv_audit_events(business_id, entity_type, entity_id);

-- Versión y hora asignadas por servidor. La comprobación de expected_version
-- se hará en las funciones RPC; este trigger por sí solo no resuelve conflictos.
create function public.tpv_touch_version()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  new.version := old.version + 1;
  return new;
end;
$$;
revoke all on function public.tpv_touch_version() from public, anon, authenticated;

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'tpv_businesses','tpv_roles','tpv_members','tpv_tax_rates','tpv_categories',
    'tpv_products','tpv_zones','tpv_tables','tpv_orders','tpv_order_items','tpv_cash_sessions'
  ] loop
    execute format('create trigger tpv_set_version before update on public.%I for each row execute function public.tpv_touch_version()', table_name);
  end loop;
end;
$$;

-- Seguridad desde el primer archivo: denegación por defecto.
-- Solo afecta a tablas TPV creadas aquí. No modifica tablas de otros proyectos.
-- 002 otorgará SELECT y políticas precisas; las escrituras sensibles irán por RPC.
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'tpv_schema_migrations','tpv_businesses','tpv_roles','tpv_permissions',
    'tpv_role_permissions','tpv_members','tpv_devices','tpv_tax_rates',
    'tpv_categories','tpv_products','tpv_zones','tpv_tables','tpv_orders',
    'tpv_order_items','tpv_preparation_events','tpv_cash_registers',
    'tpv_cash_sessions','tpv_sales','tpv_sale_items','tpv_sale_taxes',
    'tpv_payments','tpv_cash_movements','tpv_inventory_movements',
    'tpv_document_series','tpv_documents','tpv_sync_operations','tpv_audit_events'
  ] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on table public.%I from public, anon, authenticated', table_name);
  end loop;
end;
$$;

comment on table public.tpv_sales is
  'Histórico de ventas y devoluciones. Sumas, pagos, stock e inmutabilidad: implementar en 003 antes de usar.';
comment on table public.tpv_documents is
  'Documentos con copia histórica. Numeración transaccional y requisitos fiscales pendientes de implementar.';
comment on table public.tpv_sync_operations is
  'Comandos confirmados. UUID evita duplicación de claves; la ejecución idempotente se implementa en 003.';
comment on column public.tpv_orders.discount_value is
  'Porcentaje si kind=percent; céntimos enteros si kind=fixed. Se reparte entre líneas al cobrar.';
comment on column public.tpv_sales.discount_cents is
  'Descuento informativo ya aplicado; net_cents/tax_cents/total_cents son importes finales.';

insert into public.tpv_schema_migrations(version, description)
values ('001', 'Estructura inicial SWP TPV; acceso API bloqueado hasta 002');

commit;

-- Resultado esperado: 27 tablas TPV y 27 con RLS activo.
select count(*) as tablas_tpv,
       count(*) filter (where c.relrowsecurity) as tablas_con_rls
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and left(c.relname, 4) = 'tpv_';
