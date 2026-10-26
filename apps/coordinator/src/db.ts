import pg from 'pg';
import {config} from './config.ts';
export const db=new pg.Pool({connectionString:config.databaseUrl,max:8,connectionTimeoutMillis:5000});
export async function migrate(){await db.query(`
CREATE TABLE IF NOT EXISTS projects(id uuid PRIMARY KEY, name text UNIQUE NOT NULL, config jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workers(id uuid PRIMARY KEY, name text NOT NULL, token_hash text UNIQUE NOT NULL, capabilities jsonb NOT NULL DEFAULT '{}', last_seen timestamptz NOT NULL DEFAULT now(), revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS devices(id text PRIMARY KEY, worker_id uuid REFERENCES workers, info jsonb NOT NULL, last_seen timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS jobs(id uuid PRIMARY KEY, project_id uuid REFERENCES projects NOT NULL, engine text NOT NULL, input jsonb NOT NULL, device_id text, status text NOT NULL DEFAULT 'queued', worker_id uuid REFERENCES workers, fence uuid, lease_until timestamptz, attempts int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 2, result jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status,created_at);
CREATE TABLE IF NOT EXISTS job_events(id bigserial PRIMARY KEY, job_id uuid REFERENCES jobs NOT NULL, kind text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS resource_leases(name text PRIMARY KEY, job_id uuid REFERENCES jobs NOT NULL, fence uuid NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS artifacts(id uuid PRIMARY KEY, job_id uuid REFERENCES jobs NOT NULL, name text NOT NULL, mime text NOT NULL, sha256 text NOT NULL, size bigint NOT NULL, object_key text NOT NULL, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(job_id,name,sha256));
CREATE TABLE IF NOT EXISTS incidents(id uuid PRIMARY KEY, project_id uuid REFERENCES projects, job_id uuid REFERENCES jobs, fingerprint text NOT NULL UNIQUE, title text NOT NULL, status text NOT NULL DEFAULT 'detected', details jsonb NOT NULL DEFAULT '{}', resolution jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS repair_attempts(id uuid PRIMARY KEY, incident_id uuid REFERENCES incidents, job_id uuid REFERENCES jobs NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lessons(id uuid PRIMARY KEY, project_id uuid REFERENCES projects, incident_id uuid REFERENCES incidents, content text NOT NULL, verified boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS settings(key text PRIMARY KEY, value jsonb NOT NULL);
INSERT INTO settings(key,value) VALUES('budget','{"limitUsd":10,"maxParallel":2,"maxOutputTokens":4096,"requestTimeoutSeconds":120,"freeOnly":true}'),('models','{"triage":"liquid/lfm-2.5-2.6b:free","coding":"cohere/north-mini-code:free","vision":"nvidia/nemotron-3.5-super-vl:free","verification":"recursive/flint-v1.0:free","escalation":"nvidia/nemotron-3-ultra-550b-a55b:free"}') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS model_tokens(token_hash text PRIMARY KEY, job_id uuid REFERENCES jobs NOT NULL, expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS model_usage(id uuid PRIMARY KEY, job_id uuid REFERENCES jobs, model text NOT NULL, status text NOT NULL, reserved_usd numeric NOT NULL, actual_usd numeric, input_tokens int, output_tokens int, generation_id text, error text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS integration_runs(tool text PRIMARY KEY, status text NOT NULL, result jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS pairing_codes(code_hash text PRIMARY KEY, expires_at timestamptz NOT NULL);
`);}
export async function setting(key:string){return (await db.query('SELECT value FROM settings WHERE key=$1',[key])).rows[0]?.value;}
export async function reconcile(){
 const client=await db.connect();try{await client.query('BEGIN');
 const expired=await client.query("SELECT id FROM jobs WHERE status='running' AND lease_until<now() FOR UPDATE");
 for(const {id} of expired.rows){await client.query("UPDATE jobs SET status=CASE WHEN attempts<max_attempts THEN 'queued' ELSE 'interrupted' END,worker_id=NULL,fence=NULL,lease_until=NULL,updated_at=now() WHERE id=$1",[id]);await client.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'lease_expired','{}')",[id]);await client.query('DELETE FROM resource_leases WHERE job_id=$1',[id]);await client.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1',[id]);}
 await client.query("UPDATE incidents i SET status='resolved',resolution=j.result,updated_at=now() FROM jobs j WHERE i.job_id=j.id AND i.status='blocked' AND j.status='passed' AND i.details->'details'->>'evidencePending'='true'");
 await client.query('COMMIT');return expired.rowCount;
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}}
