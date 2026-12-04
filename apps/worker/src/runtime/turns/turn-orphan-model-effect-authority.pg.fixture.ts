import type pg from "pg"

type Client = Pick<pg.PoolClient, "query">
type Names = Readonly<{ schema: string; ownerRole: string; workerRole: string; webRole: string; table: string;
  live: string; origin: string; events: string; start: string; output: string; step: string; register: string; effect: string; reclaim: string; cleanupProof: string }>
export type OrphanEffectAuthorityFixture = Names & Readonly<{ dispose(client: Client): Promise<void> }>

/** Test-only SQL identifiers; no caller input is interpolated until checked. */
export function orphanEffectAuthorityNames(suffix: string): Names {
  if (!/^[a-z0-9]{1,24}$/.test(suffix)) throw new Error("effect_fixture_suffix_invalid")
  const q = (name: string) => `"${name}"`, schema = q(`oef_${suffix}`)
  return Object.freeze({ schema, ownerRole: q(`oef_o_${suffix}`), workerRole: q(`oef_w_${suffix}`), webRole: q(`oef_a_${suffix}`),
    table: `${schema}."proof"`, live: `${schema}."live"`, origin: `${schema}."origin"`, events: `${schema}."events"`,
    start: `${schema}."start"`, output: `${schema}."output"`, step: `${schema}."step"`,
    register: `${schema}."register"`, effect: `${schema}."effect"`, reclaim: `${schema}."reclaim"`, cleanupProof: `${schema}."cleanup_proof"` })
}

/** Creates only disposable synthetic objects; callers must apply the integration-service guards first. */
export async function createOrphanEffectAuthorityFixture(client: Client, suffix: string, fixtureToken: string): Promise<OrphanEffectAuthorityFixture> {
  const n = orphanEffectAuthorityNames(suffix)
  if (!/^[a-f0-9]{64}$/.test(fixtureToken)) throw new Error("effect_fixture_token_invalid")
  const f = (name: string) => `${n.schema}."${name}"`
  const path = `pg_catalog, ${n.schema}`
  // Synthetic IDs are bounded printable ASCII, so both trim and control rules are closed independently of locale.
  const validId = (value: string) => `COALESCE((${value} COLLATE "C") ~ '^[!-~]([ -~]{0,254}[!-~])?$', false)`
  const originIds = ["start_id", "user_id", "session_id", "turn_id", "root_id", "step_id", "lease_owner"].map(validId).join(" AND ")
  const tuple = `(start_id text PRIMARY KEY, user_id text NOT NULL, session_id text NOT NULL, turn_id text NOT NULL,
      root_id text NOT NULL, step_id text NOT NULL UNIQUE, root_attempt integer NOT NULL CHECK(root_attempt=1),
      lease_owner text NOT NULL, lease_version integer NOT NULL CHECK(lease_version>0), lease_started_at timestamptz NOT NULL,
      CHECK (${originIds}), CHECK (isfinite(lease_started_at)))`
  await client.query("BEGIN")
  try {
  await client.query(`CREATE ROLE ${n.ownerRole} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${n.workerRole} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${n.webRole} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
    CREATE SCHEMA ${n.schema} AUTHORIZATION ${n.ownerRole}`)
  await client.query(`CREATE TABLE ${f("token")} (secret text NOT NULL);
    CREATE TABLE ${n.live} (user_id text NOT NULL, session_id text NOT NULL, turn_id text NOT NULL, root_id text NOT NULL,
      step_id text PRIMARY KEY, root_attempt integer NOT NULL CHECK(root_attempt=1), lease_owner text NOT NULL, lease_version integer NOT NULL,
      lease_started_at timestamptz NOT NULL, lease_expires_at timestamptz NOT NULL,
      claim_owner text, claim_version integer, stop_requested boolean NOT NULL DEFAULT false);
    CREATE TABLE ${n.origin} ${tuple.slice(0, -1)}, proof_token text NOT NULL UNIQUE CHECK(proof_token ~ '^[0-9a-f]{64}$'));
    CREATE TABLE ${n.events} ${tuple};
    CREATE TABLE ${n.start} ${tuple};
    CREATE TABLE ${n.table} (user_id text NOT NULL, step_id text PRIMARY KEY, start_id text NOT NULL UNIQUE,
      root_attempt integer NOT NULL CHECK(root_attempt=1), lease_owner text NOT NULL, lease_version integer NOT NULL CHECK(lease_version>0), lease_started_at timestamptz NOT NULL,
      state text NOT NULL CHECK (state IN ('eligible','effect_seen','reclaimed')));
    CREATE TABLE ${n.output} (user_id text NOT NULL, step_id text NOT NULL, start_id text NOT NULL,
      lease_owner text NOT NULL, lease_version integer NOT NULL, lease_started_at timestamptz NOT NULL, body text NOT NULL);
    CREATE TABLE ${n.step} (user_id text NOT NULL, step_id text PRIMARY KEY, start_id text NOT NULL,
      lease_owner text NOT NULL, lease_version integer NOT NULL, lease_started_at timestamptz NOT NULL, body text NOT NULL)`)
  await client.query(`INSERT INTO ${f("token")} (secret) VALUES ($1)`, [fixtureToken])
  await client.query(`CREATE FUNCTION ${f("token_ok")}(text) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = ${path}
    AS $body$ SELECT $1 IS NOT NULL AND EXISTS (SELECT 1 FROM ${f("token")} WHERE secret = $1) $body$;
    CREATE FUNCTION ${n.register}(text,text,text,text,text,text,text,text,integer,timestamptz,timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path} AS $body$
    DECLARE source ${n.live}%ROWTYPE;
    BEGIN
      IF $1 IS NULL OR $1 !~ '^[0-9a-f]{64}$' OR NOT (${[2, 3, 4, 5, 6, 7, 8].map(i => validId(`$${i}`)).join(" AND ")})
         OR $9 IS NULL OR $9 < 1 OR $9 > 2147483645 OR $10 IS NULL OR $11 IS NULL OR NOT isfinite($10) OR NOT isfinite($11)
         OR $10 >= $11 THEN RAISE EXCEPTION 'effect_fixture_registration_denied'; END IF;
      SELECT * INTO source FROM ${n.live} WHERE step_id=$6 FOR UPDATE;
      IF NOT FOUND OR source.user_id<>$2 OR source.session_id<>$3 OR source.turn_id<>$4 OR source.root_id<>$5
         OR source.root_attempt<>1 OR source.stop_requested OR source.lease_owner<>$8 OR source.lease_version<>$9 OR source.lease_started_at<>$10 OR source.lease_expires_at<>$11
         OR source.lease_started_at>clock_timestamp() OR source.lease_expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'effect_fixture_registration_denied'; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${n.origin} AS origin WHERE origin.start_id=$7 AND origin.user_id=$2
        AND origin.session_id=$3 AND origin.turn_id=$4 AND origin.root_id=$5 AND origin.step_id=$6
        AND origin.root_attempt=1 AND origin.lease_owner=$8 AND origin.lease_version=$9 AND origin.lease_started_at=$10
        AND origin.proof_token=$1 FOR SHARE)
        THEN RAISE EXCEPTION 'effect_fixture_registration_denied'; END IF;
      INSERT INTO ${n.events} VALUES ($7,$2,$3,$4,$5,$6,1,$8,$9,$10);
      INSERT INTO ${n.start} VALUES ($7,$2,$3,$4,$5,$6,1,$8,$9,$10);
      INSERT INTO ${n.table} VALUES ($2,$6,$7,1,$8,$9,$10,'eligible');
      RETURN true;
    EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'effect_fixture_registration_denied'; END $body$`)
  await client.query(`CREATE FUNCTION ${f("mark_impl")}(text,text,text,text,integer,timestamptz,boolean,text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path} AS $body$
    DECLARE l ${n.live}%ROWTYPE; p ${n.table}%ROWTYPE; s ${n.start}%ROWTYPE;
    BEGIN
      SELECT * INTO l FROM ${n.live} WHERE step_id=$2 FOR UPDATE;
      IF NOT FOUND OR l.user_id IS DISTINCT FROM $1 OR l.root_attempt<>1 OR l.lease_owner IS DISTINCT FROM $4
        OR l.lease_version IS DISTINCT FROM $5 OR l.lease_started_at IS DISTINCT FROM $6 OR l.stop_requested THEN RETURN false; END IF;
      SELECT * INTO p FROM ${n.table} WHERE step_id=$2 FOR UPDATE;
      IF NOT FOUND OR p.user_id IS DISTINCT FROM $1 OR p.start_id IS DISTINCT FROM $3 OR p.root_attempt<>1
         OR p.lease_owner IS DISTINCT FROM $4 OR p.lease_version IS DISTINCT FROM $5 OR p.lease_started_at IS DISTINCT FROM $6
         OR l.lease_expires_at<=clock_timestamp() THEN RETURN false; END IF;
      SELECT * INTO s FROM ${n.start} WHERE start_id=p.start_id FOR SHARE;
      IF NOT FOUND OR s.user_id<>l.user_id OR s.session_id<>l.session_id OR s.turn_id<>l.turn_id OR s.root_id<>l.root_id
         OR s.step_id<>l.step_id OR s.root_attempt<>l.root_attempt OR s.lease_owner<>l.lease_owner
         OR s.lease_version<>l.lease_version OR s.lease_started_at<>l.lease_started_at THEN RETURN false; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${n.events} AS event WHERE
        (event.start_id,event.user_id,event.session_id,event.turn_id,event.root_id,event.step_id,event.root_attempt,event.lease_owner,event.lease_version,event.lease_started_at)
        = (s.start_id,s.user_id,s.session_id,s.turn_id,s.root_id,s.step_id,s.root_attempt,s.lease_owner,s.lease_version,s.lease_started_at) FOR SHARE) THEN RETURN false; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${n.origin} AS origin WHERE origin.start_id=s.start_id AND origin.user_id=s.user_id
        AND origin.session_id=s.session_id AND origin.turn_id=s.turn_id AND origin.root_id=s.root_id AND origin.step_id=s.step_id
        AND origin.root_attempt=s.root_attempt AND origin.lease_owner=s.lease_owner AND origin.lease_version=s.lease_version
        AND origin.lease_started_at=s.lease_started_at AND ($8 IS NULL OR origin.proof_token=$8) FOR SHARE) THEN RETURN false; END IF;
      IF p.state='effect_seen' AND $7 THEN RETURN true; END IF;
      IF p.state<>'eligible' THEN RETURN false; END IF;
      UPDATE ${n.table} SET state='effect_seen' WHERE step_id=$2 AND state='eligible'; RETURN FOUND;
    END $body$;
    CREATE FUNCTION ${n.effect}(text,text,text,text,text,integer,timestamptz) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path}
    AS $body$ BEGIN IF $1 IS NULL OR $1 !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
      RETURN ${f("mark_impl")}($2,$3,$4,$5,$6,$7,false,$1); END $body$;
    CREATE FUNCTION ${n.reclaim}(text,text,text,text,text,integer,timestamptz) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path}
    AS $body$ DECLARE l ${n.live}%ROWTYPE; p ${n.table}%ROWTYPE; s ${n.start}%ROWTYPE; BEGIN
      IF $1 IS NULL OR $1 !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
      SELECT * INTO l FROM ${n.live} WHERE step_id=$3 FOR UPDATE;
      IF NOT FOUND OR l.user_id IS DISTINCT FROM $2 OR l.root_attempt<>1 OR l.lease_owner IS DISTINCT FROM $5 OR l.lease_version IS DISTINCT FROM $6
        OR l.lease_started_at IS DISTINCT FROM $7 OR l.stop_requested OR l.lease_expires_at>clock_timestamp()
        OR l.claim_owner IS NULL OR l.claim_owner='' OR l.claim_version IS DISTINCT FROM $6+2 THEN RETURN false; END IF;
      SELECT * INTO p FROM ${n.table} WHERE step_id=$3 FOR UPDATE;
      IF NOT FOUND OR p.user_id IS DISTINCT FROM $2 OR p.start_id IS DISTINCT FROM $4 OR p.root_attempt<>1
        OR p.lease_owner IS DISTINCT FROM $5 OR p.lease_version IS DISTINCT FROM $6 OR p.lease_started_at IS DISTINCT FROM $7 OR p.state<>'eligible' THEN RETURN false; END IF;
      SELECT * INTO s FROM ${n.start} WHERE start_id=p.start_id FOR SHARE;
      IF NOT FOUND OR s.user_id<>l.user_id OR s.session_id<>l.session_id OR s.turn_id<>l.turn_id OR s.root_id<>l.root_id
         OR s.step_id<>l.step_id OR s.root_attempt<>l.root_attempt OR s.lease_owner<>l.lease_owner
         OR s.lease_version<>l.lease_version OR s.lease_started_at<>l.lease_started_at THEN RETURN false; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${n.events} AS event WHERE
        (event.start_id,event.user_id,event.session_id,event.turn_id,event.root_id,event.step_id,event.root_attempt,event.lease_owner,event.lease_version,event.lease_started_at)
        = (s.start_id,s.user_id,s.session_id,s.turn_id,s.root_id,s.step_id,s.root_attempt,s.lease_owner,s.lease_version,s.lease_started_at) FOR SHARE) THEN RETURN false; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${n.origin} AS origin WHERE origin.start_id=s.start_id AND origin.user_id=s.user_id
        AND origin.session_id=s.session_id AND origin.turn_id=s.turn_id AND origin.root_id=s.root_id AND origin.step_id=s.step_id
        AND origin.root_attempt=s.root_attempt AND origin.lease_owner=s.lease_owner AND origin.lease_version=s.lease_version
        AND origin.lease_started_at=s.lease_started_at AND origin.proof_token=$1 FOR SHARE) THEN RETURN false; END IF;
      UPDATE ${n.table} SET state='reclaimed' WHERE step_id=$3 AND state='eligible'; RETURN FOUND;
    END $body$;
    CREATE FUNCTION ${n.cleanupProof}(text,text,text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path}
    AS $body$ BEGIN IF NOT ${f("token_ok")}($1) THEN RETURN false; END IF;
      DELETE FROM ${n.table} WHERE user_id=$2 AND step_id=$3; RETURN FOUND; END $body$`)
  await client.query(`CREATE FUNCTION ${f("guard_write")}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${path}
    AS $body$ DECLARE r record; BEGIN
      IF TG_OP='DELETE' THEN r:=OLD; ELSE r:=NEW; END IF;
      IF TG_OP='UPDATE' AND (OLD.user_id,OLD.step_id,OLD.start_id,OLD.lease_owner,OLD.lease_version,OLD.lease_started_at)
        IS DISTINCT FROM (NEW.user_id,NEW.step_id,NEW.start_id,NEW.lease_owner,NEW.lease_version,NEW.lease_started_at) THEN
        RAISE EXCEPTION 'effect_fixture_write_denied'; END IF;
      IF TG_TABLE_NAME='step' AND TG_OP='INSERT' AND NOT EXISTS (SELECT 1 FROM ${n.start} WHERE step_id=r.step_id) THEN RETURN NEW; END IF;
      IF NOT ${f("mark_impl")}(r.user_id,r.step_id,r.start_id,r.lease_owner,r.lease_version,r.lease_started_at,true,NULL) THEN
        RAISE EXCEPTION 'effect_fixture_write_denied'; END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END $body$;
    CREATE TRIGGER guard_output BEFORE INSERT OR UPDATE OR DELETE ON ${n.output} FOR EACH ROW EXECUTE FUNCTION ${f("guard_write")}();
    CREATE TRIGGER guard_step BEFORE INSERT OR UPDATE OR DELETE ON ${n.step} FOR EACH ROW EXECUTE FUNCTION ${f("guard_write")}()`)
  const signatures = [`${f("token_ok")}(text)`, `${n.register}(text,text,text,text,text,text,text,text,integer,timestamptz,timestamptz)`,
    `${f("mark_impl")}(text,text,text,text,integer,timestamptz,boolean,text)`, `${n.effect}(text,text,text,text,text,integer,timestamptz)`,
    `${n.reclaim}(text,text,text,text,text,integer,timestamptz)`, `${n.cleanupProof}(text,text,text)`, `${f("guard_write")}()`]
  for (const table of [f("token"), n.live, n.origin, n.events, n.start, n.table, n.output, n.step]) await client.query(`ALTER TABLE ${table} OWNER TO ${n.ownerRole}`)
  for (const signature of signatures) await client.query(`ALTER FUNCTION ${signature} OWNER TO ${n.ownerRole}`)
  await client.query(`ALTER TABLE ${n.output} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${n.step} ENABLE ROW LEVEL SECURITY;
    CREATE POLICY tenant_output ON ${n.output} USING (user_id = NULLIF(current_setting('app.user_id', true), ''))
      WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), ''));
    CREATE POLICY tenant_step ON ${n.step} USING (user_id = NULLIF(current_setting('app.user_id', true), ''))
      WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), ''));
    REVOKE ALL ON SCHEMA ${n.schema} FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA ${n.schema} FROM PUBLIC, ${n.workerRole}, ${n.webRole};
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${n.schema} FROM PUBLIC, ${n.workerRole}, ${n.webRole};
    GRANT USAGE ON SCHEMA ${n.schema} TO ${n.workerRole}, ${n.webRole};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ${n.output}, ${n.step} TO ${n.workerRole}, ${n.webRole};
    GRANT EXECUTE ON FUNCTION ${n.register}(text,text,text,text,text,text,text,text,integer,timestamptz,timestamptz),
      ${n.effect}(text,text,text,text,text,integer,timestamptz), ${n.reclaim}(text,text,text,text,text,integer,timestamptz) TO ${n.workerRole}`)
  const committed = await client.query("COMMIT")
  if (committed.command !== "COMMIT") throw new Error("effect_fixture_commit_unconfirmed")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  }
  return Object.freeze({ ...n, async dispose(adminClient: Client) {
    await adminClient.query(`DROP SCHEMA ${n.schema} CASCADE`)
    for (const role of [n.webRole, n.workerRole, n.ownerRole]) await adminClient.query(`DROP ROLE ${role}`)
  } })
}
