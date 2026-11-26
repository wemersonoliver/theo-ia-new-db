UPDATE public.whatsapp_instances
  SET provider = 'waha',
      status = CASE WHEN status = 'connected' THEN status ELSE 'disconnected' END,
      updated_at = now()
  WHERE provider = 'evolution';
UPDATE public.account_wa_provider SET provider = 'waha' WHERE provider = 'evolution';
UPDATE public.system_wa_provider SET default_provider = 'waha';
UPDATE public.system_whatsapp_instance SET provider = 'waha' WHERE provider = 'evolution';
UPDATE public.system_api_health
  SET status = 'ok', consecutive_failures = 0, incident_started_at = NULL,
      last_alert_sent_at = NULL, recovery_alert_sent = true
  WHERE api_name = 'evolution_api';