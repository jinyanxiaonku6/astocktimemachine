"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { adoptAccount, deviceLogin } from "@/lib/challenge/client";

const KAI = '"Kaiti SC","STKaiti","KaiTi","BiauKai","Songti SC","Noto Serif SC",serif';

/** 扫码登录页：打开 /challenge/login?t=令牌 时自动用令牌登录（令牌 5 分钟有效、只能用一次），成功后回到时光盲盒。 */
export function ChallengeDeviceLogin() {
  const [state, setState] = useState<"working" | "done" | "error" | "empty">("working");
  const [message, setMessage] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const token = new URLSearchParams(window.location.search).get("t");
    if (!token) {
      setState("empty");
      return;
    }
    // 令牌用过一次就不再留在地址栏里
    window.history.replaceState(null, "", "/challenge/login");
    deviceLogin({ token })
      .then((info) => {
        adoptAccount(info);
        setName(info.name);
        setState("done");
        setTimeout(() => window.location.replace("/challenge"), 1200);
      })
      .catch((err) => {
        setMessage(err instanceof Error ? err.message : String(err));
        setState("error");
      });
  }, []);

  return (
    <div className="mx-auto min-h-screen max-w-[640px] px-4 pb-10 sm:px-6">
      <header className="border-b border-foreground/80 pt-6 pb-4">
        <p className="text-xs tracking-[0.35em] text-muted-foreground">A SHARE · CHALLENGE</p>
        <h1 className="text-4xl leading-none sm:text-5xl" style={{ fontFamily: KAI }}>
          登录新设备
        </h1>
      </header>
      <section className="mt-8 text-lg" style={{ fontFamily: KAI }} aria-live="polite">
        {state === "working" && <p>正在登录……</p>}
        {state === "done" && <p>已登录为「{name}」，正在回到时光盲盒……</p>}
        {state === "empty" && <p className="text-muted-foreground">请在已登录的设备上点「登录新设备」，用生成的二维码或链接打开本页。</p>}
        {state === "error" && (
          <p className="text-up" role="alert">
            {message}
          </p>
        )}
      </section>
      {(state === "error" || state === "empty") && (
        <Button className="mt-6" nativeButton={false} variant="outline" render={<a href="/challenge" />}>
          回到时光盲盒
        </Button>
      )}
    </div>
  );
}
