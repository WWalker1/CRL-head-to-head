-- REVIEWED PROPOSAL, not an applied migration. Generate the versioned migration
-- with the Supabase CLI when a disposable test database and R2 are configured.
-- Existing data remains SQL-backed until explicit per-subject promotion.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.r2_history_manifests (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('player','friend')),
  subject_id text NOT NULL,
  tracked_friend_id uuid REFERENCES public.tracked_friends(id) ON DELETE CASCADE,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  backend text NOT NULL CHECK (backend IN ('shadow','r2')),
  revision bigint NOT NULL DEFAULT 1,
  compacted boolean NOT NULL DEFAULT false,
  activated_at timestamptz,
  object_key text NOT NULL,
  previous_key text,
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  source_ids text[] NOT NULL DEFAULT '{}',
  sql_fingerprint text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,subject_type,subject_id),
  CHECK ((subject_type='friend' AND tracked_friend_id::text=subject_id) OR
         (subject_type='player' AND tracked_friend_id IS NULL)),
  CHECK (cardinality(source_ids)<=1000)
);
-- No FK here: deletion jobs must survive account/relationship deletion.
CREATE TABLE public.r2_history_objects (
  object_key text PRIMARY KEY,
  user_id uuid NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  checksum text NOT NULL,
  size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 2097152),
  status text NOT NULL DEFAULT 'staged' CHECK(status IN ('staged','committed','deleting')),
  created_at timestamptz NOT NULL DEFAULT now(),
  delete_claimed_at timestamptz
);
CREATE INDEX r2_history_current_object ON public.r2_history_manifests(object_key);
CREATE INDEX r2_history_previous_object ON public.r2_history_manifests(previous_key);
CREATE INDEX r2_history_objects_gc ON public.r2_history_objects(created_at);
CREATE INDEX r2_history_objects_subject ON public.r2_history_objects(user_id,subject_type,subject_id);
ALTER TABLE public.r2_history_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.r2_history_objects ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.r2_history_manifests,public.r2_history_objects FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.r2_history_manifests,public.r2_history_objects TO service_role;

-- Payload columns can be empty only after a verified R2 snapshot is published.
ALTER TABLE public.player_match_history ALTER COLUMN player_deck DROP NOT NULL;
ALTER TABLE public.player_match_history ALTER COLUMN opponent_deck DROP NOT NULL;
ALTER TABLE public.friend_match_history ALTER COLUMN friend_deck DROP NOT NULL;

CREATE FUNCTION public.r2_history_lock(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_subject_type IS NULL OR p_subject_type NOT IN ('player','friend') OR p_subject_id IS NULL OR length(p_subject_id)>100 THEN
    RAISE EXCEPTION 'Invalid history scope';
  END IF;
  PERFORM 1 FROM auth.users WHERE id=p_user_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'History owner missing'; END IF;
  IF p_subject_type='friend' THEN
    PERFORM 1 FROM public.tracked_friends WHERE id=p_subject_id::uuid AND user_id=p_user_id FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'History relationship missing'; END IF;
  END IF;
  -- Same lock as the existing aggregate/prune trigger.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text||':'||p_subject_type||':'||p_subject_id,0));
END;
$$;
CREATE FUNCTION public.r2_history_rows(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE rows jsonb;
BEGIN
  IF p_subject_type='player' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.battle_time DESC,t.id DESC),'[]') INTO rows
    FROM public.player_match_history t WHERE user_id=p_user_id AND player_tag=p_subject_id;
  ELSE
    SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.battle_time DESC,t.id DESC),'[]') INTO rows
    FROM public.friend_match_history t WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid;
  END IF;
  RETURN rows;
END;
$$;
CREATE FUNCTION public.r2_history_state(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE state jsonb;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT to_jsonb(m) INTO state FROM public.r2_history_manifests m
  WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  RETURN state;
END;
$$;
CREATE FUNCTION public.r2_history_export(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rows jsonb; backend text;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  rows:=public.r2_history_rows(p_user_id,p_subject_type,p_subject_id);
  SELECT m.backend INTO backend FROM public.r2_history_manifests m
  WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  RETURN jsonb_build_object('rows',rows,'fingerprint',md5(rows::text),'backend',coalesce(backend,'sql'));
END;
$$;
CREATE FUNCTION public.r2_history_register_object(p_user_id uuid,p_subject_type text,p_subject_id text,p_key text,p_checksum text,p_bytes integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  IF p_key !~ ('^history-v1/'||p_user_id::text||'/[a-f0-9-]+/[a-f0-9-]+\.json\.gz$') OR
     p_checksum !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid history object'; END IF;
  INSERT INTO public.r2_history_objects(object_key,user_id,subject_type,subject_id,checksum,size_bytes)
  VALUES(p_key,p_user_id,p_subject_type,p_subject_id,p_checksum,p_bytes);
END;
$$;

CREATE FUNCTION public.r2_history_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_subject_type text; v_subject_id text; routed boolean; internal_write boolean;
BEGIN
  v_subject_type:=CASE WHEN TG_TABLE_NAME='player_match_history' THEN 'player' ELSE 'friend' END;
  v_subject_id:=CASE WHEN v_subject_type='player' THEN to_jsonb(NEW)->>'player_tag' ELSE to_jsonb(NEW)->>'tracked_friend_id' END;
  PERFORM public.r2_history_lock(NEW.user_id,v_subject_type,v_subject_id);
  SELECT EXISTS(SELECT 1 FROM public.r2_history_manifests m WHERE m.user_id=NEW.user_id AND m.subject_type=v_subject_type
    AND m.subject_id=v_subject_id AND m.backend='r2') INTO routed;
  internal_write:=coalesce(current_setting('rival.r2_internal',true),'')='1';
  IF routed AND NOT internal_write AND (TG_OP='INSERT' OR
     (to_jsonb(NEW)->'player_deck') IS DISTINCT FROM (to_jsonb(OLD)->'player_deck') OR
     (to_jsonb(NEW)->'friend_deck') IS DISTINCT FROM (to_jsonb(OLD)->'friend_deck') OR
     NEW.opponent_deck IS DISTINCT FROM OLD.opponent_deck) THEN
    RAISE EXCEPTION 'R2 history requires transactional writer';
  END IF;
  IF NOT routed AND NOT internal_write AND
    ((coalesce(to_jsonb(NEW)->'player_deck',to_jsonb(NEW)->'friend_deck'))='null'::jsonb) THEN
    RAISE EXCEPTION 'SQL history requires deck payload';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER r2_player_guard BEFORE INSERT OR UPDATE ON public.player_match_history FOR EACH ROW EXECUTE FUNCTION public.r2_history_guard();
CREATE TRIGGER r2_friend_guard BEFORE INSERT OR UPDATE ON public.friend_match_history FOR EACH ROW EXECUTE FUNCTION public.r2_history_guard();

CREATE FUNCTION public.r2_history_publish(p_user_id uuid,p_subject_type text,p_subject_id text,p_key text,p_checksum text,p_fingerprint text,p_activate boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rows jsonb; generation uuid;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  IF EXISTS(SELECT 1 FROM public.r2_history_manifests WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id AND backend='r2')
    THEN RAISE EXCEPTION 'Already R2 backed'; END IF;
  rows:=public.r2_history_rows(p_user_id,p_subject_type,p_subject_id);
  IF md5(rows::text)<>p_fingerprint OR jsonb_array_length(rows)>50 THEN
    RAISE EXCEPTION 'SQL export changed' USING ERRCODE='40001';
  END IF;
  PERFORM 1 FROM public.r2_history_objects WHERE object_key=p_key AND checksum=p_checksum
    AND user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id
    AND status='staged' AND created_at>now()-interval '1 hour' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unregistered object'; END IF;
  INSERT INTO public.r2_history_manifests(user_id,subject_type,subject_id,tracked_friend_id,backend,object_key,checksum,sql_fingerprint,source_ids)
  VALUES(p_user_id,p_subject_type,p_subject_id,CASE WHEN p_subject_type='friend' THEN p_subject_id::uuid END,
    CASE WHEN p_activate THEN 'r2' ELSE 'shadow' END,p_key,p_checksum,p_fingerprint,
    ARRAY(SELECT r->>'physical_match_id' FROM jsonb_array_elements(rows)r))
  ON CONFLICT(user_id,subject_type,subject_id) DO UPDATE SET
    backend=EXCLUDED.backend,previous_key=r2_history_manifests.object_key,object_key=p_key,checksum=p_checksum,
    sql_fingerprint=p_fingerprint,source_ids=EXCLUDED.source_ids,revision=r2_history_manifests.revision+1,updated_at=now();
  UPDATE public.r2_history_objects SET status='committed' WHERE object_key=p_key;
  IF p_activate THEN
    UPDATE public.r2_history_manifests SET activated_at=now()
      WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  END IF;
  RETURN public.r2_history_state(p_user_id,p_subject_type,p_subject_id);
END;
$$;

CREATE FUNCTION public.r2_history_commit(p_user_id uuid,p_subject_type text,p_subject_id text,p_revision bigint,p_generation uuid,
  p_key text,p_checksum text,p_rows jsonb,p_source_ids text[],p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE state public.r2_history_manifests; item jsonb; inserted integer:=0; n integer; oldest timestamptz; row_count integer; known text[];
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT * INTO state FROM public.r2_history_manifests WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id FOR UPDATE;
  IF NOT FOUND OR state.backend<>'r2' OR state.revision<>p_revision OR state.generation<>p_generation THEN
    RAISE EXCEPTION 'History revision changed' USING ERRCODE='40001';
  END IF;
  IF jsonb_typeof(p_rows)<>'array' OR jsonb_array_length(p_rows)>1000 OR cardinality(p_source_ids)>1000 OR
     p_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid history batch'; END IF;
  IF jsonb_array_length(p_rows)>0 THEN
    PERFORM 1 FROM public.r2_history_objects WHERE object_key=p_key AND checksum=p_checksum
      AND user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id
      AND status='staged' AND created_at>now()-interval '1 hour' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unregistered history object'; END IF;
  ELSIF p_key<>state.object_key OR p_checksum<>state.checksum THEN RAISE EXCEPTION 'Unexpected object change'; END IF;
  SELECT count(*),min((r->>'battle_time')::timestamptz),array_agg(r->>'physical_match_id')
    INTO row_count,oldest,known FROM jsonb_array_elements(public.r2_history_rows(p_user_id,p_subject_type,p_subject_id))r;
  -- Exact IDs establish duplicates; timestamps only block unsafe old replay.
  PERFORM set_config('rival.r2_internal','1',true);
  FOR item IN SELECT r FROM jsonb_array_elements(p_rows)r ORDER BY (r->>'battle_time')::timestamptz,r->>'physical_match_id' LOOP
    IF item->>'user_id' IS DISTINCT FROM p_user_id::text OR item->>'physical_match_id' !~ '^[a-f0-9]{64}$' OR
       item->>'mode' NOT IN ('ladder','ranked','challenge','other') OR
       (p_subject_type='player' AND item->>'player_tag' IS DISTINCT FROM p_subject_id) OR
       (p_subject_type='friend' AND item->>'tracked_friend_id' IS DISTINCT FROM p_subject_id) OR
       coalesce(item->'opponent_deck','null'::jsonb)='null'::jsonb OR
       coalesce(item->(CASE WHEN p_subject_type='player' THEN 'player_deck' ELSE 'friend_deck' END),'null'::jsonb)='null'::jsonb THEN
      RAISE EXCEPTION 'Invalid scoped history row';
    END IF;
    IF item->>'physical_match_id'=ANY(coalesce(known,'{}')||state.source_ids) THEN
      RAISE EXCEPTION 'Proposed new ID already known' USING ERRCODE='40001';
    END IF;
    IF row_count>=50 AND (item->>'battle_time')::timestamptz<=oldest THEN RAISE EXCEPTION 'Old history requires reviewed replay'; END IF;
    IF p_subject_type='player' THEN
      INSERT INTO public.player_match_history SELECT t.* FROM jsonb_populate_record(
        NULL::public.player_match_history,jsonb_build_object('id',gen_random_uuid(),'observed_at',now())||item)t
      ON CONFLICT(user_id,player_tag,physical_match_id) DO NOTHING;
    ELSE
      INSERT INTO public.friend_match_history SELECT t.* FROM jsonb_populate_record(
        NULL::public.friend_match_history,jsonb_build_object('id',gen_random_uuid(),'created_at',now(),'observed_at',now(),'source','royale_api')||item)t
      ON CONFLICT(tracked_friend_id,physical_match_id) DO NOTHING;
    END IF;
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>1 THEN RAISE EXCEPTION 'Proposed batch changed' USING ERRCODE='40001'; END IF;
    inserted:=inserted+n;
    known:=coalesce(known,'{}')||ARRAY[item->>'physical_match_id'];
  END LOOP;
  -- Existing AFTER INSERT trigger updates aggregates and prunes the 50-row window.
  IF state.compacted THEN
    IF p_subject_type='player' THEN
      UPDATE public.player_match_history SET player_deck=NULL,opponent_deck=NULL WHERE user_id=p_user_id AND player_tag=p_subject_id;
    ELSE
      UPDATE public.friend_match_history SET friend_deck=NULL,opponent_deck=NULL WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid;
    END IF;
  END IF;
  UPDATE public.r2_history_manifests SET previous_key=CASE WHEN object_key<>p_key THEN object_key ELSE previous_key END,
    object_key=p_key,checksum=p_checksum,source_ids=p_source_ids,revision=revision+1,sql_fingerprint=NULL,updated_at=now()
    WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  UPDATE public.history_subject_totals SET last_log_digest=p_digest WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  UPDATE public.r2_history_objects SET status='committed' WHERE object_key=p_key;
  PERFORM set_config('rival.r2_internal','',true);
  RETURN jsonb_build_object('inserted',inserted,'revision',p_revision+1);
END;
$$;

-- Restore existing skinny rows with UPDATE, so aggregate insert triggers never run.
CREATE FUNCTION public.r2_history_restore(p_user_id uuid,p_subject_type text,p_subject_id text,p_revision bigint,p_rows jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE state public.r2_history_manifests; item jsonb; expected text[]; supplied text[];
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT * INTO state FROM public.r2_history_manifests WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id FOR UPDATE;
  IF NOT FOUND OR state.backend<>'r2' OR state.revision<>p_revision THEN RAISE EXCEPTION 'Restore revision changed' USING ERRCODE='40001'; END IF;
  SELECT array_agg(r->>'physical_match_id' ORDER BY r->>'physical_match_id') INTO expected
    FROM jsonb_array_elements(public.r2_history_rows(p_user_id,p_subject_type,p_subject_id))r;
  SELECT array_agg(r->>'physical_match_id' ORDER BY r->>'physical_match_id') INTO supplied FROM jsonb_array_elements(p_rows)r;
  IF coalesce(expected,'{}')<>coalesce(supplied,'{}') THEN RAISE EXCEPTION 'Restore IDs mismatch'; END IF;
  PERFORM set_config('rival.r2_internal','1',true);
  FOR item IN SELECT r FROM jsonb_array_elements(p_rows)r LOOP
    IF p_subject_type='player' THEN
      UPDATE public.player_match_history SET player_deck=item->'player_deck',opponent_deck=item->'opponent_deck'
        WHERE user_id=p_user_id AND player_tag=p_subject_id AND physical_match_id=item->>'physical_match_id';
    ELSE
      UPDATE public.friend_match_history SET friend_deck=item->'friend_deck',opponent_deck=item->'opponent_deck'
        WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid AND physical_match_id=item->>'physical_match_id';
    END IF;
  END LOOP;
  UPDATE public.r2_history_manifests SET backend='shadow',compacted=false,activated_at=NULL,revision=revision+1,updated_at=now()
    WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  PERFORM set_config('rival.r2_internal','',true);
END;
$$;
-- A separate irreversible-space-reclamation gate, after the SQL mirror window.
CREATE FUNCTION public.r2_history_compact(p_user_id uuid,p_subject_type text,p_subject_id text,p_revision bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE state public.r2_history_manifests;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT * INTO state FROM public.r2_history_manifests WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id FOR UPDATE;
  IF NOT FOUND OR state.backend<>'r2' OR state.revision<>p_revision OR state.activated_at>now()-interval '72 hours' THEN
    RAISE EXCEPTION 'Compaction requires stable R2 state and 72 hour mirror window';
  END IF;
  PERFORM set_config('rival.r2_internal','1',true);
  IF p_subject_type='player' THEN
    UPDATE public.player_match_history SET player_deck=NULL,opponent_deck=NULL WHERE user_id=p_user_id AND player_tag=p_subject_id;
  ELSE
    UPDATE public.friend_match_history SET friend_deck=NULL,opponent_deck=NULL WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid;
  END IF;
  UPDATE public.r2_history_manifests SET compacted=true,revision=revision+1,updated_at=now()
    WHERE user_id=p_user_id AND subject_type=p_subject_type AND subject_id=p_subject_id;
  PERFORM set_config('rival.r2_internal','',true);
END;
$$;
CREATE FUNCTION public.r2_history_patch_predictions(p_user_id uuid,p_subject_type text,p_subject_id text,p_rows jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE item jsonb;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  FOR item IN SELECT r FROM jsonb_array_elements(p_rows)r LOOP
    IF p_subject_type='player' THEN
      UPDATE public.player_match_history SET
        expected_win_probability=(item->>'expected_win_probability')::float8,prediction_model_version=item->>'prediction_model_version',
        prediction_training_cutoff=(item->>'prediction_training_cutoff')::timestamptz,prediction_eligible=(item->>'prediction_eligible')::boolean,
        prediction_scored_at=(item->>'prediction_scored_at')::timestamptz
        WHERE user_id=p_user_id AND player_tag=p_subject_id AND physical_match_id=item->>'physical_match_id'
        AND (prediction_scored_at IS NULL OR prediction_scored_at<=(item->>'prediction_scored_at')::timestamptz);
    ELSE
      UPDATE public.friend_match_history SET
        expected_win_probability=(item->>'expected_win_probability')::float8,prediction_model_version=item->>'prediction_model_version',
        prediction_training_cutoff=(item->>'prediction_training_cutoff')::timestamptz,prediction_eligible=(item->>'prediction_eligible')::boolean,
        prediction_scored_at=(item->>'prediction_scored_at')::timestamptz
        WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid AND physical_match_id=item->>'physical_match_id'
        AND (prediction_scored_at IS NULL OR prediction_scored_at<=(item->>'prediction_scored_at')::timestamptz);
    END IF;
  END LOOP;
END;
$$;
CREATE FUNCTION public.r2_history_gc_claim()
RETURNS SETOF public.r2_history_objects LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  RETURN QUERY UPDATE public.r2_history_objects o SET status='deleting',delete_claimed_at=now()
  WHERE o.object_key IN (
    SELECT g.object_key FROM public.r2_history_objects g
    WHERE g.created_at<now()-interval '72 hours'
      AND (g.status<>'deleting' OR g.delete_claimed_at<now()-interval '1 hour')
      AND NOT EXISTS(SELECT 1 FROM public.r2_history_manifests m WHERE m.object_key=g.object_key OR m.previous_key=g.object_key)
    ORDER BY g.created_at LIMIT 200 FOR UPDATE SKIP LOCKED
  ) RETURNING o.*;
END;
$$;

-- Keyset pagination supports resumable backfills without per-account API fetches.
CREATE FUNCTION public.r2_history_subjects(p_after_user uuid,p_after_type text,p_after_id text,p_limit integer)
RETURNS TABLE(user_id uuid,subject_type text,subject_id text,player_tag text,backend text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT s.user_id,s.subject_type,s.subject_id,
    CASE WHEN s.subject_type='player' THEN s.subject_id ELSE f.friend_player_tag END,
    coalesce(m.backend,'sql')
  FROM public.history_subject_totals s
  LEFT JOIN public.tracked_friends f ON s.subject_type='friend' AND f.id::text=s.subject_id AND f.user_id=s.user_id
  LEFT JOIN public.r2_history_manifests m ON m.user_id=s.user_id AND m.subject_type=s.subject_type AND m.subject_id=s.subject_id
  WHERE (s.subject_type='player' OR f.id IS NOT NULL)
    AND (p_after_user IS NULL OR (s.user_id,s.subject_type,s.subject_id)>(p_after_user,p_after_type,p_after_id))
  ORDER BY s.user_id,s.subject_type,s.subject_id
  LIMIT least(greatest(p_limit,1),200);
$$;
-- Restrict every new RPC, including trigger helpers, before committing.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname LIKE 'r2_history_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated',f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',f);
  END LOOP;
END;
$$;
COMMIT;
