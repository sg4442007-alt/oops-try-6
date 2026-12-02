-- ============================================================================
-- Digital Time Capsule (ChronoVault) — Supabase PostgreSQL Schema
-- ============================================================================
-- Run this script in the Supabase Dashboard -> SQL Editor.
-- Includes:
--   1. Tables: capsules, capsule_items, capsule_events
--   2. Indexes for fast vault listing & lookups
--   3. Triggers enforcing future open_date and immutability once sealed
--   4. Row Level Security (RLS) policies hiding contents until open_date
--   5. RPC function `open_capsule(uuid)` that enforces date lock & logs events
--   6. Private Supabase Storage bucket `capsule-media` with RLS policies
--
-- Security Note:
--   Database RLS and triggers enforce the date lock server-side in Supabase,
--   but rows and storage objects are not client-side encrypted unless you
--   encrypt payloads before uploading.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

create table if not exists public.capsules (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    name text not null check (char_length(trim(name)) > 0),
    owner_name text not null check (char_length(trim(owner_name)) > 0),
    recipient_name text not null check (char_length(trim(recipient_name)) > 0),
    open_date date not null,
    letter text not null default '',
    is_sealed boolean not null default false,
    sealed_at timestamptz,
    created_at timestamptz not null default now()
);

create index if not exists idx_capsules_user_open_date
    on public.capsules (user_id, open_date asc);

create table if not exists public.capsule_items (
    id uuid primary key default gen_random_uuid(),
    capsule_id uuid not null references public.capsules (id) on delete cascade,
    item_type text not null check (item_type in ('text', 'photo', 'video')),
    label text not null default '',
    message text,
    storage_path text,
    original_filename text,
    mime_type text,
    file_size_bytes bigint check (file_size_bytes is null or file_size_bytes >= 0),
    created_at timestamptz not null default now(),
    constraint chk_item_payload check (
        (
            item_type = 'text'
            and char_length(trim(coalesce(message, ''))) > 0
            and storage_path is null
        )
        or (
            item_type in ('photo', 'video')
            and char_length(trim(coalesce(storage_path, ''))) > 0
        )
    )
);

create index if not exists idx_capsule_items_capsule_id
    on public.capsule_items (capsule_id, created_at asc);

create table if not exists public.capsule_events (
    id bigint generated always as identity primary key,
    capsule_id uuid not null references public.capsules (id) on delete cascade,
    event_type text not null check (
        event_type in ('CREATED', 'SEALED', 'OPEN_REFUSED', 'OPENED')
    ),
    details text not null default '',
    event_at timestamptz not null default now()
);

create index if not exists idx_capsule_events_capsule_id
    on public.capsule_events (capsule_id, event_at asc);

-- ----------------------------------------------------------------------------
-- 2. Triggers (Business Rules: Future Open Date & Immutability After Sealing)
-- ----------------------------------------------------------------------------

create or replace function public.trg_validate_new_capsule()
returns trigger
language plpgsql
as $$
begin
    if not new.is_sealed and new.open_date <= current_date then
        raise exception 'Open date (%) must be in the future.', new.open_date;
    end if;
    if new.is_sealed and new.sealed_at is null then
        new.sealed_at := now();
    end if;
    return new;
end;
$$;

drop trigger if exists validate_new_capsule on public.capsules;
create trigger validate_new_capsule
    before insert on public.capsules
    for each row
    execute function public.trg_validate_new_capsule();

create or replace function public.trg_protect_sealed_capsule()
returns trigger
language plpgsql
as $$
begin
    if old.is_sealed then
        raise exception 'Capsule "%" is already sealed and cannot be modified.', old.name;
    end if;
    if new.is_sealed and not old.is_sealed then
        new.sealed_at := coalesce(new.sealed_at, now());
    end if;
    return new;
end;
$$;

drop trigger if exists protect_sealed_capsule on public.capsules;
create trigger protect_sealed_capsule
    before update on public.capsules
    for each row
    execute function public.trg_protect_sealed_capsule();

create or replace function public.trg_block_items_when_sealed()
returns trigger
language plpgsql
as $$
declare
    v_capsule_id uuid;
    v_sealed boolean;
begin
    v_capsule_id := coalesce(new.capsule_id, old.capsule_id);
    select is_sealed into v_sealed
    from public.capsules
    where id = v_capsule_id;

    if coalesce(v_sealed, false) then
        raise exception 'Capsule is already sealed; items cannot be added, edited, or removed.';
    end if;

    return coalesce(new, old);
end;
$$;

drop trigger if exists block_items_when_sealed on public.capsule_items;
create trigger block_items_when_sealed
    before insert or update or delete on public.capsule_items
    for each row
    execute function public.trg_block_items_when_sealed();

-- ----------------------------------------------------------------------------
-- 3. Row Level Security (RLS)
-- ----------------------------------------------------------------------------

alter table public.capsules enable row level security;
alter table public.capsule_items enable row level security;
alter table public.capsule_events enable row level security;

-- Capsules: owner can create, update while unsealed, delete, and view.
-- Note: Use list_my_capsules() / open_capsule(uuid) below so `letter` stays hidden
-- until open_date when querying from the frontend.
drop policy if exists "capsules_select_own_unlocked_or_draft" on public.capsules;
create policy "capsules_select_own_unlocked_or_draft"
    on public.capsules
    for select
    using (
        auth.uid() = user_id
        and (not is_sealed or current_date >= open_date)
    );

drop policy if exists "capsules_insert_own" on public.capsules;
create policy "capsules_insert_own"
    on public.capsules
    for insert
    with check (auth.uid() = user_id);

drop policy if exists "capsules_update_own_unsealed" on public.capsules;
create policy "capsules_update_own_unsealed"
    on public.capsules
    for update
    using (auth.uid() = user_id and not is_sealed)
    with check (auth.uid() = user_id);

drop policy if exists "capsules_delete_own" on public.capsules;
create policy "capsules_delete_own"
    on public.capsules
    for delete
    using (auth.uid() = user_id);

-- Capsule items: visible only while draft (unsealed) or once open_date has arrived.
drop policy if exists "items_select_draft_or_unlocked" on public.capsule_items;
create policy "items_select_draft_or_unlocked"
    on public.capsule_items
    for select
    using (
        exists (
            select 1
            from public.capsules c
            where c.id = capsule_items.capsule_id
              and c.user_id = auth.uid()
              and (not c.is_sealed or current_date >= c.open_date)
        )
    );

drop policy if exists "items_modify_own_unsealed" on public.capsule_items;
create policy "items_modify_own_unsealed"
    on public.capsule_items
    for all
    using (
        exists (
            select 1
            from public.capsules c
            where c.id = capsule_items.capsule_id
              and c.user_id = auth.uid()
              and not c.is_sealed
        )
    )
    with check (
        exists (
            select 1
            from public.capsules c
            where c.id = capsule_items.capsule_id
              and c.user_id = auth.uid()
              and not c.is_sealed
        )
    );

-- Capsule events: owner can read and insert audit logs for their capsules.
drop policy if exists "events_select_own" on public.capsule_events;
create policy "events_select_own"
    on public.capsule_events
    for select
    using (
        exists (
            select 1
            from public.capsules c
            where c.id = capsule_events.capsule_id
              and c.user_id = auth.uid()
        )
    );

drop policy if exists "events_insert_own" on public.capsule_events;
create policy "events_insert_own"
    on public.capsule_events
    for insert
    with check (
        exists (
            select 1
            from public.capsules c
            where c.id = capsule_events.capsule_id
              and c.user_id = auth.uid()
        )
    );

-- ----------------------------------------------------------------------------
-- 4. RPC Functions (Safe Vault Listing & Date-Locked Opening)
-- ----------------------------------------------------------------------------

-- Lists capsule metadata without exposing `letter` or item contents while locked.
create or replace function public.list_my_capsules()
returns table (
    id uuid,
    name text,
    owner_name text,
    recipient_name text,
    open_date date,
    is_sealed boolean,
    is_locked boolean,
    days_remaining integer,
    item_count bigint,
    sealed_at timestamptz,
    created_at timestamptz
)
language sql
security definer
set search_path = public
as $$
    select
        c.id,
        c.name,
        c.owner_name,
        c.recipient_name,
        c.open_date,
        c.is_sealed,
        (c.is_sealed and current_date < c.open_date) as is_locked,
        greatest(0, (c.open_date - current_date))::integer as days_remaining,
        count(ci.id) as item_count,
        c.sealed_at,
        c.created_at
    from public.capsules c
    left join public.capsule_items ci on ci.capsule_id = c.id
    where c.user_id = auth.uid()
    group by c.id
    order by c.open_date asc, c.created_at asc;
$$;

-- Opens a capsule if current_date >= open_date; otherwise logs OPEN_REFUSED and errors.
create or replace function public.open_capsule(p_capsule_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    v_cap public.capsules%rowtype;
    v_days integer;
    v_items jsonb;
begin
    select * into v_cap
    from public.capsules
    where id = p_capsule_id
      and user_id = auth.uid();

    if not found then
        raise exception 'Capsule not found or access denied.';
    end if;

    if current_date < v_cap.open_date then
        v_days := v_cap.open_date - current_date;
        insert into public.capsule_events (capsule_id, event_type, details)
        values (
            v_cap.id,
            'OPEN_REFUSED',
            format('Locked until %s (%s day(s) remaining).', v_cap.open_date, v_days)
        );
        raise exception 'Capsule is locked until % (% day(s) remaining).', v_cap.open_date, v_days;
    end if;

    select coalesce(
        jsonb_agg(
            jsonb_build_object(
                'id', ci.id,
                'item_type', ci.item_type,
                'label', ci.label,
                'message', ci.message,
                'storage_path', ci.storage_path,
                'original_filename', ci.original_filename,
                'mime_type', ci.mime_type,
                'file_size_bytes', ci.file_size_bytes,
                'created_at', ci.created_at
            )
            order by ci.created_at asc
        ),
        '[]'::jsonb
    )
    into v_items
    from public.capsule_items ci
    where ci.capsule_id = v_cap.id;

    insert into public.capsule_events (capsule_id, event_type, details)
    values (v_cap.id, 'OPENED', 'Capsule opened.');

    return jsonb_build_object(
        'id', v_cap.id,
        'name', v_cap.name,
        'owner_name', v_cap.owner_name,
        'recipient_name', v_cap.recipient_name,
        'open_date', v_cap.open_date,
        'letter', v_cap.letter,
        'items', v_items
    );
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. Private Storage Bucket for Photos & Videos
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
    'capsule-media',
    'capsule-media',
    false,
    52428800, -- 50 MB per file
    array[
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'video/mp4',
        'video/quicktime',
        'video/x-msvideo',
        'video/x-matroska',
        'video/webm'
    ]
)
on conflict (id) do nothing;

-- Expected object key format: <user_id>/<capsule_id>/<filename>
drop policy if exists "capsule_media_upload_own" on storage.objects;
create policy "capsule_media_upload_own"
    on storage.objects
    for insert
    to authenticated
    with check (
        bucket_id = 'capsule-media'
        and (storage.foldername(name))[1] = auth.uid()::text
    );

drop policy if exists "capsule_media_read_when_unlocked" on storage.objects;
create policy "capsule_media_read_when_unlocked"
    on storage.objects
    for select
    to authenticated
    using (
        bucket_id = 'capsule-media'
        and (storage.foldername(name))[1] = auth.uid()::text
        and exists (
            select 1
            from public.capsules c
            where c.id::text = (storage.foldername(name))[2]
              and c.user_id = auth.uid()
              and (not c.is_sealed or current_date >= c.open_date)
        )
    );

drop policy if exists "capsule_media_delete_own" on storage.objects;
create policy "capsule_media_delete_own"
    on storage.objects
    for delete
    to authenticated
    using (
        bucket_id = 'capsule-media'
        and (storage.foldername(name))[1] = auth.uid()::text
    );
