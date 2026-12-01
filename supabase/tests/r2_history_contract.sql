-- Run after the repository migrations and proposals/r2_history.sql in a disposable database.
BEGIN;
DO $$
DECLARE
  u uuid:='11111111-1111-1111-1111-111111111111';
  f uuid:='22222222-2222-2222-2222-222222222222';
  g uuid:='33333333-3333-3333-3333-333333333333';
  deck jsonb:='{"cards":[{"id":"26000000","form":"0","level":15}],"tower":"159000000","towerLevel":15}';
  exported jsonb; state jsonb; snapshot jsonb; result jsonb; item jsonb;
  key1 text; key2 text; checksum text:=repeat('a',64); before_count bigint;
BEGIN
  INSERT INTO auth.users(id) VALUES(u),(g);
  INSERT INTO public.tracked_friends(id,user_id,friend_player_tag,friend_name) VALUES(f,u,'#FRIEND','Test');
  INSERT INTO public.player_match_history(user_id,player_tag,physical_match_id,battle_time,mode,result,player_deck,opponent_deck)
    VALUES(u,'#PLAYER',repeat('1',64),'2026-11-01 00:01:00+00','ladder','win',deck,deck);
  key1:='history-v1/'||u||'/'||g||'/'||gen_random_uuid()||'.json.gz';
  exported:=public.r2_history_export(u,'player','#PLAYER');
  PERFORM public.r2_history_register_object(u,'player','#PLAYER',key1,checksum,100);
  state:=public.r2_history_publish(u,'player','#PLAYER',key1,checksum,exported->>'fingerprint',true);
  IF state->>'backend'<>'r2' THEN RAISE EXCEPTION 'Activation failed'; END IF;
  IF EXISTS(SELECT 1 FROM public.player_match_history WHERE user_id=u AND player_deck IS NULL) THEN
    RAISE EXCEPTION 'Activation destroyed rollback mirror'; END IF;
  before_count:=public.history_match_count(u,'player','#PLAYER');
  BEGIN
    PERFORM public.r2_history_compact(u,'player','#PLAYER',(state->>'revision')::bigint);
    RAISE EXCEPTION 'Compaction was allowed before 72 hours';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM='Compaction was allowed before 72 hours' THEN RAISE; END IF;
  END;
  item:=jsonb_build_object('id',gen_random_uuid(),'user_id',u,'player_tag','#PLAYER','physical_match_id',repeat('2',64),
    'battle_time','2026-11-01T00:02:00Z','mode','ladder','result','win','player_deck',deck,'opponent_deck',deck);
  key2:='history-v1/'||u||'/'||g||'/'||gen_random_uuid()||'.json.gz';
  PERFORM public.r2_history_register_object(u,'player','#PLAYER',key2,checksum,100);
  result:=public.r2_history_commit(u,'player','#PLAYER',(state->>'revision')::bigint,(state->>'generation')::uuid,
    key2,checksum,jsonb_build_array(item),ARRAY[repeat('1',64),repeat('2',64)],repeat('b',64));
  IF (result->>'inserted')::integer<>1 OR public.history_match_count(u,'player','#PLAYER')<>before_count+1 THEN
    RAISE EXCEPTION 'New match was not counted exactly once'; END IF;
  BEGIN
    PERFORM public.r2_history_commit(u,'player','#PLAYER',(state->>'revision')::bigint,(state->>'generation')::uuid,
      key2,checksum,jsonb_build_array(item),ARRAY[repeat('2',64)],repeat('b',64));
    RAISE EXCEPTION 'Stale revision accepted';
  EXCEPTION WHEN serialization_failure THEN NULL;
  END;
  state:=public.r2_history_state(u,'player','#PLAYER');
  PERFORM public.r2_history_commit(u,'player','#PLAYER',(state->>'revision')::bigint,(state->>'generation')::uuid,
    key2,checksum,'[]',ARRAY[repeat('1',64),repeat('2',64)],repeat('b',64));
  IF public.history_match_count(u,'player','#PLAYER')<>before_count+1 THEN RAISE EXCEPTION 'Retry double counted'; END IF;
  PERFORM public.r2_history_patch_predictions(u,'player','#PLAYER',jsonb_build_array(jsonb_build_object(
    'physical_match_id',repeat('2',64),'expected_win_probability',0.7,'prediction_model_version','test',
    'prediction_training_cutoff','2026-01-01T00:00:00Z','prediction_eligible',true,'prediction_scored_at','2026-11-14T00:00:00Z')));
  IF NOT EXISTS(SELECT 1 FROM public.player_match_history WHERE user_id=u AND expected_win_probability=0.7) THEN
    RAISE EXCEPTION 'Prediction update failed'; END IF;
  snapshot:=(public.r2_history_export(u,'player','#PLAYER'))->'rows';
  UPDATE public.r2_history_manifests SET activated_at=now()-interval '73 hours' WHERE user_id=u;
  state:=public.r2_history_state(u,'player','#PLAYER');
  PERFORM public.r2_history_compact(u,'player','#PLAYER',(state->>'revision')::bigint);
  IF EXISTS(SELECT 1 FROM public.player_match_history WHERE user_id=u AND player_deck IS NOT NULL) THEN RAISE EXCEPTION 'Compaction failed'; END IF;
  BEGIN
    INSERT INTO public.player_match_history(user_id,player_tag,physical_match_id,battle_time,mode,result,player_deck,opponent_deck)
      VALUES(u,'#PLAYER',repeat('3',64),'2026-11-01 00:03:00+00','ladder','win',deck,deck);
    RAISE EXCEPTION 'Legacy writer accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM='Legacy writer accepted' THEN RAISE; END IF;
  END;
  state:=public.r2_history_state(u,'player','#PLAYER');
  PERFORM public.r2_history_restore(u,'player','#PLAYER',(state->>'revision')::bigint,snapshot);
  IF public.history_match_count(u,'player','#PLAYER')<>before_count+1 OR EXISTS(
    SELECT 1 FROM public.player_match_history WHERE user_id=u AND player_deck IS NULL) THEN RAISE EXCEPTION 'Restore corrupted totals or decks'; END IF;
  -- Ownership denial and private RPC grants.
  BEGIN
    PERFORM public.r2_history_state(g,'friend',f::text);
    RAISE EXCEPTION 'Cross account relationship accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM='Cross account relationship accepted' THEN RAISE; END IF;
  END;
  IF has_function_privilege('authenticated','public.r2_history_commit(uuid,text,text,bigint,uuid,text,text,jsonb,text[],text)','EXECUTE') OR
     has_table_privilege('anon','public.r2_history_objects','SELECT') THEN RAISE EXCEPTION 'Private storage exposed'; END IF;
  -- Account deletion removes the manifest but preserves cleanup records.
  DELETE FROM auth.users WHERE id=u;
  IF EXISTS(SELECT 1 FROM public.r2_history_manifests WHERE user_id=u) OR NOT EXISTS(
    SELECT 1 FROM public.r2_history_objects WHERE user_id=u) THEN RAISE EXCEPTION 'Deletion cleanup records incorrect'; END IF;
  RAISE NOTICE 'R2 SQL contract assertions passed';
END;
$$;
ROLLBACK;
