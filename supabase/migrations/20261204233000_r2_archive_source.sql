BEGIN;
-- Read all SQL-owned fields at one MVCC snapshot, including scores changed
-- without a manifest revision bump and decks outside the recent match window.
CREATE FUNCTION public.r2_history_archive_source(p_user_id uuid, p_subject_type text, p_subject_id text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'manifest', to_jsonb(m),
    'rows', public.r2_history_rows(m.user_id,m.subject_type,m.subject_id),
    'total', t.match_count,
    'decks', coalesce((
      SELECT jsonb_agg(jsonb_build_object('deck_key',d.deck_key,'deck',d.deck,
        'match_count',d.match_count,'first_seen',d.first_seen,'last_seen',d.last_seen)
        ORDER BY d.deck_key)
      FROM public.history_deck_totals d
      WHERE (d.user_id,d.subject_type,d.subject_id)=(m.user_id,m.subject_type,m.subject_id)
    ),'[]'::jsonb))
  FROM public.r2_history_manifests m
  JOIN public.history_subject_totals t USING(user_id,subject_type,subject_id)
  WHERE (m.user_id,m.subject_type,m.subject_id)=(p_user_id,p_subject_type,p_subject_id)
    AND m.backend='r2';
$$;
REVOKE ALL ON FUNCTION public.r2_history_archive_source(uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.r2_history_archive_source(uuid,text,text) TO service_role;
COMMIT;
