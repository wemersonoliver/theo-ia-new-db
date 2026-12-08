import { supabase } from "@/integrations/supabase/client";
import { getImpersonationTarget } from "@/lib/impersonation";

// Origem do cadastro: guarda o último clique com UTM ou fbclid e grava no banco
// quando a conta nasce. É também daqui que sai o `StartTrial` do pixel, uma vez
// por conta nova. Nada aqui pode travar ou quebrar o cadastro, então toda falha
// é engolida em silêncio.

const STORAGE_KEY = "theo_attribution";
const SENT_KEY = "theo_attribution_sent";
const CLICK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// O banco aceita só conta com até 1 hora. Aqui a folga é maior por causa de
// relógio errado no aparelho; quem decide é o banco.
const NEW_USER_WINDOW_MS = 24 * 60 * 60 * 1000;

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

type UtmKey = (typeof UTM_KEYS)[number];

type StoredAttribution = Partial<Record<UtmKey, string>> & {
  fbclid?: string;
  landing_path: string;
  referrer: string;
  clicked_at: string;
};

interface AttributionUser {
  id: string;
  created_at?: string;
}

// `record_signup_attribution` ainda não está no types.ts. Quem gera esse arquivo
// é o Lovable, e o gerador do CLI escreve em outro formato, então ele não foi
// regerado à mão. Trocar por `supabase.rpc` direto quando o Lovable regerar.
type RpcClient = {
  rpc: (
    fn: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: boolean | null; error: { message: string } | null }>;
};

type PixelWindow = Window & {
  fbq?: (command: "track", event: string, params: Record<string, never>, options: { eventID: string }) => void;
};

/**
 * `StartTrial` só sai quando o banco confirma que a conta é nova. O `eventID` é o
 * id do usuário, para o mesmo evento enviado pelo servidor não contar em dobro.
 */
function trackStartTrial(userId: string): void {
  try {
    (window as PixelWindow).fbq?.("track", "StartTrial", {}, { eventID: userId });
  } catch {
    // pixel bloqueado ou fora do ar: segue
  }
}

function readStored(): StoredAttribution | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as StoredAttribution;
  const clickedAt = Date.parse(parsed.clicked_at);
  if (!Number.isFinite(clickedAt) || Date.now() - clickedAt > CLICK_MAX_AGE_MS) return null;
  return parsed;
}

function readCookie(name: string): string | undefined {
  const match = document.cookie.split("; ").find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

function externalReferrer(): string {
  if (!document.referrer) return "";
  try {
    return new URL(document.referrer).host === window.location.host ? "" : document.referrer.slice(0, 500);
  } catch {
    return "";
  }
}

/** Roda uma vez na carga da página. O último clique com origem vence. */
export function captureAttribution(): void {
  try {
    const params = new URLSearchParams(window.location.search);
    const click: Partial<Record<UtmKey | "fbclid", string>> = {};
    for (const key of UTM_KEYS) {
      const value = params.get(key);
      if (value) click[key] = value.slice(0, 200);
    }
    const fbclid = params.get("fbclid");
    if (fbclid) click.fbclid = fbclid.slice(0, 500);

    // Visita sem origem não apaga um clique anterior que ainda vale.
    if (Object.keys(click).length === 0 && readStored()) return;

    const next: StoredAttribution = {
      ...click,
      landing_path: window.location.pathname.slice(0, 300),
      referrer: externalReferrer(),
      clicked_at: new Date().toISOString(),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // sem localStorage ou URL inválida: segue sem origem
  }
}

/** Grava a origem da conta recém-criada. Uma tentativa por usuário por navegador. */
export async function flushAttribution(user: AttributionUser | null): Promise<void> {
  try {
    if (!user) return;
    if (getImpersonationTarget()) return;
    if (localStorage.getItem(SENT_KEY) === user.id) return;

    const createdAt = user.created_at ? Date.parse(user.created_at) : NaN;
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > NEW_USER_WINDOW_MS) return;

    const stored = readStored();
    if (!stored) return;

    const { data, error } = await (supabase as unknown as RpcClient).rpc("record_signup_attribution", {
      p_data: { ...stored, fbp: readCookie("_fbp"), fbc: readCookie("_fbc") },
    });
    if (error) return;
    localStorage.setItem(SENT_KEY, user.id);
    // verdadeiro uma única vez por conta: é o banco que diz que o teste começou
    if (data === true) trackStartTrial(user.id);
  } catch {
    // nunca atrapalha o cadastro
  }
}
