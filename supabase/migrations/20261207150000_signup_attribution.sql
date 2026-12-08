-- Origem do cadastro: UTM e identificador de clique de quem abre um teste.
-- Serve para o módulo de vendas saber de qual anúncio veio cada conta.
-- Tabela e função novas. Nada do fluxo que já existe lê ou escreve aqui.

CREATE TABLE IF NOT EXISTS public.signup_attribution (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  fbclid text,
  fbc text,
  fbp text,
  landing_path text,
  referrer text,
  clicked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signup_attribution_account
  ON public.signup_attribution (account_id);
CREATE INDEX IF NOT EXISTS idx_signup_attribution_created
  ON public.signup_attribution (created_at);

ALTER TABLE public.signup_attribution ENABLE ROW LEVEL SECURITY;

-- Leitura só para admin da plataforma. Sem política de escrita: quem grava é a
-- função abaixo (SECURITY DEFINER) ou a service role.
DROP POLICY IF EXISTS "Super admins read signup attribution" ON public.signup_attribution;
CREATE POLICY "Super admins read signup attribution"
  ON public.signup_attribution
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'super_admin'::public.app_role));

-- Grava a origem do usuário logado, uma vez só e apenas para conta recém-criada.
-- Login de usuário antigo vindo de um anúncio não ganha origem.
CREATE OR REPLACE FUNCTION public.record_signup_attribution(p_data jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_created_at timestamptz;
  v_account_id uuid;
  v_clicked_at timestamptz;
  v_rows integer;
BEGIN
  IF v_user_id IS NULL OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RETURN false;
  END IF;

  SELECT created_at INTO v_created_at FROM auth.users WHERE id = v_user_id;
  IF v_created_at IS NULL OR v_created_at < now() - interval '1 hour' THEN
    RETURN false;
  END IF;

  SELECT id INTO v_account_id
  FROM public.accounts
  WHERE owner_user_id = v_user_id
  LIMIT 1;

  BEGIN
    v_clicked_at := (p_data->>'clicked_at')::timestamptz;
  EXCEPTION WHEN others THEN
    v_clicked_at := NULL;
  END;

  INSERT INTO public.signup_attribution (
    user_id, account_id,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term,
    fbclid, fbc, fbp,
    landing_path, referrer, clicked_at
  )
  VALUES (
    v_user_id, v_account_id,
    NULLIF(left(p_data->>'utm_source', 200), ''),
    NULLIF(left(p_data->>'utm_medium', 200), ''),
    NULLIF(left(p_data->>'utm_campaign', 200), ''),
    NULLIF(left(p_data->>'utm_content', 200), ''),
    NULLIF(left(p_data->>'utm_term', 200), ''),
    NULLIF(left(p_data->>'fbclid', 500), ''),
    NULLIF(left(p_data->>'fbc', 500), ''),
    NULLIF(left(p_data->>'fbp', 200), ''),
    NULLIF(left(p_data->>'landing_path', 300), ''),
    NULLIF(left(p_data->>'referrer', 500), ''),
    v_clicked_at
  )
  ON CONFLICT (user_id) DO NOTHING;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_signup_attribution(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_signup_attribution(jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.record_signup_attribution(jsonb) TO authenticated;
