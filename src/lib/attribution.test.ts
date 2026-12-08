import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const impersonationTarget = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc: (...args: unknown[]) => rpc(...args) } }));
vi.mock("@/lib/impersonation", () => ({ getImpersonationTarget: () => impersonationTarget() }));

import { captureAttribution, flushAttribution } from "./attribution";

const STORAGE_KEY = "theo_attribution";
const SENT_KEY = "theo_attribution_sent";

const visit = (url: string) => window.history.pushState({}, "", url);
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
const newUser = () => ({ id: "user-1", created_at: new Date().toISOString() });

const fbq = vi.fn();

beforeEach(() => {
  localStorage.clear();
  fbq.mockReset();
  (window as unknown as { fbq: typeof fbq }).fbq = fbq;
  rpc.mockReset();
  rpc.mockResolvedValue({ data: true, error: null });
  impersonationTarget.mockReset();
  impersonationTarget.mockReturnValue(null);
  visit("/");
});

describe("captureAttribution", () => {
  it("guarda UTM e fbclid da URL", () => {
    visit("/academias?utm_source=meta&utm_medium=paid&utm_campaign=111&utm_term=222&utm_content=333&fbclid=abc");
    captureAttribution();

    expect(stored()).toMatchObject({
      utm_source: "meta",
      utm_medium: "paid",
      utm_campaign: "111",
      utm_term: "222",
      utm_content: "333",
      fbclid: "abc",
      landing_path: "/academias",
    });
  });

  it("visita sem origem não apaga o clique anterior", () => {
    visit("/?utm_source=meta&utm_content=333");
    captureAttribution();
    visit("/register");
    captureAttribution();

    expect(stored()).toMatchObject({ utm_source: "meta", utm_content: "333", landing_path: "/" });
  });

  it("clique novo substitui o anterior", () => {
    visit("/?utm_source=meta&utm_content=333");
    captureAttribution();
    visit("/?utm_source=meta&utm_content=444");
    captureAttribution();

    expect(stored().utm_content).toBe("444");
  });

  it("clique com mais de 30 dias deixa de valer", () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ utm_content: "333", landing_path: "/", referrer: "", clicked_at: old }));
    visit("/register");
    captureAttribution();

    expect(stored().utm_content).toBeUndefined();
    expect(stored().landing_path).toBe("/register");
  });

  it("guarda a primeira visita mesmo sem UTM", () => {
    visit("/academias");
    captureAttribution();

    expect(stored()).toMatchObject({ landing_path: "/academias" });
    expect(stored().utm_source).toBeUndefined();
  });
});

describe("flushAttribution", () => {
  it("grava a origem da conta nova uma vez só", async () => {
    visit("/?utm_source=meta&utm_content=333&fbclid=abc");
    captureAttribution();

    await flushAttribution(newUser());
    await flushAttribution(newUser());

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      "record_signup_attribution",
      { p_data: expect.objectContaining({ utm_source: "meta", utm_content: "333", fbclid: "abc" }) },
    );
    expect(localStorage.getItem(SENT_KEY)).toBe("user-1");
  });

  it("não grava para usuário antigo", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    const created_at = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

    await flushAttribution({ id: "user-1", created_at });

    expect(rpc).not.toHaveBeenCalled();
  });

  it("não grava durante impersonation", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    impersonationTarget.mockReturnValue({ userId: "alvo" });

    await flushAttribution(newUser());

    expect(rpc).not.toHaveBeenCalled();
  });

  it("erro do banco não vira exceção e deixa tentar de novo", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    rpc.mockResolvedValueOnce({ data: null, error: { message: "function does not exist" } });

    await expect(flushAttribution(newUser())).resolves.toBeUndefined();
    expect(localStorage.getItem(SENT_KEY)).toBeNull();
    expect(fbq).not.toHaveBeenCalled();

    await flushAttribution(newUser());
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(SENT_KEY)).toBe("user-1");
  });

  it("rede caindo não vira exceção", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    rpc.mockRejectedValueOnce(new Error("offline"));

    await expect(flushAttribution(newUser())).resolves.toBeUndefined();
  });

  it("sem sessão não faz nada", async () => {
    await flushAttribution(null);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("dispara StartTrial uma vez quando o banco confirma a conta nova", async () => {
    visit("/?utm_source=meta");
    captureAttribution();

    await flushAttribution(newUser());
    await flushAttribution(newUser());

    expect(fbq).toHaveBeenCalledTimes(1);
    expect(fbq).toHaveBeenCalledWith("track", "StartTrial", {}, { eventID: "user-1" });
  });

  it("não dispara StartTrial quando o banco diz que a conta já tinha origem", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    rpc.mockResolvedValueOnce({ data: false, error: null });

    await flushAttribution(newUser());

    expect(fbq).not.toHaveBeenCalled();
    expect(localStorage.getItem(SENT_KEY)).toBe("user-1");
  });

  it("pixel bloqueado não quebra nada", async () => {
    visit("/?utm_source=meta");
    captureAttribution();
    delete (window as unknown as { fbq?: unknown }).fbq;

    await expect(flushAttribution(newUser())).resolves.toBeUndefined();
    expect(localStorage.getItem(SENT_KEY)).toBe("user-1");
  });
});
