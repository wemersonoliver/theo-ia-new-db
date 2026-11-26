UPDATE public.appointments SET status='confirmed', confirmed_by_client=true,
  tags = CASE WHEN 'confirmado' = ANY(coalesce(tags,'{}')) THEN tags ELSE array_append(coalesce(tags,'{}'),'confirmado') END,
  updated_at=now()
WHERE id='a9be95cf-9a3e-45c8-b8ab-80ed6b79e90d';
UPDATE public.appointments SET status='scheduled', confirmed_by_client=false,
  tags = array_remove(coalesce(tags,'{}'),'confirmado'), updated_at=now()
WHERE id='bc087b29-1854-452f-bdd0-66419d4bd5aa';