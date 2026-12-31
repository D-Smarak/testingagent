/**
 * The lists the dashboard and the command line start from. Limits are per project: with one limit for all projects, a
 * busy project pushed the open findings of a quiet one out of its list and out of its count.
 */
const OPEN_PER_PROJECT = 1000, CLOSED_PER_PROJECT = 100, NEWEST_JOBS = 100, JOBS_PER_PROJECT = 30;

export const recentIncidentsSql = `SELECT i.* FROM incidents i JOIN (
    SELECT id, status IN ('resolved','dismissed') AS closed,
      row_number() OVER (PARTITION BY project_id, status IN ('resolved','dismissed') ORDER BY updated_at DESC) AS place FROM incidents) r ON r.id=i.id
  WHERE r.place <= CASE WHEN r.closed THEN ${CLOSED_PER_PROJECT} ELSE ${OPEN_PER_PROJECT} END ORDER BY i.updated_at DESC`;

/** The newest jobs of all, and in any case the newest ones of every project. */
export const recentJobsSql = `SELECT j.* FROM jobs j JOIN (
    SELECT id, row_number() OVER (ORDER BY created_at DESC) AS place, row_number() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS project_place FROM jobs) r ON r.id=j.id
  WHERE r.place <= ${NEWEST_JOBS} OR r.project_place <= ${JOBS_PER_PROJECT} ORDER BY j.created_at DESC`;
