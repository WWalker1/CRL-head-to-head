BEGIN;
SET LOCAL lock_timeout='3s';
ALTER TABLE public.r2_history_manifests ADD COLUMN archive_version smallint NOT NULL DEFAULT 1 CHECK(archive_version in (1,2));
CREATE FUNCTION public.r2_history_archive_publish(p_user_id uuid,p_subject_type text,p_subject_id text,p_generation uuid,
 p_revision bigint,p_key text,p_checksum text,p_source_ids text[],p_digest text,p_total bigint,p_expected_source jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE m public.r2_history_manifests; prior_total bigint;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT * INTO m FROM public.r2_history_manifests WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id) FOR UPDATE;
  IF NOT FOUND OR m.backend<>'r2' OR m.revision IS DISTINCT FROM p_revision OR m.generation IS DISTINCT FROM p_generation THEN
    RAISE EXCEPTION 'Archive revision changed' USING ERRCODE='40001';
  END IF;
  SELECT match_count INTO STRICT prior_total FROM public.history_subject_totals WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  IF m.archive_version=1 THEN
    IF p_expected_source IS DISTINCT FROM public.r2_history_archive_source(p_user_id,p_subject_type,p_subject_id)
       OR p_total IS DISTINCT FROM prior_total OR p_source_ids IS DISTINCT FROM m.source_ids OR p_digest IS NOT NULL THEN
      RAISE EXCEPTION 'Archive source changed' USING ERRCODE='40001';
    END IF;
  ELSIF p_expected_source IS NOT NULL THEN RAISE EXCEPTION 'Already archived' USING ERRCODE='40001';
  END IF;
  IF p_total IS NULL OR p_total<prior_total OR p_total-prior_total>1000 OR p_source_ids IS NULL OR cardinality(p_source_ids)>1000
    OR EXISTS(SELECT 1 FROM unnest(p_source_ids) id WHERE id IS NULL OR id !~ '^[0-9a-f]{64}$')
    OR (p_digest IS NOT NULL AND p_digest !~ '^[0-9a-f]{64}$') THEN RAISE EXCEPTION 'Invalid history summary'; END IF;
  UPDATE public.r2_history_objects SET status='committed' WHERE object_key=p_key AND checksum=p_checksum
    AND (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id) AND status='staged' AND created_at>now()-interval '1 hour';
  IF NOT FOUND THEN RAISE EXCEPTION 'Unverified archive reference'; END IF;
  UPDATE public.r2_history_manifests SET archive_version=2,previous_key=object_key,object_key=p_key,checksum=p_checksum,
    revision=revision+1,source_ids=p_source_ids,updated_at=now() WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  UPDATE public.history_subject_totals SET match_count=p_total,last_log_digest=coalesce(p_digest,last_log_digest)
    WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
END;
$$;

-- Fence older web/worker deployments during promotion, including prediction writes.
CREATE FUNCTION public.r2_history_lock_legacy(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  IF EXISTS(SELECT 1 FROM public.r2_history_manifests WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id) AND archive_version=2)
    THEN RAISE EXCEPTION 'History requires archive writer' USING ERRCODE='40001'; END IF;
END;
$$;
DO $$
DECLARE f regprocedure; original text; updated text;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
 AND p.proname IN ('r2_history_commit','r2_history_guard','r2_history_patch_predictions','r2_history_compact','r2_history_restore') LOOP
  original:=pg_get_functiondef(f);
  updated:=replace(original,'PERFORM public.r2_history_lock(','PERFORM public.r2_history_lock_legacy(');
  IF updated=original THEN RAISE EXCEPTION 'Unexpected history function definition'; END IF;
  EXECUTE updated;
 END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.r2_history_archive_publish(uuid,text,text,uuid,bigint,text,text,text[],text,bigint,jsonb),public.r2_history_lock_legacy(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.r2_history_archive_publish(uuid,text,text,uuid,bigint,text,text,text[],text,bigint,jsonb),public.r2_history_lock_legacy(uuid,text,text) TO service_role;
CREATE FUNCTION public.r2_history_archive_initialize(p_user_id uuid,p_subject_type text,p_subject_id text,p_generation uuid,p_key text,p_checksum text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  IF EXISTS(SELECT 1 FROM public.r2_history_manifests WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id)) THEN RETURN; END IF;
  IF EXISTS(SELECT 1 FROM public.history_subject_totals WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id))
     OR public.r2_history_rows(p_user_id,p_subject_type,p_subject_id)<>'[]'::jsonb
     OR EXISTS(SELECT 1 FROM public.history_deck_totals WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id))
     THEN RAISE EXCEPTION 'Existing SQL history requires migration'; END IF;
  UPDATE public.r2_history_objects SET status='committed' WHERE object_key=p_key AND checksum=p_checksum AND status='staged'
    AND (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id) AND created_at>now()-interval '1 hour';
  IF NOT FOUND THEN RAISE EXCEPTION 'Unverified archive'; END IF;
  INSERT INTO public.r2_history_manifests(user_id,subject_type,subject_id,tracked_friend_id,generation,backend,object_key,checksum,archive_version,compacted,activated_at)
  VALUES(p_user_id,p_subject_type,p_subject_id,CASE WHEN p_subject_type='friend' THEN p_subject_id::uuid END,p_generation,'r2',p_key,p_checksum,2,true,now());
  INSERT INTO public.history_subject_totals(user_id,subject_type,subject_id,match_count) VALUES(p_user_id,p_subject_type,p_subject_id,0);
END;
$$;
REVOKE ALL ON FUNCTION public.r2_history_archive_initialize(uuid,text,text,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.r2_history_archive_initialize(uuid,text,text,uuid,text,text) TO service_role;
COMMIT;
