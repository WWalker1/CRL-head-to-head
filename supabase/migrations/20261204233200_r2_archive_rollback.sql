BEGIN;
CREATE FUNCTION public.r2_history_archive_rollback(p_user_id uuid,p_subject_type text,p_subject_id text,p_generation uuid,p_revision bigint,p_key text,p_checksum text,p_rows jsonb,p_decks jsonb,p_total bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE m public.r2_history_manifests; old_digest text;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT * INTO m FROM public.r2_history_manifests WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id) FOR UPDATE;
  IF NOT FOUND OR m.archive_version<>2 OR m.generation<>p_generation OR m.revision<>p_revision THEN RAISE EXCEPTION 'Archive changed' USING ERRCODE='40001'; END IF;
  SELECT last_log_digest INTO STRICT old_digest FROM public.history_subject_totals WHERE (user_id,subject_type,subject_id,match_count)=(p_user_id,p_subject_type,p_subject_id,p_total);
  IF jsonb_array_length(p_rows)>50 OR jsonb_array_length(p_decks)>1000 OR EXISTS(SELECT FROM jsonb_array_elements(p_rows) r WHERE (r->>'user_id') IS DISTINCT FROM p_user_id::text OR
    (CASE WHEN p_subject_type='friend' THEN r->>'tracked_friend_id' ELSE r->>'player_tag' END) IS DISTINCT FROM p_subject_id) THEN RAISE EXCEPTION 'Invalid rollback scope'; END IF;
  UPDATE public.r2_history_objects SET status='committed' WHERE object_key=p_key AND checksum=p_checksum AND status='staged' AND (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid rollback object'; END IF;
  UPDATE public.r2_history_manifests SET archive_version=1,previous_key=object_key,object_key=p_key,checksum=p_checksum,compacted=false,revision=revision+1,updated_at=now() WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  PERFORM set_config('rival.r2_internal','1',true);
  IF p_subject_type='friend' THEN
    DELETE FROM public.friend_match_history WHERE user_id=p_user_id AND tracked_friend_id=p_subject_id::uuid;
    INSERT INTO public.friend_match_history SELECT * FROM jsonb_populate_recordset(NULL::public.friend_match_history,p_rows);
  ELSE
    DELETE FROM public.player_match_history WHERE user_id=p_user_id AND player_tag=p_subject_id;
    INSERT INTO public.player_match_history SELECT * FROM jsonb_populate_recordset(NULL::public.player_match_history,p_rows);
  END IF;
  DELETE FROM public.history_deck_totals WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  INSERT INTO public.history_deck_totals(user_id,subject_type,subject_id,deck_key,deck,match_count,first_seen,last_seen)
    SELECT p_user_id,p_subject_type,p_subject_id,d.deck_key,d.deck,d.match_count,d.first_seen,d.last_seen FROM jsonb_to_recordset(p_decks) d(deck_key text,deck jsonb,match_count bigint,first_seen timestamptz,last_seen timestamptz);
  UPDATE public.history_subject_totals SET match_count=p_total,last_log_digest=old_digest WHERE (user_id,subject_type,subject_id)=(p_user_id,p_subject_type,p_subject_id);
  PERFORM set_config('rival.r2_internal','',true);
END;
$$;
REVOKE ALL ON FUNCTION public.r2_history_archive_rollback(uuid,text,text,uuid,bigint,text,text,jsonb,jsonb,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.r2_history_archive_rollback(uuid,text,text,uuid,bigint,text,text,jsonb,jsonb,bigint) TO service_role;
COMMIT;
