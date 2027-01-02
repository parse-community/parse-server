-- Each change is [path, value] for a set or [path] for a delete.
CREATE OR REPLACE FUNCTION parse_jsonb_set_paths(doc jsonb, changes jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql
  IMMUTABLE
  STRICT
AS $function$
DECLARE
  change jsonb;
  path text[];
  parent jsonb;
  is_delete boolean;
  i integer;
BEGIN
  FOR change IN SELECT jsonb_array_elements(changes) LOOP
    path := ARRAY(SELECT jsonb_array_elements_text(change -> 0));
    is_delete := jsonb_array_length(change) = 1;
    FOR i IN 1..cardinality(path) - 1 LOOP
      parent := doc #> path[1:i];
      -- jsonb_set requires every parent to exist. SQL NULL means missing,
      -- while JSON null is a stored scalar.
      IF parent IS NULL AND NOT is_delete THEN
        doc := jsonb_set(doc, path[1:i], '{}'::jsonb);
      ELSIF jsonb_typeof(parent) = 'array' THEN
        -- A negative index counts from the end and a skipped index appends
        -- at a different position. Neither would update the requested key.
        IF path[i + 1] !~ '^[0-9]{1,9}$' OR path[i + 1]::integer > jsonb_array_length(parent) THEN
          RAISE EXCEPTION 'Invalid array index' USING ERRCODE = 'P0121';
        END IF;
      ELSIF jsonb_typeof(parent) <> 'object' AND NOT is_delete THEN
        RAISE EXCEPTION 'Invalid nested key' USING ERRCODE = 'P0121';
      END IF;
    END LOOP;
    IF NOT is_delete THEN
      doc := jsonb_set(doc, path, change -> 1);
    ELSIF jsonb_typeof(parent) = 'array' THEN
      -- Unsetting an array element must not shift the following elements.
      doc := jsonb_set(doc, path, 'null'::jsonb, false);
    ELSE
      doc := doc #- path;
    END IF;
  END LOOP;
  RETURN doc;
END;
$function$;
