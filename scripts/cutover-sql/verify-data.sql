SELECT 'tenants=' || (SELECT count(*) FROM tenants)
    || ' crm_leads=' || (SELECT count(*) FROM crm_leads)
    || ' daily_metrics=' || (SELECT count(*) FROM daily_metrics)
    || ' fx_rate=' || (SELECT count(*) FROM fx_rate)
    || ' migrations=' || (SELECT count(*) FROM schema_migrations);
