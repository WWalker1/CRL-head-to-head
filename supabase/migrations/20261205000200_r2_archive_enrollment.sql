BEGIN;
CREATE TABLE public.r2_history_archive_settings (
  singleton boolean PRIMARY KEY CHECK (singleton), enroll boolean NOT NULL DEFAULT false
);
ALTER TABLE public.r2_history_archive_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.r2_history_archive_settings FROM PUBLIC,anon,authenticated;
INSERT INTO public.r2_history_archive_settings VALUES(true,false);
CREATE OR REPLACE FUNCTION public.r2_history_state(p_user_id uuid,p_subject_type text,p_subject_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE state jsonb;
BEGIN
  PERFORM public.r2_history_lock(p_user_id,p_subject_type,p_subject_id);
  SELECT to_jsonb(m) INTO state FROM public.r2_history_manifests m
  WHERE (m.user_id,m.subject_type,m.subject_id)=(p_user_id,p_subject_type,p_subject_id);
  IF state IS NULL AND EXISTS(SELECT FROM public.r2_history_archive_settings WHERE enroll) THEN
    RETURN jsonb_build_object('archive_enrollment',true);
  END IF;
  RETURN state;
END;
$$;
COMMIT;
