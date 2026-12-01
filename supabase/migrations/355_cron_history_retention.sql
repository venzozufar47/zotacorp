-- pg_cron never prunes cron.job_run_details; the every-minute job alone adds
-- ~1,440 rows a day. Keep 7 days, which is enough to debug a failing job.
delete from cron.job_run_details where start_time < now() - interval '7 days';

-- 20:15 UTC = 03:15 WIB, outside business hours.
select cron.schedule(
  'purge-cron-history',
  '15 20 * * *',
  $$delete from cron.job_run_details where start_time < now() - interval '7 days'$$
);
