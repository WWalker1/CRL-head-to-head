-- A stale manifest requires a fresh read. PostgREST can replay 40001 forever.
SET LOCAL lock_timeout = '3s';
DO $migration$
DECLARE f record;
BEGIN
  FOR f IN SELECT oid, proname FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('r2_history_archive_publish','r2_history_archive_rollback',
        'r2_history_commit','r2_history_lock_legacy','r2_history_publish','r2_history_restore')
      AND prokind = 'f' AND prosrc LIKE '%40001%'
  LOOP
    EXECUTE replace(pg_get_functiondef(f.oid), '''40001''', '''PT409''');
  END LOOP;
  IF EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname LIKE 'r2_history_%' AND prosrc LIKE '%40001%') THEN
    RAISE EXCEPTION 'Unexpected history conflict code remains';
  END IF;
END;
$migration$;
