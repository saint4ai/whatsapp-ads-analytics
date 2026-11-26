SELECT 'Instance: ' || name || ' → ' || "connectionStatus"::text FROM "Instance"
UNION ALL
SELECT 'Session creds md5: ' || md5(creds) FROM "Session"
UNION ALL
SELECT 'Message: ' || count(*)::text FROM "Message";
