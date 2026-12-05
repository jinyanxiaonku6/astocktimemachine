import type { Metadata } from "next";
import { ChallengeDeviceLogin } from "@/components/challenge-device-login";

export const metadata: Metadata = {
  title: "登录新设备 · 时光盲盒",
  robots: { index: false, follow: false },
};

export default function ChallengeLoginPage() {
  return <ChallengeDeviceLogin />;
}
