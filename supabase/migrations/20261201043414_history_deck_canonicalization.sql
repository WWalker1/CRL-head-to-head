-- Adopt the existing production name-compaction trigger into migration history.
-- No rows are rewritten; known card names come from the bundled display catalog.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE OR REPLACE FUNCTION public.compact_history_deck(p_deck jsonb)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE STRICT
 SET search_path TO ''
AS $function$
  SELECT CASE WHEN jsonb_typeof(p_deck->'cards') = 'array' THEN
    jsonb_set(p_deck, '{cards}', COALESCE((
      SELECT jsonb_agg(CASE WHEN card->>'id' = ANY(ARRAY['26000000', '26000001', '26000002', '26000003', '26000004', '26000005', '26000006', '26000007', '26000008', '26000009', '26000010', '26000011', '26000012', '26000013', '26000014', '26000015', '26000016', '26000017', '26000018', '26000019', '26000020', '26000021', '26000022', '26000023', '26000024', '26000025', '26000026', '26000027', '26000028', '26000029', '26000030', '26000031', '26000032', '26000033', '26000034', '26000035', '26000036', '26000037', '26000038', '26000039', '26000040', '26000041', '26000042', '26000043', '26000044', '26000045', '26000046', '26000047', '26000048', '26000049', '26000050', '26000051', '26000052', '26000053', '26000054', '26000055', '26000056', '26000057', '26000058', '26000059', '26000060', '26000061', '26000062', '26000063', '26000064', '26000065', '26000067', '26000068', '26000069', '26000072', '26000074', '26000077', '26000080', '26000083', '26000084', '26000085', '26000087', '26000093', '26000095', '26000096', '26000097', '26000099', '26000101', '26000102', '26000103', '26000106', '26000107', '27000000', '27000001', '27000002', '27000003', '27000004', '27000005', '27000006', '27000007', '27000008', '27000009', '27000010', '27000012', '27000013', '28000000', '28000001', '28000002', '28000003', '28000004', '28000005', '28000006', '28000007', '28000008', '28000009', '28000010', '28000011', '28000012', '28000013', '28000014', '28000015', '28000016', '28000017', '28000018', '28000023', '28000024', '28000025', '28000026']::text[])
        THEN card - 'name' ELSE card END ORDER BY ord)
      FROM jsonb_array_elements(p_deck->'cards') WITH ORDINALITY AS items(card, ord)
    ), '[]'::jsonb))
  ELSE p_deck END;
$function$
;
CREATE OR REPLACE FUNCTION public.compact_history_deck_fields() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF TG_TABLE_NAME='player_match_history' THEN
  NEW.player_deck:=public.compact_history_deck(NEW.player_deck);
  NEW.opponent_deck:=public.compact_history_deck(NEW.opponent_deck);
 ELSIF TG_TABLE_NAME='friend_match_history' THEN
  NEW.friend_deck:=public.compact_history_deck(NEW.friend_deck);
  NEW.opponent_deck:=public.compact_history_deck(NEW.opponent_deck);
 ELSIF TG_TABLE_NAME='history_deck_totals' THEN
  NEW.deck:=public.compact_history_deck(NEW.deck);
 END IF;
 RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER compact_player_history_decks BEFORE INSERT OR UPDATE OF player_deck,opponent_deck ON public.player_match_history FOR EACH ROW EXECUTE FUNCTION public.compact_history_deck_fields();
CREATE OR REPLACE TRIGGER compact_friend_history_decks BEFORE INSERT OR UPDATE OF friend_deck,opponent_deck ON public.friend_match_history FOR EACH ROW EXECUTE FUNCTION public.compact_history_deck_fields();
CREATE OR REPLACE TRIGGER compact_history_deck_totals BEFORE INSERT OR UPDATE OF deck ON public.history_deck_totals FOR EACH ROW EXECUTE FUNCTION public.compact_history_deck_fields();
COMMIT;
