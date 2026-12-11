export const CAPABILITY_SQL = `WITH scanner AS (
    SELECT role.oid FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_root_wait_discovery_login'
  ), definer AS (
    SELECT role.oid FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_root_wait_discovery_owner'
  ), candidate AS (
    SELECT role.oid FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_candidate'
  ), wait_relation AS (
    SELECT relation.oid, relation.relowner, relation.relrowsecurity, relation.relacl, relation.relkind
    FROM pg_catalog.pg_class AS relation WHERE relation.oid = 'public.agent_root_budget_waits'::regclass
  ), discovery_schema AS (
    SELECT schema.oid, schema.nspowner, schema.nspacl
    FROM pg_catalog.pg_namespace AS schema WHERE schema.nspname = 'root_wait_discovery'
  ), discovery_functions AS (
    SELECT function.* FROM pg_catalog.pg_proc AS function
    JOIN discovery_schema AS schema ON schema.oid = function.pronamespace
  )
  SELECT session_user::text AS "sessionUser", current_user::text AS "currentUser",
    current_database() AS "database", db.oid::text AS "databaseOid",
    inet_server_addr()::text AS "serverAddress", inet_server_port() AS "serverPort",
    current_setting('server_version_num') AS "serverVersion",
    (SELECT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
      AND NOT role.rolinherit AND NOT role.rolreplication AND NOT role.rolbypassrls
      FROM pg_catalog.pg_roles AS role JOIN scanner ON scanner.oid = role.oid) AS "scannerRoleSafe",
    (SELECT NOT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
      AND NOT role.rolinherit AND NOT role.rolreplication AND NOT role.rolbypassrls
      FROM pg_catalog.pg_roles AS role JOIN definer ON definer.oid = role.oid) AS "definerRoleSafe",
    (SELECT NOT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
      AND NOT role.rolinherit AND NOT role.rolreplication AND NOT role.rolbypassrls
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership WHERE membership.member = role.oid)
      FROM pg_catalog.pg_roles AS role JOIN candidate ON candidate.oid = role.oid) AS "candidateRoleSafe",
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      WHERE membership.member IN (SELECT oid FROM scanner UNION SELECT oid FROM definer)
        OR membership.roleid IN (SELECT oid FROM scanner UNION SELECT oid FROM definer))
      AND NOT pg_catalog.pg_has_role((SELECT oid FROM scanner), (SELECT oid FROM definer), 'MEMBER')
      AND NOT pg_catalog.pg_has_role((SELECT oid FROM definer), (SELECT oid FROM scanner), 'MEMBER') AS "roleGraphIsolated",
    (SELECT schema.nspowner = (SELECT oid FROM definer)
      AND has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'USAGE')
      AND NOT has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'CREATE')
      AND has_schema_privilege((SELECT oid FROM candidate), schema.oid, 'USAGE')
      AND NOT has_schema_privilege((SELECT oid FROM candidate), schema.oid, 'CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(schema.nspacl, pg_catalog.acldefault('n', schema.nspowner))) AS acl
        WHERE acl.grantee = 0 OR acl.grantee NOT IN (schema.nspowner, (SELECT oid FROM scanner), (SELECT oid FROM candidate))
          OR (acl.grantee IN ((SELECT oid FROM scanner), (SELECT oid FROM candidate))
            AND (acl.privilege_type <> 'USAGE' OR acl.is_grantable)))
      FROM discovery_schema AS schema) AS "schemaAclExact",
    (SELECT count(*) = 6 AND pg_catalog.bool_and(function.prosecdef AND function.proowner = (SELECT oid FROM definer)
      AND COALESCE(function.proconfig = ARRAY['search_path=pg_catalog']::text[], false)
      AND pg_catalog.strpos(pg_catalog.upper(function.prosrc), 'EXECUTE') = 0)
      FROM discovery_functions AS function) AS "functionShapeExact",
    NOT EXISTS (SELECT 1 FROM discovery_functions AS function
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(function.proacl, pg_catalog.acldefault('f', function.proowner))) AS acl
      WHERE acl.grantee = 0 OR acl.grantee NOT IN (function.proowner, (SELECT oid FROM scanner))
        OR acl.privilege_type <> 'EXECUTE' OR (acl.grantee = (SELECT oid FROM scanner) AND acl.is_grantable)
        OR (acl.grantee = (SELECT oid FROM scanner) AND function.proname = 'assign_wait_discovery_sequence')
        OR acl.grantee = (SELECT oid FROM candidate)) AS "functionAclExact",
    has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.claim_page(integer)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.renew_page(uuid)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.ack_page(uuid)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.complete_candidate(uuid,text,bigint,text,text,text,text,text,integer)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.defer_candidate(uuid,text,bigint,text,text,text,text,text,integer,text)'::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.assign_wait_discovery_sequence()'::regprocedure, 'EXECUTE') AS "scannerCanExecute",
    (SELECT count(*) = 4 AND pg_catalog.bool_and(relation.relowner = (SELECT oid FROM definer)
        AND relation.relrowsecurity AND relation.relforcerowsecurity)
      FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue', 'wait_sequences') AND relation.relkind = 'r')
      AND (SELECT count(*) = 4 FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
        WHERE relation.relkind = 'r') AS "privateTablesExact",
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) AS acl
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue') AND acl.grantee <> relation.relowner)
      AND (SELECT has_table_privilege((SELECT oid FROM candidate), relation.oid, 'SELECT')
        AND NOT has_table_privilege((SELECT oid FROM candidate), relation.oid, 'INSERT')
        AND NOT has_table_privilege((SELECT oid FROM candidate), relation.oid, 'UPDATE')
        AND NOT has_table_privilege((SELECT oid FROM candidate), relation.oid, 'DELETE')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) AS acl
          WHERE acl.grantee NOT IN (relation.relowner, (SELECT oid FROM candidate))
            OR (acl.grantee = (SELECT oid FROM candidate) AND (acl.privilege_type <> 'SELECT' OR acl.is_grantable)))
        FROM pg_catalog.pg_class AS relation WHERE relation.oid = 'root_wait_discovery.wait_sequences'::regclass) AS "privateAclExact",
    (SELECT count(*) = 5 AND pg_catalog.bool_and(policy.polpermissive AND
        ((relation.relname <> 'wait_sequences' AND policy.polcmd = '*'
          AND policy.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
          AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true'
          AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true')
        OR (relation.relname = 'wait_sequences' AND policy.polname = 'root_wait_discovery_wait_sequence_owner_only'
          AND policy.polcmd = '*' AND policy.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
          AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true'
          AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true')
        OR (relation.relname = 'wait_sequences' AND policy.polname = 'root_wait_discovery_wait_sequence_candidate_read'
          AND policy.polcmd = 'r' AND policy.polroles = ARRAY[(SELECT oid FROM candidate)]::oid[]
          AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), '[[:space:]]', '', 'g')
            = '(user_id=NULLIF(current_setting(''app.user_id''::text,true),''''::text))'
          AND policy.polwithcheck IS NULL)))
      FROM pg_catalog.pg_policy AS policy JOIN discovery_schema AS schema ON schema.oid = (SELECT oid FROM discovery_schema)
      JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid AND relation.relnamespace = schema.oid
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue', 'wait_sequences')) AS "privatePoliciesExact",
    (SELECT relation.relkind = 'r'
      AND relation.relowner NOT IN ((SELECT oid FROM definer), (SELECT oid FROM scanner), (SELECT oid FROM candidate))
      AND relation.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits AS inheritance
        WHERE inheritance.inhrelid = relation.oid OR inheritance.inhparent = relation.oid)
      FROM wait_relation AS relation) AS "waitRlsAndOwnerExact",
    (has_schema_privilege((SELECT oid FROM definer), 'public', 'USAGE')
      AND NOT has_schema_privilege((SELECT oid FROM definer), 'public', 'CREATE')) AS "definerPublicSchemaExact",
    (SELECT count(*) = 2 AND pg_catalog.bool_and(policy.polpermissive AND
        ((policy.polname = 'agent_root_budget_wait_discovery_select' AND policy.polcmd = 'r'
          AND policy.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
          AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true' AND policy.polwithcheck IS NULL)
        OR (policy.polname = 'agent_root_budget_waits_user_isolation' AND policy.polcmd = '*'
          AND policy.polroles = ARRAY[0::oid]
          AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), '[[:space:]]', '', 'g') =
            '("userId"=NULLIF(current_setting(''app.user_id''::text,true),''''::text))'
          AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid), '[[:space:]]', '', 'g') =
            '("userId"=NULLIF(current_setting(''app.user_id''::text,true),''''::text))')))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS extra
        WHERE extra.polrelid = (SELECT oid FROM wait_relation)
          AND NOT ((extra.polname = 'agent_root_budget_wait_discovery_select' AND extra.polcmd = 'r'
            AND extra.polpermissive AND extra.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
            AND pg_catalog.pg_get_expr(extra.polqual, extra.polrelid) = 'true' AND extra.polwithcheck IS NULL)
          OR (extra.polname = 'agent_root_budget_waits_user_isolation' AND extra.polcmd = '*'
            AND extra.polpermissive AND extra.polroles = ARRAY[0::oid]
            AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(extra.polqual, extra.polrelid), '[[:space:]]', '', 'g') =
              '("userId"=NULLIF(current_setting(''app.user_id''::text,true),''''::text))'
            AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(extra.polwithcheck, extra.polrelid), '[[:space:]]', '', 'g') =
              '("userId"=NULLIF(current_setting(''app.user_id''::text,true),''''::text))')))
      FROM pg_catalog.pg_policy AS policy JOIN wait_relation AS relation ON relation.oid = policy.polrelid) AS "waitPolicyExact",
    (SELECT relation.relowner = (SELECT oid FROM definer) AND relation.relkind = 'S'
      AND (SELECT count(*) = 1 FROM pg_catalog.pg_class AS only_sequence
        JOIN discovery_schema AS schema ON schema.oid = only_sequence.relnamespace WHERE only_sequence.relkind = 'S')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(relation.relacl, pg_catalog.acldefault('S', relation.relowner))) AS acl
        WHERE acl.grantee <> relation.relowner)
      AND NOT has_sequence_privilege((SELECT oid FROM scanner), relation.oid, 'USAGE')
      AND NOT has_sequence_privilege((SELECT oid FROM scanner), relation.oid, 'SELECT')
      AND NOT has_sequence_privilege((SELECT oid FROM scanner), relation.oid, 'UPDATE')
      AND NOT has_sequence_privilege((SELECT oid FROM candidate), relation.oid, 'USAGE')
      AND NOT has_sequence_privilege((SELECT oid FROM candidate), relation.oid, 'SELECT')
      AND NOT has_sequence_privilege((SELECT oid FROM candidate), relation.oid, 'UPDATE')
      AND sequence.seqtypid = 'pg_catalog.int8'::regtype AND sequence.seqstart = 1 AND sequence.seqincrement = 1
      AND sequence.seqmin = 1 AND sequence.seqmax = 9223372036854775807 AND sequence.seqcache = 1 AND NOT sequence.seqcycle
      FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON relation.relnamespace = schema.oid
      JOIN pg_catalog.pg_sequence AS sequence ON sequence.seqrelid = relation.oid
      WHERE relation.relname = 'wait_discovery_sequence') AS "waitSequenceExact",
    (SELECT count(*) = 1 AND pg_catalog.bool_and(trigger.tgname = 'root_wait_discovery_wait_sequence'
      AND trigger.tgfoid = 'root_wait_discovery.assign_wait_discovery_sequence()'::regprocedure
      AND trigger.tgtype = 13 AND trigger.tgenabled = 'O')
      FROM pg_catalog.pg_trigger AS trigger JOIN wait_relation AS relation ON relation.oid = trigger.tgrelid
      WHERE NOT trigger.tgisinternal) AS "waitTriggerExact",
    NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND (SELECT count(*) = 10 AND pg_catalog.bool_and(attribute_info.attname = ANY(ARRAY['id', 'userId', 'sessionId', 'turnId', 'rootTaskId',
        'stepId', 'status', 'suspendedAt', 'consumedAt', 'protocolVersion']::name[]))
        FROM pg_catalog.pg_attribute AS attribute_info WHERE attribute_info.attrelid = 'public.agent_root_budget_waits'::regclass
          AND attribute_info.attnum > 0 AND NOT attribute_info.attisdropped
          AND has_column_privilege((SELECT oid FROM definer), attribute_info.attrelid, attribute_info.attname, 'SELECT'))
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'UPDATE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'INSERT')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'DELETE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'TRUNCATE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'REFERENCES')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'TRIGGER')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'UPDATE')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'INSERT')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'REFERENCES') AS "definerWaitAclExact",
    (SELECT has_table_privilege((SELECT oid FROM candidate), relation.oid, 'SELECT')
      AND has_table_privilege((SELECT oid FROM candidate), relation.oid, 'INSERT')
      AND NOT (has_table_privilege((SELECT oid FROM candidate), relation.oid, 'UPDATE')
        OR has_table_privilege((SELECT oid FROM candidate), relation.oid, 'DELETE')
        OR has_table_privilege((SELECT oid FROM candidate), relation.oid, 'TRUNCATE')
        OR has_table_privilege((SELECT oid FROM candidate), relation.oid, 'REFERENCES')
        OR has_table_privilege((SELECT oid FROM candidate), relation.oid, 'TRIGGER'))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) AS acl
        WHERE acl.grantee NOT IN (relation.relowner, (SELECT oid FROM candidate))
          OR (acl.grantee = (SELECT oid FROM candidate) AND (acl.privilege_type NOT IN ('SELECT', 'INSERT') OR acl.is_grantable)))
      AND (SELECT count(*) = 8 AND pg_catalog.bool_and(attribute_info.attname = ANY(ARRAY['matchedTaskIds', 'status', 'errorCode', 'result',
        'updatedAt', 'resolvedAt', 'suspendedAt', 'consumedAt']::name[]))
        FROM pg_catalog.pg_attribute AS attribute_info WHERE attribute_info.attrelid = relation.oid
          AND attribute_info.attnum > 0 AND NOT attribute_info.attisdropped
          AND has_column_privilege((SELECT oid FROM candidate), attribute_info.attrelid, attribute_info.attname, 'UPDATE'))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute_info
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute_info.attacl) AS acl
        WHERE attribute_info.attrelid = relation.oid AND (acl.grantee NOT IN (relation.relowner, (SELECT oid FROM definer), (SELECT oid FROM candidate))
          OR (acl.grantee = (SELECT oid FROM definer) AND (acl.privilege_type <> 'SELECT' OR acl.is_grantable))
          OR (acl.grantee = (SELECT oid FROM candidate) AND (acl.privilege_type <> 'UPDATE' OR acl.is_grantable))))
      FROM wait_relation AS relation) AS "candidateWaitAclExact",
    NOT has_table_privilege((SELECT oid FROM scanner), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND NOT has_any_column_privilege((SELECT oid FROM scanner), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND NOT has_database_privilege((SELECT oid FROM scanner), current_database(), 'CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace AS schema
        WHERE schema.nspname NOT IN ('pg_catalog', 'information_schema') AND schema.nspname NOT LIKE 'pg_toast%'
          AND has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'CREATE'))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(db.datacl, pg_catalog.acldefault('d', db.datdba))) AS acl
        WHERE acl.grantee = (SELECT oid FROM scanner))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS sequence
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = sequence.relnamespace
        WHERE sequence.relkind = 'S' AND schema.nspname NOT IN ('pg_catalog', 'information_schema')
          AND (has_sequence_privilege((SELECT oid FROM scanner), sequence.oid, 'USAGE')
            OR has_sequence_privilege((SELECT oid FROM scanner), sequence.oid, 'SELECT')
            OR has_sequence_privilege((SELECT oid FROM scanner), sequence.oid, 'UPDATE')))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = relation.relnamespace
        WHERE schema.nspname NOT IN ('pg_catalog', 'information_schema') AND schema.nspname NOT LIKE 'pg_toast%'
          AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (has_table_privilege((SELECT oid FROM scanner), relation.oid, 'SELECT')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'INSERT')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'UPDATE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'DELETE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'TRUNCATE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'REFERENCES')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'TRIGGER')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'SELECT')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'INSERT')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'UPDATE')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'REFERENCES')))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS function
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = function.pronamespace
        WHERE schema.nspname NOT IN ('pg_catalog', 'information_schema') AND function.prosecdef
          AND has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'USAGE')
          AND has_function_privilege((SELECT oid FROM scanner), function.oid, 'EXECUTE')
          AND function.oid NOT IN (SELECT oid FROM discovery_functions)) AS "scannerHasNoTableAccess"
  FROM pg_catalog.pg_database AS db WHERE db.datname = current_database()`
