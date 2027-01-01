-- Corrections of stored data, nothing is deleted.

-- Every refusal of our requests was stored as an outage of the site. Since this release only an error of the site itself
-- or its silence can be one, and only the second in a row (services/turkey-ping.service.ts). No check was 'unknown'
-- before, so the old reading can be had back: unknown and older than the release was 'down'.
UPDATE turkey_checks SET status = 'unknown'
WHERE status = 'down' AND (status_code BETWEEN 400 AND 499 OR status_code = 503 OR status_code >= 520);

UPDATE turkey_checks SET status = 'unknown'
WHERE status = 'down' AND site_id NOT IN (SELECT site_id FROM turkey_checks WHERE status = 'up');

UPDATE turkey_checks SET status = 'unknown'
WHERE id IN (
  SELECT id
  FROM (SELECT id, status, LAG(status) OVER (PARTITION BY site_id ORDER BY checked_at) AS before FROM turkey_checks)
  WHERE status = 'down' AND before IS NOT 'down'
);

-- The weekly outage articles were written from those numbers and name institutions
UPDATE blog_posts SET status = 'draft' WHERE category = 'kesinti' AND status = 'published';

-- Sites are looked at every five minutes; a shorter interval was accepted and never kept
UPDATE monitors SET check_interval_seconds = 300 WHERE check_interval_seconds < 300;
