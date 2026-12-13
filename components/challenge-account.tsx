"use client";

import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  adoptAccount,
  createDeviceLink,
  loginAccount,
  registerAccount,
  type AccountInfo,
  type MergePlan,
  type Player,
} from "@/lib/challenge/client";
import { NICKNAME_MAX } from "@/lib/challenge/score-types";

const KAI = '"Kaiti SC","STKaiti","KaiTi","BiauKai","Songti SC","Noto Serif SC",serif';

function Modal({ label, title, children }: { label: string; title: string; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4" role="dialog" aria-modal="true" aria-label={label}>
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto border border-foreground/70 bg-card p-5">
        <h2 className="text-2xl" style={{ fontFamily: KAI }}>
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 注册 / 登录。注册把当前玩家绑成账号；登录后这台设备换成账号。 */
export function AuthDialog({
  player,
  onRegistered,
  onClose,
}: {
  player: Player;
  onRegistered: (info: AccountInfo & { loginCode: string }) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"register" | "login">("register");
  const [name, setName] = useState(player.nickname ?? "");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setMessage(null);
    try {
      if (tab === "register") {
        onRegistered(await registerAccount({ playerId: player.playerId, name }));
      } else {
        const info = await loginAccount({ name, code });
        adoptAccount(info);
        window.location.reload();
        return;
      }
    } catch (err) {
      setMessage(errorMessage(err));
    }
    setBusy(false);
  };

  return (
    <Modal label="注册或登录" title={tab === "register" ? "注册" : "登录"}>
      <div className="mt-3 flex gap-2" role="tablist" aria-label="注册或登录">
        {(["register", "login"] as const).map((item) => (
          <Button
            key={item}
            size="sm"
            role="tab"
            aria-selected={tab === item}
            variant={tab === item ? "default" : "outline"}
            onClick={() => {
              setTab(item);
              setMessage(null);
            }}
          >
            {item === "register" ? "注册" : "登录"}
          </Button>
        ))}
      </div>
      {tab === "register" ? (
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          注册后 ID 全站唯一（不区分大小写），战绩跟着账号走，换设备也能用。这台设备已有的战绩会保留。
          注册会生成一个登录码，只显示一次，请保存好。注册不是必须的，不注册也可以继续玩。
        </p>
      ) : (
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          输入 ID 和登录码。登录后这台设备换成该账号；这台设备上原来未注册的战绩，登录后可以选择是否合并进账号。
        </p>
      )}
      <Input
        autoFocus
        value={name}
        maxLength={NICKNAME_MAX * 2}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => tab === "register" && event.key === "Enter" && void submit()}
        placeholder={`ID：1–${NICKNAME_MAX} 个字，汉字、字母、数字`}
        className="mt-3 bg-card"
        aria-label="ID"
      />
      {tab === "login" && (
        <Input
          value={code}
          maxLength={20}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          onKeyDown={(event) => event.key === "Enter" && void submit()}
          placeholder="登录码，例如 K7M2-QX9P-H4TR"
          className="mt-2 bg-card font-mono tracking-wider"
          aria-label="登录码"
          autoComplete="off"
        />
      )}
      {message && (
        <p className="mt-2 text-sm text-up" role="alert">
          {message}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onClose} disabled={busy}>
          取消
        </Button>
        <Button size="sm" onClick={() => void submit()} disabled={busy}>
          {tab === "register" ? "注册" : "登录"}
        </Button>
      </div>
    </Modal>
  );
}

/** 注册成功后显示登录码，只显示这一次；确认保存后才能关闭。 */
export function LoginCodeDialog({ name, code, onDone }: { name: string; code: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return (
    <Modal label="登录码" title="注册成功，请保存登录码">
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        ID：<span className="text-foreground">{name}</span>。登录码只显示这一次，云端只保存它的哈希，关掉这个窗口就看不到了。
        换设备登录、或者清掉浏览器数据之后，都要用它。丢了只能请管理员重置。
      </p>
      <p className="mt-4 border border-foreground/70 bg-background px-4 py-4 text-center font-mono text-3xl tracking-widest" aria-label="登录码内容">
        {code}
      </p>
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" variant="outline" onClick={copy}>
          {copied ? "已复制" : "复制登录码"}
        </Button>
      </div>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
        我已经保存好登录码
      </label>
      <div className="mt-4 flex justify-end">
        <Button size="sm" onClick={onDone} disabled={!saved}>
          关闭
        </Button>
      </div>
    </Modal>
  );
}

const LINK_TTL_SECONDS = 5 * 60;

function formatLeft(ms: number): string {
  const total = Math.min(LINK_TTL_SECONDS, Math.max(0, Math.ceil(ms / 1000)));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** 登录新设备：生成一个 5 分钟有效、只能用一次的二维码和链接。 */
export function DeviceLinkDialog({ onClose }: { onClose: () => void }) {
  const [link, setLink] = useState<{ url: string; qr: string; expiresAt: number } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const started = useRef(false);

  const generate = async () => {
    setMessage(null);
    setLink(null);
    try {
      const result = await createDeviceLink();
      const url = `${window.location.origin}/challenge/login?t=${result.token}`;
      const qr = await QRCode.toDataURL(url, { width: 240, margin: 1, errorCorrectionLevel: "M" });
      setNow(Date.now());
      setLink({ url, qr, expiresAt: Date.parse(result.expiresAt) });
    } catch (err) {
      setMessage(errorMessage(err));
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void generate();
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const left = link ? link.expiresAt - now : 0;
  const expired = link != null && left <= 0;
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return (
    <Modal label="登录新设备" title="登录新设备">
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        用新设备扫描二维码，或者把链接发给新设备打开，就能直接登录这个账号，不用输入登录码。
        链接 5 分钟内有效，只能用一次。
      </p>
      {link && !expired && (
        <>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={link.qr} alt="登录新设备二维码" width={240} height={240} className="mx-auto mt-4 border border-border bg-white" />
          <p className="mt-2 text-center text-sm tabular-nums">剩余 {formatLeft(left)}</p>
          <p className="mt-2 break-all text-xs text-muted-foreground" aria-label="登录链接">
            {link.url}
          </p>
          <Button size="sm" variant="outline" className="mt-2" onClick={copy}>
            {copied ? "已复制" : "复制链接"}
          </Button>
        </>
      )}
      {expired && <p className="mt-4 text-center text-sm text-up">链接已过期。</p>}
      {message && (
        <p className="mt-3 text-sm text-up" role="alert">
          {message}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        {(expired || message) && (
          <Button size="sm" variant="outline" onClick={() => void generate()}>
            重新生成
          </Button>
        )}
        <Button size="sm" onClick={onClose}>
          关闭
        </Button>
      </div>
    </Modal>
  );
}

/** 登录后询问是否合并这台设备上原来未注册的战绩，并写清楚合并规则。 */
export function MergeDialog({
  name,
  plan,
  busy,
  error,
  onMerge,
  onLater,
  onNever,
}: {
  name: string;
  plan: MergePlan;
  busy: boolean;
  error: string | null;
  onMerge: () => void;
  onLater: () => void;
  onNever: () => void;
}) {
  return (
    <Modal label="合并战绩" title="合并这台设备上的旧战绩？">
      <p className="mt-2 text-sm leading-6">
        这台设备原来未注册时有 <span className="font-mono">{plan.total}</span> 条成绩，要并入账号「{name}」吗？
      </p>
      <ul className="mt-2 space-y-1 text-sm tabular-nums text-muted-foreground">
        <li>直接并入：{plan.moved} 条</li>
        <li>同一局号、同一模式两边都有，旧成绩更早（替换账号里那条）：{plan.replaced} 条</li>
        <li>同一局号、同一模式两边都有，账号里的更早或同时（旧成绩不再保留）：{plan.dropped} 条</li>
      </ul>
      <div className="mt-3 border border-border bg-background px-3 py-2 text-xs leading-5 text-muted-foreground">
        <p className="text-foreground">合并规则</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-4">
          <li>同一局号、同一模式只有一边有成绩：直接并入账号。</li>
          <li>两边都有：只保留提交时间较早的那一条（每个局号只算第一次），时间相同保留账号里原来的。</li>
          <li>合并后这些成绩在排行榜上显示账号 ID，旧的匿名身份名下不再留成绩。合并不能撤销。</li>
        </ol>
      </div>
      {error && (
        <p className="mt-2 text-sm text-up" role="alert">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onNever} disabled={busy}>
          不再提示
        </Button>
        <Button size="sm" variant="outline" onClick={onLater} disabled={busy}>
          暂不合并
        </Button>
        <Button size="sm" onClick={onMerge} disabled={busy}>
          合并
        </Button>
      </div>
    </Modal>
  );
}

/** 退出账号：可选择仅退出本机，或让所有已登录设备立即下线（登录码不变）。 */
export function LogoutDialog({
  name,
  busy,
  onLogoutLocal,
  onLogoutAll,
  onClose,
}: {
  name: string;
  busy: boolean;
  onLogoutLocal: () => void;
  onLogoutAll: () => void;
  onClose: () => void;
}) {
  return (
    <Modal label="退出账号" title="退出账号">
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        当前已登录账号「<span className="text-foreground">{name}</span>」。
        「仅退出本机」只清除这台设备的登录状态；「退出全部设备」会立刻让所有已登录设备和未使用的扫码链接失效（登录码不变）。
      </p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
          取消
        </Button>
        <Button size="sm" variant="outline" onClick={onLogoutAll} disabled={busy}>
          退出全部设备
        </Button>
        <Button size="sm" onClick={onLogoutLocal} disabled={busy}>
          仅退出本机
        </Button>
      </div>
    </Modal>
  );
}
