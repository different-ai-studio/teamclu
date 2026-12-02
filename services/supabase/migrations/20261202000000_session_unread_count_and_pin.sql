-- Session list: unread count, the caller's read position, and per-person pins
-- (#1701, tracked in #2050).
--
-- 1. `amux.session_participants.pinned_at` — a pin is one person's setting, so
--    it lives on that person's participant row and never moves anyone else's
--    list. Written only through `set_current_actor_session_pinned` below:
--    session_participants has no UPDATE policy, and adding one would let a
--    participant rewrite `role` and the other columns too.
--
-- 2. Both list RPCs (v1 for iOS / `GET /v1/sessions`, v2 for the desktop's
--    `GET /v2/sessions`) gain three trailing columns:
--      unread_count  messages after the caller's read marker that the caller
--                    did not send, system rows excluded, capped at 100 (a
--                    client draws "99+"); 0 when has_unread is false
--      last_read_at  the caller's raw read marker, NULL when there is none
--      pinned_at     the caller's pin, NULL when not pinned
--    Appended to RETURNS TABLE, so argument signatures — and with them the
--    REVOKE/GRANT lines and pgTAP's has_function assertions — are unchanged.
--
-- Performance. This list has a history: a generic-plan cliff (hence
-- `plan_cache_mode = force_custom_plan`, kept on both) and an 8s
-- statement_timeout on large teams. So the existing page query of each RPC is
-- kept as-is, and the new per-row work runs in an outer SELECT over the page
-- it returns (at most 101 rows):
--   * pinned_at comes off the membership row the page already joined (v1) or
--     one probe of the unique (session_id, actor_id) index (v2);
--   * the count is only evaluated for rows that already read as unread, and
--     walks `messages_session_created_idx (session_id, created_at DESC)` from
--     the read marker forward, stopping at 100 qualifying rows.

-- ─── 1. Per-person pin ───────────────────────────────────────────────────────

ALTER TABLE amux.session_participants
  ADD COLUMN IF NOT EXISTS pinned_at timestamp with time zone;

COMMENT ON COLUMN amux.session_participants.pinned_at IS
  'When this participant pinned the session in their own list; NULL = not pinned. '
  'Per person: written only via amux.set_current_actor_session_pinned.';

-- Pins or unpins the session for the caller's own actor in the session's team.
-- Re-pinning keeps the original pinned_at, so PUT is idempotent and a pinned
-- session does not jump to the top of the pinned group on every retry.
-- Returns the resulting pinned_at (NULL after an unpin).
CREATE OR REPLACE FUNCTION amux.set_current_actor_session_pinned(
  p_session_id uuid,
  p_pinned boolean
) RETURNS timestamp with time zone
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
DECLARE
  v_team_id uuid;
  v_actor_id uuid;
  v_pinned_at timestamptz;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'set_current_actor_session_pinned requires authentication'
      USING ERRCODE = '42501';
  END IF;

  IF p_pinned IS NULL THEN
    RAISE EXCEPTION 'set_current_actor_session_pinned requires p_pinned'
      USING ERRCODE = '22023';
  END IF;

  SELECT s.team_id INTO v_team_id
    FROM amux.sessions s
   WHERE s.id = p_session_id;

  IF v_team_id IS NULL OR NOT amux.is_team_member(v_team_id) THEN
    -- Same answer for "no such session" and "not your team": a caller outside
    -- the team learns nothing about which session ids exist.
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'P0002';
  END IF;

  v_actor_id := amux.current_actor_id_for_team(v_team_id);
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE amux.session_participants sp
     SET pinned_at = CASE WHEN p_pinned THEN coalesce(sp.pinned_at, now()) ELSE NULL END
   WHERE sp.session_id = p_session_id
     AND sp.actor_id = v_actor_id
  RETURNING sp.pinned_at INTO v_pinned_at;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not a session participant' USING ERRCODE = '42501';
  END IF;

  RETURN v_pinned_at;
END;
$function$;

REVOKE ALL ON FUNCTION amux.set_current_actor_session_pinned(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.set_current_actor_session_pinned(uuid, boolean)
  TO authenticated, service_role;

-- ─── 2. Unread count helper ──────────────────────────────────────────────────
-- One definition for both list RPCs.
--
-- SECURITY DEFINER on purpose. v1 is SECURITY INVOKER, and an invoker count
-- runs the messages RLS policy on every row it touches: measured on a
-- 2000-session / 400k-message team with every row unread, that took the v1
-- page from 2.5ms to 49ms. As definer the count reads the index directly.
--
-- What keeps it from being an oracle for other people's sessions is the guard
-- below, not RLS: it answers only when the reader actor is the caller's own
-- (actors.user_id = auth.uid()) and that actor participates in the session —
-- the same thing RLS would have checked, once per call instead of per row.
-- Anything else gets 0, which is also what a caller with no unread sees.

CREATE OR REPLACE FUNCTION amux.session_unread_count(
  p_session_id uuid,
  p_after timestamp with time zone,
  p_reader_actor_id uuid
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
AS $function$
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1
        FROM amux.session_participants sp
        JOIN amux.actors a ON a.id = sp.actor_id
       WHERE sp.session_id = p_session_id
         AND sp.actor_id = p_reader_actor_id
         AND a.user_id = auth.uid()
    ) THEN 0
    ELSE (
      SELECT count(*)::integer
        FROM (
          SELECT 1
            FROM amux.messages m
           WHERE m.session_id = p_session_id
             AND m.created_at > coalesce(p_after, '-infinity'::timestamptz)
             AND m.sender_actor_id IS DISTINCT FROM p_reader_actor_id
             AND m.kind IS DISTINCT FROM 'system'
           LIMIT 100
        ) unread
    )
  END;
$function$;

REVOKE ALL ON FUNCTION amux.session_unread_count(uuid, timestamp with time zone, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.session_unread_count(uuid, timestamp with time zone, uuid)
  TO authenticated, service_role;

-- ─── 3. list_current_actor_sessions (v1) ─────────────────────────────────────
-- The inner `page` query is 20260907000000's body verbatim, plus two columns it
-- could already reach for free: the raw read marker (previously only compared
-- inline) and membership.pinned_at.

DROP FUNCTION IF EXISTS amux.list_current_actor_sessions(
  uuid, integer, timestamp with time zone, timestamp with time zone, uuid, uuid, text
);

CREATE FUNCTION amux.list_current_actor_sessions(
  p_team_id uuid,
  p_limit integer DEFAULT 50,
  p_before_last_message_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_before_created_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_before_id uuid DEFAULT NULL::uuid,
  p_idea_id uuid DEFAULT NULL::uuid,
  p_kind text DEFAULT 'all'
) RETURNS TABLE(
  id uuid,
  title text,
  team_id uuid,
  mode text,
  idea_id uuid,
  last_message_at timestamp with time zone,
  last_message_preview text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  has_unread boolean,
  source text,
  cron_job_id text,
  summary text,
  primary_agent_id uuid,
  created_by_actor_id uuid,
  participant_count integer,
  app_id uuid,
  unread_count integer,
  last_read_at timestamp with time zone,
  pinned_at timestamp with time zone
)
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'app'
SET plan_cache_mode TO 'force_custom_plan'
AS $function$
begin
  if p_team_id is null then
    raise exception 'list_current_actor_sessions requires p_team_id'
      using errcode = '22023';
  end if;
  if coalesce(p_kind, 'all') not in ('all', 'regular', 'cron') then
    raise exception 'list_current_actor_sessions p_kind must be all, regular, or cron'
      using errcode = '22023';
  end if;

  return query
  with current_actor as (
    select amux.current_actor_id_for_team(p_team_id) as actor_id
  ),
  page as (
    select
      s.id,
      s.title,
      s.team_id,
      s.mode,
      s.idea_id,
      s.last_message_at,
      s.last_message_preview,
      s.created_at,
      s.updated_at,
      s.source,
      s.cron_job_id,
      s.summary,
      s.primary_agent_id,
      s.created_by_actor_id,
      s.app_id,
      ca.actor_id as reader_actor_id,
      membership.pinned_at,
      (select srm.last_read_at
         from amux.session_read_markers srm
        where srm.session_id = s.id
          and srm.actor_id = ca.actor_id) as last_read_at
    from current_actor ca
    join amux.session_participants membership
      on membership.actor_id = ca.actor_id
    join amux.sessions s
      on s.id = membership.session_id
    where s.archived_at is null
      and s.parent_session_id is null
      and s.team_id = p_team_id
      and (p_idea_id is null or s.idea_id = p_idea_id)
      and (
        coalesce(p_kind, 'all') = 'all'
        or (p_kind = 'cron' and s.source = 'cron')
        or (p_kind = 'regular' and coalesce(s.source, 'user') <> 'cron')
      )
      and (
        p_before_id is null
        or (
          case
            when p_before_last_message_at is null then
              s.last_message_at is not null
              or (
                s.last_message_at is null
                and (
                  s.created_at < p_before_created_at
                  or (s.created_at = p_before_created_at and s.id < p_before_id)
                )
              )
            when s.last_message_at is null then false
            when s.last_message_at < p_before_last_message_at then true
            when s.last_message_at = p_before_last_message_at then
              s.created_at < p_before_created_at
              or (s.created_at = p_before_created_at and s.id < p_before_id)
            else false
          end
        )
      )
    order by
      s.last_message_at desc nulls first,
      s.created_at desc,
      s.id desc
    limit greatest(1, least(coalesce(p_limit, 50), 101))
  ),
  flagged as (
    select
      p.*,
      (
        p.last_message_at is not null
        and p.last_message_at > coalesce(p.last_read_at, '-infinity'::timestamptz)
      ) as is_unread
    from page p
  )
  select
    f.id,
    f.title,
    f.team_id,
    f.mode,
    f.idea_id,
    f.last_message_at,
    f.last_message_preview,
    f.created_at,
    f.updated_at,
    f.is_unread as has_unread,
    f.source,
    f.cron_job_id,
    f.summary,
    f.primary_agent_id,
    f.created_by_actor_id,
    (
      select count(*)
      from amux.session_participants participant
      where participant.session_id = f.id
    )::integer as participant_count,
    f.app_id,
    case
      when f.is_unread then amux.session_unread_count(f.id, f.last_read_at, f.reader_actor_id)
      else 0
    end as unread_count,
    f.last_read_at,
    f.pinned_at
  from flagged f
  order by
    f.last_message_at desc nulls first,
    f.created_at desc,
    f.id desc;
end;
$function$;

REVOKE ALL ON FUNCTION amux.list_current_actor_sessions(
  uuid, integer, timestamp with time zone, timestamp with time zone, uuid, uuid, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION amux.list_current_actor_sessions(
  uuid, integer, timestamp with time zone, timestamp with time zone, uuid, uuid, text
) TO authenticated, service_role;

-- ─── 4. list_current_actor_sessions_v2 ───────────────────────────────────────
-- 20261107000000's body; `page` now keeps the raw marker (NULL, not
-- -infinity) and the three columns are computed over the page.

DROP FUNCTION IF EXISTS amux.list_current_actor_sessions_v2(
  uuid, text, integer, timestamp with time zone, timestamp with time zone, uuid, uuid
);

CREATE FUNCTION amux.list_current_actor_sessions_v2(
  p_team_id uuid,
  p_kind text,
  p_limit integer DEFAULT 50,
  p_before_last_message_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_before_created_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_before_id uuid DEFAULT NULL::uuid,
  p_idea_id uuid DEFAULT NULL::uuid
) RETURNS TABLE(
  id uuid,
  title text,
  team_id uuid,
  mode text,
  idea_id uuid,
  last_message_at timestamp with time zone,
  last_message_preview text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  has_unread boolean,
  has_mention boolean,
  source text,
  cron_job_id text,
  summary text,
  primary_agent_id uuid,
  created_by_actor_id uuid,
  participant_count integer,
  app_id uuid,
  unread_count integer,
  last_read_at timestamp with time zone,
  pinned_at timestamp with time zone
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'amux', 'public', 'auth'
SET plan_cache_mode TO 'force_custom_plan'
AS $function$
DECLARE
  v_actor_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'list_current_actor_sessions_v2 requires an authenticated member'
      USING ERRCODE = '42501';
  END IF;

  IF p_team_id IS NULL THEN
    RAISE EXCEPTION 'list_current_actor_sessions_v2 requires p_team_id'
      USING ERRCODE = '22023';
  END IF;

  IF p_kind IS NULL OR p_kind NOT IN ('regular', 'channel', 'app', 'cron') THEN
    RAISE EXCEPTION 'list_current_actor_sessions_v2 p_kind must be regular, channel, app, or cron'
      USING ERRCODE = '22023';
  END IF;

  IF NOT amux.is_team_member(p_team_id) THEN
    RAISE EXCEPTION 'list_current_actor_sessions_v2 requires team membership'
      USING ERRCODE = '42501';
  END IF;

  v_actor_id := amux.current_actor_id_for_team(p_team_id);
  IF v_actor_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH page AS (
    SELECT
      s.id,
      s.title,
      s.team_id,
      s.mode,
      s.idea_id,
      s.last_message_at,
      s.last_message_preview,
      s.created_at,
      s.updated_at,
      s.source,
      s.cron_job_id,
      s.summary,
      s.primary_agent_id,
      s.created_by_actor_id,
      s.app_id,
      (SELECT srm.last_read_at
         FROM amux.session_read_markers srm
        WHERE srm.session_id = s.id
          AND srm.actor_id = v_actor_id) AS last_read_at
    FROM amux.sessions s
    WHERE s.team_id = p_team_id
      AND s.archived_at IS NULL
      AND s.parent_session_id IS NULL
      AND (p_idea_id IS NULL OR s.idea_id = p_idea_id)
      AND (
        (p_kind = 'regular'
          AND coalesce(s.source, 'user') = 'user'
          AND s.app_id IS NULL)
        OR (p_kind = 'channel' AND s.source = 'gateway')
        OR (p_kind = 'app'
          AND s.app_id IS NOT NULL
          AND coalesce(s.source, 'user') NOT IN ('cron', 'gateway'))
        OR (p_kind = 'cron' AND s.source = 'cron')
      )
      AND EXISTS (
        SELECT 1
          FROM amux.session_participants sp
         WHERE sp.session_id = s.id
           AND sp.actor_id = v_actor_id
      )
      AND (
        p_before_id IS NULL
        OR (
          CASE
            WHEN p_before_last_message_at IS NULL THEN
              s.last_message_at IS NOT NULL
              OR (
                s.last_message_at IS NULL
                AND (
                  s.created_at < p_before_created_at
                  OR (s.created_at = p_before_created_at AND s.id < p_before_id)
                )
              )
            WHEN s.last_message_at IS NULL THEN false
            WHEN s.last_message_at < p_before_last_message_at THEN true
            WHEN s.last_message_at = p_before_last_message_at THEN
              s.created_at < p_before_created_at
              OR (s.created_at = p_before_created_at AND s.id < p_before_id)
            ELSE false
          END
        )
      )
    ORDER BY
      s.last_message_at DESC NULLS FIRST,
      s.created_at DESC,
      s.id DESC
    LIMIT greatest(1, least(coalesce(p_limit, 50), 101))
  ),
  flagged AS (
    SELECT
      p.*,
      coalesce(p.last_read_at, '-infinity'::timestamptz) AS read_floor,
      (
        p.last_message_at IS NOT NULL
        AND p.last_message_at > coalesce(p.last_read_at, '-infinity'::timestamptz)
      ) AS is_unread
    FROM page p
  )
  SELECT
    f.id,
    f.title,
    f.team_id,
    f.mode,
    f.idea_id,
    f.last_message_at,
    f.last_message_preview,
    f.created_at,
    f.updated_at,
    f.is_unread AS has_unread,
    (
      f.is_unread
      AND EXISTS (
        SELECT 1
          FROM amux.messages m
         WHERE m.session_id = f.id
           AND m.created_at > f.read_floor
           AND (m.metadata -> 'mention_actor_ids') ? v_actor_id::text
      )
    ) AS has_mention,
    f.source,
    f.cron_job_id,
    f.summary,
    f.primary_agent_id,
    f.created_by_actor_id,
    (
      SELECT count(*)::integer
        FROM amux.session_participants participant
       WHERE participant.session_id = f.id
    ) AS participant_count,
    f.app_id,
    CASE
      WHEN f.is_unread THEN amux.session_unread_count(f.id, f.last_read_at, v_actor_id)
      ELSE 0
    END AS unread_count,
    f.last_read_at,
    (SELECT sp.pinned_at
       FROM amux.session_participants sp
      WHERE sp.session_id = f.id
        AND sp.actor_id = v_actor_id) AS pinned_at
  FROM flagged f
  ORDER BY
    f.last_message_at DESC NULLS FIRST,
    f.created_at DESC,
    f.id DESC;
END;
$function$;

REVOKE ALL ON FUNCTION amux.list_current_actor_sessions_v2(
  uuid, text, integer, timestamp with time zone, timestamp with time zone, uuid, uuid
) FROM PUBLIC;
GRANT ALL ON FUNCTION amux.list_current_actor_sessions_v2(
  uuid, text, integer, timestamp with time zone, timestamp with time zone, uuid, uuid
) TO authenticated;
GRANT ALL ON FUNCTION amux.list_current_actor_sessions_v2(
  uuid, text, integer, timestamp with time zone, timestamp with time zone, uuid, uuid
) TO service_role;
