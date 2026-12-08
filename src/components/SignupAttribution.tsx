import { useEffect } from "react";
import { useAuth } from "@/lib/auth";
import { flushAttribution } from "@/lib/attribution";

/**
 * Grava a origem (UTM, fbclid) quando uma conta nova entra, por email ou Google.
 * Não mora dentro do código do AuthProvider de propósito: o login não espera por isso.
 */
export function SignupAttribution() {
  const { user } = useAuth();
  const userId = user?.id;
  const createdAt = user?.created_at;

  useEffect(() => {
    if (!userId) return;
    void flushAttribution({ id: userId, created_at: createdAt });
  }, [userId, createdAt]);

  return null;
}
